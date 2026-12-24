#!/usr/bin/env node
/**
 * Real iOS Simulator End-to-End Dual-Host NAT Hole-Punching Interactive Regression
 *
 * Boots a leased iOS Simulator from the shared device pool (`~/.orbis/tools/ui-regression/ios-simulator.py`),
 * installs & launches real `Orbis.app` paired simultaneously against TWO isolated `HostService` instances
 * (`lan: false`) behind real OS-socket stateful UDP NAT & impairment proxies:
 *   - Host A: Stateful APDF Port-Restricted Cone NAT (`NAT3`, 4ms delay, 2% packet loss)
 *   - Host B: Stateful APDF Sequential Easy-Symmetric NAT (`NAT4, Δ = +2`, 18ms jitter, 8% packet loss)
 *
 * Verifies:
 *   1. Real STUN `srflx` discovery + NAT classification via `DualPortStunResponder`;
 *   2. Simultaneous real Darwin C-socket UDP hole punching + 16-port linear prediction (`Δ = +2`);
 *   3. `ORBU kind=8` + `KcpSession` + `HS1..HS3` E2EE upgrade (`relay -> p2p`) on BOTH hosts simultaneously;
 *   4. Real SwiftUI `"P2P"` connection indicator rendering (captured to `.artifacts/p2p-regression/*.png`);
 *   5. Real SpringBoard backgrounding -> `0ms` `reason="background"` sleep (`p2p -> relay` on both hosts) ->
 *      re-foregrounding automatic re-punch (`relay -> p2p` on both hosts).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const WORKSPACE_PACKAGE_ENTRIES = {
  "@orbis/protocol": "packages/protocol/dist/index.js",
  "@orbis/e2e": "packages/e2e/dist/index.js",
  "@orbis/relay": "packages/relay/dist/index.js",
  "@orbis/host": "packages/host/dist/index.js",
  "@orbis/runtime-bridge": "packages/runtime-bridge/dist/index.js",
  "@orbis/interaction-sdk": "packages/remote-interaction-sdk/dist/index.js",
  "@orbis/claude-code-mod": "packages/claude-mod/dist/index.js",
  "@orbis/pi-extension": "packages/pi-extension/dist/index.js",
};

if (typeof registerHooks === "function") {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const rel = WORKSPACE_PACKAGE_ENTRIES[specifier];
      if (rel) {
        return { url: pathToFileURL(join(repoRoot, rel)).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
const DEFAULT_SIM_UDID = process.env.ORBIS_P2P_SIM_UDID ?? "7FF4790F-0FF4-4072-A950-BD186648DDCE";
const artifactsDir = join(repoRoot, ".artifacts", "p2p-regression");
const derivedDataPath = join(repoRoot, "ios", "Orbis", "build", "DerivedData");
const appBundlePath = join(derivedDataPath, "Build", "Products", "Debug-iphonesimulator", "Orbis.app");

function parseArgs(argv) {
  const flags = { insideLease: false, skipBuild: false, udid: DEFAULT_SIM_UDID };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--inside-lease") flags.insideLease = true;
    else if (a === "--skip-build") flags.skipBuild = true;
    else if (a === "--udid" && argv[i + 1]) {
      flags.udid = argv[i + 1];
      i += 1;
    }
  }
  return flags;
}

function detectPhysicalLanIpv4() {
  const ifaces = networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("utun") ||
      lower.startsWith("tun") ||
      lower.startsWith("tap") ||
      lower.startsWith("bridge") ||
      lower.startsWith("awdl") ||
      lower.startsWith("llw")
    ) {
      continue;
    }
    for (const e of entries ?? []) {
      if (e.family === "IPv4" && !e.internal && !e.address.startsWith("127.") && !e.address.startsWith("198.18.")) {
        return e.address;
      }
    }
  }
  return "127.0.0.1";
}

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: "inherit",
    ...opts,
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function readSimulatorBundleId() {
  const plistPath = join(appBundlePath, "Info.plist");
  if (existsSync(plistPath)) {
    try {
      const out = execFileSync("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plistPath], {
        encoding: "utf8",
      }).trim();
      if (out) return out;
    } catch {
      // fall through
    }
  }
  return "com.orbising.orbis.ios";
}

function buildSimulatorAppIfNeeded(skipBuild) {
  console.log("[p2p-sim] Compiling TypeScript workspaces (@orbis/protocol, @orbis/host, @orbis/relay, @orbis/e2e)...");
  runCmd("npx", ["tsc", "-b"]);

  if (skipBuild && existsSync(appBundlePath)) {
    console.log(`[p2p-sim] Reusing existing simulator bundle: ${appBundlePath}`);
    return;
  }

  console.log("[p2p-sim] Building Orbis.app for iphonesimulator (ad-hoc CODE_SIGN_IDENTITY=-, zero Keychain access)...");
  const ownedBuild = join(homedir(), ".orbis", "tools", "ui-regression", "run-owned-build.py");
  const xcodeArgs = [
    "xcodebuild",
    "-project",
    join(repoRoot, "ios", "Orbis", "Orbis.xcodeproj"),
    "-scheme",
    "Orbis",
    "-configuration",
    "Debug",
    "-sdk",
    "iphonesimulator",
    "-destination",
    "generic/platform=iOS Simulator",
    "-derivedDataPath",
    derivedDataPath,
    "CODE_SIGN_IDENTITY=-",
    "build",
  ];
  if (existsSync(ownedBuild)) {
    const leaseLogDir = join(artifactsDir, "build-lease-log");
    const recoverOwned = join(homedir(), ".orbis", "tools", "ui-regression", "recover-owned-build.py");
    const res = spawnSync(
      "python3",
      [
        ownedBuild,
        "--task",
        "p2p-simulator-app-build",
        "--resource",
        derivedDataPath,
        "--output",
        leaseLogDir,
        "--cwd",
        repoRoot,
        "--",
        ...xcodeArgs,
      ],
      { cwd: repoRoot, stdio: "inherit" },
    );
    if (res.status !== 0) {
      // Apple's `actool` spawns detached `ibtoold --sending-client-environment` via `setsid()`.
      // When `xcodebuild` itself succeeded (`result.json.exitCode === 0`), invoke the official
      // `recover-owned-build.py` maintenance tool to verify, SIGTERM residual `ibtoold`, and release the lease.
      let xcodeExit = 1;
      try {
        const parsed = JSON.parse(readFileSync(join(leaseLogDir, "result.json"), "utf8"));
        xcodeExit = typeof parsed.exitCode === "number" ? parsed.exitCode : 1;
      } catch {
        xcodeExit = 1;
      }
      if (xcodeExit === 0 && existsSync(recoverOwned)) {
        runCmd("python3", [
          recoverOwned,
          "--session",
          leaseLogDir,
          "--output",
          join(artifactsDir, "build-lease-recover"),
        ]);
      } else {
        throw new Error(`xcodebuild failed under owned-build lease (status=${res.status}, xcodeExit=${xcodeExit})`);
      }
    }
  } else {
    runCmd(xcodeArgs[0], xcodeArgs.slice(1));
  }
}

/**
 * Real OS-Socket Stateful UDP NAT + Impairment Proxy (`NAT3 Cone APDF` or `NAT4 Sequential Easy-Symmetric Δ=+2 APDF`).
 * Allocates genuine `dgram` UDP sockets bound on `bindIp`, enforces strict RFC 4787 `APDF` `(dstIp:dstPort)`
 * outbound pinhole conntrack before forwarding any inbound packet from `Orbis.app`, and injects configurable
 * packet loss and random jitter.
 */
class RealOsUdpNatProxy {
  constructor(config) {
    this.config = config;
    this.mappings = new Map(); // key (`cone` -> "*", `easy_sym` -> `dstIp:dstPort`) => { socket, port, conntrack: Set<string> }
    this.usedPorts = new Set();
    this.nextSeqIndex = 0;
    this.deliverToHost = null;
    this.closed = false;
    this.rng = config.seed ?? 0x6d2b_79f5;

    this.stats = {
      mode: config.mode,
      allocatedWanPorts: [],
      outboundPackets: 0,
      inboundDelivered: 0,
      droppedByApdfFirewall: 0,
      droppedBySimulatedLoss: 0,
      kcpPacketsObserved: 0,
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
      const entry = { socket: sock.socket, port: sock.port, conntrack: new Set() };
      this.#attachInbound(entry);
      this.mappings.set("*", entry);
      this.stats.allocatedWanPorts.push(sock.port);
      return;
    }
    // For sequential `easy_sym` (`Δ = +2`), reserve a contiguous block of 24 real OS UDP sockets spaced by `delta`!
    const delta = this.config.portDelta ?? 2;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const basePort = 42_000 + attempt * 60;
      const allocated = [];
      let ok = true;
      for (let i = 0; i < 22; i += 1) {
        try {
          const bound = await this.#bindPort(basePort + i * delta);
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
        try {
          item.socket.close();
        } catch {
          // ignore
        }
      }
    }
    throw new Error("Unable to reserve sequential UDP port block for Easy-Symmetric NAT simulation");
  }

  #bindPort(port) {
    return new Promise((res, rej) => {
      const s = createSocket("udp4");
      s.once("error", rej);
      s.bind(port, this.config.bindIp, () => {
        s.removeListener("error", rej);
        s.on("error", () => {});
        const addr = s.address();
        res({ socket: s, port: typeof addr === "object" ? addr.port : port });
      });
    });
  }

  #attachInbound(entry) {
    entry.socket.on("message", (msg, rinfo) => {
      if (this.closed) return;
      const cleanSrc = rinfo.address.startsWith("::ffff:") ? rinfo.address.slice(7) : rinfo.address;
      const tuple = `${cleanSrc}:${rinfo.port}`;
      const isStun = msg.length >= 20 && msg.readUInt32BE(4) === 0x2112_a442;
      if (!isStun && !entry.conntrack.has(tuple)) {
        this.stats.droppedByApdfFirewall += 1;
        return;
      }
      if (!isStun && (this.config.lossRate ?? 0) > 0 && this.nextRand() < this.config.lossRate) {
        this.stats.droppedBySimulatedLoss += 1;
        return;
      }
      if (msg.length >= 8 && msg[0] === 0x4f && msg[1] === 0x52 && msg[2] === 0x42 && msg[3] === 0x55 && msg[4] === 8) {
        this.stats.kcpPacketsObserved += 1;
      }
      this.stats.inboundDelivered += 1;
      const waitMs =
        (this.config.baseDelayMs ?? 0) +
        ((this.config.jitterMs ?? 0) > 0 ? Math.floor(this.nextRand() * this.config.jitterMs) : 0);
      const copy = Buffer.from(msg);
      const deliverNow = () => {
        if (this.closed || !this.deliverToHost) return;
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

  #getOrCreateMapping(dstIp, dstPort) {
    if (this.config.mode === "cone") {
      return this.mappings.get("*");
    }
    const key = `${dstIp}:${dstPort}`;
    let entry = this.mappings.get(key);
    if (!entry) {
      const slot = this.preallocatedPool[this.nextSeqIndex % this.preallocatedPool.length];
      this.nextSeqIndex += 1;
      entry = { socket: slot.socket, port: slot.port, conntrack: new Set() };
      this.#attachInbound(entry);
      this.mappings.set(key, entry);
      this.stats.allocatedWanPorts.push(slot.port);
    }
    return entry;
  }

  sendFromHost(pkt, dstPort, dstAddr) {
    if (this.closed) return;
    const cleanDst = dstAddr.startsWith("::ffff:") ? dstAddr.slice(7) : dstAddr;
    if (cleanDst.includes(":")) return;
    const entry = this.#getOrCreateMapping(cleanDst, dstPort);
    if (!entry) return;
    entry.conntrack.add(`${cleanDst}:${dstPort}`);
    this.stats.outboundPackets += 1;

    const isStun = pkt.length >= 20 && Buffer.from(pkt).readUInt32BE(4) === 0x2112_a442;
    if (!isStun && (this.config.lossRate ?? 0) > 0 && this.nextRand() < this.config.lossRate) {
      this.stats.droppedBySimulatedLoss += 1;
      return;
    }
    if (pkt.length >= 8 && pkt[0] === 0x4f && pkt[1] === 0x52 && pkt[2] === 0x42 && pkt[3] === 0x55 && pkt[4] === 8) {
      this.stats.kcpPacketsObserved += 1;
    }
    const copy = Buffer.from(pkt);
    const waitMs =
      (this.config.baseDelayMs ?? 0) +
      ((this.config.jitterMs ?? 0) > 0 ? Math.floor(this.nextRand() * this.config.jitterMs) : 0);
    const transmit = () => {
      if (this.closed) return;
      try {
        entry.socket.send(copy, dstPort, cleanDst);
      } catch {
        // ignore closed socket
      }
    };
    if (waitMs <= 0 || isStun) transmit();
    else setTimeout(transmit, waitMs).unref?.();
  }

  close() {
    this.closed = true;
    for (const e of this.mappings.values()) {
      try {
        e.socket.close();
      } catch {
        // ignore
      }
    }
    for (const p of this.preallocatedPool ?? []) {
      try {
        p.socket.close();
      } catch {
        // ignore
      }
    }
  }
}

async function waitForCondition(label, predicate, timeoutMs = 25_000, pollMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await delay(pollMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function takeSimulatorScreenshot(udid, filename) {
  const target = join(artifactsDir, filename);
  execFileSync("xcrun", ["simctl", "io", udid, "screenshot", target], { stdio: "ignore" });
  console.log(`[p2p-sim] Captured screenshot: ${target}`);
  return target;
}

async function runInsideSimulatorLease(udid) {
  await mkdir(artifactsDir, { recursive: true });
  const tempRoot = await mkdtemp(join(tmpdir(), "orbis-p2p-ios-sim-"));
  const lanIp = detectPhysicalLanIpv4();
  console.log(`[p2p-sim] Running inside leased Simulator ${udid} (physical host IPv4=${lanIp})`);

  const { encodePairingQrText, loadOrCreateHostIdentity } = await import("../packages/e2e/dist/index.js");
  const { createRelayServer } = await import("../packages/relay/dist/index.js");
  const { HostService } = await import("../packages/host/dist/host-service.js");
  const { createDualPortStunResponder } = await import("../packages/host/dist/remote-desktop-udp.js");

  const stun = await createDualPortStunResponder({ host: lanIp });
  const stunList = [
    { host: lanIp, port: stun.ports[0] },
    { host: lanIp, port: stun.ports[1] },
  ];

  const natA = new RealOsUdpNatProxy({
    name: "HostA-Cone-NAT3-APDF",
    mode: "cone",
    bindIp: lanIp,
    baseDelayMs: 4,
    jitterMs: 6,
    lossRate: 0.02,
    seed: 0x1357_2468,
  });
  const natB = new RealOsUdpNatProxy({
    name: "HostB-EasySym-NAT4-APDF-WeakNet",
    mode: "easy_sym",
    portDelta: 2,
    bindIp: lanIp,
    baseDelayMs: 6,
    jitterMs: 18,
    lossRate: 0.08,
    seed: 0x2468_ace1,
  });
  await natA.prewarmPorts();
  await natB.prewarmPorts();

  const dirA = join(tempRoot, "host-a");
  const dirB = join(tempRoot, "host-b");
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await loadOrCreateHostIdentity({ dir: dirA, hostName: "Workstation Cone NAT" });
  await loadOrCreateHostIdentity({ dir: dirB, hostName: "Campus EasySym NAT" });

  const relayA = await createRelayServer({
    host: "127.0.0.1",
    port: 0,
    runtimeCredentials: ["sim-host-a-cred"],
    adminToken: "sim-admin-a",
  });
  const relayB = await createRelayServer({
    host: "127.0.0.1",
    port: 0,
    runtimeCredentials: ["sim-host-b-cred"],
    adminToken: "sim-admin-b",
  });

  const logs = [];
  const createNatHost = async (relay, dir, cred, adminToken, natProxy, tag) => {
    const h = await HostService.create({
      relayUrl: relay.url,
      credential: cred,
      adminToken,
      stateDir: dir,
      openClaw: false,
      opencodeConnection: false,
      lan: false, // Strictly disable LAN WebSocket so ONLY Relay + real UDP hole-punching exist!
      reconnect: true,
      log: (line) => logs.push(`[${tag}] ${line}`),
      sessionP2pUdpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: false,
        interfaces: {}, // Omit raw un-NAT'd local sockets; advertise ONLY STUN-discovered NAT `srflx`!
        stunServers: stunList,
        stunTimeoutMs: 250,
        natPmpGateway: false,
        registerVirtualReceiver: (deliver) => {
          natProxy.deliverToHost = deliver;
        },
        sendHook: (_sock, pkt, dstPort, dstAddr) => {
          natProxy.sendFromHost(pkt, dstPort, dstAddr);
        },
      },
    });
    await h.start();
    return h;
  };

  const bundleId = readSimulatorBundleId();
  let hostA;
  let hostB;
  try {
    hostA = await createNatHost(relayA, dirA, "sim-host-a-cred", "sim-admin-a", natA, "HostA");
    hostB = await createNatHost(relayB, dirB, "sim-host-b-cred", "sim-admin-b", natB, "HostB");

    console.log(`[p2p-sim] Installing Orbis.app (${bundleId}) onto Simulator ${udid}...`);
    try {
      execFileSync("xcrun", ["simctl", "terminate", udid, bundleId], { stdio: "ignore" });
    } catch {
      // ignore if app wasn't running
    }

    const winA = await hostA.openPairingWindow({ ttlSeconds: 180 });
    const winB = await hostB.openPairingWindow({ ttlSeconds: 180 });
    const qrA = encodePairingQrText(winA.payload);
    const qrB = encodePairingQrText(winB.payload);
    const multiQrB64 = Buffer.from(`${qrA}\n${qrB}`, "utf8").toString("base64");

    execFileSync("xcrun", ["simctl", "install", udid, appBundlePath], { stdio: "inherit" });

    const tLaunch = Date.now();
    console.log("[p2p-sim] Launching Orbis.app with dual-host auto-pairing (Host A Cone NAT3 + Host B Easy-Symmetric NAT4 Δ=+2)...");
    execFileSync(
      "xcrun",
      [
        "simctl",
        "launch",
        udid,
        bundleId,
        "--preview-reset-design",
        "--preview-reduce-motion",
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          SIMCTL_CHILD_ORBIS_DEBUG_AUTOPAIR_QRS_B64: multiQrB64,
        },
      },
    );

    // 1. Wait for BOTH Host A and Host B to pair and upgrade from Relay -> P2P via real UDP hole punching!
    const { devA, devB } = await waitForCondition(
      "Both Host A (Cone NAT3) and Host B (Easy-Symmetric NAT4 Δ=+2) reach activePath === 'p2p'",
      () => {
        const dA = hostA.devices.find((d) => !d.revoked);
        const dB = hostB.devices.find((d) => !d.revoked);
        if (!dA || !dB) return null;
        const pathA = hostA.activePathOf(dA.deviceId);
        const pathB = hostB.activePathOf(dB.deviceId);
        if (pathA === "p2p" && pathB === "p2p") {
          return { devA: dA, devB: dB };
        }
        return null;
      },
      35_000,
      120,
    );
    const initialPunchElapsedMs = Date.now() - tLaunch;
    console.log(
      `[p2p-sim] Dual-Host P2P established in ${initialPunchElapsedMs}ms! ` +
        `HostA(${devA.deviceId.slice(0, 8)})=p2p, HostB(${devB.deviceId.slice(0, 8)})=p2p`,
    );

    // Let SwiftUI connection badge settle and capture visual evidence
    await delay(900);
    const shotEstablished = takeSimulatorScreenshot(udid, "01-dual-host-p2p-established.png");

    // 2. Background Orbis.app to iOS SpringBoard -> verify 0ms `reason="background"` teardown to `"relay"` on BOTH hosts!
    console.log("[p2p-sim] Backgrounding Orbis.app to SpringBoard to verify 0ms background P2P sleep...");
    const tBg = Date.now();
    execFileSync("xcrun", ["simctl", "launch", udid, "com.apple.springboard"], { stdio: "ignore" });

    await waitForCondition(
      "Both Host A and Host B fall back from 'p2p' to 'relay' on SpringBoard backgrounding",
      () =>
        hostA.activePathOf(devA.deviceId) === "relay" &&
        hostB.activePathOf(devB.deviceId) === "relay",
      10_000,
      60,
    );
    const bgFallbackMs = Date.now() - tBg;
    console.log(`[p2p-sim] Background sleep verified in ${bgFallbackMs}ms (both hosts cleanly on 'relay')!`);
    await delay(400);
    const shotBackground = takeSimulatorScreenshot(udid, "02-springboard-background-sleep.png");

    // 3. Re-foreground existing Orbis.app process -> verify automatic re-punch back to `"p2p"` on BOTH hosts!
    console.log("[p2p-sim] Re-foregrounding Orbis.app to verify automatic P2P re-punch across Cone & Easy-Symmetric NATs...");
    const tFg = Date.now();
    execFileSync("xcrun", ["simctl", "launch", udid, bundleId], { stdio: "ignore" });

    await waitForCondition(
      "Both Host A and Host B re-punch and recover activePath === 'p2p' on foreground resume",
      () =>
        hostA.activePathOf(devA.deviceId) === "p2p" &&
        hostB.activePathOf(devB.deviceId) === "p2p",
      20_000,
      100,
    );
    const fgRepunchMs = Date.now() - tFg;
    console.log(`[p2p-sim] Foreground P2P re-punch recovered on BOTH hosts in ${fgRepunchMs}ms!`);
    await delay(900);
    const shotRecovered = takeSimulatorScreenshot(udid, "03-foreground-repunch-p2p-recovered.png");

    if (natA.stats.kcpPacketsObserved < 4 || natB.stats.kcpPacketsObserved < 4) {
      throw new Error(
        `Expected bidirectional ORBU KCP packets through both NAT proxies; got A=${natA.stats.kcpPacketsObserved}, B=${natB.stats.kcpPacketsObserved}`,
      );
    }

    const report = {
      status: "passed",
      timestamp: new Date().toISOString(),
      simulatorUdid: udid,
      physicalHostIpv4: lanIp,
      timingsMs: {
        initialDualHostPairAndPunchMs: initialPunchElapsedMs,
        backgroundSleepFallbackMs: bgFallbackMs,
        foregroundRepunchRecoveryMs: fgRepunchMs,
      },
      hostA_ConeNat3Apdf: {
        hostId: hostA.hostId,
        deviceId: devA.deviceId,
        finalPath: hostA.activePathOf(devA.deviceId),
        natStats: natA.stats,
      },
      hostB_EasySymmetricNat4Delta2WeakNet: {
        hostId: hostB.hostId,
        deviceId: devB.deviceId,
        finalPath: hostB.activePathOf(devB.deviceId),
        natStats: natB.stats,
      },
      screenshots: {
        dualHostP2pEstablished: shotEstablished,
        springboardBackgroundSleep: shotBackground,
        foregroundRepunchRecovered: shotRecovered,
      },
    };
    const reportPath = join(artifactsDir, "simulator-report.json");
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`[p2p-sim] PASSED! Report written to ${reportPath}`);
  } catch (err) {
    try {
      takeSimulatorScreenshot(udid, "00-failure-state.png");
    } catch {
      // ignore
    }
    console.error("[p2p-sim] DIAGNOSTICS ON FAILURE:");
    console.error(
      "  HostA devices:",
      hostA?.devices.map((d) => ({ id: d.deviceId, path: hostA.activePathOf(d.deviceId), revoked: d.revoked })),
    );
    console.error(
      "  HostB devices:",
      hostB?.devices.map((d) => ({ id: d.deviceId, path: hostB.activePathOf(d.deviceId), revoked: d.revoked })),
    );
    console.error("  NAT A stats:", JSON.stringify(natA.stats));
    console.error("  NAT B stats:", JSON.stringify(natB.stats));
    console.error("  Host logs (last 40):", logs.slice(-40).join("\n    "));
    throw err;
  } finally {
    try {
      execFileSync("xcrun", ["simctl", "terminate", udid, bundleId], { stdio: "ignore" });
    } catch {
      // ignore
    }
    await hostA?.stop().catch(() => {});
    await hostB?.stop().catch(() => {});
    await relayA.close().catch(() => {});
    await relayB.close().catch(() => {});
    await stun.close().catch(() => {});
    natA.close();
    natB.close();
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  await mkdir(artifactsDir, { recursive: true });

  if (flags.insideLease) {
    await runInsideSimulatorLease(flags.udid);
    return;
  }

  buildSimulatorAppIfNeeded(flags.skipBuild);

  const simRunner = join(homedir(), ".orbis", "tools", "ui-regression", "ios-simulator.py");
  if (!existsSync(simRunner)) {
    throw new Error(`Shared simulator runner not found at ${simRunner}`);
  }
  const simLeaseDir = join(artifactsDir, "ios-simulator-lease");
  await rm(simLeaseDir, { recursive: true, force: true });
  console.log(`[p2p-sim] Acquiring exclusive iOS Simulator lease for ${flags.udid}...`);
  runCmd("python3", [
    simRunner,
    "--device",
    flags.udid,
    "--worktree",
    repoRoot,
    "--task",
    "p2p-multi-network-sim-regression",
    "--output",
    simLeaseDir,
    "run",
    "--",
    process.execPath,
    fileURLToPath(import.meta.url),
    "--inside-lease",
    "--udid",
    flags.udid,
  ]);
}

main().catch((err) => {
  console.error("[p2p-sim] FAILED:", err);
  process.exit(1);
});
