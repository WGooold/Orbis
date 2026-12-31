import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import WebSocket from "ws";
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
  HOST_FEATURE_DESKTOP_STAGE,
  HOST_FEATURE_P2P_V2,
  HOST_FEATURE_REMOTE_DESKTOP,
  HOST_FEATURE_SESSION_P2P,
  KcpSession,
  PROTOCOL_VERSION,
  encodeLengthPrefixedFrame,
  fragmentEnvelope,
  type EnvelopeV2,
  type HostDesktopStateMessage,
  type HostP2pOfferMessage,
} from "@orbis/protocol";
import { createRelayServer, type RelayServer } from "@orbis/relay";
import { HostService } from "./host-service.js";
import type { DesktopHelperDriver } from "./remote-desktop-helper-client.js";
import { RemoteDesktopManager } from "./remote-desktop-manager.js";
import {
  encodeUdpHandshakePing,
  encodeUdpKcpDatagram,
} from "./remote-desktop-udp.js";
import {
  RuntimeTelemetryReporter,
  type RuntimeTelemetryPayload,
} from "./runtime-telemetry.js";

function buildStageMockHelper(): DesktopHelperDriver {
  let running = false;
  let stageMode: "desktop" | "stage" = "desktop";
  return {
    get isRunning() {
      return running;
    },
    setCallbacks: () => {},
    probe: async () => ({
      displays: [
        {
          id: "1",
          name: "Primary",
          width: 1920,
          height: 1080,
          physicalWidth: 3840,
          physicalHeight: 2160,
          scaleFactor: 2,
          originX: 0,
          originY: 0,
          isPrimary: true,
        },
      ],
      permissions: { screenRecording: "granted", accessibility: "granted" },
      supportedCodecs: ["h264", "jpeg"],
      capabilities: ["stage_core"],
    }),
    startStream: async (params) => {
      running = true;
      return {
        displayId: params.displayId ?? (stageMode === "stage" ? "stage-virtual-1" : "1"),
        codec: "h264",
        width: 1280,
        height: 720,
      };
    },
    configureStream: async () => {},
    stopStream: async () => {
      running = false;
    },
    stop: async () => {
      running = false;
    },
    sendInput: async () => {},
    clipboard: async () => ({ ok: true, text: "" }),
    screenshot: async () => ({
      displayId: "1",
      width: 100,
      height: 100,
      logicalWidth: 100,
      logicalHeight: 100,
      scaleFactor: 1,
      originX: 0,
      originY: 0,
      mimeType: "image/jpeg",
      dataBase64: "",
    }),
    stageConfigure: async (params) => {
      if (params.stageMode === "stage") {
        stageMode = "stage";
        return {
          ok: true,
          mode: "stage",
          backend: "cg_virtual_display",
          displayId: "stage-virtual-1",
          activeWindowId: "win-1",
          activePid: 4242,
          activeAppName: "Notes",
          activeBundleId: "com.apple.Notes",
          shownArea: { x: 0, y: 0, width: 390, height: 844 },
        };
      }
      stageMode = "desktop";
      return {
        ok: true,
        mode: "desktop",
        backend: "desktop",
        activeWindowId: null,
      };
    },
    stageLauncherList: async () => ({ windows: [], apps: [] }),
    stageWindowAction: async (params) => ({ ok: true, action: params.action }),
  };
}

describe("RuntimeTelemetryReporter & Host -> Relay Stage/P2P E2E", () => {
  const relays: RelayServer[] = [];
  const hosts: HostService[] = [];
  const sockets: WebSocket[] = [];
  const udpSockets: Array<ReturnType<typeof createSocket>> = [];

  afterEach(async () => {
    for (const sock of udpSockets.splice(0)) {
      sock.removeAllListeners();
      try { sock.close(); } catch { /* ignore */ }
    }
    for (const ws of sockets.splice(0)) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    for (const host of hosts.splice(0)) await host.stop();
    for (const relay of relays.splice(0)) await relay.close();
  });

  it("coalesces Stage sessions/durations and P2P successes, retries transient errors, and disables on 404", async () => {
    let clock = 1_000;
    const payloads: RuntimeTelemetryPayload[] = [];
    let nextStatus = 503;

    const reporter = new RuntimeTelemetryReporter({
      hostId: "host-1",
      now: () => clock,
      coalesceMs: 10_000,
      retryMs: 10_000,
      send: async (payload) => {
        payloads.push(structuredClone(payload));
        return nextStatus;
      },
    });

    reporter.setConnected(true);
    reporter.recordP2pSuccess("dev-1", "session");
    reporter.recordStageStart("dev-1", "rd-1");
    // Same (deviceId, sessionId) resize/reconfigure must not double-count stageSessions.
    reporter.recordStageStart("dev-1", "rd-1");
    clock += 15_000;
    reporter.recordStageEnd("dev-1", "rd-1");
    reporter.recordP2pSuccess("dev-1", "desktop");

    // Transient 503 preserves the exact same `reportId` batch for idempotent retry.
    await reporter.flush();
    expect(payloads).toHaveLength(1);
    const firstReportId = payloads[0]!.reportId;
    expect(firstReportId).toMatch(/^[a-zA-Z0-9_-]{8,}$/u);
    expect(payloads[0]).toEqual({
      hostId: "host-1",
      reportId: firstReportId,
      devices: [
        {
          deviceId: "dev-1",
          occurredAt: 16_000,
          stageSessions: 1,
          stageConnectedMs: 15_000,
          p2pSessionSuccesses: 1,
          p2pDesktopSuccesses: 1,
        },
      ],
    });

    nextStatus = 200;
    await reporter.flush();
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toEqual(payloads[0]);

    // Laptop lid sleep (8h jump > 2x 60s checkpoint) clamps active duration instead of inflating by 8h,
    // splits cross-hour offline usage into real UTC hour buckets, and flushes best-effort on close() even if WS is offline.
    clock = Date.UTC(2026, 11, 30, 23, 59, 0);
    reporter.setConnected(false);
    reporter.recordStageStart("dev-1", "rd-sleep");
    clock += 8 * 3_600_000; // 8 hours suspended -> capped to maxSliceMs (120_000ms) across 07:57..07:59 UTC
    reporter.recordStageEnd("dev-1", "rd-sleep");
    await reporter.flush(); // still offline -> not sent yet
    expect(payloads).toHaveLength(2);

    reporter.setConnected(true);
    await reporter.flush();
    expect(payloads).toHaveLength(3);
    const totalClampedMs = payloads[2]!.devices.reduce((sum, d) => sum + d.stageConnectedMs, 0);
    expect(totalClampedMs).toBe(120_000);

    // Legacy 404 Relay disables further sends until next reconnect.
    nextStatus = 404;
    reporter.recordP2pSuccess("dev-1", "session");
    await reporter.flush();
    expect(payloads).toHaveLength(4);

    nextStatus = 200;
    reporter.recordP2pSuccess("dev-1", "session");
    await reporter.flush();
    expect(payloads).toHaveLength(4);

    // Reconnecting re-enables reporting, and close() flushes best-effort even if WS drops first.
    reporter.setConnected(false);
    reporter.setConnected(true);
    reporter.recordP2pSuccess("dev-1", "session");
    reporter.setConnected(false);
    await reporter.close();
    expect(payloads).toHaveLength(5);
    expect(payloads[4]!.devices[0]!.p2pSessionSuccesses).toBe(1);
  });

  it("reports real SessionP2P KCP hole-punching, Desktop UDP P2P activation, and Native Mode usage to Relay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-host-stage-p2p-e2e-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const hostStateDir = join(dir, "host-state");
    const relayStateFile = join(dir, "relay.json");
    const hostIdentity = await loadOrCreateHostIdentity({
      dir: hostStateDir,
      hostName: "Telemetry Mac",
    });
    const pskRoot = randomBytes(32);
    const deviceId = "phone_telemetry_e2e";

    await saveDeviceStore(hostStateDir, {
      version: 1,
      devices: [
        {
          deviceId,
          devicePub: randomBytes(32).toString("base64url"),
          pskRoot: pskRoot.toString("base64url"),
          label: "My iPhone",
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    const relay = await createRelayServer({
      port: 0,
      stateFile: relayStateFile,
      adminToken: "admin-secret",
      runtimeCredentials: ["host-secret"],
      deviceCredentials: [
        {
          deviceId,
          credential: "phone-secret",
          name: "My iPhone",
          hostId: hostIdentity.hostId,
        },
      ],
    });
    relays.push(relay);

    const desktopManager = new RemoteDesktopManager({
      stateDir: hostStateDir,
      platform: "darwin",
      helper: buildStageMockHelper(),
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
    });

    const host = await HostService.create({
      stateDir: hostStateDir,
      relayUrl: relay.url,
      credential: "host-secret",
      openClaw: false,
      opencodeConnection: false,
      lan: false,
      loopback: false,
      reconnect: false,
      probeIntervalMs: 0,
      remoteDesktopManager: desktopManager,
      sessionP2pUdpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      telemetryCoalesceMs: 25,
    });
    hosts.push(host);
    await host.start();

    // Connect paired mobile client over Relay and complete E2EE handshake.
    const deviceWs = new WebSocket(`${relay.url}/v1/device`);
    sockets.push(deviceWs);
    await once(deviceWs, "open");
    const authReply = once(deviceWs, "message");
    deviceWs.send(JSON.stringify({
      type: "device.authenticate",
      protocolVersion: PROTOCOL_VERSION,
      credential: "phone-secret",
    }));
    await authReply;

    const relayHs = new DeviceHandshake(pskRoot);
    const relayReassembler = new EnvelopeReassembler();
    let relayChannel: E2eChannel | undefined;
    const inbox: Array<Record<string, unknown>> = [];
    let inboxWaiter: (() => void) | undefined;

    const waitForMessage = async <T extends Record<string, unknown>>(
      predicate: (msg: Record<string, unknown>) => msg is T,
    ): Promise<T> => {
      const deadline = Date.now() + 6_000;
      while (Date.now() < deadline) {
        const idx = inbox.findIndex(predicate);
        if (idx >= 0) return inbox.splice(idx, 1)[0] as T;
        await new Promise<void>((resolve) => {
          inboxWaiter = resolve;
          setTimeout(resolve, 40);
        });
      }
      throw new Error("Timed out waiting for Host E2EE message");
    };

    let resolveRelayReady!: () => void;
    const relayReadyPromise = new Promise<void>((resolve) => {
      resolveRelayReady = resolve;
    });

    deviceWs.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = relayReassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = relayHs.accept(hs2);
          relayChannel = new E2eChannel({ keys: relayHs.keys, role: "device" });
          deviceWs.send(JSON.stringify({
            type: "v2.frame",
            protocolVersion: PROTOCOL_VERSION,
            envelope: buildHandshakeEnvelope({
              room: hostIdentity.hostId,
              from: deviceId,
              to: hostIdentity.hostId,
              body: hs3,
            }),
          }));
          resolveRelayReady();
        }
        return;
      }
      if (!relayChannel) return;
      const opened = relayChannel.open(full);
      if (!opened) return;
      if (full.hdr.k === "data") {
        inbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
        inboxWaiter?.();
      }
    });

    deviceWs.send(JSON.stringify({
      type: "v2.frame",
      protocolVersion: PROTOCOL_VERSION,
      envelope: buildHandshakeEnvelope({
        room: hostIdentity.hostId,
        from: deviceId,
        to: hostIdentity.hostId,
        body: relayHs.start(),
      }),
    }));
    await relayReadyPromise;

    const sendE2ee = (ch: "ctl" | "msg", payload: Record<string, unknown>) => {
      const env = relayChannel!.seal(
        {
          k: "data",
          room: hostIdentity.hostId,
          from: deviceId,
          to: hostIdentity.hostId,
          ch,
          n: relayChannel!.nextSequence(ch),
        },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      deviceWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
    };

    // Negotiate Stage, Remote Desktop, and Session P2P features.
    sendE2ee("ctl", {
      type: "device.features",
      features: [
        HOST_FEATURE_REMOTE_DESKTOP,
        HOST_FEATURE_DESKTOP_STAGE,
        HOST_FEATURE_SESSION_P2P,
        HOST_FEATURE_P2P_V2,
      ],
    });
    await waitForMessage(
      (m): m is Record<string, unknown> =>
        m.type === "device.ready" &&
        Array.isArray(m.deviceFeatures) &&
        m.deviceFeatures.includes(HOST_FEATURE_DESKTOP_STAGE),
    );

    // 1. Punch SessionP2P (UDP ORBU + KCP + E2EE HS1).
    const clientSessionUdp = createSocket("udp4");
    udpSockets.push(clientSessionUdp);
    await new Promise<void>((resolve) => clientSessionUdp.bind(0, "127.0.0.1", () => resolve()));
    const clientSessionPort = clientSessionUdp.address().port;

    sendE2ee("ctl", {
      type: "host.p2p.open",
      requestId: "p2p-req-1",
      sessionId: "orbis-p2p:test-1",
      candidates: [{ family: "ipv4", address: "127.0.0.1", port: clientSessionPort }],
      candidateGeneration: 1,
      supportsExplicitNomination: true,
    });
    const p2pOffer = await waitForMessage((m): m is HostP2pOfferMessage => m.type === "host.p2p.offer");
    const hostP2pCand = p2pOffer.candidates.find((c) => c.address === "127.0.0.1")!;
    expect(hostP2pCand).toBeDefined();

    const p2pHs = new DeviceHandshake(pskRoot);
    const clientKcp = new KcpSession({
      conv: p2pOffer.conv,
      onOutput: (compound) => {
        const pkt = encodeUdpKcpDatagram(p2pOffer.sessionKey, compound);
        clientSessionUdp.send(pkt, hostP2pCand.port, hostP2pCand.address);
      },
    });
    let p2pKcpReplySeen = false;
    clientSessionUdp.on("message", (msg) => {
      if (msg.length >= 8 && msg[4] === 8) {
        p2pKcpReplySeen = true;
      }
    });

    // Nominate UDP tuple and send KCP `HS1` frame to complete SessionP2P hole-punching!
    clientSessionUdp.send(
      encodeUdpHandshakePing(p2pOffer.sessionKey, p2pOffer.token, 1, true),
      hostP2pCand.port,
      hostP2pCand.address,
    );
    const hs1Env = buildHandshakeEnvelope({
      room: hostIdentity.hostId,
      from: deviceId,
      to: hostIdentity.hostId,
      body: p2pHs.start(),
    });
    for (const piece of fragmentEnvelope(hs1Env)) {
      clientKcp.send(
        encodeLengthPrefixedFrame(JSON.stringify({
          type: "v2.frame",
          protocolVersion: PROTOCOL_VERSION,
          envelope: piece,
        })),
        Date.now(),
      );
    }
    clientKcp.flush(Date.now());

    // Wait for Host to reply with KCP HS2, proving SessionP2P HS1 was verified.
    const kcpDeadline = Date.now() + 4_000;
    while (!p2pKcpReplySeen && Date.now() < kcpDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(p2pKcpReplySeen).toBe(true);

    // Simulate a NAT port rebind on the same SessionP2P session — must NOT double-count!
    const rebindSessionUdp = createSocket("udp4");
    udpSockets.push(rebindSessionUdp);
    await new Promise<void>((resolve) => rebindSessionUdp.bind(0, "127.0.0.1", () => resolve()));
    rebindSessionUdp.send(
      encodeUdpHandshakePing(p2pOffer.sessionKey, p2pOffer.token, 2, true),
      hostP2pCand.port,
      hostP2pCand.address,
    );

    // 2. Start Remote Desktop in Native Mode (`stageMode: "stage"`) and punch Desktop UDP P2P!
    const clientDesktopUdp = createSocket("udp4");
    udpSockets.push(clientDesktopUdp);
    await new Promise<void>((resolve) => clientDesktopUdp.bind(0, "127.0.0.1", () => resolve()));
    const clientDesktopPort = clientDesktopUdp.address().port;

    sendE2ee("ctl", {
      type: "host.desktop.start",
      requestId: "rd-start-1",
      sessionId: "orbis-desktop:stage-1",
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
      udpCandidates: [{ family: "ipv4", address: "127.0.0.1", port: clientDesktopPort }],
      udpCandidateGeneration: 1,
      udpSupportsExplicitNomination: true,
    });
    const rdState = await waitForMessage(
      (m): m is HostDesktopStateMessage =>
        m.type === "host.desktop.state" && m.requestId === "rd-start-1",
    );
    expect(rdState.stage?.mode).toBe("stage");
    const rdOffer = rdState.udpOffer!;
    const hostRdCand = rdOffer.candidates.find((c) => c.address === "127.0.0.1")!;
    expect(hostRdCand).toBeDefined();

    // Nominate Desktop UDP path (and then rebind from a second port to ensure zero double-counting!).
    clientDesktopUdp.send(
      encodeUdpHandshakePing(rdOffer.sessionKey, rdOffer.token, 1, true),
      hostRdCand.port,
      hostRdCand.address,
    );
    await waitForMessage(
      (m): m is HostDesktopStateMessage =>
        m.type === "host.desktop.state" && m.transportMode === "udp_p2p",
    );
    const rebindDesktopUdp = createSocket("udp4");
    udpSockets.push(rebindDesktopUdp);
    await new Promise<void>((resolve) => rebindDesktopUdp.bind(0, "127.0.0.1", () => resolve()));
    rebindDesktopUdp.send(
      encodeUdpHandshakePing(rdOffer.sessionKey, rdOffer.token, 2, true),
      hostRdCand.port,
      hostRdCand.address,
    );

    // Resize viewport inside same Stage session: must NOT increment stageSessions a second time!
    sendE2ee("ctl", {
      type: "host.desktop.configure",
      requestId: "rd-resize-1",
      sessionId: "orbis-desktop:stage-1",
      stageMode: "stage",
      viewportPoints: { width: 844, height: 390, scale: 3 },
    });
    await waitForMessage(
      (m): m is HostDesktopStateMessage =>
        m.type === "host.desktop.state" && m.requestId === "rd-resize-1",
    );

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    // Stop Stage session and shut down Host cleanly (flushing final telemetry).
    sendE2ee("ctl", {
      type: "host.desktop.stop",
      sessionId: "orbis-desktop:stage-1",
    });
    await waitForMessage((m): m is Record<string, unknown> => m.type === "host.desktop.ended");

    await host.stop();
    hosts.pop();

    // Query Relay Admin Usage API and verify exact Stage & P2P counts for `phone_telemetry_e2e`!
    const httpBase = relay.url.replace("ws:", "http:");
    const loginRes = await fetch(`${httpBase}/v1/admin/login`, {
      method: "POST",
      headers: { origin: httpBase, "content-type": "application/json" },
      body: JSON.stringify({ token: "admin-secret" }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const usage = await fetch(`${httpBase}/v1/admin/usage?granularity=day`, {
      headers: { cookie },
    }).then((r) => r.json()) as {
      aggregate: Array<{
        stage: { activeUsers: number; sessions: number; connectedSeconds: number };
        p2p: { activeUsers: number; successes: number; sessionSuccesses: number; desktopSuccesses: number };
      }>;
      users: Array<{
        deviceId: string;
        metrics: {
          stage: { sessions: number; connectedSeconds: number };
          p2p: { successes: number; sessionSuccesses: number; desktopSuccesses: number };
        };
        totals: {
          stageSessions: number;
          stageConnectedSeconds: number;
          p2pSuccesses: number;
          p2pSessionSuccesses: number;
          p2pDesktopSuccesses: number;
        };
      }>;
    };

    const latest = usage.aggregate.at(-1)!;
    expect(latest.stage.activeUsers).toBe(1);
    expect(latest.stage.sessions).toBe(1);
    expect(latest.stage.connectedSeconds).toBeGreaterThanOrEqual(1);
    expect(latest.p2p).toEqual({
      activeUsers: 1,
      successes: 2,
      sessionSuccesses: 1,
      desktopSuccesses: 1,
    });

    const userEntry = usage.users.find((u) => u.deviceId === deviceId)!;
    expect(userEntry.metrics.stage.sessions).toBe(1);
    expect(userEntry.metrics.stage.connectedSeconds).toBeGreaterThanOrEqual(1);
    expect(userEntry.metrics.p2p).toEqual({
      successes: 2,
      sessionSuccesses: 1,
      desktopSuccesses: 1,
    });
    expect(userEntry.totals.p2pSuccesses).toBe(2);
    expect(userEntry.totals.p2pSessionSuccesses).toBe(1);
    expect(userEntry.totals.p2pDesktopSuccesses).toBe(1);
    expect(userEntry.totals.stageSessions).toBe(1);
  });
});
