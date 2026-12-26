/**
 * Shared Real OS-Socket Multi-Network P2P Testbed Harness
 *
 * Provides real OS UDP/TCP network topology & impairment proxies shared by:
 *   - `scripts/test-p2p-ios-simulator.mjs` (Real iPhone 17 / iOS Simulator E2E regression)
 *   - `scripts/test-p2p-android-emulator.mjs` (Real Android 15 Emulator E2E regression)
 *
 * Covers:
 *   - Controlled local Dual-Port RFC 5389 STUN responder (`34780/34781` + optional custom non-3478 ports,
 *     configurable per-port response delay for out-of-order STUN RTT simulation);
 *   - Stateful APDF `RealOsUdpNatProxy` (`cone` NAT3, `easy_sym` NAT4 `+Δ`/`-Δ`, `hard_sym` random CGNAT NAT4×NAT4)
 *     with bidirectional RTT, jitter, explicit packet reordering, packet loss, live mid-transfer WAN port
 *     rebinding (`rebindWanPort()`), and dynamic TUN/PPPoE/VPN MTU blackhole (`maxDatagramBytes`);
 *   - `GatedTcpLanProxy` for simulating cellular -> office Wi-Fi transition (`p2p -> lan` priority takeover);
 *   - HTTP command/result bridge (`MobileHarnessHttpServer`) driving `#if DEBUG` iOS Simulator or Android
 *     Instrumentation clients through real pairing, host switching, unpairing, and multi-MB `file.download`
 *     transfers with client-disk SHA-256 verification.
 */

import { createHash, randomFillSync } from "node:crypto";
import { createSocket } from "node:dgram";
import { writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer as createTcpServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function detectPhysicalLanIpv4() {
  const ifaces = networkInterfaces();
  const candidates = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("utun") ||
      lower.startsWith("tun") ||
      lower.startsWith("tap") ||
      lower.startsWith("bridge") ||
      lower.startsWith("awdl") ||
      lower.startsWith("llw") ||
      lower.includes("vethernet") ||
      lower.includes("wsl") ||
      lower.includes("hyper-v") ||
      lower.includes("tailscale") ||
      lower.includes("docker") ||
      lower.includes("vmware") ||
      lower.includes("virtualbox") ||
      lower.includes("loopback")
    ) {
      continue;
    }
    for (const e of entries ?? []) {
      if (
        e.family === "IPv4" &&
        !e.internal &&
        !e.address.startsWith("127.") &&
        !e.address.startsWith("198.18.") &&
        !e.address.startsWith("169.254.") &&
        !e.address.startsWith("100.")
      ) {
        candidates.push(e.address);
      }
    }
  }
  const preferred192 = candidates.find((ip) => ip.startsWith("192.168."));
  return preferred192 ?? candidates[0] ?? "127.0.0.1";
}

export async function waitForCondition(label, predicate, timeoutMs = 30_000, pollMs = 80) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

export async function createDeterministicFixtures(dir, sizesMiB = [2, 3, 4]) {
  const fixtures = new Map();
  for (const mib of sizesMiB) {
    const byteLength = mib * 1024 * 1024;
    const buf = Buffer.allocUnsafe(byteLength);
    // Deterministic PRNG stream mixed with random seed header so compression cannot cheat
    randomFillSync(buf, 0, Math.min(4096, byteLength));
    let state = (0x9e37_79b9 ^ byteLength) >>> 0;
    for (let offset = 4096; offset + 4 <= byteLength; offset += 4) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state = state >>> 0;
      buf.writeUInt32LE(state, offset);
    }
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const filePath = join(dir, `payload-${mib}mib.bin`);
    await writeFile(filePath, buf);
    fixtures.set(mib, { mib, size: byteLength, sha256, path: filePath });
  }
  return fixtures;
}

/**
 * Controlled Dual-Port (+ optional Custom Non-3478 Dual-Port) RFC 5389 STUN Responder.
 */
export class LocalControlledDualPortStun {
  constructor({ host, decodeStunBindingRequest, encodeStunBindingSuccessResponse }) {
    this.host = host;
    this.decodeStun = decodeStunBindingRequest;
    this.encodeStun = encodeStunBindingSuccessResponse;
    this.portADelayMs = 0;
    this.portBDelayMs = 0;
    this.sockets = [];
    this.mobilePorts = [34780, 34781];
    this.customPorts = [0, 0];
    this.closed = false;
    this.stats = {
      portARequests: 0,
      portBRequests: 0,
      customPortARequests: 0,
      customPortBRequests: 0,
    };
  }

  async start() {
    const mA = await this.#bindStunSocket(34780, "A", false);
    const mB = await this.#bindStunSocket(34781, "B", false);
    const cA = await this.#bindStunSocket(0, "A", true);
    const cB = await this.#bindStunSocket(0, "B", true);
    this.mobilePorts = [mA.port, mB.port];
    this.customPorts = [cA.port, cB.port];
  }

  setOutOfOrderDelay({ portADelayMs = 0, portBDelayMs = 0 } = {}) {
    this.portADelayMs = portADelayMs;
    this.portBDelayMs = portBDelayMs;
  }

  get defaultStunList() {
    return [
      { host: this.host, port: this.mobilePorts[0] },
      { host: this.host, port: this.mobilePorts[1] },
    ];
  }

  get nonStandardStunList() {
    return [
      { host: this.host, port: this.customPorts[0] },
      { host: this.host, port: this.customPorts[1] },
    ];
  }

  async #bindStunSocket(port, slot, isCustom) {
    const sock = createSocket("udp4");
    await new Promise((res, rej) => {
      sock.once("error", rej);
      sock.bind(port, this.host, () => {
        sock.removeListener("error", rej);
        sock.on("error", () => {});
        res();
      });
    });
    sock.unref();
    const addr = sock.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    sock.on("message", (msg, rinfo) => {
      if (this.closed) return;
      const txId = this.decodeStun(msg);
      if (!txId) return;
      if (isCustom) {
        if (slot === "A") this.stats.customPortARequests += 1;
        else this.stats.customPortBRequests += 1;
      } else if (slot === "A") {
        this.stats.portARequests += 1;
      } else {
        this.stats.portBRequests += 1;
      }
      const cleanAddr = rinfo.address.startsWith("::ffff:") ? rinfo.address.slice(7) : rinfo.address;
      const resp = Buffer.from(this.encodeStun(txId, cleanAddr, rinfo.port));
      const extraDelay = slot === "A" ? this.portADelayMs : this.portBDelayMs;
      const sendNow = () => {
        if (this.closed) return;
        try {
          sock.send(resp, rinfo.port, cleanAddr);
        } catch {
          // ignore closed socket
        }
      };
      if (extraDelay > 0) {
        setTimeout(sendNow, extraDelay).unref?.();
      } else {
        sendNow();
      }
    });
    this.sockets.push(sock);
    return { sock, port: boundPort };
  }

  async close() {
    this.closed = true;
    await Promise.all(
      this.sockets.map(
        (s) =>
          new Promise((res) => {
            s.removeAllListeners();
            try {
              s.close(() => res());
            } catch {
              res();
            }
          }),
      ),
    );
    this.sockets = [];
  }
}

/**
 * Stateful OS-Socket UDP NAT & Impairment Proxy.
 *
 * Modes:
 *   - `cone`: Port-Restricted Cone NAT (`NAT3`, EIM + APDF)
 *   - `easy_sym`: Sequential Easy-Symmetric NAT (`NAT4`, EDM with step `portDelta` `+Δ` or `-Δ` + APDF)
 *   - `hard_sym`: Unpunchable Random Hard-Symmetric CGNAT (`NAT4 × NAT4`, random non-linear port jumps + APDF)
 */
export class RealOsUdpNatProxy {
  constructor(config) {
    this.config = {
      peerFilterMode: "apdf",
      oneWayDelayMs: 0,
      jitterMs: 0,
      lossRate: 0,
      reorderRate: 0,
      reorderMinMs: 4,
      reorderMaxMs: 14,
      maxDatagramBytes: 0,
      ...config,
    };
    this.mappings = new Map();
    this.allSockets = new Set();
    this.preallocatedPool = [];
    this.nextSeqIndex = 0;
    this.deliverToHost = null;
    this.closed = false;
    this.rng = (config.seed ?? 0x6d2b_79f5) >>> 0;

    this.stats = {
      name: config.name ?? config.mode,
      mode: config.mode,
      portDelta: config.portDelta ?? null,
      allocatedWanPorts: [],
      rebindCount: 0,
      outboundPackets: 0,
      inboundDelivered: 0,
      reorderedPackets: 0,
      droppedByApdfFirewall: 0,
      droppedByPeerCgnatApdf: 0,
      droppedBySimulatedLoss: 0,
      droppedByMtuBlackhole: 0,
      kcpPacketsObserved: 0,
      maxDatagramBytesObserved: 0,
    };
  }

  nextRand() {
    let x = this.rng | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return (this.rng >>> 0) / 0x1_0000_0000;
  }

  async prewarmPorts() {
    if (this.config.mode === "cone") {
      const sock = await this.#bindPort(0);
      const entry = {
        socket: sock.socket,
        port: sock.port,
        conntrack: new Set(),
        peerIpConntrack: new Set(),
        retired: false,
      };
      this.#attachInbound(entry);
      this.mappings.set("*", entry);
      this.stats.allocatedWanPorts.push(sock.port);
      return;
    }

    if (this.config.mode === "hard_sym") {
      // Pre-bind 28 non-linear scattered ports separated by large irregular jumps (> 700 ports)
      // so linear 16-port delta prediction can never hit any allocated port.
      const jumps = [733, 1291, 619, 1543, 887, 1429, 977, 1693, 811, 1361];
      let cursor = 22_000 + Math.floor(this.nextRand() * 2_000);
      for (let i = 0; i < 28; i += 1) {
        cursor += jumps[i % jumps.length];
        for (let retry = 0; retry < 25; retry += 1) {
          try {
            const bound = await this.#bindPort(cursor + retry * 17);
            this.preallocatedPool.push(bound);
            break;
          } catch {
            // try next irregular offset
          }
        }
      }
      if (this.preallocatedPool.length < 16) {
        throw new Error("Unable to allocate scattered UDP ports for Hard-Symmetric CGNAT simulation");
      }
      return;
    }

    // `easy_sym`: support both positive (`+2`) and negative (`-3`) sequential port deltas!
    const delta = this.config.portDelta ?? 2;
    if (delta === 0) throw new Error("easy_sym portDelta must be non-zero");
    const slotCount = 26;
    for (let attempt = 0; attempt < 45; attempt += 1) {
      const basePort = delta > 0 ? 41_000 + attempt * 90 : 54_000 - attempt * 90;
      const allocated = [];
      let ok = true;
      for (let i = 0; i < slotCount; i += 1) {
        const candidatePort = basePort + i * delta;
        if (candidatePort < 10_000 || candidatePort > 64_000) {
          ok = false;
          break;
        }
        try {
          const bound = await this.#bindPort(candidatePort);
          allocated.push(bound);
        } catch {
          ok = false;
          break;
        }
      }
      if (ok) {
        this.preallocatedPool = allocated;
        return;
      }
      for (const item of allocated) {
        this.#closeSocketQuietly(item.socket);
      }
    }
    throw new Error(`Unable to reserve sequential UDP port block (delta=${delta}) for Easy-Symmetric NAT`);
  }

  /**
   * Simulates live Wi-Fi -> 5G NAT rebinding mid-transfer:
   * Binds a fresh WAN UDP port, blackholes and closes the old WAN socket immediately,
   * and resets conntrack so the next outbound Host packet opens the new path and triggers
   * authenticated AEAD peer roaming on the mobile client.
   */
  async rebindWanPort() {
    if (this.closed || this.config.mode !== "cone") {
      throw new Error("rebindWanPort() requires an active cone NAT proxy");
    }
    const oldEntry = this.mappings.get("*");
    let bound = await this.#bindPort(0);
    if (oldEntry && bound.port === oldEntry.port) {
      const alt = await this.#bindPort(0);
      this.#closeSocketQuietly(bound.socket);
      bound = alt;
    }
    const nextEntry = {
      socket: bound.socket,
      port: bound.port,
      conntrack: new Set(),
      peerIpConntrack: new Set(),
      retired: false,
    };
    this.#attachInbound(nextEntry);
    this.mappings.set("*", nextEntry);
    this.stats.allocatedWanPorts.push(bound.port);
    this.stats.rebindCount += 1;
    if (oldEntry) {
      oldEntry.retired = true;
      oldEntry.conntrack.clear();
      oldEntry.peerIpConntrack?.clear();
      this.#closeSocketQuietly(oldEntry.socket);
    }
    return { oldPort: oldEntry?.port ?? null, newPort: bound.port };
  }

  setMaxDatagramBytes(limitBytes) {
    this.config.maxDatagramBytes = limitBytes;
  }

  #bindPort(port) {
    return new Promise((res, rej) => {
      const s = createSocket("udp4");
      s.once("error", rej);
      s.bind(port, this.config.bindIp, () => {
        s.removeListener("error", rej);
        s.on("error", () => {});
        this.allSockets.add(s);
        const addr = s.address();
        res({ socket: s, port: typeof addr === "object" && addr ? addr.port : port });
      });
    });
  }

  #closeSocketQuietly(sock) {
    if (!sock) return;
    this.allSockets.delete(sock);
    sock.removeAllListeners();
    try {
      sock.close();
    } catch {
      // ignore already closed
    }
  }

  #computeTransitDelayMs(isStun) {
    if (isStun) return 0;
    let waitMs = this.config.oneWayDelayMs ?? 0;
    if ((this.config.jitterMs ?? 0) > 0) {
      waitMs += Math.floor(this.nextRand() * this.config.jitterMs);
    }
    if ((this.config.reorderRate ?? 0) > 0 && this.nextRand() < this.config.reorderRate) {
      const minExtra = this.config.reorderMinMs ?? 4;
      const maxExtra = Math.max(minExtra, this.config.reorderMaxMs ?? 14);
      waitMs += minExtra + Math.floor(this.nextRand() * (maxExtra - minExtra + 1));
      this.stats.reorderedPackets += 1;
    }
    return waitMs;
  }

  #attachInbound(entry) {
    entry.socket.on("message", (msg, rinfo) => {
      if (this.closed || entry.retired) return;
      this.stats.maxDatagramBytesObserved = Math.max(this.stats.maxDatagramBytesObserved, msg.length);
      const cleanSrc = rinfo.address.startsWith("::ffff:") ? rinfo.address.slice(7) : rinfo.address;
      const tuple = `${cleanSrc}:${rinfo.port}`;
      const isStun = msg.length >= 20 && msg.readUInt32BE(4) === 0x2112_a442;
      const allowedByConntrack =
        entry.conntrack.has(tuple) ||
        (this.config.peerFilterMode === "adf" && entry.peerIpConntrack?.has(cleanSrc));
      if (!isStun && !allowedByConntrack) {
        this.stats.droppedByApdfFirewall += 1;
        return;
      }
      if (
        !isStun &&
        this.config.peerFilterMode === "adf" &&
        this.config.mode === "easy_sym" &&
        !this.mappings.has(tuple)
      ) {
        // Reconcile QEMU SLIRP's per-destination ephemeral source port back to the exact
        // predicted Easy-Symmetric WAN slot (`slot_2+`) that the mobile client successfully hit.
        this.mappings.set(tuple, entry);
      }
      if (
        !isStun &&
        (this.config.maxDatagramBytes ?? 0) > 0 &&
        msg.length > this.config.maxDatagramBytes
      ) {
        this.stats.droppedByMtuBlackhole += 1;
        return;
      }
      if (!isStun && (this.config.lossRate ?? 0) > 0 && this.nextRand() < this.config.lossRate) {
        this.stats.droppedBySimulatedLoss += 1;
        return;
      }
      if (
        msg.length >= 8 &&
        msg[0] === 0x4f &&
        msg[1] === 0x52 &&
        msg[2] === 0x42 &&
        msg[3] === 0x55 &&
        msg[4] === 8
      ) {
        this.stats.kcpPacketsObserved += 1;
      }
      this.stats.inboundDelivered += 1;
      const waitMs = this.#computeTransitDelayMs(isStun);
      const copy = Buffer.from(msg);
      const deliverNow = () => {
        if (this.closed || entry.retired || !this.deliverToHost) return;
        this.deliverToHost(copy, {
          address: cleanSrc,
          family: "IPv4",
          port: rinfo.port,
          size: copy.length,
        });
      };
      if (waitMs <= 0) deliverNow();
      else setTimeout(deliverNow, waitMs).unref?.();
    });
  }

  #getOrCreateMapping(dstIp, dstPort, isStun) {
    if (this.config.mode === "cone") {
      return this.mappings.get("*");
    }
    const key = `${dstIp}:${dstPort}`;
    let entry = this.mappings.get(key);
    if (!entry) {
      if (this.preallocatedPool.length === 0) return null;
      const slot = this.preallocatedPool[this.nextSeqIndex % this.preallocatedPool.length];
      // For `hard_sym`, advance cursor unpredictably to emulate CGNAT subscriber port churn
      this.nextSeqIndex += this.config.mode === "hard_sym" && !isStun ? 3 : 1;
      entry = {
        socket: slot.socket,
        port: slot.port,
        conntrack: new Set(),
        peerIpConntrack: new Set(),
        retired: false,
      };
      this.#attachInbound(entry);
      this.mappings.set(key, entry);
      this.stats.allocatedWanPorts.push(slot.port);
    }
    return entry;
  }

  sendFromHost(pkt, dstPort, dstAddr) {
    if (this.closed) return;
    const buf = Buffer.isBuffer(pkt) ? pkt : Buffer.from(pkt);
    this.stats.maxDatagramBytesObserved = Math.max(this.stats.maxDatagramBytesObserved, buf.length);
    const cleanDst = dstAddr.startsWith("::ffff:") ? dstAddr.slice(7) : dstAddr;
    if (cleanDst.includes(":")) return;
    const isStun = buf.length >= 20 && buf.readUInt32BE(4) === 0x2112_a442;
    const entry = this.#getOrCreateMapping(cleanDst, dstPort, isStun);
    if (!entry || entry.retired) return;
    entry.conntrack.add(`${cleanDst}:${dstPort}`);
    if (!isStun && this.config.peerFilterMode === "adf" && this.config.mode !== "hard_sym") {
      entry.peerIpConntrack.add(cleanDst);
    }
    this.stats.outboundPackets += 1;

    if (!isStun && this.config.mode === "hard_sym") {
      // Peer is also behind a random Hard-Symmetric CGNAT: Host's probe targets peer's
      // STUN-mapped port rather than peer's per-destination CGNAT port, so peer's CGNAT APDF drops it.
      this.stats.droppedByPeerCgnatApdf += 1;
      return;
    }

    if (
      !isStun &&
      (this.config.maxDatagramBytes ?? 0) > 0 &&
      buf.length > this.config.maxDatagramBytes
    ) {
      this.stats.droppedByMtuBlackhole += 1;
      return;
    }
    if (!isStun && (this.config.lossRate ?? 0) > 0 && this.nextRand() < this.config.lossRate) {
      this.stats.droppedBySimulatedLoss += 1;
      return;
    }
    if (
      buf.length >= 8 &&
      buf[0] === 0x4f &&
      buf[1] === 0x52 &&
      buf[2] === 0x42 &&
      buf[3] === 0x55 &&
      buf[4] === 8
    ) {
      this.stats.kcpPacketsObserved += 1;
    }
    const copy = Buffer.from(buf);
    const waitMs = this.#computeTransitDelayMs(isStun);
    const transmit = () => {
      if (this.closed || entry.retired) return;
      try {
        entry.socket.send(copy, dstPort, cleanDst);
      } catch {
        // ignore closed socket
      }
    };
    if (waitMs <= 0) transmit();
    else setTimeout(transmit, waitMs).unref?.();
  }

  close() {
    this.closed = true;
    for (const e of this.mappings.values()) {
      e.retired = true;
      this.#closeSocketQuietly(e.socket);
    }
    for (const p of this.preallocatedPool) {
      this.#closeSocketQuietly(p.socket);
    }
    for (const s of [...this.allSockets]) {
      this.#closeSocketQuietly(s);
    }
    this.mappings.clear();
  }
}

/**
 * Gated TCP Forwarder simulating cellular/AP-isolated Wi-Fi (`enabled = false`)
 * vs local office/home LAN reachability (`enabled = true`) for `p2p -> lan` priority takeover.
 */
export class GatedTcpLanProxy {
  constructor({ bindIp, targetHost = "127.0.0.1", targetPort, enabled = false }) {
    this.bindIp = bindIp;
    this.targetHost = targetHost;
    this.targetPort = targetPort;
    this.enabled = enabled;
    this.port = 0;
    this.server = null;
    this.activeSockets = new Set();
    this.stats = {
      rejectedConnections: 0,
      forwardedConnections: 0,
    };
  }

  async start() {
    const srv = createTcpServer((clientSock) => {
      if (!this.enabled) {
        this.stats.rejectedConnections += 1;
        clientSock.destroy();
        return;
      }
      this.stats.forwardedConnections += 1;
      const upstream = createConnection({ host: this.targetHost, port: this.targetPort });
      this.activeSockets.add(clientSock);
      this.activeSockets.add(upstream);
      const cleanup = () => {
        this.activeSockets.delete(clientSock);
        this.activeSockets.delete(upstream);
        clientSock.destroy();
        upstream.destroy();
      };
      clientSock.on("error", cleanup);
      upstream.on("error", cleanup);
      clientSock.on("close", cleanup);
      upstream.on("close", cleanup);
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
    });
    await new Promise((res, rej) => {
      srv.once("error", rej);
      srv.listen(0, this.bindIp, () => {
        srv.removeListener("error", rej);
        res();
      });
    });
    this.server = srv;
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
  }

  setEnabled(next) {
    this.enabled = Boolean(next);
    if (!this.enabled) {
      for (const s of [...this.activeSockets]) {
        s.destroy();
      }
      this.activeSockets.clear();
    }
  }

  async close() {
    this.setEnabled(false);
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise((res) => srv.close(() => res()));
  }
}

/**
 * HTTP Command/Result Queue driving the real mobile Simulator / Emulator app.
 */
export class MobileHarnessHttpServer {
  constructor({ bindIp = "127.0.0.1" } = {}) {
    this.bindIp = bindIp;
    this.port = 0;
    this.server = null;
    this.queue = [];
    this.pending = new Map();
    this.pollCount = 0;
    this.nextSeq = 1;
  }

  get baseUrl() {
    return `http://${this.bindIp}:${this.port}`;
  }

  async start() {
    const srv = createHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/next") {
        this.pollCount += 1;
        const cmd = this.queue.shift() ?? { op: "noop" };
        const body = JSON.stringify(cmd);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(body);
        return;
      }
      if (req.method === "POST" && req.url === "/result") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ack":true}');
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const id = parsed?.id;
            if (id && this.pending.has(id)) {
              const waiter = this.pending.get(id);
              this.pending.delete(id);
              clearTimeout(waiter.timer);
              waiter.resolve(parsed);
            }
          } catch {
            // ignore malformed body
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((res, rej) => {
      srv.once("error", rej);
      srv.listen(0, this.bindIp, () => {
        srv.removeListener("error", rej);
        res();
      });
    });
    this.server = srv;
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
  }

  sendCommand(op, payload = {}, timeoutMs = 120_000) {
    const id = `cmd-${this.nextSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const idx = this.queue.findIndex((c) => c.id === id);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error(`Mobile harness command timed out after ${timeoutMs}ms: op=${op} id=${id}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.queue.push({ id, op, ...payload });
    });
  }

  async close() {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("MobileHarnessHttpServer closed"));
    }
    this.pending.clear();
    this.queue.length = 0;
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise((res) => {
      srv.close(() => res());
      srv.closeAllConnections?.();
    });
  }
}
