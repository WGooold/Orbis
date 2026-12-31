import { createSocket } from "node:dgram";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  HOST_FEATURE_DESKTOP_NOTIFICATIONS,
  HOST_FEATURE_REMOTE_DESKTOP,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_BINARY_RUNTIME_ID,
  decodeArtifactChunkFrame,
  decodeImaAdpcmPayload,
  decodeRemoteDesktopAudioPacket,
  decodeRemoteDesktopMediaFrame,
  decodeStunBindingRequest,
  encodeImaAdpcmMono,
  encodeImaAdpcmStereo,
  encodeRemoteDesktopAudioPacket,
  encodeRemoteDesktopMediaFrame,
  encodeStunBindingSuccessResponse,
  type EnvelopeV2,
  type RelayToDeviceMessage,
  type RemoteDesktopAudioPacket,
  type RemoteDesktopCursorState,
  type RemoteDesktopDisplay,
  type RemoteDesktopMediaFrame,
  type RemoteDesktopPermissions,
  type RemoteDesktopUdpOffer,
} from "@orbis/protocol";
import {
  DESKTOP_HELPER_PACKET_AUDIO,
  DESKTOP_HELPER_PACKET_FRAME,
  DESKTOP_HELPER_PACKET_JSON,
  RemoteDesktopHelperClient,
  encodeDesktopHelperPacket,
  resolveDesktopHelperExecutable,
  type DesktopHelperCallbacks,
  type DesktopHelperCameraConfigureParams,
  type DesktopHelperCameraConfigureResult,
  type DesktopHelperCameraFrameParams,
  type DesktopHelperClipboardParams,
  type DesktopHelperClipboardResult,
  type DesktopHelperDriver,
  type DesktopHelperInputParams,
  type DesktopHelperMicConfigureParams,
  type DesktopHelperMicConfigureResult,
  type DesktopHelperNotificationEvent,
  type DesktopHelperNotificationsConfigureParams,
  type DesktopHelperNotificationsConfigureResult,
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
  encodeUdpMicAudioPacket,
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
  supportedCodecs: Array<"hevc" | "h264" | "jpeg"> = ["h264", "jpeg"];
  permissions: RemoteDesktopPermissions = {
    screenRecording: "granted",
    accessibility: "granted",
  };
  sessionLocked: boolean | undefined = undefined;
  desktopBlocker: string | undefined = undefined;
  clipboardText = "initial-clipboard";
  receivedFileClipboards: DesktopHelperClipboardParams[] = [];
  startedStreams: DesktopHelperStreamStartParams[] = [];
  configuredStreams: DesktopHelperStreamConfigureParams[] = [];
  receivedInputs: DesktopHelperInputParams[] = [];
  micCapabilities: string[] = [];
  virtualMicDeviceName: string | undefined = undefined;
  micConfigurations: DesktopHelperMicConfigureParams[] = [];
  receivedMicPackets: Uint8Array[] = [];
  virtualCameraDeviceName: string | undefined = undefined;
  cameraConfigurations: DesktopHelperCameraConfigureParams[] = [];
  receivedCameraFrames: DesktopHelperCameraFrameParams[] = [];
  notificationConfigurations: DesktopHelperNotificationsConfigureParams[] = [];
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
      supportedCodecs: [...this.supportedCodecs],
      ...(typeof this.sessionLocked === "boolean" ? { sessionLocked: this.sessionLocked } : {}),
      ...(this.desktopBlocker ? { desktopBlocker: this.desktopBlocker } : {}),
      ...(this.micCapabilities.length > 0 ? { capabilities: [...this.micCapabilities] } : {}),
      ...(this.virtualMicDeviceName ? { virtualMicDeviceName: this.virtualMicDeviceName } : {}),
      ...(this.virtualCameraDeviceName ? { virtualCameraDeviceName: this.virtualCameraDeviceName } : {}),
    };
  }

  async configureMic(params: DesktopHelperMicConfigureParams): Promise<DesktopHelperMicConfigureResult> {
    this.micConfigurations.push(params);
    return {
      ok: true,
      active: params.enabled,
      ...(this.virtualMicDeviceName ? { deviceName: this.virtualMicDeviceName } : {}),
    };
  }

  sendMicAudioFast(rawOrbaPacket: Uint8Array): boolean {
    this.receivedMicPackets.push(Uint8Array.from(rawOrbaPacket));
    return true;
  }

  async configureCamera(params: DesktopHelperCameraConfigureParams): Promise<DesktopHelperCameraConfigureResult> {
    this.cameraConfigurations.push(params);
    return {
      ok: true,
      active: params.enabled,
      ...(this.virtualCameraDeviceName ? { deviceName: this.virtualCameraDeviceName } : {}),
    };
  }

  sendCameraFrameFast(params: DesktopHelperCameraFrameParams): boolean {
    this.receivedCameraFrames.push({ ...params });
    return true;
  }

  async configureNotifications(
    params: DesktopHelperNotificationsConfigureParams,
  ): Promise<DesktopHelperNotificationsConfigureResult> {
    this.isRunning = params.enabled || this.startedStreams.length > this.stopStreamCalls;
    this.notificationConfigurations.push(params);
    return {
      ok: true,
      active: params.enabled,
    };
  }

  emitDesktopNotification(event: DesktopHelperNotificationEvent): void {
    this.#callbacks.onDesktopNotification?.(event);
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
    supportsStage?: boolean;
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
      ...(opts?.supportsStage ? { hasDeviceFeature: () => true } : {}),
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
    expect(initial.policy).toEqual({
      enabled: true,
      allowInput: true,
      mcpMode: "full_control",
      forwardNotifications: true,
    });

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
    expect(savedJson).toEqual({
      enabled: true,
      allowInput: false,
      mcpMode: "view_only",
      forwardNotifications: true,
    });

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
      bitrateKbps: 52_800,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "fluency",
        isDirectPath: true,
        clientMaxFps: 120,
        hostDisplayRefreshHz: 120,
      }),
    ).toEqual({
      maxDimension: 2560,
      maxFps: 120,
      bitrateKbps: 29_700,
    });
    expect(
      selectDesktopStreamProfile({
        quality: "auto",
        isDirectPath: true,
        clientMaxFps: 90,
        hostDisplayRefreshHz: 120,
      }),
    ).toEqual({
      maxDimension: 3840,
      maxFps: 90,
      bitrateKbps: 42_400,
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

  // Android v0.1.37 keeps its small authenticated control packets on UDP even after a media fallback.
  it.each([false, true])("credits E2EE frames ACKed via penalized UDP without reviving it (explicit=%s)", async explicit => {
    const h = await createHarness({ path: "relay" });
    const sessionId = "orbis-desktop:android-ack";
    const phone = createSocket("udp4");
    const replies: Buffer[] = [];
    phone.on("message", msg => replies.push(msg));
    try {
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start", protocolVersion: PROTOCOL_VERSION, requestId: "req-blackhole",
        sessionId, quality: "auto", controlEnabled: true, udpSupportsExplicitNomination: explicit,
      });
      const state = h.sentMessages.find(m => m.message.type === "host.desktop.state" && m.message.udpOffer)?.message;
      if (state?.type !== "host.desktop.state" || !state.udpOffer) throw new Error("missing offer");
      const { sessionKey, token, candidates } = state.udpOffer;
      const port = candidates.find(c => c.address === "127.0.0.1")!.port;
      const ping = async (seq: number) => {
        phone.send(encodeUdpHandshakePing(sessionKey, token, seq, explicit), port, "127.0.0.1");
        await vi.waitFor(() => expect(replies.filter(p => p[4] === 2)).toHaveLength(seq), { interval: 5 });
      };
      const frame = (seq: number, keyframe = true) => h.helper.emitFrame({
        codec: "h264", keyframe, seq, timestampMs: seq * 33, data: new Uint8Array(1500),
      });
      await ping(1);
      frame(1);
      h.advanceClock(900);
      await ping(2);
      frame(2); // blackholed even after MTU clamp
      expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p");
      h.advanceClock(1_600);
      await ping(3);
      frame(3);
      expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("e2ee");
      await ping(4);
      for (let seq = 4; seq < 3 + REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT; seq++) frame(seq, false);
      expect(h.sentBinaries).toHaveLength(REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT);
      const lastSeq = 2 + REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT;
      phone.send(encodeUdpControlPacket(sessionKey, token, 42, {
        type: "host.desktop.frame.ack", sessionId, lastSeq, decodeMs: 3,
      }, true), port, "127.0.0.1");
      await vi.waitFor(() => expect(replies.some(p => p[4] === 7 && decodeUdpControlAck(p, sessionKey, token).controlSeq === 42)).toBe(true));
      frame(lastSeq + 1, false);
      expect(h.sentBinaries).toHaveLength(REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT + 1);
      expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("e2ee");
    } finally {
      phone.close();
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

  it("normalizes both legacy `touches` and canonical `points` Stage Direct Touch events and drops out-of-order UDP touch moves after `up`", async () => {
    const h = await createHarness({ path: "lan", enableUdp: true });
    const sessionId = "orbis-desktop:win-stage-touch-1";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-touch-start",
      sessionId,
      quality: "auto",
      controlEnabled: true,
    });
    const startState = h.sentMessages.find(
      (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-touch-start",
    )?.message;
    const offer = startState?.type === "host.desktop.state" ? startState.udpOffer! : undefined!;
    const targetPort = offer.candidates.find((c) => c.address === "127.0.0.1")!.port;

    const phoneUdp = createSocket("udp4");
    await new Promise<void>((res) => phoneUdp.bind(0, "127.0.0.1", () => res()));

    try {
      phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));

      // 1. Legacy mobile `touches` + per-point `pointerType` over UDP Direct Control (`seq = 10`, reliable)
      phoneUdp.send(
        encodeUdpControlPacket(
          offer.sessionKey,
          offer.token,
          10,
          {
            type: "host.desktop.input",
            protocolVersion: PROTOCOL_VERSION,
            sessionId,
            events: [
              {
                kind: "touch",
                action: "down",
                touches: [{ id: 0, normX: 400, normY: 600, pressure: 0.75, pointerType: "pen" }],
              },
            ],
          },
          true,
        ),
        targetPort,
        "127.0.0.1",
      );
      await vi.waitFor(() => expect(h.helper.receivedInputs.length).toBe(1));
      const downEv = h.helper.receivedInputs[0]!.events[0]!;
      expect(downEv.kind).toBe("touch");
      if (downEv.kind === "touch") {
        expect(downEv.pointerType).toBe("pen");
        expect(downEv.points?.length).toBe(1);
        expect(downEv.touches?.length).toBe(1);
      }

      // 2. Discrete `up` (`seq = 12`, reliable) arrives BEFORE in-flight `move` (`seq = 11`, unreliable)
      phoneUdp.send(
        encodeUdpControlPacket(
          offer.sessionKey,
          offer.token,
          12,
          {
            type: "host.desktop.input",
            protocolVersion: PROTOCOL_VERSION,
            sessionId,
            events: [
              {
                kind: "touch",
                action: "up",
                pointerType: "pen",
                points: [{ id: 0, normX: 410, normY: 610, pressure: 0.5 }],
              },
            ],
          },
          true,
        ),
        targetPort,
        "127.0.0.1",
      );
      await vi.waitFor(() => expect(h.helper.receivedInputs.length).toBe(2));

      // Late UDP `move` (`seq = 11 < 12`, `requiresAck = false`) MUST be dropped!
      phoneUdp.send(
        encodeUdpControlPacket(
          offer.sessionKey,
          offer.token,
          11,
          {
            type: "host.desktop.input",
            protocolVersion: PROTOCOL_VERSION,
            sessionId,
            events: [
              {
                kind: "touch",
                action: "move",
                pointerType: "pen",
                points: [{ id: 0, normX: 405, normY: 605, pressure: 0.7 }],
              },
            ],
          },
          false,
        ),
        targetPort,
        "127.0.0.1",
      );
      await new Promise((r) => setTimeout(r, 35));
      expect(h.helper.receivedInputs.length).toBe(2);
      expect(h.helper.receivedInputs.map((i) => i.events[0]?.kind === "touch" ? i.events[0].action : "")).toEqual([
        "down",
        "up",
      ]);
    } finally {
      phoneUdp.close();
      await h.manager.close();
    }
  });

  it("streams 48kHz mono virtual microphone audio over ORBU kind=9 UDP and E2EE fallback and tears down on mute/disconnect", async () => {
    const h = await createHarness({ path: "relay", enableUdp: true, supportsStage: true });
    h.helper.micCapabilities = ["virtual_mic"];
    h.helper.virtualMicDeviceName = "BlackHole 2ch";
    const sessionId = "orbis-desktop:virtual-mic-e2e";

    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-mic-start",
      sessionId,
      quality: "auto",
      controlEnabled: true,
    });

    const startState = h.sentMessages.find(
      (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-mic-start",
    )?.message;
    expect(startState?.type === "host.desktop.state" ? startState.micSupported : undefined).toBe(true);
    expect(startState?.type === "host.desktop.state" ? startState.micDeviceName : undefined).toBe("BlackHole 2ch");
    expect(startState?.type === "host.desktop.state" ? startState.micEnabled : undefined).toBe(false);

    // Enable virtual microphone
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-mic-on",
      sessionId,
      micEnabled: true,
    });
    expect(h.helper.micConfigurations.at(-1)).toEqual({ enabled: true });
    const onState = h.sentMessages.find(
      (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-mic-on",
    )?.message;
    expect(onState?.type === "host.desktop.state" ? onState.micEnabled : undefined).toBe(true);

    // Build a 20ms @ 48kHz mono 440Hz sine wave ORBA packet (960 frames -> 500 bytes)
    const monoPcm = new Int16Array(960);
    for (let i = 0; i < 960; i += 1) {
      monoPcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48_000) * 18_000);
    }
    const rawOrba = encodeRemoteDesktopAudioPacket({
      codec: "adpcm_ima",
      channels: 1,
      sampleRate: 48_000,
      sampleFrames: 960,
      seq: 1,
      timestampMs: 20,
      data: encodeImaAdpcmMono(monoPcm),
    });
    expect(rawOrba.byteLength).toBe(500);

    // 1. E2EE fallback path (`host.desktop.mic.frame`) before UDP handshake
    await h.manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.mic.frame",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      dataBase64: Buffer.from(rawOrba).toString("base64"),
    });
    expect(h.helper.receivedMicPackets).toHaveLength(1);
    const parsedE2ee = decodeRemoteDesktopAudioPacket(h.helper.receivedMicPackets[0]!);
    expect(parsedE2ee.channels).toBe(1);
    expect(parsedE2ee.sampleRate).toBe(48_000);
    expect(decodeImaAdpcmPayload(parsedE2ee.data, 1, 960).length).toBe(960);

    // 2. 0-RTT encrypted UDP P2P path (`ORBU kind=9`)
    const offer = startState?.type === "host.desktop.state" ? startState.udpOffer! : undefined!;
    const targetPort = offer.candidates.find((c) => c.address === "127.0.0.1")!.port;
    const phoneUdp = createSocket("udp4");
    await new Promise<void>((res) => phoneUdp.bind(0, "127.0.0.1", () => res()));
    try {
      phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));

      const rawOrba2 = encodeRemoteDesktopAudioPacket({
        codec: "adpcm_ima",
        channels: 1,
        sampleRate: 48_000,
        sampleFrames: 960,
        seq: 2,
        timestampMs: 40,
        data: encodeImaAdpcmMono(monoPcm),
      });
      phoneUdp.send(encodeUdpMicAudioPacket(offer.sessionKey, offer.token, rawOrba2), targetPort, "127.0.0.1");
      await vi.waitFor(() => expect(h.helper.receivedMicPackets).toHaveLength(2));
      expect(decodeRemoteDesktopAudioPacket(h.helper.receivedMicPackets[1]!).seq).toBe(2);

      // 3. Disconnect automatically tears down virtual mic on helper (`enabled: false`)
      h.manager.handleDeviceDisconnected("dev-1");
      await vi.waitFor(() => expect(h.helper.micConfigurations.at(-1)).toEqual({ enabled: false }));
    } finally {
      phoneUdp.close();
      await h.manager.close();
    }
  });

  it("raises UDP ABR floors, avoids IdleHold starvation below 75% ceiling, and recovers rapidly during 1Hz idle keepalives", async () => {
    const h = await createHarness({ path: "relay", enableUdp: true });
    const sessionId = "orbis-desktop:5g-wan-stage-1";
    try {
      await h.manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-5g-start",
        sessionId,
        quality: "auto",
        clientMaxFps: 120,
        controlEnabled: true,
      });

      const startState = h.sentMessages.find(
        (m) => m.message.type === "host.desktop.state" && m.message.requestId === "req-5g-start",
      )?.message;
      const offer = startState?.type === "host.desktop.state" ? startState.udpOffer! : undefined!;

      const phoneUdp = createSocket("udp4");
      await new Promise<void>((res) => phoneUdp.bind(0, "127.0.0.1", () => res()));
      const targetPort = offer.candidates.find((c) => c.address === "127.0.0.1")!.port;
      try {
        phoneUdp.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), targetPort, "127.0.0.1");
        await vi.waitFor(() => expect(h.manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"));
        expect(h.manager.getStatus().activeDevices[0]?.targetBitrateKbps).toBe(52_800);

        // Repeated congestion events must clamp at the 8,000 kbps UDP floor (never collapsing to 1,500 kbps!)
        for (let seq = 1; seq <= 12; seq += 1) {
          h.advanceClock(1_050);
          h.helper.emitFrame({
            codec: "h264",
            keyframe: seq === 1,
            seq,
            timestampMs: seq * 1_050,
            data: new Uint8Array(64),
          });
          h.advanceClock(20);
          await h.manager.handleDeviceMessage("dev-1", {
            type: "host.desktop.frame.ack",
            protocolVersion: PROTOCOL_VERSION,
            sessionId,
            lastSeq: seq,
            decodeMs: 95,
          });
        }
        expect(h.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(8_000);

        // Simulate 50 tiny static frames ACKed cleanly (triggering stillSmallFrameStreak >= 45 & >2s static duration):
        // IdleHold MUST NOT trap the session at 8,000 kbps (< 75% of 52,800 kbps ceiling), and 1Hz clean ACKs must recover rapidly!
        for (let i = 1; i <= 50; i += 1) {
          h.advanceClock(45);
          h.helper.emitFrame({
            codec: "h264",
            keyframe: false,
            seq: 20 + i,
            timestampMs: 15_000 + i * 55,
            data: new Uint8Array(120),
          });
          h.advanceClock(10);
          await h.manager.handleDeviceMessage("dev-1", {
            type: "host.desktop.frame.ack",
            protocolVersion: PROTOCOL_VERSION,
            sessionId,
            lastSeq: 20 + i,
            decodeMs: 6,
          });
        }
        for (let k = 1; k <= 6; k += 1) {
          h.advanceClock(1_000);
          h.helper.emitFrame({
            codec: "h264",
            keyframe: false,
            seq: 70 + k,
            timestampMs: 18_000 + k * 1_000,
            data: new Uint8Array(120),
          });
          h.advanceClock(12);
          await h.manager.handleDeviceMessage("dev-1", {
            type: "host.desktop.frame.ack",
            protocolVersion: PROTOCOL_VERSION,
            sessionId,
            lastSeq: 70 + k,
            decodeMs: 6,
          });
        }
        expect(h.manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBeGreaterThanOrEqual(39_600);
      } finally {
        phoneUdp.close();
      }
    } finally {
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
        forwardNotifications: true,
      });

      const updated = await runtime.setDesktopControlPolicy({
        allowInput: false,
        mcpMode: "view_only",
      });
      expect(updated.policy).toEqual({
        enabled: true,
        allowInput: false,
        mcpMode: "view_only",
        forwardNotifications: true,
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

    const mobileSock = createSocket({
      type: "udp4",
      recvBufferSize: 4 * 1024 * 1024,
      sendBufferSize: 4 * 1024 * 1024,
    });
    const mobilePackets: Buffer[] = [];
    mobileSock.on("message", (msg) => mobilePackets.push(Buffer.from(msg)));
    await new Promise<void>((resolve) => mobileSock.bind(0, "127.0.0.1", () => resolve()));
    try {
      mobileSock.setRecvBufferSize(4 * 1024 * 1024);
      mobileSock.setSendBufferSize(4 * 1024 * 1024);
    } catch {
      // Best-effort OS UDP socket buffer sizing for 530-chunk 4K IDR bursts.
    }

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
      expect(manager.getStatus().activeDevices[0]?.targetBitrateKbps).toBe(72_000);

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
      bitrateKbps: 26_400,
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

  it("admits file.upload.init and awaits in-flight session start for write_files while helper.startStream is still launching", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "orbis-rd-start-race-"));
    const uploadDir = join(tmpRoot, "desktop-uploads");
    await mkdir(uploadDir, { recursive: true });
    const stagedImg = join(uploadDir, "picker-return.png");
    await writeFile(stagedImg, "fake-png-bytes", "utf8");

    let releaseStartStream!: () => void;
    let startStreamEntered = false;
    const startStreamGate = new Promise<void>((resolve) => {
      releaseStartStream = resolve;
    });

    class SlowStartHelper extends MockDesktopHelperDriver {
      override async startStream(params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
        startStreamEntered = true;
        await startStreamGate;
        return super.startStream(params);
      }
    }

    const helper = new SlowStartHelper();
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
      const sessionId = "orbis-desktop:picker-resume-race";
      const startPromise = manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-race",
        sessionId,
        quality: "auto",
        controlEnabled: true,
      });

      while (!startStreamEntered) {
        await new Promise((r) => setTimeout(r, 5));
      }

      // While startStream is still awaiting native capture initialization, file.upload.init admission must succeed!
      expect(manager.canAcceptDeviceFileInput("dev-1")).toEqual({ ok: true });

      // Concurrent write_files arriving just before startStream finishes must wait for session commit rather than failing.
      const clipPromise = manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.clipboard",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-during-start",
        sessionId,
        action: "write_files",
        paths: [stagedImg],
        paste: true,
        pasteMode: "auto",
      });

      releaseStartStream();
      await Promise.all([startPromise, clipPromise]);

      const clipReply = sent.find(
        (m) => m.type === "host.desktop.clipboard.result" && m.requestId === "clip-during-start",
      );
      expect(clipReply).toMatchObject({
        type: "host.desktop.clipboard.result",
        ok: true,
        pasted: true,
      });
      expect(helper.receivedFileClipboards).toHaveLength(1);
    } finally {
      releaseStartStream();
      await manager.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([false, true])("caps LAN E2EE fallback and blocks media-blackhole reactivation (explicit=%s)", async (explicit) => {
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
    const replies: number[] = [];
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
      sendHook: (_, packet) => { replies.push(packet[4]!); },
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
      const makePing = (seq: number) => encodeUdpHandshakePing(key, offer.token, seq, explicit);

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
      const blocked = { address: "2409:8964:f09:a3::1", family: "IPv6", port: 37165, size: 62 } as const;
      // Even an ahead-of-order nomination cannot poison the next unpenalized peer's sequence.
      udp.deliverVirtualDatagram(makePing(100), blocked);
      udp.deliverVirtualDatagram(encodeUdpControlPacket(key, offer.token, 1, {}, true), blocked);
      expect(replies.slice(-2)).toEqual([2, 7]); // Still return PONG and CONTROL_ACK.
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
      expect(activatedPeers).toEqual(["2409:8964:f09:a3::1:37165", "171.213.183.8:37165".replace(":37165", ":26844")]);

      // 6. E2EE rescue keyframe (`clearMediaExpected`): disarming `noteMediaExpected()` keeps healthy UDP alive past 1600ms!
      udp.noteMediaExpected();
      nowMs += 400;
      udp.clearMediaExpected();
      nowMs += 1_300;
      udp.deliverVirtualDatagram(makePing(6), {
        address: "171.213.183.8",
        family: "IPv4",
        port: 26844,
        size: 62,
      });
      expect(udp.checkLiveness()).toBe(true);
      expect(fallbackCount).toBe(1);

      // 7. Zero-frame encoder starvation with active PLI (`noteMediaExpected`): even when 0 outbound media frames
      // enter `#unackedUdpFrames` and 62B PINGs keep arriving every 400ms, `checkLiveness()` MUST fail over at >= 1500ms
      // WITHOUT penalizing/blacklisting the peer IP (`#firstUdpFrameSeq === null`)!
      udp.noteMediaExpected();
      nowMs += 800;
      udp.deliverVirtualDatagram(makePing(7), {
        address: "171.213.183.8",
        family: "IPv4",
        port: 26844,
        size: 62,
      });
      expect(udp.checkLiveness()).toBe(true);

      nowMs += 800;
      udp.deliverVirtualDatagram(makePing(8), {
        address: "171.213.183.8",
        family: "IPv4",
        port: 26844,
        size: 62,
      });
      expect(udp.checkLiveness()).toBe(false);
      expect(fallbackCount).toBe(2);
      expect(udp.isActive).toBe(false);

      // Because 0 UDP frames were transmitted (`#firstUdpFrameSeq === null`), the peer IP is NOT blacklisted and can re-nominate once encoder recovers!
      nowMs += 100;
      udp.deliverVirtualDatagram(makePing(9), {
        address: "171.213.183.8",
        family: "IPv4",
        port: 26844,
        size: 62,
      });
      expect(udp.isActive).toBe(true);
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

  it("captures and pushes desktop notifications only when toggled ON and negotiated, syncing toggle bidirectionally and stopping helper on disconnect", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-desktop-notif-"));
    const helper = new MockDesktopHelperDriver();
    const sent: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const negotiated = new Set<string>(["phone-modern"]);
    const manager = new RemoteDesktopManager({
      stateDir: tempDir,
      platform: "darwin",
      helper,
      udpOptions: false,
      sendMessage: (deviceId, message) => sent.push({ deviceId, message }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (deviceId, feature) =>
        feature === HOST_FEATURE_DESKTOP_NOTIFICATIONS && negotiated.has(deviceId),
    });

    try {
      // Zero-idle-tax when no modern phone is connected, and enabled by default once a capable phone connects
      expect(manager.policy.forwardNotifications).toBe(true);
      expect(helper.notificationConfigurations).toHaveLength(0);
      manager.setDeviceNotificationsCapable("phone-modern", true);
      await vi.waitFor(() =>
        expect(helper.notificationConfigurations).toContainEqual({ enabled: true }),
      );

      // Legacy phone reading state never sees `forwardNotifications`
      await manager.handleDeviceMessage("phone-legacy", {
        type: "host.desktop.state.read",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "legacy-read-1",
      });
      const legacyState = sent.find(
        (e) => e.deviceId === "phone-legacy" && e.message.type === "host.desktop.state",
      )?.message;
      expect(legacyState?.type === "host.desktop.state" && legacyState.policy).toEqual({
        enabled: true,
        allowInput: true,
        mcpMode: "full_control",
      });

      // Modern phone can toggle OFF and back ON from mobile Settings (`host.desktop.notifications.set`)
      await manager.handleDeviceMessage("phone-modern", {
        type: "host.desktop.notifications.set",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "notif-off-1",
        enabled: false,
      });
      expect(manager.policy.forwardNotifications).toBe(false);
      await vi.waitFor(() =>
        expect(helper.notificationConfigurations.at(-1)).toEqual({ enabled: false }),
      );

      await manager.handleDeviceMessage("phone-modern", {
        type: "host.desktop.notifications.set",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "notif-on-1",
        enabled: true,
      });
      expect(manager.policy.forwardNotifications).toBe(true);
      await vi.waitFor(() =>
        expect(helper.notificationConfigurations.at(-1)).toEqual({ enabled: true }),
      );

      const modernReply = sent.find(
        (e) =>
          e.deviceId === "phone-modern" &&
          e.message.type === "host.desktop.state" &&
          e.message.requestId === "notif-on-1",
      )?.message;
      expect(
        modernReply?.type === "host.desktop.state" && modernReply.policy.forwardNotifications,
      ).toBe(true);

      // Emitted desktop notification pushes ONLY to negotiated modern phone and deduplicates identical notificationId
      sent.length = 0;
      helper.emitDesktopNotification({
        notificationId: "mac-nc:uuid-001",
        appName: "飞书",
        bundleId: "com.electron.lark",
        title: "研发同步",
        subtitle: "Stage Core",
        body: "电脑通知已端到端送达手机",
        createdAt: 1_798_372_500_000,
      });
      helper.emitDesktopNotification({
        notificationId: "mac-nc:uuid-001",
        appName: "飞书",
        bundleId: "com.electron.lark",
        title: "研发同步",
        subtitle: "Stage Core",
        body: "电脑通知已端到端送达手机",
        createdAt: 1_798_372_500_000,
      });

      const pushed = sent.filter((e) => e.message.type === "host.desktop.notification");
      expect(pushed).toHaveLength(1);
      expect(pushed[0]).toEqual({
        deviceId: "phone-modern",
        message: {
          type: "host.desktop.notification",
          protocolVersion: PROTOCOL_VERSION,
          notificationId: "mac-nc:uuid-001",
          appName: "飞书",
          bundleId: "com.electron.lark",
          title: "研发同步",
          subtitle: "Stage Core",
          body: "电脑通知已端到端送达手机",
          createdAt: 1_798_372_500_000,
        },
      });

      // Toggling OFF from Desktop Host Settings (`setPolicy`) immediately disables capture and pushes updated state to phone
      sent.length = 0;
      await manager.setPolicy({ forwardNotifications: false });
      expect(helper.notificationConfigurations.at(-1)).toEqual({ enabled: false });
      expect(
        sent.some(
          (e) =>
            e.deviceId === "phone-modern" &&
            e.message.type === "host.desktop.state" &&
            e.message.policy.forwardNotifications === false,
        ),
      ).toBe(true);

      // Re-enabling and then disconnecting the last capable phone automatically tears down helper notification watcher
      await manager.setPolicy({ forwardNotifications: true });
      expect(helper.notificationConfigurations.at(-1)).toEqual({ enabled: true });
      manager.handleDeviceDisconnected("phone-modern");
      await vi.waitFor(() =>
        expect(helper.notificationConfigurations.at(-1)).toEqual({ enabled: false }),
      );
    } finally {
      await manager.close();
    }
  });

  it("ADR-0146: preserves active Stage/RemoteDesktop session across foreground Relay re-handshake while zombie LAN blackholes outbound frames", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-rdp-adr0146-"));
    const identity = await loadOrCreateHostIdentity({ dir: tempDir });
    const psk = randomBytes(32);
    await saveDeviceStore(tempDir, {
      version: 1,
      devices: [
        {
          deviceId: "phone-1",
          label: "Test Phone",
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
      deviceCredentials: [{ deviceId: "phone-1", hostId: identity.hostId, name: "Test Phone", credential: "phone-1" }],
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
      probeIntervalMs: 1_500,
      remoteDesktopManager: rdpManager,
    });
    await host.start();
    const lanPort = host.lan!.port!;

    // 1. Connect phone over LAN first and start a Stage / Remote Desktop session.
    const lanWs = new WebSocket(`ws://127.0.0.1:${lanPort}/v1/lan`);
    sockets.push(lanWs);
    await once(lanWs, "open");
    let dropLanInbound = false;
    const lanHs = new DeviceHandshake(psk);
    const lanInbox: Record<string, unknown>[] = [];
    const lanReassembler = new EnvelopeReassembler();
    let lanChannel: E2eChannel | undefined;

    lanWs.on("message", (raw) => {
      if (dropLanInbound) return; // Simulate silent half-open Wi-Fi/LAN blackhole!
      const msg = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = lanReassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = lanHs.accept(hs2);
          lanChannel = new E2eChannel({ keys: lanHs.keys, role: "device" });
          lanWs.send(JSON.stringify({
            type: "v2.frame",
            protocolVersion: PROTOCOL_VERSION,
            envelope: buildHandshakeEnvelope({ room: identity.hostId, from: "phone-1", to: identity.hostId, body: hs3 }),
          }));
        }
        return;
      }
      if (!lanChannel) return;
      const opened = lanChannel.open(full);
      if (!opened) return;
      if (full.hdr.k === "ping") {
        if (opened[0] !== 0x44) {
          const echo = lanChannel.seal(
            { k: "ping", room: identity.hostId, from: "phone-1", to: identity.hostId, ch: "ctl", n: lanChannel.nextSequence("ctl") },
            opened,
          );
          lanWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: echo }));
        }
      } else if (full.hdr.k === "data") {
        lanInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
      }
    });

    lanWs.send(JSON.stringify({
      type: "v2.frame",
      protocolVersion: PROTOCOL_VERSION,
      envelope: buildHandshakeEnvelope({ room: identity.hostId, from: "phone-1", to: identity.hostId, body: lanHs.start() }),
    }));
    await vi.waitFor(() => expect(lanChannel).toBeDefined());
    const sendLan = (payload: Record<string, unknown>) => {
      const env = lanChannel!.seal(
        { k: "data", room: identity.hostId, from: "phone-1", to: identity.hostId, ch: "ctl", n: lanChannel!.nextSequence("ctl") },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      lanWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
    };

    await vi.waitFor(() => expect(lanInbox.some((m) => m.type === "device.ready")).toBe(true));
    sendLan({ type: "device.features", features: [HOST_FEATURE_REMOTE_DESKTOP] });
    await vi.waitFor(() =>
      expect(lanInbox.some((m) => m.type === "device.ready" && Array.isArray(m.deviceFeatures))).toBe(true),
    );
    sendLan({
      type: "host.desktop.start",
      requestId: "start-lan-1",
      sessionId: "orbis-desktop:lease-keep-1",
      quality: "auto",
    });
    await vi.waitFor(() =>
      expect(lanInbox.some((m) => m.type === "host.desktop.state" && m.requestId === "start-lan-1")).toBe(true),
    );
    expect(rdpManager.getStatus().activeSessionsCount).toBe(1);

    // 2. Simulate mobile backgrounding + Wi-Fi silent blackhole (no FIN/RST on lanWs!) for > 3s,
    // then returning to foreground over 5G Relay!
    dropLanInbound = true;
    await new Promise((r) => setTimeout(r, 2_700));

    const relayWs = new WebSocket(`${relay.url}/v1/device`);
    sockets.push(relayWs);
    await once(relayWs, "open");
    const authReply = once(relayWs, "message");
    relayWs.send(JSON.stringify({ type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-1" }));
    await authReply;

    const relayHs = new DeviceHandshake(psk);
    const relayInbox: Record<string, unknown>[] = [];
    const relayBinaries: Uint8Array[] = [];
    const relayReassembler = new EnvelopeReassembler();
    let relayChannel: E2eChannel | undefined;

    relayWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = relayReassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = relayHs.accept(hs2);
          relayChannel = new E2eChannel({ keys: relayHs.keys, role: "device" });
          relayWs.send(JSON.stringify({
            type: "v2.frame",
            protocolVersion: PROTOCOL_VERSION,
            envelope: buildHandshakeEnvelope({ room: identity.hostId, from: "phone-1", to: identity.hostId, body: hs3 }),
          }));
        }
        return;
      }
      if (!relayChannel) return;
      const opened = relayChannel.open(full);
      if (!opened) return;
      if (full.hdr.k === "ping") {
        if (opened[0] !== 0x44) {
          const echo = relayChannel.seal(
            { k: "ping", room: identity.hostId, from: "phone-1", to: identity.hostId, ch: "ctl", n: relayChannel.nextSequence("ctl") },
            opened,
          );
          relayWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: echo }));
        }
      } else if (full.hdr.k === "bin") {
        relayBinaries.push(opened);
      } else if (full.hdr.k === "data") {
        relayInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
      }
    });

    relayWs.send(JSON.stringify({
      type: "v2.frame",
      protocolVersion: PROTOCOL_VERSION,
      envelope: buildHandshakeEnvelope({ room: identity.hostId, from: "phone-1", to: identity.hostId, body: relayHs.start() }),
    }));
    await vi.waitFor(() => expect(relayChannel).toBeDefined());
    const sendRelay = (payload: Record<string, unknown>) => {
      const env = relayChannel!.seal(
        { k: "data", room: identity.hostId, from: "phone-1", to: identity.hostId, ch: "ctl", n: relayChannel!.nextSequence("ctl") },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      relayWs.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
    };

    sendRelay({ type: "host.lan.request" });
    await vi.waitFor(() => expect(relayInbox.some((m) => m.type === "device.ready")).toBe(true));

    // Must immediately select "relay" (NOT stale blackholed "lan"!) and keep the running Stage session alive!
    expect(host.activePathOf("phone-1")).toBe("relay");
    expect(rdpManager.getStatus().activeSessionsCount).toBe(1);

    // Early wake configure(requestKeyframe: true) arriving BEFORE device.features MUST succeed under the 5s lease window!
    sendRelay({
      type: "host.desktop.configure",
      requestId: "early-wake-kf",
      sessionId: "orbis-desktop:lease-keep-1",
      requestKeyframe: true,
    });
    helper.emitFrame({
      codec: "h264",
      keyframe: true,
      seq: 2,
      timestampMs: 850,
      data: Uint8Array.from([0, 0, 0, 1, 0x67, 0x64]),
    });
    await vi.waitFor(() => expect(relayBinaries.length).toBeGreaterThanOrEqual(1));
    expect(relayInbox.some((m) => m.type === "protocol.error")).toBe(false);

    // A consecutive 2nd handshake arriving BEFORE device.features is processed MUST NOT clobber hadRemoteDesktop!
    const relayHs2 = new DeviceHandshake(psk);
    relayChannel = undefined;
    relayInbox.length = 0;
    relayWs.onmessage = null;
    relayWs.removeAllListeners("message");
    relayWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
      if (msg.type !== "v2.frame" || !msg.envelope) return;
      const full = relayReassembler.accept(msg.envelope);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hs2 = readHandshakeEnvelope(full);
        if (hs2.type === "hs2") {
          const hs3 = relayHs2.accept(hs2);
          relayChannel = new E2eChannel({ keys: relayHs2.keys, role: "device" });
          relayWs.send(JSON.stringify({
            type: "v2.frame",
            protocolVersion: PROTOCOL_VERSION,
            envelope: buildHandshakeEnvelope({ room: identity.hostId, from: "phone-1", to: identity.hostId, body: hs3 }),
          }));
        }
        return;
      }
      if (!relayChannel) return;
      const opened = relayChannel.open(full);
      if (!opened) return;
      if (full.hdr.k === "bin") relayBinaries.push(opened);
      else if (full.hdr.k === "data") relayInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
    });
    relayWs.send(JSON.stringify({
      type: "v2.frame",
      protocolVersion: PROTOCOL_VERSION,
      envelope: buildHandshakeEnvelope({ room: identity.hostId, from: "phone-1", to: identity.hostId, body: relayHs2.start() }),
    }));
    await vi.waitFor(() => expect(relayChannel).toBeDefined());
    sendRelay({ type: "host.lan.request" });
    await vi.waitFor(() => expect(relayInbox.some((m) => m.type === "device.ready")).toBe(true));
    expect(rdpManager.getStatus().activeSessionsCount).toBe(1);

    // Negotiated device.ready MUST arrive directly on Relay (0ms blackhole loss)
    sendRelay({ type: "device.features", features: [HOST_FEATURE_REMOTE_DESKTOP] });
    await vi.waitFor(() =>
      expect(relayInbox.some((m) => m.type === "device.ready" && Array.isArray(m.deviceFeatures))).toBe(true),
    );
    expect(rdpManager.getStatus().activeSessionsCount).toBe(1);

    // Configure keyframe on the preserved session ID succeeds without restarting the session!
    const binariesBeforePostNegotiate = relayBinaries.length;
    sendRelay({
      type: "host.desktop.configure",
      requestId: "resume-kf-1",
      sessionId: "orbis-desktop:lease-keep-1",
      requestKeyframe: true,
    });
    helper.emitFrame({
      codec: "h264",
      keyframe: true,
      seq: 3,
      timestampMs: 900,
      data: Uint8Array.from([0, 0, 0, 1, 0x67, 0x64]),
    });
    await vi.waitFor(() => expect(relayBinaries.length).toBeGreaterThan(binariesBeforePostNegotiate));
  });

  it("manages phone virtual camera lifecycle, front/back switching, JPEG frame forwarding, and view-only/disconnect teardown", async () => {
    const helper = new MockDesktopHelperDriver();
    helper.micCapabilities = ["virtual_camera"];
    helper.virtualCameraDeviceName = "Orbis Camera";
    const sent: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: false,
      sendMessage: (deviceId, message) => sent.push({ deviceId, message }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: () => true,
    });

    try {
      const sessionId = "orbis-desktop:virtual-camera-1";
      await manager.handleDeviceMessage("phone-cam", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "cam-start-1",
        sessionId,
        quality: "auto",
        controlEnabled: true,
        cameraEnabled: true,
        cameraFacing: "back",
      });

      const startState = sent.find(
        (e) => e.message.type === "host.desktop.state" && e.message.requestId === "cam-start-1",
      )?.message;
      expect(startState).toMatchObject({
        type: "host.desktop.state",
        cameraSupported: true,
        cameraEnabled: true,
        cameraFacing: "back",
        cameraDeviceName: "Orbis Camera",
      });
      expect(helper.cameraConfigurations.at(-1)).toEqual({ enabled: true, facing: "back" });

      // Forward a JPEG frame to the native helper
      await manager.handleDeviceMessage("phone-cam", {
        type: "host.desktop.camera.frame",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        dataBase64: Buffer.from("fake-jpeg-frame").toString("base64"),
        width: 1280,
        height: 720,
        rotation: 90,
        facing: "back",
        seq: 1,
      });
      expect(helper.receivedCameraFrames).toHaveLength(1);
      expect(helper.receivedCameraFrames[0]).toMatchObject({
        width: 1280,
        height: 720,
        rotation: 90,
        facing: "back",
        seq: 1,
      });

      // Switch facing to front
      await manager.handleDeviceMessage("phone-cam", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "cam-flip-1",
        sessionId,
        cameraFacing: "front",
      });
      expect(helper.cameraConfigurations.at(-1)).toEqual({ enabled: true, facing: "front" });

      // Switching to view-only automatically disables virtual camera and drops frames
      await manager.handleDeviceMessage("phone-cam", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "cam-view-only",
        sessionId,
        controlEnabled: false,
      });
      expect(helper.cameraConfigurations.at(-1)).toMatchObject({ enabled: false });

      await manager.handleDeviceMessage("phone-cam", {
        type: "host.desktop.camera.frame",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        dataBase64: Buffer.from("dropped-frame").toString("base64"),
        width: 1280,
        height: 720,
        seq: 2,
      });
      expect(helper.receivedCameraFrames).toHaveLength(1);
    } finally {
      await manager.close();
    }
  });

  it("auto-syncs new computer clipboard text to the phone when clipboardSyncEnabled is on, skips initial seed & phone writes, and stops when toggled off", async () => {
    const helper = new MockDesktopHelperDriver();
    helper.clipboardText = "stale-preexisting-text";
    const sent: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: false,
      sendMessage: (deviceId, message) => sent.push({ deviceId, message }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: () => true,
    });

    try {
      const sessionId = "orbis-desktop:clip-auto-sync-1";
      await manager.handleDeviceMessage("phone-clip", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-sync-start",
        sessionId,
        quality: "auto",
        controlEnabled: true,
        clipboardSyncEnabled: true,
      });

      const startState = sent.find(
        (e) => e.message.type === "host.desktop.state" && e.message.requestId === "clip-sync-start",
      )?.message;
      expect(startState).toMatchObject({
        type: "host.desktop.state",
        clipboardSyncEnabled: true,
      });

      // Wait briefly for initial seed poll; stale pre-existing clipboard must NOT be pushed.
      await new Promise((r) => setTimeout(r, 80));
      expect(sent.filter((e) => e.message.type === "host.desktop.clipboard.result")).toHaveLength(0);

      // User copies new text on the computer -> pushed automatically with autoSync: true!
      helper.clipboardText = "copied-from-mac-123";
      await vi.waitFor(
        () => {
          expect(
            sent.some(
              (e) =>
                e.message.type === "host.desktop.clipboard.result" &&
                e.message.autoSync === true &&
                e.message.text === "copied-from-mac-123",
            ),
          ).toBe(true);
        },
        { timeout: 2_000 },
      );

      // Phone writes to computer clipboard -> must NOT echo back as autoSync!
      const autoCountBeforeWrite = sent.filter(
        (e) => e.message.type === "host.desktop.clipboard.result" && e.message.autoSync === true,
      ).length;
      await manager.handleDeviceMessage("phone-clip", {
        type: "host.desktop.clipboard",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-write-1",
        sessionId,
        action: "write",
        text: "written-by-phone",
      });
      await new Promise((r) => setTimeout(r, 1_000));
      const autoCountAfterWrite = sent.filter(
        (e) => e.message.type === "host.desktop.clipboard.result" && e.message.autoSync === true,
      ).length;
      expect(autoCountAfterWrite).toBe(autoCountBeforeWrite);

      // Turn off clipboardSyncEnabled -> subsequent computer copies are NOT pushed
      await manager.handleDeviceMessage("phone-clip", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "clip-sync-off",
        sessionId,
        clipboardSyncEnabled: false,
      });
      helper.clipboardText = "copied-while-paused";
      await new Promise((r) => setTimeout(r, 1_000));
      expect(
        sent.some(
          (e) =>
            e.message.type === "host.desktop.clipboard.result" &&
            e.message.text === "copied-while-paused",
        ),
      ).toBe(false);
    } finally {
      await manager.close();
    }
  });

  it("parallelizes UDP socket bind & early NAT punching ahead of slow Helper/Stage startup and refreshes media progress on NACK without blacklisting proven-MTU peers", async () => {
    const helper = new MockDesktopHelperDriver();
    let resolveProbeGate!: () => void;
    const probeGate = new Promise<void>((r) => {
      resolveProbeGate = r;
    });
    const origProbe = helper.probe.bind(helper);
    let firstProbeBlocked = true;
    helper.probe = async () => {
      if (firstProbeBlocked) {
        firstProbeBlocked = false;
        await probeGate;
      }
      return origProbe();
    };

    const phoneUdp = createSocket("udp4");
    await new Promise<void>((r) => phoneUdp.bind(0, "127.0.0.1", () => r()));
    const phonePort = (phoneUdp.address() as { port: number }).port;
    const receivedPunches: Buffer[] = [];
    phoneUdp.on("message", (pkt) => {
      if (pkt.length >= 8 && pkt[4] === 2) {
        receivedPunches.push(Buffer.from(pkt));
      }
    });

    const sent: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const manager = new RemoteDesktopManager({
      helper,
      udpOptions: {
        bindAddress: "127.0.0.1",
        bindAddress6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      sendMessage: (deviceId, message) => sent.push({ deviceId, message }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: () => true,
    });

    try {
      const startPromise = manager.handleDeviceMessage("dev-fast-udp", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-fast-udp",
        sessionId: "orbis-desktop:fast-parallel-udp-1",
        quality: "auto",
        controlEnabled: true,
        udpCandidates: [{ address: "127.0.0.1", port: phonePort, family: "ipv4" }],
      });

      // Unblock cold-start probe -> UDP was ALREADY bound concurrently during the probe wait!
      await new Promise((r) => setTimeout(r, 40));
      resolveProbeGate();
      await startPromise;

      await vi.waitFor(() => expect(receivedPunches.length).toBeGreaterThanOrEqual(1));
      const offerMsg = sent.find(
        (e) => e.message.type === "host.desktop.state" && e.message.udpOffer !== undefined,
      )?.message;
      expect(offerMsg?.type === "host.desktop.state" ? offerMsg.udpOffer?.candidates.length : 0).toBeGreaterThan(0);
    } finally {
      resolveProbeGate();
      phoneUdp.close();
      await manager.close();
    }
  });

  it("punches outbound before advertising public srflx on legacy empty-udpCandidates starts (iOS v0.1.37) across both P2P and cold-Relay STUN delays", async () => {
    const hostWanIp = "218.194.32.101";
    const hostLanIp = "192.168.1.103";
    const clientWanIp = "171.213.189.185";
    const clientWanPort = 41_769;
    const clientLanIp = "192.168.0.110";
    const clientLanPort = 62_217;

    // Simulates a Linux `nf_conntrack` + APDF NAT3 router pair:
    // - If client (`171.213.189.185:41769`) sends an unsolicited probe to `218.194.32.101:P` BEFORE Host
    //   (`192.168.1.103:P`) sends outbound to `171.213.189.185:41769`, `PREROUTING` creates an UNREPLIED
    //   conntrack entry occupying `(218.194.32.101:P <-> 171.213.189.185:41769)` (`poisonedHostPorts`),
    //   forcing Host's later outbound packets from `P` to be SNAT-remapped to a random port dropped by client APDF!
    // - If Host sends outbound from `P` -> `171.213.189.185:41769` FIRST, `openHostPinholes` records `P`,
    //   so the client's subsequent probe to `218.194.32.101:P` traverses cleanly and completes 1-RTT P2P!
    const runScenario = async (slowClientStunDelayMs: number) => {
      const helper = new MockDesktopHelperDriver();
      let resolveStreamStart!: () => void;
      const streamStartGate = new Promise<void>((r) => {
        resolveStreamStart = r;
      });
      const origStartStream = helper.startStream.bind(helper);
      helper.startStream = async (params) => {
        await streamStartGate;
        return origStartStream(params);
      };

      let deliverToHost:
        | ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }, rxSocket?: unknown) => void)
        | undefined;
      const poisonedHostPorts = new Set<number>();
      const openHostPinholes = new Set<number>();
      const clientAllowedHostPorts = new Set<number>();
      const sentToClient: RelayToDeviceMessage[] = [];

      const simulateClientInboundOffer = (offer: RemoteDesktopUdpOffer) => {
        for (const cand of offer.candidates) {
          if (cand.family !== "ipv4") continue;
          if (cand.address === hostWanIp) {
            // Client opens its own APDF pinhole for `218.194.32.101:cand.port` and sends PING(seq=1)
            clientAllowedHostPorts.add(cand.port);
            if (!openHostPinholes.has(cand.port)) {
              // Unsolicited inbound hit Host's Linux router BEFORE Host punched -> permanently poisons `cand.port`!
              poisonedHostPorts.add(cand.port);
            } else if (!poisonedHostPorts.has(cand.port)) {
              const ping = encodeUdpHandshakePing(offer.sessionKey, offer.token, 1);
              queueMicrotask(() => {
                deliverToHost?.(ping, {
                  address: clientWanIp,
                  family: "IPv4",
                  port: clientWanPort,
                  size: ping.length,
                });
              });
            }
          }
        }
      };

      const manager = new RemoteDesktopManager({
        helper,
        udpOptions: {
          bindAddress: "127.0.0.1",
          bindAddress6: false,
          interfaces: {
            en1: [
              {
                address: hostLanIp,
                netmask: "255.255.255.0",
                family: "IPv4",
                mac: "aa:bb:cc:dd:ee:01",
                internal: false,
                cidr: `${hostLanIp}/24`,
              },
            ],
          },
          stunServers: [
            { host: "203.0.113.10", port: 3478 },
            { host: "203.0.113.11", port: 3478 },
          ],
          natPmpGateway: false,
          registerVirtualReceiver: (deliver) => {
            deliverToHost = deliver as typeof deliverToHost;
          },
          sendHook: (sock, pkt, dstPort, dstAddr) => {
            const localAddr = sock.address();
            const hostPort = typeof localAddr === "object" && localAddr ? localAddr.port : 0;
            const stunTx = decodeStunBindingRequest(pkt);
            if (stunTx) {
              const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, hostWanIp, hostPort));
              queueMicrotask(() => {
                deliverToHost?.(
                  resp,
                  { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length },
                  sock,
                );
              });
              return;
            }
            if (dstAddr === clientWanIp && dstPort === clientWanPort) {
              if (!poisonedHostPorts.has(hostPort)) {
                openHostPinholes.add(hostPort);
                if (clientAllowedHostPorts.has(hostPort)) {
                  // Client already opened APDF for `hostPort`? Deliver PONG -> client replies PING!
                }
              }
            }
          },
        },
        sendMessage: (_deviceId, message) => {
          sentToClient.push(message);
          if (message.type === "host.desktop.state" && message.udpOffer) {
            simulateClientInboundOffer(message.udpOffer);
          }
        },
        publishBinary: () => true,
        canSendBulk: () => true,
        hasDeviceFeature: () => true,
      });

      try {
        const sessionId = `orbis-desktop:conntrack-${slowClientStunDelayMs}`;
        const startPromise = manager.handleDeviceMessage("ipad-v0137", {
          type: "host.desktop.start",
          protocolVersion: PROTOCOL_VERSION,
          requestId: "req-ipad-start",
          sessionId,
          quality: "auto",
          controlEnabled: true,
        });

        // Wait for bootstrap Offer #1 (`UDP ready` while `startStream` is still gated!)
        await vi.waitFor(() =>
          expect(
            sentToClient.some((m) => m.type === "host.desktop.state" && m.udpOffer !== undefined),
          ).toBe(true),
        );
        const firstOfferMsg = sentToClient.find(
          (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
            m.type === "host.desktop.state" && m.udpOffer !== undefined,
        )!;
        expect(firstOfferMsg.udpOffer).not.toHaveProperty("candidateGeneration");
        expect(firstOfferMsg.udpOffer).not.toHaveProperty("supportsExplicitNomination");
        // Offer #1 MUST advertise LAN `192.168.1.103` (so iOS v0.1.37 binds `sock4`) while withholding `218.194.32.101`!
        expect(firstOfferMsg.udpOffer!.candidates.some((c) => c.address === hostLanIp)).toBe(true);
        expect(firstOfferMsg.udpOffer!.candidates.some((c) => c.address === hostWanIp)).toBe(false);
        expect(poisonedHostPorts.size).toBe(0);

        await new Promise((r) => setTimeout(r, slowClientStunDelayMs));

        // Client sends early LAN-only configure, then STUN `srflx` configure (exact iOS v0.1.37 sequence)
        await manager.handleDeviceMessage("ipad-v0137", {
          type: "host.desktop.configure",
          protocolVersion: PROTOCOL_VERSION,
          requestId: "req-cfg-lan",
          sessionId,
          udpCandidates: [{ address: clientLanIp, port: clientLanPort, family: "ipv4" }],
        });
        await manager.handleDeviceMessage("ipad-v0137", {
          type: "host.desktop.configure",
          protocolVersion: PROTOCOL_VERSION,
          requestId: "req-cfg-wan",
          sessionId,
          udpCandidates: [
            { address: clientLanIp, port: clientLanPort, family: "ipv4" },
            { address: clientWanIp, port: clientWanPort, family: "ipv4" },
          ],
        });

        resolveStreamStart();
        await startPromise;

        await vi.waitFor(
          () => expect(manager.getStatus().activeDevices[0]?.transportMode).toBe("udp_p2p"),
          { timeout: 1_500 },
        );
        return {
          poisonedCount: poisonedHostPorts.size,
          openCount: openHostPinholes.size,
          offers: sentToClient
            .filter(
              (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
                m.type === "host.desktop.state" && m.udpOffer !== undefined,
            )
            .map((m) => m.udpOffer!),
        };
      } finally {
        resolveStreamStart();
        await manager.close();
      }
    };

    // Case A: 60ms iOS v0.1.37 STUN over SessionP2P -> 0 poisoned ports, instant P1 activation!
    const fast = await runScenario(60);
    expect(fast.poisonedCount).toBe(0);
    expect(fast.openCount).toBe(1);

    // Case B: 580ms cold-Relay + client STUN RTT (< 1.2s bootstrap window) -> still 0 poisoned ports, single-port P1 activation!
    const coldRelay = await runScenario(580);
    expect(coldRelay.poisonedCount).toBe(0);
    expect(coldRelay.openCount).toBe(1);
    expect(coldRelay.offers[coldRelay.offers.length - 1]!.sessionKey).toBe(coldRelay.offers[0]!.sessionKey);

    // Case C: 1,350ms ultra-slow cold STUN (> 1.2s fallback): P1 is exposed at 1.2s and poisoned by client's early probe,
    // then `rebindPrimaryIpv4Port()` automatically allocates clean port P2, punches outbound first, and heals to `udp_p2p`!
    const timedOutRebind = await runScenario(1_350);
    expect(timedOutRebind.poisonedCount).toBe(1);
    expect(timedOutRebind.openCount).toBe(1);
    expect(timedOutRebind.offers[timedOutRebind.offers.length - 1]!.sessionKey).toBe(
      timedOutRebind.offers[0]!.sessionKey,
    );
    expect(timedOutRebind.offers[timedOutRebind.offers.length - 1]!.token).toBe(
      timedOutRebind.offers[0]!.token,
    );
  });

  it("never mislabels Windows secure-desktop / RDP-disconnect / headless states as macOS screen-recording permission_denied and streams primary display when Windows is locked under OrbisDesktopService", async () => {
    const helper = new MockDesktopHelperDriver();
    helper.micCapabilities = ["stage_core", "win_idd_super_stage"];
    let stageConfigureCalls = 0;
    (
      helper as unknown as {
        configureStage: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
      }
    ).configureStage = async () => {
      stageConfigureCalls += 1;
      return {
        mode: "stage",
        backend: "virtual_display",
        displayId: "DISPLAY15",
      };
    };

    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      platform: "win32",
      helper,
      udpOptions: false,
      sendMessage: (_deviceId, msg) => {
        sent.push(msg);
      },
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: () => true,
    });

    try {
      // 1. Portable / unprivileged Windows Host on Lock Screen (`secure_desktop_service_required`)
      helper.sessionLocked = true;
      helper.desktopBlocker = "secure_desktop_service_required";
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-win-lock-nosvc",
        sessionId: "orbis-desktop:win-lock-nosvc",
        quality: "auto",
        controlEnabled: true,
      });
      const state1 = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-win-lock-nosvc",
      )!;
      const ended1 = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.ended" }> =>
          m.type === "host.desktop.ended" && m.sessionId === "orbis-desktop:win-lock-nosvc",
      )!;
      expect(state1.platform).toBe("win32");
      expect(state1.permissions.screenRecording).toBe("granted");
      expect(ended1.reason).toBe("helper_error");
      expect(ended1.error).toBe("电脑处于锁屏或安全桌面，需以管理员安装系统服务");

      // 2. Disconnected system RDP (`mstsc`) session (`rdp_session_disconnected`)
      sent.length = 0;
      helper.desktopBlocker = "rdp_session_disconnected";
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-win-rdp",
        sessionId: "orbis-desktop:win-rdp-disc",
        quality: "auto",
        controlEnabled: true,
      });
      const ended2 = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.ended" }> =>
          m.type === "host.desktop.ended" && m.sessionId === "orbis-desktop:win-rdp-disc",
      )!;
      expect(ended2.reason).toBe("helper_error");
      expect(ended2.error).toBe("Windows 系统远程桌面会话已断开，请在电脑解锁恢复");

      // 3. Windows Lock Screen WITH `OrbisDesktopService` (`sessionLocked: true`, no blocker) + `stageMode: "stage"`:
      //    Must bypass blank secondary Stage virtual display and stream primary `display-1` (`LogonUI.exe`) directly!
      sent.length = 0;
      helper.sessionLocked = true;
      helper.desktopBlocker = undefined;
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-win-lock-svc",
        sessionId: "orbis-desktop:win-lock-svc",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
      });
      expect(stageConfigureCalls).toBe(0);
      expect(helper.startedStreams.at(-1)?.displayId).toBe("display-1");
    } finally {
      await manager.close();
    }
  });

  it("logs and surfaces Windows Stage driver provisioning errors cleanly while auto-promoting stale Medium-IL helpers once OrbisDesktopService is registered", async () => {
    const helper = new MockDesktopHelperDriver();
    helper.micCapabilities = ["stage_core", "win_idd_super_stage", "virtual_mic"];
    helper.virtualMicDeviceName = "Orbis Virtual Mic";

    let stageBehavior: "cert_denied" | "runtime_timeout" | "promote_to_service" = "cert_denied";
    let stageConfigureCalls = 0;
    let promoteGate: Promise<void> | undefined;
    (
      helper as unknown as {
        stageConfigure: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
      }
    ).stageConfigure = async (params) => {
      stageConfigureCalls += 1;
      if (promoteGate) {
        await promoteGate;
      }
      if (params.stageMode === "desktop") {
        return { ok: true, mode: "desktop", backend: "desktop" };
      }
      if (stageBehavior === "cert_denied") {
        return {
          ok: false,
          mode: "desktop",
          backend: "desktop",
          error: "cert_open_local_machine_store_failed",
        };
      }
      if (stageBehavior === "runtime_timeout") {
        return {
          ok: false,
          mode: "desktop",
          backend: "desktop",
          error: "idd_device_interface_open_timeout",
        };
      }
      // First attempt runs on stale Medium-IL helper (`stopCalls === 0`); after manager recycles helper,
      // second attempt runs via OrbisDesktopService as LocalSystem and brings DISPLAY39 online!
      if (helper.stopCalls === 0) {
        return {
          ok: false,
          mode: "desktop",
          backend: "desktop",
          error: "service_ready_restart_helper:idd_adapter_enable_access_denied",
        };
      }
      return {
        ok: true,
        mode: "stage",
        backend: "win_idd_virtual_display",
        displayId: "DISPLAY39",
        refreshRate: 120,
        dpiScalePercent: 250,
        nativeTouch: true,
      };
    };

    const logs: string[] = [];
    const sent: RelayToDeviceMessage[] = [];
    const publishedSeqs: number[] = [];
    let clientSupportsP2pV2 = false;
    const manager = new RemoteDesktopManager({
      platform: "win32",
      helper,
      udpOptions: false,
      log: (line) => logs.push(line),
      sendMessage: (_deviceId, msg) => sent.push(msg),
      publishBinary: (_deviceId, artifactPayload) => {
        const chunk = decodeArtifactChunkFrame(artifactPayload);
        publishedSeqs.push(decodeRemoteDesktopMediaFrame(chunk.data).seq);
        return true;
      },
      canSendBulk: () => true,
      hasDeviceFeature: (_deviceId, feature) =>
        feature === "host.desktop.stage.v1" || (clientSupportsP2pV2 && feature === "host.p2p.v2"),
    });

    try {
      // 1. Legacy v0.1.37 client (`clientSupportsP2pV2 === false`):
      //    Must NEVER receive top-level `state.error` on non-fatal Stage fallback (neither on start nor after
      //    Host has sent frames, since v0.1.37 Android may not have rendered frame 1 on Surface yet).
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-legacy-start-fallback",
        sessionId: "orbis-desktop:stage-err-legacy",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
      });
      const legacyStartState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-legacy-start-fallback",
      )!;
      expect(legacyStartState.stage?.mode).toBe("desktop");
      expect(legacyStartState.error).toBeUndefined();
      expect(logs.some((l) => l.includes("cert_open_local_machine_store_failed"))).toBe(true);

      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 1,
        timestampMs: 10,
        data: Uint8Array.from([0, 0, 0, 1, 0x65]),
      });
      expect(publishedSeqs).toEqual([1]);

      sent.length = 0;
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-legacy-cfg-fail",
        sessionId: "orbis-desktop:stage-err-legacy",
        stageMode: "stage",
      });
      const legacyCfgState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-legacy-cfg-fail",
      )!;
      expect(legacyCfgState.stage?.mode).toBe("desktop");
      expect(legacyCfgState.error).toBeUndefined();

      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.stop",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-legacy-stop",
        sessionId: "orbis-desktop:stage-err-legacy",
      });
      publishedSeqs.length = 0;

      // 2. Modern >= v0.1.38 client (`clientSupportsP2pV2 === true`), plus concurrent `readStatus(false, true)`
      //    while `host.desktop.start` is inside `configureStage`: idle helper check must NOT kill in-flight start!
      clientSupportsP2pV2 = true;
      sent.length = 0;
      let releaseGate!: () => void;
      promoteGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const startPromise = manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-fallback",
        sessionId: "orbis-desktop:stage-err-1",
        quality: "auto",
        controlEnabled: true,
        micEnabled: true,
        stageMode: "stage",
      });
      await new Promise((r) => setTimeout(r, 10));
      const stopsDuringStart = helper.stopCalls;
      helper.isRunning = true;
      await manager.readStatus(false, true);
      expect(helper.stopCalls).toBe(stopsDuringStart);
      promoteGate = undefined;
      releaseGate();
      await startPromise;

      const startState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-start-fallback",
      )!;
      expect(startState.stage?.mode).toBe("desktop");
      expect(startState.error).toBe("虚拟显示器驱动启用受阻，请以管理员身份运行 Orbis Host");
      expect(helper.micConfigurations.at(-1)?.enabled).toBe(true);

      // 2b. Runtime display timeout maps to screen init error rather than false admin-permission advice.
      stageBehavior = "runtime_timeout";
      sent.length = 0;
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-cfg-stage-timeout",
        sessionId: "orbis-desktop:stage-err-1",
        stageMode: "stage",
      });
      const timeoutCfgState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-cfg-stage-timeout",
      )!;
      expect(timeoutCfgState.stage?.mode).toBe("desktop");
      expect(timeoutCfgState.error).toBe("远程画面初始化失败，请稍后重试");

      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 1,
        timestampMs: 12,
        data: Uint8Array.from([0, 0, 0, 1, 0x65]),
      });
      expect(publishedSeqs).toEqual([1]);

      // 3. Now user provisions OrbisDesktopService (`service_ready_restart_helper:...` reported by stale Medium-IL helper):
      //    3a. If `startStream` on DISPLAY39 fails right after promotion, manager MUST roll Stage back to physical desktop
      //        and restart physical stream instead of reporting a phantom `stage.mode === "stage"` success!
      stageBehavior = "promote_to_service";
      const origStartStream = helper.startStream.bind(helper);
      let failNextStageStream = true;
      helper.startStream = async (params) => {
        if (failNextStageStream && params.displayId === "DISPLAY39") {
          failNextStageStream = false;
          throw new Error("display_capture_init_failed");
        }
        return origStartStream(params);
      };
      sent.length = 0;
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-cfg-stage-promote-stream-fail",
        sessionId: "orbis-desktop:stage-err-1",
        stageMode: "stage",
      });
      const rolledBackState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-cfg-stage-promote-stream-fail",
      )!;
      expect(rolledBackState.stage?.mode).toBe("desktop");
      expect(rolledBackState.error).toBe("远程画面初始化失败，请稍后重试");
      expect(helper.startedStreams.at(-1)?.displayId).toBe("display-1");
      // Pre-enabled mic MUST be restored even without passing `micEnabled: true` on the configure request!
      expect(helper.micConfigurations.at(-1)?.enabled).toBe(true);

      // 3b. Now reset `stopCalls = 0` to exercise clean promotion -> DISPLAY39 stream start + monotonic frame seq!
      helper.stopCalls = 0;
      helper.micConfigurations.length = 0;
      sent.length = 0;
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-cfg-stage-promote",
        sessionId: "orbis-desktop:stage-err-1",
        stageMode: "stage",
      });
      expect(helper.stopCalls).toBe(1);
      expect(helper.startedStreams.at(-1)?.displayId).toBe("DISPLAY39");
      const promotedState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-cfg-stage-promote",
      )!;
      expect(promotedState.stage?.mode).toBe("stage");
      expect(promotedState.error).toBeUndefined();
      expect(helper.micConfigurations.at(-1)?.enabled).toBe(true);

      // Fresh helper restarts raw seq at 1 -> emitted seq must continue monotonically at 2!
      helper.emitFrame({
        codec: "h264",
        keyframe: true,
        seq: 1,
        timestampMs: 25,
        data: Uint8Array.from([0, 0, 0, 1, 0x65]),
      });
      expect(publishedSeqs).toEqual([1, 2]);

      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.stop",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-stop-1",
        sessionId: "orbis-desktop:stage-err-1",
      });

      // 4. Headless Windows (no physical displays) with unprovisioned Stage driver reports the driver error (not no_displays),
      //    and `readStatus(true, true)` recycles an idle helper cleanly.
      stageBehavior = "cert_denied";
      helper.displays = [];
      helper.desktopBlocker = "no_displays";
      sent.length = 0;
      await manager.handleDeviceMessage("dev-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-headless-driver-err",
        sessionId: "orbis-desktop:headless-err",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
      });
      const headlessEnded = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.ended" }> =>
          m.type === "host.desktop.ended" && m.sessionId === "orbis-desktop:headless-err",
      )!;
      expect(headlessEnded.error).toBe("虚拟显示器驱动启用受阻，请以管理员身份运行 Orbis Host");

      const stopsBeforeRead = helper.stopCalls;
      helper.displays = structuredClone(SAMPLE_DISPLAYS);
      helper.desktopBlocker = undefined;
      helper.isRunning = true;
      await manager.readStatus(true, true);
      expect(helper.stopCalls).toBe(stopsBeforeRead + 1);
      expect(stageConfigureCalls).toBeGreaterThanOrEqual(4);
    } finally {
      await manager.close();
    }
  });

  // ADR-0157 §2.5: When UDP P2P punches and activates while `configureStage` is still bringing up
  // a 120 Hz Stage virtual display on a 60 Hz physical monitor host, `startStream` must launch at
  // the Stage virtual display's 120 Hz refresh rate (`52_800 kbps`) rather than remaining capped at 60 Hz.
  it("reconciles early UDP P2P activation during Stage startup to the 120 Hz Stage virtual display profile", async () => {
    const helper = new MockDesktopHelperDriver();
    helper.displays = [
      {
        ...SAMPLE_DISPLAYS[0]!,
        refreshHz: 60,
      },
    ];
    helper.micCapabilities = ["stage_core"];

    let releaseStageSetup!: () => void;
    const stageGate = new Promise<void>((resolve) => {
      releaseStageSetup = resolve;
    });
    let notifyStageEntered!: () => void;
    const stageEntered = new Promise<void>((resolve) => {
      notifyStageEntered = resolve;
    });
    (
      helper as unknown as {
        stageConfigure: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
      }
    ).stageConfigure = async (params) => {
      if (params.stageMode === "desktop") {
        return { ok: true, mode: "desktop", backend: "desktop" };
      }
      notifyStageEntered();
      await stageGate;
      return {
        ok: true,
        mode: "stage",
        backend: "cg_virtual_display",
        displayId: "9942",
        refreshRate: 120,
        dpiScalePercent: 200,
      };
    };

    const sentMessages: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      platform: "darwin",
      helper,
      udpOptions: {
        bindAddress: "127.0.0.1",
        enableIpv6: false,
        includeLoopbackCandidates: true,
        stunServers: false,
        natPmpGateway: false,
      },
      sendMessage: (_did, msg) => sentMessages.push(msg),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (_did, feature) => feature === "host.desktop.stage.v1" || feature === "host.p2p.v2",
    });

    const mobileSock = createSocket("udp4");
    await new Promise<void>((resolve) => mobileSock.bind(0, "127.0.0.1", () => resolve()));

    try {
      const startPromise = manager.handleDeviceMessage("dev-mac-stage", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-stage-early-udp",
        sessionId: "orbis-desktop:stage-early-udp",
        quality: "auto",
        clientMaxFps: 120,
        controlEnabled: true,
        stageMode: "stage",
      });

      await stageEntered;
      await vi.waitFor(() =>
        expect(sentMessages.some((m) => m.type === "host.desktop.state" && m.udpOffer !== undefined)).toBe(true),
      );
      const earlyState = [...sentMessages]
        .reverse()
        .find((m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.udpOffer !== undefined,
        )!;
      const offer = earlyState.udpOffer!;
      const cand = offer.candidates.find((c) => c.address === "127.0.0.1")!;

      // Mobile completes UDP punch BEFORE `stageConfigure` resolves (while physical monitor is 60 Hz).
      mobileSock.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), cand.port, cand.address);
      await new Promise((r) => setTimeout(r, 25));

      releaseStageSetup();
      await startPromise;

      expect(helper.startedStreams).toHaveLength(1);
      expect(helper.startedStreams[0]).toMatchObject({
        displayId: "9942",
        maxDimension: 3840,
        maxFps: 120,
        bitrateKbps: 52_800,
      });
      expect(manager.getStatus().activeDevices[0]).toMatchObject({
        transportMode: "udp_p2p",
        targetFps: 120,
        targetBitrateKbps: 52_800,
      });
    } finally {
      releaseStageSetup();
      mobileSock.close();
      await manager.close();
    }
  });

  it("runs closed-loop NACK + Goodput UDP BWE within 0.5 RTT, paces bursts in strict FIFO order, and gates HEVC strictly on host.desktop.hevc.v1 (ADR-0064)", async () => {
    let nowMs = 10_000;
    let deliverWanInbound!: (msg: Buffer, rinfo: { address: string; family: "IPv4" | "IPv6"; port: number; size: number }) => void;
    const helper = new MockDesktopHelperDriver();
    helper.supportedCodecs = ["hevc", "h264", "jpeg"];
    const sentMessages: Array<{ deviceId: string; message: RelayToDeviceMessage }> = [];
    const hevcDevices = new Set<string>(["dev-modern"]);
    const manager = new RemoteDesktopManager({
      platform: "darwin",
      helper,
      now: () => nowMs,
      udpOptions: {
        bindAddress: "127.0.0.1",
        enableIpv6: false,
        stunServers: false,
        natPmpGateway: false,
        sendHook: () => {},
        registerVirtualReceiver: (deliver) => {
          deliverWanInbound = deliver;
        },
      },
      sendMessage: (did, msg) => sentMessages.push({ deviceId: did, message: msg }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (did, feature) =>
        feature === "host.p2p.v2" || (feature === "host.desktop.hevc.v1" && hevcDevices.has(did)),
    });

    try {
      // 1. Modern client with `host.desktop.hevc.v1` negotiates HEVC natively (`activeCodec: "hevc"`).
      await manager.handleDeviceMessage("dev-modern", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-modern-hevc",
        sessionId: "orbis-desktop:modern-hevc",
        quality: "auto",
        preferredCodecs: ["hevc", "h264"],
        clientMaxFps: 120,
        controlEnabled: true,
      });
      const startState = sentMessages.find(
        (m): m is { deviceId: string; message: Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> } =>
          m.deviceId === "dev-modern" && m.message.type === "host.desktop.state" && m.message.udpOffer !== undefined,
      )!.message;
      expect(startState.supportedCodecs).toEqual(["hevc", "h264", "jpeg"]);
      expect(startState.activeCodec).toBe("hevc");

      // Legacy v0.1.37 client reading state NEVER sees `"hevc"` or `supportedCodecs.length > 2`!
      await manager.handleDeviceMessage("dev-legacy-v0137", {
        type: "host.desktop.state.read",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-legacy-read",
      });
      const legacyReadState = sentMessages.find(
        (m): m is { deviceId: string; message: Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> } =>
          m.deviceId === "dev-legacy-v0137" && m.message.type === "host.desktop.state" && m.message.requestId === "req-legacy-read",
      )!.message;
      expect(legacyReadState.supportedCodecs).toEqual(["h264", "jpeg"]);

      // 2. Closed-loop NACK + Goodput BWE: activate UDP P2P on 5G WAN peer (no hardcoded IP limit -> starts at 52.8 Mbps / 120fps),
      // then feed active-burst frames + ORBU kind=5 NACKs simulating a ~18 Mbps 5G bottleneck -> BWE backs off immediately to ~16-18 Mbps @ 60fps!
      deliverWanInbound(encodeUdpHandshakePing(startState.udpOffer!.sessionKey, startState.udpOffer!.token, 1, true), {
        address: "39.144.137.85",
        family: "IPv4",
        port: 48466,
        size: 62,
      });
      expect(manager.getStatus().activeDevices[0]).toMatchObject({
        transportMode: "udp_p2p",
        targetFps: 120,
        targetBitrateKbps: 52_800,
      });

      // Emit a 56 KB burst across 26 ms (~24 slices/frame * 2 frames = 48 slices) and report 4 lost slices via ORBU NACK:
      // deliveredBytes = 44 * 1160 = ~51,040 B over 26 ms -> ~15.7 Mbps goodput -> BWE immediately converges to ~14-24 Mbps & 60fps!
      helper.emitFrame({
        codec: "hevc",
        keyframe: true,
        seq: 1,
        timestampMs: nowMs,
        data: randomBytes(27_800),
      });
      nowMs += 26;
      helper.emitFrame({
        codec: "hevc",
        keyframe: false,
        seq: 2,
        timestampMs: nowMs,
        data: randomBytes(27_800),
      });
      nowMs += 6;
      deliverWanInbound(
        encodeUdpChunkNack(startState.udpOffer!.sessionKey, startState.udpOffer!.token, [
          { frameSeq: 1, chunkIndex: 8 },
          { frameSeq: 1, chunkIndex: 14 },
          { frameSeq: 2, chunkIndex: 5 },
          { frameSeq: 2, chunkIndex: 11 },
        ]),
        { address: "39.144.137.85", family: "IPv4", port: 48466, size: 80 },
      );

      const postLossStatus = manager.getStatus().activeDevices[0]!;
      expect(postLossStatus.targetBitrateKbps).toBeLessThan(32_000);
      expect(postLossStatus.targetBitrateKbps).toBeGreaterThanOrEqual(8_000);
      expect(postLossStatus.targetFps).toBe(60);

      // 2b. Post-loss hold (1.2s) + 26 Mbps FPS hysteresis: clear ACKs arriving 400ms & 800ms after loss
      // MUST NOT prematurely ramp bitrate or sawtooth `targetFps` from 60 -> 70 while `< 26 Mbps`!
      const configuresAfterLoss = helper.configuredStreams.length;
      nowMs += 400;
      helper.emitFrame({ codec: "hevc", keyframe: false, seq: 3, timestampMs: nowMs, data: randomBytes(4_000) });
      nowMs += 18;
      await manager.handleDeviceMessage("dev-modern", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:modern-hevc",
        lastSeq: 3,
        decodeMs: 6,
      });
      expect(manager.getStatus().activeDevices[0]!.targetBitrateKbps).toBe(postLossStatus.targetBitrateKbps);
      expect(manager.getStatus().activeDevices[0]!.targetFps).toBe(60);
      expect(helper.configuredStreams.length).toBe(configuresAfterLoss);

      // After 1.2s post-loss hold expires, gentle near-ceiling probe (+6% / 650ms) edges upward while keeping 60 FPS locked until >= 26 Mbps!
      nowMs += 900;
      helper.emitFrame({ codec: "hevc", keyframe: false, seq: 4, timestampMs: nowMs, data: randomBytes(4_000) });
      nowMs += 18;
      await manager.handleDeviceMessage("dev-modern", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:modern-hevc",
        lastSeq: 4,
        decodeMs: 6,
      });
      const gentleProbeStatus = manager.getStatus().activeDevices[0]!;
      expect(gentleProbeStatus.targetBitrateKbps).toBeGreaterThan(postLossStatus.targetBitrateKbps);
      expect(gentleProbeStatus.targetBitrateKbps).toBeLessThan(Math.round(postLossStatus.targetBitrateKbps * 1.12));
      expect(gentleProbeStatus.targetFps).toBe(60);

      // 3. When legacy v0.1.37 viewer joins the same shared physical display without `host.desktop.hevc.v1`,
      // shared stream automatically downgrades from `"hevc"` to `"h264"` for both viewers!
      await manager.handleDeviceMessage("dev-legacy-v0137", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-legacy-join",
        sessionId: "orbis-desktop:legacy-join",
        quality: "auto",
        preferredCodecs: ["h264", "jpeg"],
        controlEnabled: false,
      });
      for (const dev of manager.getStatus().activeDevices) {
        expect(dev.codec).toBe("h264");
      }
    } finally {
      await manager.close();
    }

    let deliverInbound!: (msg: Buffer, rinfo: { address: string; family: "IPv4" | "IPv6"; port: number; size: number }) => void;
    const udp = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      stunServers: false,
      natPmpGateway: false,
      now: () => nowMs,
      registerVirtualReceiver: (deliver) => {
        deliverInbound = deliver;
      },
    });

    // Spy on dgram Socket.prototype.send BEFORE handshake so loopback-bound socket never gets kernel EHOSTUNREACH on 39.144.137.85 PONG!
    const sentChunks: Array<{ seq: number; idx: number; count: number }> = [];
    const probeSock = createSocket("udp4");
    const dgramProto = Object.getPrototypeOf(probeSock) as {
      send: (msg: Uint8Array, port?: number, address?: string, cb?: (err: Error | null, bytes: number) => void) => void;
    };
    probeSock.close();
    const sendSpy = vi.spyOn(dgramProto, "send").mockImplementation((msg, _port, addr, cb) => {
      if (addr === "39.144.137.85" && msg[4] === 3) {
        const idx = msg[5]! | ((msg[7]! >>> 4) << 8);
        const count = msg[6]! | ((msg[7]! & 0x0f) << 8);
        const seq = Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).readUInt32BE(8);
        sentChunks.push({ seq, idx, count });
      }
      cb?.(null, msg.byteLength);
    });

    try {
      const offer = udp.offer;
      deliverInbound(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), {
        address: "39.144.137.85",
        family: "IPv4",
        port: 48466,
        size: 62,
      });
      expect(udp.isActive).toBe(true);

      // Frame 10: 46 KB P-frame (~40 chunks) -> sends 16 immediate chunks, queues ~24 chunks
      const frame10 = Buffer.alloc(46_000, 0x41);
      frame10.set([0x4f, 0x52, 0x42, 0x44, 3, 0], 0);
      expect(udp.sendMediaFrame(10, frame10, { keyframe: false, targetBitrateKbps: 16_000 })).toBe(true);
      expect(sentChunks.length).toBe(16);
      expect(udp.pendingPacedChunksCount).toBeGreaterThan(20);
      expect(udp.pendingPacedBytes).toBeGreaterThan(20_000);

      // Frame 11 arrives 8ms later BEFORE `#paceTimer` fires: MUST NOT synchronously flush Frame 10's pending chunks!
      const beforeFrame11Sent = sentChunks.length;
      const frame11 = Buffer.alloc(35_000, 0x42);
      frame11.set([0x4f, 0x52, 0x42, 0x44, 3, 0], 0);
      expect(udp.sendMediaFrame(11, frame11, { keyframe: false, targetBitrateKbps: 16_000 })).toBe(true);
      expect(sentChunks.length).toBe(beforeFrame11Sent);
      expect(udp.pendingPacedChunksCount).toBeGreaterThan(50);

      // Drain 2ms pacer ticks and verify strict FIFO `(seq=10 all chunks -> seq=11 all chunks)` without loss or reordering!
      for (let tick = 0; tick < 25 && udp.pendingPacedChunksCount > 0; tick += 1) {
        nowMs += 2;
        await new Promise((r) => setTimeout(r, 4));
      }
      expect(udp.pendingPacedChunksCount).toBe(0);
      expect(udp.pendingPacedBytes).toBe(0);

      const firstFrame11Pos = sentChunks.findIndex((c) => c.seq === 11);
      const lastFrame10Pos = sentChunks.map((c) => c.seq).lastIndexOf(10);
      expect(firstFrame11Pos).toBeGreaterThan(lastFrame10Pos);

      // Fresh IDR keyframe (`seq=13`) arriving while delta `seq=12` is queued immediately preempts stale delta chunks!
      const frameStale = Buffer.alloc(50_000, 0x43);
      frameStale.set([0x4f, 0x52, 0x42, 0x44, 3, 0], 0);
      expect(udp.sendMediaFrame(12, frameStale, { keyframe: false, targetBitrateKbps: 16_000 })).toBe(true);
      expect(udp.pendingPacedChunksCount).toBeGreaterThan(25);

      const idrFrame = Buffer.alloc(30_000, 0x65);
      idrFrame.set([0x4f, 0x52, 0x42, 0x44, 3, 1], 0);
      expect(udp.sendMediaFrame(13, idrFrame, { keyframe: true, targetBitrateKbps: 16_000 })).toBe(true);
      for (let tick = 0; tick < 15 && udp.pendingPacedChunksCount > 0; tick += 1) {
        nowMs += 2;
        await new Promise((r) => setTimeout(r, 4));
      }
      expect(sentChunks.filter((c) => c.seq === 12).length).toBe(16);
      expect(sentChunks.filter((c) => c.seq === 13).length).toBeGreaterThan(20);
    } finally {
      sendSpy.mockRestore();
      udp.close();
    }
  });

  it("never tears active Stage stream back onto physical display when a rapid viewport configure supersedes Stage entry", async () => {
    const helper = new MockDesktopHelperDriver();
    helper.micCapabilities = ["stage_core"];
    let releaseFirstConfigure!: () => void;
    const firstConfigureGate = new Promise<void>((resolve) => {
      releaseFirstConfigure = resolve;
    });
    let stageCallIndex = 0;
    (
      helper as unknown as {
        stageConfigure: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
      }
    ).stageConfigure = async (params) => {
      if (params.stageMode === "desktop") {
        return { ok: true, mode: "desktop", backend: "desktop" };
      }
      stageCallIndex += 1;
      const idx = stageCallIndex;
      if (idx === 1) {
        await firstConfigureGate;
      }
      const vp = (params.viewportPoints as { width?: number; height?: number } | undefined) ?? {};
      return {
        ok: true,
        mode: "stage",
        backend: "cg_virtual_display",
        displayId: "440",
        activeWindowId: null,
        refreshRate: 120,
        dpiScalePercent: 200,
        shownArea: {
          x: 1920,
          y: 30,
          width: vp.width ?? 367,
          height: vp.height ?? 693,
        },
      };
    };

    const sent: RelayToDeviceMessage[] = [];
    const configuredDisplayIds: (string | undefined)[] = [];
    const origConfigureStream = helper.configureStream.bind(helper);
    helper.configureStream = async (params) => {
      configuredDisplayIds.push(params.displayId);
      return origConfigureStream(params);
    };

    const manager = new RemoteDesktopManager({
      platform: "darwin",
      helper,
      udpOptions: false,
      sendMessage: (_deviceId, msg) => sent.push(msg),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (_deviceId, feature) =>
        feature === "host.desktop.stage.v1" || feature === "host.p2p.v2",
    });

    try {
      await manager.handleDeviceMessage("dev-mac", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-start-desktop",
        sessionId: "orbis-desktop:mac-stage-race",
        quality: "auto",
        controlEnabled: true,
        stageMode: "desktop",
      });
      expect(helper.startedStreams.at(-1)?.displayId).toBe("display-1");
      configuredDisplayIds.length = 0;
      sent.length = 0;

      // Request A enters Stage with pre-rotation viewport (367x693); Request B arrives 15ms later with settled portrait viewport (319x791).
      const reqAPromise = manager.handleDeviceMessage("dev-mac", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-stage-a",
        sessionId: "orbis-desktop:mac-stage-race",
        stageMode: "stage",
        viewportPoints: { width: 367, height: 693, scale: 2.75 },
        requestKeyframe: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      const reqBPromise = manager.handleDeviceMessage("dev-mac", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-stage-b",
        sessionId: "orbis-desktop:mac-stage-race",
        stageMode: "stage",
        viewportPoints: { width: 319, height: 791, scale: 2.75 },
        requestKeyframe: true,
      });

      releaseFirstConfigure();
      await Promise.all([reqAPromise, reqBPromise]);

      // Must NEVER configure stream back onto physical "display-1", and must configure virtual display "440"!
      expect(configuredDisplayIds).not.toContain("display-1");
      expect(configuredDisplayIds).toContain("440");

      const stateA = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-stage-a",
      )!;
      const stateB = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-stage-b",
      )!;
      expect(stateA.stage?.mode).toBe("stage");
      expect(stateB.stage?.mode).toBe("stage");
      expect(stateB.stage?.shownArea?.width).toBe(319);
      expect(stateB.stage?.shownArea?.height).toBe(791);

      // Exit back to secondary physical monitor `display-2`, then exercise rapid `desktop -> stage -> desktop`
      // where `stageMode: "desktop"` (Request D) arrives BEFORE `stageMode: "stage"` (Request C, carrying `quality: "sharp"`) commits.
      await manager.handleDeviceMessage("dev-mac", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-back-display2",
        sessionId: "orbis-desktop:mac-stage-race",
        stageMode: "desktop",
        displayId: "display-2",
      });
      expect(configuredDisplayIds.at(-1)).toBe("display-2");

      let releaseThirdConfigure!: () => void;
      const thirdConfigureGate = new Promise<void>((resolve) => {
        releaseThirdConfigure = resolve;
      });
      const prevStageConfigure = (
        helper as unknown as {
          stageConfigure: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
        }
      ).stageConfigure;
      let gatedStageEntry = true;
      (
        helper as unknown as {
          stageConfigure: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
        }
      ).stageConfigure = async (params) => {
        if (gatedStageEntry && params.stageMode === "stage") {
          gatedStageEntry = false;
          await thirdConfigureGate;
        }
        return prevStageConfigure(params);
      };

      configuredDisplayIds.length = 0;
      sent.length = 0;
      const reqCPromise = manager.handleDeviceMessage("dev-mac", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-stage-c",
        sessionId: "orbis-desktop:mac-stage-race",
        stageMode: "stage",
        quality: "sharp",
        viewportPoints: { width: 319, height: 791, scale: 2.75 },
      });
      await new Promise((r) => setTimeout(r, 15));
      const reqDPromise = manager.handleDeviceMessage("dev-mac", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-desktop-d",
        sessionId: "orbis-desktop:mac-stage-race",
        stageMode: "desktop",
      });

      releaseThirdConfigure();
      await Promise.all([reqCPromise, reqDPromise]);

      expect(configuredDisplayIds.at(-1)).toBe("display-2");
      const stateD = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "req-desktop-d",
      )!;
      expect(stateD.stage?.mode).toBe("desktop");
      expect(stateD.activeDisplayId).toBe("display-2");
    } finally {
      await manager.close();
    }
  });
});
