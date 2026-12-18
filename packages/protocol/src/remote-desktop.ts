import { z } from "zod";

/** ADR-0117 capability token advertising Remote Desktop viewing and input support. */
export const HOST_FEATURE_REMOTE_DESKTOP = "host.desktop.v1";

/** Runtime identifier embedded in ArtifactChunkFrame envelopes carrying desktop video frames. */
export const REMOTE_DESKTOP_BINARY_RUNTIME_ID = "host:desktop";
/** Prefix for transferId values identifying active remote desktop stream sessions. */
export const REMOTE_DESKTOP_TRANSFER_PREFIX = "orbis-desktop:";

export const REMOTE_DESKTOP_MEDIA_MAGIC = Uint8Array.from([0x4f, 0x52, 0x42, 0x44]); // "ORBD"
export const REMOTE_DESKTOP_MEDIA_HEADER_BYTES = 20;
export const REMOTE_DESKTOP_MAX_FRAME_BYTES = 960 * 1024;

export const RemoteDesktopCodecSchema = z.enum(["h264", "jpeg"]);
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
});
export type RemoteDesktopPolicy = z.infer<typeof RemoteDesktopPolicySchema>;

export const RemoteDesktopUdpCandidateSchema = z.strictObject({
  address: z.string().min(1).max(128),
  port: z.number().int().min(1).max(65_535),
  family: z.enum(["ipv4", "ipv6"]),
});
export type RemoteDesktopUdpCandidate = z.infer<typeof RemoteDesktopUdpCandidateSchema>;

export const RemoteDesktopUdpOfferSchema = z.strictObject({
  /** 32-byte session AEAD key encoded in base64url (no padding). */
  sessionKey: z.string().min(42).max(64).regex(/^[A-Za-z0-9_-]+$/),
  token: z.string().min(16).max(64).regex(/^[A-Za-z0-9_-]+$/),
  candidates: z.array(RemoteDesktopUdpCandidateSchema).max(16),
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
    modifiers: z.array(z.enum(["shift", "ctrl", "alt", "meta"])).max(4).optional(),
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

export const HostDesktopStartRequestSchema = z.strictObject({
  type: z.literal("host.desktop.start"),
  requestId: z.string().min(1).max(128),
  /** Must start with `orbis-desktop:`. */
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX), {
    message: "sessionId must start with orbis-desktop:",
  }),
  displayId: z.string().min(1).max(128).optional(),
  quality: RemoteDesktopQualityPresetSchema.default("auto"),
  maxDimension: z.number().int().min(320).max(3840).optional(),
  maxFps: z.number().int().min(1).max(60).optional(),
  preferredCodecs: z.array(RemoteDesktopCodecSchema).min(1).max(2).optional(),
  controlEnabled: z.boolean().default(false),
  udpCandidates: z.array(RemoteDesktopUdpCandidateSchema).max(16).optional(),
});
export type HostDesktopStartRequest = z.infer<typeof HostDesktopStartRequestSchema>;

export const HostDesktopConfigureRequestSchema = z.strictObject({
  type: z.literal("host.desktop.configure"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  displayId: z.string().min(1).max(128).optional(),
  quality: RemoteDesktopQualityPresetSchema.optional(),
  maxDimension: z.number().int().min(320).max(3840).optional(),
  maxFps: z.number().int().min(1).max(60).optional(),
  controlEnabled: z.boolean().optional(),
  requestKeyframe: z.boolean().optional(),
  udpCandidates: z.array(RemoteDesktopUdpCandidateSchema).max(16).optional(),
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

export const HostDesktopClipboardRequestSchema = z.strictObject({
  type: z.literal("host.desktop.clipboard"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  action: z.enum(["read", "write"]),
  text: z.string().max(262_144).optional(),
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
  supportedCodecs: z.array(RemoteDesktopCodecSchema).min(1).max(2),
  activeSessionId: z.string().min(16).max(128).nullable().optional(),
  activeDisplayId: z.string().min(1).max(128).nullable().optional(),
  activeCodec: RemoteDesktopCodecSchema.nullable().optional(),
  transportMode: RemoteDesktopTransportModeSchema.optional(),
  targetBitrateKbps: z.number().int().positive().max(50_000).optional(),
  targetFps: z.number().int().positive().max(60).optional(),
  udpOffer: RemoteDesktopUdpOfferSchema.optional(),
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
  error: z.string().max(512).optional(),
});
export type HostDesktopClipboardResultMessage = z.infer<typeof HostDesktopClipboardResultMessageSchema>;

// ── Binary Media Frame Header ("ORBD", 20 bytes) ──
// Byte 0..3 : "ORBD" (0x4f 0x52 0x42 0x44)
// Byte 4    : codec (1 = h264 Annex-B, 2 = jpeg)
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
  view.setUint8(4, frame.codec === "h264" ? 1 : 2);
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
  if (codecCode !== 1 && codecCode !== 2) {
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
    codec: codecCode === 1 ? "h264" : "jpeg",
    keyframe: (flags & 1) === 1,
    width,
    height,
    scalePercent,
    seq,
    timestampMs,
    data: input.subarray(REMOTE_DESKTOP_MEDIA_HEADER_BYTES),
  };
}
