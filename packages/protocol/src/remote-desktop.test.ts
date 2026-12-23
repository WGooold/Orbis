import { describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_DESKTOP_LOSSLESS,
  HOST_FEATURE_REMOTE_DESKTOP,
  HOST_FEATURE_UDP_DPLPMTUD,
  KcpSession,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_BINARY_RUNTIME_ID,
  REMOTE_DESKTOP_TILE_SEQ_FLAG,
  REMOTE_DESKTOP_TRANSFER_PREFIX,
  RelayToDeviceMessageSchema,
  decodeArtifactChunkFrame,
  decodeImaAdpcmPayload,
  decodeRemoteDesktopAudioPacket,
  decodeRemoteDesktopLosslessTilePayload,
  decodeRemoteDesktopMediaFrame,
  encodeArtifactChunkFrame,
  encodeImaAdpcmStereo,
  encodeRemoteDesktopAudioPacket,
  encodeRemoteDesktopLosslessTilePayload,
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

  it("validates Build-to-Lossless ORBD codec=3 png_tile framing, negotiated DPLPMTUD fields, and KcpSession.setMtu step-up/step-down", () => {
    expect(HOST_FEATURE_DESKTOP_LOSSLESS).toBe("host.desktop.lossless.v1");
    expect(HOST_FEATURE_UDP_DPLPMTUD).toBe("host.udp.pmtud.v1");

    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const tilePayload = encodeRemoteDesktopLosslessTilePayload({
      baseVideoSeq: 42,
      tileX: 128,
      tileY: 256,
      tileW: 512,
      tileH: 384,
      pngData: pngBytes,
    });
    const tileFrame = encodeRemoteDesktopMediaFrame({
      codec: "png_tile",
      keyframe: true, // must normalize to false for png_tile
      width: 1920,
      height: 1080,
      scalePercent: 200,
      seq: (REMOTE_DESKTOP_TILE_SEQ_FLAG | 7) >>> 0,
      timestampMs: 9_876,
      data: tilePayload,
    });
    const decodedFrame = decodeRemoteDesktopMediaFrame(tileFrame);
    expect(decodedFrame.codec).toBe("png_tile");
    expect(decodedFrame.keyframe).toBe(false);
    expect(decodedFrame.seq).toBe((REMOTE_DESKTOP_TILE_SEQ_FLAG | 7) >>> 0);
    const decodedTile = decodeRemoteDesktopLosslessTilePayload(
      decodedFrame.data,
      decodedFrame.width,
      decodedFrame.height,
    );
    expect(decodedTile).toEqual({
      baseVideoSeq: 42,
      tileX: 128,
      tileY: 256,
      tileW: 512,
      tileH: 384,
      pngData: pngBytes,
    });

    // Reject out-of-bounds tile geometry and non-PNG payload magic
    const oobTilePayload = encodeRemoteDesktopLosslessTilePayload({
      baseVideoSeq: 1,
      tileX: 1800,
      tileY: 0,
      tileW: 256,
      tileH: 256,
      pngData: pngBytes,
    });
    expect(() => decodeRemoteDesktopLosslessTilePayload(oobTilePayload, 1920, 1080)).toThrow();
    expect(() =>
      encodeRemoteDesktopMediaFrame({
        codec: "png_tile",
        keyframe: false,
        width: 1920,
        height: 1080,
        scalePercent: 200,
        seq: (REMOTE_DESKTOP_TILE_SEQ_FLAG | 8) >>> 0,
        timestampMs: 1_000,
        data: oobTilePayload,
      }),
    ).toThrow();
    expect(() =>
      encodeRemoteDesktopLosslessTilePayload({
        baseVideoSeq: 1,
        tileX: 0,
        tileY: 0,
        tileW: 64,
        tileH: 64,
        pngData: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]),
      }),
    ).toThrow();

    // Negotiated optional schema fields on start / configure / udpOffer
    const start = DeviceE2ePayloadSchema.parse({
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-lossless-pmtud",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
      supportsLosslessTiles: true,
      maxUdpDatagramBytes: 1472,
    });
    expect(start.type === "host.desktop.start" && start.supportsLosslessTiles).toBe(true);
    expect(start.type === "host.desktop.start" && start.maxUdpDatagramBytes).toBe(1472);

    // KCP dynamic MTU step-up (1164 -> 1436) and safe step-down (1436 -> 1164) with queued large segments
    const sentA: Uint8Array[] = [];
    const sentB: Uint8Array[] = [];
    const kcpA = new KcpSession({ conv: 0x11223344, onOutput: (d) => sentA.push(Uint8Array.from(d)) });
    const kcpB = new KcpSession({ conv: 0x11223344, onOutput: (d) => sentB.push(Uint8Array.from(d)) });
    kcpA.setMtu(1436);
    kcpB.setMtu(1436);
    const bigPayload = new Uint8Array(60_000).map((_, i) => (i * 17) & 0xff);
    kcpA.send(bigPayload);
    // Step down BEFORE flush: already-queued segments in sndQueue must be re-sliced to <= 1164B!
    kcpA.setMtu(1164);
    expect(kcpA.hasOversizedInFlightSegments).toBe(false);
    let nowMs = 100;
    for (let tick = 0; tick < 20; tick += 1) {
      kcpA.flush(nowMs);
      for (const pkt of sentA.splice(0)) {
        expect(pkt.byteLength).toBeLessThanOrEqual(1164);
        kcpB.input(pkt, nowMs);
      }
      kcpB.flush(nowMs);
      for (const ackPkt of sentB.splice(0)) {
        kcpA.input(ackPkt, nowMs);
      }
      nowMs += 20;
    }
    expect(Uint8Array.from(kcpB.recv()!)).toEqual(bigPayload);

    // If a 1436B segment was already in sndBuf before MTU shrink, hasOversizedInFlightSegments flags immediate Relay fallback
    const kcpInflight = new KcpSession({ conv: 0x22334455, onOutput: () => {} });
    kcpInflight.setMtu(1436);
    kcpInflight.send(new Uint8Array(2000), 100);
    kcpInflight.setMtu(1164);
    expect(kcpInflight.hasOversizedInFlightSegments).toBe(true);
  });
});
