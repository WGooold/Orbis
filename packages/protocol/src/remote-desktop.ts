import { z } from "zod";
import {
  RemoteDesktopStageModeSchema,
  RemoteDesktopStageStateSchema,
  RemoteDesktopStageViewportSchema,
} from "./remote-desktop-stage.js";
export * from "./remote-desktop-stage.js";
export * from "./remote-desktop-stage-plugin.js";

/** ADR-0120 capability token advertising Remote Desktop viewing and input support. */
export const HOST_FEATURE_REMOTE_DESKTOP = "host.desktop.v1";

/** Capability token advertising OS desktop notification capture & E2EE mobile push support. */
export const HOST_FEATURE_DESKTOP_NOTIFICATIONS = "host.desktop.notifications.v1";

/** ADR-0157 capability token advertising hardware HEVC (H.265) remote desktop codec negotiation. */
export const HOST_FEATURE_DESKTOP_HEVC = "host.desktop.hevc.v1";

/** ADR-0157 capability token advertising Host-native 120 Hz scroll momentum handoff. */
export const HOST_FEATURE_DESKTOP_MOMENTUM = "host.desktop.momentum.v1";

/** Runtime identifier embedded in ArtifactChunkFrame envelopes carrying desktop video frames. */
export const REMOTE_DESKTOP_BINARY_RUNTIME_ID = "host:desktop";
/** Prefix for transferId values identifying active remote desktop stream sessions. */
export const REMOTE_DESKTOP_TRANSFER_PREFIX = "orbis-desktop:";

export const REMOTE_DESKTOP_MEDIA_MAGIC = Uint8Array.from([0x4f, 0x52, 0x42, 0x44]); // "ORBD"
export const REMOTE_DESKTOP_MEDIA_HEADER_BYTES = 20;
export const REMOTE_DESKTOP_MAX_FRAME_BYTES = 960 * 1024;

export const REMOTE_DESKTOP_AUDIO_MAGIC = Uint8Array.from([0x4f, 0x52, 0x42, 0x41]); // "ORBA"
export const REMOTE_DESKTOP_AUDIO_HEADER_BYTES = 16;
export const REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES = 16 * 1024;

export const RemoteDesktopAudioCodecSchema = z.enum(["adpcm_ima", "pcm16le"]);
export type RemoteDesktopAudioCodec = z.infer<typeof RemoteDesktopAudioCodecSchema>;

export const RemoteDesktopCodecSchema = z.enum(["hevc", "h264", "jpeg"]);
export type RemoteDesktopCodec = z.infer<typeof RemoteDesktopCodecSchema>;

export const RemoteDesktopQualityPresetSchema = z.enum(["auto", "sharp", "fluency"]);
export type RemoteDesktopQualityPreset = z.infer<typeof RemoteDesktopQualityPresetSchema>;

export const RemoteDesktopTransportModeSchema = z.enum(["e2ee", "udp_p2p"]);
export type RemoteDesktopTransportMode = z.infer<typeof RemoteDesktopTransportModeSchema>;

export const RemoteDesktopDisplaySchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  width: z.number().int().positive().max(32_768),
  height: z.number().int().positive().max(32_768),
  physicalWidth: z.number().int().positive().max(65_536),
  physicalHeight: z.number().int().positive().max(65_536),
  scaleFactor: z.number().positive().max(16),
  originX: z.number().int().min(-131_072).max(131_072),
  originY: z.number().int().min(-131_072).max(131_072),
  isPrimary: z.boolean(),
  refreshHz: z.number().int().min(1).max(500).optional(),
});
export type RemoteDesktopDisplay = z.infer<typeof RemoteDesktopDisplaySchema>;

export const RemoteDesktopPermissionsSchema = z.strictObject({
  screenRecording: z.enum(["granted", "denied", "unknown"]),
  accessibility: z.enum(["granted", "denied", "unknown"]),
});
export type RemoteDesktopPermissions = z.infer<typeof RemoteDesktopPermissionsSchema>;

export const RemoteDesktopPolicySchema = z.strictObject({
  enabled: z.boolean(),
  allowInput: z.boolean(),
  mcpMode: z.enum(["off", "view_only", "full_control"]).optional(),
  forwardNotifications: z.boolean().optional(),
});
export type RemoteDesktopPolicy = z.infer<typeof RemoteDesktopPolicySchema>;

export const RemoteDesktopUdpCandidateSchema = z.strictObject({
  address: z.string().min(1).max(128),
  port: z.number().int().min(1).max(65_535),
  family: z.enum(["ipv4", "ipv6"]),
});
export type RemoteDesktopUdpCandidate = z.infer<typeof RemoteDesktopUdpCandidateSchema>;

export const RemoteDesktopNatKindSchema = z.enum(["cone", "easy_sym", "hard_sym", "unknown"]);
export type RemoteDesktopNatKind = z.infer<typeof RemoteDesktopNatKindSchema>;

export const CandidateGenerationSchema = z.number().int().min(1).max(1_000_000);

export const RemoteDesktopUdpOfferSchema = z.strictObject({
  /** 32-byte session AEAD key encoded in base64url (no padding). */
  sessionKey: z.string().min(42).max(64).regex(/^[A-Za-z0-9_-]+$/),
  token: z.string().min(16).max(64).regex(/^[A-Za-z0-9_-]+$/),
  candidates: z.array(RemoteDesktopUdpCandidateSchema).max(16),
  candidateGeneration: CandidateGenerationSchema.optional(),
  supportsExplicitNomination: z.boolean().optional(),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
  supportsDirectControl: z.boolean().optional(),
});
export type RemoteDesktopUdpOffer = z.infer<typeof RemoteDesktopUdpOfferSchema>;

export const RemoteDesktopCursorStateSchema = z.strictObject({
  displayId: z.string().min(1).max(128),
  normX: z.number().min(0).max(1000),
  normY: z.number().min(0).max(1000),
  visible: z.boolean(),
  shape: z.enum(["arrow", "ibeam", "pointing", "crosshair", "resize_ew", "resize_ns", "busy"]).optional(),
});
export type RemoteDesktopCursorState = z.infer<typeof RemoteDesktopCursorStateSchema>;

export const RemoteDesktopTouchPointSchema = z.strictObject({
  id: z.number().int().min(0).max(31),
  normX: z.number().min(0).max(1000),
  normY: z.number().min(0).max(1000),
  pressure: z.number().min(0).max(1).optional(),
  tiltX: z.number().min(-90).max(90).optional(),
  tiltY: z.number().min(-90).max(90).optional(),
  pointerType: z.enum(["touch", "pen"]).optional(),
});
export type RemoteDesktopTouchPoint = z.infer<typeof RemoteDesktopTouchPointSchema>;

export const RemoteDesktopInputEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("mouse"),
    action: z.enum(["move", "down", "up", "click", "double_click", "scroll"]),
    button: z.enum(["left", "right", "middle"]).optional(),
    displayId: z.string().min(1).max(128).optional(),
    /** Normalized [0..1000] display-relative coordinates. */
    normX: z.number().min(0).max(1000).optional(),
    normY: z.number().min(0).max(1000).optional(),
    /** Relative delta in logical points (trackpad mode). */
    deltaX: z.number().min(-16_384).max(16_384).optional(),
    deltaY: z.number().min(-16_384).max(16_384).optional(),
    scrollX: z.number().min(-16_384).max(16_384).optional(),
    scrollY: z.number().min(-16_384).max(16_384).optional(),
    scrollPhase: z.enum(["began", "changed", "ended", "momentum", "cancelled"]).optional(),
    /** Optional finger-lift scroll velocity in logical points/sec (`HOST_FEATURE_DESKTOP_MOMENTUM`). */
    velocityX: z.number().min(-131_072).max(131_072).optional(),
    velocityY: z.number().min(-131_072).max(131_072).optional(),
    modifiers: z.array(z.enum(["shift", "ctrl", "alt", "meta"])).max(4).optional(),
  }),
  z
    .strictObject({
      kind: z.literal("touch"),
      action: z.enum(["down", "move", "up", "cancel"]),
      pointerType: z.enum(["touch", "pen"]).optional(),
      displayId: z.string().min(1).max(128).optional(),
      points: z.array(RemoteDesktopTouchPointSchema).min(1).max(10).optional(),
      touches: z.array(RemoteDesktopTouchPointSchema).min(1).max(10).optional(),
    })
    .refine((v) => (v.points?.length ?? 0) > 0 || (v.touches?.length ?? 0) > 0, {
      message: "touch event requires points or touches",
    }),
  z.strictObject({
    kind: z.literal("key"),
    action: z.enum(["press", "down", "up"]),
    key: z.string().min(1).max(64),
    modifiers: z.array(z.enum(["shift", "ctrl", "alt", "meta"])).max(4).optional(),
  }),
  z.strictObject({
    kind: z.literal("text"),
    text: z.string().min(1).max(4096),
  }),
]);
export type RemoteDesktopInputEvent = z.infer<typeof RemoteDesktopInputEventSchema>;

// ── Device -> Host requests ──

export const HostDesktopStateReadRequestSchema = z.strictObject({
  type: z.literal("host.desktop.state.read"),
  requestId: z.string().min(1).max(128),
});
export type HostDesktopStateReadRequest = z.infer<typeof HostDesktopStateReadRequestSchema>;

export const HostDesktopNotificationsSetRequestSchema = z.strictObject({
  type: z.literal("host.desktop.notifications.set"),
  requestId: z.string().min(1).max(128),
  enabled: z.boolean(),
});
export type HostDesktopNotificationsSetRequest = z.infer<typeof HostDesktopNotificationsSetRequestSchema>;

export const HostDesktopStartRequestSchema = z.strictObject({
  type: z.literal("host.desktop.start"),
  requestId: z.string().min(1).max(128),
  /** Must start with `orbis-desktop:`. */
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX), {
    message: "sessionId must start with orbis-desktop:",
  }),
  displayId: z.string().min(1).max(128).optional(),
  quality: RemoteDesktopQualityPresetSchema.default("auto"),
  maxDimension: z.number().int().min(320).max(4096).optional(),
  maxFps: z.number().int().min(1).max(120).optional(),
  clientMaxFps: z.number().int().min(30).max(120).optional(),
  preferredCodecs: z.array(RemoteDesktopCodecSchema).min(1).max(3).optional(),
  controlEnabled: z.boolean().default(true),
  audioEnabled: z.boolean().optional(),
  micEnabled: z.boolean().optional(),
  cameraEnabled: z.boolean().optional(),
  cameraFacing: z.enum(["front", "back"]).optional(),
  clipboardSyncEnabled: z.boolean().optional(),
  udpCandidates: z.array(RemoteDesktopUdpCandidateSchema).max(16).optional(),
  udpCandidateGeneration: CandidateGenerationSchema.optional(),
  udpSupportsExplicitNomination: z.boolean().optional(),
  udpNatKind: RemoteDesktopNatKindSchema.optional(),
  udpPortDelta: z.number().int().min(-64).max(64).optional(),
  stageMode: RemoteDesktopStageModeSchema.optional(),
  viewportPoints: RemoteDesktopStageViewportSchema.optional(),
  targetWindowId: z.string().min(1).max(128).nullable().optional(),
  privacyCover: z.boolean().optional(),
});
export type HostDesktopStartRequest = z.infer<typeof HostDesktopStartRequestSchema>;

export const HostDesktopConfigureRequestSchema = z.strictObject({
  type: z.literal("host.desktop.configure"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  displayId: z.string().min(1).max(128).optional(),
  quality: RemoteDesktopQualityPresetSchema.optional(),
  maxDimension: z.number().int().min(320).max(4096).optional(),
  maxFps: z.number().int().min(1).max(120).optional(),
  clientMaxFps: z.number().int().min(30).max(120).optional(),
  controlEnabled: z.boolean().optional(),
  audioEnabled: z.boolean().optional(),
  micEnabled: z.boolean().optional(),
  cameraEnabled: z.boolean().optional(),
  cameraFacing: z.enum(["front", "back"]).optional(),
  clipboardSyncEnabled: z.boolean().optional(),
  requestKeyframe: z.boolean().optional(),
  udpCandidates: z.array(RemoteDesktopUdpCandidateSchema).max(16).optional(),
  udpCandidateGeneration: CandidateGenerationSchema.optional(),
  udpSupportsExplicitNomination: z.boolean().optional(),
  udpNatKind: RemoteDesktopNatKindSchema.optional(),
  udpPortDelta: z.number().int().min(-64).max(64).optional(),
  stageMode: RemoteDesktopStageModeSchema.optional(),
  viewportPoints: RemoteDesktopStageViewportSchema.optional(),
  targetWindowId: z.string().min(1).max(128).nullable().optional(),
  privacyCover: z.boolean().optional(),
});
export type HostDesktopConfigureRequest = z.infer<typeof HostDesktopConfigureRequestSchema>;

export const HostDesktopStopRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stop"),
  requestId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(16).max(128),
});
export type HostDesktopStopRequest = z.infer<typeof HostDesktopStopRequestSchema>;

export const HostDesktopFrameAckSchema = z.strictObject({
  type: z.literal("host.desktop.frame.ack"),
  sessionId: z.string().min(16).max(128),
  lastSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  decodeMs: z.number().nonnegative().max(60_000).optional(),
  requestKeyframe: z.boolean().optional(),
});
export type HostDesktopFrameAck = z.infer<typeof HostDesktopFrameAckSchema>;

export const HostDesktopInputRequestSchema = z.strictObject({
  type: z.literal("host.desktop.input"),
  sessionId: z.string().min(16).max(128),
  events: z.array(RemoteDesktopInputEventSchema).min(1).max(32),
});
export type HostDesktopInputRequest = z.infer<typeof HostDesktopInputRequestSchema>;

export const HostDesktopMicFrameRequestSchema = z.strictObject({
  type: z.literal("host.desktop.mic.frame"),
  sessionId: z.string().min(16).max(128),
  /** Base64-encoded 16-byte "ORBA" header + mono/stereo IMA ADPCM or PCM16LE audio payload. */
  dataBase64: z.string().min(16).max(24_576),
});
export type HostDesktopMicFrameRequest = z.infer<typeof HostDesktopMicFrameRequestSchema>;

export const RemoteDesktopCameraFacingSchema = z.enum(["front", "back"]);
export type RemoteDesktopCameraFacing = z.infer<typeof RemoteDesktopCameraFacingSchema>;

export const HostDesktopCameraFrameRequestSchema = z.strictObject({
  type: z.literal("host.desktop.camera.frame"),
  sessionId: z.string().min(16).max(128),
  /** Base64-encoded JPEG or Annex-B H.264 frame from mobile front/back camera (<= 256 KiB raw). */
  dataBase64: z.string().min(16).max(360_000),
  codec: z.enum(["jpeg", "h264"]).optional(),
  isKeyframe: z.boolean().optional(),
  width: z.number().int().positive().max(3840),
  height: z.number().int().positive().max(2160),
  rotation: z.number().int().min(0).max(270).optional(),
  facing: RemoteDesktopCameraFacingSchema.optional(),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type HostDesktopCameraFrameRequest = z.infer<typeof HostDesktopCameraFrameRequestSchema>;

export const RemoteDesktopClipboardPasteModeSchema = z.enum(["auto", "clipboard_only", "path_text"]);
export type RemoteDesktopClipboardPasteMode = z.infer<typeof RemoteDesktopClipboardPasteModeSchema>;

export const HostDesktopClipboardRequestSchema = z.strictObject({
  type: z.literal("host.desktop.clipboard"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  action: z.enum(["read", "write", "write_files"]),
  text: z.string().max(262_144).optional(),
  paths: z.array(z.string().min(1).max(4096)).min(1).max(16).optional(),
  paste: z.boolean().optional(),
  pasteMode: RemoteDesktopClipboardPasteModeSchema.optional(),
});
export type HostDesktopClipboardRequest = z.infer<typeof HostDesktopClipboardRequestSchema>;

// ── Host -> Device responses & events ──

export const HostDesktopStateMessageSchema = z.strictObject({
  type: z.literal("host.desktop.state"),
  requestId: z.string().min(1).max(128).optional(),
  platform: z.enum(["darwin", "win32", "linux", "other"]),
  policy: RemoteDesktopPolicySchema,
  permissions: RemoteDesktopPermissionsSchema,
  displays: z.array(RemoteDesktopDisplaySchema).max(16),
  supportedCodecs: z.array(RemoteDesktopCodecSchema).min(1).max(3),
  activeSessionId: z.string().min(16).max(128).nullable().optional(),
  activeDisplayId: z.string().min(1).max(128).nullable().optional(),
  activeCodec: RemoteDesktopCodecSchema.nullable().optional(),
  controlEnabled: z.boolean().optional(),
  audioEnabled: z.boolean().optional(),
  micEnabled: z.boolean().optional(),
  micSupported: z.boolean().optional(),
  micDeviceName: z.string().min(1).max(256).optional(),
  cameraEnabled: z.boolean().optional(),
  cameraSupported: z.boolean().optional(),
  cameraFacing: RemoteDesktopCameraFacingSchema.optional(),
  cameraDeviceName: z.string().min(1).max(256).optional(),
  clipboardSyncEnabled: z.boolean().optional(),
  transportMode: RemoteDesktopTransportModeSchema.optional(),
  targetBitrateKbps: z.number().int().positive().max(100_000).optional(),
  targetFps: z.number().int().positive().max(120).optional(),
  udpOffer: RemoteDesktopUdpOfferSchema.optional(),
  uploadDirectory: z.string().min(1).max(4096).optional(),
  stage: RemoteDesktopStageStateSchema.optional(),
  error: z.string().max(512).optional(),
});
export type HostDesktopStateMessage = z.infer<typeof HostDesktopStateMessageSchema>;

export const HostDesktopSessionEndedMessageSchema = z.strictObject({
  type: z.literal("host.desktop.ended"),
  sessionId: z.string().min(16).max(128),
  reason: z.enum(["stopped", "disabled", "replaced", "permission_denied", "helper_error", "disconnected"]),
  error: z.string().max(512).optional(),
});
export type HostDesktopSessionEndedMessage = z.infer<typeof HostDesktopSessionEndedMessageSchema>;

export const HostDesktopCursorMessageSchema = z.strictObject({
  type: z.literal("host.desktop.cursor"),
  sessionId: z.string().min(16).max(128),
  cursor: RemoteDesktopCursorStateSchema,
});
export type HostDesktopCursorMessage = z.infer<typeof HostDesktopCursorMessageSchema>;

export const HostDesktopClipboardResultMessageSchema = z.strictObject({
  type: z.literal("host.desktop.clipboard.result"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  ok: z.boolean(),
  text: z.string().max(262_144).optional(),
  paths: z.array(z.string().min(1).max(4096)).max(16).optional(),
  pasted: z.boolean().optional(),
  autoSync: z.boolean().optional(),
  error: z.string().max(512).optional(),
});
export type HostDesktopClipboardResultMessage = z.infer<typeof HostDesktopClipboardResultMessageSchema>;

export const HostDesktopNotificationEventMessageSchema = z.strictObject({
  type: z.literal("host.desktop.notification"),
  notificationId: z.string().min(1).max(256),
  appName: z.string().max(256).optional(),
  bundleId: z.string().max(256).optional(),
  appId: z.string().max(256).optional(),
  title: z.string().min(1).max(512),
  subtitle: z.string().max(512).optional(),
  body: z.string().max(2048).optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type HostDesktopNotificationEventMessage = z.infer<typeof HostDesktopNotificationEventMessageSchema>;

// ── Binary Media Frame Header ("ORBD", 20 bytes) ──
// Byte 0..3 : "ORBD" (0x4f 0x52 0x42 0x44)
// Byte 4    : codec (1 = h264 Annex-B, 2 = jpeg, 3 = hevc Annex-B)
// Byte 5    : flags (bit 0 = keyframe, bit 1 = end_of_gop)
// Byte 6..7 : frame width (uint16 BE)
// Byte 8..9 : frame height (uint16 BE)
// Byte 10..11: display logical scale * 100 (uint16 BE, e.g. 200 = 2.0x)
// Byte 12..15: sequence number (uint32 BE)
// Byte 16..19: capture monotonic timestamp ms low32 (uint32 BE)
// Byte 20..N : encoded frame bytes

export type RemoteDesktopMediaFrame = {
  codec: RemoteDesktopCodec;
  keyframe: boolean;
  width: number;
  height: number;
  scalePercent: number;
  seq: number;
  timestampMs: number;
  data: Uint8Array;
};

export function isRemoteDesktopTransferId(transferId: string): boolean {
  return transferId.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX);
}

export function encodeRemoteDesktopMediaFrame(frame: RemoteDesktopMediaFrame): Uint8Array {
  if (
    frame.width < 1 || frame.width > 65_535 ||
    frame.height < 1 || frame.height > 65_535 ||
    frame.scalePercent < 1 || frame.scalePercent > 65_535 ||
    !Number.isInteger(frame.seq) || frame.seq < 0 ||
    frame.data.byteLength < 1 ||
    frame.data.byteLength + REMOTE_DESKTOP_MEDIA_HEADER_BYTES > REMOTE_DESKTOP_MAX_FRAME_BYTES
  ) {
    throw new Error("invalid_remote_desktop_media_frame");
  }
  const out = new Uint8Array(REMOTE_DESKTOP_MEDIA_HEADER_BYTES + frame.data.byteLength);
  out.set(REMOTE_DESKTOP_MEDIA_MAGIC, 0);
  const view = new DataView(out.buffer);
  view.setUint8(4, frame.codec === "h264" ? 1 : frame.codec === "jpeg" ? 2 : 3);
  view.setUint8(5, frame.keyframe ? 1 : 0);
  view.setUint16(6, frame.width);
  view.setUint16(8, frame.height);
  view.setUint16(10, frame.scalePercent);
  view.setUint32(12, frame.seq >>> 0);
  view.setUint32(16, (Math.trunc(frame.timestampMs) >>> 0));
  out.set(frame.data, REMOTE_DESKTOP_MEDIA_HEADER_BYTES);
  return out;
}

export function decodeRemoteDesktopMediaFrame(input: Uint8Array): RemoteDesktopMediaFrame {
  if (input.byteLength <= REMOTE_DESKTOP_MEDIA_HEADER_BYTES || input.byteLength > REMOTE_DESKTOP_MAX_FRAME_BYTES) {
    throw new Error("invalid_remote_desktop_media_frame");
  }
  for (let i = 0; i < 4; i += 1) {
    if (input[i] !== REMOTE_DESKTOP_MEDIA_MAGIC[i]) {
      throw new Error("invalid_remote_desktop_media_frame");
    }
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const codecCode = view.getUint8(4);
  if (codecCode !== 1 && codecCode !== 2 && codecCode !== 3) {
    throw new Error("invalid_remote_desktop_media_frame");
  }
  const flags = view.getUint8(5);
  const width = view.getUint16(6);
  const height = view.getUint16(8);
  const scalePercent = view.getUint16(10);
  if (width < 1 || height < 1 || scalePercent < 1) {
    throw new Error("invalid_remote_desktop_media_frame");
  }
  const seq = view.getUint32(12);
  const timestampMs = view.getUint32(16);
  return {
    codec: codecCode === 1 ? "h264" : codecCode === 2 ? "jpeg" : "hevc",
    keyframe: (flags & 1) === 1,
    width,
    height,
    scalePercent,
    seq,
    timestampMs,
    data: input.subarray(REMOTE_DESKTOP_MEDIA_HEADER_BYTES),
  };
}

// ── Binary Audio Packet Header ("ORBA", 16 bytes) + IMA ADPCM Codec ──
// Byte 0..3 : "ORBA" (0x4f 0x52 0x42 0x41)
// Byte 4    : codec (1 = adpcm_ima, 2 = pcm16le)
// Byte 5    : channels (1 or 2)
// Byte 6..7 : sampleRate / 100 (uint16 BE, e.g. 320 = 32_000 Hz, 480 = 48_000 Hz)
// Byte 8..9 : sampleFrames per channel (uint16 BE, e.g. 640 or 960 for 20ms)
// Byte 10..11: audio sequence number (uint16 BE, wrapping)
// Byte 12..15: capture monotonic timestamp ms low32 (uint32 BE)
// Byte 16..N : encoded audio payload

export type RemoteDesktopAudioPacket = {
  codec: RemoteDesktopAudioCodec;
  channels: 1 | 2;
  sampleRate: number;
  sampleFrames: number;
  seq: number;
  timestampMs: number;
  data: Uint8Array;
};

export function isRemoteDesktopAudioPacket(input: Uint8Array): boolean {
  return (
    input.byteLength > REMOTE_DESKTOP_AUDIO_HEADER_BYTES &&
    input[0] === REMOTE_DESKTOP_AUDIO_MAGIC[0] &&
    input[1] === REMOTE_DESKTOP_AUDIO_MAGIC[1] &&
    input[2] === REMOTE_DESKTOP_AUDIO_MAGIC[2] &&
    input[3] === REMOTE_DESKTOP_AUDIO_MAGIC[3]
  );
}

export function encodeRemoteDesktopAudioPacket(packet: RemoteDesktopAudioPacket): Uint8Array {
  const sampleRateDiv100 = Math.round(packet.sampleRate / 100);
  if (
    (packet.channels !== 1 && packet.channels !== 2) ||
    sampleRateDiv100 < 80 ||
    sampleRateDiv100 > 1920 ||
    sampleRateDiv100 * 100 !== packet.sampleRate ||
    !Number.isInteger(packet.sampleFrames) ||
    packet.sampleFrames < 1 ||
    packet.sampleFrames > 8192 ||
    !Number.isInteger(packet.seq) ||
    packet.seq < 0 ||
    packet.data.byteLength < 1 ||
    packet.data.byteLength + REMOTE_DESKTOP_AUDIO_HEADER_BYTES > REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES
  ) {
    throw new Error("invalid_remote_desktop_audio_packet");
  }
  const out = new Uint8Array(REMOTE_DESKTOP_AUDIO_HEADER_BYTES + packet.data.byteLength);
  out.set(REMOTE_DESKTOP_AUDIO_MAGIC, 0);
  const view = new DataView(out.buffer);
  view.setUint8(4, packet.codec === "adpcm_ima" ? 1 : 2);
  view.setUint8(5, packet.channels);
  view.setUint16(6, sampleRateDiv100);
  view.setUint16(8, packet.sampleFrames);
  view.setUint16(10, packet.seq & 0xffff);
  view.setUint32(12, Math.trunc(packet.timestampMs) >>> 0);
  out.set(packet.data, REMOTE_DESKTOP_AUDIO_HEADER_BYTES);
  return out;
}

export function decodeRemoteDesktopAudioPacket(input: Uint8Array): RemoteDesktopAudioPacket {
  if (
    !isRemoteDesktopAudioPacket(input) ||
    input.byteLength > REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES
  ) {
    throw new Error("invalid_remote_desktop_audio_packet");
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const codecCode = view.getUint8(4);
  if (codecCode !== 1 && codecCode !== 2) {
    throw new Error("invalid_remote_desktop_audio_packet");
  }
  const channels = view.getUint8(5);
  if (channels !== 1 && channels !== 2) {
    throw new Error("invalid_remote_desktop_audio_packet");
  }
  const sampleRateDiv100 = view.getUint16(6);
  const sampleFrames = view.getUint16(8);
  if (sampleRateDiv100 < 80 || sampleRateDiv100 > 1920 || sampleFrames < 1 || sampleFrames > 8192) {
    throw new Error("invalid_remote_desktop_audio_packet");
  }
  const seq = view.getUint16(10);
  const timestampMs = view.getUint32(12);
  const payload = input.subarray(REMOTE_DESKTOP_AUDIO_HEADER_BYTES);
  const expectedBytes =
    codecCode === 1
      ? channels === 2
        ? 8 + sampleFrames
        : 4 + Math.ceil(sampleFrames / 2)
      : sampleFrames * channels * 2;
  if (payload.byteLength !== expectedBytes) {
    throw new Error("invalid_remote_desktop_audio_packet");
  }
  return {
    codec: codecCode === 1 ? "adpcm_ima" : "pcm16le",
    channels,
    sampleRate: sampleRateDiv100 * 100,
    sampleFrames,
    seq,
    timestampMs,
    data: payload,
  };
}

const IMA_INDEX_TABLE = Int8Array.from([-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]);
const IMA_STEP_TABLE = Int32Array.from([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
]);

export interface ImaAdpcmChannelState {
  predictor: number;
  stepIndex: number;
}

function encodeImaSample(sample: number, state: ImaAdpcmChannelState): number {
  const step = IMA_STEP_TABLE[state.stepIndex]!;
  let diff = sample - state.predictor;
  let sign = 0;
  if (diff < 0) {
    sign = 8;
    diff = -diff;
  }
  let code = 0;
  let vpdiff = step >> 3;
  if (diff >= step) {
    code |= 4;
    diff -= step;
    vpdiff += step;
  }
  const halfStep = step >> 1;
  if (diff >= halfStep) {
    code |= 2;
    diff -= halfStep;
    vpdiff += halfStep;
  }
  const quarterStep = step >> 2;
  if (diff >= quarterStep) {
    code |= 1;
    vpdiff += quarterStep;
  }
  let pred = sign !== 0 ? state.predictor - vpdiff : state.predictor + vpdiff;
  if (pred > 32767) pred = 32767;
  else if (pred < -32768) pred = -32768;
  state.predictor = pred;
  code |= sign;
  let nextIdx = state.stepIndex + IMA_INDEX_TABLE[code]!;
  if (nextIdx < 0) nextIdx = 0;
  else if (nextIdx > 88) nextIdx = 88;
  state.stepIndex = nextIdx;
  return code;
}

function decodeImaNibble(code: number, state: ImaAdpcmChannelState): number {
  const step = IMA_STEP_TABLE[state.stepIndex]!;
  let vpdiff = step >> 3;
  if ((code & 4) !== 0) vpdiff += step;
  if ((code & 2) !== 0) vpdiff += step >> 1;
  if ((code & 1) !== 0) vpdiff += step >> 2;
  let pred = (code & 8) !== 0 ? state.predictor - vpdiff : state.predictor + vpdiff;
  if (pred > 32767) pred = 32767;
  else if (pred < -32768) pred = -32768;
  state.predictor = pred;
  let nextIdx = state.stepIndex + IMA_INDEX_TABLE[code & 0x0f]!;
  if (nextIdx < 0) nextIdx = 0;
  else if (nextIdx > 88) nextIdx = 88;
  state.stepIndex = nextIdx;
  return pred;
}

export function encodeImaAdpcmStereo(
  interleavedPcm16: Int16Array,
  leftState: ImaAdpcmChannelState = { predictor: 0, stepIndex: 0 },
  rightState: ImaAdpcmChannelState = { predictor: 0, stepIndex: 0 },
): Uint8Array {
  if (interleavedPcm16.length < 2 || interleavedPcm16.length % 2 !== 0) {
    throw new Error("invalid_stereo_pcm_samples");
  }
  const sampleFrames = interleavedPcm16.length / 2;
  const out = new Uint8Array(8 + sampleFrames);
  const view = new DataView(out.buffer);
  leftState.predictor = Math.max(-32768, Math.min(32767, Math.trunc(leftState.predictor)));
  leftState.stepIndex = Math.max(0, Math.min(88, Math.trunc(leftState.stepIndex)));
  rightState.predictor = Math.max(-32768, Math.min(32767, Math.trunc(rightState.predictor)));
  rightState.stepIndex = Math.max(0, Math.min(88, Math.trunc(rightState.stepIndex)));
  view.setInt16(0, leftState.predictor, true);
  view.setUint8(2, leftState.stepIndex);
  view.setUint8(3, 0);
  view.setInt16(4, rightState.predictor, true);
  view.setUint8(6, rightState.stepIndex);
  view.setUint8(7, 0);
  for (let i = 0; i < sampleFrames; i += 1) {
    const l = encodeImaSample(interleavedPcm16[i * 2]!, leftState);
    const r = encodeImaSample(interleavedPcm16[i * 2 + 1]!, rightState);
    out[8 + i] = ((r & 0x0f) << 4) | (l & 0x0f);
  }
  return out;
}

export function encodeImaAdpcmMono(
  monoPcm16: Int16Array,
  state: ImaAdpcmChannelState = { predictor: 0, stepIndex: 0 },
): Uint8Array {
  if (monoPcm16.length < 1) {
    throw new Error("invalid_mono_pcm_samples");
  }
  const sampleFrames = monoPcm16.length;
  const out = new Uint8Array(4 + Math.ceil(sampleFrames / 2));
  const view = new DataView(out.buffer);
  state.predictor = Math.max(-32768, Math.min(32767, Math.trunc(state.predictor)));
  state.stepIndex = Math.max(0, Math.min(88, Math.trunc(state.stepIndex)));
  view.setInt16(0, state.predictor, true);
  view.setUint8(2, state.stepIndex);
  view.setUint8(3, 0);
  for (let i = 0; i < sampleFrames; i += 2) {
    const low = encodeImaSample(monoPcm16[i]!, state) & 0x0f;
    const high = i + 1 < sampleFrames ? (encodeImaSample(monoPcm16[i + 1]!, state) & 0x0f) : 0;
    out[4 + (i >> 1)] = (high << 4) | low;
  }
  return out;
}

export function decodeImaAdpcmPayload(
  payload: Uint8Array,
  channels: 1 | 2,
  sampleFrames: number,
): Int16Array {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (channels === 2) {
    if (payload.byteLength < 8 + sampleFrames) {
      throw new Error("invalid_adpcm_stereo_payload");
    }
    const left: ImaAdpcmChannelState = {
      predictor: view.getInt16(0, true),
      stepIndex: Math.min(88, view.getUint8(2)),
    };
    const right: ImaAdpcmChannelState = {
      predictor: view.getInt16(4, true),
      stepIndex: Math.min(88, view.getUint8(6)),
    };
    const out = new Int16Array(sampleFrames * 2);
    for (let i = 0; i < sampleFrames; i += 1) {
      const byte = payload[8 + i]!;
      out[i * 2] = decodeImaNibble(byte & 0x0f, left);
      out[i * 2 + 1] = decodeImaNibble((byte >> 4) & 0x0f, right);
    }
    return out;
  }
  const needed = 4 + Math.ceil(sampleFrames / 2);
  if (payload.byteLength < needed) {
    throw new Error("invalid_adpcm_mono_payload");
  }
  const mono: ImaAdpcmChannelState = {
    predictor: view.getInt16(0, true),
    stepIndex: Math.min(88, view.getUint8(2)),
  };
  const out = new Int16Array(sampleFrames);
  for (let i = 0; i < sampleFrames; i += 1) {
    const byte = payload[4 + (i >> 1)]!;
    const nibble = (i & 1) === 0 ? byte & 0x0f : (byte >> 4) & 0x0f;
    out[i] = decodeImaNibble(nibble, mono);
  }
  return out;
}

// ── RFC 5389 / 8489 Minimal STUN Binding Codec & China/Campus NAT Classifier ──

export const STUN_MAGIC_COOKIE = 0x2112a442;
export const STUN_HEADER_BYTES = 20;
export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_SUCCESS_RESPONSE = 0x0101;
export const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
export const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;

export const DEFAULT_CHINA_STUN_SERVERS: ReadonlyArray<{ host: string; port: number }> = Object.freeze([
  { host: "stun.miwifi.com", port: 3478 },
  { host: "stun.chat.bilibili.com", port: 3478 },
  { host: "stun.hitv.com", port: 3478 },
  { host: "stun.douyucdn.cn", port: 18000 },
]);

export interface StunMappedEndpoint {
  transactionId: Uint8Array;
  address: string;
  port: number;
  family: "ipv4" | "ipv6";
}

export function isStunPacket(buf: Uint8Array): boolean {
  if (buf.byteLength < STUN_HEADER_BYTES) return false;
  if ((buf[0]! & 0xc0) !== 0) return false;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return view.getUint32(4) === STUN_MAGIC_COOKIE;
}

export function encodeStunBindingRequest(transactionId?: Uint8Array): Uint8Array {
  if (transactionId && transactionId.byteLength !== 12) {
    throw new Error("STUN transactionId must be 12 bytes");
  }
  const out = new Uint8Array(STUN_HEADER_BYTES);
  const view = new DataView(out.buffer);
  view.setUint16(0, STUN_BINDING_REQUEST);
  view.setUint16(2, 0);
  view.setUint32(4, STUN_MAGIC_COOKIE);
  if (transactionId) {
    out.set(transactionId, 8);
  } else {
    for (let i = 8; i < 20; i += 1) {
      out[i] = Math.floor(Math.random() * 256);
    }
  }
  return out;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return undefined;
  return nums as [number, number, number, number];
}

function parseIpv6Bytes(ip: string): Uint8Array | undefined {
  const clean = ip.trim().split("%")[0]!;
  if (!clean.includes(":")) return undefined;
  const halves = clean.split("::");
  if (halves.length > 2) return undefined;
  const parseGroups = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (i === tokens.length - 1 && tok.includes(".")) {
        const v4 = parseIpv4Octets(tok);
        if (!v4) return undefined;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return undefined;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };
  const left = parseGroups(halves[0]!);
  if (!left) return undefined;
  let full: number[];
  if (halves.length === 2) {
    const right = parseGroups(halves[1]!);
    if (!right) return undefined;
    const fill = 8 - left.length - right.length;
    if (fill < 1) return undefined;
    full = [...left, ...new Array<number>(fill).fill(0), ...right];
  } else {
    if (left.length !== 8) return undefined;
    full = left;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (full[i]! >> 8) & 0xff;
    bytes[i * 2 + 1] = full[i]! & 0xff;
  }
  return bytes;
}

function formatIpv6Bytes(bytes: Uint8Array): { address: string; family: "ipv4" | "ipv6" } {
  // Unmap IPv4-mapped IPv6 ::ffff:a.b.c.d (Tailscale #5602 safeguard)
  let isV4Mapped = bytes[10] === 0xff && bytes[11] === 0xff;
  for (let i = 0; i < 10 && isV4Mapped; i += 1) {
    if (bytes[i] !== 0) isV4Mapped = false;
  }
  if (isV4Mapped) {
    return {
      address: `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`,
      family: "ipv4",
    };
  }
  const groups: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    groups.push((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!);
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart < 0) curStart = i;
      curLen += 1;
      if (curLen > bestLen && curLen >= 2) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestStart < 0) {
    return { address: groups.map((g) => g.toString(16)).join(":"), family: "ipv6" };
  }
  const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(":");
  return { address: `${left}::${right}`, family: "ipv6" };
}

export function decodeStunBindingRequest(buf: Uint8Array): Uint8Array | undefined {
  if (!isStunPacket(buf)) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const msgType = view.getUint16(0);
  const msgLen = view.getUint16(2);
  if (msgType !== STUN_BINDING_REQUEST) return undefined;
  if (STUN_HEADER_BYTES + msgLen > buf.byteLength) return undefined;
  return Uint8Array.from(buf.subarray(8, 20));
}

export function encodeStunBindingSuccessResponse(
  transactionId: Uint8Array,
  address: string,
  port: number,
): Uint8Array {
  if (transactionId.byteLength !== 12 || port < 1 || port > 65_535) {
    throw new Error("Invalid STUN response parameters");
  }
  const unmappedV4 = address.toLowerCase().startsWith("::ffff:")
    ? parseIpv4Octets(address.slice(7))
    : parseIpv4Octets(address);

  const cookieBytes = new Uint8Array([0x21, 0x12, 0xa4, 0x42]);
  if (unmappedV4) {
    const attrLen = 8;
    const out = new Uint8Array(STUN_HEADER_BYTES + 4 + attrLen);
    const view = new DataView(out.buffer);
    view.setUint16(0, STUN_BINDING_SUCCESS_RESPONSE);
    view.setUint16(2, 4 + attrLen);
    view.setUint32(4, STUN_MAGIC_COOKIE);
    out.set(transactionId, 8);
    view.setUint16(20, STUN_ATTR_XOR_MAPPED_ADDRESS);
    view.setUint16(22, attrLen);
    out[24] = 0;
    out[25] = 0x01; // IPv4
    view.setUint16(26, (port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff);
    for (let i = 0; i < 4; i += 1) {
      out[28 + i] = unmappedV4[i]! ^ cookieBytes[i]!;
    }
    return out;
  }

  const v6Bytes = parseIpv6Bytes(address);
  if (!v6Bytes) {
    throw new Error(`Invalid STUN IP address: ${address}`);
  }
  const attrLen = 20;
  const out = new Uint8Array(STUN_HEADER_BYTES + 4 + attrLen);
  const view = new DataView(out.buffer);
  view.setUint16(0, STUN_BINDING_SUCCESS_RESPONSE);
  view.setUint16(2, 4 + attrLen);
  view.setUint32(4, STUN_MAGIC_COOKIE);
  out.set(transactionId, 8);
  view.setUint16(20, STUN_ATTR_XOR_MAPPED_ADDRESS);
  view.setUint16(22, attrLen);
  out[24] = 0;
  out[25] = 0x02; // IPv6
  view.setUint16(26, (port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff);
  for (let i = 0; i < 4; i += 1) {
    out[28 + i] = v6Bytes[i]! ^ cookieBytes[i]!;
  }
  for (let i = 0; i < 12; i += 1) {
    out[32 + i] = v6Bytes[4 + i]! ^ transactionId[i]!;
  }
  return out;
}

export function decodeStunBindingResponse(
  buf: Uint8Array,
  expectedTransactionId?: Uint8Array,
): StunMappedEndpoint | undefined {
  if (!isStunPacket(buf)) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const msgType = view.getUint16(0);
  const msgLen = view.getUint16(2);
  if (msgType !== STUN_BINDING_SUCCESS_RESPONSE || STUN_HEADER_BYTES + msgLen > buf.byteLength) {
    return undefined;
  }
  const txId = Uint8Array.from(buf.subarray(8, 20));
  if (expectedTransactionId) {
    if (expectedTransactionId.byteLength !== 12) return undefined;
    for (let i = 0; i < 12; i += 1) {
      if (txId[i] !== expectedTransactionId[i]) return undefined;
    }
  }

  const cookieBytes = new Uint8Array([0x21, 0x12, 0xa4, 0x42]);
  let fallbackMapped: StunMappedEndpoint | undefined;
  let offset = STUN_HEADER_BYTES;
  const end = STUN_HEADER_BYTES + msgLen;
  while (offset + 4 <= end) {
    const attrType = view.getUint16(offset);
    const attrLen = view.getUint16(offset + 2);
    const valStart = offset + 4;
    const valEnd = valStart + attrLen;
    if (valEnd > end) break;

    if (
      (attrType === STUN_ATTR_XOR_MAPPED_ADDRESS || attrType === STUN_ATTR_MAPPED_ADDRESS) &&
      attrLen >= 8
    ) {
      const isXor = attrType === STUN_ATTR_XOR_MAPPED_ADDRESS;
      const familyByte = buf[valStart + 1]!;
      const rawPort = view.getUint16(valStart + 2);
      const port = isXor ? ((rawPort ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff) : rawPort;
      if (port >= 1 && port <= 65_535) {
        if (familyByte === 0x01 && attrLen >= 8) {
          const octets = [0, 1, 2, 3].map((i) =>
            isXor ? (buf[valStart + 4 + i]! ^ cookieBytes[i]!) : buf[valStart + 4 + i]!,
          );
          const parsed: StunMappedEndpoint = {
            transactionId: txId,
            address: `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`,
            port,
            family: "ipv4",
          };
          if (isXor) return parsed;
          fallbackMapped ??= parsed;
        } else if (familyByte === 0x02 && attrLen >= 20) {
          const rawAddr = new Uint8Array(16);
          for (let i = 0; i < 16; i += 1) {
            const mask = i < 4 ? cookieBytes[i]! : txId[i - 4]!;
            rawAddr[i] = isXor ? (buf[valStart + 4 + i]! ^ mask) : buf[valStart + 4 + i]!;
          }
          const formatted = formatIpv6Bytes(rawAddr);
          const parsed: StunMappedEndpoint = {
            transactionId: txId,
            address: formatted.address,
            port,
            family: formatted.family,
          };
          if (isXor) return parsed;
          fallbackMapped ??= parsed;
        }
      }
    }
    offset = valStart + ((attrLen + 3) & ~3);
  }
  return fallbackMapped;
}

export function extractStunHostFromServerKey(serverKey: string | undefined): string | undefined {
  if (!serverKey) return undefined;
  const lastSeg = serverKey.split("|").at(-1)?.trim();
  if (!lastSeg) return undefined;
  const colonIdx = lastSeg.lastIndexOf(":");
  const host = (colonIdx > 0 ? lastSeg.slice(0, colonIdx) : lastSeg).trim().toLowerCase();
  return host || undefined;
}

function hasSameHostConstantPortSample(
  samples: ReadonlyArray<{ address: string; port: number; serverKey?: string | undefined }>,
  targetIp: string,
): boolean {
  const byHost = new Map<string, Map<string, number>>();
  for (const s of samples) {
    if (s.address !== targetIp || !s.serverKey) continue;
    const host = extractStunHostFromServerKey(s.serverKey);
    if (!host) continue;
    let hostEntries = byHost.get(host);
    if (!hostEntries) {
      hostEntries = new Map();
      byHost.set(host, hostEntries);
    }
    for (const [otherKey, otherPort] of hostEntries.entries()) {
      if (otherKey !== s.serverKey && otherPort === s.port) {
        return true;
      }
    }
    hostEntries.set(s.serverKey, s.port);
  }
  return false;
}

/**
 * Classifies endpoint mapping behavior across 2+ STUN Binding Responses from the same local socket
 * using a strict falsification hierarchy:
 * 1. Multi-WAN IP pool (`|{s.address}| > 1`) -> `"hard_sym"` (cannot be single-port cone or linear easy_sym)
 * 2. All mapped ports identical -> `"cone"` (EIM: NAT1 / NAT2 / NAT3)
 * 3. Dual-port STUN on the SAME server host (`34780` vs `34781`) maps to the exact same external port ->
 *    `"easy_sym"` with `portDelta: 0` (RFC 4787 Address-Dependent, Port-Independent Mapping `ADM`)
 * 4. Every non-zero adjacent step has the same sign and `1 <= |step| <= 16` across all samples ->
 *    `"easy_sym"` with `portDelta` (sequential delta NAT4; any large jump falsifies sequential prediction)
 * 5. Otherwise -> `"hard_sym"` (`APDM`)
 */
export function classifyDualStunSamples(
  samples: ReadonlyArray<{ address: string; port: number; serverKey?: string | undefined }>,
): { natKind: RemoteDesktopNatKind; portDelta?: number } {
  if (samples.length < 2) {
    return { natKind: "unknown" };
  }
  const ip0 = samples[0]!.address;
  if (samples.some((s) => s.address !== ip0)) {
    return { natKind: "hard_sym" };
  }
  const p0 = samples[0]!.port;
  if (samples.every((s) => s.port === p0)) {
    return { natKind: "cone" };
  }
  if (hasSameHostConstantPortSample(samples, ip0)) {
    return { natKind: "easy_sym", portDelta: 0 };
  }
  let firstDelta = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const step = samples[i]!.port - samples[i - 1]!.port;
    if (step === 0) continue;
    if (Math.abs(step) > 16) {
      return { natKind: "hard_sym" };
    }
    if (firstDelta === 0) {
      firstDelta = step;
    } else if (Math.sign(step) !== Math.sign(firstDelta)) {
      return { natKind: "hard_sym" };
    }
  }
  if (firstDelta !== 0) {
    return { natKind: "easy_sym", portDelta: firstDelta };
  }
  return { natKind: "hard_sym" };
}

export const REMOTE_DESKTOP_BIRTHDAY_AUX_SOCKETS = 96;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_DELAY_MS = 20;
export const REMOTE_DESKTOP_BIRTHDAY_UNKNOWN_OPENER_DELAY_MS = 220;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_BATCH_SIZE = 4;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_BATCH_INTERVAL_MS = 5;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_WAVE2_DELAY_MS = 180;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_WAVE1_TTL = 3;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_SHORT_TTL = 5;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_REFRESH1_TTL = 7;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_DEFAULT_TTL = 64;

/**
 * Stepped Adaptive Short-TTL schedule (`TTL = 3 -> 5 -> 7 -> 64`) for `hard_sym` 96-socket CGNAT hole-opening:
 * - `"wave1"` (`+20ms`): `TTL = 3` opens 2–3 hop 5G UPF/CGNAT pinholes while staying completely invisible to
 *   4-hop same-city / same-ISP `nf_conntrack` firewalls (`0` `UNREPLIED` entries created).
 * - `"wave2"` (`+180ms`): `TTL = 5` crosses 4–5 hop nested router + CGNAT before the remote scanner starts (`340ms/520ms`).
 * - Refresh `1` (`+1.6s`): `TTL = 7` opens 6–7 hop deep enterprise/hotel/dorm CGNATs while expiring before 10–14 hop WAN peers.
 * - Refreshes `2..5` (`+3.2s..+8.0s`): `TTL = 64` full-reach fallback (also restored immediately upon winner nomination).
 */
export function birthdayOpenerTtlForStage(
  stage: "wave1" | "wave2" | number,
  useShortTtl: boolean,
): number {
  if (!useShortTtl) return REMOTE_DESKTOP_BIRTHDAY_OPENER_DEFAULT_TTL;
  if (stage === "wave1") return REMOTE_DESKTOP_BIRTHDAY_OPENER_WAVE1_TTL;
  if (stage === "wave2") return REMOTE_DESKTOP_BIRTHDAY_OPENER_SHORT_TTL;
  if (typeof stage === "number" && stage <= 1) return REMOTE_DESKTOP_BIRTHDAY_OPENER_REFRESH1_TTL;
  return REMOTE_DESKTOP_BIRTHDAY_OPENER_DEFAULT_TTL;
}
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_REFRESH_MS = 1_600;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_MAX_REFRESHES = 5;
export const REMOTE_DESKTOP_BIRTHDAY_OPENER_EXHAUST_GRACE_MS = 2_500;
export const REMOTE_DESKTOP_BIRTHDAY_SCAN_DELAY_MS = 340;
export const REMOTE_DESKTOP_BIRTHDAY_UNKNOWN_SCAN_DELAY_MS = 460;
export const REMOTE_DESKTOP_BIRTHDAY_SCAN_BATCH_SIZE = 4;
export const REMOTE_DESKTOP_BIRTHDAY_SCAN_INTERVAL_MS = 10;
export const REMOTE_DESKTOP_BIRTHDAY_SCAN_MAX_PROBES = 2_496;

export interface BuildBirthdayScanPortsOptions {
  basePorts?: readonly number[];
  excludedPorts?: Iterable<number>;
  maxProbes?: number;
  seed?: number;
}

/**
 * Builds a campus-IDS-safe UDP port scan schedule across `1024..65535` (excluding IPSec NAT-T `4500`)
 * for Asymmetric Birthday Collision (`cone` single-socket scanner <-> `hard_sym` 96-socket opener):
 * 1. Spirals the 256-aligned PBA block of `basePorts[0]` plus the 64-aligned PBA blocks of additional
 *    observed STUN `basePorts[1..3]`, then probes 2 mod-64 lattice offsets (`phase1`, `phase1 + 32`)
 *    across the `±24` neighboring 64-port PBA blocks around every observed STUN port (hitting China Mobile
 *    Huawei/ZTE 64-port PBA block jumps in `< 0.9s`).
 * 2. Sweeps a 64-aligned Three-Phase Shifted Lattice across all `1,008` hardware 64-port PBA blocks
 *    (`1024 + b * 64 = 64 * (b + 16)` covering `1024..65535` with zero mod-64 phase drift), guaranteeing
 *    100% deterministic pigeonhole collision against 96 sequential-within-64-block CGNAT ports while
 *    preserving distinct uniform coverage against pure-random 64K CGNATs.
 */
export function buildBirthdayScanPorts(
  options: BuildBirthdayScanPortsOptions = {},
): Uint16Array {
  const maxProbes = Math.max(0, Math.min(8_192, options.maxProbes ?? REMOTE_DESKTOP_BIRTHDAY_SCAN_MAX_PROBES));
  if (maxProbes === 0) return new Uint16Array(0);

  const isExcluded = new Uint8Array(65_536);
  isExcluded[4_500] = 1;
  if (options.excludedPorts) {
    for (const p of options.excludedPorts) {
      if (Number.isInteger(p) && p >= 1024 && p <= 65_535) {
        isExcluded[p] = 1;
      }
    }
  }

  const validBases: number[] = [];
  for (const rawBase of options.basePorts ?? []) {
    if (!Number.isInteger(rawBase) || rawBase < 1024 || rawBase > 65_535) continue;
    if (!validBases.includes(rawBase)) {
      validBases.push(rawBase);
      if (validBases.length >= 6) break;
    }
  }

  const isEmitted = new Uint8Array(65_536);
  const out: number[] = [];
  const tryEmit = (port: number): void => {
    if (out.length >= maxProbes || port < 1024 || port > 65_535) return;
    if (isExcluded[port] || isEmitted[port]) return;
    isEmitted[port] = 1;
    out.push(port);
  };

  if (validBases.length > 0) {
    const primaryBase = validBases[0]!;
    const blockStart = Math.max(1024, primaryBase & ~0xff);
    const blockEnd = Math.min(65_535, (primaryBase & ~0xff) + 255);
    for (let step = 0; step <= 255 && out.length < maxProbes; step += 1) {
      const plus = primaryBase + step;
      if (plus >= blockStart && plus <= blockEnd) tryEmit(plus);
      if (step > 0) {
        const minus = primaryBase - step;
        if (minus >= blockStart && minus <= blockEnd) tryEmit(minus);
      }
    }
    for (let bIdx = 1; bIdx < validBases.length && out.length < maxProbes; bIdx += 1) {
      const extraBase = validBases[bIdx]!;
      const bStart = Math.max(1024, extraBase & ~63);
      const bEnd = Math.min(65_535, (extraBase & ~63) + 63);
      for (let step = 0; step <= 63 && out.length < maxProbes; step += 1) {
        const plus = extraBase + step;
        if (plus >= bStart && plus <= bEnd) tryEmit(plus);
        if (step > 0) {
          const minus = extraBase - step;
          if (minus >= bStart && minus <= bEnd) tryEmit(minus);
        }
      }
    }
  }

  let rng = ((options.seed ?? ((Math.random() * 0xffff_ffff) >>> 0)) || 0x9e37_79b9) >>> 0;
  const nextRand = (limit: number): number => {
    let x = rng | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    rng = x >>> 0;
    return rng % limit;
  };

  // 64-aligned 1,008-bucket lattice (`stride = 64`, `1024 + b * 64` covering `1024..65535` exact):
  // zero mod-64 drift across PBA block jumps; `[r..63] U [0..min(63, 31+r)] = [0..63]` guarantees
  // Pass 1 (`phase1`) + Pass 2 (`phase1 + 32`) deterministically hit 96 PBA-allocated 5G CGNAT ports.
  const stride = 64;
  const bucketCount = 1_008;
  const phase1 = nextRand(stride);
  const phase2 = (phase1 + 32) & 63;
  const phase3 = (phase1 + 16) & 63;

  const emitBucketPhase = (bucketIdx: number, phase: number): void => {
    if (out.length >= maxProbes) return;
    const bucketBase = 1024 + bucketIdx * stride;
    if (isEmitted[bucketBase + phase]) return;
    for (let d = 0; d < stride; d += 1) {
      const cand = bucketBase + ((phase + d) & 63);
      if (!isExcluded[cand] && !isEmitted[cand]) {
        tryEmit(cand);
        return;
      }
    }
  };

  if (validBases.length > 0 && out.length < maxProbes) {
    for (const phase of [phase1, phase2]) {
      for (let delta = 1; delta <= 24 && out.length < maxProbes; delta += 1) {
        for (const rawBase of validBases) {
          if (out.length >= maxProbes) break;
          const baseBucket = (rawBase - 1024) >> 6;
          if (baseBucket + delta < bucketCount) emitBucketPhase(baseBucket + delta, phase);
          if (baseBucket - delta >= 0) emitBucketPhase(baseBucket - delta, phase);
        }
      }
    }
  }

  const buckets = new Uint16Array(bucketCount);
  for (let i = 0; i < bucketCount; i += 1) buckets[i] = i;
  for (const phase of [phase1, phase2, phase3]) {
    if (out.length >= maxProbes) break;
    for (let i = 0; i < bucketCount - 1; i += 1) {
      const j = i + nextRand(bucketCount - i);
      const tmp = buckets[i]!;
      buckets[i] = buckets[j]!;
      buckets[j] = tmp;
    }
    for (let i = 0; i < bucketCount && out.length < maxProbes; i += 1) {
      emitBucketPhase(buckets[i]!, phase);
    }
  }

  if (out.length < maxProbes) {
    const pool = new Uint16Array(64_512);
    let poolLen = 0;
    for (let port = 1024; port <= 65_535; port += 1) {
      if (!isExcluded[port] && !isEmitted[port]) {
        pool[poolLen] = port;
        poolLen += 1;
      }
    }
    let randomCursor = 0;
    while (out.length < maxProbes && randomCursor < poolLen) {
      const pickIdx = randomCursor + nextRand(bucketCount > 0 ? poolLen - randomCursor : 1);
      const chosen = pool[pickIdx]!;
      pool[pickIdx] = pool[randomCursor]!;
      randomCursor += 1;
      isEmitted[chosen] = 1;
      out.push(chosen);
    }
  }

  return Uint16Array.from(out);
}

/**
 * Default non-3478 UDP ports for Orbis Relay's built-in Dual-Port RFC 5389 STUN responder,
 * bypassing university campus firewalls that block external `UDP 3478`.
 */
export const DEFAULT_ORBIS_RELAY_STUN_PORTS = [34780, 34781] as const;

export function extractRelayStunServers(
  relayUrl: string | undefined,
  options: { ports?: readonly number[]; allowLoopback?: boolean } = {},
): Array<{ host: string; port: number }> {
  if (!relayUrl || !relayUrl.trim()) return [];
  let hostname: string;
  try {
    const parsed = new URL(relayUrl.trim());
    hostname = parsed.hostname.replace(/^\[|\]$/g, "").trim();
  } catch {
    return [];
  }
  if (!hostname) return [];
  const lower = hostname.toLowerCase();
  const isLoopback =
    lower === "localhost" ||
    lower === "::1" ||
    lower.startsWith("127.") ||
    lower === "0.0.0.0";
  if (isLoopback && !options.allowLoopback) {
    return [];
  }
  const ports = options.ports ?? DEFAULT_ORBIS_RELAY_STUN_PORTS;
  return ports
    .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65_535)
    .map((port) => ({ host: hostname, port }));
}

// ── RFC 6886 NAT-PMP Local Sub-Router Port Mapping Codec (Lab / Home Sub-Router Traversal) ──

export const NAT_PMP_PORT = 5351;

export function encodeNatPmpExternalAddressRequest(): Uint8Array {
  return new Uint8Array([0x00, 0x00]);
}

export function decodeNatPmpExternalAddressResponse(buf: Uint8Array): string | undefined {
  if (buf.byteLength < 12) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[0]!;
  const op = buf[1]!;
  const resultCode = view.getUint16(2);
  if (version !== 0 || op !== 128 || resultCode !== 0) return undefined;
  const a = buf[8]!;
  const b = buf[9]!;
  const c = buf[10]!;
  const d = buf[11]!;
  if (a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254)) return undefined;
  return `${a}.${b}.${c}.${d}`;
}

export function encodeNatPmpUdpMappingRequest(
  internalPort: number,
  suggestedExternalPort = internalPort,
  lifetimeSec = 3600,
): Uint8Array {
  if (internalPort < 1 || internalPort > 65_535) {
    throw new Error(`Invalid NAT-PMP internalPort: ${internalPort}`);
  }
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  out[0] = 0; // version 0
  out[1] = 1; // opcode 1 = UDP mapping
  view.setUint16(2, 0);
  view.setUint16(4, internalPort);
  view.setUint16(6, Math.min(65_535, Math.max(0, suggestedExternalPort)));
  view.setUint32(8, Math.max(0, Math.floor(lifetimeSec)) >>> 0);
  return out;
}

export function decodeNatPmpUdpMappingResponse(
  buf: Uint8Array,
  expectedInternalPort?: number,
): { internalPort: number; mappedExternalPort: number; lifetimeSec: number } | undefined {
  if (buf.byteLength < 16) return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[0]!;
  const op = buf[1]!;
  const resultCode = view.getUint16(2);
  if (version !== 0 || op !== 129 || resultCode !== 0) return undefined;
  const internalPort = view.getUint16(8);
  const mappedExternalPort = view.getUint16(10);
  const lifetimeSec = view.getUint32(12);
  if (internalPort < 1 || mappedExternalPort < 1) return undefined;
  if (expectedInternalPort !== undefined && internalPort !== expectedInternalPort) return undefined;
  return { internalPort, mappedExternalPort, lifetimeSec };
}

