import { describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_DESKTOP_HEVC,
  HOST_FEATURE_DESKTOP_MOMENTUM,
  HOST_FEATURE_DESKTOP_NOTIFICATIONS,
  HOST_FEATURE_REMOTE_DESKTOP,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_BINARY_RUNTIME_ID,
  REMOTE_DESKTOP_TRANSFER_PREFIX,
  RelayToDeviceMessageSchema,
  decodeArtifactChunkFrame,
  decodeImaAdpcmPayload,
  decodeRemoteDesktopAudioPacket,
  decodeRemoteDesktopMediaFrame,
  encodeArtifactChunkFrame,
  encodeImaAdpcmStereo,
  encodeRemoteDesktopAudioPacket,
  encodeRemoteDesktopMediaFrame,
  isRemoteDesktopAudioPacket,
  isRemoteDesktopTransferId,
} from "./index.js";

describe("remote-desktop protocol contract (ADR-0120)", () => {
  it("exposes feature token and transfer identifier helpers", () => {
    expect(HOST_FEATURE_REMOTE_DESKTOP).toBe("host.desktop.v1");
    expect(REMOTE_DESKTOP_BINARY_RUNTIME_ID).toBe("host:desktop");
    expect(isRemoteDesktopTransferId(`${REMOTE_DESKTOP_TRANSFER_PREFIX}abc-123`)).toBe(true);
    expect(isRemoteDesktopTransferId("regular-download-id")).toBe(false);
  });

  it("validates DeviceE2ePayload remote desktop requests and rejects malformed sessionId", () => {
    const start = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      quality: "auto",
      preferredCodecs: ["h264", "jpeg"],
      controlEnabled: true,
    });
    expect(start.type).toBe("host.desktop.start");
    for (const type of ["host.desktop.start", "host.desktop.configure"]) {
      const request = { type, protocolVersion: PROTOCOL_VERSION, requestId: "ice",
        sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
        udpCandidateGeneration: 1, udpSupportsExplicitNomination: true };
      expect(DeviceE2ePayloadSchema.safeParse(request).success).toBe(true);
      expect(DeviceE2ePayloadSchema.safeParse({ ...request, udpCandidateGeneration: 0 }).success).toBe(false);
    }

    expect(() =>
      DeviceE2ePayloadSchema.parse({
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-2",
        sessionId: "wrong-prefix:1234567890",
      }),
    ).toThrow();

    const input = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      events: [
        { kind: "mouse", action: "click", button: "left", normX: 500, normY: 250 },
        { kind: "text", text: "你好 Orbis" },
        { kind: "key", action: "press", key: "Enter", modifiers: ["meta"] },
      ],
    });
    expect(input.type).toBe("host.desktop.input");
  });

  it("validates RelayToDeviceMessage remote desktop state and cursor updates", () => {
    const state = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
      platform: "darwin",
      policy: { enabled: true, allowInput: true, mcpMode: "full_control" },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [
        {
          id: "1",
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
      ],
      supportedCodecs: ["h264", "jpeg"],
      activeSessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      activeDisplayId: "1",
      activeCodec: "h264",
      transportMode: "e2ee",
      targetBitrateKbps: 1200,
      targetFps: 24,
    });
    expect(state.type).toBe("host.desktop.state");

    const cursor = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.cursor",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      cursor: {
        displayId: "1",
        normX: 320.5,
        normY: 640.25,
        visible: true,
        shape: "pointing",
      },
    });
    expect(cursor.type).toBe("host.desktop.cursor");
  });

  it("round-trips ORBD media frames inside protocol 18 and 19 ArtifactChunkFrame envelopes", () => {
    const h264AnnexB = Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    const media = encodeRemoteDesktopMediaFrame({
      codec: "h264",
      keyframe: true,
      width: 1920,
      height: 1080,
      scalePercent: 200,
      seq: 42,
      timestampMs: 123_456,
      data: h264AnnexB,
    });

    for (const version of [18, 19] as const) {
      const wrapped = encodeArtifactChunkFrame(
        {
          runtimeId: REMOTE_DESKTOP_BINARY_RUNTIME_ID,
          transferId: "orbis-desktop:session-1",
          offset: 42,
          data: media,
        },
        version,
      );
      const unwrapped = decodeArtifactChunkFrame(wrapped, version);
      expect(unwrapped.runtimeId).toBe(REMOTE_DESKTOP_BINARY_RUNTIME_ID);
      expect(unwrapped.transferId).toBe("orbis-desktop:session-1");
      const decoded = decodeRemoteDesktopMediaFrame(unwrapped.data);
      expect(decoded.codec).toBe("h264");
      expect(decoded.keyframe).toBe(true);
      expect(decoded.width).toBe(1920);
      expect(decoded.height).toBe(1080);
      expect(decoded.scalePercent).toBe(200);
      expect(decoded.seq).toBe(42);
      expect(decoded.timestampMs).toBe(123_456);
      expect(Buffer.from(decoded.data)).toEqual(Buffer.from(h264AnnexB));
    }
  });

  it("round-trips ORBA stereo IMA ADPCM audio packets with high SNR and supports audioEnabled schema fields", () => {
    const start = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-audio",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      audioEnabled: true,
    });
    expect(start.type === "host.desktop.start" && start.audioEnabled).toBe(true);
    expect(start.type === "host.desktop.start" && start.controlEnabled).toBe(true);

    const sampleRate = 32_000;
    const sampleFrames = 640; // 20ms
    const pcm = new Int16Array(sampleFrames * 2);
    for (let i = 0; i < sampleFrames; i += 1) {
      pcm[i * 2] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 18_000);
      pcm[i * 2 + 1] = Math.round(Math.cos((2 * Math.PI * 880 * i) / sampleRate) * 14_000);
    }

    const leftState = { predictor: 0, stepIndex: 0 };
    const rightState = { predictor: 0, stepIndex: 0 };
    const adpcm = encodeImaAdpcmStereo(pcm, leftState, rightState);
    expect(adpcm.byteLength).toBe(8 + sampleFrames);

    const orba = encodeRemoteDesktopAudioPacket({
      codec: "adpcm_ima",
      channels: 2,
      sampleRate,
      sampleFrames,
      seq: 7,
      timestampMs: 98_765,
      data: adpcm,
    });
    expect(isRemoteDesktopAudioPacket(orba)).toBe(true);

    const parsed = decodeRemoteDesktopAudioPacket(orba);
    expect(parsed.codec).toBe("adpcm_ima");
    expect(parsed.channels).toBe(2);
    expect(parsed.sampleRate).toBe(32_000);
    expect(parsed.sampleFrames).toBe(640);
    expect(parsed.seq).toBe(7);
    expect(parsed.timestampMs).toBe(98_765);

    const reconstructed = decodeImaAdpcmPayload(parsed.data, parsed.channels, parsed.sampleFrames);
    expect(reconstructed.length).toBe(pcm.length);
    let signalEnergy = 0;
    let noiseEnergy = 0;
    for (let i = 32; i < pcm.length; i += 1) {
      const s = pcm[i]!;
      const err = s - reconstructed[i]!;
      signalEnergy += s * s;
      noiseEnergy += err * err;
    }
    const snrDb = 10 * Math.log10(signalEnergy / Math.max(1, noiseEnergy));
    expect(snrDb).toBeGreaterThan(28);
  });

  it("accepts 4K/120fps Direct/P2P high-refresh clientMaxFps, display refreshHz, and 60-100 Mbps state telemetry", () => {
    const start = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-4k-120",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      quality: "sharp",
      maxDimension: 4096,
      maxFps: 120,
      clientMaxFps: 120,
    });
    expect(start.type === "host.desktop.start" && start.clientMaxFps).toBe(120);

    const state = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      platform: "win32",
      policy: { enabled: true, allowInput: true, mcpMode: "full_control" },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [
        {
          id: "DISPLAY1",
          name: "4K 144Hz Display",
          width: 2560,
          height: 1440,
          physicalWidth: 3840,
          physicalHeight: 2160,
          scaleFactor: 1.5,
          originX: 0,
          originY: 0,
          isPrimary: true,
          refreshHz: 144,
        },
      ],
      supportedCodecs: ["h264", "jpeg"],
      transportMode: "udp_p2p",
      targetBitrateKbps: 60_000,
      targetFps: 120,
    });
    expect(state.type === "host.desktop.state" && state.targetFps).toBe(120);
    expect(state.type === "host.desktop.state" && state.targetBitrateKbps).toBe(60_000);
    expect(state.type === "host.desktop.state" && state.displays[0]?.refreshHz).toBe(144);
  });

  it("validates Remote Desktop uploadDirectory state and write_files clipboard paste contract", () => {
    const state = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      platform: "darwin",
      policy: { enabled: true, allowInput: true },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [],
      supportedCodecs: ["h264"],
      uploadDirectory: "/Users/orbis/Downloads/Orbis",
    });
    expect(state.type === "host.desktop.state" && state.uploadDirectory).toBe("/Users/orbis/Downloads/Orbis");

    const req = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.clipboard",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "clip-files-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      action: "write_files",
      paths: ["/Users/orbis/Downloads/Orbis/shot.png", "/Users/orbis/Downloads/Orbis/spec.pdf"],
      paste: true,
      pasteMode: "auto",
    });
    expect(req.type === "host.desktop.clipboard" && req.action).toBe("write_files");
    expect(req.type === "host.desktop.clipboard" && req.paths?.length).toBe(2);

    const res = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.clipboard.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "clip-files-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      ok: true,
      paths: ["/Users/orbis/Downloads/Orbis/shot.png", "/Users/orbis/Downloads/Orbis/spec.pdf"],
      pasted: true,
    });
    expect(res.type === "host.desktop.clipboard.result" && res.pasted).toBe(true);
  });

  it("validates ADR-0139 Stage Core protocol messages and preserves legacy desktop compatibility", () => {
    const startStage = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-stage-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      stageMode: "stage",
      viewportPoints: { width: 390, height: 780, scale: 3 },
      targetWindowId: "1024",
    });
    expect(startStage.type === "host.desktop.start" && startStage.stageMode).toBe("stage");

    const launcherReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.launcher.list",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-launch-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      includeThumbnails: true,
      knownIconAppIds: ["com.apple.finder"],
    });
    expect(launcherReq.type === "host.desktop.stage.launcher.list" && launcherReq.knownIconAppIds).toEqual(["com.apple.finder"]);

    const actionReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.window.action",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-act-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      action: "open_app",
      bundleId: "com.apple.Safari",
      appName: "Safari",
    });
    expect(actionReq.type === "host.desktop.stage.window.action" && actionReq.action).toBe("open_app");

    const textReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.text.commit",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-txt-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      text: "你好",
      backspacesBefore: 2,
    });
    expect(textReq.type === "host.desktop.stage.text.commit" && textReq.backspacesBefore).toBe(2);

    const stateMsg = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      platform: "darwin",
      policy: { enabled: true, allowInput: true },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [],
      supportedCodecs: ["h264"],
      stage: {
        mode: "stage",
        backend: "cg_virtual_display",
        activeWindowId: "1024",
        activePid: 4201,
        activeAppName: "Finder",
        shownArea: { x: 0, y: 24, width: 780, height: 1560 },
      },
    });
    expect(stateMsg.type === "host.desktop.state" && stateMsg.stage?.backend).toBe("cg_virtual_display");

    const eventMsg = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.stage.event",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      eventKind: "text_focus",
      focused: true,
      caretNormRect: { x: 200, y: 820, width: 4, height: 32 },
      secure: true,
      tapTriggered: true,
      tapHitEditable: true,
    });
    expect(eventMsg.type === "host.desktop.stage.event" && eventMsg.eventKind).toBe("text_focus");
    expect(eventMsg.type === "host.desktop.stage.event" && eventMsg.secure).toBe(true);
    expect(eventMsg.type === "host.desktop.stage.event" && eventMsg.tapTriggered).toBe(true);
    expect(eventMsg.type === "host.desktop.stage.event" && eventMsg.tapHitEditable).toBe(true);

    const scrollWithPhase = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      events: [{ kind: "mouse", action: "scroll", normX: 500, normY: 500, scrollY: -24, scrollPhase: "began" }],
    });
    expect(scrollWithPhase.type === "host.desktop.input" && scrollWithPhase.events[0]?.kind).toBe("mouse");

    const menuListReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.menu.list",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-menu-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      parentPath: [1],
      query: "xinjian",
    });
    expect(menuListReq.type === "host.desktop.stage.menu.list" && menuListReq.parentPath).toEqual([1]);

    const menuInvokeReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.menu.invoke",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-menu-2",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      menuPath: [1, 0],
    });
    expect(menuInvokeReq.type === "host.desktop.stage.menu.invoke" && menuInvokeReq.menuPath).toEqual([1, 0]);

    const menuStateMsg = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.stage.menu.state",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-menu-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      pid: 4201,
      appName: "Finder",
      parentPath: [1],
      items: [
        {
          title: "新建访达窗口",
          menuPath: [1, 0],
          enabled: true,
          hasSubmenu: false,
          shortcut: "⌘N",
          breadcrumb: "文件 › 新建访达窗口",
        },
      ],
    });
    expect(menuStateMsg.type === "host.desktop.stage.menu.state" && menuStateMsg.items[0]?.shortcut).toBe("⌘N");

    const privacyEventMsg = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.stage.event",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      eventKind: "privacy_cover_changed",
      privacyCoverActive: false,
    });
    expect(
      privacyEventMsg.type === "host.desktop.stage.event" && privacyEventMsg.privacyCoverActive,
    ).toBe(false);

    // ADR-0141 Windows Super-Stage protocol extensions (win_idd_virtual_display, multi-touch, vertical snap split)
    const winStageState = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      platform: "win32",
      policy: { enabled: true, allowInput: true },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [],
      supportedCodecs: ["h264"],
      targetFps: 120,
      stage: {
        mode: "stage",
        backend: "win_idd_virtual_display",
        activeWindowId: "0x001204A0",
        activePid: 8120,
        activeAppName: "Code",
        secondaryWindowId: "0x002408B2",
        secondaryPid: 9412,
        secondaryAppName: "WindowsTerminal",
        splitRatio: 0.5,
        dpiScalePercent: 225,
        refreshRate: 120,
        nativeTouch: true,
        shownArea: { x: 3840, y: 0, width: 1178, height: 2400 },
      },
    });
    expect(
      winStageState.type === "host.desktop.state" && winStageState.stage?.backend,
    ).toBe("win_idd_virtual_display");
    expect(
      winStageState.type === "host.desktop.state" && winStageState.stage?.dpiScalePercent,
    ).toBe(225);

    const multiTouchReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      events: [
        {
          kind: "touch",
          action: "move",
          pointerType: "touch",
          points: [
            { id: 0, normX: 320, normY: 410, pressure: 0.72 },
            { id: 1, normX: 680, normY: 590, pressure: 0.75 },
          ],
        },
      ],
    });
    expect(
      multiTouchReq.type === "host.desktop.input" &&
        multiTouchReq.events[0]?.kind === "touch" &&
        multiTouchReq.events[0].points?.length,
    ).toBe(2);

    // Backwards compatibility with mobile `touches` + per-point `pointerType` wire encoding (v5/v6 APKs & iOS)
    const legacyMobileTouchReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      events: [
        {
          kind: "touch",
          action: "down",
          displayId: "DISPLAY315",
          touches: [
            { id: 0, normX: 500, normY: 500, pressure: 0.7, pointerType: "touch" },
            { id: 1, normX: 600, normY: 620, pressure: 0.85, tiltX: 8, tiltY: -4, pointerType: "pen" },
          ],
        },
      ],
    });
    expect(
      legacyMobileTouchReq.type === "host.desktop.input" &&
        legacyMobileTouchReq.events[0]?.kind === "touch" &&
        legacyMobileTouchReq.events[0].touches?.length,
    ).toBe(2);

    // Rejects touch event missing both `points` and `touches`
    expect(() =>
      DeviceE2ePayloadSchema.parse({
        type: "host.desktop.input",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
        events: [{ kind: "touch", action: "down" }],
      }),
    ).toThrow();

    const snapSecondaryReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.window.action",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-snap-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      action: "snap_secondary",
      windowId: "0x002408B2",
      pid: 9412,
      appName: "WindowsTerminal",
      splitRatio: 0.5,
    });
    expect(
      snapSecondaryReq.type === "host.desktop.stage.window.action" && snapSecondaryReq.action,
    ).toBe("snap_secondary");

    const quitAppReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.window.action",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-quit-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      action: "quit_app",
      pid: 27728,
      bundleId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
      appId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
      appName: "QQ",
    });
    expect(
      quitAppReq.type === "host.desktop.stage.window.action" && quitAppReq.action,
    ).toBe("quit_app");
  });

  it("validates desktop notification capture toggle and push event messages", () => {
    expect(HOST_FEATURE_DESKTOP_NOTIFICATIONS).toBe("host.desktop.notifications.v1");

    const toggleReq = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.notifications.set",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-notif-set-1",
      enabled: true,
    });
    expect(toggleReq.type === "host.desktop.notifications.set" && toggleReq.enabled).toBe(true);

    const stateWithForward = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      platform: "darwin",
      policy: { enabled: true, allowInput: true, forwardNotifications: true },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [],
      supportedCodecs: ["h264"],
    });
    expect(
      stateWithForward.type === "host.desktop.state" &&
        stateWithForward.policy.forwardNotifications,
    ).toBe(true);

    const notifEvent = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.notification",
      protocolVersion: PROTOCOL_VERSION,
      notificationId: "mac-nc:548B659D-D0FB-46EC-BF71-8E78CDCE0F5C",
      appName: "微信",
      bundleId: "com.tencent.xinWeChat",
      title: "产品群",
      subtitle: "3 条新消息",
      body: "今晚八点评审",
      createdAt: 1_798_372_000_000,
    });
    expect(notifEvent.type === "host.desktop.notification" && notifEvent.appName).toBe("微信");
  });

  it("validates ADR-0157 HEVC codec (ORBD codecCode=3) and scroll momentum velocity handoff schemas", () => {
    expect(HOST_FEATURE_DESKTOP_HEVC).toBe("host.desktop.hevc.v1");
    expect(HOST_FEATURE_DESKTOP_MOMENTUM).toBe("host.desktop.momentum.v1");

    const hevcPayload = Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x26, 0x01]);
    const encoded = encodeRemoteDesktopMediaFrame({
      codec: "hevc",
      keyframe: true,
      width: 860,
      height: 1864,
      scalePercent: 200,
      seq: 42,
      timestampMs: 12_345,
      data: hevcPayload,
    });
    expect(encoded[4]).toBe(3);
    const decoded = decodeRemoteDesktopMediaFrame(encoded);
    expect(decoded.codec).toBe("hevc");
    expect(decoded.keyframe).toBe(true);
    expect(decoded.width).toBe(860);
    expect(decoded.height).toBe(1864);
    expect(decoded.seq).toBe(42);
    expect(Array.from(decoded.data)).toEqual(Array.from(hevcPayload));

    const startHevc = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-hevc-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      preferredCodecs: ["hevc", "h264", "jpeg"],
    });
    expect(startHevc.type === "host.desktop.start" && startHevc.preferredCodecs).toEqual(["hevc", "h264", "jpeg"]);

    const stateHevc = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      platform: "darwin",
      policy: { enabled: true, allowInput: true },
      permissions: { screenRecording: "granted", accessibility: "granted" },
      displays: [],
      supportedCodecs: ["hevc", "h264", "jpeg"],
      activeCodec: "hevc",
    });
    expect(stateHevc.type === "host.desktop.state" && stateHevc.activeCodec).toBe("hevc");

    const momentumInput = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      events: [
        {
          kind: "mouse",
          action: "scroll",
          normX: 500,
          normY: 600,
          scrollX: 0,
          scrollY: 0,
          scrollPhase: "ended",
          velocityX: 0,
          velocityY: -3200,
        },
      ],
    });
    expect(momentumInput.type).toBe("host.desktop.input");
  });

  it("validates ADR-0158 Stage Plugin Host 6 Porcelain primitives (including dial & imu) while keeping StageState strict", () => {
    const surfaceMsg = RelayToDeviceMessageSchema.parse({
      type: "host.desktop.stage.plugin.surface",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      revision: 1,
      surface: {
        pluginId: "blender-studio",
        title: "Blender 3D 专业工作台",
        titleEn: "Blender 3D Workstation",
        shortTitle: "Blender 台",
        shortTitleEn: "Blender",
        icon: "cube.transparent.fill",
        status: {
          id: "workspace_status",
          actionId: "undo_action",
          actionLabel: "撤销",
          actionLabelEn: "Undo",
        },
        sections: Array.from({ length: 6 }, (_, sIdx) =>
          sIdx === 0
            ? {
                id: "viewport_nav",
                title: "免中键 3D 视口导航与视角",
                controls: [
                  {
                    kind: "imu" as const,
                    id: "viewport_nav_pad",
                    label: "按住环绕 / 平移 / 推拉 3D 视口",
                    labelEn: "Hold to Orbit / Pan / Dolly 3D View",
                    icon: "move.3d",
                    tone: "accent" as const,
                    wide: true,
                    hint: "按住划动或倾斜手机实时操控 3D 视口",
                  },
                  {
                    kind: "dial" as const,
                    id: "timeline_dial",
                    label: "逐帧时间轴",
                    labelEn: "Frame Jog / Shuttle",
                    shuttle: true,
                    unit: "f",
                  },
                  {
                    kind: "slider" as const,
                    id: "insp_cam_fstop",
                    label: "光圈 f-stop",
                    min: 0.8,
                    max: 22,
                    step: 0.1,
                    unit: "f/",
                    precision: 1,
                  },
                  {
                    kind: "segmented" as const,
                    id: "workspace_page",
                    options: [
                      { id: "MEDIA", label: "媒体" },
                      { id: "CUT", label: "快编" },
                      { id: "EDIT", label: "剪辑" },
                      { id: "COLOR", label: "调色" },
                      { id: "FAIRLIGHT", label: "音频" },
                      { id: "DELIVER", label: "交付" },
                    ],
                  },
                  {
                    kind: "scrub" as const,
                    id: "timeline_zoom",
                    label: "轨道缩放",
                  },
                  ...Array.from({ length: 7 }, (__, bIdx) => ({
                    kind: "button" as const,
                    id: `pro_btn_${bIdx}`,
                    label: `工具 ${bIdx}`,
                    behavior: "tap" as const,
                  })),
                ],
              }
            : {
                id: `sec_${sIdx}`,
                controls: [
                  {
                    kind: "button" as const,
                    id: `sec_btn_${sIdx}`,
                    label: `操作 ${sIdx}`,
                  },
                ],
              },
        ),
        pinnedIds: ["pro_btn_0"],
      },
      state: {
        workspace_status: { text: "Scene.blend · Cube [物体] · F12/240", tone: "neutral" },
        timeline_dial: "F12",
        insp_cam_fstop: 1.4,
        workspace_page: "COLOR",
        pro_btn_0: false,
      },
    });
    expect(
      surfaceMsg.type === "host.desktop.stage.plugin.surface" &&
        surfaceMsg.surface?.sections.length === 6 &&
        surfaceMsg.surface.sections[0]?.controls.length === 12,
    ).toBe(true);

    const imuAction = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.plugin.action",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-imu-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      pluginId: "blender-studio",
      controlId: "viewport_nav_pad",
      event: "imu",
      imu: { pitch: 12.5, yaw: -24.2, roll: 3.1 },
    });
    expect(imuAction.type === "host.desktop.stage.plugin.action" && imuAction.imu?.yaw).toBe(-24.2);

    const shuttleAction = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.stage.plugin.action",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-shuttle-1",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      pluginId: "video-studio",
      controlId: "transport_dial",
      event: "shuttle",
      value: 2,
    });
    expect(shuttleAction.type === "host.desktop.stage.plugin.action" && shuttleAction.value).toBe(2);

    // Must never leak unknown plugin keys into legacy strict RemoteDesktopStageStateSchema (v0.1.37/v0.1.38 interop)
    expect(() =>
      RelayToDeviceMessageSchema.parse({
        type: "host.desktop.state",
        protocolVersion: PROTOCOL_VERSION,
        platform: "darwin",
        policy: { enabled: true, allowInput: true },
        permissions: { screenRecording: "granted", accessibility: "granted" },
        displays: [],
        supportedCodecs: ["h264"],
        stage: {
          mode: "stage",
          backend: "cg_virtual_display",
          activeWindowId: "1024",
          activePluginId: "blender-studio",
        },
      }),
    ).toThrow();
  });
});
