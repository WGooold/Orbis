// Loopback peer for SessionP2PTransportTests. Only signal delivery and address translation are
// simulated: both peers run their production UDP, nomination, KCP and E2EE implementations.
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { E2eChannel, HostHandshake, buildHandshakeEnvelope, readHandshakeEnvelope } from "@orbis/e2e";
import { SessionP2pManager } from "../dist/session-p2p-manager.js";
import { decodeRemoteDesktopUdpPacket, decodeUdpHandshakePong } from "../dist/remote-desktop-udp.js";

const host = "roaming-host", phone = "roaming-phone", loopback = "127.0.0.1";
const handshake = new HostHandshake(Buffer.alloc(32, 7));
const emit = message => console.log(JSON.stringify(message));
const candidate = socket => ({ address: loopback, family: "ipv4", port: socket.address().port });
async function bind(receive) {
  const socket = createSocket("udp4").on("message", receive);
  socket.bind(0, loopback);
  await once(socket, "listening");
  return socket;
}

let nic = "192.168.10.4", offer, hostPort, phonePort, channel;
function fromPhone(packet, source) {
  phonePort = source.port;
  if (packet[4] === 1) {
    const ping = decodeRemoteDesktopUdpPacket(packet, Buffer.from(offer.sessionKey, "base64url"));
    emit({ type: ping.nominate ? "nominate" : "check", seq: ping.plaintext.readUInt32BE(ping.plaintext.length - 4) });
  }
  wan.send(packet, hostPort, loopback);
}
function fromHost(packet, source) {
  if (source.port !== hostPort) return;
  if (packet[4] === 2 && decodeUdpHandshakePong(packet, offer.sessionKey, offer.token).clientSeq === 0) {
    emit({ type: "punch" });
  }
  // Endpoint-dependent filtering: the phone must CHECK the replacement before receiving its traffic.
  if (phonePort) lan.send(packet, phonePort, loopback);
}
let lan = await bind(fromPhone), wan = await bind(fromHost);
const manager = new SessionP2pManager({
  udpOptions: {
    ipv4Interfaces: () => ({ en0: [{ address: nic, family: "IPv4", internal: false, netmask: "255.255.255.0" }] }),
    mapIpv4BindAddress: () => loopback, includeLoopbackCandidates: true,
    bindAddress6: false, stunServers: false, natPmpGateway: false,
  },
  resolveDevice: () => ({ deviceId: phone }),
  sendSignaling: (_, msg) => {
    if (msg.type === "host.p2p.close") return emit(msg);
    if (msg.type === "host.p2p.offer") offer = msg;
    hostPort = msg.candidates.find(c => c.address === nic).port;
    emit({ ...msg, candidates: [candidate(lan)] });
  },
  onEnvelope: (_, env, sink) => {
    const route = { room: host, from: host, to: phone };
    if (env.hdr.k === "hs") {
      const body = readHandshakeEnvelope(env);
      if (body.type === "hs1") return sink(buildHandshakeEnvelope({ ...route, body: handshake.acceptHello(body) }));
      handshake.confirm(body);
      channel = new E2eChannel({ keys: handshake.keys, role: "host" });
    } else if (env.hdr.k === "data") {
      const payload = channel.open(env);
      sink(channel.seal({ ...route, k: "data", ch: "ctl", n: channel.nextSequence("ctl") }, payload));
    }
  },
  onDeviceOffline: () => emit({ type: "offline" }),
});
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.type === "host.p2p.open") {
    await manager.handleOpen(phone, { ...msg, candidates: [candidate(wan)] });
  } else if (msg.type === "change-nic") {
    const old = lan;
    lan = await bind(fromPhone);
    old.close();
    phonePort = undefined;
    nic = "192.168.20.4";
    await manager.refreshCandidates(phone);
  } else if (msg.type === "rebind-wan") {
    const old = wan;
    wan = await bind(fromHost);
    old.close();
    emit({ type: "rebound" });
  }
}
manager.closeAll();
lan.close();
wan.close();
