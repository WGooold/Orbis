import { createSocket } from "node:dgram";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createCipheriv, randomBytes } from "node:crypto";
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
  REMOTE_DESKTOP_TILE_SEQ_FLAG,
  decodeArtifactChunkFrame,
  decodeRemoteDesktopAudioPacket,
  decodeRemoteDesktopLosslessTilePayload,
  decodeRemoteDesktopMediaFrame,
  encodeImaAdpcmStereo,
  encodeRemoteDesktopAudioPacket,
  encodeRemoteDesktopLosslessTilePayload,
  encodeRemoteDesktopMediaFrame,
  type EnvelopeV2,
  type RelayToDeviceMessage,
  type RemoteDesktopAudioPacket,
  type RemoteDesktopCursorState,
  type RemoteDesktopDisplay,
  type RemoteDesktopMediaFrame,
  type RemoteDesktopPermissions,
} from "@orbis/protocol";
import {
  DESKTOP_HELPER_PACKET_AUDIO,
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
  DEFAULT_REMOTE_DESKTOP_UDP_STALL_TIMEOUT_MS,
  REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES,
  RemoteDesktopUdpTransport,
  UdpMediaFrameReassembler,
  decodeUdpAudioDatagram,
  decodeUdpControlAck,
  decodeUdpHandshakePong,
  decodeUdpMediaChunk,
  discoverLocalUdpCandidates,
  encodeUdpChunkNack,
  encodeUdpControlPacket,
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
  receivedFileClipboards: DesktopHelperClipboardParams[] = [];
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
    if (params.action === "write_files") {
      this.receivedFileClipboards.push(params);
      return {
        paths: params.paths ?? [],
        pasted: params.paste ?? true,
      };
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

  emitAudio(packet: RemoteDesktopAudioPacket): Uint8Array {
    const encoded = encodeRemoteDesktopAudioPacket(packet);
    this.#callbacks.onAudio?.(encoded, decodeRemoteDesktopAudioPacket(encoded));
    return encoded;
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

    let currentPath: "lan" | "p2p" | "relay" = opts?.path ?? "lan";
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
      setPath: (p: "lan" | "p2p" | "relay") => {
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

    // Host UI re-enables allowInput: true -> automatically restores session.controlEnabled = true because client wanted control!
    await h.manager.setPolicy({ allowInput: true, mcpMode: "full_control" });
    expect(h.manager.getStatus().activeDevices[0]?.controlEnabled).toBe(true);
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      events: [{ kind: "text", text: "auto-restored-after-allow-input" }],
    });
    expect(h.helper.receivedInputs).toHaveLength(2);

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

    // Relay auto preset: 1600px @ 30fps / 2500kbps (steady >=30fps over Relay without buffer saturation)
    expect(h.helper.startedStreams[0]).toMatchObject({
      maxDimension: 1600,
      maxFps: 30,
      bitrateKbps: 2500,
    });
    expect(selectDesktopStreamProfile({ quality: "sharp", isDirectPath: true })).toEqual({
      maxDimension: 3840,
      maxFps: 60,
      bitrateKbps: 48_000,
    });
    expect(selectDesktopStreamProfile({ quality: "fluency", isDirectPath: true })).toEqual({
      maxDimension: 2560,
      maxFps: 60,
      bitrateKbps: 18_000,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "auto",
        isDirectPath: true,
        clientMaxFps: 120,
        hostDisplayRefreshHz: 144,
      }),
    ).toEqual({
      maxDimension: 3840,
      maxFps: 120,
      bitrateKbps: 40_000,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "sharp",
        isDirectPath: true,
        clientMaxFps: 120,
        hostDisplayRefreshHz: 60,
      }),
    ).toEqual({
      maxDimension: 3840,
      maxFps: 60,
      bitrateKbps: 48_000,
    });

    // DeviceLink switches from Relay to LAN while on TCP E2EE (`enableUdp: false`) -> upgrades to TCP-safe 1080p @ 30fps / 6000kbps + IDR (avoiding 32Mbps JSON WebSocket floods)!
    h.setPath("lan");
    h.manager.handleDevicePathChanged("dev-1", "lan");
    expect(h.helper.configuredStreams.at(-1)).toMatchObject({
      maxDimension: 1920,
      maxFps: 30,
      bitrateKbps: 6_000,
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
    expect(scaledDown.targetBitrateKbps).toBeLessThan(6_000);
    expect(scaledDown.targetFps).toBe(30);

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
    expect(hRelay.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(2500);
    expect(hRelay.manager.getStatus().activeDevices[0]!.targetFps).toBe(30);

    // Even under Relay congestion (high decodeMs), Relay FPS floor stays locked at >= 30 FPS while bitrate scales down!
    hRelay.advanceClock(1_200);
    await hRelay.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:5g-relay",
      lastSeq: 6,
      decodeMs: 90,
    });
    expect(hRelay.manager.getStatus().activeDevices[0]!.targetFps).toBe(30);
    expect(hRelay.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBeLessThan(2500);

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

    // Verify dynamic BDP byte-budget admission: empty window always admits a large 920 KiB IDR,
    // then blocks another oversized frame while 920 KiB is still un-ACKed!
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.frame.ack",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      lastSeq: postIdrDeltaSeq,
    });
    const countBeforeBig = h.sentBinaries.length;
    const bigIdrSeq = postIdrDeltaSeq + 1;
    h.helper.emitFrame({ codec: "h264", keyframe: true, seq: bigIdrSeq, timestampMs: 700, data: new Uint8Array(920 * 1024) });
    expect(h.sentBinaries).toHaveLength(countBeforeBig + 1);
    h.helper.emitFrame({ codec: "h264", keyframe: false, seq: bigIdrSeq + 1, timestampMs: 716, data: new Uint8Array(128 * 1024) });
    expect(h.sentBinaries).toHaveLength(countBeforeBig + 1); // Byte budget exceeded (< 48 frames, > 960KB BDP)!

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
      // Relay session automatically upgraded to direct native 4K (3840) @ 60fps / 32000kbps once UDP P2P activated!
      expect(h.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(32_000);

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

  it("streams ORBA system audio packets over E2EE Relay and UDP P2P and toggles audio capture cleanly", async () => {
    const h = await createHarness({ path: "relay", enableUdp: true });
    const sessionId = "orbis-desktop:audio-session-1";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-audio-start",
      sessionId,
      quality: "auto",
      controlEnabled: false,
      audioEnabled: true,
    });
    expect(h.helper.startedStreams[0]?.audio).toBe(true);
    const startState = h.sentMessages.at(-1)?.message;
    expect(startState?.type === "host.desktop.state" ? startState.audioEnabled : undefined).toBe(true);

    const pcm = new Int16Array(640 * 2);
    for (let i = 0; i < 640; i += 1) {
      pcm[i * 2] = 4000;
      pcm[i * 2 + 1] = -4000;
    }
    const adpcm = encodeImaAdpcmStereo(pcm);
    const rawOrba = h.helper.emitAudio({
      codec: "adpcm_ima",
      channels: 2,
      sampleRate: 32_000,
      sampleFrames: 640,
      seq: 11,
      timestampMs: 500,
      data: adpcm,
    });

    // Before UDP handshake, audio forwards seamlessly over E2EE ArtifactChunkFrame without counting as video in-flight
    expect(h.sentBinaries).toHaveLength(1);
    const e2eeAudioChunk = decodeArtifactChunkFrame(h.sentBinaries[0]!.frame);
    expect(e2eeAudioChunk.transferId).toBe(sessionId);
    const decodedE2eeAudio = decodeRemoteDesktopAudioPacket(e2eeAudioChunk.data);
    expect(decodedE2eeAudio.seq).toBe(11);
    expect(decodedE2eeAudio.sampleRate).toBe(32_000);
    expect(Buffer.from(e2eeAudioChunk.data)).toEqual(Buffer.from(rawOrba));

    // Also verify ORH kind=3 helper framing round-trips ORBA packets
    const framedOrh = encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_AUDIO, rawOrba);
    expect(framedOrh[3]).toBe(DESKTOP_HELPER_PACKET_AUDIO);

    // Upgrade to UDP P2P and verify kind=4 single-datagram ORBU audio delivery
    const offer = startState?.type === "host.desktop.state" ? startState.udpOffer : undefined;
    expect(offer).toBeDefined();
    const phoneUdp = createSocket("udp4");
    const udpDatagrams: Buffer[] = [];
    phoneUdp.on("message", (msg) => udpDatagrams.push(Buffer.from(msg)));
    await new Promise<void>((res) => phoneUdp.bind(0, "127.0.0.1", () => res()));
    try {
      const targetPort = offer!.candidates.find((c) => c.address === "127.0.0.1")!.port;
      phoneUdp.send(encodeUdpHandshakePing(offer!.sessionKey, offer!.token, 9), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(udpDatagrams.length).toBeGreaterThanOrEqual(1));
      udpDatagrams.length = 0;

      h.helper.emitAudio({
        codec: "adpcm_ima",
        channels: 2,
        sampleRate: 32_000,
        sampleFrames: 640,
        seq: 12,
        timestampMs: 520,
        data: adpcm,
      });
      await vi.waitFor(() => expect(udpDatagrams.length).toBe(1));
      const decryptedOrba = decodeUdpAudioDatagram(udpDatagrams[0]!, offer!.sessionKey);
      const parsedUdpAudio = decodeRemoteDesktopAudioPacket(decryptedOrba);
      expect(parsedUdpAudio.seq).toBe(12);

      // Mute audio via host.desktop.configure -> stops forwarding audio and reconfigures helper with audio: false
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-audio-mute",
        sessionId,
        audioEnabled: false,
      });
      expect(h.helper.configuredStreams.at(-1)?.audio).toBe(false);
      udpDatagrams.length = 0;
      const e2eeBeforeMuteTest = h.sentBinaries.length;
      h.helper.emitAudio({
        codec: "adpcm_ima",
        channels: 2,
        sampleRate: 32_000,
        sampleFrames: 640,
        seq: 13,
        timestampMs: 540,
        data: adpcm,
      });
      expect(udpDatagrams).toHaveLength(0);
      expect(h.sentBinaries).toHaveLength(e2eeBeforeMuteTest);
    } finally {
      phoneUdp.close();
      await h.manager.close();
    }
  });

  it("retransmits missing UDP chunks on ORBU kind=5 NACK, fast-fails over on 360ms active stream stall, and re-upgrades via ICE Restart", async () => {
    const h = await createHarness({ path: "relay", udpLivenessTimeoutMs: 4_000, enableUdp: true });
    const sessionId = "orbis-desktop:udp-nack-fast-failover";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-nack-start",
      sessionId,
      quality: "auto",
      controlEnabled: false,
    });

    const startState = h.sentMessages.find(
      (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-nack-start",
    )?.message;
    if (startState?.type !== "host.desktop.state" || !startState.udpOffer) {
      throw new Error("Expected UDP offer");
    }
    const offer = startState.udpOffer;
    const targetPort = offer.candidates.find((c) => c.address === "127.0.0.1")!.port;

    const phoneUdp = createSocket("udp4");
    const udpDatagrams: Buffer[] = [];
    phoneUdp.on("message", (msg) => udpDatagrams.push(Buffer.from(msg)));
    await new Promise<void>((res) => phoneUdp.bind(0, "127.0.0.1", () => res()));

    try {
      // 1. Activate UDP P2P (Relay 30fps -> Direct 60fps)
      phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));
      udpDatagrams.length = 0;

      // 2. Emit a 4-chunk keyframe (4,000B payload), simulate Wi-Fi dropping chunkIndex=1
      const rawOrbd = h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 200,
        timestampMs: 1_000,
        data: randomBytes(4_000),
      });
      await vi.waitFor(() => expect(udpDatagrams).toHaveLength(4));

      const reassembler = new UdpMediaFrameReassembler();
      for (const dgram of udpDatagrams) {
        const decoded = decodeUdpMediaChunk(dgram, offer.sessionKey);
        if (decoded.chunkIndex === 1) continue; // Simulate 1 lost Wi-Fi UDP slice!
        expect(reassembler.push(decoded)).toBeUndefined();
      }
      const missing = reassembler.drainMissingChunks();
      expect(missing).toEqual([{ frameSeq: 200, chunkIndex: 1 }]);

      // Forged NACK with wrong token must be ignored
      udpDatagrams.length = 0;
      phoneUdp.send(encodeUdpChunkNack(offer.sessionKey, "forged-token-000000", missing), targetPort, "127.0.0.1");
      await new Promise((r) => setTimeout(r, 30));
      expect(udpDatagrams).toHaveLength(0);

      // Authentic ORBU kind=5 NACK -> Host retransmits ONLY chunkIndex=1 and frame 200 reassembles bit-exact!
      phoneUdp.send(encodeUdpChunkNack(offer.sessionKey, offer.token, missing), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(udpDatagrams).toHaveLength(1));
      const rtxChunk = decodeUdpMediaChunk(udpDatagrams[0]!, offer.sessionKey);
      expect(rtxChunk.frameSeq).toBe(200);
      expect(rtxChunk.chunkIndex).toBe(1);
      const completed = reassembler.push(rtxChunk);
      expect(completed).toBeDefined();
      expect(Buffer.compare(completed!, Buffer.from(rawOrbd))).toBe(0);

      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 200,
      });

      // 3. Fast sub-400ms active-stream stall failover (without waiting 4,000ms idle timeout!):
      // Emit 4 UDP P-frames across 380ms with NO frame ACKs and NO UDP pings (simulating walking out of Wi-Fi).
      const e2eeBeforeStall = h.sentBinaries.length;
      for (let i = 1; i <= 4; i += 1) {
        h.advanceClock(20);
        h.helper.emitFrame({
          codec: "h264",
          keyframe: false,
          seq: 200 + i,
          timestampMs: 1_000 + i * 20,
          data: Uint8Array.from([0, 0, 0, 1, 0x41, i]),
        });
      }
      expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p");

      // Advance past DEFAULT_REMOTE_DESKTOP_UDP_STALL_TIMEOUT_MS (360ms << 4,000ms) and emit next frame:
      // sendMediaFrame immediately detects the active stall, clears stale UDP in-flight frames,
      // switches to Relay E2EE 30fps, and delivers the recovery IDR frame immediately over E2EE!
      h.advanceClock(DEFAULT_REMOTE_DESKTOP_UDP_STALL_TIMEOUT_MS + 20);
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 205,
        timestampMs: 1_500,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 99]),
      });
      expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("e2ee");
      expect(h.manager.getStatus().activeDevices[0]?.targetFps).toBe(30);
      expect(h.sentBinaries.length).toBe(e2eeBeforeStall + 1);

      // Fallback state message retains udpOffer so mobile client can ICE-Restart when Wi-Fi returns!
      const fallbackState = [...h.sentMessages]
        .reverse()
        .find((m) => m.message.type === "host.desktop.state")?.message;
      expect(fallbackState?.type === "host.desktop.state" ? fallbackState.udpOffer : undefined).toBeDefined();

      // 4. ICE Restart: phone reconnects to home Wi-Fi, sends updated udpCandidates via configure + fresh UDP probe ->
      // session seamlessly upgrades BACK from Relay 30fps to Direct UDP P2P 60fps mid-session!
      const phonePort = phoneUdp.address().port;
      udpDatagrams.length = 0;
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-ice-restart",
        sessionId,
        udpCandidates: [{ address: "127.0.0.1", port: phonePort, family: "ipv4" }],
      });
      // Host immediately hole-punches back toward phone's new candidate!
      await vi.waitFor(() => expect(udpDatagrams.length).toBeGreaterThanOrEqual(1));

      phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 2), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));
      expect(h.manager.getStatus().activeDevices[0]?.targetFps).toBe(60);
      expect(h.manager.getStatus().activeDevices[0]?.targetBitrateKbps).toBe(32_000);
    } finally {
      phoneUdp.close();
      await h.manager.close();
    }
  });

  it("prevents multi-second freezes: detects asymmetric 60B-PING media blackholes, clears saturated in-flight windows on PLI without false ABR upscaling, deduplicates in-flight IDRs, and isolates active UDP P2P from background DeviceLink churn", async () => {
    const h = await createHarness({ path: "relay", udpLivenessTimeoutMs: 4_000, enableUdp: true });
    const sessionId = "orbis-desktop:anti-freeze-suite";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-af-start",
      sessionId,
      quality: "auto",
      controlEnabled: true,
    });
    const startState = h.sentMessages.find(
      (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-af-start",
    )?.message;
    const offer = startState?.type === "host.desktop.state" ? startState.udpOffer! : undefined!;
    const targetPort = offer.candidates.find((c) => c.address === "127.0.0.1")!.port;

    const phoneUdp = createSocket("udp4");
    const udpDatagrams: Buffer[] = [];
    phoneUdp.on("message", (msg) => udpDatagrams.push(Buffer.from(msg)));
    await new Promise<void>((res) => phoneUdp.bind(0, "127.0.0.1", () => res()));

    try {
      phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));

      // 1. Congest bitrate down from 32,000 kbps via a high-decodeMs ACK, then verify undecoded PLIs (`decodeMs: 0, requestKeyframe: true`)
      // NEVER falsely treat the link as clear to ramp bitrate UP, and background DeviceLink `p2p`/`relay` switches don't reset ABR!
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 1,
        timestampMs: 100,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 1]),
      });
      h.advanceClock(25);
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 1,
        decodeMs: 85,
      });
      const reducedBitrate = h.manager.getStatus().activeDevices[0]!.targetBitrateKbps;
      expect(reducedBitrate).toBeLessThan(32_000);

      // Background DeviceLink flips `relay` -> `p2p` (KCP) while UDP P2P media is active: ABR bitrate MUST stay untouched!
      const configuresBeforePathChurn = h.helper.configuredStreams.length;
      h.setPath("p2p");
      h.manager.handleDevicePathChanged("dev-1", "p2p");
      expect(h.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(reducedBitrate);
      expect(h.helper.configuredStreams.length).toBe(configuresBeforePathChurn);

      // Saturate in-flight byte budget, then send an undecoded PLI (`decodeMs: 0, requestKeyframe: true`):
      // Host must clear the saturated in-flight window immediately (0ms wait instead of 2.4s!) and NOT ramp bitrate up!
      h.advanceClock(500);
      h.helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 2,
        timestampMs: 625,
        data: new Uint8Array(900 * 1024),
      });
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 2,
        decodeMs: 0,
        requestKeyframe: true,
      });
      expect(h.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBeLessThanOrEqual(reducedBitrate);

      // Emit recovery IDR `seq=3`; a late stale PLI with `lastSeq=2 < 3` arriving 15ms later must NOT stack a duplicate IDR!
      udpDatagrams.length = 0;
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 3,
        timestampMs: 640,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 3]),
      });
      await vi.waitFor(() =>
        expect(udpDatagrams.filter((p) => p[4] === 3 && p.readUInt32BE(8) === 3).length).toBe(1),
      );
      // Keyframe preemption dropped the ~740 unsent paced delta chunks of 900 KiB `seq=2` instead of blasting them ahead of `seq=3`!
      expect(udpDatagrams.filter((p) => p[4] === 3 && p.readUInt32BE(8) === 2).length).toBeLessThan(120);
      await Promise.resolve();
      await Promise.resolve();
      const idrReqsBeforeLatePli = h.helper.configuredStreams.filter((c) => c.requestKeyframe === true).length;
      h.advanceClock(15);
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 2,
        decodeMs: 0,
        requestKeyframe: true,
      });
      expect(h.helper.configuredStreams.filter((c) => c.requestKeyframe === true).length).toBe(idrReqsBeforeLatePli);

      // Normal decoded ACK for `seq=3` clears PLI streak
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 3,
        decodeMs: 5,
      });

      // 2. Asymmetric media blackhole: 1200B outbound video frames are 100% dropped (so decoded ACKs stop advancing,
      // and undecoded PLIs arrive alongside 60B UDP PINGs every 350ms). Host MUST still detect the media blackhole at ~1.5s
      // and fail over cleanly to E2EE instead of freezing for 7+ seconds!
      for (let i = 1; i <= 4; i += 1) {
        h.advanceClock(350);
        phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 10 + i), targetPort, "127.0.0.1");
        await new Promise((r) => setTimeout(r, 10));
        h.helper.emitFrame({
          codec: "h264",
          keyframe: false,
          seq: 3 + i,
          timestampMs: 700 + i * 350,
          data: Uint8Array.from([0, 0, 0, 1, 0x41, i]),
        });
      }
      h.advanceClock(600);
      phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 99), targetPort, "127.0.0.1");
      await new Promise((r) => setTimeout(r, 10));
      const e2eeBeforeBlackholeFallback = h.sentBinaries.length;
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 10,
        timestampMs: 2_800,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 10]),
      });
      expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("e2ee");
      expect(h.sentBinaries.length).toBe(e2eeBeforeBlackholeFallback + 1);
      // Because underlying DeviceLink is `"p2p"` (KCP), E2EE fallback stays on 1 MiB-safe 30fps profile (not 4K/60Mbps)!
      expect(h.manager.getStatus().activeDevices[0]?.targetFps).toBe(30);
    } finally {
      phoneUdp.close();
      await h.manager.close();
    }
  });

  it("negotiates DPLPMTUD 1472B padded PING/PONG + 1432B slices with <480ms blackhole step-down and isolates Build-to-Lossless png_tile from v0.1.35 peers", async () => {
    const h = await createHarness({ path: "lan", enableUdp: true });
    const mobileLegacySock = createSocket("udp4");
    const mobileModernSock = createSocket("udp4");
    await new Promise<void>((res) => mobileLegacySock.bind(0, "127.0.0.1", () => res()));
    await new Promise<void>((res) => mobileModernSock.bind(0, "127.0.0.1", () => res()));
    const legacyPort = (mobileLegacySock.address() as { port: number }).port;
    const modernPort = (mobileModernSock.address() as { port: number }).port;

    const modernPongs: Buffer[] = [];
    const modernMediaDatagrams: Buffer[] = [];
    mobileModernSock.on("message", (msg) => {
      if (msg[4] === 2) modernPongs.push(Buffer.from(msg));
      else if (msg[4] === 3) modernMediaDatagrams.push(Buffer.from(msg));
    });

    try {
      // 1. Released v0.1.35 client (no supportsLosslessTiles, no maxUdpDatagramBytes):
      //    udpOffer MUST omit maxUdpDatagramBytes for z.strictObject backward compatibility!
      await h.manager.handleDeviceMessage("dev-legacy", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-legacy",
        sessionId: "orbis-desktop:legacy-v0135-peer",
        quality: "sharp",
        controlEnabled: false,
        udpCandidates: [{ address: "127.0.0.1", port: legacyPort, family: "ipv4" }],
      });
      const legacyState = h.sentMessages
        .filter((m) => m.deviceId === "dev-legacy" && m.message.type === "host.desktop.state")
        .at(-1)?.message;
      expect(legacyState?.type === "host.desktop.state" && legacyState.udpOffer?.maxUdpDatagramBytes).toBeUndefined();
      expect(h.helper.startedStreams.at(-1)?.losslessTiles).toBeFalsy();

      // 2. Modern client opting into Build-to-Lossless + DPLPMTUD (1472B):
      await h.manager.handleDeviceMessage("dev-modern", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-modern",
        sessionId: "orbis-desktop:modern-lossless-pmtud",
        quality: "sharp",
        controlEnabled: false,
        supportsLosslessTiles: true,
        maxUdpDatagramBytes: 1472,
        udpCandidates: [{ address: "127.0.0.1", port: modernPort, family: "ipv4" }],
      });
      expect(h.helper.configuredStreams.some((c) => c.losslessTiles === true)).toBe(true);
      const modernState = h.sentMessages
        .filter((m) => m.deviceId === "dev-modern" && m.message.type === "host.desktop.state")
        .at(-1)?.message;
      const modernOffer = modernState?.type === "host.desktop.state" ? modernState.udpOffer : undefined;
      expect(modernOffer?.maxUdpDatagramBytes).toBe(1472);
      const hostPort = modernOffer!.candidates[0]!.port;

      // Step 1: Send padded 1472B DPLPMTUD PING -> Host echoes 1472B PONG while keeping baseline 1200B until downlink is confirmed!
      const paddedPing = encodeUdpHandshakePing(modernOffer!.sessionKey, modernOffer!.token, 9, {
        verifiedMaxDatagramBytes: 1200,
        padToDatagramBytes: 1472,
      });
      expect(paddedPing.byteLength).toBe(1472);
      mobileModernSock.send(paddedPing, hostPort, "127.0.0.1");
      await vi.waitFor(() => expect(modernPongs.some((p) => p.byteLength === 1472)).toBe(true));
      const pong1472 = modernPongs.find((p) => p.byteLength === 1472)!;
      expect(decodeUdpHandshakePong(pong1472, modernOffer!.sessionKey, modernOffer!.token).clientSeq).toBe(9);

      // Step 2: Client confirms bidirectional 1472B delivery via unpadded PING ('M','T' = 1472) -> Host lifts slice to 1432B!
      const confirmPing = encodeUdpHandshakePing(modernOffer!.sessionKey, modernOffer!.token, 10, {
        verifiedMaxDatagramBytes: 1472,
      });
      expect(confirmPing.byteLength).toBeLessThanOrEqual(1200);
      mobileModernSock.send(confirmPing, hostPort, "127.0.0.1");
      await vi.waitFor(() =>
        expect(
          modernPongs.some(
            (p) =>
              p.byteLength < 1200 &&
              decodeUdpHandshakePong(p, modernOffer!.sessionKey, modernOffer!.token).clientSeq === 10,
          ),
        ).toBe(true),
      );

      // Emit a 13,500B H.264 IDR keyframe: at 1432B extended slice (+20B ORBD = 13,520B), this fits in 10 UDP packets (vs 12 at 1160B)!
      modernMediaDatagrams.length = 0;
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 1,
        timestampMs: 100,
        data: new Uint8Array(13_500).fill(0x65),
      });
      await vi.waitFor(() => expect(modernMediaDatagrams.length).toBe(10));
      expect(Math.max(...modernMediaDatagrams.map((d) => d.byteLength))).toBe(1472);

      // ACK seq=1 on modern client so credit is clean, then emit Build-to-Lossless png_tile referencing baseVideoSeq=1!
      await h.manager.handleDeviceMessage("dev-modern", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:modern-lossless-pmtud",
        lastSeq: 1,
        decodeMs: 4,
      });
      const legacyBinBeforeTile = h.sentBinaries.filter((b) => b.deviceId === "dev-legacy").length;
      modernMediaDatagrams.length = 0;
      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
      h.helper.emitFrame({
        codec: "png_tile",
        keyframe: false,
        seq: (REMOTE_DESKTOP_TILE_SEQ_FLAG | 1) >>> 0,
        timestampMs: 320,
        data: encodeRemoteDesktopLosslessTilePayload({
          baseVideoSeq: 1,
          tileX: 64,
          tileY: 64,
          tileW: 256,
          tileH: 256,
          pngData: pngBytes,
        }),
      });
      await vi.waitFor(() => expect(modernMediaDatagrams.length).toBe(1));
      // Legacy v0.1.35 session NEVER receives codec=3 png_tile!
      expect(h.sentBinaries.filter((b) => b.deviceId === "dev-legacy").length).toBe(legacyBinBeforeTile);
      const tileChunk = decodeUdpMediaChunk(modernMediaDatagrams[0]!, modernOffer!.sessionKey);
      expect((tileChunk.frameSeq & REMOTE_DESKTOP_TILE_SEQ_FLAG) !== 0).toBe(true);
      const decodedTileOrbd = decodeRemoteDesktopMediaFrame(tileChunk.slice);
      expect(decodedTileOrbd.codec).toBe("png_tile");
      expect(decodeRemoteDesktopLosslessTilePayload(decodedTileOrbd.data).baseVideoSeq).toBe(1);

      // Next H.264 P-frame MUST keep contiguous video seq = 2 (zero sequence gap caused by png_tile!)
      // Simulate mid-session MTU blackhole (>1200B dropped for 3 un-ACKed frames over 500ms) -> auto step-down to <=1200B!
      modernMediaDatagrams.length = 0;
      for (const vSeq of [2, 3, 4]) {
        h.helper.emitFrame({
          codec: "h264",
          keyframe: false,
          seq: vSeq,
          timestampMs: 320 + vSeq * 16,
          data: new Uint8Array(3_000).fill(0x41),
        });
        h.advanceClock(170);
        mobileModernSock.send(
          encodeUdpHandshakePing(modernOffer!.sessionKey, modernOffer!.token, 30 + vSeq),
          hostPort,
          "127.0.0.1",
        );
        await new Promise((r) => setTimeout(r, 8));
      }
      await vi.waitFor(() => expect(modernMediaDatagrams.length).toBeGreaterThanOrEqual(6));
      expect(decodeUdpMediaChunk(modernMediaDatagrams[0]!, modernOffer!.sessionKey).frameSeq).toBe(2);

      // Recovery IDR frame after >220ms un-ACKed window MUST automatically step back down to <= 1200B baseline datagrams,
      // stay latched at <= 1200B even if a stale keepalive PING still advertises verifiedMaxDatagramBytes=1472,
      // AND return verifiedMaxDatagramBytes=1200 in PONG so mobile peers step down cleanly without oscillation!
      expect(h.helper.configuredStreams.some((c) => c.requestKeyframe === true)).toBe(true);
      modernPongs.length = 0;
      mobileModernSock.send(
        encodeUdpHandshakePing(modernOffer!.sessionKey, modernOffer!.token, 77, {
          verifiedMaxDatagramBytes: 1472,
        }),
        hostPort,
        "127.0.0.1",
      );
      await vi.waitFor(() =>
        expect(
          modernPongs.some(
            (p) => decodeUdpHandshakePong(p, modernOffer!.sessionKey, modernOffer!.token).clientSeq === 77,
          ),
        ).toBe(true),
      );
      const stepDownPong = decodeUdpHandshakePong(
        modernPongs.find((p) => decodeUdpHandshakePong(p, modernOffer!.sessionKey, modernOffer!.token).clientSeq === 77)!,
        modernOffer!.sessionKey,
        modernOffer!.token,
      );
      expect(stepDownPong.verifiedMaxDatagramBytes).toBe(1200);

      modernMediaDatagrams.length = 0;
      h.helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 5,
        timestampMs: 1_200,
        data: new Uint8Array(3_000).fill(0x65),
      });
      await vi.waitFor(() => expect(modernMediaDatagrams.length).toBe(3));
      expect(Math.max(...modernMediaDatagrams.map((d) => d.byteLength))).toBeLessThanOrEqual(1200);
    } finally {
      mobileLegacySock.close();
      mobileModernSock.close();
      await h.manager.close();
    }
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
      quality: "auto",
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

  it("buffers concurrent early host.desktop.configure (mobile STUN srflx) arriving during cold-start helper launch without unknown_desktop_session", async () => {
    const { createSocket } = await import("node:dgram");
    const mobileSock = createSocket("udp4");
    await new Promise<void>((res, rej) => {
      mobileSock.once("error", rej);
      mobileSock.once("listening", () => res());
      mobileSock.bind(0, "127.0.0.1");
    });
    const mobilePort = (mobileSock.address() as { port: number }).port;
    const mobileReceived: Buffer[] = [];
    mobileSock.on("message", (msg) => mobileReceived.push(Buffer.from(msg)));

    const helper = new MockDesktopHelperDriver();
    let releaseStartStream!: () => void;
    const origStartStream = helper.startStream.bind(helper);
    helper.startStream = async (opts) => {
      await new Promise<void>((res) => {
        releaseStartStream = res;
      });
      return origStartStream(opts);
    };

    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
      },
      sendMessage: (_did, payload) => sent.push(payload),
    });

    try {
      const sessionId = "orbis-desktop:cold-start-race-1";
      const startPromise = manager.handleDeviceMessage("dev-race", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-cold-start",
        sessionId,
        quality: "auto",
        controlEnabled: false,
      });

      await vi.waitFor(() => expect(releaseStartStream).toBeTypeOf("function"));

      // Arrive while startStream is still awaiting cold helper launch!
      await manager.handleDeviceMessage("dev-race", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-early-srflx",
        sessionId,
        udpNatKind: "cone",
        udpCandidates: [{ address: "127.0.0.1", port: mobilePort, family: "ipv4" }],
      });

      // Must NOT have emitted `unknown_desktop_session`, and must ALREADY have punched mobilePort!
      expect(sent.some((m) => (m as { error?: string }).error === "unknown_desktop_session")).toBe(false);
      await vi.waitFor(() => expect(mobileReceived.length).toBeGreaterThanOrEqual(1));

      releaseStartStream();
      await startPromise;
      expect(sent.some((m) => (m as { error?: string }).error === "unknown_desktop_session")).toBe(false);
    } finally {
      mobileSock.close();
      await manager.close();
    }
  });

  it("delivers direct UDP mouse/key input with monotonic move drop, reliable click ACK dedup, and UDP frame ACK", async () => {
    const mobileSock = createSocket("udp4");
    await new Promise<void>((res, rej) => {
      mobileSock.once("error", rej);
      mobileSock.once("listening", () => res());
      mobileSock.bind(0, "127.0.0.1");
    });
    const mobileReceived: Buffer[] = [];
    mobileSock.on("message", (msg) => mobileReceived.push(Buffer.from(msg)));

    const helper = new MockDesktopHelperDriver();
    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
      },
    });
    manager.attachHostTransport({
      sendMessage: (_did, payload) => sent.push(payload),
      publishBinary: () => true,
      canSendBulk: () => true,
      getDevicePath: () => "relay",
    });

    try {
      const sessionId = "orbis-desktop:udp-direct-input-1";
      await manager.handleDeviceMessage("dev-udp-in", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-udp-in",
        sessionId,
        quality: "auto",
        controlEnabled: true,
      });

      const stateMsg = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.udpOffer !== undefined,
      );
      expect(stateMsg?.udpOffer?.supportsDirectControl).toBe(true);
      const offer = stateMsg!.udpOffer!;
      const cand = offer.candidates.find((c) => c.family === "ipv4")!;

      // Activate UDP peer via ping
      const ping = encodeUdpHandshakePing(offer.sessionKey, offer.token, 1);
      mobileSock.send(ping, cand.port, cand.address);
      await vi.waitFor(() => expect(mobileReceived.some((pkt) => pkt[4] === 2)).toBe(true));

      // Send seq=10 move, then stale seq=9 move (should drop), then newer seq=11 move
      const move10 = encodeUdpControlPacket(
        offer.sessionKey,
        offer.token,
        10,
        {
          type: "host.desktop.input",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          events: [{ kind: "mouse", action: "move", normX: 500, normY: 500 }],
        },
        false,
      );
      const move9Stale = encodeUdpControlPacket(
        offer.sessionKey,
        offer.token,
        9,
        {
          type: "host.desktop.input",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          events: [{ kind: "mouse", action: "move", normX: 100, normY: 100 }],
        },
        false,
      );
      const move11 = encodeUdpControlPacket(
        offer.sessionKey,
        offer.token,
        11,
        {
          type: "host.desktop.input",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          events: [{ kind: "mouse", action: "move", normX: 750, normY: 250 }],
        },
        false,
      );
      mobileSock.send(move10, cand.port, cand.address);
      await vi.waitFor(() => expect(helper.receivedInputs.length).toBe(1));
      mobileSock.send(move9Stale, cand.port, cand.address);
      mobileSock.send(move11, cand.port, cand.address);
      await vi.waitFor(() => expect(helper.receivedInputs.length).toBe(2));
      expect((helper.receivedInputs[0]!.events[0] as { normX?: number }).normX).toBe(500);
      expect((helper.receivedInputs[1]!.events[0] as { normX?: number }).normX).toBe(750);

      // Reliable click seq=42 sent twice (simulating UDP retry): Host ACKs both times, injects only ONCE!
      const click42 = encodeUdpControlPacket(
        offer.sessionKey,
        offer.token,
        42,
        {
          type: "host.desktop.input",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          events: [{ kind: "mouse", action: "click", button: "left", normX: 750, normY: 250 }],
        },
        true,
      );
      mobileSock.send(click42, cand.port, cand.address);
      await vi.waitFor(() =>
        expect(
          mobileReceived.some((pkt) => {
            if (pkt[4] !== 7) return false;
            return decodeUdpControlAck(pkt, offer.sessionKey, offer.token).controlSeq === 42;
          }),
        ).toBe(true),
      );
      expect(helper.receivedInputs.length).toBe(3);

      // Retransmit same seq=42 -> ACKed again, not re-injected!
      const ackCountBefore = mobileReceived.filter((pkt) => pkt[4] === 7).length;
      mobileSock.send(click42, cand.port, cand.address);
      await vi.waitFor(() =>
        expect(mobileReceived.filter((pkt) => pkt[4] === 7).length).toBeGreaterThan(ackCountBefore),
      );
      expect(helper.receivedInputs.length).toBe(3);

      // Direct UDP frame.ack with requestKeyframe triggers helper keyframe request
      const configuresBefore = helper.configuredStreams.length;
      const frameAck = encodeUdpControlPacket(
        offer.sessionKey,
        offer.token,
        43,
        {
          type: "host.desktop.frame.ack",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          lastSeq: 5,
          decodeMs: 3.2,
          requestKeyframe: true,
        },
        false,
      );
      mobileSock.send(frameAck, cand.port, cand.address);
      await vi.waitFor(() => expect(helper.configuredStreams.length).toBeGreaterThan(configuresBefore));
    } finally {
      mobileSock.close();
      await manager.close();
    }
  });

  it("buffers pre-start host.desktop.configure(controlEnabled: true) arriving before host.desktop.start(controlEnabled: false) and exposes controlEnabled in host.desktop.state", async () => {
    const helper = new MockDesktopHelperDriver();
    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: false,
      sendMessage: (_did, payload) => {
        sent.push(payload);
      },
      publishBinary: () => true,
      canSendBulk: () => true,
    });
    try {
      const sessionId = "orbis-desktop:pre-start-control-race";

      // Mobile UI fires `host.desktop.configure { controlEnabled: true }` while `host.desktop.start` is still gathering STUN candidates:
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-early-ctrl",
        sessionId,
        controlEnabled: true,
      });
      expect(
        sent.some((m) => (m as { error?: string }).error === "unknown_desktop_session"),
      ).toBe(false);

      // 100ms later, delayed `host.desktop.start` arrives carrying stale `controlEnabled: false`:
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-stale",
        sessionId,
        quality: "auto",
        controlEnabled: false,
      });

      const latestState = [...sent]
        .reverse()
        .find((m) => m.type === "host.desktop.state");
      expect(latestState?.type).toBe("host.desktop.state");
      expect(latestState?.type === "host.desktop.state" ? latestState.controlEnabled : undefined).toBe(true);
      expect(manager.getStatus().activeDevices[0]?.controlEnabled).toBe(true);

      // Immediate mouse click succeeds without toggling View-Only -> Control!
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.input",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        events: [{ kind: "mouse", action: "click", button: "left", normX: 500, normY: 500 }],
      });
      expect(helper.receivedInputs.length).toBe(1);
    } finally {
      await manager.close();
    }
  });

  it("retains full 160-chunk 2.5K IDR keyframes in 512-chunk NACK ring and rescues repeated UDP PLIs via lossless E2EE keyframe while keeping P-frames on UDP", async () => {
    const helper = new MockDesktopHelperDriver();
    const sentMessages: RelayToDeviceMessage[] = [];
    const sentBinaries: Uint8Array[] = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: {
        bindAddress: "127.0.0.1",
        enableIpv6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      sendMessage: (_did, msg) => sentMessages.push(msg),
      publishBinary: (_did, frame) => {
        sentBinaries.push(frame);
        return true;
      },
      canSendBulk: () => true,
    });

    const mobileSock = createSocket("udp4");
    const mobilePackets: Buffer[] = [];
    mobileSock.on("message", (msg) => mobilePackets.push(Buffer.from(msg)));
    await new Promise<void>((resolve) => mobileSock.bind(0, "127.0.0.1", () => resolve()));

    try {
      const sessionId = "orbis-desktop:2560p-idr-rescue";
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-2560",
        sessionId,
        quality: "auto",
        controlEnabled: false,
      });

      const stateMsg = [...sentMessages]
        .reverse()
        .find((m) => m.type === "host.desktop.state" && m.udpOffer !== undefined);
      expect(stateMsg?.type).toBe("host.desktop.state");
      const offer = stateMsg!.type === "host.desktop.state" ? stateMsg!.udpOffer! : undefined!;
      const cand = offer.candidates.find((c) => c.address === "127.0.0.1")!;

      const ping = encodeUdpHandshakePing(offer.sessionKey, offer.token, 1);
      mobileSock.send(ping, cand.port, cand.address);
      await vi.waitFor(() => expect(manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));

      // 1. Emit a 160-chunk (~185 KB) 2.5K IDR keyframe over UDP; verify early chunks (0..13) remain in 512-chunk NACK ring!
      mobilePackets.length = 0;
      const bigIdrBytes = randomBytes(159 * 1160 + 400);
      const rawBigIdr = helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 201,
        timestampMs: 1_000,
        data: bigIdrBytes,
      });
      await vi.waitFor(() => expect(mobilePackets.filter((p) => p[4] === 3).length).toBe(160));

      // Simulate router burst-dropping 14 early chunks (indices 2..15) + 1-chunk P-frame arriving 16ms later
      const reassembler = new UdpMediaFrameReassembler();
      const dropped = new Set(Array.from({ length: 14 }, (_, i) => i + 2));
      for (const pkt of mobilePackets.filter((p) => p[4] === 3)) {
        const chunk = decodeUdpMediaChunk(pkt, offer.sessionKey);
        if (dropped.has(chunk.chunkIndex)) continue;
        expect(reassembler.push(chunk)).toBeUndefined();
      }
      mobilePackets.length = 0;
      helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 202,
        timestampMs: 1_016,
        data: Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a]),
      });
      await vi.waitFor(() => expect(mobilePackets.filter((p) => p[4] === 3).length).toBe(1));
      const pChunk = decodeUdpMediaChunk(mobilePackets.find((p) => p[4] === 3)!, offer.sessionKey);
      expect(reassembler.push(pChunk)).toBeDefined();

      // Reassembler still NACKs all 14 missing chunks of the 160-chunk IDR, and Host retransmits all 14 from its 512-chunk cache!
      const missingRefs = reassembler.drainMissingChunks();
      expect(missingRefs).toHaveLength(14);
      mobilePackets.length = 0;
      const nackPkt = encodeUdpChunkNack(offer.sessionKey, offer.token, missingRefs);
      mobileSock.send(nackPkt, cand.port, cand.address);
      await vi.waitFor(() => expect(mobilePackets.filter((p) => p[4] === 3).length).toBe(14));

      let recoveredBigIdr: Buffer | undefined;
      for (const rtx of mobilePackets.filter((p) => p[4] === 3)) {
        recoveredBigIdr = reassembler.push(decodeUdpMediaChunk(rtx, offer.sessionKey)) ?? recoveredBigIdr;
      }
      expect(recoveredBigIdr).toBeDefined();
      expect(Buffer.compare(recoveredBigIdr!, Buffer.from(rawBigIdr))).toBe(0);

      // 2. If a pathological router drops entire UDP IDR bursts (>= 2 consecutive requestKeyframe PLIs),
      // Host rescues the next IDR keyframe over lossless E2EE ArtifactChunkFrame while keeping P-frames on UDP!
      for (const pliSeq of [203, 204]) {
        await manager.handleDeviceMessage("dev-1", {
          type: "host.desktop.frame.ack",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          lastSeq: pliSeq,
          decodeMs: 0,
          requestKeyframe: true,
        });
      }
      const binariesBeforeRescue = sentBinaries.length;
      mobilePackets.length = 0;
      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 205,
        timestampMs: 1_250,
        data: Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x88]),
      });
      expect(sentBinaries.length).toBe(binariesBeforeRescue + 1);
      const rescuedIdr = decodeRemoteDesktopMediaFrame(decodeArtifactChunkFrame(sentBinaries.at(-1)!).data);
      expect(rescuedIdr.seq).toBe(205);
      expect(rescuedIdr.keyframe).toBe(true);
      expect(manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p");

      // Client decodes rescued IDR and sends normal ACK -> subsequent 60fps P-frames continue over UDP P2P!
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 205,
        decodeMs: 2.1,
      });
      mobilePackets.length = 0;
      helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 206,
        timestampMs: 1_266,
        data: Uint8Array.from([0, 0, 0, 1, 0x41, 0x9b]),
      });
      await vi.waitFor(() => expect(mobilePackets.filter((p) => p[4] === 3).length).toBe(1));
      expect(sentBinaries.length).toBe(binariesBeforeRescue + 1);

      // 3. Upgrade to 120fps ProMotion (`clientMaxFps: 120` + `quality: "sharp"`) and verify a 530-chunk (~615 KB)
      // 4K IDR keyframe (> 255 chunks!) transmits natively over 12-bit ORBU UDP P2P + recovers high-index chunk #480 via 16-bit wide NACK!
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-upgrade-4k-120",
        sessionId,
        quality: "sharp",
        clientMaxFps: 120,
      });
      expect(manager.getStatus().activeDevices[0]?.targetFps).toBe(120);
      expect(manager.getStatus().activeDevices[0]?.targetBitrateKbps).toBe(60_000);

      mobilePackets.length = 0;
      const binariesBefore4k = sentBinaries.length;
      const huge4kIdrBytes = randomBytes(529 * 1160 + 600); // 530 chunks (> 255 uint8 limit!)
      const rawHuge4kIdr = helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 207,
        timestampMs: 1_300,
        data: huge4kIdrBytes,
      });
      await vi.waitFor(() => expect(mobilePackets.filter((p) => p[4] === 3).length).toBe(530));
      // Zero fallback to E2EE WebSocket for 615 KB 4K IDR!
      expect(sentBinaries.length).toBe(binariesBefore4k);

      const wideReassembler = new UdpMediaFrameReassembler();
      const wideDropped = new Set([5, 310, 480]);
      for (const pkt of mobilePackets.filter((p) => p[4] === 3)) {
        const chunk = decodeUdpMediaChunk(pkt, offer.sessionKey);
        expect(chunk.chunkCount).toBe(530);
        if (wideDropped.has(chunk.chunkIndex)) continue;
        expect(wideReassembler.push(chunk)).toBeUndefined();
      }
      const wideMissing = wideReassembler.drainMissingChunks(208);
      expect(wideMissing).toEqual([
        { frameSeq: 207, chunkIndex: 5 },
        { frameSeq: 207, chunkIndex: 310 },
        { frameSeq: 207, chunkIndex: 480 },
      ]);
      const wideNack = encodeUdpChunkNack(offer.sessionKey, offer.token, wideMissing);
      expect(wideNack[6]).toBe(1); // 16-bit wide index flag set automatically when chunkIndex > 255
      mobilePackets.length = 0;
      mobileSock.send(wideNack, cand.port, cand.address);
      await vi.waitFor(() => expect(mobilePackets.filter((p) => p[4] === 3).length).toBe(3));
      let assembled4k: Buffer | undefined;
      for (const rtx of mobilePackets.filter((p) => p[4] === 3)) {
        assembled4k = wideReassembler.push(decodeUdpMediaChunk(rtx, offer.sessionKey)) ?? assembled4k;
      }
      expect(assembled4k).toBeDefined();
      expect(Buffer.compare(assembled4k!, Buffer.from(rawHuge4kIdr))).toBe(0);
    } finally {
      mobileSock.close();
      await manager.close();
    }
  });

  it("scales bitrate for explicit resolution/FPS tiers and resets individual axes back to Auto on configure", async () => {
    expect(
      selectDesktopStreamProfile({
        quality: "auto",
        isDirectPath: true,
        explicitMaxDimension: 1280,
        explicitMaxFps: 30,
      }),
    ).toEqual({
      maxDimension: 1280,
      maxFps: 30,
      bitrateKbps: 5_200,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "auto",
        isDirectPath: true,
        explicitMaxDimension: 1920,
        explicitMaxFps: 120,
      }),
    ).toEqual({
      maxDimension: 1920,
      maxFps: 120,
      bitrateKbps: 21_600,
    });

    const helper = new MockDesktopHelperDriver();
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: false,
      getDevicePath: () => "lan",
      sendMessage: () => {},
      publishBinary: () => true,
      canSendBulk: () => true,
    });
    const sessionId = "orbis-desktop:explicit-res-fps-1";
    try {
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-res-start",
        sessionId,
        quality: "auto",
        maxDimension: 1920,
        maxFps: 90,
        controlEnabled: true,
      });
      expect(helper.startedStreams[0]).toMatchObject({
        maxDimension: 1920,
        maxFps: 90,
        bitrateKbps: 7_200,
      });

      // Reset resolution back to Auto (1920p on LAN TCP E2EE) while keeping explicit 90 FPS
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-res-auto",
        sessionId,
        quality: "auto",
        maxFps: 90,
        requestKeyframe: true,
      });
      expect(helper.configuredStreams.at(-1)).toMatchObject({
        maxDimension: 1920,
        maxFps: 90,
        bitrateKbps: 7_200,
        requestKeyframe: true,
      });

      // Reset FPS back to Auto as well (TCP-safe 1920p @ 30fps / 6000kbps on LAN E2EE)
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-both-auto",
        sessionId,
        quality: "auto",
        requestKeyframe: true,
      });
      expect(helper.configuredStreams.at(-1)).toMatchObject({
        maxDimension: 1920,
        maxFps: 30,
        bitrateKbps: 6_000,
      });
    } finally {
      await manager.close();
    }
  });

  it("stages mobile files/images in uploadDirectory, enforces view-only & path containment checks, and executes write_files paste", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "orbis-rd-file-input-"));
    const outsideFile = join(tmpRoot, "secret.txt");
    await writeFile(outsideFile, "do not exfiltrate", "utf8");
    const uploadDir = join(tmpRoot, "desktop-uploads");
    await mkdir(uploadDir, { recursive: true });
    const stagedImg = join(uploadDir, "phone-shot.png");
    const stagedDoc = join(uploadDir, "report.pdf");
    await writeFile(stagedImg, "fake-png-bytes", "utf8");
    await writeFile(stagedDoc, "fake-pdf-bytes", "utf8");

    const helper = new MockDesktopHelperDriver();
    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      stateDir: tmpRoot,
      uploadDir,
      helper,
      udpOptions: false,
      sendMessage: (_did, msg) => sent.push(msg),
      publishBinary: () => true,
      canSendBulk: () => true,
    });

    try {
      expect(manager.canAcceptDeviceFileInput("dev-1").ok).toBe(false);

      const sessionId = "orbis-desktop:file-input-1";
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-files",
        sessionId,
        quality: "auto",
        controlEnabled: true,
      });

      const stateMsg = sent.find((m) => m.type === "host.desktop.state");
      expect(stateMsg?.type === "host.desktop.state" && stateMsg.uploadDirectory).toBe(uploadDir);
      expect(manager.canAcceptDeviceFileInput("dev-1")).toEqual({ ok: true });

      // Rejects paths outside uploadDirectory (prevents arbitrary local file exfiltration onto clipboard)
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.clipboard",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-escape",
        sessionId,
        action: "write_files",
        paths: [outsideFile],
        paste: true,
      });
      const escapeReply = sent.find(
        (m) => m.type === "host.desktop.clipboard.result" && m.requestId === "clip-escape",
      );
      expect(escapeReply).toMatchObject({
        type: "host.desktop.clipboard.result",
        ok: false,
      });
      expect(helper.receivedFileClipboards).toHaveLength(0);

      // Accepts staged files inside uploadDirectory and triggers helper write_files + paste
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.clipboard",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-paste-ok",
        sessionId,
        action: "write_files",
        paths: [stagedImg, stagedDoc],
        paste: true,
        pasteMode: "auto",
      });
      const okReply = sent.find(
        (m) => m.type === "host.desktop.clipboard.result" && m.requestId === "clip-paste-ok",
      );
      expect(okReply).toMatchObject({
        type: "host.desktop.clipboard.result",
        ok: true,
        pasted: true,
      });
      expect(helper.receivedFileClipboards).toHaveLength(1);
      expect(helper.receivedFileClipboards[0]).toMatchObject({
        action: "write_files",
        paste: true,
        pasteMode: "auto",
      });
      expect(helper.receivedFileClipboards[0]?.paths).toHaveLength(2);

      // Switching session to View-Only blocks both canAcceptDeviceFileInput and write_files
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-view-only",
        sessionId,
        controlEnabled: false,
      });
      expect(manager.canAcceptDeviceFileInput("dev-1").ok).toBe(false);

      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.clipboard",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-view-only",
        sessionId,
        action: "write_files",
        paths: [stagedImg],
      });
      const viewOnlyReply = sent.find(
        (m) => m.type === "host.desktop.clipboard.result" && m.requestId === "clip-view-only",
      );
      expect(viewOnlyReply).toMatchObject({
        type: "host.desktop.clipboard.result",
        ok: false,
      });
    } finally {
      await manager.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("caps LAN E2EE TCP fallback profile and penalizes asymmetric media-blackhole UDP peers to prevent 400ms oscillation loops", async () => {
    expect(
      selectDesktopStreamProfile({
        quality: "auto",
        isDirectPath: true,
        transportMode: "e2ee",
      }),
    ).toEqual({
      maxDimension: 1920,
      maxFps: 30,
      bitrateKbps: 6_000,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "sharp",
        isDirectPath: true,
        transportMode: "e2ee",
      }),
    ).toEqual({
      maxDimension: 2560,
      maxFps: 30,
      bitrateKbps: 8_000,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "auto",
        isDirectPath: true,
        transportMode: "udp_p2p",
      }),
    ).toEqual({
      maxDimension: 3840,
      maxFps: 60,
      bitrateKbps: 32_000,
    });

    let nowMs = 1_000;
    const activatedPeers: string[] = [];
    let fallbackCount = 0;
    const udp = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: "::1",
      stunServers: false,
      natPmpGateway: false,
      now: () => nowMs,
      livenessTimeoutMs: 4_000,
      stallTimeoutMs: 1_200,
      sendHook: () => {
        // Drop outbound datagrams to simulate carrier IPv6 MTU/firewall asymmetric media blackhole
      },
      onActivated: (peer) => {
        activatedPeers.push(`${peer.address}:${peer.port}`);
      },
      onFallback: () => {
        fallbackCount += 1;
      },
    });
    try {
      const offer = udp.offer;
      const key = Buffer.from(offer.sessionKey, "base64url");
      const tokenBytes = Buffer.from(offer.token, "utf8");
      const makePing = (seq: number): Buffer => {
        const header = Buffer.from([0x4f, 0x52, 0x42, 0x55, 1, 0, 0, 0]);
        const nonce = Buffer.alloc(12, seq & 0xff);
        const plain = Buffer.allocUnsafe(tokenBytes.length + 4);
        tokenBytes.copy(plain, 0);
        plain.writeUInt32BE(seq >>> 0, tokenBytes.length);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(header);
        const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
        return Buffer.concat([header, nonce, enc, cipher.getAuthTag()]);
      };

      // 1. Small 62B PING from blackholed IPv6 peer activates UDP
      udp.deliverVirtualDatagram(makePing(1), {
        address: "2409:8964:f09:a3::1",
        family: "IPv6",
        port: 37165,
        size: 62,
      });
      expect(udp.isActive).toBe(true);
      expect(activatedPeers).toEqual(["2409:8964:f09:a3::1:37165"]);

      // 2. Host sends media frame 1 while 62B PINGs keep arriving every 400ms, but 0 frame ACKs arrive
      expect(udp.sendMediaFrame(1, Buffer.from([0x4f, 0x52, 0x42, 0x44, 0, 1, 0, 0]), { keyframe: true })).toBe(true);
      nowMs += 800;
      udp.deliverVirtualDatagram(makePing(2), {
        address: "2409:8964:f09:a3::1",
        family: "IPv6",
        port: 37165,
        size: 62,
      });
      expect(udp.checkLiveness()).toBe(true);

      // 3. At +1600ms (>= 1500ms blackhole window), checkLiveness triggers fallback and penalizes the blackholed IPv6 peer!
      nowMs += 800;
      udp.deliverVirtualDatagram(makePing(3), {
        address: "2409:8964:f09:a3::1",
        family: "IPv6",
        port: 37165,
        size: 62,
      });
      expect(udp.checkLiveness()).toBe(false);
      expect(fallbackCount).toBe(1);
      expect(udp.isActive).toBe(false);

      // 4. Another 62B PING from the same blackholed IPv6 peer 220ms later MUST NOT re-activate UDP (no oscillation loop!)
      nowMs += 220;
      udp.deliverVirtualDatagram(makePing(4), {
        address: "2409:8964:f09:a3::1",
        family: "IPv6",
        port: 37165,
        size: 62,
      });
      expect(udp.isActive).toBe(false);
      expect(activatedPeers).toHaveLength(1);

      // 5. Meanwhile, a working IPv4 candidate nominates and activates immediately!
      nowMs += 50;
      udp.deliverVirtualDatagram(makePing(5), {
        address: "171.213.183.8",
        family: "IPv4",
        port: 26844,
        size: 62,
      });
      expect(udp.isActive).toBe(true);
      expect(activatedPeers).toEqual(["2409:8964:f09:a3::1:37165", "171.213.183.8:26844"]);
    } finally {
      udp.close();
    }
  });

  it("keeps both phones decoding smoothly when two phones control the same computer and one changes screen content (no seq-reset freeze, Math.min bottleneck pacing, and no ABR clobbering)", async () => {
    const helper = new MockDesktopHelperDriver();
    const sentMessages: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const sentBinaries: Array<{ deviceId: string; frame: Uint8Array }> = [];
    let clockMs = 50_000;
    const devicePaths = new Map<string, "lan" | "relay">([
      ["phone-1", "relay"],
      ["phone-2", "relay"],
    ]);

    const manager = new RemoteDesktopManager({
      helper,
      now: () => clockMs,
      udpOptions: {
        bindAddress: "127.0.0.1",
        enableIpv6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      sendMessage: (deviceId, message) => sentMessages.push({ deviceId, message }),
      publishBinary: (deviceId, frame) => {
        sentBinaries.push({ deviceId, frame });
        return true;
      },
      canSendBulk: () => true,
      getDevicePath: (deviceId) => devicePaths.get(deviceId) ?? "relay",
      getDeviceLabel: (deviceId) => deviceId,
    });

    // Simulates released Android/iOS RemoteDesktopDecoder (`frame.seq <= lastProcessedSeq` duplicate filter + H.264 GOP gap gate)
    class SimulatedMobileDecoder {
      lastProcessedSeq = -1;
      lastDecodedH264Seq = -1;
      waitingForKeyframe = true;
      decodedSeqs: number[] = [];

      ingest(frame: RemoteDesktopMediaFrame): { decoded: boolean; requestKeyframe: boolean } {
        if (frame.seq <= this.lastProcessedSeq) {
          return { decoded: false, requestKeyframe: false };
        }
        const prevSeq = this.lastProcessedSeq;
        this.lastProcessedSeq = frame.seq;
        const hasGap =
          (this.lastDecodedH264Seq >= 0 && frame.seq !== this.lastDecodedH264Seq + 1) ||
          (prevSeq >= 0 && frame.seq !== prevSeq + 1 && !frame.keyframe);
        if ((this.waitingForKeyframe || hasGap) && !frame.keyframe) {
          this.waitingForKeyframe = true;
          return { decoded: false, requestKeyframe: true };
        }
        this.waitingForKeyframe = false;
        this.lastDecodedH264Seq = frame.seq;
        this.decodedSeqs.push(frame.seq);
        return { decoded: true, requestKeyframe: false };
      }
    }

    const sock1 = createSocket("udp4");
    const sock2 = createSocket("udp4");
    const rx1: Buffer[] = [];
    const rx2: Buffer[] = [];
    sock1.on("message", (m) => rx1.push(Buffer.from(m)));
    sock2.on("message", (m) => rx2.push(Buffer.from(m)));
    await Promise.all([
      new Promise<void>((r) => sock1.bind(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => sock2.bind(0, "127.0.0.1", () => r())),
    ]);

    try {
      const dec1 = new SimulatedMobileDecoder();
      const dec2 = new SimulatedMobileDecoder();
      const reasm1 = new UdpMediaFrameReassembler();
      const reasm2 = new UdpMediaFrameReassembler();

      // 1. Phone 1 starts Remote Desktop and upgrades to UDP P2P (3840px @ 60fps / 32 Mbps)
      const sid1 = "orbis-desktop:multi-phone-1";
      await manager.handleDeviceMessage("phone-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "start-p1",
        sessionId: sid1,
        quality: "auto",
        controlEnabled: true,
      });
      expect(helper.startedStreams).toHaveLength(1);

      const offer1 = [...sentMessages]
        .reverse()
        .find((e) => e.deviceId === "phone-1" && e.message.type === "host.desktop.state" && e.message.udpOffer)?.message;
      const udpOffer1 = offer1?.type === "host.desktop.state" ? offer1.udpOffer! : undefined!;
      const cand1 = udpOffer1.candidates.find((c) => c.address === "127.0.0.1")!;
      sock1.send(encodeUdpHandshakePing(udpOffer1.sessionKey, udpOffer1.token, 1), cand1.port, cand1.address);
      await vi.waitFor(() =>
        expect(manager.getStatus().activeDevices.find((d) => d.deviceId === "phone-1")?.transportMode).toBe("udp_p2p"),
      );

      // Stream 40 frames (seq = 0..39) to Phone 1 before Phone 2 joins
      for (let seq = 0; seq < 40; seq += 1) {
        clockMs += 16;
        rx1.length = 0;
        helper.emitFrame({
          codec: "h264",
          keyframe: seq === 0,
          seq,
          timestampMs: clockMs,
          data: Uint8Array.from([0, 0, 0, 1, seq === 0 ? 0x65 : 0x41, seq & 0xff]),
        });
        await vi.waitFor(() => expect(rx1.filter((p) => p[4] === 3).length).toBeGreaterThan(0));
        for (const pkt of rx1.filter((p) => p[4] === 3)) {
          const full = reasm1.push(decodeUdpMediaChunk(pkt, udpOffer1.sessionKey));
          if (full) {
            const res = dec1.ingest(decodeRemoteDesktopMediaFrame(full));
            expect(res.decoded).toBe(true);
            await manager.handleDeviceMessage("phone-1", {
              type: "host.desktop.frame.ack",
              protocolVersion: PROTOCOL_VERSION,
              sessionId: sid1,
              lastSeq: seq,
              decodeMs: 5,
            });
          }
        }
      }
      expect(dec1.lastProcessedSeq).toBe(39);

      // 2. Phone 2 connects to the SAME computer on the same display!
      // Verify helper.startStream is NOT re-invoked (reuses active stream via configureStream + Math.min bottleneck pacing).
      const sid2 = "orbis-desktop:multi-phone-2";
      await manager.handleDeviceMessage("phone-2", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "start-p2",
        sessionId: sid2,
        quality: "auto",
        controlEnabled: true,
      });
      expect(helper.startedStreams).toHaveLength(1);
      // While Phone 2 is initially on Relay E2EE (before UDP hole-punch completes), shared encoder paces to Math.min (1600p/30fps/2500kbps)!
      expect(helper.configuredStreams.at(-1)).toMatchObject({
        maxDimension: 1600,
        maxFps: 30,
        bitrateKbps: 2_500,
        requestKeyframe: true,
      });

      // Even if a native helper ever reset its internal seq back to 0, RemoteDesktopManager normalizes outbound seq monotonically (40, 41...)!
      rx1.length = 0;
      sentBinaries.length = 0;
      clockMs += 16;
      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 0,
        timestampMs: clockMs,
        data: Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x01]),
      });
      await vi.waitFor(() => expect(rx1.filter((p) => p[4] === 3).length).toBeGreaterThan(0));
      for (const pkt of rx1.filter((p) => p[4] === 3)) {
        const full = reasm1.push(decodeUdpMediaChunk(pkt, udpOffer1.sessionKey));
        if (full) {
          const media1 = decodeRemoteDesktopMediaFrame(full);
          expect(media1.seq).toBe(40);
          expect(dec1.ingest(media1).decoded).toBe(true);
        }
      }
      const p2InitialBin = sentBinaries.find((b) => b.deviceId === "phone-2");
      expect(p2InitialBin).toBeDefined();
      const media2Init = decodeRemoteDesktopMediaFrame(decodeArtifactChunkFrame(p2InitialBin!.frame).data);
      expect(media2Init.seq).toBe(40);
      expect(dec2.ingest(media2Init).decoded).toBe(true);

      // 3. Phone 2 activates UDP P2P -> shared encoder upgrades to 3840px @ 60fps with dual-viewer 18 Mbps fan-out cap (<= 36 Mbps total Wi-Fi TX)
      const offer2 = [...sentMessages]
        .reverse()
        .find((e) => e.deviceId === "phone-2" && e.message.type === "host.desktop.state" && e.message.udpOffer)?.message;
      const udpOffer2 = offer2?.type === "host.desktop.state" ? offer2.udpOffer! : undefined!;
      const cand2 = udpOffer2.candidates.find((c) => c.address === "127.0.0.1")!;
      sock2.send(encodeUdpHandshakePing(udpOffer2.sessionKey, udpOffer2.token, 1), cand2.port, cand2.address);
      await vi.waitFor(() =>
        expect(manager.getStatus().activeDevices.find((d) => d.deviceId === "phone-2")?.transportMode).toBe("udp_p2p"),
      );
      expect(helper.configuredStreams.at(-1)).toMatchObject({
        maxDimension: 3840,
        maxFps: 60,
        bitrateKbps: 18_000,
        requestKeyframe: true,
      });

      // 4. Phone 2 injects input changing screen content -> large multi-chunk frames flow to BOTH phones and BOTH decode every frame without freezing!
      await manager.handleDeviceMessage("phone-2", {
        type: "host.desktop.input",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sid2,
        events: [{ kind: "mouse", action: "click", button: "left", normX: 420, normY: 360 }],
      });
      for (let rawSeq = 1; rawSeq <= 6; rawSeq += 1) {
        clockMs += 16;
        rx1.length = 0;
        rx2.length = 0;
        const payload = randomBytes(rawSeq === 1 ? 24 * 1160 : 6 * 1160);
        helper.emitFrame({
          codec: "h264",
          keyframe: rawSeq === 1,
          seq: rawSeq,
          timestampMs: clockMs,
          data: payload,
        });
        const expectedChunks = rawSeq === 1 ? 25 : 7;
        await vi.waitFor(() => {
          expect(rx1.filter((p) => p[4] === 3).length).toBe(expectedChunks);
          expect(rx2.filter((p) => p[4] === 3).length).toBe(expectedChunks);
        });
        for (const pkt of rx1.filter((p) => p[4] === 3)) {
          const full = reasm1.push(decodeUdpMediaChunk(pkt, udpOffer1.sessionKey));
          if (full) {
            const f1 = decodeRemoteDesktopMediaFrame(full);
            expect(dec1.ingest(f1).decoded).toBe(true);
            await manager.handleDeviceMessage("phone-1", {
              type: "host.desktop.frame.ack",
              protocolVersion: PROTOCOL_VERSION,
              sessionId: sid1,
              lastSeq: f1.seq,
              decodeMs: 6,
            });
          }
        }
        for (const pkt of rx2.filter((p) => p[4] === 3)) {
          const full = reasm2.push(decodeUdpMediaChunk(pkt, udpOffer2.sessionKey));
          if (full) {
            const f2 = decodeRemoteDesktopMediaFrame(full);
            expect(dec2.ingest(f2).decoded).toBe(true);
            await manager.handleDeviceMessage("phone-2", {
              type: "host.desktop.frame.ack",
              protocolVersion: PROTOCOL_VERSION,
              sessionId: sid2,
              lastSeq: f2.seq,
              decodeMs: 7,
            });
          }
        }
      }
      expect(dec1.lastDecodedH264Seq).toBe(46);
      expect(dec2.lastDecodedH264Seq).toBe(46);

      // 5. If Phone 1 experiences congestion (high decodeMs) and trims bitrate, Phone 2's fast ACKs MUST NOT clobber Phone 1's trimmed ceiling!
      clockMs += 1_200;
      await manager.handleDeviceMessage("phone-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sid1,
        lastSeq: 46,
        decodeMs: 85,
      });
      const trimmedBitrate = helper.configuredStreams.at(-1)!.bitrateKbps!;
      expect(trimmedBitrate).toBeLessThan(18_000);

      clockMs += 500;
      await manager.handleDeviceMessage("phone-2", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sid2,
        lastSeq: 46,
        decodeMs: 5,
      });
      expect(helper.configuredStreams.at(-1)!.bitrateKbps).toBe(trimmedBitrate);

      // 6. When Phone 1 disconnects, remaining Phone 2 automatically restores its full single-viewer 3840px @ 60fps / 32 Mbps ceiling!
      manager.handleDeviceDisconnected("phone-1");
      await vi.waitFor(() =>
        expect(helper.configuredStreams.at(-1)).toMatchObject({
          maxDimension: 3840,
          maxFps: 60,
          bitrateKbps: 32_000,
          requestKeyframe: true,
        }),
      );
    } finally {
      await manager.close();
      sock1.close();
      sock2.close();
    }
  });

  it("orders follow-up delta P-frames behind an in-flight E2EE rescue IDR so fast UDP P-frames never overtake the rescue IDR and trigger a duplicate-drop livelock", async () => {
    const helper = new MockDesktopHelperDriver();
    const sentMessages: RelayToDeviceMessage[] = [];
    const sentBinaries: Uint8Array[] = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: {
        bindAddress: "127.0.0.1",
        enableIpv6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      sendMessage: (_did, msg) => sentMessages.push(msg),
      publishBinary: (_did, frame) => {
        sentBinaries.push(frame);
        return true;
      },
      canSendBulk: () => true,
    });

    const mobileSock = createSocket("udp4");
    const mobileUdpMediaPackets: Buffer[] = [];
    mobileSock.on("message", (msg) => {
      if (msg[4] === 3) mobileUdpMediaPackets.push(Buffer.from(msg));
    });
    await new Promise<void>((r) => mobileSock.bind(0, "127.0.0.1", () => r()));

    try {
      const sessionId = "orbis-desktop:rescue-ordering";
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-rescue-ord",
        sessionId,
        quality: "auto",
        controlEnabled: false,
      });
      const offerMsg = [...sentMessages]
        .reverse()
        .find((m) => m.type === "host.desktop.state" && m.udpOffer !== undefined);
      const offer = offerMsg?.type === "host.desktop.state" ? offerMsg.udpOffer! : undefined!;
      const cand = offer.candidates.find((c) => c.address === "127.0.0.1")!;
      mobileSock.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), cand.port, cand.address);
      await vi.waitFor(() => expect(manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));

      // Trigger 2 consecutive PLIs so the next IDR uses lossless E2EE rescue
      for (const pliSeq of [10, 11]) {
        await manager.handleDeviceMessage("dev-1", {
          type: "host.desktop.frame.ack",
          protocolVersion: PROTOCOL_VERSION,
          sessionId,
          lastSeq: pliSeq,
          requestKeyframe: true,
        });
      }

      sentBinaries.length = 0;
      mobileUdpMediaPackets.length = 0;

      // Emit IDR seq=12 AND immediate 60fps follow-up P-frames seq=13, 14 BEFORE client ACKs seq=12 over TCP!
      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 12,
        timestampMs: 1_000,
        data: Uint8Array.from([0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 3]),
      });
      helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 13,
        timestampMs: 1_016,
        data: Uint8Array.from([0, 0, 0, 1, 0x41, 4]),
      });
      helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 14,
        timestampMs: 1_032,
        data: Uint8Array.from([0, 0, 0, 1, 0x41, 5]),
      });

      // Zero UDP media packets raced ahead of seq=12; all 3 frames stay strictly ordered [12, 13, 14] on E2EE!
      await new Promise((r) => setTimeout(r, 25));
      expect(mobileUdpMediaPackets).toHaveLength(0);
      expect(sentBinaries.map((b) => decodeRemoteDesktopMediaFrame(decodeArtifactChunkFrame(b).data).seq)).toEqual([
        12, 13, 14,
      ]);

      // Once client decodes and ACKs seq=14, 60fps P-frames immediately resume on UDP P2P!
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        lastSeq: 14,
        decodeMs: 6,
      });
      helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 15,
        timestampMs: 1_048,
        data: Uint8Array.from([0, 0, 0, 1, 0x41, 6]),
      });
      await vi.waitFor(() => expect(mobileUdpMediaPackets.length).toBe(1));
      expect(decodeUdpMediaChunk(mobileUdpMediaPackets[0]!, offer.sessionKey).frameSeq).toBe(15);
    } finally {
      await manager.close();
      mobileSock.close();
    }
  });

  it("omits baseline MT=1200 on unpadded CS4 PONGs during concurrent DPLPMTUD probing, deduplicates multi-round NACKs, and expires MTU blackhole cooldown", async () => {
    let nowMs = 10_000;
    const sentPongs: Buffer[] = [];
    const mtuUpdates: number[] = [];
    const peerSock = createSocket("udp4");
    peerSock.on("message", (msg) => {
      if (msg.length >= 8 && msg[4] === 2) {
        sentPongs.push(Buffer.from(msg));
      }
    });
    await new Promise<void>((resolve, reject) => {
      peerSock.once("error", reject);
      peerSock.bind(0, "127.0.0.1", () => resolve());
    });

    const udp = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      includeLoopbackCandidates: true,
      stunServers: false,
      natPmpGateway: false,
      peerMaxDatagramBytes: 1472,
      now: () => nowMs,
      onMtuUpdated: (mtu) => mtuUpdates.push(mtu),
    });

    try {
      const offer = udp.offer;
      const hostCand = offer.candidates.find((c) => c.address === "127.0.0.1")!;

      // 1. Bug #1 regression: Client fires 1360B padded DPLPMTUD probe (seq=1) AND 3 concurrent unpadded CS4 QoS PINGs (seq=2,3,4)
      // BEFORE client's MT=1360 confirmation PING arrives (simulating RTT >= 30ms).
      const probe1360 = encodeUdpHandshakePing(offer.sessionKey, offer.token, 1, {
        padToDatagramBytes: 1360,
      });
      peerSock.send(probe1360, hostCand.port, hostCand.address);
      for (const cs4Seq of [2, 3, 4]) {
        nowMs += 12;
        const cs4Ping = encodeUdpHandshakePing(offer.sessionKey, offer.token, cs4Seq);
        peerSock.send(cs4Ping, hostCand.port, hostCand.address);
      }

      await vi.waitFor(() => expect(sentPongs).toHaveLength(4));
      const pong1 = sentPongs.find((p) => decodeUdpHandshakePong(p, offer.sessionKey, offer.token).clientSeq === 1)!;
      expect(pong1.byteLength).toBe(1360);
      // Unpadded CS4 PONGs MUST NOT carry verifiedMaxDatagramBytes=1200 (which would lock down client probing & split-brain!)
      for (const cs4Seq of [2, 3, 4]) {
        const cs4Pong = sentPongs.find(
          (p) => decodeUdpHandshakePong(p, offer.sessionKey, offer.token).clientSeq === cs4Seq,
        )!;
        expect(decodeUdpHandshakePong(cs4Pong, offer.sessionKey, offer.token).verifiedMaxDatagramBytes).toBeUndefined();
      }

      // Client receives 1360B PONG and confirms MT=1360 -> both sides synchronize at 1360B cleanly!
      peerSock.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 5, { verifiedMaxDatagramBytes: 1360 }),
        hostCand.port,
        hostCand.address,
      );
      await vi.waitFor(() => expect(udp.effectiveMaxDatagramBytes).toBe(1360));

      // 2. Bug #2 regression: 4 repeated NACK retransmit rounds (30ms apart) for the SAME 4 lost Wi-Fi packets (16 total refs, 4 unique)
      // while frames keep advancing via noteFrameAck -> MUST NOT falsely step down to 1200B!
      const fourMissing = [
        { frameSeq: 100, chunkIndex: 2 },
        { frameSeq: 100, chunkIndex: 5 },
        { frameSeq: 100, chunkIndex: 8 },
        { frameSeq: 100, chunkIndex: 11 },
      ];
      for (let round = 0; round < 4; round += 1) {
        nowMs += 30;
        peerSock.send(encodeUdpChunkNack(offer.sessionKey, offer.token, fourMissing), hostCand.port, hostCand.address);
        await new Promise((r) => setTimeout(r, 8));
      }
      expect(udp.effectiveMaxDatagramBytes).toBe(1360);

      // Frame progress clears the deduplicated NACK set
      udp.sendMediaFrame(100, Buffer.from([0x4f, 0x52, 0x42, 0x44, 0, 1, 0, 0]), { keyframe: true });
      nowMs += 15;
      udp.noteFrameAck(100);
      expect(udp.effectiveMaxDatagramBytes).toBe(1360);

      // Genuine blackhole: 18 unique missing chunks with >= 200ms of zero media progress -> steps down to 1200B & notifies via PONG!
      nowMs += 220;
      const blackholeMissing = Array.from({ length: 18 }, (_, idx) => ({ frameSeq: 101, chunkIndex: idx }));
      peerSock.send(
        encodeUdpChunkNack(offer.sessionKey, offer.token, blackholeMissing),
        hostCand.port,
        hostCand.address,
      );
      await vi.waitFor(() => expect(udp.effectiveMaxDatagramBytes).toBe(1200));

      sentPongs.length = 0;
      peerSock.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 6, { verifiedMaxDatagramBytes: 1360 }),
        hostCand.port,
        hostCand.address,
      );
      await vi.waitFor(() =>
        expect(
          sentPongs.some((p) => decodeUdpHandshakePong(p, offer.sessionKey, offer.token).clientSeq === 6),
        ).toBe(true),
      );
      expect(udp.effectiveMaxDatagramBytes).toBe(1200);
      const stepDownPong = sentPongs.find(
        (p) => decodeUdpHandshakePong(p, offer.sessionKey, offer.token).clientSeq === 6,
      )!;
      expect(decodeUdpHandshakePong(stepDownPong, offer.sessionKey, offer.token).verifiedMaxDatagramBytes).toBe(1200);

      // After 60s blackhole cooldown expires, endpoint is allowed to re-verify extended MTU!
      nowMs += 61_000;
      sentPongs.length = 0;
      peerSock.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 7, { verifiedMaxDatagramBytes: 1360 }),
        hostCand.port,
        hostCand.address,
      );
      await vi.waitFor(() => expect(udp.effectiveMaxDatagramBytes).toBe(1360));
      await vi.waitFor(() =>
        expect(
          sentPongs.some((p) => decodeUdpHandshakePong(p, offer.sessionKey, offer.token).clientSeq === 7),
        ).toBe(true),
      );
      const recoveredPong = sentPongs.find(
        (p) => decodeUdpHandshakePong(p, offer.sessionKey, offer.token).clientSeq === 7,
      )!;
      expect(decodeUdpHandshakePong(recoveredPong, offer.sessionKey, offer.token).verifiedMaxDatagramBytes).toBeUndefined();
      expect(mtuUpdates).toEqual([1360, 1200, 1360]);
    } finally {
      peerSock.close();
      udp.close();
    }
  });

  it("paces multi-tile stillness bursts smoothly, preempts queued png_tile chunks on motion, ignores 1st-round tile NACKs for MTU blackhole, and self-heals lost or pre-seal-dropped tail frames before stillness", async () => {
    let nowMs = 20_000;
    let tailStallAlerts = 0;
    let fallbackCount = 0;
    const peerSock = createSocket("udp4");
    const rxMedia: Array<{ at: number; frameSeq: number; chunkIndex: number; chunkCount: number; len: number }> = [];
    await new Promise<void>((resolve, reject) => {
      peerSock.once("error", reject);
      peerSock.bind(0, "127.0.0.1", () => resolve());
    });
    const udp = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      includeLoopbackCandidates: true,
      stunServers: false,
      natPmpGateway: false,
      peerMaxDatagramBytes: 1472,
      now: () => nowMs,
      onUnackedTailStall: () => {
        tailStallAlerts += 1;
      },
      onFallback: () => {
        fallbackCount += 1;
      },
    });
    try {
      const offer = udp.offer;
      const hostCand = offer.candidates.find((c) => c.address === "127.0.0.1")!;
      peerSock.on("message", (msg) => {
        if (msg.length >= 28 && msg[4] === 3) {
          const decoded = decodeUdpMediaChunk(msg, offer.sessionKey);
          rxMedia.push({
            at: nowMs,
            frameSeq: decoded.frameSeq >>> 0,
            chunkIndex: decoded.chunkIndex,
            chunkCount: decoded.chunkCount,
            len: msg.length,
          });
        }
      });

      // Activate and upgrade DPLPMTUD to 1472B (1. padded 1472B probe -> 2. verifiedMaxDatagramBytes=1472 confirmation)
      peerSock.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 1, { padToDatagramBytes: 1472 }),
        hostCand.port,
        hostCand.address,
      );
      await new Promise((r) => setTimeout(r, 15));
      peerSock.send(
        encodeUdpHandshakePing(offer.sessionKey, offer.token, 2, { verifiedMaxDatagramBytes: 1472 }),
        hostCand.port,
        hostCand.address,
      );
      await vi.waitFor(() => expect(udp.effectiveMaxDatagramBytes).toBe(1472));

      // Send and ACK initial video frame 10 so `#lastUdpAckedSeq >= 0`
      expect(udp.sendMediaFrame(10, Buffer.from([0x4f, 0x52, 0x42, 0x44, 1, 1, 0, 1]), { keyframe: true })).toBe(true);
      await vi.waitFor(() => expect(rxMedia.some((m) => m.frameSeq === 10)).toBe(true));
      udp.noteFrameAck(10);
      rxMedia.length = 0;

      // 1. Stillness burst: 4 large png_tiles (~120KB each = ~84 chunks each on LAN threshold=48) arrive synchronously.
      // Tile 2..4 MUST NOT synchronously flush Tile 1..3 unpaced, and a live motion P-frame arriving immediately MUST
      // preempt unsent queued png_tile chunks instead of being blocked behind 280+ obsolete tile packets!
      nowMs += 250; // >= 200ms stillness
      for (let t = 1; t <= 4; t += 1) {
        const tileBuf = Buffer.alloc(120_000, t);
        tileBuf.set([0x4f, 0x52, 0x42, 0x44, 3, 0], 0);
        expect(udp.sendMediaFrame((REMOTE_DESKTOP_TILE_SEQ_FLAG | t) >>> 0, tileBuf, { trackAck: false })).toBe(true);
      }

      // Now simulate live mouse motion delta P-frame (seq = 11) arriving while Tiles 2..4 (~288 chunks) are queued in pacer:
      // seq = 11 must preempt queued tiles without flushing all ~336 tile chunks!
      const p11 = Buffer.from([0x4f, 0x52, 0x42, 0x44, 1, 0, 0x41, 0x99]);
      expect(udp.sendMediaFrame(11, p11, { keyframe: false })).toBe(true);
      await vi.waitFor(() => expect(rxMedia.some((m) => m.frameSeq === 11)).toBe(true));
      const sentTileChunksBeforeMotion = rxMedia.filter((m) => (m.frameSeq & REMOTE_DESKTOP_TILE_SEQ_FLAG) !== 0).length;
      // Only Tile 1's initial 48-chunk LAN burst (plus at most 1 pacer tick = <= 64 chunks) went on wire; ~288 queued tile chunks were preempted!
      expect(sentTileChunksBeforeMotion).toBeLessThanOrEqual(64);

      // First-round NACK of 16 oversized tile chunks during stillness MUST NOT falsely step down DPLPMTUD 1472B -> 1200B!
      const tile1Seq = (REMOTE_DESKTOP_TILE_SEQ_FLAG | 1) >>> 0;
      const round1TileNacks = Array.from({ length: 16 }, (_, idx) => ({ frameSeq: tile1Seq, chunkIndex: idx }));
      peerSock.send(encodeUdpChunkNack(offer.sessionKey, offer.token, round1TileNacks), hostCand.port, hostCand.address);
      await new Promise((r) => setTimeout(r, 15));
      expect(udp.effectiveMaxDatagramBytes).toBe(1472);

      // 2. Suppose a 60fps 220ms settling tail (`13` delta P-frames `seq = 11..23`, `>= 4` frames!) was lost right before stillness pause:
      // At +280ms while PINGs are alive, Host MUST keep 1472B DPLPMTUD intact (packets < 1200B!) and fire `onUnackedTailStall` to emit a recovery IDR!
      for (let s = 12; s <= 23; s += 1) {
        expect(udp.sendMediaFrame(s, Buffer.from([0x4f, 0x52, 0x42, 0x44, 1, 0, 0x41, s]), { keyframe: false })).toBe(true);
      }
      nowMs += 280;
      peerSock.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 3, { verifiedMaxDatagramBytes: 1472 }), hostCand.port, hostCand.address);
      await new Promise((r) => setTimeout(r, 10));
      expect(udp.checkLiveness()).toBe(true);
      expect(udp.effectiveMaxDatagramBytes).toBe(1472);
      expect(tailStallAlerts).toBe(1);
      expect(fallbackCount).toBe(0);
    } finally {
      peerSock.close();
      udp.close();
    }

    // 3. Pre-seal drop right before stillness inside the 180ms keyframe cooldown self-heals via deferred retry / png_tile wakeup!
    let clockMs = 10_000;
    let bulkRoom = true;
    const helper = new MockDesktopHelperDriver();
    const manager = new RemoteDesktopManager({
      helper,
      now: () => clockMs,
      udpOptions: false,
      sendMessage: () => {},
      publishBinary: () => bulkRoom,
      canSendBulk: () => bulkRoom,
      getDevicePath: () => "relay",
    });
    try {
      const sid = "orbis-desktop:stillness-preseal-heal";
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-ps-start",
        sessionId: sid,
        quality: "auto",
        controlEnabled: true,
        supportsLosslessTiles: true,
      });
      // Request a keyframe via PLI at t0 so `#lastKeyframeRequestedAtMs` is hot (< 180ms cooldown)
      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 1,
        timestampMs: 100,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 1]),
      });
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sid,
        lastSeq: 1,
        requestKeyframe: true,
      });
      const kfReqsAfterPli = helper.configuredStreams.filter((c) => c.requestKeyframe === true).length;

      // Deliver IDR seq=2 and ACK it at +40ms (still inside 180ms cooldown!)
      clockMs += 40;
      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 2,
        timestampMs: 140,
        data: Uint8Array.from([0, 0, 0, 1, 0x65, 2]),
      });
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sid,
        lastSeq: 2,
        decodeMs: 4,
      });

      // Block bulk lane briefly at +60ms so tail motion P-frame seq=3 is pre-seal dropped (`needsKeyframe = true`, `inFlightFrames = []`)!
      clockMs += 20;
      bulkRoom = false;
      helper.emitFrame({
        codec: "h264",
        keyframe: false,
        seq: 3,
        timestampMs: 160,
        data: Uint8Array.from([0, 0, 0, 1, 0x41, 3]),
      });
      bulkRoom = true;

      // Helper pauses H.264 for stillness and emits a png_tile at +120ms (still inside 180ms cooldown from t0 -> schedules deferred retry!)
      clockMs += 60;
      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      helper.emitFrame({
        codec: "png_tile",
        keyframe: false,
        width: 1600,
        height: 900,
        scalePercent: 100,
        seq: (REMOTE_DESKTOP_TILE_SEQ_FLAG | 1) >>> 0,
        timestampMs: 220,
        data: encodeRemoteDesktopLosslessTilePayload({
          baseVideoSeq: 3,
          tileX: 0,
          tileY: 0,
          tileW: 64,
          tileH: 64,
          pngData: pngBytes,
        }),
      });

      // Once cooldown expires, deferred retry MUST automatically request a recovery keyframe even with 0 further helper frames!
      clockMs += 120;
      await vi.waitFor(() =>
        expect(helper.configuredStreams.filter((c) => c.requestKeyframe === true).length).toBeGreaterThan(
          kfReqsAfterPli,
        ),
      );
    } finally {
      await manager.close();
    }
  });
});
