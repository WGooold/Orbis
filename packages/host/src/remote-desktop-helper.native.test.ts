import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
    const macosDir = resolve(
      fileURLToPath(new URL(".", import.meta.url)),
      "../../windows-host/macos",
    );
    const swiftSource = join(macosDir, "orbis-desktop-helper.swift");
    const stageDir = join(macosDir, "stage");
    const stageSources = (await readdir(stageDir))
      .filter((f) => f.endsWith(".swift"))
      .sort()
      .map((f) => join(stageDir, f));
    const targetArch = process.arch === "arm64" ? "arm64" : "x86_64";
    await execFileAsync(
      "swiftc",
      ["-O", "-swift-version", "5", "-target", `${targetArch}-apple-macos12.0`, swiftSource, ...stageSources, "-o", helperBin],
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
      hevcSupported?: boolean;
      hevcConvergedBytes?: number;
      postIdlePeakBytes?: number;
      frames: Array<{ seq: number; keyframe: boolean; nalTypes: number[]; annexBBytes: number }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.codec).toBe("h264");
    if (parsed.hevcSupported) {
      expect(parsed.hevcConvergedBytes).toBeGreaterThan(0);
      expect(parsed.hevcConvergedBytes).toBeLessThanOrEqual(16_384);
    }
    expect(parsed.postIdlePeakBytes).toBeGreaterThan(0);
    expect(parsed.postIdlePeakBytes).toBeLessThanOrEqual(960 * 1024 - 20);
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

  it("passes ADR-0139 Stage Core deterministic geometry & coordinate --self-test-stage", async () => {
    const { stdout } = await execFileAsync(helperBin, ["--self-test-stage"], { timeout: 30_000 });
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; test: string; portrait: number[]; landscape: number[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.test).toBe("stage-core");
    expect(parsed.portrait).toEqual([720, 1600]);
    expect(parsed.landscape).toEqual([1600, 720]);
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
      expect([["hevc", "h264", "jpeg"], ["h264", "jpeg"]]).toContainEqual(probed.supportedCodecs);
      expect(["granted", "denied", "unknown"]).toContain(probed.permissions.screenRecording);
      expect(["granted", "denied", "unknown"]).toContain(probed.permissions.accessibility);
      expect(Array.isArray(probed.displays)).toBe(true);
      expect(typeof probed.sessionLocked).toBe("boolean");
      expect(probed.capabilities).toEqual(
        expect.arrayContaining([
          "ocr",
          "windows",
          "inspect",
          "annotate",
          "release_inputs",
          "secure_field_mask",
          "exclude_apps",
          "background_input",
          "occlusion_guard",
          "stage_core",
        ]),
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

  it("populates macOS NSPasteboard with PNG image data and file URLs via write_files without pasting when paste=false", async () => {
    const client = new RemoteDesktopHelperClient({
      executablePath: helperBin,
      idleTimeoutMs: 500,
      rpcTimeoutMs: 10_000,
    });
    const priorClip = await client.clipboard({ action: "read" }).catch(() => ({ text: "" }));
    try {
      // Minimal valid 1x1 transparent PNG
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const pngPath = join(tempDir, "tiny.png");
      const docPath = join(tempDir, "notes.txt");
      const spacedDocPath = join(tempDir, "my notes.txt");
      await writeFile(pngPath, tinyPng);
      await writeFile(docPath, "hello remote desktop input", "utf8");
      await writeFile(spacedDocPath, "spaced file path check", "utf8");

      const imgRes = await client.clipboard({
        action: "write_files",
        paths: [pngPath],
        paste: false,
        pasteMode: "clipboard_only",
      });
      expect(imgRes.pasted).toBe(false);
      expect(imgRes.paths).toEqual([pngPath]);

      const pathRes = await client.clipboard({
        action: "write_files",
        paths: [docPath],
        paste: false,
        pasteMode: "path_text",
      });
      expect(pathRes.pasted).toBe(false);
      const readBack = await client.clipboard({ action: "read" });
      expect(readBack.text).toBe(docPath);

      await client.clipboard({
        action: "write_files",
        paths: [spacedDocPath],
        paste: false,
        pasteMode: "path_text",
      });
      const spacedReadBack = await client.clipboard({ action: "read" });
      expect(spacedReadBack.text).toBe(`'${spacedDocPath}'`);
    } finally {
      if (typeof priorClip.text === "string" && priorClip.text.length > 0) {
        await client.clipboard({ action: "write", text: priorClip.text }).catch(() => {});
      }
      await client.stop();
    }
  });

  it("unlatches macOS WindowServer modifier flags immediately after chorded key press", async () => {
    const client = new RemoteDesktopHelperClient({
      executablePath: helperBin,
      idleTimeoutMs: 500,
      rpcTimeoutMs: 10_000,
    });
    try {
      const probed = await client.probe();
      if (probed.permissions.accessibility !== "granted") {
        return;
      }
      await client.sendInput({
        events: [
          {
            kind: "key",
            action: "press",
            key: "F20",
            modifiers: ["meta", "shift"],
          },
        ],
      });
      const { stdout } = await execFileAsync(
        "swift",
        [
          "-e",
          [
            "import CoreGraphics",
            "let h = CGEventSource.flagsState(.hidSystemState)",
            "let c = CGEventSource.flagsState(.combinedSessionState)",
            "let mouseEv = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: .leftMouseDown, mouseCursorPosition: .zero, mouseButton: .left)!",
            'print("\\(h.contains(.maskCommand)),\\(h.contains(.maskShift)),\\(c.contains(.maskCommand)),\\(c.contains(.maskShift)),\\(mouseEv.flags.contains(.maskCommand)),\\(mouseEv.flags.contains(.maskShift))")',
          ].join("\n"),
        ],
        { timeout: 20_000 },
      );
      expect(stdout.trim()).toBe("false,false,false,false,false,false");
    } finally {
      await client.stop();
    }
  });
});
