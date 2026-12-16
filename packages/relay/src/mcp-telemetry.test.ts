import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import WebSocket from "ws";
import { createRelayServer, type RelayServer } from "./index.js";
import { decodeTunnelFrame, encodeTunnelFrame, MCP_FRAME_DATA, MCP_FRAME_END, MCP_FRAME_OPEN } from "./mcp-sni-router.js";
import { RelayTelemetry } from "./telemetry.js";

function buildTlsClientHello(serverName: string): Buffer {
  const sniBytes = Buffer.from(serverName, "ascii");
  const sniEntry = Buffer.alloc(3 + sniBytes.length);
  sniEntry[0] = 0x00;
  sniEntry.writeUInt16BE(sniBytes.length, 1);
  sniBytes.copy(sniEntry, 3);

  const sniList = Buffer.alloc(2 + sniEntry.length);
  sniList.writeUInt16BE(sniEntry.length, 0);
  sniEntry.copy(sniList, 2);

  const sniExt = Buffer.alloc(4 + sniList.length);
  sniExt.writeUInt16BE(0x0000, 0);
  sniExt.writeUInt16BE(sniList.length, 2);
  sniList.copy(sniExt, 4);

  const extensionsLen = Buffer.alloc(2);
  extensionsLen.writeUInt16BE(sniExt.length, 0);

  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]), // TLS 1.2 legacy version
    Buffer.alloc(32, 0x11), // Random
    Buffer.from([0x00]), // Session ID len = 0
    Buffer.from([0x00, 0x02, 0x13, 0x01]), // Cipher suites (TLS_AES_128_GCM_SHA256)
    Buffer.from([0x01, 0x00]), // Compression methods
    extensionsLen,
    sniExt,
  ]);

  const handshake = Buffer.alloc(4 + body.length);
  handshake[0] = 0x01; // ClientHello
  handshake[1] = (body.length >> 16) & 0xff;
  handshake[2] = (body.length >> 8) & 0xff;
  handshake[3] = body.length & 0xff;
  body.copy(handshake, 4);

  const record = Buffer.alloc(5 + handshake.length);
  record[0] = 0x16; // Handshake
  record[1] = 0x03;
  record[2] = 0x01;
  record.writeUInt16BE(handshake.length, 3);
  handshake.copy(record, 5);
  return record;
}

describe("Gemini MCP telemetry", () => {
  const servers: RelayServer[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const server of servers.splice(0)) await server.close();
  });

  const login = async (base: string): Promise<string> => {
    const response = await fetch(`${base}/v1/admin/login`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ token: "admin-secret" }),
    });
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")!.split(";")[0]!;
  };

  const openMcpTunnel = async (wsUrl: string, hostId: string, credential: string): Promise<{ socket: WebSocket; hostname: string }> => {
    const socket = new WebSocket(`${wsUrl}/v1/mcp-tunnel`);
    sockets.push(socket);
    await once(socket, "open");
    const registeredPromise = once(socket, "message", { signal: AbortSignal.timeout(3_000) });
    socket.send(JSON.stringify({ type: "mcp.authenticate", hostId, credential }));
    const [raw] = await registeredPromise;
    const msg = JSON.parse(String(raw)) as { type: string; hostname: string };
    expect(msg.type).toBe("mcp.registered");
    return { socket, hostname: msg.hostname };
  };

  it("records local MCP tunnel sessions, unique host hashes, L4 streams, bytes, and overview live counts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orbis-mcp-telemetry-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const stateFile = join(directory, "relay.json");

    const relay = await createRelayServer({
      stateFile,
      adminToken: "admin-secret",
      runtimeCredentials: ["host-secret"],
      mcp: { domains: ["mcp.example.com"], sniHost: "127.0.0.1", sniPort: 0 },
    });
    servers.push(relay);
    const base = relay.url.replace("ws:", "http:");
    const cookie = await login(base);

    const { socket: tunnelWs, hostname } = await openMcpTunnel(relay.url, "host-alpha", "host-secret");

    const replyPayload = Buffer.from("server-hello-ciphertext-payload", "utf8");
    const hostHandled = new Promise<void>((resolve) => {
      let openedStreamId = 0;
      tunnelWs.on("message", (raw, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        const frame = decodeTunnelFrame(buf);
        if (!frame) return;
        if (frame.type === MCP_FRAME_OPEN) {
          openedStreamId = frame.streamId;
        } else if (frame.type === MCP_FRAME_DATA && frame.streamId === openedStreamId) {
          tunnelWs.send(encodeTunnelFrame(MCP_FRAME_DATA, openedStreamId, replyPayload), { binary: true });
          resolve();
        }
      });
    });

    const clientHello = buildTlsClientHello(hostname);
    const tcpClient = createConnection({ host: "127.0.0.1", port: relay.mcpSniPort! });
    await once(tcpClient, "connect");
    const receivedReply = new Promise<Buffer>((resolve) => {
      tcpClient.once("data", (chunk) => resolve(chunk));
    });
    tcpClient.write(clientHello);
    await hostHandled;
    const echoed = await receivedReply;
    expect(echoed.equals(replyPayload)).toBe(true);

    const liveOverview = await fetch(`${base}/v1/admin/overview`, { headers: { cookie } }).then(r => r.json()) as {
      mcp: { enabled: boolean; activeTunnels: number; activeStreams: number; mode: string };
    };
    expect(liveOverview.mcp.enabled).toBe(true);
    expect(liveOverview.mcp.activeTunnels).toBe(1);
    expect(liveOverview.mcp.activeStreams).toBe(1);
    expect(liveOverview.mcp.mode).toBe("local");

    tcpClient.end();
    await once(tcpClient, "close");

    // Reconnect same host: sessions increments, activeHosts / newHosts remain 1.
    const { socket: tunnelWs2 } = await openMcpTunnel(relay.url, "host-alpha", "host-secret");
    tunnelWs2.close();
    await once(tunnelWs2, "close");

    const usage = await fetch(`${base}/v1/admin/usage?granularity=day`, { headers: { cookie } }).then(r => r.json()) as {
      aggregate: Array<{ mcp: Record<string, number> }>;
    };
    const latestMcp = usage.aggregate.at(-1)!.mcp;
    expect(latestMcp.activeHosts).toBe(1);
    expect(latestMcp.newHosts).toBe(1);
    expect(latestMcp.sessions).toBe(2);
    expect(latestMcp.streams).toBe(1);
    expect(latestMcp.uploadBytes).toBe(clientHello.length);
    expect(latestMcp.downloadBytes).toBe(replyPayload.length);
    expect(latestMcp.totalBytes).toBe(clientHello.length + replyPayload.length);
    expect(latestMcp.tunnelsPeak).toBeGreaterThanOrEqual(1);
    expect(latestMcp.streamsPeak).toBeGreaterThanOrEqual(1);

    // Ensure no raw hostId or hostname is persisted in the telemetry database.
    await relay.close();
    servers.pop();
    const db = new DatabaseSync(`${stateFile}.telemetry.sqlite`);
    const dump = JSON.stringify([
      db.prepare("SELECT * FROM mcp_host_profiles").all(),
      db.prepare("SELECT * FROM mcp_host_periods").all(),
    ]);
    db.close();
    expect(dump).not.toContain("host-alpha");
    expect(dump).not.toContain(hostname);
  });

  it("reports anonymized MCP telemetry from a split MCP Relay node to the Main Relay", async () => {
    const mainRelay = await createRelayServer({
      adminToken: "admin-secret",
      runtimeCredentials: ["host-secret"],
      mcpVerifySecret: "split-shared-secret",
    });
    servers.push(mainRelay);
    const mainBase = mainRelay.url.replace("ws:", "http:");
    const cookie = await login(mainBase);

    // Endpoint enforces shared secret and payload validation.
    expect((await fetch(`${mainBase}/v1/mcp/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessions: 1 }),
    })).status).toBe(401);
    expect((await fetch(`${mainBase}/v1/mcp/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-orbis-mcp-verify-secret": "split-shared-secret" },
      body: JSON.stringify({ activeHostHashes: ["not-a-sha256-hash"] }),
    })).status).toBe(400);

    // Split MCP Relay derives /v1/mcp/telemetry automatically from mcpAuthVerifyUrl.
    const mcpRelay = await createRelayServer({
      mcp: { domains: ["mcp.example.com"], sniHost: "127.0.0.1", sniPort: 0 },
      mcpAuthVerifyUrl: `${mainBase}/v1/mcp/verify-host`,
      mcpVerifySecret: "split-shared-secret",
      mcpTelemetryReportIntervalMs: 50,
    });
    servers.push(mcpRelay);

    const { socket: tunnelWs, hostname } = await openMcpTunnel(mcpRelay.url, "host-remote", "host-secret");
    const replyPayload = Buffer.from("remote-reply-bytes", "utf8");
    tunnelWs.on("message", (raw, isBinary) => {
      if (!isBinary) return;
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const frame = decodeTunnelFrame(buf);
      if (frame?.type === MCP_FRAME_DATA) {
        tunnelWs.send(encodeTunnelFrame(MCP_FRAME_DATA, frame.streamId, replyPayload), { binary: true });
        tunnelWs.send(encodeTunnelFrame(MCP_FRAME_END, frame.streamId), { binary: true });
      }
    });

    const clientHello = buildTlsClientHello(hostname);
    const tcpClient = createConnection({ host: "127.0.0.1", port: mcpRelay.mcpSniPort! });
    await once(tcpClient, "connect");
    const replyPromise = once(tcpClient, "data", { signal: AbortSignal.timeout(3_000) });
    tcpClient.write(clientHello);
    await replyPromise;
    tcpClient.end();

    // Wait briefly for the periodic split-node telemetry push.
    let latestMcp: Record<string, number> = {};
    for (let attempt = 0; attempt < 30; attempt++) {
      const usage = await fetch(`${mainBase}/v1/admin/usage?granularity=day`, { headers: { cookie } }).then(r => r.json()) as {
        aggregate: Array<{ mcp: Record<string, number> }>;
      };
      latestMcp = usage.aggregate.at(-1)?.mcp ?? {};
      if ((latestMcp.streams ?? 0) >= 1 && (latestMcp.downloadBytes ?? 0) >= replyPayload.length) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(latestMcp.activeHosts).toBe(1);
    expect(latestMcp.newHosts).toBe(1);
    expect(latestMcp.sessions).toBe(1);
    expect(latestMcp.streams).toBe(1);
    expect(latestMcp.uploadBytes).toBe(clientHello.length);
    expect(latestMcp.downloadBytes).toBe(replyPayload.length);

    const overview = await fetch(`${mainBase}/v1/admin/overview`, { headers: { cookie } }).then(r => r.json()) as {
      mcp: { enabled: boolean; activeTunnels: number; mode: string; lastReportedAt: number | null };
    };
    expect(overview.mcp.enabled).toBe(true);
    expect(overview.mcp.activeTunnels).toBe(1);
    expect(overview.mcp.mode).toBe("remote");
    expect(overview.mcp.lastReportedAt).toBeTypeOf("number");
  });

  it("migrates legacy telemetry SQLite databases without mcp_* columns seamlessly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orbis-mcp-telemetry-migrate-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const dbPath = join(directory, "legacy.telemetry.sqlite");

    const now = Date.now();
    const dayStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE period_totals (
        granularity TEXT NOT NULL,
        bucket_start INTEGER NOT NULL,
        active_users INTEGER NOT NULL DEFAULT 0,
        new_users INTEGER NOT NULL DEFAULT 0,
        returning_users INTEGER NOT NULL DEFAULT 0,
        paired_devices INTEGER NOT NULL DEFAULT 0,
        new_host_registrations INTEGER NOT NULL DEFAULT 0,
        registration_starts INTEGER NOT NULL DEFAULT 0,
        pairing_codes INTEGER NOT NULL DEFAULT 0,
        sessions INTEGER NOT NULL DEFAULT 0,
        connected_ms INTEGER NOT NULL DEFAULT 0,
        messages INTEGER NOT NULL DEFAULT 0,
        upload_bytes INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        active_message_seconds INTEGER NOT NULL DEFAULT 0,
        upload_rate_histogram TEXT NOT NULL DEFAULT '{}',
        download_rate_histogram TEXT NOT NULL DEFAULT '{}',
        combined_rate_histogram TEXT NOT NULL DEFAULT '{}',
        upload_peak_bytes INTEGER NOT NULL DEFAULT 0,
        download_peak_bytes INTEGER NOT NULL DEFAULT 0,
        combined_peak_bytes INTEGER NOT NULL DEFAULT 0,
        website_page_views INTEGER NOT NULL DEFAULT 0,
        download_requests INTEGER NOT NULL DEFAULT 0,
        download_bytes_served INTEGER NOT NULL DEFAULT 0,
        downloads_windows INTEGER NOT NULL DEFAULT 0,
        downloads_macos INTEGER NOT NULL DEFAULT 0,
        downloads_android INTEGER NOT NULL DEFAULT 0,
        downloads_ios INTEGER NOT NULL DEFAULT 0,
        downloads_other INTEGER NOT NULL DEFAULT 0,
        resource_samples INTEGER NOT NULL DEFAULT 0,
        cpu_percent_sum REAL NOT NULL DEFAULT 0,
        cpu_percent_peak REAL NOT NULL DEFAULT 0,
        rss_bytes_sum INTEGER NOT NULL DEFAULT 0,
        rss_bytes_peak INTEGER NOT NULL DEFAULT 0,
        heap_used_bytes_sum INTEGER NOT NULL DEFAULT 0,
        heap_used_bytes_peak INTEGER NOT NULL DEFAULT 0,
        connected_devices_peak INTEGER NOT NULL DEFAULT 0,
        connected_hosts_peak INTEGER NOT NULL DEFAULT 0,
        event_loop_p95_ms_peak REAL NOT NULL DEFAULT 0,
        event_loop_max_ms_peak REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (granularity, bucket_start)
      ) WITHOUT ROWID;
      INSERT INTO period_totals(granularity, bucket_start, website_page_views) VALUES ('day', ${dayStart}, 42);
    `);
    legacyDb.close();

    const telemetry = new RelayTelemetry(dbPath);
    try {
      telemetry.startMcpSession("legacy-host", "sess-1", 1, now);
      telemetry.recordMcpStreamOpen("legacy-host", 2, now);
      telemetry.recordMcpTraffic("upload", 1024, now);
      telemetry.recordMcpTraffic("download", 2048, now);
      telemetry.endMcpSession("sess-1", now + 5_000);
      const snap = await telemetry.snapshot("day") as { aggregate: Array<{ websitePageViews: number; mcp: Record<string, number> }> };
      const row = snap.aggregate.at(-1)!;
      expect(row.websitePageViews).toBe(42);
      expect(row.mcp.activeHosts).toBe(1);
      expect(row.mcp.newHosts).toBe(1);
      expect(row.mcp.sessions).toBe(1);
      expect(row.mcp.connectedSeconds).toBe(5);
      expect(row.mcp.streams).toBe(1);
      expect(row.mcp.uploadBytes).toBe(1024);
      expect(row.mcp.downloadBytes).toBe(2048);
      expect(row.mcp.tunnelsPeak).toBe(1);
      expect(row.mcp.streamsPeak).toBe(2);
    } finally {
      await telemetry.close();
    }
  });
});
