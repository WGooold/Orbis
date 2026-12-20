import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RemoteDesktopHelperClient } from "./remote-desktop-helper-client.js";

const execFileAsync = promisify(execFile);
const describeMac = process.platform === "darwin" ? describe : describe.skip;

describeMac("orbis-desktop-helper native macOS binary integration (ADR-0120)", () => {
  let tempDir = "";
  let helperBin = "";

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-desktop-helper-native-"));
    helperBin = join(tempDir, "orbis-desktop-helper");
    const swiftSource = resolve(
      fileURLToPath(new URL(".", import.meta.url)),
      "../../windows-host/macos/orbis-desktop-helper.swift",
    );
    const targetArch = process.arch === "arm64" ? "arm64" : "x86_64";
    await execFileAsync(
      "swiftc",
      ["-O", "-swift-version", "5", "-target", `${targetArch}-apple-macos12.0`, swiftSource, "-o", helperBin],
      { timeout: 90_000 },
    );
  }, 120_000);

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("passes hardware VideoToolbox zero-B-frame H.264 Annex-B --self-test-encode", async () => {
    const { stdout } = await execFileAsync(helperBin, ["--self-test-encode"], { timeout: 30_000 });
    const parsed = JSON.parse(stdout.trim()) as {
      ok: boolean;
      codec: string;
      frames: Array<{ seq: number; keyframe: boolean; nalTypes: number[]; annexBBytes: number }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.codec).toBe("h264");
    expect(parsed.frames.length).toBeGreaterThanOrEqual(3);
    // Frame 0: IDR keyframe with SPS (7), PPS (8), IDR (5)
    expect(parsed.frames[0]?.keyframe).toBe(true);
    expect(parsed.frames[0]?.nalTypes).toEqual(expect.arrayContaining([7, 8, 5]));
    // Frame 1: non-IDR P-frame (1) with 0 B-frames
    expect(parsed.frames[1]?.keyframe).toBe(false);
    expect(parsed.frames[1]?.nalTypes).toContain(1);
    // Frame 2: on-demand forced IDR keyframe
    expect(parsed.frames[2]?.keyframe).toBe(true);
    expect(parsed.frames[2]?.nalTypes).toEqual(expect.arrayContaining([7, 8, 5]));
  });

  it("communicates over 8-byte ORH length-prefixed IPC with RemoteDesktopHelperClient and auto-reaps on idle", async () => {
    const client = new RemoteDesktopHelperClient({
      executablePath: helperBin,
      idleTimeoutMs: 120,
      rpcTimeoutMs: 10_000,
    });
    try {
      expect(client.isRunning).toBe(false);
      const probed = await client.probe();
      expect(client.isRunning).toBe(true);
      expect(probed.supportedCodecs).toEqual(["h264", "jpeg"]);
      expect(["granted", "denied", "unknown"]).toContain(probed.permissions.screenRecording);
      expect(["granted", "denied", "unknown"]).toContain(probed.permissions.accessibility);
      expect(Array.isArray(probed.displays)).toBe(true);
      expect(typeof probed.sessionLocked).toBe("boolean");
      expect(probed.capabilities).toEqual(
        expect.arrayContaining(["ocr", "windows", "inspect", "annotate", "release_inputs"]),
      );

      const wins = await client.windows({ action: "list" });
      expect(Array.isArray(wins.windows)).toBe(true);

      const cleared = await client.annotate({ clear: true, shapes: [] });
      expect(cleared).toMatchObject({ ok: true, cleared: true, captureExcluded: true });

      const released = await client.releaseInputs({ clearAnnotations: true });
      expect(released).toMatchObject({ released: true, clearedAnnotations: true });

      // Verify idle reaper shuts down the helper automatically for 0-byte idle footprint.
      await new Promise((r) => setTimeout(r, 260));
      expect(client.isRunning).toBe(false);
    } finally {
      await client.stop();
    }
  });
});
