#!/usr/bin/env node
/**
 * Real Android 15 Emulator Full-Spectrum Multi-Network P2P & Live File-Download Regression (`S1..S9`)
 *
 * Acquires an exclusive Android 15 Emulator lease (`~/.orbis/tools/ui-regression/android-emulator.py`),
 * installs `app-debug.apk` & `app-debug-androidTest.apk`, runs `SessionP2pMultiNetworkLiveE2EInstrumentedTest`
 * rendering the real `RemoteApp` Compose UI on `Orbis_UI_Polish_35`, and executes all 9 real OS-socket
 * network topologies & multi-MB `file.download` transfers with Android-disk SHA-256 verification:
 *   - S1: Cone NAT3 Broadband (`8ms` RTT, `0%` loss) + `4 MiB` P2P download
 *   - S2: Cross-Carrier WAN + Wi-Fi/5G Packet Reordering (`40ms` RTT, `0.5%` loss, `20%` `4-14ms` reorder) + `4 MiB` P2P download
 *   - S3: Positive-Step Sequential Easy-Symmetric NAT4 (`Δ = +2`, `50ms` RTT, `14ms` jitter, `3%` loss) + `3 MiB` P2P download
 *   - S4: Negative-Step Easy-Symmetric NAT4 (`Δ = -3`, `30ms` RTT, `2%` loss) + Out-of-Order STUN RTT (`+45ms`) & Non-3478 STUN + `2 MiB` P2P download
 *   - S5: Harsh Weak Wireless Edge (`15%` UDP packet loss + `35ms` heavy jitter) + `2 MiB` P2P download
 *   - S6: Mid-Download Wi-Fi -> 5G NAT Port Rebinding / Roaming (`rebindWanPort()` mid-flight) + `4 MiB` seamless P2P download
 *   - S7: VPN / PPPoE / TUN `> 600B` MTU Blackhole -> `~2.4s` Active Stall Detection & Seamless `p2p -> relay` `2 MiB` Download Continuity
 *   - S8: Unpunchable Double Random Hard-Symmetric CGNAT (`NAT4 × NAT4`) -> Clean `relay` Fallback + `2 MiB` Relay download
 *   - S9: App Background `0ms` Sleep (`p2p -> relay`) -> Foreground Re-Punch (`relay -> p2p`) -> Local LAN Priority Takeover (`p2p -> lan`, `reason="lan_ready"`) + `4 MiB` LAN download
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createDeterministicFixtures,
  detectPhysicalLanIpv4,
  GatedTcpLanProxy,
  LocalControlledDualPortStun,
  MobileHarnessHttpServer,
  RealOsUdpNatProxy,
  waitForCondition,
} from "./p2p-multi-network-harness.mjs";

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

const DEFAULT_ANDROID_SDK = process.env.ANDROID_HOME ?? "/Volumes/WD1TB/SDK/Android/sdk";
const DEFAULT_AVD_NAME = process.env.ORBIS_P2P_AVD ?? "Orbis_UI_Polish_35";
const artifactsDir = join(repoRoot, ".artifacts", "p2p-regression");
const androidDir = join(repoRoot, "android");
const debugApkPath = join(androidDir, "app", "build", "outputs", "apk", "debug", "app-debug.apk");
const androidTestApkPath = join(
  androidDir,
  "app",
  "build",
  "outputs",
  "apk",
  "androidTest",
  "debug",
  "app-debug-androidTest.apk",
);

function parseArgs(argv) {
  const flags = {
    insideLease: false,
    skipBuild: false,
    avd: DEFAULT_AVD_NAME,
    sdk: DEFAULT_ANDROID_SDK,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--inside-lease") flags.insideLease = true;
    else if (a === "--skip-build") flags.skipBuild = true;
    else if (a === "--avd" && argv[i + 1]) {
      flags.avd = argv[i + 1];
      i += 1;
    } else if (a === "--sdk" && argv[i + 1]) {
      flags.sdk = argv[i + 1];
      i += 1;
    }
  }
  return flags;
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

function buildAndroidApksIfNeeded(skipBuild, sdkPath) {
  console.log("[p2p-android-emu] Compiling TypeScript workspaces (@orbis/protocol, @orbis/host, @orbis/relay, @orbis/e2e)...");
  runCmd("npx", ["tsc", "-b"]);

  if (skipBuild && existsSync(debugApkPath) && existsSync(androidTestApkPath)) {
    console.log(`[p2p-android-emu] Reusing existing debug & androidTest APKs under ${androidDir}`);
    return;
  }

  console.log("[p2p-android-emu] Building :app:assembleDebug and :app:assembleDebugAndroidTest...");
  const ownedBuild = join(homedir(), ".orbis", "tools", "ui-regression", "run-owned-build.py");
  const gradleEnv = {
    ...process.env,
    ANDROID_HOME: sdkPath,
    ANDROID_SDK_ROOT: sdkPath,
  };
  const gradleCmd = [
    join(androidDir, "gradlew"),
    ":app:assembleDebug",
    ":app:assembleDebugAndroidTest",
    "--no-daemon",
  ];
  if (existsSync(ownedBuild)) {
    const leaseLogDir = join(artifactsDir, "android-build-lease-log");
    const recoverOwned = join(homedir(), ".orbis", "tools", "ui-regression", "recover-owned-build.py");
    const res = spawnSync(
      "python3",
      [
        ownedBuild,
        "--task",
        "p2p-android-apk-build",
        "--resource",
        join(androidDir, "app", "build"),
        "--output",
        leaseLogDir,
        "--cwd",
        androidDir,
        "--",
        ...gradleCmd,
      ],
      { cwd: androidDir, stdio: "inherit", env: gradleEnv },
    );
    if (res.status !== 0) {
      let gradleExit = 1;
      try {
        const parsed = JSON.parse(readFileSync(join(leaseLogDir, "result.json"), "utf8"));
        gradleExit = typeof parsed.exitCode === "number" ? parsed.exitCode : 1;
      } catch {
        gradleExit = 1;
      }
      if (gradleExit === 0 && existsSync(recoverOwned)) {
        runCmd(
          "python3",
          [
            recoverOwned,
            "--session",
            leaseLogDir,
            "--output",
            join(artifactsDir, "android-build-lease-recover"),
          ],
          { env: gradleEnv },
        );
      } else {
        throw new Error(`gradlew failed under owned-build lease (status=${res.status}, gradleExit=${gradleExit})`);
      }
    }
  } else {
    runCmd(gradleCmd[0], gradleCmd.slice(1), { cwd: androidDir, env: gradleEnv });
  }
}

function adbArgs(serial, subArgs) {
  // `ORBIS_ADB` wrapper from `android-emulator.py` already scopes `-s <serial>`;
  // raw `adb` / `adb.exe` requires explicit `-s <serial>`.
  if (!process.env.ORBIS_ADB && serial && serial !== "unknown-serial") {
    return ["-s", serial, ...subArgs];
  }
  return subArgs;
}

function takeAndroidScreenshot(adbBin, serial, filename) {
  const target = join(artifactsDir, filename);
  const remoteTmp = "/sdcard/orbis-p2p-regression-shot.png";
  execFileSync(adbBin, adbArgs(serial, ["shell", "screencap", "-p", remoteTmp]), { stdio: "ignore" });
  execFileSync(adbBin, adbArgs(serial, ["pull", remoteTmp, target]), { stdio: "ignore" });
  console.log(`[p2p-android-emu] Captured screenshot: ${target}`);
  return target;
}

function assertVerifiedDownload(dlResult, fixture, scenarioId) {
  if (!dlResult?.ok) {
    throw new Error(`[${scenarioId}] Android download failed: ${JSON.stringify(dlResult)}`);
  }
  if (dlResult.size !== fixture.size) {
    throw new Error(`[${scenarioId}] Size mismatch: expected ${fixture.size}, got ${dlResult.size}`);
  }
  if (dlResult.sha256 !== fixture.sha256) {
    throw new Error(
      `[${scenarioId}] SHA-256 mismatch on Android disk! expected=${fixture.sha256}, actual=${dlResult.sha256}`,
    );
  }
}

async function runInsideEmulatorLease() {
  await mkdir(artifactsDir, { recursive: true });
  const tempRoot = await mkdtemp(join(tmpdir(), "orbis-p2p-android-multi-net-"));
  const fixturesDir = join(tempRoot, "fixtures");
  await mkdir(fixturesDir, { recursive: true });

  const adbBin = process.env.ORBIS_ADB ?? process.env.ADB_BIN ?? "adb";
  const serial = process.env.ORBIS_ANDROID_SERIAL ?? process.env.ANDROID_SERIAL ?? "unknown-serial";
  const lanIp = detectPhysicalLanIpv4();
  console.log(`[p2p-android-emu] Running 9-scenario multi-network regression inside Android Emulator ${serial} (host IPv4=${lanIp})`);

  const { decodeStunBindingRequest, encodeStunBindingSuccessResponse } = await import(
    "../packages/protocol/dist/index.js"
  );
  const { encodePairingQrText, loadOrCreateHostIdentity } = await import("../packages/e2e/dist/index.js");
  const { createRelayServer } = await import("../packages/relay/dist/index.js");
  const { HostService } = await import("../packages/host/dist/host-service.js");

  const fixtures = await createDeterministicFixtures(fixturesDir, [2, 3, 4]);
  const stun = new LocalControlledDualPortStun({
    host: lanIp,
    decodeStunBindingRequest,
    encodeStunBindingSuccessResponse,
  });
  await stun.start();

  const relay = await createRelayServer({
    host: lanIp,
    port: 0,
    runtimeCredentials: [
      "a-s1-cred",
      "a-s2-cred",
      "a-s3-cred",
      "a-s4-cred",
      "a-s5-cred",
      "a-s6-cred",
      "a-s7-cred",
      "a-s8-cred",
      "a-s9-cred",
    ],
    adminToken: "android-multi-net-admin",
  });

  // Bind HTTP harness on `lanIp` so the Android Emulator (`10.0.2.15`) can reach it directly over QEMU SLIRP!
  const harnessHttp = new MobileHarnessHttpServer({ bindIp: lanIp });
  await harnessHttp.start();

  const hostLogs = [];
  const scenarioResults = [];
  const screenshots = {};
  let instrumentProc = null;
  let instrumentOutput = "";

  const createScenarioHost = async ({
    id,
    hostName,
    cred,
    natConfig,
    stunServers = stun.defaultStunList,
    enableLan = false,
  }) => {
    const dir = join(tempRoot, id);
    await mkdir(dir, { recursive: true });
    await loadOrCreateHostIdentity({ dir, hostName });
    const nat = new RealOsUdpNatProxy({
      name: `Android-${id}-${natConfig.mode}`,
      bindIp: lanIp,
      // Android Emulator egresses via QEMU SLIRP user-mode NAT (which allocates a distinct
      // randomized macOS host UDP port per destination 4-tuple, i.e., mobile is behind Symmetric NAT4).
      // Non-STUN peer-punched WAN sockets use Address-Dependent Filtering (`adf`), while STUN-only
      // sockets in `easy_sym`/`hard_sym` remain closed so linear `+2`/`-3` prediction is still required!
      peerFilterMode: "adf",
      ...natConfig,
    });
    await nat.prewarmPorts();

    const host = await HostService.create({
      relayUrl: relay.url,
      credential: cred,
      adminToken: "android-multi-net-admin",
      stateDir: dir,
      openClaw: false,
      opencodeConnection: false,
      lan: enableLan,
      ...(enableLan ? { lanPort: 0 } : {}),
      reconnect: true,
      log: (line) => hostLogs.push(`[${id}] ${line}`),
      sessionP2pUdpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: false,
        interfaces: {},
        stunServers,
        stunTimeoutMs: 350,
        natPmpGateway: false,
        registerVirtualReceiver: (deliver) => {
          nat.deliverToHost = deliver;
        },
        sendHook: (_sock, pkt, dstPort, dstAddr) => {
          nat.sendFromHost(pkt, dstPort, dstAddr);
        },
      },
    });
    await host.start();

    let lanGate = null;
    if (enableLan) {
      const realLanPort = host.lan?.port;
      if (!realLanPort) throw new Error(`[${id}] Expected host.lan.port to be listening`);
      lanGate = new GatedTcpLanProxy({
        bindIp: lanIp,
        targetHost: "127.0.0.1",
        targetPort: realLanPort,
        enabled: false,
      });
      await lanGate.start();
      Object.defineProperty(host.lan, "endpoints", {
        configurable: true,
        get: () => [{ host: lanIp, port: lanGate.port }],
      });
    }

    const cleanup = async () => {
      await harnessHttp.sendCommand("unpair", { hostId: host.hostId }, 15_000).catch(() => {});
      await lanGate?.close().catch(() => {});
      await host.stop().catch(() => {});
      nat.close();
    };

    return { host, nat, lanGate, cleanup };
  };

  try {
    console.log("[p2p-android-emu] Installing app-debug.apk and app-debug-androidTest.apk...");
    runCmd(adbBin, adbArgs(serial, ["install", "-r", "-t", debugApkPath]));
    runCmd(adbBin, adbArgs(serial, ["install", "-r", "-t", androidTestApkPath]));

    console.log(`[p2p-android-emu] Launching SessionP2pMultiNetworkLiveE2EInstrumentedTest -> ${harnessHttp.baseUrl}...`);
    instrumentProc = spawn(
      adbBin,
      adbArgs(serial, [
        "shell",
        "am",
        "instrument",
        "-w",
        "-e",
        "class",
        "com.orbising.orbis.SessionP2pMultiNetworkLiveE2EInstrumentedTest",
        "-e",
        "harnessUrl",
        harnessHttp.baseUrl,
        "com.orbising.orbis.test/androidx.test.runner.AndroidJUnitRunner",
      ]),
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    instrumentProc.stdout.on("data", (d) => {
      instrumentOutput += d.toString("utf8");
    });
    instrumentProc.stderr.on("data", (d) => {
      instrumentOutput += d.toString("utf8");
    });

    await waitForCondition(
      "Android instrumentation harness connected",
      () => {
        if (instrumentProc.exitCode !== null) {
          throw new Error(`Instrumentation exited early (${instrumentProc.exitCode}):\n${instrumentOutput}`);
        }
        return harnessHttp.pollCount > 0;
      },
      35_000,
      120,
    );
    const bootStatus = await harnessHttp.sendCommand("status");
    console.log("[p2p-android-emu] Harness ready:", JSON.stringify(bootStatus));

    // =========================================================================
    // S1: Cone NAT3 Broadband (8ms RTT, 0% loss) + 4 MiB P2P download
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S1: Cone NAT3 Broadband (8ms RTT, 0% loss) + 4 MiB Download ===");
      const ctx = await createScenarioHost({
        id: "S1",
        hostName: "Android S1 Cone NAT3",
        cred: "a-s1-cred",
        natConfig: { mode: "cone", oneWayDelayMs: 4, jitterMs: 0, lossRate: 0, seed: 0x1111_a001 },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S1 pair failed: ${JSON.stringify(pairRes)}`);
        await waitForCondition(
          "S1 activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          20_000,
        );
        const punchMs = Date.now() - t0;
        const fix4 = fixtures.get(4);
        const dl = await harnessHttp.sendCommand("download", { remotePath: fix4.path });
        assertVerifiedDownload(dl, fix4, "S1");
        if (dl.finalActivePath !== "p2p" || ctx.nat.stats.maxDatagramBytesObserved > 1200) {
          throw new Error(`S1 unexpected path/MTU: path=${dl.finalActivePath} maxB=${ctx.nat.stats.maxDatagramBytesObserved}`);
        }
        screenshots.s1ConeNat3 = takeAndroidScreenshot(adbBin, serial, "android-s1-cone-nat3-4mib-p2p.png");
        console.log(`[p2p-android-emu] S1 PASSED: punch=${punchMs}ms, 4MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s)`);
        scenarioResults.push({
          id: "S1",
          topology: "Cone NAT3 Broadband (8ms RTT, 0% loss)",
          punchMs,
          fileSizeMiB: 4,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S2: Cross-Carrier WAN + 20% Packet Reordering (40ms RTT, 0.5% loss) + 4 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S2: Cross-Carrier WAN + 20% Reordering (40ms RTT, 0.5% loss) + 4 MiB ===");
      const ctx = await createScenarioHost({
        id: "S2",
        hostName: "Android S2 Reorder",
        cred: "a-s2-cred",
        natConfig: {
          mode: "cone",
          oneWayDelayMs: 20,
          jitterMs: 2,
          lossRate: 0.005,
          reorderRate: 0.2,
          reorderMinMs: 4,
          reorderMaxMs: 14,
          seed: 0x2222_a002,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S2 pair failed: ${JSON.stringify(pairRes)}`);
        await waitForCondition(
          "S2 activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          20_000,
        );
        const punchMs = Date.now() - t0;
        const fix4 = fixtures.get(4);
        const dl = await harnessHttp.sendCommand("download", { remotePath: fix4.path });
        assertVerifiedDownload(dl, fix4, "S2");
        if (dl.finalActivePath !== "p2p" || ctx.nat.stats.reorderedPackets < 20) {
          throw new Error(
            `S2 expected active P2P with real packet reordering; path=${dl.finalActivePath}, reordered=${ctx.nat.stats.reorderedPackets}`,
          );
        }
        console.log(
          `[p2p-android-emu] S2 PASSED: punch=${punchMs}ms, 4MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s), reordered=${ctx.nat.stats.reorderedPackets}`,
        );
        scenarioResults.push({
          id: "S2",
          topology: "Cross-Carrier WAN + 20% Packet Reordering (40ms RTT, 0.5% loss)",
          punchMs,
          fileSizeMiB: 4,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S3: Positive-Step Easy-Symmetric NAT4 (Δ=+2, 50ms RTT, 14ms jitter, 3% loss) + 3 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S3: Easy-Symmetric NAT4 (Δ=+2, 50ms RTT, 14ms jitter, 3% loss) + 3 MiB ===");
      const ctx = await createScenarioHost({
        id: "S3",
        hostName: "Android S3 EasySym+2",
        cred: "a-s3-cred",
        natConfig: {
          mode: "easy_sym",
          portDelta: 2,
          oneWayDelayMs: 25,
          jitterMs: 14,
          lossRate: 0.03,
          seed: 0x3333_a003,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S3 pair failed: ${JSON.stringify(pairRes)}`);
        await waitForCondition(
          "S3 EasySym Δ=+2 activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          25_000,
        );
        const punchMs = Date.now() - t0;
        const fix3 = fixtures.get(3);
        const dl = await harnessHttp.sendCommand("download", { remotePath: fix3.path });
        assertVerifiedDownload(dl, fix3, "S3");
        if (dl.finalActivePath !== "p2p") {
          throw new Error(`S3 expected finalActivePath === 'p2p', got ${dl.finalActivePath}`);
        }
        screenshots.s3EasySymPlus2 = takeAndroidScreenshot(adbBin, serial, "android-s3-easysym-plus2-3mib-p2p.png");
        console.log(`[p2p-android-emu] S3 PASSED: punch=${punchMs}ms, 3MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s)`);
        scenarioResults.push({
          id: "S3",
          topology: "Easy-Symmetric NAT4 (Δ=+2, 50ms RTT, 14ms jitter, 3% loss)",
          punchMs,
          fileSizeMiB: 3,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S4: Negative-Step Easy-Symmetric NAT4 (Δ=-3) + Out-of-Order STUN (+45ms) + Non-3478 STUN + 2 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S4: Negative-Step Easy-Symmetric NAT4 (Δ=-3) + Out-of-Order STUN (+45ms) + 2 MiB ===");
      stun.setOutOfOrderDelay({ portADelayMs: 45, portBDelayMs: 0 });
      const ctx = await createScenarioHost({
        id: "S4",
        hostName: "Android S4 EasySym-3",
        cred: "a-s4-cred",
        stunServers: stun.nonStandardStunList,
        natConfig: {
          mode: "easy_sym",
          portDelta: -3,
          oneWayDelayMs: 15,
          jitterMs: 6,
          lossRate: 0.02,
          seed: 0x4444_a004,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S4 pair failed: ${JSON.stringify(pairRes)}`);
        await waitForCondition(
          "S4 EasySym Δ=-3 activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          25_000,
        );
        const punchMs = Date.now() - t0;
        const fix2 = fixtures.get(2);
        const dl = await harnessHttp.sendCommand("download", { remotePath: fix2.path });
        assertVerifiedDownload(dl, fix2, "S4");
        if (dl.finalActivePath !== "p2p") {
          throw new Error(`S4 expected finalActivePath === 'p2p', got ${dl.finalActivePath}`);
        }
        console.log(`[p2p-android-emu] S4 PASSED: punch=${punchMs}ms, 2MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s)`);
        scenarioResults.push({
          id: "S4",
          topology: "Negative-Step Easy-Symmetric NAT4 (Δ=-3, +45ms out-of-order STUN, non-3478 STUN, 30ms RTT, 2% loss)",
          punchMs,
          fileSizeMiB: 2,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        stun.setOutOfOrderDelay({ portADelayMs: 0, portBDelayMs: 0 });
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S5: Harsh Weak Wireless Edge (15% random UDP loss + 35ms heavy jitter) + 2 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S5: Harsh Weak Wireless Edge (15% UDP loss + 35ms jitter) + 2 MiB ===");
      const ctx = await createScenarioHost({
        id: "S5",
        hostName: "Android S5 Harsh Loss",
        cred: "a-s5-cred",
        natConfig: {
          mode: "cone",
          oneWayDelayMs: 12,
          jitterMs: 35,
          lossRate: 0.15,
          seed: 0x5555_a005,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S5 pair failed: ${JSON.stringify(pairRes)}`);
        await waitForCondition(
          "S5 15% loss activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          25_000,
        );
        const punchMs = Date.now() - t0;
        const fix2 = fixtures.get(2);
        const dl = await harnessHttp.sendCommand(
          "download",
          { remotePath: fix2.path, timeoutMs: 90_000 },
          110_000,
        );
        assertVerifiedDownload(dl, fix2, "S5");
        if (ctx.nat.stats.droppedBySimulatedLoss < 30) {
          throw new Error(`S5 expected heavy packet drops, got ${ctx.nat.stats.droppedBySimulatedLoss}`);
        }
        console.log(
          `[p2p-android-emu] S5 PASSED: punch=${punchMs}ms, 2MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s), dropped=${ctx.nat.stats.droppedBySimulatedLoss}, path=${dl.finalActivePath}`,
        );
        scenarioResults.push({
          id: "S5",
          topology: "Harsh Weak Wireless Edge (15% random UDP loss + 35ms heavy jitter)",
          punchMs,
          fileSizeMiB: 2,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S6: Mid-Download Wi-Fi -> 5G NAT Port Rebinding / Roaming + 4 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S6: Mid-Download Wi-Fi -> 5G NAT Port Rebinding + 4 MiB Seamless P2P ===");
      const ctx = await createScenarioHost({
        id: "S6",
        hostName: "Android S6 Roaming",
        cred: "a-s6-cred",
        natConfig: {
          mode: "cone",
          oneWayDelayMs: 12,
          jitterMs: 4,
          lossRate: 0.01,
          seed: 0x6666_a006,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S6 pair failed: ${JSON.stringify(pairRes)}`);
        const dev = await waitForCondition(
          "S6 activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          20_000,
        );
        const punchMs = Date.now() - t0;
        const baselineKcp = ctx.nat.stats.kcpPacketsObserved;
        const fix4 = fixtures.get(4);
        const dlPromise = harnessHttp.sendCommand("download", {
          remotePath: fix4.path,
          timeoutMs: 60_000,
        });

        await waitForCondition(
          "S6 >= 100 KCP packets in flight before NAT port rebind",
          () => ctx.nat.stats.kcpPacketsObserved - baselineKcp >= 100,
          15_000,
          15,
        );
        const rebindInfo = await ctx.nat.rebindWanPort();
        console.log(`[p2p-android-emu] S6 triggered live NAT WAN port rebind mid-download: ${rebindInfo.oldPort} -> ${rebindInfo.newPort}`);

        const dl = await dlPromise;
        assertVerifiedDownload(dl, fix4, "S6");
        if (ctx.host.activePathOf(dev.deviceId) !== "p2p" || dl.finalActivePath !== "p2p") {
          throw new Error(
            `S6 expected P2P session to survive mid-download NAT port rebind; hostPath=${ctx.host.activePathOf(dev.deviceId)} appPath=${dl.finalActivePath}`,
          );
        }
        console.log(
          `[p2p-android-emu] S6 PASSED: NAT rebound ${rebindInfo.oldPort}->${rebindInfo.newPort}, 4MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s) on uninterrupted p2p!`,
        );
        scenarioResults.push({
          id: "S6",
          topology: "Mid-Download Wi-Fi -> 5G NAT Port Rebinding (20ms RTT, 1% loss)",
          punchMs,
          rebindInfo,
          fileSizeMiB: 4,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S7: VPN / PPPoE / TUN >600B MTU Blackhole -> ~2.4s Stall Failover & Seamless 2 MiB Relay Continuity
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S7: VPN/TUN >600B MTU Blackhole -> ~2.4s Stall Failover & 2 MiB Relay Continuity ===");
      const ctx = await createScenarioHost({
        id: "S7",
        hostName: "Android S7 MTU Blackhole",
        cred: "a-s7-cred",
        natConfig: {
          mode: "cone",
          oneWayDelayMs: 8,
          jitterMs: 2,
          lossRate: 0,
          seed: 0x7777_a007,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S7 pair failed: ${JSON.stringify(pairRes)}`);
        const dev = await waitForCondition(
          "S7 initial activePath === 'p2p'",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          20_000,
        );
        const punchMs = Date.now() - t0;

        ctx.nat.setMaxDatagramBytes(600);
        const fix2 = fixtures.get(2);
        const tBlackholeStart = Date.now();
        const dlPromise = harnessHttp.sendCommand("download", {
          remotePath: fix2.path,
          timeoutMs: 60_000,
        });

        await waitForCondition(
          "S7 active stall detector downgrades Host path from 'p2p' to 'relay'",
          () => ctx.nat.stats.droppedByMtuBlackhole > 0 && ctx.host.activePathOf(dev.deviceId) === "relay",
          12_000,
          60,
        );
        const stallFailoverMs = Date.now() - tBlackholeStart;

        const dl = await dlPromise;
        assertVerifiedDownload(dl, fix2, "S7");
        if (dl.finalActivePath !== "relay") {
          throw new Error(`S7 expected download to finish on 'relay', got ${dl.finalActivePath}`);
        }
        screenshots.s7MtuBlackholeFailover = takeAndroidScreenshot(
          adbBin,
          serial,
          "android-s7-mtu-blackhole-relay-failover.png",
        );
        console.log(
          `[p2p-android-emu] S7 PASSED: stallFailover=${stallFailoverMs}ms, seamless 2MiB completed on relay in ${dl.elapsedMs}ms (paths=${JSON.stringify(dl.observedPaths)})`,
        );
        scenarioResults.push({
          id: "S7",
          topology: "VPN/PPPoE/TUN >600B MTU Blackhole -> Active Stall Failover to Relay",
          punchMs,
          stallFailoverMs,
          fileSizeMiB: 2,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S8: Unpunchable Double Random Hard-Symmetric CGNAT (NAT4 x NAT4) -> Clean Relay Fallback + 2 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S8: Unpunchable Double Hard-Symmetric CGNAT (NAT4 x NAT4) -> Clean Relay + 2 MiB ===");
      const ctx = await createScenarioHost({
        id: "S8",
        hostName: "Android S8 Double HardSym",
        cred: "a-s8-cred",
        natConfig: {
          mode: "hard_sym",
          oneWayDelayMs: 18,
          jitterMs: 5,
          lossRate: 0,
          seed: 0x8888_a008,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({ ttlSeconds: 180 });
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S8 pair failed: ${JSON.stringify(pairRes)}`);
        const dev = await waitForCondition(
          "S8 device paired on relay",
          () => ctx.host.devices.find((x) => !x.revoked) ?? null,
          10_000,
        );
        await waitForCondition(
          "S8 real UDP punch probes blocked by Double Hard-Symmetric CGNAT APDF",
          () => ctx.nat.stats.droppedByApdfFirewall > 0 && ctx.nat.stats.droppedByPeerCgnatApdf > 0,
          10_000,
          100,
        );
        await delay(6_500);
        if (ctx.host.activePathOf(dev.deviceId) !== "relay") {
          throw new Error(`S8 expected unpunchable CGNAT to remain on 'relay', got ${ctx.host.activePathOf(dev.deviceId)}`);
        }

        const fix2 = fixtures.get(2);
        const dl = await harnessHttp.sendCommand("download", { remotePath: fix2.path });
        assertVerifiedDownload(dl, fix2, "S8");
        if (dl.finalActivePath !== "relay") {
          throw new Error(`S8 expected finalActivePath === 'relay', got ${dl.finalActivePath}`);
        }
        console.log(
          `[p2p-android-emu] S8 PASSED: stayed cleanly on 'relay' (apdfDrops=${ctx.nat.stats.droppedByApdfFirewall}, peerCgnatDrops=${ctx.nat.stats.droppedByPeerCgnatApdf}), 2MiB=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s)`,
        );
        scenarioResults.push({
          id: "S8",
          topology: "Unpunchable Double Random Hard-Symmetric CGNAT (NAT4 x NAT4) -> Relay Fallback",
          punchMs: null,
          fileSizeMiB: 2,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    // =========================================================================
    // S9: App Lifecycle (0ms Background Sleep & Foreground Re-Punch) + Local LAN Takeover (p2p -> lan) + 4 MiB
    // =========================================================================
    {
      console.log("\n[p2p-android-emu] === S9: Background Sleep -> Foreground Re-Punch -> Local LAN Takeover + 4 MiB ===");
      const ctx = await createScenarioHost({
        id: "S9",
        hostName: "Android S9 Lifecycle & LAN",
        cred: "a-s9-cred",
        enableLan: true,
        natConfig: {
          mode: "cone",
          oneWayDelayMs: 10,
          jitterMs: 3,
          lossRate: 0.01,
          seed: 0x9999_a009,
        },
      });
      try {
        const win = await ctx.host.openPairingWindow({
          lan: [{ host: lanIp, port: ctx.lanGate.port }],
          ttlSeconds: 180,
        });
        const t0 = Date.now();
        const pairRes = await harnessHttp.sendCommand("pair", { qr: encodePairingQrText(win.payload) });
        if (!pairRes.ok) throw new Error(`S9 pair failed: ${JSON.stringify(pairRes)}`);
        const dev = await waitForCondition(
          "S9 initial activePath === 'p2p' while LAN gate is closed",
          () => {
            const d = ctx.host.devices.find((x) => !x.revoked);
            return d && ctx.host.activePathOf(d.deviceId) === "p2p" ? d : null;
          },
          20_000,
        );
        const punchMs = Date.now() - t0;

        // 9a. Background sleep (`set_foreground(false)`) -> immediate `p2p -> relay` (`reason="background"`)
        const tBg = Date.now();
        await harnessHttp.sendCommand("set_foreground", { visible: false });
        await waitForCondition(
          "S9 background sleep p2p -> relay",
          () => ctx.host.activePathOf(dev.deviceId) === "relay",
          10_000,
          50,
        );
        const bgSleepMs = Date.now() - tBg;
        screenshots.s9BackgroundSleep = takeAndroidScreenshot(adbBin, serial, "android-s9a-background-sleep.png");

        // 9b. Foreground resume (`set_foreground(true)`) -> automatic `relay -> p2p` re-punch
        const tFg = Date.now();
        await harnessHttp.sendCommand("set_foreground", { visible: true });
        await waitForCondition(
          "S9 foreground re-punch relay -> p2p",
          () => ctx.host.activePathOf(dev.deviceId) === "p2p",
          20_000,
          80,
        );
        const fgRepunchMs = Date.now() - tFg;
        screenshots.s9ForegroundRepunch = takeAndroidScreenshot(adbBin, serial, "android-s9b-foreground-repunch-p2p.png");

        // 9c. Open Local LAN Gate -> automatic `p2p -> lan` priority takeover (`reason="lan_ready"`)
        const tLan = Date.now();
        ctx.lanGate.setEnabled(true);
        await waitForCondition(
          "S9 local LAN priority takeover p2p -> lan",
          () => ctx.host.activePathOf(dev.deviceId) === "lan",
          15_000,
          80,
        );
        const lanTakeoverMs = Date.now() - tLan;
        await waitForCondition(
          "S9 Android UI observes activePath === 'lan'",
          async () => {
            const st = await harnessHttp.sendCommand("status");
            return st.activePath === "lan";
          },
          10_000,
          150,
        );

        const fix4 = fixtures.get(4);
        const dl = await harnessHttp.sendCommand("download", { remotePath: fix4.path });
        assertVerifiedDownload(dl, fix4, "S9");
        if (dl.finalActivePath !== "lan") {
          throw new Error(`S9 expected download on 'lan', got ${dl.finalActivePath}`);
        }
        screenshots.s9LanTakeover = takeAndroidScreenshot(adbBin, serial, "android-s9c-lan-takeover-4mib.png");
        console.log(
          `[p2p-android-emu] S9 PASSED: bgSleep=${bgSleepMs}ms, fgRepunch=${fgRepunchMs}ms, lanTakeover=${lanTakeoverMs}ms, 4MiB on LAN=${dl.elapsedMs}ms (${dl.mibPerSec} MiB/s)`,
        );
        scenarioResults.push({
          id: "S9",
          topology: "Lifecycle (0ms Background Sleep & Foreground Re-Punch) + Local LAN Priority Takeover (p2p -> lan)",
          punchMs,
          bgSleepMs,
          fgRepunchMs,
          lanTakeoverMs,
          lanGateStats: ctx.lanGate.stats,
          fileSizeMiB: 4,
          downloadMs: dl.elapsedMs,
          throughputMiBs: dl.mibPerSec,
          finalPath: dl.finalActivePath,
          observedPaths: dl.observedPaths,
          sha256Verified: true,
          natStats: ctx.nat.stats,
        });
      } finally {
        await ctx.cleanup();
      }
    }

    await harnessHttp.sendCommand("finish", {}, 10_000);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("Timed out waiting for Android instrumentation to exit")), 15_000);
      instrumentProc.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0 && !instrumentOutput.includes("FAILURES!!!")) res();
        else rej(new Error(`Android instrumentation failed (code=${code}):\n${instrumentOutput}`));
      });
    });

    const report = {
      status: "passed",
      platform: "Android 15 Emulator (Orbis_UI_Polish_35 / API 35)",
      timestamp: new Date().toISOString(),
      emulatorSerial: serial,
      physicalHostIpv4: lanIp,
      stunStats: stun.stats,
      scenariosPassed: scenarioResults.length,
      scenarios: scenarioResults,
      screenshots,
    };
    const reportPath = join(artifactsDir, "android-emulator-multi-network-report.json");
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`\n[p2p-android-emu] ALL ${scenarioResults.length}/9 SCENARIOS PASSED! Report: ${reportPath}`);
  } catch (err) {
    try {
      takeAndroidScreenshot(adbBin, serial, "00-android-failure-state.png");
    } catch {
      // ignore
    }
    console.error("[p2p-android-emu] FAILURE DIAGNOSTICS:");
    console.error("  Instrumentation output:\n", instrumentOutput.slice(-3000));
    console.error("  Host logs (last 50):\n  ", hostLogs.slice(-50).join("\n  "));
    throw err;
  } finally {
    if (instrumentProc && instrumentProc.exitCode === null) {
      instrumentProc.kill("SIGTERM");
    }
    await harnessHttp.close().catch(() => {});
    await relay.close().catch(() => {});
    await stun.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  await mkdir(artifactsDir, { recursive: true });

  if (flags.insideLease) {
    await runInsideEmulatorLease();
    return;
  }

  buildAndroidApksIfNeeded(flags.skipBuild, flags.sdk);

  const emuRunner = join(homedir(), ".orbis", "tools", "ui-regression", "android-emulator.py");
  if (!existsSync(emuRunner)) {
    throw new Error(`Shared Android emulator runner not found at ${emuRunner}`);
  }
  const emuLeaseDir = join(artifactsDir, "android-emulator-lease");
  await rm(emuLeaseDir, { recursive: true, force: true });
  console.log(`[p2p-android-emu] Acquiring exclusive Android Emulator lease for ${flags.avd}...`);
  runCmd("python3", [
    emuRunner,
    "run",
    "--sdk",
    flags.sdk,
    "--device",
    flags.avd,
    "--worktree",
    repoRoot,
    "--task",
    "p2p-android-9-network-regression",
    "--output",
    emuLeaseDir,
    "--",
    process.execPath,
    fileURLToPath(import.meta.url),
    "--inside-lease",
    "--avd",
    flags.avd,
    "--sdk",
    flags.sdk,
  ]);
}

main().catch((err) => {
  console.error("[p2p-android-emu] FAILED:", err);
  process.exitCode = 1;
});
