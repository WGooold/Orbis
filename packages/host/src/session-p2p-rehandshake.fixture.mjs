// Isolated peer for both native test runners. A TCP cut and endpoint-dependent UDP
// forwarding are the only network faults. Neither signaling nor probes come from stdin.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateHostIdentity, saveDeviceStore } from "@orbis/e2e";
import { createRelayServer } from "../../relay/dist/index.js";
import { DeviceLink } from "../dist/device-link.js";
import { HostService } from "../dist/host-service.js";
import { decodeRemoteDesktopUdpPacket, decodeUdpKcpDatagram } from "../dist/remote-desktop-udp.js";

const loopback = "127.0.0.1", deviceId = "roaming-phone";
const dir = await mkdtemp(join(tmpdir(), "orbis-rehandshake-"));
const { hostId } = await loadOrCreateHostIdentity({ dir });
const pskRoot = Buffer.alloc(32, 7).toString("base64url");
await saveDeviceStore(dir, { version: 1, devices: [{ deviceId, label: "Mobile", devicePub: Buffer.alloc(32, 9).toString("base64url"), pskRoot, createdAt: 1, revoked: false }] });
const relay = await createRelayServer({ port: 0, runtimeCredentials: ["host-cred"],
  deviceCredentials: [{ deviceId, hostId, name: "Mobile", credential: deviceId }] });
let phone;
const proxy = createServer(socket => {
  phone = socket;
  const upstream = connect(Number(new URL(relay.url).port), loopback);
  socket.on("error", () => socket.destroy()).on("close", () => upstream.destroy());
  upstream.on("error", () => upstream.destroy()).on("close", () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
});
proxy.listen(0, loopback);
await once(proxy, "listening");
const events = [];
const links = [];
let generation = 1, offer, started, firstEcho = false, nominated = false;
const record = event => {
  if (!events.includes(event)) {
    events.push(event);
    if (process.env.ORBIS_TRACE_ROAMING) console.error(event);
  }
};
// Two different WAN endpoints. Retiring the first drops both directions, including
// keepalives. A Host punch cannot open the replacement endpoint for the phone.
const endpoints = await Promise.all([1, 2].map(async gen => {
  const socket = createSocket("udp4");
  socket.bind(0, loopback);
  await once(socket, "listening");
  const endpoint = { socket, port: socket.address().port };
  socket.on("message", (packet, src) => {
    if (generation !== gen || !endpoint.hostPort) return;
    if (src.port === endpoint.hostPort) {
      if (!endpoint.phone) return;
      const segment = packet[4] === 8 && verifyConv(packet, "down");
      socket.send(packet, endpoint.phone.port, endpoint.phone.address, error => {
        assert.ifError(error);
        // Cut an established, drained connection. The first echo's KCP ACK is
        // queued before DeviceLink handles the echo, but still in this UDP proxy.
        if (generation === 1 && firstEcho && segment && segment[4] === 82) {
          started = Date.now();
          generation = 2;
          record("cut");
          phone.destroy();
        }
      });
    } else {
      if (packet[4] === 1) {
        const ping = decodeRemoteDesktopUdpPacket(packet, Buffer.from(offer.sessionKey, "base64url"));
        if (gen === 2) {
          if (!ping.nominate) record("check");
          else if (!nominated) {
            assert(events.includes("check"));
            nominated = true;
            record("nominate");
            // A fresh authenticated ping echo, not just two UDP datagrams, proves
            // the retained KCP streams carry application frames both ways.
            setTimeout(() => links[0].probeNow(), 100);
          }
        }
        endpoint.phone = src;
      }
      if (packet[4] === 8) verifyConv(packet, "up");
      socket.send(packet, endpoint.hostPort, loopback);
    }
  });
  return endpoint;
}));
function verifyConv(packet, direction) {
  const segment = decodeUdpKcpDatagram(packet, offer.sessionKey);
  assert.equal(segment.readUInt32LE(), offer.conv);
  record(`kcp-${direction}-${generation}`);
  return segment;
}
// Observe HostService after its visibility check, before DeviceLink seals the
// original payload on the selected channel. Only translate private UDP addresses.
const sendOn = DeviceLink.prototype.sendOn;
DeviceLink.prototype.sendOn = function (path, payload, ...args) {
  const msg = JSON.parse(Buffer.from(payload).toString());
  if (msg.type === "device.ready" && path === "relay") {
    const confirmed = msg.deviceFeatures?.includes("host.p2p.v2");
    record(`${confirmed ? "confirmed" : "initial"}-${generation}`);
    if (generation === 2) assert.equal(this.active, "p2p");
  }
  if (msg.type === "host.p2p.offer" || msg.type === "host.p2p.candidates") {
    assert.equal(path, "relay");
    if (msg.type === "host.p2p.offer") {
      assert(!offer);
      offer = msg;
      links.push(this);
    }
    assert.equal(msg.sessionId, offer.sessionId);
    const gen = msg.candidateGeneration;
    const endpoint = endpoints[gen - 1];
    endpoint.hostPort = msg.candidates[0].port;
    msg.candidates = [{ address: loopback, port: endpoint.port, family: "ipv4" }];
    payload = Buffer.from(JSON.stringify(msg));
    record(`candidates-${gen}`);
  }
  return sendOn.call(this, path, payload, ...args);
};
const handle = DeviceLink.prototype.handle;
DeviceLink.prototype.handle = function (path, env, ...args) {
  const accepted = handle.call(this, path, env, ...args);
  if (accepted && path === "p2p" && env.hdr.k === "ping") {
    if (generation === 1) firstEcho = true;
    else if (nominated && !events.includes("recovered")) {
      assert.equal(this, links[0]);
      assert.equal(this.active, "p2p");
      record("recovered");
      console.log(JSON.stringify({ events, elapsed: Date.now() - started, sessionId: offer.sessionId, conv: offer.conv }));
    }
  }
  return accepted;
};
const host = await HostService.create({ relayUrl: relay.url, credential: "host-cred", stateDir: dir,
  openClaw: false, opencodeConnection: false, lan: false, reconnect: false, probeIntervalMs: 0,
  log: line => { if (process.env.ORBIS_TRACE_ROAMING) console.error(line); },
  onPathChange: (_, change) => { if (change.to === "p2p") setTimeout(() => links[0].probeNow(), 300); },
  sessionP2pUdpOptions: {
    ipv4Interfaces: () => ({ en0: [{ address: `192.168.${generation}.4`, family: "IPv4", internal: false, netmask: "255.255.255.0" }] }),
    mapIpv4BindAddress: () => loopback, includeLoopbackCandidates: true,
    bindAddress6: false, stunServers: false, natPmpGateway: false,
    sendHook(socket, packet, port) {
      const endpoint = endpoints[generation - 1];
      if (endpoint.phone && port === endpoint.port) socket.send(packet, port, loopback);
      else if (generation === 2 && !endpoint.phone && socket.address().port !== endpoints[0].hostPort) record("filtered");
    },
  },
});
try {
  await host.start();
  console.log(JSON.stringify({ hostId, deviceId, pskRoot, relayUrl: `ws://${loopback}:${proxy.address().port}` }));
  process.stdin.resume();
  await once(process.stdin, "end");
  if (!events.includes("recovered")) console.error("Incomplete roaming:", events);
} finally {
  phone?.destroy();
  proxy.close();
  for (const ep of endpoints) ep.socket.close();
  await host.stop();
  await relay.close();
  await rm(dir, { recursive: true, force: true });
}
