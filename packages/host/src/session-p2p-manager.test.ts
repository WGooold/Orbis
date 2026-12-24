import { randomBytes } from "node:crypto";
import { createSocket, type Socket as DgramSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DeviceHandshake,
  E2eChannel,
  buildHandshakeEnvelope,
  loadOrCreateHostIdentity,
  readHandshakeEnvelope,
  saveDeviceStore,
} from "@orbis/e2e";
import {
  EnvelopeReassembler,
  HOST_FEATURE_SESSION_P2P,
  KcpSession,
  LengthPrefixedFrameDecoder,
  PROTOCOL_VERSION,
  encodeLengthPrefixedFrame,
  fragmentEnvelope,
  type EnvelopeV2,
} from "@orbis/protocol";
import { createRelayServer, type RelayServer } from "@orbis/relay";
import {
  HostService,
  decodeUdpHandshakePong,
  decodeUdpKcpDatagram,
  encodeUdpHandshakePing,
  encodeUdpKcpDatagram,
} from "./index.js";
import { SessionP2pManager } from "./session-p2p-manager.js";
import type { PathSink } from "./device-link.js";
import { RemoteDesktopUdpTransport } from "./remote-desktop-udp.js";

/**
 * Verifies ADR-0122 end-to-end foreground P2P session transport over real OS UDP sockets:
 * 1. `HOST_FEATURE_SESSION_P2P` ("host.p2p.v1") capability gating without breaking unnegotiated clients;
 * 2. Real UDP punching + `ORBU kind=8` AES-256-GCM + `KcpSession` + independent `HS1..HS3` E2EE handshake;
 * 3. Multi-piece large message delivery over `"p2p"` under 10% simulated UDP packet loss & reordering;
 * 4. 0ms graceful `host.p2p.close(reason="background")` fallback to `"relay"` and `lan > p2p > relay` takeover.
 */
describe("ADR-0122 HostService SessionP2pManager end-to-end", () => {
  let tempDir: string | undefined;
  let relay: RelayServer | undefined;
  let host: HostService | undefined;
  const wsSockets: WebSocket[] = [];
  const udpSockets: DgramSocket[] = [];
  const timers: Array<ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>> = [];

  afterEach(async () => {
    for (const t of timers.splice(0)) {
      clearInterval(t);
      clearTimeout(t);
    }
    for (const u of udpSockets.splice(0)) {
      u.removeAllListeners();
      try {
        u.close();
      } catch {
        // ignore
      }
    }
    for (const s of wsSockets.splice(0)) {
      try {
        s.terminate();
      } catch {
        // ignore
      }
    }
    if (host) {
      await host.stop().catch(() => undefined);
      host = undefined;
    }
    if (relay) {
      await relay.close().catch(() => undefined);
      relay = undefined;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      tempDir = undefined;
    }
  });

  it("Upgrades Relay -> P2P (ORBU + KCP) under 10% UDP loss/jitter, falls back 0ms on background close, and yields to LAN", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-host-session-p2p-"));
    const identity = await loadOrCreateHostIdentity({ dir: tempDir });
    const psk = randomBytes(32);
    await saveDeviceStore(tempDir, {
      version: 1,
      devices: [
        {
          deviceId: "phone-1",
          label: "Test Phone",
          devicePub: randomBytes(32).toString("base64url"),
          pskRoot: psk.toString("base64url"),
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    relay = await createRelayServer({
      port: 0,
      runtimeCredentials: ["host-cred"],
      deviceCredentials: [
        { deviceId: "phone-1", hostId: identity.hostId, name: "Test Phone", credential: "phone-1" },
      ],
    });

    host = await HostService.create({
      relayUrl: relay.url,
      credential: "host-cred",
      stateDir: tempDir,
      openClaw: false,
      opencodeConnection: false,
      lan: true,
      lanPort: 0,
      reconnect: false,
      probeIntervalMs: 0,
      sessionP2pUdpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
    });
    await host.start();

    // 1. Connect phone over Relay WebSocket and complete Relay E2EE handshake
    const relayWs = new WebSocket(`${relay.url}/v1/device`);
    wsSockets.push(relayWs);
    await once(relayWs, "open");
    const authReply = once(relayWs, "message");
    relayWs.send(
      JSON.stringify({ type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-1" }),
    );
    await authReply;

    const relayHs = new DeviceHandshake(psk);
    const relayInbox: Record<string, unknown>[] = [];
    const relayReassembler = new EnvelopeReassembler();
    let relayChannel: E2eChannel | undefined;

    relayWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = relayReassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = relayHs.accept(hs2);
          relayChannel = new E2eChannel({ keys: relayHs.keys, role: "device" });
          relayWs.send(
            JSON.stringify({
              type: "v2.frame",
              protocolVersion: PROTOCOL_VERSION,
              envelope: buildHandshakeEnvelope({
                room: identity.hostId,
                from: "phone-1",
                to: identity.hostId,
                body: hs3,
              }),
            }),
          );
        }
        return;
      }
      if (!relayChannel) return;
      const opened = relayChannel.open(full);
      if (!opened) return;
      if (full.hdr.k === "data") {
        relayInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
      }
    });

    relayWs.send(
      JSON.stringify({
        type: "v2.frame",
        protocolVersion: PROTOCOL_VERSION,
        envelope: buildHandshakeEnvelope({
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          body: relayHs.start(),
        }),
      }),
    );

    await vi.waitFor(() => expect(relayChannel).toBeDefined());
    const sendRelayE2e = (payload: Record<string, unknown>) => {
      const env = relayChannel!.seal(
        {
          k: "data",
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          ch: "ctl",
          n: relayChannel!.nextSequence("ctl"),
        },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      relayWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
    };

    sendRelayE2e({ type: "host.lan.request" });
    await vi.waitFor(() => expect(relayInbox.some((m) => m.type === "device.ready")).toBe(true));
    const initialReady = relayInbox.find((m) => m.type === "device.ready")!;
    expect(initialReady.hostFeatures).toContain(HOST_FEATURE_SESSION_P2P);
    expect(host.activePathOf("phone-1")).toBe("relay");

    const lanMsg = await vi.waitFor(() => {
      const found = relayInbox.find((m) => m.type === "host.lan");
      expect(found).toBeDefined();
      return found as { endpoints: Array<{ host: string; port: number }> };
    });

    // Gate check: unnegotiated `host.p2p.open` is rejected cleanly with `agent_feature_required`
    sendRelayE2e({
      type: "host.p2p.open",
      requestId: "unneg-p2p",
      sessionId: "orbis-p2p:unnegotiated-0001",
      candidates: [],
    });
    await vi.waitFor(() =>
      expect(relayInbox.some((m) => m.type === "protocol.error" && m.requestId === "unneg-p2p")).toBe(true),
    );

    // 2. Negotiate `HOST_FEATURE_SESSION_P2P` + `host.desktop.v1`
    relayInbox.length = 0;
    sendRelayE2e({ type: "device.features", features: [HOST_FEATURE_SESSION_P2P, "host.desktop.v1"] });
    await vi.waitFor(() =>
      expect(
        relayInbox.some(
          (m) =>
            m.type === "device.ready" &&
            Array.isArray(m.deviceFeatures) &&
            m.deviceFeatures.includes(HOST_FEATURE_SESSION_P2P) &&
            m.deviceFeatures.includes("host.desktop.v1"),
        ),
      ).toBe(true),
    );

    // 3. Bind real mobile UDP socket, request `host.p2p.open`, punch, and establish KCP + independent E2EE `HS1..HS3`
    const clientUdp = createSocket("udp4");
    udpSockets.push(clientUdp);
    await new Promise<void>((res, rej) => {
      clientUdp.once("error", rej);
      clientUdp.bind(0, "127.0.0.1", () => res());
    });
    const clientPort = (clientUdp.address() as { port: number }).port;
    const sessionId = "orbis-p2p:live-kcp-session-01";

    sendRelayE2e({
      type: "host.p2p.open",
      requestId: "open-p2p-1",
      sessionId,
      candidates: [{ address: "127.0.0.1", port: clientPort, family: "ipv4" }],
      natKind: "cone",
    });

    const offer = await vi.waitFor(() => {
      const found = relayInbox.find((m) => m.type === "host.p2p.offer" && m.requestId === "open-p2p-1");
      expect(found).toBeDefined();
      return found as {
        conv: number;
        sessionKey: string;
        token: string;
        candidates: Array<{ address: string; port: number; family: string }>;
      };
    });

    const hostCandidate = offer.candidates.find((c) => c.address === "127.0.0.1")!;
    expect(hostCandidate).toBeDefined();

    // Deterministic 10% packet drop + jitter on client outbound/inbound KCP packets to prove real loss recovery!
    let rng = 0x13579bdf;
    const nextRand = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967296;
    };
    let lossEnabled = false;

    const p2pHs = new DeviceHandshake(psk);
    const p2pReassembler = new EnvelopeReassembler();
    const p2pDecoder = new LengthPrefixedFrameDecoder();
    const p2pInbox: Record<string, unknown>[] = [];
    const p2pRawPayloads: Buffer[] = [];
    let p2pChannel: E2eChannel | undefined;
    let pongVerified = false;

    const clientKcp = new KcpSession({
      conv: offer.conv,
      onOutput: (compound) => {
        if (lossEnabled && nextRand() < 0.10) return; // drop 10% outbound KCP packets
        const datagram = encodeUdpKcpDatagram(offer.sessionKey, compound);
        const delayMs = lossEnabled && nextRand() < 0.25 ? 6 : 0;
        if (delayMs > 0) {
          const t = setTimeout(() => {
            try {
              clientUdp.send(datagram, hostCandidate.port, hostCandidate.address);
            } catch {
              // closed
            }
          }, delayMs);
          timers.push(t);
        } else {
          clientUdp.send(datagram, hostCandidate.port, hostCandidate.address);
        }
      },
    });

    const sendP2pFrame = (envelope: EnvelopeV2) => {
      for (const piece of fragmentEnvelope(envelope)) {
        const text = JSON.stringify({
          type: "v2.frame",
          protocolVersion: PROTOCOL_VERSION,
          envelope: piece,
        });
        clientKcp.send(encodeLengthPrefixedFrame(text), Date.now());
      }
    };

    clientUdp.on("message", (msg) => {
      if (msg.length >= 8 && msg[4] === 2) {
        // ORBU kind=2 PONG (seq=0 punch or seq>=1 handshake reply)
        try {
          const pong = decodeUdpHandshakePong(msg, offer.sessionKey, offer.token);
          if (pong.clientSeq === 0) {
            clientUdp.send(
              encodeUdpHandshakePing(offer.sessionKey, offer.token, 1),
              hostCandidate.port,
              hostCandidate.address,
            );
          } else if (!pongVerified) {
            pongVerified = true;
            // Immediately initiate independent E2EE HS1 inside the KCP stream!
            sendP2pFrame(
              buildHandshakeEnvelope({
                room: identity.hostId,
                from: "phone-1",
                to: identity.hostId,
                body: p2pHs.start(),
              }),
            );
          }
        } catch {
          // ignore
        }
        return;
      }
      if (msg.length >= 8 && msg[4] === 8) {
        if (lossEnabled && nextRand() < 0.10) return; // drop 10% inbound KCP packets
        const kcpBytes = decodeUdpKcpDatagram(msg, offer.sessionKey);
        const now = Date.now();
        clientKcp.input(kcpBytes, now);
        const ordered = clientKcp.recv();
        clientKcp.flush(now);
        if (!ordered) return;
        for (const frameText of p2pDecoder.push(ordered)) {
          const parsed = JSON.parse(frameText) as { envelope: EnvelopeV2 };
          const full = p2pReassembler.accept(parsed.envelope);
          if (!full) continue;
          if (full.hdr.k === "hs") {
            const hs2 = readHandshakeEnvelope(full);
            if (hs2.type === "hs2") {
              const hs3 = p2pHs.accept(hs2);
              p2pChannel = new E2eChannel({ keys: p2pHs.keys, role: "device" });
              sendP2pFrame(
                buildHandshakeEnvelope({
                  room: identity.hostId,
                  from: "phone-1",
                  to: identity.hostId,
                  body: hs3,
                }),
              );
            }
            continue;
          }
          if (!p2pChannel) continue;
          const opened = p2pChannel.open(full);
          if (!opened) continue;
          p2pRawPayloads.push(Buffer.from(opened));
          if (full.hdr.k === "data") {
            try {
              p2pInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
            } catch {
              // raw non-JSON data payload
            }
          }
        }
      }
    });

    const kcpTick = setInterval(() => {
      if (clientKcp.hasPendingWork()) {
        clientKcp.flush(Date.now());
      }
    }, 10);
    timers.push(kcpTick);

    // Kick off client -> Host authenticated ORBU PING
    clientUdp.send(
      encodeUdpHandshakePing(offer.sessionKey, offer.token, 1),
      hostCandidate.port,
      hostCandidate.address,
    );

    // Wait for P2P path to complete HS1..HS3 and upgrade activePath to `"p2p"` without wiping `host.desktop.v1`!
    await vi.waitFor(() => {
      expect(host!.activePathOf("phone-1")).toBe("p2p");
      expect(p2pInbox.some((m) => m.type === "device.path" && m.path === "p2p")).toBe(true);
      expect(
        p2pInbox.some(
          (m) =>
            m.type === "device.ready" &&
            Array.isArray(m.deviceFeatures) &&
            m.deviceFeatures.includes(HOST_FEATURE_SESSION_P2P) &&
            m.deviceFeatures.includes("host.desktop.v1"),
        ),
      ).toBe(true);
    });

    // 4. Enable 10% UDP packet loss + 25% jitter and stream a 200 KiB multi-piece payload over `"p2p"`!
    lossEnabled = true;
    const largePayload = Buffer.from(
      JSON.stringify({
        type: "p2p.stress.echo",
        blob: "KCP-OVER-ORBU-".repeat(15_000), // ~210 KiB -> ~36 `8 KiB` pieces -> ~190 encrypted UDP datagrams
      }),
      "utf8",
    );
    const baselineCount = p2pRawPayloads.length;
    host.sendData("phone-1", largePayload, "msg");

    await vi.waitFor(
      () => {
        expect(p2pRawPayloads.slice(baselineCount).some((buf) => buf.equals(largePayload))).toBe(true);
      },
      { timeout: 6_000 },
    );
    lossEnabled = false;

    // 5. Foreground -> Background transition: send `host.p2p.close(reason="background")` -> 0ms seamless Relay fallback!
    sendRelayE2e({
      type: "host.p2p.close",
      sessionId,
      reason: "background",
    });
    await vi.waitFor(() => {
      expect(host!.activePathOf("phone-1")).toBe("relay");
      expect(relayInbox.some((m) => m.type === "device.path" && m.path === "relay")).toBe(true);
    });

    // Verify Host messages immediately flow over `"relay"` after P2P background close!
    const relayCheckPayload = Buffer.from(JSON.stringify({ type: "after.p2p.background", ok: true }), "utf8");
    host.sendData("phone-1", relayCheckPayload, "ctl");
    await vi.waitFor(() =>
      expect(relayInbox.some((m) => m.type === "after.p2p.background" && m.ok === true)).toBe(true),
    );

    // 6. Re-open P2P on foreground resume, then bring up LAN WebSocket -> verify `lan > p2p > relay` priority!
    const resumedSessionId = "orbis-p2p:live-kcp-session-02";
    relayInbox.length = 0;
    sendRelayE2e({
      type: "host.p2p.open",
      requestId: "open-p2p-2",
      sessionId: resumedSessionId,
      candidates: [{ address: "127.0.0.1", port: clientPort, family: "ipv4" }],
    });
    await vi.waitFor(() =>
      expect(relayInbox.some((m) => m.type === "host.p2p.offer" && m.requestId === "open-p2p-2")).toBe(true),
    );

    // Now connect local LAN TCP WebSocket (`lan` priority > `p2p`)
    const lanPort = lanMsg.endpoints[0]!.port;
    const lanWs = new WebSocket(`ws://127.0.0.1:${lanPort}/v1/lan`);
    wsSockets.push(lanWs);
    await once(lanWs, "open");
    const lanHs = new DeviceHandshake(psk);
    lanWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { envelope?: EnvelopeV2 };
      if (!msg.envelope || msg.envelope.hdr.k !== "hs") return;
      const hs2 = readHandshakeEnvelope(msg.envelope);
      if (hs2.type === "hs2") {
        const hs3 = lanHs.accept(hs2);
        lanWs.send(
          JSON.stringify({
            type: "v2.frame",
            protocolVersion: PROTOCOL_VERSION,
            envelope: buildHandshakeEnvelope({
              room: identity.hostId,
              from: "phone-1",
              to: identity.hostId,
              body: hs3,
            }),
          }),
        );
      }
    });
    lanWs.send(
      JSON.stringify({
        type: "v2.frame",
        protocolVersion: PROTOCOL_VERSION,
        envelope: buildHandshakeEnvelope({
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          body: lanHs.start(),
        }),
      }),
    );

    await vi.waitFor(() => expect(host!.activePathOf("phone-1")).toBe("lan"));
  });

  it("Detects VPN/TUN UDP large-packet blackholes, signals host.p2p.close(reason=timeout), and enters anti-flapping Relay cooldown", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-host-p2p-mtu-blackhole-"));
    const identity = await loadOrCreateHostIdentity({ dir: tempDir });
    const psk = randomBytes(32);
    await saveDeviceStore(tempDir, {
      version: 1,
      devices: [
        {
          deviceId: "phone-1",
          label: "TUN Phone",
          devicePub: randomBytes(32).toString("base64url"),
          pskRoot: psk.toString("base64url"),
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    relay = await createRelayServer({
      port: 0,
      runtimeCredentials: ["host-cred"],
      deviceCredentials: [
        { deviceId: "phone-1", hostId: identity.hostId, name: "TUN Phone", credential: "phone-1" },
      ],
    });

    host = await HostService.create({
      relayUrl: relay.url,
      credential: "host-cred",
      stateDir: tempDir,
      openClaw: false,
      opencodeConnection: false,
      lan: false,
      reconnect: false,
      probeIntervalMs: 0,
      sessionP2pUdpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
    });
    await host.start();

    const relayWs = new WebSocket(`${relay.url}/v1/device`);
    wsSockets.push(relayWs);
    await once(relayWs, "open");
    const authReply = once(relayWs, "message");
    relayWs.send(
      JSON.stringify({ type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-1" }),
    );
    await authReply;

    const relayHs = new DeviceHandshake(psk);
    const relayInbox: Record<string, unknown>[] = [];
    const relayReassembler = new EnvelopeReassembler();
    let relayChannel: E2eChannel | undefined;

    relayWs.on("message", raw => {
      const msg = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = relayReassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = relayHs.accept(hs2);
          relayChannel = new E2eChannel({ keys: relayHs.keys, role: "device" });
          relayWs.send(
            JSON.stringify({
              type: "v2.frame",
              protocolVersion: PROTOCOL_VERSION,
              envelope: buildHandshakeEnvelope({
                room: identity.hostId,
                from: "phone-1",
                to: identity.hostId,
                body: hs3,
              }),
            }),
          );
        }
        return;
      }
      if (!relayChannel) return;
      const opened = relayChannel.open(full);
      if (!opened) return;
      if (full.hdr.k === "data") {
        relayInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
      }
    });

    relayWs.send(
      JSON.stringify({
        type: "v2.frame",
        protocolVersion: PROTOCOL_VERSION,
        envelope: buildHandshakeEnvelope({
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          body: relayHs.start(),
        }),
      }),
    );

    await vi.waitFor(() => expect(relayChannel).toBeDefined());
    const sendRelayE2e = (payload: Record<string, unknown>) => {
      const env = relayChannel!.seal(
        {
          k: "data",
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          ch: "ctl",
          n: relayChannel!.nextSequence("ctl"),
        },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      relayWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
    };

    sendRelayE2e({ type: "device.features", features: [HOST_FEATURE_SESSION_P2P] });
    await vi.waitFor(() =>
      expect(
        relayInbox.some(
          m =>
            m.type === "device.ready" &&
            Array.isArray(m.deviceFeatures) &&
            m.deviceFeatures.includes(HOST_FEATURE_SESSION_P2P),
        ),
      ).toBe(true),
    );

    // Simulate a VPN/TUN UDP path that passes tiny packets (<450B: PING/PONG + HS1..HS3)
    // but drops burst/large KCP packets (>=450B: session.snapshot) twice in a row.
    const runBlackholeAttempt = async (idx: number) => {
      const clientUdp = createSocket("udp4");
      udpSockets.push(clientUdp);
      await new Promise<void>((res, rej) => {
        clientUdp.once("error", rej);
        clientUdp.bind(0, "127.0.0.1", () => res());
      });
      const clientPort = (clientUdp.address() as { port: number }).port;
      const sessionId = `orbis-p2p:tun-blackhole-0${idx}`;
      const requestId = `open-tun-${idx}`;

      sendRelayE2e({
        type: "host.p2p.open",
        requestId,
        sessionId,
        candidates: [{ address: "127.0.0.1", port: clientPort, family: "ipv4" }],
      });

      const offer = await vi.waitFor(() => {
        const found = relayInbox.find(m => m.type === "host.p2p.offer" && m.requestId === requestId);
        expect(found).toBeDefined();
        return found as {
          conv: number;
          sessionKey: string;
          token: string;
          candidates: Array<{ address: string; port: number; family: string }>;
        };
      });
      const hostCandidate = offer.candidates.find(c => c.address === "127.0.0.1")!;
      const p2pHs = new DeviceHandshake(psk);
      let attemptChannel: E2eChannel | undefined;
      const p2pReassembler = new EnvelopeReassembler();
      const p2pDecoder = new LengthPrefixedFrameDecoder();
      let hsStarted = false;

      const clientKcp = new KcpSession({
        conv: offer.conv,
        onOutput: compound => {
          const datagram = encodeUdpKcpDatagram(offer.sessionKey, compound);
          clientUdp.send(datagram, hostCandidate.port, hostCandidate.address);
        },
      });
      const sendP2pFrame = (envelope: EnvelopeV2) => {
        for (const piece of fragmentEnvelope(envelope)) {
          const text = JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: piece });
          clientKcp.send(encodeLengthPrefixedFrame(text), Date.now());
        }
      };

      clientUdp.on("message", msg => {
        // VPN/TUN MTU blackhole: drop all inbound UDP datagrams >= 500 bytes!
        if (msg.length >= 500) return;
        if (msg.length >= 8 && msg[4] === 2) {
          const pong = decodeUdpHandshakePong(msg, offer.sessionKey, offer.token);
          if (pong.clientSeq >= 1 && !hsStarted) {
            hsStarted = true;
            sendP2pFrame(
              buildHandshakeEnvelope({
                room: identity.hostId,
                from: "phone-1",
                to: identity.hostId,
                body: p2pHs.start(),
              }),
            );
          }
          return;
        }
        if (msg.length >= 8 && msg[4] === 8) {
          const kcpBytes = decodeUdpKcpDatagram(msg, offer.sessionKey);
          const now = Date.now();
          clientKcp.input(kcpBytes, now);
          const ordered = clientKcp.recv();
          clientKcp.flush(now);
          if (!ordered) return;
          for (const frameText of p2pDecoder.push(ordered)) {
            const parsed = JSON.parse(frameText) as { envelope: EnvelopeV2 };
            const full = p2pReassembler.accept(parsed.envelope);
            if (full?.hdr.k === "hs") {
              const hs2 = readHandshakeEnvelope(full);
              if (hs2.type === "hs2") {
                const hs3 = p2pHs.accept(hs2);
                attemptChannel = new E2eChannel({ keys: p2pHs.keys, role: "device" });
                sendP2pFrame(
                  buildHandshakeEnvelope({
                    room: identity.hostId,
                    from: "phone-1",
                    to: identity.hostId,
                    body: hs3,
                  }),
                );
              }
            }
          }
        }
      });

      const tick = setInterval(() => {
        if (clientKcp.hasPendingWork()) clientKcp.flush(Date.now());
      }, 10);
      timers.push(tick);

      clientUdp.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 1),
        hostCandidate.port,
        hostCandidate.address,
      );
      await vi.waitFor(() => expect(host!.activePathOf("phone-1")).toBe("p2p"));

      // Exchange > 5 KiB of small (<300B) control frames one-by-one over P2P first:
      // these pass under the 500B TUN MTU limit and accumulate > 4 KiB of small ACKs,
      // which MUST NOT bypass anti-flapping cooldown when full-MSS segments later blackhole!
      for (let i = 0; i < 24; i++) {
        host!.sendData(
          "phone-1",
          Buffer.from(JSON.stringify({ type: "small.meta", seq: i, pad: "m".repeat(120) }), "utf8"),
          "ctl",
        );
        await new Promise(resolve => setTimeout(resolve, 15));
      }

      // Send a multi-KB conversation snapshot payload (> 500B UDP datagrams -> dropped by TUN blackhole)
      const stallStartedAt = Date.now();
      host!.sendData(
        "phone-1",
        Buffer.from(JSON.stringify({ type: "codex.snapshot", text: "X".repeat(8_000) }), "utf8"),
        "msg",
      );

      // Simultaneously:
      // 1) Mobile sends small inbound KCP requests every 400ms.
      // 2) Host sends trailing small (<300B) control frames every 350ms that pass through the 500B TUN filter
      //    and earn out-of-order Selective ACKs from clientKcp while head-of-line `sndUna` stays stuck!
      const smallInboundNoise = setInterval(() => {
        if (!attemptChannel) return;
        const probeEnv = attemptChannel.seal(
          {
            k: "data",
            room: identity.hostId,
            from: "phone-1",
            to: identity.hostId,
            ch: "ctl",
            n: attemptChannel.nextSequence("ctl"),
          },
          Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, type: "host.lan.request" }), "utf8"),
        );
        sendP2pFrame(probeEnv);
        host!.sendData(
          "phone-1",
          Buffer.from(JSON.stringify({ type: "small.trailing", t: Date.now() }), "utf8"),
          "ctl",
        );
      }, 350);
      timers.push(smallInboundNoise);

      // Host must tear down P2P after active stall (~2.4s), notify mobile via host.p2p.close(reason="timeout"), and fall back to Relay!
      await vi.waitFor(
        () => {
          expect(host!.activePathOf("phone-1")).toBe("relay");
          expect(
            relayInbox.some(
              m => m.type === "host.p2p.close" && m.sessionId === sessionId && m.reason === "timeout",
            ),
          ).toBe(true);
        },
        { timeout: 4_500 },
      );
      expect(Date.now() - stallStartedAt).toBeLessThan(4_200);
      clearInterval(smallInboundNoise);
      clearInterval(tick);
      clientUdp.close();
    };

    await runBlackholeAttempt(1);
    await runBlackholeAttempt(2);

    // 3rd attempt within cooldown window must be immediately declined with host.p2p.close(reason="timeout") (no offer, no flapping!)
    relayInbox.length = 0;
    sendRelayE2e({
      type: "host.p2p.open",
      requestId: "open-tun-3",
      sessionId: "orbis-p2p:tun-blackhole-03",
      candidates: [{ address: "127.0.0.1", port: 54321, family: "ipv4" }],
    });

    await vi.waitFor(() =>
      expect(
        relayInbox.some(
          m =>
            m.type === "host.p2p.close" &&
            m.sessionId === "orbis-p2p:tun-blackhole-03" &&
            m.reason === "timeout",
        ),
      ).toBe(true),
    );
    expect(relayInbox.some(m => m.type === "host.p2p.offer")).toBe(false);
    expect(host.activePathOf("phone-1")).toBe("relay");

    // Conversation snapshots now deliver reliably over Relay without P2P flapping!
    const relayDelivered = Buffer.from(
      JSON.stringify({ type: "codex.relay.stable", text: "conversation-loaded-cleanly" }),
      "utf8",
    );
    host.sendData("phone-1", relayDelivered, "ctl");
    await vi.waitFor(() =>
      expect(relayInbox.some(m => m.type === "codex.relay.stable" && m.text === "conversation-loaded-cleanly")).toBe(
        true,
      ),
    );
  }, 20_000);

  it("keeps KCP SessionP2P alive when an oversized in-flight segment ACKs within the 650ms MTU step-down grace window", async () => {
    let nowMs = 5_000;
    const psk = randomBytes(32);
    const signaling: Array<Record<string, unknown>> = [];
    let activeSink: PathSink | undefined;
    const hostInbox: Array<Record<string, unknown>> = [];
    let hostP2pChannel: E2eChannel | undefined;
    const hostReassembler = new EnvelopeReassembler();

    const manager = new SessionP2pManager({
      now: () => nowMs,
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      resolveDevice: () => ({ deviceId: "phone-1" }),
      sendSignaling: (_did, msg) => signaling.push(msg as unknown as Record<string, unknown>),
      onEnvelope: (_did, env, sink) => {
        activeSink = sink;
        const full = hostReassembler.accept(env);
        if (!full) return;
        if (full.hdr.k === "hs") {
          const hsMsg = readHandshakeEnvelope(full);
          if (hsMsg.type === "hs1") {
            // Host side doesn't run DeviceHandshake here; use direct symmetric test keys via E2eChannel not needed for KCP level:
            // instead, emit a valid hs2 using HostHandshake? Simpler: test KCP transport directly via sink!
          }
        } else if (hostP2pChannel) {
          const opened = hostP2pChannel.open(full);
          if (opened) hostInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
        }
      },
      onDeviceOffline: () => {
        activeSink = undefined;
      },
    });

    const clientUdp = createSocket("udp4");
    udpSockets.push(clientUdp);
    await new Promise<void>((res, rej) => {
      clientUdp.once("error", rej);
      clientUdp.bind(0, "127.0.0.1", () => res());
    });
    const clientPort = (clientUdp.address() as { port: number }).port;

    try {
      await manager.handleOpen("phone-1", {
        type: "host.p2p.open",
        requestId: "req-grace-1",
        sessionId: "orbis-p2p:grace-test-1",
        maxUdpDatagramBytes: 1472,
        candidates: [{ address: "127.0.0.1", port: clientPort, family: "ipv4" }],
      });

      const offer = signaling.find((m) => m.type === "host.p2p.offer") as {
        conv: number;
        sessionKey: string;
        token: string;
        candidates: Array<{ address: string; port: number }>;
      };
      expect(offer).toBeDefined();
      const hostCand = offer.candidates.find((c) => c.address === "127.0.0.1")!;

      const inboundToClient: Buffer[] = [];
      const clientKcp = new KcpSession({
        conv: offer.conv,
        onOutput: (compound) => {
          clientUdp.send(
            encodeUdpKcpDatagram(offer.sessionKey, compound),
            hostCand.port,
            hostCand.address,
          );
        },
      });
      clientKcp.setMtu(1436);

      // Hold inbound KCP segments temporarily so an oversized (>1164B) KCP segment stays un-ACKed in Host's sndBuf!
      let holdClientAcks = false;
      const deferredKcpPackets: Buffer[] = [];
      clientUdp.on("message", (msg) => {
        if (msg.length >= 8 && msg[4] === 8) {
          const compound = decodeUdpKcpDatagram(msg, offer.sessionKey);
          inboundToClient.push(Buffer.from(msg));
          if (holdClientAcks) {
            deferredKcpPackets.push(compound);
            return;
          }
          clientKcp.input(compound, nowMs);
          clientKcp.recv();
          clientKcp.flush(nowMs);
        }
      });

      // 1. Activate UDP and promote Host effective MTU to 1472B (KCP MTU = 1436B)
      clientUdp.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 1, { verifiedMaxDatagramBytes: 1472 }),
        hostCand.port,
        hostCand.address,
      );
      await vi.waitFor(() => expect(manager.hasSession("phone-1")).toBe(true));
      await new Promise((r) => setTimeout(r, 25));

      // Send valid HS1 envelope from client so Host invokes onEnvelope and exposes `activeSink`
      const hs1Frame = JSON.stringify({
        type: "v2.frame",
        protocolVersion: PROTOCOL_VERSION,
        envelope: buildHandshakeEnvelope({
          room: "room-1",
          from: "phone-1",
          to: "host-1",
          body: new DeviceHandshake(psk).start(),
        }),
      });
      clientKcp.send(encodeLengthPrefixedFrame(hs1Frame), nowMs);
      clientKcp.flush(nowMs);
      await vi.waitFor(() => expect(activeSink).toBeDefined());

      // 2. Hold client ACKs, send a 6 KB frame so Host flushes oversized (>1200B UDP / >1164B KCP) segments into sndBuf!
      holdClientAcks = true;
      inboundToClient.length = 0;
      activeSink!({
        v: 2,
        hdr: { k: "data", room: "room-1", from: "host-1", to: "phone-1", n: 1, ch: "msg" },
        ct: "A".repeat(6_000),
      });
      await vi.waitFor(() => expect(inboundToClient.some((p) => p.length > 1200)).toBe(true));

      // 3. Advance simulated clock by 1,100ms (>= 45% of 2,400ms active stall) so Host calls stepDownToBaselineMtu()
      // while oversized segments are STILL in-flight! Session MUST stay alive inside the 650ms grace window!
      nowMs += 1_100;
      activeSink!({
        v: 2,
        hdr: { k: "data", room: "room-1", from: "host-1", to: "phone-1", n: 2, ch: "ctl" },
        ct: "B".repeat(64),
      });
      expect(manager.hasSession("phone-1")).toBe(true);
      expect(signaling.some((m) => m.type === "host.p2p.close")).toBe(false);

      // 4. Release the in-flight segments & deliver client's ACK 80ms later (< 650ms grace) -> session survives 100% intact!
      nowMs += 80;
      holdClientAcks = false;
      for (const pkt of deferredKcpPackets.splice(0)) {
        clientKcp.input(pkt, nowMs);
      }
      const ordered = clientKcp.recv();
      clientKcp.flush(nowMs);
      expect(ordered).toBeDefined();
      await vi.waitFor(() => expect(activeSink?.backlog?.()).toBe(0));
      expect(manager.hasSession("phone-1")).toBe(true);
      expect(signaling.some((m) => m.type === "host.p2p.close")).toBe(false);
    } finally {
      manager.closeAll();
    }
  });

  it("enters symmetric 60s anti-flapping Relay cooldown after 2 device-reported uplink timeout closes without penalizing background closes", async () => {
    let nowMs = 10_000;
    const psk = randomBytes(32);
    const signaling: Array<Record<string, unknown>> = [];
    const manager = new SessionP2pManager({
      now: () => nowMs,
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      resolveDevice: () => ({ deviceId: "phone-1" }),
      sendSignaling: (_did, msg) => signaling.push(msg as unknown as Record<string, unknown>),
      onEnvelope: () => {},
      onDeviceOffline: () => {},
    });

    const clientUdp = createSocket("udp4");
    udpSockets.push(clientUdp);
    await new Promise<void>((res, rej) => {
      clientUdp.once("error", rej);
      clientUdp.bind(0, "127.0.0.1", () => res());
    });
    const clientPort = (clientUdp.address() as { port: number }).port;

    async function openAndEstablishHs1(sessionId: string): Promise<void> {
      signaling.length = 0;
      await manager.handleOpen("phone-1", {
        type: "host.p2p.open",
        requestId: `req-${sessionId}`,
        sessionId,
        candidates: [{ address: "127.0.0.1", port: clientPort, family: "ipv4" }],
      });
      const offer = signaling.find((m) => m.type === "host.p2p.offer") as
        | { conv: number; sessionKey: string; token: string; candidates: Array<{ address: string; port: number }> }
        | undefined;
      expect(offer).toBeDefined();
      const hostCand = offer!.candidates.find((c) => c.address === "127.0.0.1")!;
      clientUdp.send(
        encodeUdpHandshakePing(offer!.sessionKey, offer!.token, 1),
        hostCand.port,
        hostCand.address,
      );
      const clientKcp = new KcpSession({
        conv: offer!.conv,
        onOutput: (compound) => {
          clientUdp.send(encodeUdpKcpDatagram(offer!.sessionKey, compound), hostCand.port, hostCand.address);
        },
      });
      const hs1Frame = JSON.stringify({
        type: "v2.frame",
        protocolVersion: PROTOCOL_VERSION,
        envelope: buildHandshakeEnvelope({
          room: "room-1",
          from: "phone-1",
          to: "host-1",
          body: new DeviceHandshake(psk).start(),
        }),
      });
      clientKcp.send(encodeLengthPrefixedFrame(hs1Frame), nowMs);
      clientKcp.flush(nowMs);
      await vi.waitFor(() => expect(manager.hasSession("phone-1")).toBe(true));
      await new Promise((r) => setTimeout(r, 30));
    }

    try {
      // 1. Multiple normal background closes NEVER trigger cooldown!
      for (let bgIdx = 0; bgIdx < 3; bgIdx += 1) {
        const sid = `orbis-p2p:bg-close-${bgIdx}`;
        await openAndEstablishHs1(sid);
        manager.handleClose("phone-1", {
          type: "host.p2p.close",
          sessionId: sid,
          reason: "background",
        });
        expect(manager.hasSession("phone-1")).toBe(false);
        nowMs += 500;
      }

      // 2. Two consecutive mobile-reported uplink blackhole `reason: "timeout"` closes within 45s MUST activate 60s cooldown!
      const sid1 = "orbis-p2p:uplink-stall-1";
      await openAndEstablishHs1(sid1);
      manager.handleClose("phone-1", {
        type: "host.p2p.close",
        sessionId: sid1,
        reason: "timeout",
      });
      nowMs += 3_000;

      const sid2 = "orbis-p2p:uplink-stall-2";
      await openAndEstablishHs1(sid2);
      manager.handleClose("phone-1", {
        type: "host.p2p.close",
        sessionId: sid2,
        reason: "timeout",
      });
      nowMs += 3_000;

      // 3. 3rd attempt during 60s cooldown is immediately declined with `host.p2p.close(reason="timeout")` (zero flapping!)
      signaling.length = 0;
      const sid3 = "orbis-p2p:uplink-stall-3";
      await manager.handleOpen("phone-1", {
        type: "host.p2p.open",
        requestId: "req-uplink-3",
        sessionId: sid3,
        candidates: [{ address: "127.0.0.1", port: clientPort, family: "ipv4" }],
      });
      expect(manager.hasSession("phone-1")).toBe(false);
      expect(signaling.some((m) => m.type === "host.p2p.offer")).toBe(false);
      expect(
        signaling.some((m) => m.type === "host.p2p.close" && m.sessionId === sid3 && m.reason === "timeout"),
      ).toBe(true);

      // 4. Once the 120s cooldown expires (`DEFAULT_SESSION_P2P_STALL_COOLDOWN_MS + 1_000`), P2P resumes normally!
      nowMs += 121_000;
      await openAndEstablishHs1("orbis-p2p:uplink-recovered");
      expect(manager.hasSession("phone-1")).toBe(true);
    } finally {
      manager.closeAll();
    }
  });

  it("cancels in-flight handleOpen cleanly without emitting ghost host.p2p.offer when host.p2p.close arrives during async UDP creation", async () => {
    const signaling: Array<Record<string, unknown>> = [];
    const manager = new SessionP2pManager({
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      resolveDevice: () => ({ deviceId: "phone-1" }),
      sendSignaling: (_did, msg) => signaling.push(msg as unknown as Record<string, unknown>),
      onEnvelope: () => {},
      onDeviceOffline: () => {},
    });

    const origCreate = RemoteDesktopUdpTransport.create.bind(RemoteDesktopUdpTransport);
    let notifyCreateEntered!: () => void;
    const createEntered = new Promise<void>((res) => {
      notifyCreateEntered = res;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((res) => {
      releaseCreate = res;
    });
    let createdUdpCloseSpy: ReturnType<typeof vi.spyOn> | undefined;

    const createSpy = vi
      .spyOn(RemoteDesktopUdpTransport, "create")
      .mockImplementation(async (opts) => {
        notifyCreateEntered();
        await createGate;
        const transport = await origCreate(opts);
        createdUdpCloseSpy = vi.spyOn(transport, "close");
        return transport;
      });

    try {
      const sid = "orbis-p2p:cancelled-inflight-01";
      const openTask = manager.handleOpen("phone-1", {
        type: "host.p2p.open",
        requestId: "req-cancel-inflight",
        sessionId: sid,
        candidates: [{ address: "127.0.0.1", port: 54321, family: "ipv4" }],
      });

      await createEntered;
      // Device backgrounds / cancels the exact session while Host is still awaiting initial STUN/UDP creation!
      manager.handleClose("phone-1", {
        type: "host.p2p.close",
        sessionId: sid,
        reason: "background",
      });

      releaseCreate();
      await openTask;

      expect(createdUdpCloseSpy).toHaveBeenCalledTimes(1);
      expect(signaling.some((m) => m.type === "host.p2p.offer")).toBe(false);
      expect(manager.hasSession("phone-1")).toBe(false);
    } finally {
      createSpy.mockRestore();
      manager.closeAll();
    }
  });

  it("reaps un-established UDP sockets on handshakeTimeoutMs or handleRelayPeerAbsent while preserving established P2P sessions", async () => {
    const signaling: Array<Record<string, unknown>> = [];
    const manager = new SessionP2pManager({
      handshakeTimeoutMs: 300,
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      resolveDevice: () => ({ deviceId: "phone-1" }),
      sendSignaling: (_did, msg) => signaling.push(msg as unknown as Record<string, unknown>),
      onEnvelope: () => {},
      onDeviceOffline: () => {},
    });

    try {
      // 1. Un-established open reaped automatically by handshakeTimeoutMs when peer never sends HS1
      await manager.handleOpen("phone-1", {
        type: "host.p2p.open",
        requestId: "req-unest-1",
        sessionId: "orbis-p2p:unest-timeout-1",
        candidates: [{ address: "127.0.0.1", port: 54322, family: "ipv4" }],
      });
      expect(manager.hasSession("phone-1")).toBe(true);
      await vi.waitFor(() => expect(manager.hasSession("phone-1")).toBe(false), { timeout: 1_500 });
      expect(
        signaling.some(
          (m) => m.type === "host.p2p.close" && m.sessionId === "orbis-p2p:unest-timeout-1" && m.reason === "timeout",
        ),
      ).toBe(true);

      // 2. Un-established open reaped immediately when Relay reports peer absence (device_offline)
      await manager.handleOpen("phone-1", {
        type: "host.p2p.open",
        requestId: "req-unest-2",
        sessionId: "orbis-p2p:unest-absent-2",
        candidates: [{ address: "127.0.0.1", port: 54323, family: "ipv4" }],
      });
      expect(manager.hasSession("phone-1")).toBe(true);
      manager.handleRelayPeerAbsent("phone-1");
      expect(manager.hasSession("phone-1")).toBe(false);
    } finally {
      manager.closeAll();
    }
  });
});
