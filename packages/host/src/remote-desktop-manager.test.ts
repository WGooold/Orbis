import { createSocket } from "node:dgram";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  DeviceHandshake,
  E2eChannel,
  buildHandshakeEnvelope,
  loadOrCreateHostIdentity,
  readHandshakeEnvelope,
  saveDeviceStore,
} from "@orbis/e2e";
import { createRelayServer, type RelayServer } from "@orbis/relay";
import {
  EnvelopeReassembler,
  HOST_FEATURE_REMOTE_DESKTOP,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_BINARY_RUNTIME_ID,
  decodeArtifactChunkFrame,
  decodeRemoteDesktopMediaFrame,
  encodeRemoteDesktopMediaFrame,
  type EnvelopeV2,
  type RelayToDeviceMessage,
  type RemoteDesktopCursorState,
  type RemoteDesktopDisplay,
  type RemoteDesktopMediaFrame,
  type RemoteDesktopPermissions,
} from "@orbis/protocol";
import {
  DESKTOP_HELPER_PACKET_FRAME,
  DESKTOP_HELPER_PACKET_JSON,
  RemoteDesktopHelperClient,
  encodeDesktopHelperPacket,
  resolveDesktopHelperExecutable,
  type DesktopHelperCallbacks,
  type DesktopHelperClipboardParams,
  type DesktopHelperClipboardResult,
  type DesktopHelperDriver,
  type DesktopHelperInputParams,
  type DesktopHelperProbeResult,
  type DesktopHelperScreenshotParams,
  type DesktopHelperScreenshotResult,
  type DesktopHelperStreamConfigureParams,
  type DesktopHelperStreamStartParams,
  type DesktopHelperStreamStartResult,
  type SpawnedHelperProcess,
} from "./remote-desktop-helper-client.js";
import {
  REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES,
  UdpMediaFrameReassembler,
  decodeUdpHandshakePong,
  decodeUdpMediaChunk,
  discoverLocalUdpCandidates,
  encodeUdpHandshakePing,
} from "./remote-desktop-udp.js";
import {
  REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT,
  REMOTE_DESKTOP_KEYFRAME_MIN_INTERVAL_MS,
  REMOTE_DESKTOP_POLICY_FILE,
  RemoteDesktopManager,
  selectDesktopStreamProfile,
  type RemoteDesktopControlStatus,
} from "./remote-desktop-manager.js";
import { HostService } from "./host-service.js";
import { DesktopRuntime, type DesktopEvent } from "./desktop-runtime.js";

const SAMPLE_DISPLAYS: RemoteDesktopDisplay[] = [
  {
    id: "display-1",
    name: "Built-in Retina Display",
    width: 1440,
    height: 900,
    physicalWidth: 2880,
    physicalHeight: 1800,
    scaleFactor: 2,
    originX: 0,
    originY: 0,
    isPrimary: true,
  },
  {
    id: "display-2",
    name: "Studio Display",
    width: 2560,
    height: 1440,
    physicalWidth: 5120,
    physicalHeight: 2880,
    scaleFactor: 2,
    originX: 1440,
    originY: 0,
    isPrimary: false,
  },
];

class MockDesktopHelperDriver implements DesktopHelperDriver {
  isRunning = false;
  displays: RemoteDesktopDisplay[] = structuredClone(SAMPLE_DISPLAYS);
  permissions: RemoteDesktopPermissions = {
    screenRecording: "granted",
    accessibility: "granted",
  };
  clipboardText = "initial-clipboard";
  startedStreams: DesktopHelperStreamStartParams[] = [];
  configuredStreams: DesktopHelperStreamConfigureParams[] = [];
  receivedInputs: DesktopHelperInputParams[] = [];
  stopStreamCalls = 0;
  stopCalls = 0;
  #callbacks: DesktopHelperCallbacks = {};

  setCallbacks(callbacks: DesktopHelperCallbacks): void {
    this.#callbacks = callbacks;
  }

  async probe(): Promise<DesktopHelperProbeResult> {
    this.isRunning = true;
    return {
      displays: structuredClone(this.displays),
      permissions: { ...this.permissions },
      supportedCodecs: ["h264", "jpeg"],
    };
  }

  async screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    this.isRunning = true;
    const disp = this.displays.find((d) => d.id === params.displayId) ?? this.displays[0]!;
    const payload = Buffer.from("fake-jpeg-bytes");
    return {
      displayId: disp.id,
      mimeType: params.format === "png" ? "image/png" : "image/jpeg",
      dataBase64: payload.toString("base64"),
      width: Math.min(disp.physicalWidth, params.maxDimension ?? 1568),
      height: Math.min(disp.physicalHeight, params.maxDimension ?? 1568),
      logicalWidth: disp.width,
      logicalHeight: disp.height,
      scaleFactor: disp.scaleFactor,
      originX: disp.originX,
      originY: disp.originY,
    };
  }

  async startStream(params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
    this.isRunning = true;
    this.startedStreams.push(params);
    return {
      displayId: params.displayId ?? this.displays[0]!.id,
      codec: params.preferredCodecs?.[0] ?? "h264",
      width: 1920,
      height: 1080,
    };
  }

  async configureStream(params: DesktopHelperStreamConfigureParams): Promise<void> {
    this.configuredStreams.push(params);
  }

  async stopStream(): Promise<void> {
    this.stopStreamCalls += 1;
  }

  async sendInput(params: DesktopHelperInputParams): Promise<void> {
    this.receivedInputs.push(params);
  }

  sendInputFast(params: DesktopHelperInputParams): boolean {
    this.receivedInputs.push(params);
    return true;
  }

  async clipboard(params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    if (params.action === "write") {
      this.clipboardText = params.text ?? "";
      return {};
    }
    return { text: this.clipboardText };
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.isRunning = false;
  }

  emitFrame(frame: Omit<RemoteDesktopMediaFrame, "width" | "height" | "scalePercent"> & {
    width?: number;
    height?: number;
    scalePercent?: number;
  }): Uint8Array {
    const fullFrame: RemoteDesktopMediaFrame = {
      codec: frame.codec,
      keyframe: frame.keyframe,
      width: frame.width ?? 1920,
      height: frame.height ?? 1080,
      scalePercent: frame.scalePercent ?? 200,
      seq: frame.seq,
      timestampMs: frame.timestampMs,
      data: frame.data,
    };
    const encoded = encodeRemoteDesktopMediaFrame(fullFrame);
    this.#callbacks.onFrame?.(encoded, decodeRemoteDesktopMediaFrame(encoded));
    return encoded;
  }

  emitCursor(cursor: RemoteDesktopCursorState): void {
    this.#callbacks.onCursor?.(cursor);
  }

  simulateCrash(reason = "helper_segfault"): void {
    this.isRunning = false;
    this.#callbacks.onUnexpectedExit?.(reason);
  }
}

describe("RemoteDesktopHelperClient binary ORH framing & idle lifecycle", () => {
  it("resolves macOS app bundle, Windows host dir, and ORBIS_DESKTOP_HELPER_PATH candidates", () => {
    const macPath = "/Applications/OrbisHost.app/Contents/MacOS/orbis-desktop-helper";
    expect(
      resolveDesktopHelperExecutable({
        platform: "darwin",
        execPath: "/Applications/OrbisHost.app/Contents/Frameworks/node",
        env: {},
        exists: (p) => p === macPath,
      }),
    ).toBe(macPath);

    const winPath = "/opt/orbis/orbis-desktop-helper.exe";
    expect(
      resolveDesktopHelperExecutable({
        platform: "win32",
        execPath: "/opt/orbis/OrbisHost.exe",
        env: {},
        exists: (p) => p === winPath,
      }),
    ).toBe(winPath);

    const customOverride = "/tmp/custom-orbis-helper";
    expect(
      resolveDesktopHelperExecutable({
        platform: "darwin",
        env: { ORBIS_DESKTOP_HELPER_PATH: customOverride },
        exists: (p) => p === customOverride,
      }),
    ).toBe(customOverride);
  });

  it("communicates via newline JSON stdin and chunked 8-byte ORH stdout packets, then auto-stops on idle timeout", async () => {
    let spawnCount = 0;
    let killCount = 0;
    let activeStdin: PassThrough | undefined;
    let activeStdout: PassThrough | undefined;

    const spawner = (): SpawnedHelperProcess => {
      spawnCount += 1;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      activeStdin = stdin;
      activeStdout = stdout;
      const emitter = new EventEmitter();

      let lineBuf = "";
      stdin.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        let nl = lineBuf.indexOf("\n");
        while (nl !== -1) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          const req = JSON.parse(line) as { id: string; cmd: string };
          if (req.cmd === "probe") {
            const resp = Buffer.from(
              JSON.stringify({
                id: req.id,
                ok: true,
                result: {
                  displays: SAMPLE_DISPLAYS,
                  permissions: { screenRecording: "granted", accessibility: "granted" },
                  supportedCodecs: ["h264", "jpeg"],
                },
              }),
              "utf8",
            );
            const pkt = encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_JSON, resp);
            // Deliberately split the 8-byte header & body across chunks to verify streaming parser!
            stdout.write(pkt.subarray(0, 5));
            stdout.write(pkt.subarray(5));
          } else {
            const resp = Buffer.from(JSON.stringify({ id: req.id, ok: true, result: { codec: "h264", displayId: "display-1" } }));
            stdout.write(encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_JSON, resp));
          }
          nl = lineBuf.indexOf("\n");
        }
      });

      const fakeChild: SpawnedHelperProcess = {
        stdin,
        stdout,
        stderr,
        pid: 4242,
        kill() {
          killCount += 1;
          emitter.emit("exit", 0, "SIGTERM");
          emitter.emit("close", 0, "SIGTERM");
          return true;
        },
        once(event: string, listener: (...args: any[]) => void) {
          emitter.once(event, listener);
          return this;
        },
      };
      return fakeChild;
    };

    const frames: RemoteDesktopMediaFrame[] = [];
    const cursors: RemoteDesktopCursorState[] = [];
    const client = new RemoteDesktopHelperClient({
      spawnProcess: spawner,
      idleTimeoutMs: 40,
    });
    client.setCallbacks({
      onFrame: (_raw, decoded) => frames.push(decoded),
      onCursor: (c) => cursors.push(c),
    });

    const probed = await client.probe();
    expect(spawnCount).toBe(1);
    expect(probed.displays).toHaveLength(2);
    expect(client.isRunning).toBe(true);

    // Wait past 40ms idle timeout with no stream active -> helper is automatically killed (0 idle memory!)
    await vi.waitFor(() => expect(client.isRunning).toBe(false), { timeout: 1_000 });
    expect(killCount).toBe(1);

    // Starting a stream respawns on demand and keeps helper alive past idleTimeoutMs!
    await client.startStream({ displayId: "display-1", maxDimension: 1920, maxFps: 24, bitrateKbps: 1200 });
    expect(spawnCount).toBe(2);

    const orbd = encodeRemoteDesktopMediaFrame({
      codec: "h264",
      keyframe: true,
      width: 1920,
      height: 1080,
      scalePercent: 200,
      seq: 7,
      timestampMs: 999,
      data: Uint8Array.from([0, 0, 0, 1, 0x65, 0x88]),
    });
    const cursorEvent = Buffer.from(
      JSON.stringify({
        event: "cursor",
        cursor: { displayId: "display-1", normX: 250, normY: 750, visible: true, shape: "ibeam" },
      }),
    );
    activeStdout!.write(
      Buffer.concat([
        encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_FRAME, orbd),
        encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_JSON, cursorEvent),
      ]),
    );
    expect(frames).toHaveLength(1);
    expect(frames[0]!.seq).toBe(7);
    expect(cursors).toEqual([{ displayId: "display-1", normX: 250, normY: 750, visible: true, shape: "ibeam" }]);

    await new Promise((r) => setTimeout(r, 70));
    expect(client.isRunning).toBe(true);
    expect(activeStdin).toBeDefined();

    await client.stopStream();
    await vi.waitFor(() => expect(client.isRunning).toBe(false), { timeout: 1_000 });
    expect(killCount).toBe(2);
  });
});

describe("RemoteDesktopManager session lifecycle, pre-seal frame drop, IDR recovery, UDP P2P & policy gates", () => {
  const tempDirs: string[] = [];
  const managers: RemoteDesktopManager[] = [];

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close();
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(opts?: {
    path?: "lan" | "relay";
    udpLivenessTimeoutMs?: number;
    enableUdp?: boolean;
  }) {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-rdp-mgr-"));
    tempDirs.push(stateDir);

    const helper = new MockDesktopHelperDriver();
    const sentMessages: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const sentBinaries: Array<{ deviceId: string; frame: Uint8Array }> = [];
    const statusEvents: RemoteDesktopControlStatus[] = [];

    let currentPath: "lan" | "relay" = opts?.path ?? "lan";
    let bulkRoomAvailable = true;
    let clockMs = 10_000;

    const manager = new RemoteDesktopManager({
      stateDir,
      helper,
      now: () => clockMs,
      ...(opts?.enableUdp === false
        ? { udpOptions: false }
        : {
            udpOptions: {
              bindAddress: "127.0.0.1",
              includeLoopbackCandidates: true,
              livenessTimeoutMs: opts?.udpLivenessTimeoutMs ?? 4_000,
            },
          }),
      sendMessage: (deviceId, message) => {
        sentMessages.push({ deviceId, message });
      },
      publishBinary: (deviceId, frame) => {
        if (!bulkRoomAvailable) return false;
        sentBinaries.push({ deviceId, frame });
        return true;
      },
      canSendBulk: () => bulkRoomAvailable,
      getDevicePath: () => currentPath,
      getDeviceLabel: (id) => `Phone-${id}`,
      onStatusChange: (status) => {
        statusEvents.push(status);
      },
    });
    managers.push(manager);

    return {
      stateDir,
      helper,
      manager,
      sentMessages,
      sentBinaries,
      statusEvents,
      setPath: (p: "lan" | "relay") => {
        currentPath = p;
      },
      setBulkRoom: (ok: boolean) => {
        bulkRoomAvailable = ok;
      },
      advanceClock: (deltaMs: number) => {
        clockMs += deltaMs;
      },
    };
  }

  it("persists policy to remote-desktop-policy.json and enforces enabled, allowInput, and view-only session safety latch", async () => {
    const h = await createHarness({ enableUdp: false });

    // Default out-of-the-box policy
    const initial = await h.manager.readStatus(true);
    expect(initial.policy).toEqual({ enabled: true, allowInput: true, mcpMode: "full_control" });

    const sessionId = "orbis-desktop:session-policy-1";
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-start",
      sessionId,
      quality: "auto",
      controlEnabled: false, // Mobile default view-only latch!
    });

    // Input & clipboard write must be rejected while session.controlEnabled is false, while clipboard read works!
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      events: [{ kind: "text", text: "blocked-in-view-only" }],
    });
    expect(h.helper.receivedInputs).toHaveLength(0);

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.clipboard",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "clip-read-1",
      sessionId,
      action: "read",
    });
    expect(h.sentMessages.at(-1)?.message).toMatchObject({
      type: "host.desktop.clipboard.result",
      requestId: "clip-read-1",
      ok: true,
      text: "initial-clipboard",
    });

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.clipboard",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "clip-write-denied",
      sessionId,
      action: "write",
      text: "rejected",
    });
    expect(h.sentMessages.at(-1)?.message).toMatchObject({
      type: "host.desktop.clipboard.result",
      requestId: "clip-write-denied",
      ok: false,
    });

    // Unlock controlEnabled via host.desktop.configure -> mouse, key, Unicode text & clipboard write now succeed!
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-unlock",
      sessionId,
      controlEnabled: true,
    });

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      events: [
        { kind: "mouse", action: "click", button: "left", normX: 500, normY: 500 },
        { kind: "text", text: "你好 Orbis 桌面远控 🚀" },
        { kind: "key", action: "press", key: "Enter", modifiers: ["meta"] },
      ],
    });
    expect(h.helper.receivedInputs).toHaveLength(1);
    expect(h.helper.receivedInputs[0]!.events[0]).toMatchObject({
      kind: "mouse",
      action: "click",
      displayId: "display-1",
      x: 720,
      y: 450,
      physicalX: 1440,
      physicalY: 900,
    });
    expect(h.helper.receivedInputs[0]!.events[1]).toEqual({
      kind: "text",
      text: "你好 Orbis 桌面远控 🚀",
    });

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.clipboard",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "clip-write-ok",
      sessionId,
      action: "write",
      text: "updated-from-mobile",
    });
    expect(h.helper.clipboardText).toBe("updated-from-mobile");

    // Host UI locks allowInput: false -> revokes active session controlEnabled immediately
    await h.manager.setPolicy({ allowInput: false, mcpMode: "view_only" });
    const savedJson = JSON.parse(await readFile(join(h.stateDir, REMOTE_DESKTOP_POLICY_FILE), "utf8"));
    expect(savedJson).toEqual({ enabled: true, allowInput: false, mcpMode: "view_only" });

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      events: [{ kind: "text", text: "blocked-by-host-policy" }],
    });
    expect(h.helper.receivedInputs).toHaveLength(1);

    // Disabling remote desktop immediately ends active sessions with reason="disabled"
    await h.manager.setPolicy({ enabled: false });
    expect(h.sentMessages.at(-1)?.message).toMatchObject({
      type: "host.desktop.ended",
      sessionId,
      reason: "disabled",
    });
    expect(h.manager.getStatus().activeSessionsCount).toBe(0);
  });

  it("selects adaptive Relay vs LAN presets and scales bitrate on congestion / clear ACKs", async () => {
    const h = await createHarness({ path: "relay", enableUdp: false });
    const sessionId = "orbis-desktop:adaptive-1";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "start-relay",
      sessionId,
      quality: "auto",
      controlEnabled: false,
    });

    // Relay auto preset: 1920px @ 30fps / 4500kbps
    expect(h.helper.startedStreams[0]).toMatchObject({
      maxDimension: 1920,
      maxFps: 30,
      bitrateKbps: 4500,
    });
    expect(selectDesktopStreamProfile({ quality: "sharp", isDirectPath: true })).toEqual({
      maxDimension: 2560,
      maxFps: 60,
      bitrateKbps: 16_000,
    });
    expect(selectDesktopStreamProfile({ quality: "fluency", isDirectPath: true })).toEqual({
      maxDimension: 1920,
      maxFps: 60,
      bitrateKbps: 5_000,
    });

    // DeviceLink switches from Relay to LAN -> automatically upgrades to 2560px @ 60fps / 10000kbps + IDR!
    h.setPath("lan");
    h.manager.handleDevicePathChanged("dev-1", "lan");
    expect(h.helper.configuredStreams.at(-1)).toMatchObject({
      maxDimension: 2560,
      maxFps: 60,
      bitrateKbps: 10000,
      requestKeyframe: true,
    });

    // Emit frame 1 and send a congested ACK (decodeMs = 80ms) -> scales bitrate & FPS down
    h.helper.emitFrame({
      codec: "h264",
      keyframe: true,
      seq: 1,
      timestampMs: 100,
      data: Uint8Array.from([0, 0, 0, 1, 0x65, 1]),
    });
    h.advanceClock(30);
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: 1,
      decodeMs: 80,
    });
    const scaledDown = h.manager.getStatus().activeDevices[0]!;
    expect(scaledDown.targetBitrateKbps).toBeLessThan(10000);
    expect(scaledDown.targetFps).toBeLessThan(60);

    // Steady high-base-RTT ACKs (e.g. 280ms 5G Relay with 0 standing queue buildup) do NOT cascade-crush bitrate
    const hRelay = await createHarness({ path: "relay", enableUdp: false });
    await hRelay.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "start-5g",
      sessionId: "orbis-desktop:5g-relay",
      quality: "auto",
      controlEnabled: false,
    });
    for (let seq = 1; seq <= 5; seq += 1) {
      hRelay.helper.emitFrame({
        codec: "h264",
        keyframe: seq === 1,
        seq,
        timestampMs: seq * 40,
        data: Uint8Array.from([0, 0, 0, 1, seq === 1 ? 0x65 : 0x41, seq]),
      });
      hRelay.advanceClock(280);
      await hRelay.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:5g-relay",
        lastSeq: seq,
        decodeMs: 10,
      });
    }
    expect(hRelay.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(4500);

    // Clear ACK after cooldown (advance clock BEFORE frame emission so frame RTT is low = 15ms!) -> steps bitrate & FPS smoothly back up
    h.advanceClock(500);
    h.helper.emitFrame({
      codec: "h264",
      keyframe: false,
      seq: 2,
      timestampMs: 640,
      data: Uint8Array.from([0, 0, 0, 1, 0x41, 2]),
    });
    h.advanceClock(15);
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: 2,
      decodeMs: 8,
    });
    const scaledUp = h.manager.getStatus().activeDevices[0]!;
    expect(scaledUp.targetBitrateKbps).toBeGreaterThan(scaledDown.targetBitrateKbps);
  });

  it("drops frames BEFORE sealing when credit window or bulk queue is full and forces H.264 IDR recovery without broken P-frame references", async () => {
    const h = await createHarness({ path: "lan", enableUdp: false });
    const sessionId = "orbis-desktop:flow-control-1";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "start-fc",
      sessionId,
      quality: "auto",
      controlEnabled: false,
    });
    h.helper.configuredStreams.length = 0;

    // Fill sliding E2EE frame credit window (REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT = 20)
    for (let seq = 1; seq <= REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT; seq += 1) {
      h.helper.emitFrame({
        codec: "h264",
        keyframe: seq === 1,
        seq,
        timestampMs: seq * 16,
        data: Uint8Array.from([seq & 0xff]),
      });
    }
    expect(h.sentBinaries).toHaveLength(REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT);

    // Next frame (H.264 P-frame) arrives while credit window is full -> DROPPED BEFORE SEALING!
    const overflowSeq = REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT + 1;
    h.helper.emitFrame({
      codec: "h264",
      keyframe: false,
      seq: overflowSeq,
      timestampMs: overflowSeq * 16,
      data: Uint8Array.from([7, 8, 9]),
    });
    expect(h.sentBinaries).toHaveLength(REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT);
    expect(h.manager.getStatus().activeDevices[0]!.droppedFrames).toBe(1);

    // Phone ACKs up to REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT -> credit recovers AND manager immediately requests an IDR keyframe!
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT,
    });
    const idrReqCountAfterAck = h.helper.configuredStreams.filter((c) => c.requestKeyframe === true).length;
    expect(idrReqCountAfterAck).toBe(1);

    // Before helper processes RequestIDR, helper emits delta P-frames (referencing dropped overflowSeq).
    // Manager MUST drop them AND coalesce duplicate IDR requests inside REMOTE_DESKTOP_KEYFRAME_MIN_INTERVAL_MS (no IDR storm)!
    const staleDeltaSeq = overflowSeq + 1;
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: staleDeltaSeq, timestampMs: 400, data: Uint8Array.from([10, 11]) });
    expect(h.sentBinaries).toHaveLength(REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT);
    expect(h.helper.configuredStreams.filter((c) => c.requestKeyframe === true)).toHaveLength(1);

    // After microtask flush + REMOTE_DESKTOP_KEYFRAME_MIN_INTERVAL_MS elapses without IDR, a delta arrival cleanly triggers a fresh IDR reminder
    await Promise.resolve();
    await Promise.resolve();
    h.advanceClock(REMOTE_DESKTOP_KEYFRAME_MIN_INTERVAL_MS + 10);
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: staleDeltaSeq + 1, timestampMs: 640, data: Uint8Array.from([12, 13]) });
    expect(h.helper.configuredStreams.filter((c) => c.requestKeyframe === true)).toHaveLength(2);

    // Helper emits IDR keyframe -> delivered cleanly, and subsequent P-frame flows normally!
    const recoveryIdrSeq = staleDeltaSeq + 2;
    const postIdrDeltaSeq = staleDeltaSeq + 3;
    h.helper.emitFrame({ codec: "h264", keyframe: true, seq: recoveryIdrSeq, timestampMs: 660, data: Uint8Array.from([99, 100]) });
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: postIdrDeltaSeq, timestampMs: 680, data: Uint8Array.from([101, 102]) });
    expect(h.sentBinaries).toHaveLength(REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT + 2);

    const decodedIdr = decodeRemoteDesktopMediaFrame(decodeArtifactChunkFrame(h.sentBinaries.at(-2)!.frame).data);
    const decodedPost = decodeRemoteDesktopMediaFrame(decodeArtifactChunkFrame(h.sentBinaries.at(-1)!.frame).data);
    expect(decodedIdr.seq).toBe(recoveryIdrSeq);
    expect(decodedIdr.keyframe).toBe(true);
    expect(decodedPost.seq).toBe(postIdrDeltaSeq);
    expect(decodedPost.keyframe).toBe(false);

    // Verify dynamic BDP byte-budget admission: empty window always admits a large 550 KiB IDR,
    // then blocks another oversized frame while 550 KiB is still un-ACKed!
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: postIdrDeltaSeq,
    });
    const countBeforeBig = h.sentBinaries.length;
    const bigIdrSeq = postIdrDeltaSeq + 1;
    h.helper.emitFrame({ codec: "h264", keyframe: true, seq: bigIdrSeq, timestampMs: 700, data: new Uint8Array(550 * 1024) });
    expect(h.sentBinaries).toHaveLength(countBeforeBig + 1);
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: bigIdrSeq + 1, timestampMs: 716, data: new Uint8Array(64 * 1024) });
    expect(h.sentBinaries).toHaveLength(countBeforeBig + 1); // Byte budget exceeded (< 20 frames, > ~400KB BDP)!

    // Recover window via ACK, then verify bulk backpressure (`canSendBulk === false`) drops before sealing and recovers via IDR
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: bigIdrSeq + 1,
    });
    h.helper.emitFrame({ codec: "h264", keyframe: true, seq: bigIdrSeq + 2, timestampMs: 732, data: Uint8Array.from([54]) });
    const countAfterByteBudgetRecover = h.sentBinaries.length;
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: bigIdrSeq + 2,
    });
    h.setBulkRoom(false);
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: bigIdrSeq + 3, timestampMs: 750, data: Uint8Array.from([55]) });
    expect(h.sentBinaries).toHaveLength(countAfterByteBudgetRecover);
    h.setBulkRoom(true);
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: bigIdrSeq + 4, timestampMs: 770, data: Uint8Array.from([56]) });
    expect(h.sentBinaries).toHaveLength(countAfterByteBudgetRecover); // Still waiting for IDR!
    h.helper.emitFrame({ codec: "h264", keyframe: true, seq: bigIdrSeq + 5, timestampMs: 790, data: Uint8Array.from([57]) });
    expect(h.sentBinaries).toHaveLength(countAfterByteBudgetRecover + 1);
  });

  it("establishes authenticated UDP P2P AES-256-GCM media streaming (<= 1200B MTU chunks) and falls back to E2EE + IDR after 4s timeout", async () => {
    // Verify LAN & Tailscale IPv4 candidate discovery filters loopback, 169.254.x.x APIPA,
    // AND Clash/Mihomo Fake-IP TUN (198.18.0.0/15, e.g. Meta 198.18.0.1), sorting LAN > Tailscale > WSL bridge!
    const discovered = discoverLocalUdpCandidates(54321, {
      interfaces: {
        lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
        Meta: [
          { address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "198.18.0.1/15" },
          { address: "198.19.255.1", netmask: "255.254.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "198.19.255.1/15" },
        ],
        "vEthernet (WSL)": [
          { address: "172.24.80.1", netmask: "255.255.240.0", family: "IPv4", mac: "00:15:5d:01:02:03", internal: false, cidr: "172.24.80.1/20" },
        ],
        utun4: [
          { address: "100.88.12.34", netmask: "255.192.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.88.12.34/10" },
        ],
        en0: [
          { address: "169.254.10.20", netmask: "255.255.0.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:01", internal: false, cidr: "169.254.10.20/16" },
          { address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:01", internal: false, cidr: "192.168.1.42/24" },
        ],
      },
    });
    expect(discovered).toEqual([
      { address: "192.168.1.42", port: 54321, family: "ipv4" },
      { address: "100.88.12.34", port: 54321, family: "ipv4" },
      { address: "172.24.80.1", port: 54321, family: "ipv4" },
    ]);

    const h = await createHarness({ path: "relay", udpLivenessTimeoutMs: 4_000, enableUdp: true });
    const sessionId = "orbis-desktop:udp-p2p-session";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-udp",
      sessionId,
      quality: "auto",
      controlEnabled: false,
    });

    const startState = h.sentMessages.find(
      (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-udp",
    )?.message;
    expect(startState?.type).toBe("host.desktop.state");
    if (startState?.type !== "host.desktop.state") throw new Error("Expected state");
    expect(startState.transportMode).toBe("e2ee");
    const offer = startState.udpOffer!;
    expect(offer).toBeDefined();
    const loopbackCandidate = offer.candidates.find((c) => c.address === "127.0.0.1")!;
    expect(loopbackCandidate).toBeDefined();

    const phoneUdp = createSocket("udp4");
    const receivedUdpPackets: Buffer[] = [];
    phoneUdp.on("message", (msg) => {
      receivedUdpPackets.push(Buffer.from(msg));
    });
    await new Promise<void>((resolveBind) => phoneUdp.bind(0, "127.0.0.1", () => resolveBind()));

    try {
      // 1. Send forged ping with wrong token -> Host must ignore and stay in e2ee mode!
      const badPing = encodeUdpHandshakePing(offer.sessionKey, "wrong-token-00000000", 1);
      phoneUdp.send(badPing, loopbackCandidate.port, "127.0.0.1");
      await new Promise((r) => setTimeout(r, 40));
      expect(receivedUdpPackets).toHaveLength(0);
      expect(h.manager.getStatus().activeDevices[0]!.transportMode).toBe("e2ee");

      // 2. Send authentic AES-256-GCM ping -> Host replies with kind=2 pong and switches to udp_p2p!
      const goodPing = encodeUdpHandshakePing(offer.sessionKey, offer.token, 77);
      phoneUdp.send(goodPing, loopbackCandidate.port, "127.0.0.1");

      await vi.waitFor(() => expect(receivedUdpPackets.length).toBeGreaterThanOrEqual(1));
      const pong = decodeUdpHandshakePong(receivedUdpPackets[0]!, offer.sessionKey, offer.token);
      expect(pong.clientSeq).toBe(77);
      expect(h.manager.getStatus().activeDevices[0]!.transportMode).toBe("udp_p2p");
      // Relay session automatically upgraded to direct 2560 @ 60fps / 10000kbps once UDP P2P activated!
      expect(h.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(10000);

      // 3. Emit a multi-kilobyte keyframe (3,600 bytes payload -> 4 MTU-safe chunks <= 1200 bytes each)
      receivedUdpPackets.length = 0;
      const e2eeCountBefore = h.sentBinaries.length;
      const bigH264Payload = randomBytes(3_600);
      const rawOrbd = h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 101,
        timestampMs: 55_000,
        data: bigH264Payload,
      });

      // Sent via UDP P2P, NOT E2EE WebSocket!
      expect(h.sentBinaries).toHaveLength(e2eeCountBefore);
      await vi.waitFor(() => expect(receivedUdpPackets).toHaveLength(4));

      const reassembler = new UdpMediaFrameReassembler();
      let reassembled: Buffer | undefined;
      for (const dgram of receivedUdpPackets) {
        expect(dgram.byteLength).toBeLessThanOrEqual(REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES);
        const chunk = decodeUdpMediaChunk(dgram, offer.sessionKey);
        expect(chunk.frameSeq).toBe(101);
        expect(chunk.chunkCount).toBe(4);
        reassembled = reassembler.push(chunk) ?? reassembled;
      }
      expect(reassembled).toBeDefined();
      expect(Buffer.compare(reassembled!, Buffer.from(rawOrbd))).toBe(0);

      // Tampering a single ciphertext byte must fail AES-256-GCM authentication
      const tampered = Buffer.from(receivedUdpPackets[0]!);
      tampered[tampered.length - 20]! ^= 0xff;
      expect(() => decodeUdpMediaChunk(tampered, offer.sessionKey)).toThrow();

      // 4. Advance clock by > 4 seconds with no UDP ping/ack -> automatic fallback to E2EE + RequestIDR!
      h.helper.configuredStreams.length = 0;
      h.advanceClock(4_500);
      // Trigger liveness evaluation via watchdog or next tick
      await vi.waitFor(
        () => expect(h.manager.getStatus().activeDevices[0]!.transportMode).toBe("e2ee"),
        { timeout: 1_500 },
      );
      expect(h.helper.configuredStreams.some((c) => c.requestKeyframe === true)).toBe(true);

      // Next keyframe seamlessly delivers over E2EE ArtifactChunkFrame!
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 102,
        timestampMs: 59_600,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 0x99]),
      });
      expect(h.sentBinaries.length).toBe(e2eeCountBefore + 1);
      const fallbackArtifact = decodeArtifactChunkFrame(h.sentBinaries.at(-1)!.frame);
      expect(fallbackArtifact.runtimeId).toBe(REMOTE_DESKTOP_BINARY_RUNTIME_ID);
      expect(fallbackArtifact.transferId).toBe(sessionId);
    } finally {
      phoneUdp.close();
    }
  });

  it("supports disconnectAllSessions Host tray panic button and helper crash notification", async () => {
    const h = await createHarness({ enableUdp: false });

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "s1",
      sessionId: "orbis-desktop:panic-1",
      quality: "auto",
      controlEnabled: false,
    });
    expect(h.manager.getStatus().activeSessionsCount).toBe(1);

    const afterPanic = await h.manager.disconnectAllSessions();
    expect(afterPanic.activeSessionsCount).toBe(0);
    expect(h.helper.stopCalls).toBe(1);
    expect(h.sentMessages.at(-1)?.message).toMatchObject({
      type: "host.desktop.ended",
      sessionId: "orbis-desktop:panic-1",
      reason: "stopped",
    });

    // Restart and simulate unexpected native helper crash
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "s2",
      sessionId: "orbis-desktop:crash-2",
      quality: "auto",
      controlEnabled: false,
    });
    h.helper.simulateCrash("ScreenCaptureKit stream interrupted");
    expect(h.manager.getStatus().activeSessionsCount).toBe(0);
    expect(h.sentMessages.at(-1)?.message).toMatchObject({
      type: "host.desktop.ended",
      sessionId: "orbis-desktop:crash-2",
      reason: "helper_error",
      error: "ScreenCaptureKit stream interrupted",
    });
  });

  it("cancels an in-flight async start on disconnect/stop without leaking a session or helper stream", async () => {
    const h = await createHarness({ enableUdp: true });
    let resolveStart!: (value: { displayId: string; codec: "h264" | "jpeg" }) => void;
    const origStartStream = h.helper.startStream.bind(h.helper);
    h.helper.startStream = async (params) => {
      await origStartStream(params);
      return new Promise((resolve) => {
        resolveStart = resolve;
      });
    };

    const startPromise = h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "race-start",
      sessionId: "orbis-desktop:race-1",
      quality: "auto",
      controlEnabled: true,
    });

    // Wait until startStream is in flight
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.helper.startedStreams).toHaveLength(1);

    // Disconnect device while startStream is still awaiting
    h.manager.handleDeviceDisconnected("dev-1");
    resolveStart({ displayId: "display-1", codec: "h264" });
    await startPromise;

    expect(h.manager.getStatus().activeSessionsCount).toBe(0);
    expect(h.helper.stopStreamCalls).toBeGreaterThanOrEqual(1);
    expect(
      h.sentMessages.some(
        (m) => m.message.type === "host.desktop.state" && m.message.requestId === "race-start",
      ),
    ).toBe(false);
  });

  it("includes full-display-relative region offset formula in desktop_screenshot coordinate_guide when region is set", async () => {
    const h = await createHarness({ enableUdp: false });
    const region = { x: 200, y: 150, width: 400, height: 300 };
    const shot = await h.manager.mcpScreenshot({
      display_id: "display-1",
      region,
    });
    const guide = shot.metadata.coordinate_guide as {
      normalized: { usage: string };
      logical: { usage: string };
      region_offset?: { display_relative: boolean; formula: string; region: typeof region };
    };
    expect(guide.normalized.usage).toContain("full-display-relative");
    expect(guide.normalized.usage).toContain("x = region.x + u * region.width");
    expect(guide.normalized.usage).toContain("norm_x = (x / 1440) * 1000");
    expect(guide.logical.usage).toContain("full-display-relative");
    expect(guide.region_offset).toEqual({
      region,
      display_relative: true,
      formula: "x = region.x + u * region.width; y = region.y + v * region.height; norm_x = (x / 1440) * 1000; norm_y = (y / 900) * 1000",
    });
  });
});

describe("HostService E2EE feature negotiation & DesktopRuntime bridge RPCs", () => {
  let tempDir = "";
  let relay: RelayServer | undefined;
  let host: HostService | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await host?.stop();
    host = undefined;
    await relay?.close();
    relay = undefined;
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("gates host.desktop.* behind HOST_FEATURE_REMOTE_DESKTOP in HostService without affecting unnegotiated or v18 clients", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-host-rdp-e2e-"));
    const identity = await loadOrCreateHostIdentity({ dir: tempDir });
    const psk = randomBytes(32);
    await saveDeviceStore(tempDir, {
      version: 1,
      devices: [
        {
          deviceId: "phone-1",
          label: "My iPhone",
          devicePub: randomBytes(32).toString("base64url"),
          pskRoot: psk.toString("base64url"),
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    relay = await createRelayServer({
      port: 0,
      runtimeCredentials: ["host-cred"],
      deviceCredentials: [{ deviceId: "phone-1", hostId: identity.hostId, name: "My iPhone", credential: "phone-1" }],
    });

    const helper = new MockDesktopHelperDriver();
    const rdpManager = new RemoteDesktopManager({
      stateDir: tempDir,
      helper,
      udpOptions: false,
    });

    host = await HostService.create({
      relayUrl: relay.url,
      credential: "host-cred",
      stateDir: tempDir,
      openClaw: false,
      opencodeConnection: false,
      lanPort: 0,
      reconnect: false,
      probeIntervalMs: 0,
      remoteDesktopManager: rdpManager,
    });
    await host.start();

    const ws = new WebSocket(`${relay.url}/v1/device`);
    sockets.push(ws);
    await once(ws, "open");

    const authReply = once(ws, "message");
    ws.send(JSON.stringify({ type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-1" }));
    await authReply;

    const hs = new DeviceHandshake(psk);
    const inbox: Record<string, unknown>[] = [];
    const binaries: Uint8Array[] = [];
    const reassembler = new EnvelopeReassembler();
    let channel: E2eChannel | undefined;

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = reassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = hs.accept(hs2);
          channel = new E2eChannel({ keys: hs.keys, role: "device" });
          ws.send(
            JSON.stringify({
              type: "v2.frame",
              protocolVersion: PROTOCOL_VERSION,
              envelope: buildHandshakeEnvelope({
                room: identity.hostId,
                from: "phone-1",
                to: identity.hostId,
                body: hs3,
              }),
            }),
          );
        }
        return;
      }
      if (!channel) return;
      const opened = channel.open(full);
      if (!opened) return;
      if (full.hdr.k === "bin") {
        binaries.push(opened);
      } else if (full.hdr.k === "data") {
        inbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
      }
    });

    ws.send(
      JSON.stringify({
        type: "v2.frame",
        protocolVersion: PROTOCOL_VERSION,
        envelope: buildHandshakeEnvelope({
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          body: hs.start(),
        }),
      }),
    );

    await vi.waitFor(() => expect(channel).toBeDefined());
    const sendE2e = (payload: Record<string, unknown>) => {
      const env = channel!.seal(
        {
          k: "data",
          room: identity.hostId,
          from: "phone-1",
          to: identity.hostId,
          ch: "ctl",
          n: channel!.nextSequence("ctl"),
        },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      ws.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
    };

    sendE2e({ type: "host.lan.request" });
    await vi.waitFor(() => expect(inbox.some((m) => m.type === "device.ready")).toBe(true));
    const initialReady = inbox.find((m) => m.type === "device.ready")!;
    expect(initialReady.hostFeatures).toContain(HOST_FEATURE_REMOTE_DESKTOP);
    expect(initialReady.deviceFeatures).toBeUndefined();

    // Before declaring HOST_FEATURE_REMOTE_DESKTOP, host.desktop.state.read is rejected with agent_feature_required!
    sendE2e({ type: "host.desktop.state.read", requestId: "unnegotiated-1" });
    await vi.waitFor(() =>
      expect(inbox.some((m) => m.type === "protocol.error" && m.requestId === "unnegotiated-1")).toBe(true),
    );
    expect(inbox.find((m) => m.requestId === "unnegotiated-1")).toMatchObject({
      type: "protocol.error",
      code: "agent_feature_required",
    });

    // Negotiate HOST_FEATURE_REMOTE_DESKTOP
    inbox.length = 0;
    sendE2e({ type: "device.features", features: [HOST_FEATURE_REMOTE_DESKTOP] });
    await vi.waitFor(() =>
      expect(inbox.some((m) => m.type === "device.ready" && Array.isArray(m.deviceFeatures))).toBe(true),
    );
    const negotiatedReady = inbox.find((m) => m.type === "device.ready")!;
    expect(negotiatedReady.deviceFeatures).toEqual([HOST_FEATURE_REMOTE_DESKTOP]);

    // Start remote desktop session over HostService E2EE and receive binary video frame!
    sendE2e({
      type: "host.desktop.start",
      requestId: "start-e2e-1",
      sessionId: "orbis-desktop:e2e-live-1",
      quality: "auto",
    });
    await vi.waitFor(() =>
      expect(inbox.some((m) => m.type === "host.desktop.state" && m.requestId === "start-e2e-1")).toBe(true),
    );
    helper.emitFrame({
      codec: "h264",
      keyframe: true,
      seq: 1,
      timestampMs: 500,
      data: Uint8Array.from([0, 0, 0, 1, 0x67, 0x64]),
    });
    await vi.waitFor(() => expect(binaries).toHaveLength(1));
    const chunk = decodeArtifactChunkFrame(binaries[0]!);
    expect(chunk.runtimeId).toBe(REMOTE_DESKTOP_BINARY_RUNTIME_ID);
    expect(chunk.transferId).toBe("orbis-desktop:e2e-live-1");
  });

  it("exposes desktopControl.read, setPolicy, disconnectAll and emits desktopControl events on DesktopRuntime", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-desktop-runtime-rdp-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime((ev) => events.push(ev), tempDir);
    try {
      const init = (await runtime.initialize()) as { desktopControl?: RemoteDesktopControlStatus };
      expect(init.desktopControl?.policy).toEqual({
        enabled: true,
        allowInput: true,
        mcpMode: "full_control",
      });

      const updated = await runtime.setDesktopControlPolicy({
        allowInput: false,
        mcpMode: "view_only",
      });
      expect(updated.policy).toEqual({
        enabled: true,
        allowInput: false,
        mcpMode: "view_only",
      });
      expect(events.some((e) => (e as { event?: string }).event === "desktopControl")).toBe(true);

      const readBack = await runtime.readDesktopControl(false);
      expect(readBack.policy.mcpMode).toBe("view_only");

      const disconnected = await runtime.disconnectAllDesktopSessions();
      expect(disconnected.activeSessionsCount).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("automatically releases held mouse buttons when control is disabled or device disconnects mid-drag", async () => {
    const helper = new MockDesktopHelperDriver();
    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: false,
      sendMessage: (_did, payload) => {
        sent.push(payload);
      },
    });

    await manager.handleDeviceMessage("dev-drag", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-drag-start",
      sessionId: "orbis-desktop:drag-test-1",
      controlEnabled: true,
    });

    await manager.handleDeviceMessage("dev-drag", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:drag-test-1",
      events: [{ kind: "mouse", action: "down", button: "left", normX: 400, normY: 400 }],
    });
    expect(helper.receivedInputs).toHaveLength(1);
    expect(helper.receivedInputs[0]!.events[0]).toMatchObject({ kind: "mouse", action: "down", button: "left" });

    // Switching back to View-Only must synthesize a mouse up so Drag Lock never sticks
    await manager.handleDeviceMessage("dev-drag", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-drag-off",
      sessionId: "orbis-desktop:drag-test-1",
      controlEnabled: false,
    });
    expect(helper.receivedInputs).toHaveLength(2);
    expect(helper.receivedInputs[1]!.events).toEqual([
      { kind: "mouse", action: "up", button: "left", displayId: "display-1" },
    ]);

    // Re-enable control, hold right button, then drop connection abruptly -> auto-releases right button
    await manager.handleDeviceMessage("dev-drag", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-drag-on",
      sessionId: "orbis-desktop:drag-test-1",
      controlEnabled: true,
    });
    await manager.handleDeviceMessage("dev-drag", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:drag-test-1",
      events: [{ kind: "mouse", action: "down", button: "right", normX: 500, normY: 500 }],
    });
    expect(helper.receivedInputs).toHaveLength(3);

    manager.handleDeviceDisconnected("dev-drag");
    expect(helper.receivedInputs).toHaveLength(4);
    expect(helper.receivedInputs[3]!.events).toEqual([
      { kind: "mouse", action: "up", button: "right", displayId: "display-1" },
    ]);

    await manager.close();
  });
});
