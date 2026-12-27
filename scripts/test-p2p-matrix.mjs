#!/usr/bin/env node
/**
 * Standardized Cross-Platform P2P Hole-Punching Multi-Network Regression Runner (`npm run test:p2p`)
 *
 * Mandatory regression gate whenever P2P hole-punching, STUN/NAT classification, ORBU UDP encryption,
 * KCP session transport, TUN/VPN socket binding, or multi-host transport selection changes.
 *
 * Executes:
 *   1. TypeScript build & typecheck (`tsc -b` + `tsc -p tsconfig.tests.json`)
 *   2. Protocol + Host Multi-Network P2P Vitest suites (10-scenario Session P2P Matrix + Campus NAT + Manager)
 *   3. iOS / macOS Swift Testing (`SessionP2PTransportTests` + `RemoteDesktopTests`)
 *   4. Android JUnit (`com.orbising.orbis.SessionP2pTransportTest` + `com.orbising.orbis.RemoteDesktopTest`)
 *   5. (With `--with-simulator`) Real iOS Simulator Dual-Host NAT Hole-Punching Interactive Regression
 */

import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const artifactsDir = join(repoRoot, ".artifacts", "p2p-regression");

function detectAndroidHome() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    "/Volumes/WD1TB/SDK/Android/sdk",
    join(homedir(), "Library", "Android", "sdk"),
    join(homedir(), "Android", "Sdk"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p));
}

function runStep(name, cmd, args, extraopts = {}) {
  const t0 = Date.now();
  console.log(`\n=== [P2P Matrix] ${name} ===`);
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: "inherit",
    ...extraopts,
  });
  const elapsedMs = Date.now() - t0;
  if (res.status !== 0) {
    throw new Error(`[P2P Matrix] Step failed (${res.status}) after ${elapsedMs}ms: ${name}`);
  }
  return { name, status: "passed", elapsedMs };
}

async function main() {
  const withSimulator = process.argv.includes("--with-simulator");
  const skipAndroid = process.argv.includes("--skip-android");
  const skipIos = process.argv.includes("--skip-ios");
  await mkdir(artifactsDir, { recursive: true });

  const steps = [];

  steps.push(runStep("TypeScript Workspace Build & Test Typecheck", "npm", ["run", "typecheck"]));

  steps.push(
    runStep("Node Protocol & Host Multi-Network P2P + Download Matrix", "npx", [
      "vitest",
      "run",
      "packages/protocol/src/session-p2p.test.ts",
      "packages/host/src/artifact-download.test.ts",
      "packages/host/src/remote-desktop-campus-nat.test.ts",
      "packages/host/src/session-p2p-manager.test.ts",
      "packages/host/src/session-p2p-network-matrix.test.ts",
    ]),
  );

  if (!skipIos && process.platform === "darwin") {
    const ownedBuild = join(homedir(), ".orbis", "tools", "ui-regression", "run-owned-build.py");
    const swiftArgs = [
      "swift",
      "test",
      "--package-path",
      join(repoRoot, "ios", "Orbis"),
      "--filter",
      "SessionP2PTransportTests|RemoteDesktopTests",
    ];
    if (existsSync(ownedBuild)) {
      const swiftLeaseDir = join(artifactsDir, "swift-unit-lease");
      rmSync(swiftLeaseDir, { recursive: true, force: true });
      steps.push(
        runStep("iOS / Darwin Swift SessionP2PTransportTests + RemoteDesktopTests (Owned Build Lease)", "python3", [
          ownedBuild,
          "--task",
          "p2p-matrix-swift-unit",
          "--resource",
          join(repoRoot, "ios", "Orbis", ".build"),
          "--output",
          swiftLeaseDir,
          "--cwd",
          repoRoot,
          "--",
          ...swiftArgs,
        ]),
      );
    } else {
      steps.push(
        runStep("iOS / Darwin Swift SessionP2PTransportTests + RemoteDesktopTests", swiftArgs[0], swiftArgs.slice(1)),
      );
    }
  }

  if (!skipAndroid) {
    const androidHome = detectAndroidHome();
    if (!androidHome) {
      throw new Error("ANDROID_HOME not found; set ANDROID_HOME or pass --skip-android");
    }
    const ownedBuild = join(homedir(), ".orbis", "tools", "ui-regression", "run-owned-build.py");
    const gradleArgs = [
      "./gradlew",
      ":app:testDebugUnitTest",
      "--tests",
      "com.orbising.orbis.SessionP2pTransportTest",
      "--tests",
      "com.orbising.orbis.RemoteDesktopTest",
      "--no-daemon",
      "-Pkotlin.compiler.execution.strategy=in-process",
      "--max-workers=2",
      "-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g",
    ];
    if (existsSync(ownedBuild)) {
      const androidLeaseDir = join(artifactsDir, "android-unit-lease");
      rmSync(androidLeaseDir, { recursive: true, force: true });
      steps.push(
        runStep(
          "Android JUnit SessionP2pTransportTest + RemoteDesktopTest (Owned Build Lease)",
          "python3",
          [
            ownedBuild,
            "--task",
            "p2p-matrix-android-unit",
            "--resource",
            join(repoRoot, "android", "app", "build"),
            "--output",
            androidLeaseDir,
            "--cwd",
            join(repoRoot, "android"),
            "--",
            ...gradleArgs,
          ],
          { env: { ...process.env, ANDROID_HOME: androidHome } },
        ),
      );
    } else {
      steps.push(
        runStep("Android JUnit SessionP2pTransportTest + RemoteDesktopTest", gradleArgs[0], gradleArgs.slice(1), {
          cwd: join(repoRoot, "android"),
          env: { ...process.env, ANDROID_HOME: androidHome },
        }),
      );
    }
  }

  if (withSimulator) {
    if (!skipIos && process.platform === "darwin") {
      steps.push(
        runStep("Real iOS Simulator 9-Scenario Multi-Network P2P & Live File-Download Regression", process.execPath, [
          join(repoRoot, "scripts", "test-p2p-ios-simulator.mjs"),
        ]),
      );
    }
    if (!skipAndroid) {
      steps.push(
        runStep(
          "Real Android 15 Emulator 9-Scenario Multi-Network P2P & Live File-Download Regression",
          process.execPath,
          [join(repoRoot, "scripts", "test-p2p-android-emulator.mjs")],
        ),
      );
    }
  }

  const summaryPath = join(artifactsDir, "matrix-summary.json");
  await writeFile(
    summaryPath,
    `${JSON.stringify(
      {
        status: "passed",
        timestamp: new Date().toISOString(),
        withSimulator,
        steps,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  console.log(`\n[P2P Matrix] ALL ${steps.length} STAGES PASSED! Summary: ${summaryPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
