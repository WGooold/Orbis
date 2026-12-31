import { randomBytes } from "node:crypto";
import { realpathSync as nodeRealpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  HOST_FEATURE_DESKTOP_HEVC,
  HOST_FEATURE_DESKTOP_NOTIFICATIONS,
  HOST_FEATURE_DESKTOP_STAGE,
  HOST_FEATURE_DESKTOP_STAGE_PLUGINS,
  HOST_FEATURE_P2P_V2,
  HostDesktopFrameAckSchema,
  HostDesktopInputRequestSchema,
  HostDesktopMicFrameRequestSchema,
  HostDesktopCameraFrameRequestSchema,
  HostDesktopStagePluginActionRequestSchema,
  HostDesktopStageTextCommitRequestSchema,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_BINARY_RUNTIME_ID,
  REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES,
  REMOTE_DESKTOP_TRANSFER_PREFIX,
  encodeArtifactChunkFrame,
  isRemoteDesktopAudioPacket,
  type DeviceE2ePayload,
  type HostDesktopClipboardRequest,
  type HostDesktopConfigureRequest,
  type HostDesktopFrameAck,
  type HostDesktopInputRequest,
  type HostDesktopMicFrameRequest,
  type HostDesktopCameraFrameRequest,
  type RemoteDesktopCameraFacing,
  type HostDesktopNotificationsSetRequest,
  type HostDesktopStageLauncherListRequest,
  type HostDesktopStageMenuInvokeRequest,
  type HostDesktopStageMenuListRequest,
  type HostDesktopStagePluginActionRequest,
  type HostDesktopStageTextCommitRequest,
  type HostDesktopStageWindowActionRequest,
  type HostDesktopStartRequest,
  type HostDesktopStateMessage,
  type HostDesktopStateReadRequest,
  type HostDesktopStopRequest,
  type PathKind,
  type RelayToDeviceMessage,
  type RemoteDesktopAudioPacket,
  type RemoteDesktopCodec,
  type RemoteDesktopCursorState,
  type RemoteDesktopDisplay,
  type RemoteDesktopMediaFrame,
  type RemoteDesktopPermissions,
  type RemoteDesktopQualityPreset,
  type RemoteDesktopStageMode,
  type RemoteDesktopStageViewport,
  type RemoteDesktopTransportMode,
  type RemoteDesktopUdpOffer,
} from "@orbis/protocol";
import {
  RemoteDesktopHelperClient,
  type DesktopHelperAnnotateShape,
  type DesktopHelperDriver,
  type DesktopHelperEnrichedInputEvent,
  type DesktopHelperNotificationEvent,
  type DesktopHelperProbeResult,
  type DesktopHelperScreenshotRegion,
  type DesktopHelperWindowInfo,
  type RemoteDesktopHelperClientOptions,
} from "./remote-desktop-helper-client.js";
import {
  DEFAULT_HUMAN_TAKEOVER_IDLE_THRESHOLD_MS,
  DEFAULT_INLINE_ELEMENT_TABLE_LIMIT,
  DesktopInspectSnapshotStore,
  DesktopObservationStore,
  DesktopPreemptiveStopController,
  MAX_INLINE_ELEMENT_TABLE_LIMIT,
  checkForbiddenKeyChord,
  computeImageFallbackHash,
  formatFreefallElementTable,
  normalizeRegionToDisplayLocal,
  parseFreefallCommands,
  projectRegionCoordinatesToFullDisplay,
  type DesktopExecutionMode,
  type DesktopMcpAnnotateArgs,
  type DesktopMcpBatchArgs,
  type DesktopMcpBatchOutput,
  type DesktopMcpBatchStep,
  type DesktopMcpInspectArgs,
  type DesktopMcpStopArgs,
  type DesktopMcpWaitArgs,
  type DesktopMcpWaitOutput,
  type DesktopMcpWindowsArgs,
} from "./desktop-mcp-runtime.js";
export type {
  DesktopExecutionMode,
  DesktopMcpAnnotateArgs,
  DesktopMcpAnnotateShapeInput,
  DesktopMcpBatchArgs,
  DesktopMcpBatchOutput,
  DesktopMcpBatchStep,
  DesktopMcpInspectArgs,
  DesktopMcpStopArgs,
  DesktopMcpWaitArgs,
  DesktopMcpWaitOutput,
  DesktopMcpWindowsArgs,
} from "./desktop-mcp-runtime.js";
import {
  RemoteDesktopUdpTransport,
  reconcileRemoteCandidates,
  isNewerUint32Seq,
  type UdpCandidateSnapshot,
  type UdpCongestionLossSample,
  hasPublicIpv4UdpCandidate,
  isPublicIpv4UdpCandidate,
  type RemoteDesktopUdpTransportOptions,
} from "./remote-desktop-udp.js";
import { StageController } from "./stage/stage-controller.js";
import { StagePluginManager } from "./stage/plugins/stage-plugin-manager.js";

export const REMOTE_DESKTOP_POLICY_FILE = "remote-desktop-policy.json";
export const REMOTE_DESKTOP_UDP_BOOTSTRAP_RELEASE_MS = 1_200;
export const REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT = 48;
export const REMOTE_DESKTOP_UDP_MAX_IN_FLIGHT = 96;
export const REMOTE_DESKTOP_E2EE_MIN_IN_FLIGHT_BYTES = 256 * 1024;
export const REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT_BYTES_CAP = 512 * 1024;
export const REMOTE_DESKTOP_UDP_MIN_IN_FLIGHT_BYTES = 2_560 * 1024;
export const REMOTE_DESKTOP_MAX_IN_FLIGHT_BYTES_CAP = 8 * 1024 * 1024;
export const REMOTE_DESKTOP_IN_FLIGHT_STALE_MS = 1_100;
export const REMOTE_DESKTOP_KEYFRAME_MIN_INTERVAL_MS = 180;
export const MAX_DESKTOP_MCP_IMAGE_BYTES = Math.floor(2.5 * 1024 * 1024);
export const DEFAULT_DESKTOP_MCP_MAX_DIMENSION = 1568;
export const MIN_DESKTOP_MCP_MAX_DIMENSION = 64;
export const MAX_DESKTOP_MCP_MAX_DIMENSION = 4096;

export type RemoteDesktopMcpMode = "off" | "view_only" | "full_control";

export interface RemoteDesktopFullPolicy {
  enabled: boolean;
  allowInput: boolean;
  mcpMode: RemoteDesktopMcpMode;
  forwardNotifications: boolean;
}

export function sanitizeDesktopUploadFileName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let name = raw.replace(/[<>:"/\\|?*\x00-\x1f]/gu, "_").replace(/[. ]+$/u, "");
  if (!name || name === "." || name === ".." || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(name)) {
    name = `file-${name || "upload"}`;
  }
  const suffix = extname(name);
  const extension = Buffer.byteLength(suffix) <= 32 ? suffix : "";
  let stem = "";
  for (const ch of name.slice(0, name.length - extension.length)) {
    if (Buffer.byteLength(stem + ch + extension) > 200) break;
    stem += ch;
  }
  return (stem || "file") + extension;
}

function isInsideSystemTmp(candidateDir: string): boolean {
  const safeReal = (p: string): string => {
    try {
      return (nodeRealpathSync.native ?? nodeRealpathSync)(p);
    } catch {
      return resolve(p);
    }
  };
  const resolvedCandidate = safeReal(candidateDir);
  for (const root of new Set([resolve(tmpdir()), safeReal(tmpdir())])) {
    const rel = relative(root, resolvedCandidate);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export const DEFAULT_REMOTE_DESKTOP_POLICY: Readonly<RemoteDesktopFullPolicy> = Object.freeze({
  enabled: true,
  allowInput: true,
  mcpMode: "full_control",
  forwardNotifications: true,
});

export interface RemoteDesktopActiveDeviceSummary {
  deviceId: string;
  label?: string;
  sessionId: string;
  displayId: string;
  controlEnabled: boolean;
  transportMode: RemoteDesktopTransportMode;
  codec: RemoteDesktopCodec;
  quality: RemoteDesktopQualityPreset;
  targetBitrateKbps: number;
  targetFps: number;
  sentFrames: number;
  droppedFrames: number;
  startedAt: number;
}

export interface RemoteDesktopControlStatus {
  policy: RemoteDesktopFullPolicy;
  permissions: RemoteDesktopPermissions;
  activeSessionsCount: number;
  activeDevices: RemoteDesktopActiveDeviceSummary[];
  mcpActive: boolean;
  mcpLastActiveAt: number | null;
  helperRunning: boolean;
}

export type RemoteDesktopTelemetryEvent =
  | { type: "stage.start"; deviceId: string; sessionId: string }
  | { type: "stage.end"; deviceId: string; sessionId: string }
  | { type: "p2p.desktop_succeeded"; deviceId: string; sessionId: string };

export interface RemoteDesktopHostTransport {
  sendMessage: (deviceId: string, message: RelayToDeviceMessage) => void;
  publishBinary: (deviceId: string, frame: Uint8Array) => boolean;
  canSendBulk: (deviceId: string, byteLength: number) => boolean;
  getDevicePath?: (deviceId: string) => PathKind | undefined;
  getDeviceLabel?: (deviceId: string) => string | undefined;
  getRelayUrl?: () => string | undefined;
  hasDeviceFeature?: (deviceId: string, feature: string) => boolean;
  onTelemetryEvent?: (event: RemoteDesktopTelemetryEvent) => void;
}

export interface RemoteDesktopManagerOptions extends Partial<RemoteDesktopHostTransport> {
  /** Directory to persist `remote-desktop-policy.json`. */
  stateDir?: string;
  /** Optional explicit path for Stage WAL ledger (`stage-ledger.json`). */
  stageLedgerPath?: string;
  /** Injectable platform override for deterministic cross-platform tests. */
  platform?: NodeJS.Platform;
  /** Injectable open_app wait timeout for Stage tests. */
  stageOpenAppTimeoutMs?: number;
  /** Optional directory where mobile Remote Desktop file/image inputs are staged before pasting. */
  uploadDir?: string;
  /** Optional injected helper driver for unit tests. */
  helper?: DesktopHelperDriver;
  /** Options forwarded to default `RemoteDesktopHelperClient` when `helper` is omitted. */
  helperOptions?: RemoteDesktopHelperClientOptions;
  /** Options forwarded when creating per-session `RemoteDesktopUdpTransport` instances (or `false` to disable UDP bind). */
  udpOptions?:
    | Omit<RemoteDesktopUdpTransportOptions, "onActivated" | "onFallback" | "onCandidatesUpdated" | "onMtuClamped">
    | false;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Invoked whenever policy, permissions, active sessions, or MCP activity status change. */
  onStatusChange?: (status: RemoteDesktopControlStatus) => void;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

export interface DesktopMcpScreenshotOutput {
  unchanged?: boolean;
  imageBase64: string;
  mimeType: "image/jpeg" | "image/png";
  metadata: Record<string, unknown>;
}

export interface DesktopMcpMouseArgs {
  action: "move" | "click" | "double_click" | "down" | "up" | "drag" | "scroll";
  display_id?: string;
  observation_id?: string;
  region?: DesktopHelperScreenshotRegion;
  snapshot_id?: string;
  element_id?: string;
  norm_x?: number;
  norm_y?: number;
  x?: number;
  y?: number;
  end_norm_x?: number;
  end_norm_y?: number;
  end_x?: number;
  end_y?: number;
  duration_ms?: number;
  steps?: number;
  button?: "left" | "right" | "middle";
  scroll_x?: number;
  scroll_y?: number;
  modifiers?: string[];
  background?: boolean;
  target_pid?: number;
  window_id?: string;
  check_occlusion?: boolean;
  dry_run?: boolean;
}

export interface DesktopMcpKeyboardArgs {
  action: "type" | "press" | "hotkey";
  text?: string;
  key?: string;
  keys?: string[];
  modifiers?: string[];
  target_window?: string;
  snapshot_id?: string;
  element_id?: string;
  background?: boolean;
  target_pid?: number;
  allow_secure_field?: boolean;
  dry_run?: boolean;
}

export interface DesktopMcpClipboardArgs {
  action: "read" | "write";
  text?: string;
}

export interface DesktopMcpScreenshotArgs {
  display_id?: string;
  region?: DesktopHelperScreenshotRegion;
  max_dimension?: number;
  format?: "jpeg" | "png";
  quality?: number;
  since_observation_id?: string;
  zoom?: boolean;
  include_ocr?: boolean;
  include_elements?: boolean;
  max_elements?: number;
  target_app?: string;
  window_id?: string;
  pid?: number;
  exclude_apps?: string[];
  mask_secure_fields?: boolean;
  show_cursor?: boolean;
}

export interface DesktopMcpController {
  mcpListDisplays(signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpScreenshot(args: DesktopMcpScreenshotArgs, signal?: AbortSignal): Promise<DesktopMcpScreenshotOutput>;
  mcpMouse(args: DesktopMcpMouseArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpKeyboard(args: DesktopMcpKeyboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpClipboard(args: DesktopMcpClipboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpWindows?(args: DesktopMcpWindowsArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpInspect?(args: DesktopMcpInspectArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpAnnotate?(args: DesktopMcpAnnotateArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpWait?(args: DesktopMcpWaitArgs, signal?: AbortSignal): Promise<DesktopMcpWaitOutput>;
  mcpBatch?(args: DesktopMcpBatchArgs, signal?: AbortSignal): Promise<DesktopMcpBatchOutput>;
  mcpStop?(args?: DesktopMcpStopArgs): Promise<Record<string, unknown>>;
}

type CanonicalModifier = "shift" | "ctrl" | "alt" | "meta";

interface StreamTargetProfile {
  maxDimension: number;
  maxFps: number;
  bitrateKbps: number;
}

interface InFlightFrameEntry {
  via: "udp_p2p" | "e2ee";
  seq: number;
  sentAtMs: number;
  bytes: number;
}

// Configures can beat both the helper probe and the UDP bind. Keep the same generation
// semantics here so later state.read / path-change retries cannot replay stale endpoints.
function desktopUdpSnapshot(request: HostDesktopStartRequest | HostDesktopConfigureRequest): UdpCandidateSnapshot {
  return {
    candidates: request.udpCandidates ?? [],
    candidateGeneration: request.udpCandidateGeneration,
    supportsExplicitNomination: request.udpSupportsExplicitNomination,
    natKind: request.udpNatKind,
    portDelta: request.udpPortDelta,
  };
}

function updateDesktopUdp(session: ActiveDesktopSession, request: HostDesktopConfigureRequest): boolean {
  const current = session.remoteUdp;
  const next = reconcileRemoteCandidates(current, desktopUdpSnapshot(request));
  if (!next) return false;
  session.remoteUdp = next;
  return request.udpCandidates !== undefined || next.candidateGeneration !== current.candidateGeneration ||
    next.supportsExplicitNomination !== current.supportsExplicitNomination;
}

interface ActiveDesktopSession {
  deviceId: string;
  sessionId: string;
  displayId: string;
  desktopDisplayId?: string | undefined;
  stageMode?: RemoteDesktopStageMode | undefined;
  stageViewportPoints?: RemoteDesktopStageViewport | undefined;
  stageTargetWindowId?: string | null | undefined;
  stagePrivacyCover?: boolean | undefined;
  codec: RemoteDesktopCodec;
  quality: RemoteDesktopQualityPreset;
  explicitMaxDimension?: number | undefined;
  explicitMaxFps?: number | undefined;
  clientMaxFps?: number | undefined;
  preferredCodecs?: RemoteDesktopCodec[] | undefined;
  clientRequestedControl: boolean;
  controlEnabled: boolean;
  audioEnabled: boolean;
  micEnabled: boolean;
  cameraEnabled: boolean;
  cameraFacing: RemoteDesktopCameraFacing;
  clipboardSyncEnabled: boolean;
  transportMode: RemoteDesktopTransportMode;
  ceilingProfile: StreamTargetProfile;
  currentMaxDimension: number;
  currentFps: number;
  currentBitrateKbps: number;
  lastConfiguredBitrateKbps: number;
  lastConfiguredFps: number;
  baselineMinRttMs?: number | undefined;
  lastCongestedAtMs: number;
  lastLossBackoffAtMs: number;
  lastLossCeilingKbps?: number | undefined;
  lastClientPointerAtMs: number;
  heldMouseButtons: Set<"left" | "right" | "middle">;
  hasActiveTouchOrPen: boolean;
  lastSentCursorShape?: RemoteDesktopCursorState["shape"] | undefined;
  lastSentCursorVisible?: boolean | undefined;
  udp?: RemoteDesktopUdpTransport | undefined;
  remoteUdp: UdpCandidateSnapshot;
  udpPublicOfferReleased: boolean;
  udpPublicOfferTimedOut: boolean;
  udpReboundAfterTimeout: boolean;
  udpPunchRecorded: boolean;
  udpPublicOfferReleaseTimer?: ReturnType<typeof setTimeout> | undefined;
  lastUdpMoveSeq?: number | undefined;
  inFlightFrames: InFlightFrameEntry[];
  lastAckedSeq: number;
  lastKeyframeSentSeq?: number | undefined;
  lastKeyframeSentAtMs?: number | undefined;
  pendingE2eeRescueKeyframeSeq?: number | undefined;
  needsKeyframe: boolean;
  consecutivePliCount: number;
  sentFrames: number;
  droppedFrames: number;
  stillSmallFrameStreak: number;
  stillSinceMs?: number | undefined;
  lastAdaptedDropCount: number;
  lastAdaptedAtMs: number;
  startedAt: number;
}

function hostPlatformTag(raw: NodeJS.Platform = process.platform): "darwin" | "win32" | "linux" | "other" {
  if (raw === "darwin" || raw === "win32" || raw === "linux") {
    return raw;
  }
  return "other";
}

function isWindowsStageDriverError(trimmed: string): boolean {
  return (
    trimmed === "idd_adapter_enable_access_denied" ||
    trimmed === "idd_adapter_not_installed" ||
    trimmed === "cert_open_local_machine_store_failed" ||
    trimmed === "cert_add_to_store_failed" ||
    trimmed === "setupdi_create_list_failed" ||
    trimmed === "setupdi_register_device_failed" ||
    trimmed === "service_ready_restart_helper" ||
    trimmed.startsWith("service_ready_restart_helper:") ||
    trimmed.startsWith("update_driver_for_pnp_failed_") ||
    trimmed.startsWith("idd_adapter_enable_failed_")
  );
}

function isWindowsStageRuntimeDisplayError(trimmed: string): boolean {
  return (
    trimmed === "cert_subject_encode_failed" ||
    trimmed === "cert_create_self_sign_failed" ||
    trimmed === "idd_device_interface_open_timeout" ||
    trimmed === "idd_virtual_display_topology_timeout" ||
    trimmed === "stage_virtual_display_stream_start_failed" ||
    trimmed.startsWith("idd_ioctl_add_display_failed_") ||
    trimmed.startsWith("stage_virtual_display_")
  );
}

function formatDesktopBlockerError(
  rawMessage: string,
  platformTag: "darwin" | "win32" | "linux" | "other",
): { reason: "permission_denied" | "helper_error"; stateError: string; endedError: string } {
  const trimmed = rawMessage.trim().slice(0, 512);
  if (trimmed === "secure_desktop_service_required") {
    const msg = "电脑处于锁屏或安全桌面，需以管理员安装系统服务";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  if (trimmed === "rdp_session_disconnected") {
    const msg = "Windows 系统远程桌面会话已断开，请在电脑解锁恢复";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  if (trimmed === "no_displays") {
    const msg = "电脑端未检测到可用显示器";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  if (isWindowsStageDriverError(trimmed)) {
    const msg = "虚拟显示器驱动启用受阻，请以管理员身份运行 Orbis Host";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  if (isWindowsStageRuntimeDisplayError(trimmed)) {
    const msg = "远程画面初始化失败，请稍后重试";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  if (trimmed === "stage_not_supported") {
    const msg = "当前电脑系统暂不支持原生模式";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  if (platformTag === "win32" && /^(?:screen_recording_denied|screen_recording_permission_denied)$/i.test(trimmed)) {
    const msg = "电脑处于锁屏或桌面未激活";
    return { reason: "helper_error", stateError: msg, endedError: msg };
  }
  const isMacPerm =
    platformTag !== "win32" &&
    (/^(?:screen_recording_denied|screen_recording_permission_denied)$/i.test(trimmed) ||
      /screen.?recording|not authorized/i.test(trimmed));
  if (isMacPerm) {
    return {
      reason: "permission_denied",
      stateError: "screen_recording_permission_denied",
      endedError: "Screen recording permission is denied on this computer.",
    };
  }
  return {
    reason: "helper_error",
    stateError: trimmed || "helper_error",
    endedError: trimmed || "Desktop helper failed.",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function selectDesktopStreamProfile(opts: {
  quality: RemoteDesktopQualityPreset;
  isDirectPath: boolean;
  transportMode?: RemoteDesktopTransportMode | undefined;
  explicitMaxDimension?: number | undefined;
  explicitMaxFps?: number | undefined;
  clientMaxFps?: number | undefined;
  hostDisplayRefreshHz?: number | undefined;
}): StreamTargetProfile {
  const isRawUdpDirect = opts.isDirectPath && (opts.transportMode ?? "udp_p2p") === "udp_p2p";
  const isTcpLanE2ee = opts.isDirectPath && !isRawUdpDirect;
  let directFps = 60;
  if (isRawUdpDirect) {
    const requestedClientFps =
      opts.clientMaxFps !== undefined && Number.isFinite(opts.clientMaxFps)
        ? Math.min(120, Math.max(60, Math.round(opts.clientMaxFps)))
        : 60;
    if (opts.hostDisplayRefreshHz !== undefined && Number.isFinite(opts.hostDisplayRefreshHz) && opts.hostDisplayRefreshHz >= 50) {
      const hostCap = Math.min(120, Math.max(60, Math.round(opts.hostDisplayRefreshHz)));
      directFps = Math.min(requestedClientFps, hostCap);
    } else {
      directFps = requestedClientFps;
    }
  }
  const MAX_RAW_UDP_BITRATE_KBPS = 72_000;
  const highRefreshScale =
    directFps > 60 ? 1 + ((Math.min(120, directFps) - 60) / 60) * 0.65 : 1.0;

  let base: StreamTargetProfile;
  if (opts.quality === "sharp") {
    base = isRawUdpDirect
      ? {
          maxDimension: 3840,
          maxFps: directFps,
          bitrateKbps: Math.min(MAX_RAW_UDP_BITRATE_KBPS, Math.round(48_000 * highRefreshScale)),
        }
      : isTcpLanE2ee
        ? { maxDimension: 2560, maxFps: 30, bitrateKbps: 8_000 }
        : { maxDimension: 1920, maxFps: 30, bitrateKbps: 3_800 };
  } else if (opts.quality === "fluency") {
    base = isRawUdpDirect
      ? {
          maxDimension: 2560,
          maxFps: directFps,
          bitrateKbps: Math.min(MAX_RAW_UDP_BITRATE_KBPS, Math.round(18_000 * highRefreshScale)),
        }
      : isTcpLanE2ee
        ? { maxDimension: 1600, maxFps: 45, bitrateKbps: 4_500 }
        : { maxDimension: 1280, maxFps: 30, bitrateKbps: 1_500 };
  } else {
    base = isRawUdpDirect
      ? {
          maxDimension: 3840,
          maxFps: directFps,
          bitrateKbps: Math.min(MAX_RAW_UDP_BITRATE_KBPS, Math.round(32_000 * highRefreshScale)),
        }
      : isTcpLanE2ee
        ? { maxDimension: 1920, maxFps: 30, bitrateKbps: 6_000 }
        : { maxDimension: 1600, maxFps: 30, bitrateKbps: 2_500 };
  }
  const finalMaxDimension = opts.explicitMaxDimension ?? base.maxDimension;
  const finalMaxFps = opts.explicitMaxFps ?? base.maxFps;
  let finalBitrateKbps = base.bitrateKbps;
  if (opts.explicitMaxDimension !== undefined || opts.explicitMaxFps !== undefined) {
    if (isRawUdpDirect) {
      const dimBaseKbps =
        finalMaxDimension <= 1280
          ? 8_000
          : finalMaxDimension <= 1920
            ? 16_000
            : finalMaxDimension <= 2560
              ? 26_000
              : 40_000;
      const fpsFactor =
        finalMaxFps <= 30
          ? 0.65
          : finalMaxFps <= 60
            ? 1.0
            : 1 + ((Math.min(120, finalMaxFps) - 60) / 60) * 0.65;
      finalBitrateKbps = Math.min(MAX_RAW_UDP_BITRATE_KBPS, Math.max(3_000, Math.round(dimBaseKbps * fpsFactor)));
    } else if (isTcpLanE2ee) {
      const lanTcpDimKbps =
        finalMaxDimension <= 1280
          ? 3_200
          : finalMaxDimension <= 1920
            ? 6_000
            : finalMaxDimension <= 2560
              ? 8_000
              : 10_000;
      const lanTcpFpsFactor = finalMaxFps <= 30 ? 1.0 : 1.2;
      finalBitrateKbps = Math.min(12_000, Math.max(1_500, Math.round(lanTcpDimKbps * lanTcpFpsFactor)));
    } else {
      const relayDimKbps =
        finalMaxDimension <= 1280
          ? 1_600
          : finalMaxDimension <= 1920
            ? 2_800
            : finalMaxDimension <= 2560
              ? 3_800
              : 4_500;
      const relayFpsFactor = finalMaxFps <= 30 ? 1.0 : 1.25;
      finalBitrateKbps = Math.min(5_200, Math.max(1_000, Math.round(relayDimKbps * relayFpsFactor)));
    }
  }
  return {
    maxDimension: finalMaxDimension,
    maxFps: finalMaxFps,
    bitrateKbps: finalBitrateKbps,
  };
}

function normalizeModifierToken(raw: string): CanonicalModifier | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "shift") return "shift";
  if (lower === "ctrl" || lower === "control") return "ctrl";
  if (lower === "alt" || lower === "opt" || lower === "option") return "alt";
  if (
    lower === "meta" ||
    lower === "cmd" ||
    lower === "command" ||
    lower === "win" ||
    lower === "windows" ||
    lower === "super"
  ) {
    return "meta";
  }
  return undefined;
}

function normalizeModifiersList(raw: readonly string[] | undefined): CanonicalModifier[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<CanonicalModifier>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const mod = normalizeModifierToken(entry);
    if (mod) seen.add(mod);
  }
  return [...seen];
}

export interface ResolvedDesktopCoordinates {
  displayId: string;
  normX: number;
  normY: number;
  displayX: number;
  displayY: number;
  globalX: number;
  globalY: number;
  physicalX: number;
  physicalY: number;
  scaleFactor: number;
}

/**
 * Resolves either normalized `[0..1000]` coordinates `(normX, normY)` or display-relative
 * logical point coordinates `(x, y)` against a `RemoteDesktopDisplay`'s logical bounds,
 * multi-monitor `(originX, originY)` offset, and HiDPI `scaleFactor`.
 */
export function resolveDisplayCoordinates(
  display: RemoteDesktopDisplay,
  input: {
    normX?: number | undefined;
    normY?: number | undefined;
    x?: number | undefined;
    y?: number | undefined;
  },
): ResolvedDesktopCoordinates | undefined {
  const hasNorm = input.normX !== undefined || input.normY !== undefined;
  const hasLogical = input.x !== undefined || input.y !== undefined;
  if (!hasNorm && !hasLogical) return undefined;

  let normX: number;
  let normY: number;
  let displayX: number;
  let displayY: number;

  if (hasNorm) {
    if (
      typeof input.normX !== "number" ||
      typeof input.normY !== "number" ||
      !Number.isFinite(input.normX) ||
      !Number.isFinite(input.normY) ||
      input.normX < 0 ||
      input.normX > 1000 ||
      input.normY < 0 ||
      input.normY > 1000
    ) {
      throw new Error("norm_x and norm_y must both be finite numbers in [0, 1000]");
    }
    normX = input.normX;
    normY = input.normY;
    displayX = (normX / 1000) * display.width;
    displayY = (normY / 1000) * display.height;
  } else {
    if (
      typeof input.x !== "number" ||
      typeof input.y !== "number" ||
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y)
    ) {
      throw new Error("x and y must both be finite numbers");
    }
    if (input.x < 0 || input.x > display.width || input.y < 0 || input.y > display.height) {
      throw new Error(
        `Logical coordinates (${input.x}, ${input.y}) are outside display '${display.id}' logical size (${display.width}x${display.height})`,
      );
    }
    displayX = input.x;
    displayY = input.y;
    normX = display.width > 0 ? Math.min(1000, Math.max(0, (displayX / display.width) * 1000)) : 0;
    normY = display.height > 0 ? Math.min(1000, Math.max(0, (displayY / display.height) * 1000)) : 0;
  }

  const globalX = Math.round((display.originX + displayX) * 100) / 100;
  const globalY = Math.round((display.originY + displayY) * 100) / 100;
  const physicalX = Math.min(
    Math.max(0, Math.round(displayX * display.scaleFactor)),
    Math.max(0, display.physicalWidth),
  );
  const physicalY = Math.min(
    Math.max(0, Math.round(displayY * display.scaleFactor)),
    Math.max(0, display.physicalHeight),
  );

  return {
    displayId: display.id,
    normX: Math.round(normX * 1000) / 1000,
    normY: Math.round(normY * 1000) / 1000,
    displayX: Math.round(displayX * 100) / 100,
    displayY: Math.round(displayY * 100) / 100,
    globalX,
    globalY,
    physicalX,
    physicalY,
    scaleFactor: display.scaleFactor,
  };
}

export type HostDesktopStageDeviceRequest = Extract<
  DeviceE2ePayload,
  {
    type:
      | "host.desktop.stage.launcher.list"
      | "host.desktop.stage.window.action"
      | "host.desktop.stage.text.commit"
      | "host.desktop.stage.menu.list"
      | "host.desktop.stage.menu.invoke"
      | "host.desktop.stage.plugin.action";
  }
>;

export type HostDesktopDeviceRequest = Extract<
  DeviceE2ePayload,
  {
    type:
      | "host.desktop.state.read"
      | "host.desktop.notifications.set"
      | "host.desktop.start"
      | "host.desktop.configure"
      | "host.desktop.stop"
      | "host.desktop.frame.ack"
      | "host.desktop.input"
      | "host.desktop.mic.frame"
      | "host.desktop.camera.frame"
      | "host.desktop.clipboard"
      | "host.desktop.stage.launcher.list"
      | "host.desktop.stage.window.action"
      | "host.desktop.stage.text.commit"
      | "host.desktop.stage.menu.list"
      | "host.desktop.stage.menu.invoke"
      | "host.desktop.stage.plugin.action";
  }
>;

const HOST_DESKTOP_STAGE_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "host.desktop.stage.launcher.list",
  "host.desktop.stage.window.action",
  "host.desktop.stage.text.commit",
  "host.desktop.stage.menu.list",
  "host.desktop.stage.menu.invoke",
  "host.desktop.stage.plugin.action",
]);

const HOST_DESKTOP_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "host.desktop.state.read",
  "host.desktop.notifications.set",
  "host.desktop.start",
  "host.desktop.configure",
  "host.desktop.stop",
  "host.desktop.frame.ack",
  "host.desktop.input",
  "host.desktop.mic.frame",
  "host.desktop.camera.frame",
  "host.desktop.clipboard",
  ...HOST_DESKTOP_STAGE_REQUEST_TYPES,
]);

export function isHostDesktopStageDeviceRequest(message: { type: string }): message is HostDesktopStageDeviceRequest {
  return HOST_DESKTOP_STAGE_REQUEST_TYPES.has(message.type);
}

export function isHostDesktopDeviceRequest(message: { type: string }): message is HostDesktopDeviceRequest {
  return HOST_DESKTOP_REQUEST_TYPES.has(message.type);
}

/**
 * Central Host Remote Desktop & MCP Desktop Control coordinator (ADR-0120).
 */
export class RemoteDesktopManager implements DesktopMcpController {
  readonly #options: RemoteDesktopManagerOptions;
  readonly #helper: DesktopHelperDriver;
  readonly #stageController: StageController;
  readonly #stagePluginManager: StagePluginManager;
  #activeStageTelemetry: { deviceId: string; sessionId: string } | undefined;
  readonly #now: () => number;
  readonly #policyPath: string | undefined;
  readonly #sessions = new Map<string, ActiveDesktopSession>();
  readonly #startingSessions = new Map<string, ActiveDesktopSession>();
  readonly #pendingStartConfigures = new Map<string, HostDesktopConfigureRequest[]>();
  readonly #preStartConfigures = new Map<string, { atMs: number; requests: HostDesktopConfigureRequest[] }>();
  readonly #observations = new DesktopObservationStore();
  readonly #inspectSnapshots = new DesktopInspectSnapshotStore();
  readonly #stopController = new DesktopPreemptiveStopController();

  #prunePreStartConfigures(now = this.#now()): void {
    for (const [key, entry] of this.#preStartConfigures.entries()) {
      if (now - entry.atMs > 3_000) {
        this.#preStartConfigures.delete(key);
      }
    }
  }

  #transport: RemoteDesktopHostTransport | undefined;
  #policy: RemoteDesktopFullPolicy = { ...DEFAULT_REMOTE_DESKTOP_POLICY };
  #policyLoadPromise: Promise<void> | undefined;
  #policyMutated = false;

  #cachedDisplays: RemoteDesktopDisplay[] = [];
  #cachedPermissions: RemoteDesktopPermissions = {
    screenRecording: "unknown",
    accessibility: "unknown",
  };
  #cachedSessionLocked = false;
  #cachedDesktopBlocker: string | undefined;
  #cachedSupportedCodecs: RemoteDesktopCodec[] = ["h264", "jpeg"];
  #cachedMicSupported = false;
  #cachedMicDeviceName: string | undefined;
  #appliedHelperMicEnabled = false;
  #cachedCameraSupported = false;
  #cachedCameraDeviceName: string | undefined;
  #appliedHelperCameraEnabled = false;
  #appliedHelperCameraFacing: RemoteDesktopCameraFacing = "back";
  #clipboardSyncTimer: ReturnType<typeof setInterval> | undefined;
  #clipboardSyncInFlight = false;
  #clipboardSyncSeeded = false;
  #lastSyncedClipboardText: string | undefined;
  #clipboardSyncSeq = 0;
  #appliedHelperNotificationsEnabled = false;
  #notificationsReconcileChain: Promise<void> = Promise.resolve();
  #notificationRetryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #notificationDevices = new Set<string>();
  readonly #emittedNotificationIds = new Set<string>();
  #helperStreamDisplayId: string | undefined;
  #activeStreamCodec: RemoteDesktopCodec | undefined;
  #appliedHelperConfig:
    | {
        displayId: string;
        maxDimension: number;
        maxFps: number;
        bitrateKbps: number;
        audio: boolean;
      }
    | undefined;
  #streamLifecycleTail: Promise<void> | undefined;
  #lastRawHelperSeq: number | undefined;
  #lastEmittedSeq: number | undefined;
  #seqOffset = 0;
  #pendingInitialFrame: { raw: Uint8Array; decoded: RemoteDesktopMediaFrame; atMs: number } | undefined;

  #withStreamLifecycleLock<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.#streamLifecycleTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev ? prev.then(() => gate) : gate;
    this.#streamLifecycleTail = tail;
    const cleanup = () => {
      if (this.#streamLifecycleTail === tail) {
        this.#streamLifecycleTail = undefined;
      }
      release();
    };
    if (!prev) {
      let run: Promise<T>;
      try {
        run = task();
      } catch (err) {
        cleanup();
        return Promise.reject(err);
      }
      return run.finally(cleanup);
    }
    return prev.then(() => task()).finally(cleanup);
  }

  #resetStreamTracking(): void {
    this.#helperStreamDisplayId = undefined;
    this.#activeStreamCodec = undefined;
    this.#appliedHelperConfig = undefined;
    this.#appliedHelperMicEnabled = false;
    this.#appliedHelperCameraEnabled = false;
    this.#pendingInitialFrame = undefined;
    this.#lastRawHelperSeq = undefined;
    this.#lastEmittedSeq = undefined;
    this.#seqOffset = 0;
  }

  async #reconcileHelperMicState(): Promise<void> {
    if (!this.#helper.configureMic) return;
    let wantMic = false;
    if (this.#policy.enabled && this.#policy.allowInput && this.#cachedMicSupported) {
      for (const s of this.#sessions.values()) {
        if (s.controlEnabled && s.micEnabled) {
          wantMic = true;
          break;
        }
      }
    }
    if (wantMic === this.#appliedHelperMicEnabled && (!wantMic || this.#helper.isRunning)) {
      return;
    }
    this.#appliedHelperMicEnabled = wantMic;
    try {
      const res = await this.#helper.configureMic({ enabled: wantMic });
      if (res.deviceName) {
        this.#cachedMicDeviceName = res.deviceName;
      }
      if (wantMic && !res.active) {
        this.#appliedHelperMicEnabled = false;
        for (const s of this.#sessions.values()) {
          if (s.micEnabled) {
            s.micEnabled = false;
            this.#sendStateToDevice(s.deviceId, s, undefined, res.error ?? "virtual_mic_unavailable");
          }
        }
      }
    } catch {
      if (wantMic) {
        this.#appliedHelperMicEnabled = false;
      }
    }
  }

  #forwardClientMicPacket(session: ActiveDesktopSession, rawOrba: Uint8Array): void {
    if (
      this.#closed ||
      !this.#policy.enabled ||
      !this.#policy.allowInput ||
      !session.controlEnabled ||
      !session.micEnabled ||
      rawOrba.byteLength <= 16 ||
      rawOrba.byteLength > REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES ||
      !isRemoteDesktopAudioPacket(rawOrba)
    ) {
      return;
    }
    this.#helper.sendMicAudioFast?.(rawOrba);
  }

  async #reconcileHelperCameraState(): Promise<void> {
    if (!this.#helper.configureCamera) return;
    let wantCamera = false;
    let wantFacing: RemoteDesktopCameraFacing = "back";
    if (this.#policy.enabled && this.#policy.allowInput && this.#cachedCameraSupported) {
      for (const s of this.#sessions.values()) {
        if (s.controlEnabled && s.cameraEnabled) {
          wantCamera = true;
          wantFacing = s.cameraFacing;
          break;
        }
      }
    }
    if (
      wantCamera === this.#appliedHelperCameraEnabled &&
      (!wantCamera || (this.#helper.isRunning && wantFacing === this.#appliedHelperCameraFacing))
    ) {
      return;
    }
    this.#appliedHelperCameraEnabled = wantCamera;
    this.#appliedHelperCameraFacing = wantFacing;
    try {
      const res = await this.#helper.configureCamera({ enabled: wantCamera, facing: wantFacing });
      if (res.deviceName) {
        this.#cachedCameraDeviceName = res.deviceName;
      }
      if (wantCamera && !res.active) {
        this.#appliedHelperCameraEnabled = false;
        for (const s of this.#sessions.values()) {
          if (s.cameraEnabled) {
            s.cameraEnabled = false;
            this.#sendStateToDevice(s.deviceId, s, undefined, res.error ?? "virtual_camera_unavailable");
          }
        }
      }
    } catch {
      if (wantCamera) {
        this.#appliedHelperCameraEnabled = false;
      }
    }
  }

  #handleCameraFrame(deviceId: string, request: HostDesktopCameraFrameRequest): void {
    const session = this.#sessions.get(deviceId);
    if (
      this.#closed ||
      !this.#policy.enabled ||
      !this.#policy.allowInput ||
      !session ||
      session.sessionId !== request.sessionId ||
      !session.controlEnabled ||
      !session.cameraEnabled
    ) {
      return;
    }
    this.#helper.sendCameraFrameFast?.({
      dataBase64: request.dataBase64,
      ...(request.codec ? { codec: request.codec } : {}),
      ...(request.isKeyframe !== undefined ? { isKeyframe: request.isKeyframe } : {}),
      width: request.width,
      height: request.height,
      ...(request.rotation !== undefined ? { rotation: request.rotation } : {}),
      ...(request.facing ? { facing: request.facing } : { facing: session.cameraFacing }),
      ...(request.seq !== undefined ? { seq: request.seq } : {}),
    });
  }

  #forwardClientCameraPacket(session: ActiveDesktopSession, rawOrbc: Buffer): void {
    // ORBC binary envelope (16-byte header + Annex-B H.264 / JPEG payload):
    // [0..3] "ORBC", [4] version=1, [5] flags (bit0=isKeyframe, bit1=isFront, bits2..3=rotIdx),
    // [6..7] width u16BE, [8..9] height u16BE, [10..13] seq u32BE, [14..15] codec u16BE (0=h264, 1=jpeg).
    if (
      this.#closed ||
      !this.#policy.enabled ||
      !this.#policy.allowInput ||
      !session.controlEnabled ||
      !session.cameraEnabled ||
      rawOrbc.length <= 16
    ) {
      return;
    }
    if (
      rawOrbc[0] !== 0x4f ||
      rawOrbc[1] !== 0x52 ||
      rawOrbc[2] !== 0x42 ||
      rawOrbc[3] !== 0x43 ||
      rawOrbc[4] !== 1
    ) {
      return;
    }
    const flags = rawOrbc[5]!;
    const isKeyframe = (flags & 0x01) !== 0;
    const facing: RemoteDesktopCameraFacing = (flags & 0x02) !== 0 ? "front" : "back";
    const rotation = ((flags >> 2) & 0x03) * 90;
    const width = rawOrbc.readUInt16BE(6);
    const height = rawOrbc.readUInt16BE(8);
    const seq = rawOrbc.readUInt32BE(10);
    const codecCode = rawOrbc.readUInt16BE(14);
    if (width <= 0 || width > 3840 || height <= 0 || height > 2160) return;
    const payload = rawOrbc.subarray(16);
    if (payload.length === 0 || payload.length > 262_144) return;
    const codec: "h264" | "jpeg" = codecCode === 1 ? "jpeg" : "h264";
    this.#helper.sendCameraFrameFast?.({
      dataBase64: payload.toString("base64"),
      codec,
      isKeyframe,
      width,
      height,
      rotation,
      facing,
      seq,
    });
  }

  #reconcileClipboardSyncTimer(): void {
    let wantSync = false;
    if (!this.#closed && this.#policy.enabled) {
      for (const s of this.#sessions.values()) {
        if (s.clipboardSyncEnabled && this.#deviceSupportsStage(s.deviceId)) {
          wantSync = true;
          break;
        }
      }
    }
    if (!wantSync) {
      if (this.#clipboardSyncTimer) {
        clearInterval(this.#clipboardSyncTimer);
        this.#clipboardSyncTimer = undefined;
      }
      this.#clipboardSyncSeeded = false;
      this.#lastSyncedClipboardText = undefined;
      return;
    }
    if (this.#clipboardSyncTimer) return;
    this.#clipboardSyncSeeded = false;
    void this.#pollClipboardSync();
    this.#clipboardSyncTimer = setInterval(() => {
      void this.#pollClipboardSync();
    }, 850);
    this.#clipboardSyncTimer.unref?.();
  }

  async #pollClipboardSync(): Promise<void> {
    if (this.#closed || this.#clipboardSyncInFlight || !this.#helper.isRunning) return;
    let hasRecipient = false;
    for (const s of this.#sessions.values()) {
      if (s.clipboardSyncEnabled && this.#deviceSupportsStage(s.deviceId)) {
        hasRecipient = true;
        break;
      }
    }
    if (!hasRecipient) {
      this.#reconcileClipboardSyncTimer();
      return;
    }
    this.#clipboardSyncInFlight = true;
    try {
      const res = await this.#helper.clipboard({ action: "read", skipSensitive: true });
      const text = typeof res.text === "string" ? res.text : "";
      if (!this.#clipboardSyncSeeded) {
        this.#clipboardSyncSeeded = true;
        this.#lastSyncedClipboardText = text;
        return;
      }
      if (!text || text.length > 65_536 || text === this.#lastSyncedClipboardText) {
        return;
      }
      this.#lastSyncedClipboardText = text;
      this.#clipboardSyncSeq += 1;
      const reqId = `auto-sync:${this.#clipboardSyncSeq}`;
      for (const s of this.#sessions.values()) {
        if (!s.clipboardSyncEnabled || !this.#deviceSupportsStage(s.deviceId)) continue;
        this.#sendToDevice(s.deviceId, {
          type: "host.desktop.clipboard.result",
          protocolVersion: PROTOCOL_VERSION,
          requestId: reqId,
          sessionId: s.sessionId,
          ok: true,
          text,
          autoSync: true,
        });
      }
    } catch {
      // Transient clipboard read failures should not disrupt the desktop stream.
    } finally {
      this.#clipboardSyncInFlight = false;
    }
  }

  #normalizeHelperFrame(
    rawOrbdFrame: Uint8Array,
    decoded: RemoteDesktopMediaFrame,
  ): { raw: Uint8Array; decoded: RemoteDesktopMediaFrame } {
    if (this.#lastRawHelperSeq !== undefined && decoded.seq <= this.#lastRawHelperSeq) {
      this.#seqOffset = (((this.#lastEmittedSeq ?? 0) + 1 - decoded.seq) >>> 0);
    }
    this.#lastRawHelperSeq = decoded.seq;
    const effectiveSeq = ((decoded.seq + this.#seqOffset) >>> 0);
    this.#lastEmittedSeq = effectiveSeq;
    if (effectiveSeq === decoded.seq) {
      return { raw: rawOrbdFrame, decoded };
    }
    const patched = Uint8Array.from(rawOrbdFrame);
    new DataView(patched.buffer, patched.byteOffset, patched.byteLength).setUint32(12, effectiveSeq, false);
    return {
      raw: patched,
      decoded: {
        ...decoded,
        seq: effectiveSeq,
      },
    };
  }

  #computeAggregateStreamConfig(sessions: Iterable<ActiveDesktopSession> = this.#sessions.values()): {
    displayId: string | undefined;
    maxDimension: number;
    maxFps: number;
    bitrateKbps: number;
    audio: boolean;
  } {
    const list = [...sessions];
    if (list.length === 0) {
      return {
        displayId: this.#helperStreamDisplayId,
        maxDimension: 1920,
        maxFps: 30,
        bitrateKbps: 2_500,
        audio: false,
      };
    }
    if (list.length === 1) {
      const only = list[0]!;
      return {
        displayId: this.#helperStreamDisplayId ?? only.displayId,
        maxDimension: only.currentMaxDimension,
        maxFps: only.currentFps,
        bitrateKbps: only.currentBitrateKbps,
        audio: only.audioEnabled,
      };
    }
    let maxDimension = Infinity;
    let maxFps = Infinity;
    let bitrateKbps = Infinity;
    let anyAudio = false;
    let udpActiveCount = 0;
    for (const s of list) {
      maxDimension = Math.min(maxDimension, s.currentMaxDimension);
      maxFps = Math.min(maxFps, s.currentFps);
      bitrateKbps = Math.min(bitrateKbps, s.currentBitrateKbps);
      if (s.audioEnabled) anyAudio = true;
      if (s.transportMode === "udp_p2p" && s.udp?.isActive) {
        udpActiveCount += 1;
      }
    }
    if (udpActiveCount >= 2) {
      // Bound aggregate Host Wi-Fi unicast fan-out (`N * bitrateKbps <= ~36 Mbps`) across simultaneous UDP viewers
      // so passive phones in Wi-Fi PSM never lose chunks under back-to-back multi-device 4K IDR bursts.
      const perViewerUdpCapKbps = Math.max(6_000, Math.floor(36_000 / udpActiveCount));
      bitrateKbps = Math.min(bitrateKbps, perViewerUdpCapKbps);
    }
    return {
      displayId: this.#helperStreamDisplayId ?? list[0]!.displayId,
      maxDimension,
      maxFps,
      bitrateKbps,
      audio: anyAudio,
    };
  }

  #effectiveEncoderBitrateKbpsFor(session: ActiveDesktopSession): number {
    if (this.#sessions.size <= 1 || !this.#appliedHelperConfig) {
      return session.currentBitrateKbps;
    }
    return Math.min(session.currentBitrateKbps, this.#appliedHelperConfig.bitrateKbps);
  }

  #effectiveEncoderFpsFor(session: ActiveDesktopSession): number {
    if (this.#sessions.size <= 1 || !this.#appliedHelperConfig) {
      return session.currentFps;
    }
    return Math.min(session.currentFps, this.#appliedHelperConfig.maxFps);
  }

  #takePendingInitialFrame(): { raw: Uint8Array; decoded: RemoteDesktopMediaFrame; atMs: number } | undefined {
    const frame = this.#pendingInitialFrame;
    this.#pendingInitialFrame = undefined;
    return frame;
  }
  #startingStreamCount = 0;
  #keyframeRequestInFlight = false;
  #lastKeyframeRequestedAtMs = -Infinity;
  #mcpInFlightCount = 0;
  #mcpLastActiveAt: number | null = null;
  #closed = false;
  #globalGeneration = 0;
  readonly #deviceGenerations = new Map<string, number>();
  readonly #inFlightStarts = new Map<
    string,
    {
      sessionId: string;
      deviceGen: number;
      globalGen: number;
      requestedControl: boolean;
      promise: Promise<void>;
    }
  >();

  #bumpDeviceGeneration(deviceId: string): number {
    const next = (this.#deviceGenerations.get(deviceId) ?? 0) + 1;
    this.#deviceGenerations.set(deviceId, next);
    return next;
  }

  #bumpGlobalGeneration(): number {
    this.#globalGeneration += 1;
    return this.#globalGeneration;
  }

  #isStartCurrent(deviceId: string, deviceGen: number, globalGen: number): boolean {
    return (
      !this.#closed &&
      this.#policy.enabled &&
      this.#globalGeneration === globalGen &&
      this.#deviceGenerations.get(deviceId) === deviceGen
    );
  }

  #releaseHeldButtonsForSession(session: ActiveDesktopSession): void {
    if (session.heldMouseButtons.size === 0 && !session.hasActiveTouchOrPen) {
      return;
    }
    const stageActive = this.#stageController.isStageActiveFor(session.deviceId, session.sessionId);
    const targetDisplayId = stageActive
      ? (this.#stageController.getVirtualDisplayId() ?? session.displayId)
      : session.displayId;
    const events: DesktopHelperEnrichedInputEvent[] = [];
    if (session.heldMouseButtons.size > 0) {
      const buttons = [...session.heldMouseButtons];
      session.heldMouseButtons.clear();
      for (const button of buttons) {
        events.push({
          kind: "mouse",
          action: "up",
          button,
          displayId: targetDisplayId,
        });
      }
    }
    if (session.hasActiveTouchOrPen) {
      session.hasActiveTouchOrPen = false;
      events.push({
        kind: "touch",
        action: "cancel",
        points: [],
        touches: [],
        displayId: targetDisplayId,
      });
    }
    const payload = { displayId: targetDisplayId, events };
    if (!this.#helper.sendInputFast?.(payload)) {
      void this.#helper.sendInput(payload).catch(() => {});
    }
  }

  #clearSessionUdpTimers(session: ActiveDesktopSession): void {
    if (session.udpPublicOfferReleaseTimer !== undefined) {
      clearTimeout(session.udpPublicOfferReleaseTimer);
      session.udpPublicOfferReleaseTimer = undefined;
    }
  }

  #armPublicOfferBootstrapTimerIfNeeded(
    deviceId: string,
    session: ActiveDesktopSession,
    pendingKey: string,
    isStageSetupInFlight: () => boolean,
  ): void {
    if (
      session.udpPublicOfferReleased ||
      session.udpPublicOfferReleaseTimer !== undefined ||
      !session.udp ||
      session.udp.isActive ||
      !hasPublicIpv4UdpCandidate(session.udp.offer.candidates)
    ) {
      return;
    }
    const releaseTimer = setTimeout(() => {
      session.udpPublicOfferReleaseTimer = undefined;
      if (
        this.#closed ||
        session.udpPublicOfferReleased ||
        (this.#startingSessions.get(pendingKey) !== session && this.#sessions.get(deviceId) !== session)
      ) {
        return;
      }
      session.udpPublicOfferReleased = true;
      session.udpPublicOfferTimedOut = true;
      if (!session.udp?.isActive) {
        this.#sendStateToDevice(deviceId, session, undefined, undefined, true, isStageSetupInFlight());
      }
    }, REMOTE_DESKTOP_UDP_BOOTSTRAP_RELEASE_MS);
    releaseTimer.unref?.();
    session.udpPublicOfferReleaseTimer = releaseTimer;
  }

  #maybeRecoverTimedOutBootstrapPort(
    deviceId: string,
    session: ActiveDesktopSession,
    pendingKey?: string,
    isStageSetupInFlight?: () => boolean,
  ): boolean {
    if (
      !session.udpPublicOfferTimedOut ||
      session.udpReboundAfterTimeout ||
      !session.udp ||
      session.udp.isActive ||
      session.remoteUdp.natKind === "hard_sym" ||
      !hasPublicIpv4UdpCandidate(session.remoteUdp.candidates)
    ) {
      return false;
    }
    session.udpReboundAfterTimeout = true;
    void (async () => {
      const udp = session.udp;
      if (!udp || udp.isActive) return;
      const rebound = await udp.rebindPrimaryIpv4Port();
      if (
        !rebound ||
        this.#closed ||
        udp.isActive ||
        (this.#sessions.get(deviceId) !== session &&
          (pendingKey === undefined || this.#startingSessions.get(pendingKey) !== session))
      ) {
        return;
      }
      udp.punchCandidates(session.remoteUdp.candidates, session.remoteUdp);
      this.#sendStateToDevice(
        deviceId,
        session,
        undefined,
        undefined,
        true,
        isStageSetupInFlight ? isStageSetupInFlight() : false,
      );
    })();
    return true;
  }

  #closeSessionUdp(session: ActiveDesktopSession): void {
    this.#clearSessionUdpTimers(session);
    session.udp?.close();
  }

  #effectiveUdpOfferForSession(session: ActiveDesktopSession): RemoteDesktopUdpOffer | undefined {
    const udp = session.udp;
    if (!udp) return undefined;
    const rawOffer = udp.offer;
    if (!session.udpPublicOfferReleased && !udp.isActive) {
      if (hasPublicIpv4UdpCandidate(session.remoteUdp.candidates)) {
        session.udpPublicOfferReleased = true;
      } else {
        const bootstrapCandidates = rawOffer.candidates.filter((c) => !isPublicIpv4UdpCandidate(c));
        if (bootstrapCandidates.length > 0) {
          return {
            ...rawOffer,
            candidates: bootstrapCandidates,
          };
        }
        session.udpPublicOfferReleased = true;
      }
    }
    return rawOffer;
  }

  #isStageDisplayId(displayId: string): boolean {
    const activeVirtualId = this.#stageController.getVirtualDisplayId();
    return activeVirtualId !== undefined && displayId === activeVirtualId;
  }

  async #restoreSessionToPhysicalDesktop(
    deviceId: string,
    sessionId: string,
    exitedVirtualDisplayId?: string,
  ): Promise<void> {
    if (exitedVirtualDisplayId) {
      this.#cachedDisplays = this.#cachedDisplays.filter((d) => d.id !== exitedVirtualDisplayId);
    }
    if (this.#cachedDisplays.length === 0) {
      await this.#probeHelperSafe();
    }
    const live = this.#sessions.get(deviceId);
    if (!live || live.sessionId !== sessionId) return;
    live.stageMode = "desktop";
    const fallbackDisplay =
      (live.desktopDisplayId && live.desktopDisplayId !== exitedVirtualDisplayId
        ? this.#pickDisplay(live.desktopDisplayId)
        : undefined) ??
      this.#pickDisplay(undefined);
    if (!fallbackDisplay) {
      this.#sessions.delete(deviceId);
      this.#releaseHeldButtonsForSession(live);
      this.#closeSessionUdp(live);
      if (this.#sessions.size === 0 && this.#startingStreamCount === 0) {
        this.#resetStreamTracking();
        await this.#helper.stopStream().catch(() => {});
      }
      const formatted = formatDesktopBlockerError(this.#cachedDesktopBlocker ?? "no_displays", this.#platformTag());
      this.#sendStateToDevice(deviceId, undefined, undefined, formatted.stateError);
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        reason: formatted.reason,
        error: formatted.endedError,
      });
      this.#emitStatusChange();
      return;
    }
    live.displayId = fallbackDisplay.id;
    live.desktopDisplayId = fallbackDisplay.id;
    this.#helperStreamDisplayId = fallbackDisplay.id;
    live.needsKeyframe = true;
    await this.#reconfigureHelperForActiveSessions(true);
    await this.#probeHelperSafe();
    const post = this.#sessions.get(deviceId);
    if (post && post.sessionId === sessionId) {
      this.#sendStateToDevice(deviceId, post);
    }
  }

  #closeConflictingDisplaySessions(keepDeviceId: string, displayId: string, exclusiveStage = false): void {
    const isExclusiveTarget = exclusiveStage || this.#isStageDisplayId(displayId);
    for (const [otherId, otherSession] of [...this.#sessions.entries()]) {
      if (otherId === keepDeviceId) continue;
      const otherIsStage =
        otherSession.stageMode === "stage" ||
        this.#stageController.getOwnerDeviceId() === otherId ||
        this.#isStageDisplayId(otherSession.displayId);
      if (!isExclusiveTarget && !otherIsStage && otherSession.displayId === displayId) continue;
      this.#sessions.delete(otherId);
      this.#releaseHeldButtonsForSession(otherSession);
      this.#closeSessionUdp(otherSession);
      if (this.#stageController.getOwnerDeviceId() === otherId) {
        void this.#stageController.handleSessionStopped(otherId, otherSession.sessionId).catch(() => {});
      }
      this.#sendToDevice(otherId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: otherSession.sessionId,
        reason: "replaced",
        error: `Active capture switched to display "${displayId}".`,
      });
    }
    this.#syncStageTelemetry();
  }

  constructor(options: RemoteDesktopManagerOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#policyPath = options.stateDir ? join(options.stateDir, REMOTE_DESKTOP_POLICY_FILE) : undefined;
    this.#helper = options.helper ?? new RemoteDesktopHelperClient({
      ...(options.helperOptions ?? {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });

    if (options.sendMessage && options.publishBinary && options.canSendBulk) {
      this.#transport = {
        sendMessage: options.sendMessage,
        publishBinary: options.publishBinary,
        canSendBulk: options.canSendBulk,
        ...(options.getDevicePath !== undefined ? { getDevicePath: options.getDevicePath } : {}),
        ...(options.getDeviceLabel !== undefined ? { getDeviceLabel: options.getDeviceLabel } : {}),
        ...(options.getRelayUrl !== undefined ? { getRelayUrl: options.getRelayUrl } : {}),
        ...(options.hasDeviceFeature !== undefined ? { hasDeviceFeature: options.hasDeviceFeature } : {}),
        ...(options.onTelemetryEvent !== undefined ? { onTelemetryEvent: options.onTelemetryEvent } : {}),
      };
    }

    const stageLedgerPath = options.stageLedgerPath ?? (options.stateDir ? join(options.stateDir, "stage-ledger.json") : undefined);
    this.#stagePluginManager = new StagePluginManager({
      helper: this.#helper,
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      now: this.#now,
      ...(options.log !== undefined ? { log: options.log } : {}),
      callbacks: {
        deviceSupportsStagePlugins: (deviceId) => this.#deviceSupportsStagePlugins(deviceId),
        deviceCanControlStagePlugins: (deviceId, sessionId) => {
          if (sessionId !== undefined && this.#startingSessions.has(`${deviceId}|${sessionId}`)) {
            return false;
          }
          const session = this.#sessions.get(deviceId);
          if (!session) return false;
          if (sessionId !== undefined && session.sessionId !== sessionId) return false;
          return Boolean(this.#policy.allowInput && session.controlEnabled);
        },
        getActiveStagePid: () => this.#stageController.getActiveFocusTarget()?.pid,
        reopenStageApp: async (deviceId, sessionId, app) => {
          const session = this.#sessions.get(deviceId);
          if (!session || session.sessionId !== sessionId) return;
          if (!this.#policy.allowInput || !session.controlEnabled) return;
          if (!this.#stageController.isStageActiveFor(deviceId, sessionId)) return;
          await this.#stageController.handleWindowAction(deviceId, {
            type: "host.desktop.stage.window.action",
            requestId: `plugin-relaunch-${this.#now()}`,
            sessionId,
            action: "open_app",
            ...(app.bundleId !== undefined ? { bundleId: app.bundleId } : {}),
            ...(app.appName !== undefined ? { appName: app.appName } : {}),
          });
        },
        sendPluginSurface: (deviceId, message) => {
          if (!this.#deviceSupportsStagePlugins(deviceId)) return;
          this.#sendToDevice(deviceId, {
            ...message,
            protocolVersion: PROTOCOL_VERSION,
          });
        },
        sendPluginState: (deviceId, message) => {
          if (!this.#deviceSupportsStagePlugins(deviceId)) return;
          this.#sendToDevice(deviceId, {
            ...message,
            protocolVersion: PROTOCOL_VERSION,
          });
        },
      },
    });
    this.#stageController = new StageController({
      helper: this.#helper,
      ...(stageLedgerPath !== undefined ? { ledgerPath: stageLedgerPath } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.stageOpenAppTimeoutMs !== undefined ? { openAppTimeoutMs: options.stageOpenAppTimeoutMs } : {}),
      now: this.#now,
      ...(options.log !== undefined ? { log: options.log } : {}),
      callbacks: {
        sendStageEvent: (deviceId, event) => {
          if (!this.#deviceSupportsStage(deviceId)) return;
          this.#sendToDevice(deviceId, {
            ...event,
            protocolVersion: PROTOCOL_VERSION,
          });
        },
        sendDesktopState: (deviceId, sessionId) => {
          const session = this.#sessions.get(deviceId);
          if (!session || session.sessionId !== sessionId) return;
          this.#sendStateToDevice(deviceId, session);
        },
        onStageFocusChanged: (focus, reason) => {
          void this.#stagePluginManager.syncFocus(focus, reason);
        },
        onBeforeStageExit: async () => {
          await this.#stagePluginManager.deactivateAll("stage_exited");
        },
        onStageLayoutUpdated: (deviceId, sessionId) => {
          const session = this.#sessions.get(deviceId);
          if (!session || session.sessionId !== sessionId) return;
          const virtualDisplayId = this.#stageController.getVirtualDisplayId();
          if (virtualDisplayId && session.displayId !== virtualDisplayId) {
            session.displayId = virtualDisplayId;
            this.#helperStreamDisplayId = virtualDisplayId;
            session.needsKeyframe = true;
            void this.#reconfigureHelperForActiveSessions(true);
          } else {
            this.#requestHelperKeyframe(this.#now(), true);
          }
        },
        onStageExitedToDesktop: (deviceId, sessionId, exitedVirtualDisplayId) => {
          void this.#restoreSessionToPhysicalDesktop(deviceId, sessionId, exitedVirtualDisplayId);
        },
        onStageOwnerChanged: () => {
          this.#syncStageTelemetry();
        },
        promoteHelperForStage: async () =>
          this.#withStreamLifecycleLock(async () => {
            if (this.#closed || this.#mcpInFlightCount > 0 || this.#startingStreamCount > 0) return false;
            this.#options.log?.(
              "RemoteDesktop recycling unprivileged helper to promote into OrbisDesktopService for Stage Mode",
            );
            if (this.#sessions.size === 0) {
              this.#resetStreamTracking();
            } else {
              this.#helperStreamDisplayId = undefined;
              this.#activeStreamCodec = undefined;
              this.#appliedHelperConfig = undefined;
              this.#appliedHelperMicEnabled = false;
              this.#appliedHelperCameraEnabled = false;
              this.#pendingInitialFrame = undefined;
            }
            this.#appliedHelperNotificationsEnabled = false;
            await this.#helper.stop().catch(() => {});
            return !this.#closed;
          }),
      },
    });

    this.#helper.setCallbacks({
      onFrame: (rawOrbdFrame, decoded) => {
        this.#handleHelperFrame(rawOrbdFrame, decoded);
      },
      onAudio: (rawOrbaPacket, decoded) => {
        this.#handleHelperAudio(rawOrbaPacket, decoded);
      },
      onCursor: (cursor) => {
        this.#handleHelperCursor(cursor);
      },
      onStageEvent: (event) => {
        this.#stageController.handleHelperStageEvent(event);
      },
      onDesktopNotification: (event) => {
        this.#handleHelperDesktopNotification(event);
      },
      onUnexpectedExit: (reason) => {
        this.#handleHelperUnexpectedExit(reason);
      },
    });
  }

  attachHostTransport(transport: RemoteDesktopHostTransport | undefined): void {
    this.#transport = transport;
  }

  isStageSupported(): boolean {
    return this.#stageController.isStageSupported();
  }

  isNativeMomentumSupported(): boolean {
    return this.#platformTag() === "darwin";
  }

  handleDeviceHevcWithdrawn(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    if (!session) return;
    if (session.preferredCodecs?.includes("hevc")) {
      const remaining = session.preferredCodecs.filter((c) => c !== "hevc");
      session.preferredCodecs = remaining.length > 0 ? remaining : ["h264", "jpeg"];
    }
    if (this.#activeStreamCodec === "hevc") {
      this.#activeStreamCodec = undefined;
      session.needsKeyframe = true;
      void this.#reconfigureHelperForActiveSessions(true).then(() => {
        const live = this.#sessions.get(deviceId);
        if (live) this.#sendStateToDevice(deviceId, live);
      });
    }
  }

  isNotificationsSupported(): boolean {
    const plat = this.#options.platform ?? process.platform;
    return plat === "darwin" || plat === "win32" || Boolean(this.#helper.configureNotifications);
  }

  setDeviceNotificationsCapable(deviceId: string, capable: boolean): void {
    const had = this.#notificationDevices.has(deviceId);
    if (capable) {
      this.#notificationDevices.add(deviceId);
    } else {
      this.#notificationDevices.delete(deviceId);
    }
    if (had !== capable) {
      void this.#reconcileHelperNotificationsState();
    }
  }

  pushCachedStateToNotificationDevice(deviceId: string): void {
    if (this.#closed || !this.#deviceSupportsNotifications(deviceId)) return;
    void this.ensureLoaded().then(() => {
      if (this.#closed || !this.#deviceSupportsNotifications(deviceId)) return;
      this.#sendStateToDevice(deviceId, this.#sessions.get(deviceId));
    });
  }

  recoverStageOrphans(): Promise<void> {
    return this.#stageController.recoverOrphansOnStartup();
  }

  handleDeviceStageWithdrawn(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    if (session && this.#stageController.isStageActiveFor(deviceId, session.sessionId)) {
      const targetSid = session.sessionId;
      const exitedVirtualDisplayId = this.#stageController.getVirtualDisplayId();
      void this.#stageController.handleDeviceDisconnected(deviceId).then(async () => {
        await this.#restoreSessionToPhysicalDesktop(deviceId, targetSid, exitedVirtualDisplayId);
      });
    }
  }

  handleDeviceStagePluginsConfirmed(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    if (!session || !this.#stageController.isStageActiveFor(deviceId, session.sessionId)) {
      return;
    }
    this.#stagePluginManager.prepareForActiveStage();
    const focus = this.#stageController.getActiveFocusTarget();
    if (focus) {
      void this.#stagePluginManager.syncFocus(focus, "focus_changed").then(() => {
        this.#stagePluginManager.flushSurfaceToOwner(deviceId, session.sessionId);
      });
    }
  }

  #syncActiveStagePluginForDevice(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    if (!session || !this.#stageController.isStageActiveFor(deviceId, session.sessionId)) {
      return;
    }
    const focus = this.#stageController.getActiveFocusTarget();
    void this.#stagePluginManager.syncFocus(focus, "focus_changed");
  }

  handleDeviceStagePluginsWithdrawn(deviceId: string): void {
    if (this.#stageController.getOwnerDeviceId() === deviceId) {
      void this.#stagePluginManager.deactivateAll("feature_withdrawn");
    }
  }

  #deviceSupportsStage(deviceId: string): boolean {
    return this.#transport?.hasDeviceFeature?.(deviceId, HOST_FEATURE_DESKTOP_STAGE) === true;
  }

  #deviceSupportsStagePlugins(deviceId: string): boolean {
    return (
      this.#deviceSupportsStage(deviceId) &&
      this.#transport?.hasDeviceFeature?.(deviceId, HOST_FEATURE_DESKTOP_STAGE_PLUGINS) === true
    );
  }

  #deviceSupportsHevc(deviceId: string): boolean {
    return this.#transport?.hasDeviceFeature?.(deviceId, HOST_FEATURE_DESKTOP_HEVC) === true;
  }

  #computeSharedPreferredCodecs(sessions: Iterable<ActiveDesktopSession> = this.#sessions.values()): RemoteDesktopCodec[] {
    const list = [...sessions];
    const hostCodecs: RemoteDesktopCodec[] =
      this.#cachedSupportedCodecs.length > 0 ? this.#cachedSupportedCodecs : ["h264", "jpeg"];
    if (list.length === 0) {
      return hostCodecs.filter((c) => c !== "hevc");
    }
    let allowed: RemoteDesktopCodec[] = [...hostCodecs];
    for (const s of list) {
      const deviceAllowsHevc = this.#deviceSupportsHevc(s.deviceId);
      const prefs =
        s.preferredCodecs && s.preferredCodecs.length > 0
          ? s.preferredCodecs.filter((c) => deviceAllowsHevc || c !== "hevc")
          : hostCodecs.filter((c) => deviceAllowsHevc || c !== "hevc");
      allowed = allowed.filter((c) => prefs.includes(c));
    }
    if (allowed.length > 0) {
      // Preserve first viewer's priority order among mutually supported codecs.
      const firstPrefs = list[0]!.preferredCodecs ?? allowed;
      const ordered = firstPrefs.filter((c) => allowed.includes(c));
      for (const c of allowed) {
        if (!ordered.includes(c)) ordered.push(c);
      }
      return ordered;
    }
    return hostCodecs.includes("h264")
      ? ["h264", ...(hostCodecs.includes("jpeg") ? (["jpeg"] as const) : [])]
      : ["jpeg"];
  }

  /**
   * Shipped v0.1.37 Android treats any `host.desktop.state.error` received before frame 1 renders
   * as a fatal session error (`connecting = false` -> `RemoteDesktopBlocker` unmounts `TextureView`)
   * and ignores `state.error` completely once streaming. Post-v0.1.37 clients (`HOST_FEATURE_P2P_V2`)
   * guard `RemoteDesktopBlocker` on `sessionId == null` and surface non-fatal active-session `state.error`
   * notices cleanly on both iOS and Android.
   */
  #deviceSupportsNonFatalActiveStateError(deviceId: string): boolean {
    return this.#transport?.hasDeviceFeature?.(deviceId, HOST_FEATURE_P2P_V2) === true;
  }

  #hasActiveOrStartingDesktopWork(): boolean {
    return (
      this.#sessions.size > 0 ||
      this.#inFlightStarts.size > 0 ||
      this.#startingSessions.size > 0 ||
      this.#startingStreamCount > 0 ||
      this.#mcpInFlightCount > 0
    );
  }

  #deviceSupportsNotifications(deviceId: string): boolean {
    return (
      this.#notificationDevices.has(deviceId) ||
      this.#transport?.hasDeviceFeature?.(deviceId, HOST_FEATURE_DESKTOP_NOTIFICATIONS) === true
    );
  }

  #clearNotificationRetryTimer(): void {
    if (this.#notificationRetryTimer !== undefined) {
      clearTimeout(this.#notificationRetryTimer);
      this.#notificationRetryTimer = undefined;
    }
  }

  #reconcileHelperNotificationsState(): Promise<void> {
    const task = async () => {
      await this.ensureLoaded();
      if (!this.#helper.configureNotifications) return;
      const wantNotifications =
        !this.#closed &&
        this.isNotificationsSupported() &&
        this.#policy.forwardNotifications &&
        this.#notificationDevices.size > 0;
      if (!wantNotifications) {
        this.#clearNotificationRetryTimer();
      }
      if (
        wantNotifications === this.#appliedHelperNotificationsEnabled &&
        (!wantNotifications || this.#helper.isRunning)
      ) {
        return;
      }
      this.#appliedHelperNotificationsEnabled = wantNotifications;
      try {
        const res = await this.#helper.configureNotifications({ enabled: wantNotifications });
        if (wantNotifications && !res.active) {
          this.#appliedHelperNotificationsEnabled = false;
          if (res.error === "accessibility_permission_denied") {
            this.#cachedPermissions = {
              ...this.#cachedPermissions,
              accessibility: "denied",
            };
            this.#broadcastStateToNotificationDevices(res.error);
            this.#emitStatusChange();
          }
        }
      } catch (err) {
        if (wantNotifications) {
          this.#appliedHelperNotificationsEnabled = false;
          this.#options.log?.(
            `Desktop notification watcher failed to start: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    };
    const next = this.#notificationsReconcileChain.then(task, task);
    this.#notificationsReconcileChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #handleHelperDesktopNotification(event: DesktopHelperNotificationEvent): void {
    if (this.#closed || !this.#policy.forwardNotifications || this.#notificationDevices.size === 0) {
      return;
    }
    if (this.#emittedNotificationIds.has(event.notificationId)) {
      return;
    }
    this.#emittedNotificationIds.add(event.notificationId);
    while (this.#emittedNotificationIds.size > 256) {
      const oldest = this.#emittedNotificationIds.values().next().value;
      if (oldest === undefined) break;
      this.#emittedNotificationIds.delete(oldest);
    }

    for (const deviceId of this.#notificationDevices) {
      if (!this.#deviceSupportsNotifications(deviceId)) continue;
      this.#sendToDevice(deviceId, {
        type: "host.desktop.notification",
        protocolVersion: PROTOCOL_VERSION,
        notificationId: event.notificationId,
        ...(event.appName ? { appName: event.appName } : {}),
        ...(event.bundleId ? { bundleId: event.bundleId } : {}),
        ...(event.appId ? { appId: event.appId } : {}),
        title: event.title,
        ...(event.subtitle ? { subtitle: event.subtitle } : {}),
        ...(event.body ? { body: event.body } : {}),
        createdAt: event.createdAt,
      });
    }
  }

  #broadcastStateToNotificationDevices(error?: string, excludeDeviceId?: string): void {
    const notified = new Set<string>();
    for (const [deviceId, session] of this.#sessions.entries()) {
      if (deviceId === excludeDeviceId) continue;
      notified.add(deviceId);
      this.#sendStateToDevice(deviceId, session, undefined, error);
    }
    for (const deviceId of this.#notificationDevices) {
      if (deviceId === excludeDeviceId || notified.has(deviceId)) continue;
      this.#sendStateToDevice(deviceId, undefined, undefined, error);
    }
  }

  #effectiveDisplayRefreshHz(deviceId: string, session: ActiveDesktopSession): number | undefined {
    if (this.#stageController.isStageActiveFor(deviceId, session.sessionId)) {
      const stageHz = this.#stageController.getStageRefreshHz();
      if (stageHz !== undefined) return stageHz;
    }
    return this.#pickDisplay(session.displayId)?.refreshHz;
  }

  get policy(): RemoteDesktopFullPolicy {
    return { ...this.#policy };
  }

  /**
   * Resolves the Host directory where mobile files/images sent from Remote Desktop's
   * input bar are staged on disk before native clipboard + paste injection.
   */
  resolveUploadDirectory(): string {
    if (this.#options.uploadDir?.trim()) {
      return resolve(this.#options.uploadDir.trim());
    }
    if (this.#options.stateDir && isInsideSystemTmp(this.#options.stateDir)) {
      return join(resolve(this.#options.stateDir), "desktop-uploads");
    }
    const home = homedir()?.trim();
    if (home) {
      return join(resolve(home), "Downloads", "Orbis");
    }
    if (this.#options.stateDir) {
      return join(resolve(this.#options.stateDir), "desktop-uploads");
    }
    return join(resolve(tmpdir()), "orbis-desktop-uploads");
  }

  /**
   * Verifies that `deviceId` currently holds an active (or actively starting),
   * control-enabled Remote Desktop session permitted by Host policy to upload
   * and paste files/images into the desktop.
   */
  canAcceptDeviceFileInput(deviceId: string): { ok: true } | { ok: false; error: string } {
    if (!this.#policy.enabled) {
      return { ok: false, error: "Remote desktop is disabled on this computer." };
    }
    if (!this.#policy.allowInput) {
      return { ok: false, error: "Remote desktop input is disabled by Host policy." };
    }
    const session = this.#sessions.get(deviceId);
    if (session) {
      if (!session.controlEnabled) {
        return { ok: false, error: "Remote desktop session is in view-only mode; file input is denied." };
      }
      return { ok: true };
    }
    const inFlight = this.#inFlightStarts.get(deviceId);
    if (inFlight && this.#isStartCurrent(deviceId, inFlight.deviceGen, inFlight.globalGen)) {
      const pendingKey = `${deviceId}|${inFlight.sessionId}`;
      const starting = this.#startingSessions.get(pendingKey);
      const effectiveControl = starting
        ? starting.controlEnabled
        : Boolean(inFlight.requestedControl && this.#policy.allowInput);
      if (!effectiveControl) {
        return { ok: false, error: "Remote desktop session is in view-only mode; file input is denied." };
      }
      return { ok: true };
    }
    return { ok: false, error: "No active remote desktop session for this device." };
  }

  async ensureLoaded(): Promise<void> {
    if (!this.#policyPath) return;
    this.#policyLoadPromise ??= this.#loadPolicyFromDisk();
    await this.#policyLoadPromise;
  }

  async #loadPolicyFromDisk(): Promise<void> {
    if (!this.#policyPath) return;
    try {
      const text = await readFile(this.#policyPath, "utf8");
      if (this.#policyMutated) return;
      const parsed = JSON.parse(text) as unknown;
      if (isRecord(parsed)) {
        const next: RemoteDesktopFullPolicy = {
          enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_REMOTE_DESKTOP_POLICY.enabled,
          allowInput: typeof parsed.allowInput === "boolean" ? parsed.allowInput : DEFAULT_REMOTE_DESKTOP_POLICY.allowInput,
          mcpMode:
            parsed.mcpMode === "off" || parsed.mcpMode === "view_only" || parsed.mcpMode === "full_control"
              ? parsed.mcpMode
              : DEFAULT_REMOTE_DESKTOP_POLICY.mcpMode,
          forwardNotifications:
            typeof parsed.forwardNotifications === "boolean"
              ? parsed.forwardNotifications
              : DEFAULT_REMOTE_DESKTOP_POLICY.forwardNotifications,
        };
        this.#policy = next;
      }
    } catch {
      // Missing or unreadable policy file defaults cleanly to out-of-the-box enabled policy.
    }
  }

  async #persistPolicyToDisk(): Promise<void> {
    if (!this.#policyPath) return;
    try {
      await mkdir(dirname(this.#policyPath), { recursive: true });
      const tmpPath = `${this.#policyPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmpPath, `${JSON.stringify(this.#policy, null, 2)}\n`, "utf8");
      await rename(tmpPath, this.#policyPath).catch(async (err) => {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      });
    } catch (err) {
      this.#options.log?.(`Failed to save remote-desktop-policy.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  getStatus(): RemoteDesktopControlStatus {
    const activeDevices: RemoteDesktopActiveDeviceSummary[] = [];
    for (const session of this.#sessions.values()) {
      const label = this.#transport?.getDeviceLabel?.(session.deviceId);
      activeDevices.push({
        deviceId: session.deviceId,
        ...(label ? { label } : {}),
        sessionId: session.sessionId,
        displayId: session.displayId,
        controlEnabled: session.controlEnabled,
        transportMode: session.transportMode,
        codec: session.codec,
        quality: session.quality,
        targetBitrateKbps: this.#effectiveEncoderBitrateKbpsFor(session),
        targetFps: this.#effectiveEncoderFpsFor(session),
        sentFrames: session.sentFrames,
        droppedFrames: session.droppedFrames,
        startedAt: session.startedAt,
      });
    }
    return {
      policy: { ...this.#policy },
      permissions: { ...this.#cachedPermissions },
      activeSessionsCount: activeDevices.length,
      activeDevices,
      mcpActive: this.#mcpInFlightCount > 0,
      mcpLastActiveAt: this.#mcpLastActiveAt,
      helperRunning: this.#helper.isRunning,
    };
  }

  async readStatus(probe = false, restartIdleHelper = false): Promise<RemoteDesktopControlStatus> {
    await this.ensureLoaded();
    if (restartIdleHelper && !this.#hasActiveOrStartingDesktopWork() && this.#helper.isRunning) {
      this.#resetStreamTracking();
      this.#appliedHelperNotificationsEnabled = false;
      await this.#helper.stop().catch(() => {});
    }
    if (probe) {
      await this.#probeHelperSafe();
      void this.#reconcileHelperNotificationsState();
      this.#emitStatusChange();
    }
    return this.getStatus();
  }

  async setPolicy(patch: {
    enabled?: boolean;
    allowInput?: boolean;
    mcpMode?: RemoteDesktopMcpMode;
    forwardNotifications?: boolean;
  }): Promise<RemoteDesktopControlStatus> {
    await this.ensureLoaded();
    this.#policyMutated = true;
    const prevForwardNotifications = this.#policy.forwardNotifications;

    const next: RemoteDesktopFullPolicy = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : this.#policy.enabled,
      allowInput: typeof patch.allowInput === "boolean" ? patch.allowInput : this.#policy.allowInput,
      mcpMode:
        patch.mcpMode === "off" || patch.mcpMode === "view_only" || patch.mcpMode === "full_control"
          ? patch.mcpMode
          : this.#policy.mcpMode,
      forwardNotifications:
        typeof patch.forwardNotifications === "boolean"
          ? patch.forwardNotifications
          : this.#policy.forwardNotifications,
    };
    this.#policy = next;
    await this.#persistPolicyToDisk();

    if (next.forwardNotifications !== prevForwardNotifications) {
      await this.#reconcileHelperNotificationsState();
    }

    if (!next.enabled) {
      this.#bumpGlobalGeneration();
      await this.disconnectAllSessions("disabled");
      if (next.forwardNotifications !== prevForwardNotifications) {
        this.#broadcastStateToNotificationDevices();
      }
    } else if (!next.allowInput) {
      for (const session of this.#sessions.values()) {
        if (session.controlEnabled || session.micEnabled || session.cameraEnabled) {
          this.#releaseHeldButtonsForSession(session);
          session.controlEnabled = false;
          session.micEnabled = false;
          session.cameraEnabled = false;
          this.#syncActiveStagePluginForDevice(session.deviceId);
          this.#sendStateToDevice(session.deviceId, session);
        } else if (next.forwardNotifications !== prevForwardNotifications) {
          this.#sendStateToDevice(session.deviceId, session);
        }
      }
      if (next.forwardNotifications !== prevForwardNotifications) {
        for (const deviceId of this.#notificationDevices) {
          if (!this.#sessions.has(deviceId)) {
            this.#sendStateToDevice(deviceId, undefined);
          }
        }
      }
      void this.#reconcileHelperMicState();
      void this.#reconcileHelperCameraState();
      this.#emitStatusChange();
    } else {
      for (const session of this.#sessions.values()) {
        if (session.clientRequestedControl && !session.controlEnabled) {
          session.controlEnabled = true;
          this.#syncActiveStagePluginForDevice(session.deviceId);
        }
        this.#sendStateToDevice(session.deviceId, session);
      }
      if (next.forwardNotifications !== prevForwardNotifications) {
        for (const deviceId of this.#notificationDevices) {
          if (!this.#sessions.has(deviceId)) {
            this.#sendStateToDevice(deviceId, undefined);
          }
        }
      }
      this.#emitStatusChange();
    }

    return this.getStatus();
  }

  /**
   * Immediately terminates all active remote desktop sessions, closes UDP sockets,
   * emits `host.desktop.ended`, and stops the native helper process (Host tray panic button).
   */
  async disconnectAllSessions(
    reason: "stopped" | "disabled" | "disconnected" = "stopped",
  ): Promise<RemoteDesktopControlStatus> {
    this.#bumpGlobalGeneration();
    const entries = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#resetStreamTracking();

    for (const session of entries) {
      this.#releaseHeldButtonsForSession(session);
      this.#closeSessionUdp(session);
      if (reason !== "disconnected") {
        this.#sendToDevice(session.deviceId, {
          type: "host.desktop.ended",
          protocolVersion: PROTOCOL_VERSION,
          sessionId: session.sessionId,
          reason,
        });
      }
    }

    await this.#reconcileHelperMicState().catch(() => {});
    await this.#reconcileHelperCameraState().catch(() => {});
    this.#reconcileClipboardSyncTimer();
    await this.#helper.stopStream().catch(() => {});
    await this.#stageController.handleAllSessionsStopped().catch(() => {});
    if (reason === "disconnected" || !this.#policy.forwardNotifications || this.#notificationDevices.size === 0) {
      this.#appliedHelperNotificationsEnabled = false;
      await this.#helper.stop().catch(() => {});
    } else {
      await this.#reconcileHelperNotificationsState().catch(() => {});
    }
    this.#emitStatusChange();
    return this.getStatus();
  }

  /**
   * Cleans up any active session belonging to `deviceId` upon disconnect, feature withdrawal, or revocation.
   */
  handleDeviceDisconnected(deviceId: string): void {
    this.#bumpDeviceGeneration(deviceId);
    if (this.#notificationDevices.delete(deviceId)) {
      void this.#reconcileHelperNotificationsState();
    }
    for (const key of this.#preStartConfigures.keys()) {
      if (key.startsWith(`${deviceId}|`)) {
        this.#preStartConfigures.delete(key);
      }
    }
    const session = this.#sessions.get(deviceId);
    if (!session) {
      void this.#stageController.handleDeviceDisconnected(deviceId).catch(() => {});
      return;
    }
    this.#sessions.delete(deviceId);
    this.#releaseHeldButtonsForSession(session);
    this.#closeSessionUdp(session);
    void this.#reconcileHelperMicState();
    void this.#reconcileHelperCameraState();
    this.#reconcileClipboardSyncTimer();
    if (this.#sessions.size === 0) {
      if (this.#startingStreamCount === 0) {
        this.#resetStreamTracking();
      } else {
        this.#helperStreamDisplayId = undefined;
        this.#activeStreamCodec = undefined;
        this.#appliedHelperConfig = undefined;
      }
      void this.#helper
        .stopStream()
        .catch(() => {})
        .finally(() => {
          void this.#stageController.handleDeviceDisconnected(deviceId).catch(() => {});
        });
    } else {
      void this.#stageController
        .handleDeviceDisconnected(deviceId)
        .catch(() => {})
        .finally(() => {
          void this.#reconfigureHelperForActiveSessions(true);
        });
    }
    this.#emitStatusChange();
  }

  /**
   * Releases any held pointer buttons immediately when all control paths to `deviceId`
   * drop temporarily while keeping the 60s media & Stage session lease intact (ADR-0151 Invariant 3).
   */
  handleDeviceControlInterrupted(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    if (!session) return;
    this.#releaseHeldButtonsForSession(session);
    void this.#stagePluginManager.handleControlInterrupted(deviceId);
  }

  /**
   * Adapts stream bitrate/FPS/resolution when the underlying DeviceLink switches between Relay and LAN.
   */
  handleDevicePathChanged(deviceId: string, nextPath: PathKind | undefined): void {
    if (nextPath === undefined) {
      this.handleDeviceDisconnected(deviceId);
      return;
    }
    const session = this.#sessions.get(deviceId);
    if (!session) return;
    void session.udp?.refreshCandidatesAsync();
    if (session.transportMode === "udp_p2p" && session.udp?.isActive) {
      // Dedicated UDP P2P media socket is already active and independent of DeviceLink (`relay`/`p2p`/`lan`):
      // never reset ABR bitrate or force an unrequested 4K IDR burst on background DeviceLink churn.
      this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
      return;
    }
    session.udp?.punchCandidates(session.remoteUdp.candidates, session.remoteUdp);
    // When UDP is not active (`transportMode === "e2ee"`), physical LAN WebSocket uses the TCP-safe E2EE ceiling
    // (avoiding 40+ Mbps base64 JSON WebSocket floods), while ADR-0122 KCP (`nextPath === "p2p"`) uses Relay-safe E2EE.
    const isDirect = nextPath === "lan";
    const profile = selectDesktopStreamProfile({
      quality: session.quality,
      isDirectPath: isDirect,
      transportMode: session.transportMode,
      explicitMaxDimension: session.explicitMaxDimension,
      explicitMaxFps: session.explicitMaxFps,
      clientMaxFps: session.clientMaxFps,
      hostDisplayRefreshHz: this.#effectiveDisplayRefreshHz(deviceId, session),
    });
    session.ceilingProfile = profile;
    session.currentMaxDimension = profile.maxDimension;
    session.currentFps = profile.maxFps;
    session.currentBitrateKbps = profile.bitrateKbps;
    session.lastConfiguredBitrateKbps = profile.bitrateKbps;
    session.lastConfiguredFps = profile.maxFps;
    session.baselineMinRttMs = undefined;
    session.lastCongestedAtMs = -Infinity;
    session.lastLossBackoffAtMs = -Infinity;
    session.lastLossCeilingKbps = undefined;
    session.needsKeyframe = true;
    void this.#reconfigureHelperForActiveSessions(true);
    this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
    this.#emitStatusChange();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#reconcileClipboardSyncTimer();
    this.#clearNotificationRetryTimer();
    this.#notificationDevices.clear();
    this.#appliedHelperNotificationsEnabled = false;
    this.#bumpGlobalGeneration();
    await this.#stagePluginManager.deactivateAll("shutdown").catch(() => {});
    await this.disconnectAllSessions("disconnected");
    await this.#stageController.close().catch(() => {});
  }

  // ── Device E2EE Protocol Message Dispatch ──

  async handleDeviceMessage(deviceId: string, message: HostDesktopDeviceRequest): Promise<void> {
    if (this.#closed) return;
    await this.ensureLoaded();

    switch (message.type) {
      case "host.desktop.state.read":
        await this.#handleStateRead(deviceId, message);
        return;
      case "host.desktop.notifications.set":
        await this.#handleNotificationsSet(deviceId, message);
        return;
      case "host.desktop.start":
        await this.#handleStart(deviceId, message);
        return;
      case "host.desktop.configure":
        await this.#handleConfigure(deviceId, message);
        return;
      case "host.desktop.stop":
        await this.#handleStop(deviceId, message);
        return;
      case "host.desktop.frame.ack":
        this.#handleFrameAck(deviceId, message);
        return;
      case "host.desktop.input":
        await this.#handleInput(deviceId, message);
        return;
      case "host.desktop.mic.frame":
        this.#handleMicFrame(deviceId, message);
        return;
      case "host.desktop.camera.frame":
        this.#handleCameraFrame(deviceId, message);
        return;
      case "host.desktop.clipboard":
        await this.#handleClipboard(deviceId, message);
        return;
      case "host.desktop.stage.launcher.list":
        await this.#handleStageLauncherList(deviceId, message);
        return;
      case "host.desktop.stage.window.action":
        await this.#handleStageWindowAction(deviceId, message);
        return;
      case "host.desktop.stage.text.commit":
        await this.#handleStageTextCommit(deviceId, message);
        return;
      case "host.desktop.stage.menu.list":
        await this.#handleStageMenuList(deviceId, message);
        return;
      case "host.desktop.stage.menu.invoke":
        await this.#handleStageMenuInvoke(deviceId, message);
        return;
      case "host.desktop.stage.plugin.action":
        await this.#handleStagePluginAction(deviceId, message);
        return;
    }
  }

  async #handleStateRead(deviceId: string, request: HostDesktopStateReadRequest): Promise<void> {
    let probeError: string | undefined;
    if (this.#policy.enabled) {
      probeError = await this.#probeHelperSafe();
    }
    const inFlight = this.#inFlightStarts.get(deviceId);
    const existing =
      this.#sessions.get(deviceId) ??
      (inFlight && this.#isStartCurrent(deviceId, inFlight.deviceGen, inFlight.globalGen)
        ? this.#startingSessions.get(`${deviceId}|${inFlight.sessionId}`)
        : undefined);
    if (existing?.udp) {
      const prevCandSig = JSON.stringify(existing.udp.offer.candidates);
      const refreshed = await existing.udp.refreshCandidatesAsync();
      if (existing !== this.#sessions.get(deviceId) && existing !== this.#startingSessions.get(`${deviceId}|${existing.sessionId}`)) return;
      const localCandsChanged = JSON.stringify(refreshed) !== prevCandSig;
      if (
        existing.transportMode !== "udp_p2p" &&
        existing.remoteUdp.candidates.length &&
        (localCandsChanged || this.#now() - existing.startedAt >= 12_000)
      ) {
        existing.udp.punchCandidates(existing.remoteUdp.candidates, existing.remoteUdp);
      }
    }
    const stateError =
      probeError ??
      (!existing && this.#policy.enabled && this.#cachedDesktopBlocker
        ? formatDesktopBlockerError(this.#cachedDesktopBlocker, this.#platformTag()).stateError
        : undefined);
    this.#sendStateToDevice(deviceId, existing, request.requestId, stateError, true);
    this.#emitStatusChange();
  }

  async #handleNotificationsSet(
    deviceId: string,
    request: HostDesktopNotificationsSetRequest,
  ): Promise<void> {
    if (!this.#deviceSupportsNotifications(deviceId)) return;
    await this.setPolicy({ forwardNotifications: request.enabled });
    let probeError: string | undefined;
    if (request.enabled) {
      probeError = await this.#probeHelperSafe();
    }
    const existing = this.#sessions.get(deviceId);
    this.#sendStateToDevice(deviceId, existing, request.requestId, probeError, Boolean(existing));
    this.#broadcastStateToNotificationDevices(undefined, deviceId);
    this.#emitStatusChange();
  }

  async #handleStart(deviceId: string, request: HostDesktopStartRequest): Promise<void> {
    const globalGen = this.#globalGeneration;
    const deviceGen = this.#bumpDeviceGeneration(deviceId);
    const pendingKey = `${deviceId}|${request.sessionId}`;
    this.#prunePreStartConfigures();
    const preQueued = this.#preStartConfigures.get(pendingKey)?.requests ?? [];
    this.#preStartConfigures.delete(pendingKey);
    this.#pendingStartConfigures.set(pendingKey, [...preQueued]);

    let initialRequestedControl = request.controlEnabled ?? true;
    for (const cfg of preQueued) {
      if (cfg.controlEnabled !== undefined) {
        initialRequestedControl = Boolean(cfg.controlEnabled);
      }
    }

    let resolveStart!: () => void;
    const startPromise = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });
    const inFlightEntry = {
      sessionId: request.sessionId,
      deviceGen,
      globalGen,
      requestedControl: initialRequestedControl,
      promise: startPromise,
    };
    this.#inFlightStarts.set(deviceId, inFlightEntry);

    try {
      await this.#handleStartInner(deviceId, request, deviceGen, globalGen, pendingKey);
    } finally {
      this.#pendingStartConfigures.delete(pendingKey);
      const lingeringStarting = this.#startingSessions.get(pendingKey);
      if (lingeringStarting?.sessionId === request.sessionId) {
        this.#startingSessions.delete(pendingKey);
        if (this.#sessions.get(deviceId) !== lingeringStarting) {
          this.#closeSessionUdp(lingeringStarting);
        }
      }
      if (this.#inFlightStarts.get(deviceId) === inFlightEntry) {
        this.#inFlightStarts.delete(deviceId);
      }
      resolveStart();
    }
  }

  async #handleStartInner(
    deviceId: string,
    request: HostDesktopStartRequest,
    deviceGen: number,
    globalGen: number,
    pendingKey: string,
  ): Promise<void> {

    if (!this.#policy.enabled) {
      this.#sendStateToDevice(deviceId, undefined, request.requestId, "remote_desktop_disabled");
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: "disabled",
        error: "Remote desktop is disabled on this computer.",
      });
      return;
    }

    // First-principles decoupling: bind UDP sockets and gather initial STUN candidates in parallel with
    // helper / Stage virtual-display startup so mobile early punch bursts never wait 700-900ms on OS display setup.
    let earlySessionRef: ActiveDesktopSession | undefined;
    let earlyActivatedPeer: { address: string; port: number; family?: "ipv4" | "ipv6" | undefined } | undefined;
    let stageSetupInFlight = false;
    const applyUdpActivation = (
      session: ActiveDesktopSession,
      peer: { address: string; port: number; family?: "ipv4" | "ipv6" | undefined },
    ) => {
      this.#options.log?.(
        `RemoteDesktop UDP P2P activated for ${session.sessionId} -> ${peer.address}:${peer.port} (${peer.family})`,
      );
      this.#clearSessionUdpTimers(session);
      session.udpPublicOfferReleased = true;
      session.transportMode = "udp_p2p";
      session.inFlightFrames.length = 0;
      const directProfile = selectDesktopStreamProfile({
        quality: session.quality,
        isDirectPath: true,
        transportMode: "udp_p2p",
        explicitMaxDimension: session.explicitMaxDimension,
        explicitMaxFps: session.explicitMaxFps,
        clientMaxFps: session.clientMaxFps,
        hostDisplayRefreshHz: this.#effectiveDisplayRefreshHz(deviceId, session),
      });
      session.ceilingProfile = directProfile;
      session.currentMaxDimension = directProfile.maxDimension;
      session.currentFps = directProfile.maxFps;
      session.currentBitrateKbps = directProfile.bitrateKbps;
      session.lastConfiguredBitrateKbps = directProfile.bitrateKbps;
      session.lastConfiguredFps = directProfile.maxFps;
      session.baselineMinRttMs = undefined;
      session.lastCongestedAtMs = -Infinity;
      session.lastLossBackoffAtMs = -Infinity;
      session.lastLossCeilingKbps = undefined;
      session.lastKeyframeSentSeq = undefined;
      session.lastKeyframeSentAtMs = undefined;
      session.pendingE2eeRescueKeyframeSeq = undefined;
      session.needsKeyframe = true;
      session.consecutivePliCount = 0;
      if (this.#sessions.get(deviceId) === session) {
        this.#recordDesktopUdpPunchIfNeeded(session);
        void this.#reconfigureHelperForActiveSessions(true);
        this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
        this.#emitStatusChange();
      } else if (this.#startingSessions.get(pendingKey) === session) {
        this.#sendStateToDevice(deviceId, session, undefined, undefined, true, stageSetupInFlight);
      }
    };
    const udpCreatePromise: Promise<RemoteDesktopUdpTransport | undefined> =
      this.#options.udpOptions !== false
        ? (async () => {
            try {
              const activeRelayUrl = this.#transport?.getRelayUrl?.();
              const created = await RemoteDesktopUdpTransport.create({
                ...(activeRelayUrl ? { relayUrl: activeRelayUrl } : {}),
                ...(this.#options.udpOptions ?? {}),
                ...(this.#options.now ? { now: this.#options.now } : {}),
                ...(this.#options.log ? { log: this.#options.log } : {}),
                onActivated: (peer) => {
                  const session = earlySessionRef;
                  if (!session) {
                    earlyActivatedPeer = peer;
                    return;
                  }
                  earlyActivatedPeer = undefined;
                  if (
                    this.#sessions.get(deviceId) !== session &&
                    this.#startingSessions.get(pendingKey) !== session
                  ) {
                    return;
                  }
                  applyUdpActivation(session, peer);
                },
                onCandidatesUpdated: (updatedOffer) => {
                  const session = earlySessionRef;
                  if (
                    !session ||
                    !session.udp ||
                    (this.#sessions.get(deviceId) !== session && this.#startingSessions.get(pendingKey) !== session)
                  ) {
                    return;
                  }
                  this.#options.log?.(
                    `RemoteDesktop UDP offer updated for ${session.sessionId}: nat=${updatedOffer.natKind ?? "unknown"} candidates=${updatedOffer.candidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
                  );
                  if (session.transportMode !== "udp_p2p" && session.remoteUdp.candidates.length) {
                    session.udp?.punchCandidates(session.remoteUdp.candidates, session.remoteUdp);
                  }
                  this.#armPublicOfferBootstrapTimerIfNeeded(
                    deviceId,
                    session,
                    pendingKey,
                    () => stageSetupInFlight,
                  );
                  this.#sendStateToDevice(deviceId, session, undefined, undefined, true, stageSetupInFlight);
                },
                onControlMessage: (rawPayload, meta) => {
                  const session = earlySessionRef;
                  if (!session || this.#sessions.get(deviceId) !== session) return;
                  if (!isRecord(rawPayload) || typeof rawPayload.type !== "string") return;
                  const cleanPayload: Record<string, unknown> = { ...rawPayload };
                  delete cleanPayload.protocolVersion;
                  if (cleanPayload.type === "host.desktop.input") {
                    const parsed = HostDesktopInputRequestSchema.safeParse(cleanPayload);
                    if (!parsed.success) return;
                    if (meta.requiresAck) {
                      if (
                        session.lastUdpMoveSeq === undefined ||
                        isNewerUint32Seq(meta.seq, session.lastUdpMoveSeq)
                      ) {
                        session.lastUdpMoveSeq = meta.seq;
                      }
                    } else {
                      const allMoves = parsed.data.events.every(
                        (ev) => (ev.kind === "mouse" || ev.kind === "touch") && ev.action === "move",
                      );
                      if (allMoves) {
                        if (
                          session.lastUdpMoveSeq !== undefined &&
                          !isNewerUint32Seq(meta.seq, session.lastUdpMoveSeq)
                        ) {
                          return;
                        }
                        session.lastUdpMoveSeq = meta.seq;
                      }
                    }
                    void this.#handleInput(deviceId, parsed.data);
                  } else if (cleanPayload.type === "host.desktop.frame.ack") {
                    const parsed = HostDesktopFrameAckSchema.safeParse(cleanPayload);
                    if (!parsed.success) return;
                    this.#handleFrameAck(deviceId, parsed.data, meta.onActivePath);
                  } else if (cleanPayload.type === "host.desktop.stage.text.commit") {
                    const parsed = HostDesktopStageTextCommitRequestSchema.safeParse(cleanPayload);
                    if (!parsed.success) return;
                    void this.#handleStageTextCommit(deviceId, parsed.data);
                  } else if (cleanPayload.type === "host.desktop.stage.plugin.action") {
                    const parsed = HostDesktopStagePluginActionRequestSchema.safeParse(cleanPayload);
                    if (!parsed.success) return;
                    void this.#handleStagePluginAction(deviceId, parsed.data);
                  } else if (cleanPayload.type === "host.desktop.mic.frame") {
                    const parsed = HostDesktopMicFrameRequestSchema.safeParse(cleanPayload);
                    if (!parsed.success) return;
                    this.#handleMicFrame(deviceId, parsed.data);
                  } else if (cleanPayload.type === "host.desktop.camera.frame") {
                    const parsed = HostDesktopCameraFrameRequestSchema.safeParse(cleanPayload);
                    if (!parsed.success) return;
                    this.#handleCameraFrame(deviceId, parsed.data);
                  }
                },
                onMicAudioPacket: (rawOrba) => {
                  const session = earlySessionRef;
                  if (!session || this.#sessions.get(deviceId) !== session) return;
                  this.#forwardClientMicPacket(session, rawOrba);
                },
                onCameraPacket: (rawOrbc) => {
                  const session = earlySessionRef;
                  if (!session || this.#sessions.get(deviceId) !== session) return;
                  this.#forwardClientCameraPacket(session, rawOrbc);
                },
                onMtuClamped: (maxDatagramBytes) => {
                  const session = earlySessionRef;
                  if (!session || this.#sessions.get(deviceId) !== session) return;
                  this.#options.log?.(
                    `RemoteDesktop UDP MTU auto-clamped to ${maxDatagramBytes}B for ${session.sessionId}; emitting fresh keyframe`,
                  );
                  session.inFlightFrames.length = 0;
                  session.lastKeyframeSentAtMs = undefined;
                  session.needsKeyframe = true;
                  void this.#reconfigureHelperForActiveSessions(true);
                },
                onCongestionLoss: (sample) => {
                  const session = earlySessionRef;
                  if (!session || this.#sessions.get(deviceId) !== session) return;
                  this.#handleUdpCongestionLoss(session, sample);
                },
                onFallback: (reason) => {
                  const session = earlySessionRef;
                  if (!session || this.#sessions.get(deviceId) !== session) return;
                  this.#options.log?.(`RemoteDesktop UDP fallback (${reason}) for ${session.sessionId} -> E2EE`);
                  this.#clearSessionUdpTimers(session);
                  session.udpPublicOfferReleased = true;
                  session.transportMode = "e2ee";
                  // Drop stale un-ACKed UDP in-flight accounting immediately so Relay E2EE emits IDR with 0ms delay.
                  session.inFlightFrames.length = 0;
                  session.udp?.refreshCandidates();
                  const currentPath = this.#transport?.getDevicePath?.(deviceId);
                  const fallbackProfile = selectDesktopStreamProfile({
                    quality: session.quality,
                    isDirectPath: currentPath === "lan",
                    transportMode: "e2ee",
                    explicitMaxDimension: session.explicitMaxDimension,
                    explicitMaxFps: session.explicitMaxFps,
                    clientMaxFps: session.clientMaxFps,
                    hostDisplayRefreshHz: this.#effectiveDisplayRefreshHz(deviceId, session),
                  });
                  session.ceilingProfile = fallbackProfile;
                  session.currentMaxDimension = fallbackProfile.maxDimension;
                  session.currentFps = fallbackProfile.maxFps;
                  session.currentBitrateKbps = fallbackProfile.bitrateKbps;
                  session.lastConfiguredBitrateKbps = fallbackProfile.bitrateKbps;
                  session.lastConfiguredFps = fallbackProfile.maxFps;
                  session.baselineMinRttMs = undefined;
                  session.lastCongestedAtMs = -Infinity;
                  session.lastLossBackoffAtMs = -Infinity;
                  session.lastKeyframeSentSeq = undefined;
                  session.lastKeyframeSentAtMs = undefined;
                  session.pendingE2eeRescueKeyframeSeq = undefined;
                  session.needsKeyframe = true;
                  session.consecutivePliCount = 0;
                  void this.#reconfigureHelperForActiveSessions(true);
                  this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
                  this.#emitStatusChange();
                },
              });
              if (this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
                created.punchCandidates(request.udpCandidates, desktopUdpSnapshot(request));
              }
              return created;
            } catch (err) {
              this.#options.log?.(
                `Failed to bind RemoteDesktop UDP socket: ${err instanceof Error ? err.message : String(err)}`,
              );
              return undefined;
            }
          })()
        : Promise.resolve(undefined);
    const closeEarlyUdp = () => {
      void udpCreatePromise.then((u) => u?.close()).catch(() => {});
    };

    const probeError = await this.#probeHelperSafe();
    if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
      closeEarlyUdp();
      return;
    }
    if (probeError) {
      closeEarlyUdp();
      const formatted = formatDesktopBlockerError(probeError, this.#platformTag());
      this.#sendStateToDevice(deviceId, undefined, request.requestId, formatted.stateError);
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: formatted.reason,
        error: formatted.endedError,
      });
      return;
    }

    if (this.#platformTag() !== "win32" && this.#cachedPermissions.screenRecording === "denied") {
      closeEarlyUdp();
      this.#sendStateToDevice(deviceId, undefined, request.requestId, "screen_recording_permission_denied");
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: "permission_denied",
        error: "Screen recording permission is denied on this computer.",
      });
      return;
    }

    let earlyRequestedStageMode = request.stageMode;
    for (const earlyCfg of this.#pendingStartConfigures.get(pendingKey) ?? []) {
      if (earlyCfg.stageMode !== undefined) {
        earlyRequestedStageMode = earlyCfg.stageMode;
      }
    }
    const canAttemptHeadlessWinStage =
      this.#platformTag() === "win32" &&
      this.#cachedDesktopBlocker === "no_displays" &&
      !this.#cachedSessionLocked &&
      this.#deviceSupportsStage(deviceId) &&
      this.#stageController.isStageSupported() &&
      earlyRequestedStageMode === "stage";

    if (this.#cachedDesktopBlocker && !canAttemptHeadlessWinStage) {
      closeEarlyUdp();
      const formatted = formatDesktopBlockerError(this.#cachedDesktopBlocker, this.#platformTag());
      this.#sendStateToDevice(deviceId, undefined, request.requestId, formatted.stateError);
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: formatted.reason,
        error: formatted.endedError,
      });
      return;
    }

    const targetDisplay = this.#pickDisplay(request.displayId);
    const displayId = targetDisplay?.id ?? request.displayId ?? "1";
    const physicalDesktopDisplayId = targetDisplay?.id;
    const quality: RemoteDesktopQualityPreset = request.quality ?? "auto";
    const devicePath = this.#transport?.getDevicePath?.(deviceId);
    const isDirectPath = devicePath === "lan";
    const profile = selectDesktopStreamProfile({
      quality,
      isDirectPath,
      transportMode: "e2ee",
      explicitMaxDimension: request.maxDimension,
      explicitMaxFps: request.maxFps,
      clientMaxFps: request.clientMaxFps,
      hostDisplayRefreshHz: targetDisplay?.refreshHz,
    });

    const deviceAllowsHevc = this.#deviceSupportsHevc(deviceId);
    const supportedCodecs: RemoteDesktopCodec[] = (
      this.#cachedSupportedCodecs.length > 0 ? this.#cachedSupportedCodecs : (["jpeg"] as RemoteDesktopCodec[])
    ).filter((c) => deviceAllowsHevc || c !== "hevc");
    const safeSupportedCodecs: RemoteDesktopCodec[] = supportedCodecs.length > 0 ? supportedCodecs : ["jpeg"];
    const filteredCodecs = request.preferredCodecs
      ? request.preferredCodecs.filter((c) => safeSupportedCodecs.includes(c))
      : safeSupportedCodecs;
    const effectivePreferredCodecs: RemoteDesktopCodec[] = filteredCodecs.length > 0
      ? filteredCodecs
      : safeSupportedCodecs.includes("h264")
        ? ["h264"]
        : [safeSupportedCodecs[0]!];

    const requestedControl = request.controlEnabled ?? true;
    const session: ActiveDesktopSession = {
      deviceId,
      sessionId: request.sessionId,
      displayId,
      desktopDisplayId: physicalDesktopDisplayId,
      stageMode: request.stageMode,
      stageViewportPoints: request.viewportPoints,
      stageTargetWindowId: request.targetWindowId,
      stagePrivacyCover: request.privacyCover,
      codec: effectivePreferredCodecs[0] ?? "jpeg",
      quality,
      explicitMaxDimension: request.maxDimension,
      explicitMaxFps: request.maxFps,
      clientMaxFps: request.clientMaxFps,
      preferredCodecs: effectivePreferredCodecs,
      clientRequestedControl: requestedControl,
      controlEnabled: Boolean(requestedControl && this.#policy.allowInput),
      audioEnabled: Boolean(request.audioEnabled),
      micEnabled: Boolean(request.micEnabled && requestedControl && this.#policy.allowInput && this.#cachedMicSupported),
      cameraEnabled: Boolean(
        request.cameraEnabled && requestedControl && this.#policy.allowInput && this.#cachedCameraSupported,
      ),
      cameraFacing: request.cameraFacing ?? "back",
      clipboardSyncEnabled: request.clipboardSyncEnabled !== false && this.#deviceSupportsStage(deviceId),
      transportMode: "e2ee",
      ceilingProfile: profile,
      currentMaxDimension: profile.maxDimension,
      currentFps: profile.maxFps,
      currentBitrateKbps: profile.bitrateKbps,
      lastConfiguredBitrateKbps: profile.bitrateKbps,
      lastConfiguredFps: profile.maxFps,
      baselineMinRttMs: undefined,
      lastCongestedAtMs: -Infinity,
      lastLossBackoffAtMs: -Infinity,
      lastLossCeilingKbps: undefined,
      lastClientPointerAtMs: -Infinity,
      heldMouseButtons: new Set(),
      hasActiveTouchOrPen: false,
      remoteUdp: desktopUdpSnapshot(request),
      udpPublicOfferReleased: hasPublicIpv4UdpCandidate(request.udpCandidates),
      udpPublicOfferTimedOut: false,
      udpReboundAfterTimeout: false,
      udpPunchRecorded: false,
      inFlightFrames: [],
      lastAckedSeq: -1,
      needsKeyframe: true,
      consecutivePliCount: 0,
      sentFrames: 0,
      droppedFrames: 0,
      stillSmallFrameStreak: 0,
      stillSinceMs: undefined,
      lastAdaptedDropCount: 0,
      lastAdaptedAtMs: this.#now(),
      startedAt: this.#now(),
    };
    this.#startingSessions.set(pendingKey, session);
    earlySessionRef = session;
    // Drain any early `host.desktop.configure` (such as mobile STUN `srflx` arriving during `#probeHelperSafe`)
    for (const earlyCfg of this.#pendingStartConfigures.get(pendingKey)?.splice(0) ?? []) {
      updateDesktopUdp(session, earlyCfg);
      if (earlyCfg.audioEnabled !== undefined) session.audioEnabled = earlyCfg.audioEnabled;
      if (earlyCfg.micEnabled !== undefined) {
        session.micEnabled = Boolean(earlyCfg.micEnabled && session.controlEnabled && this.#cachedMicSupported);
      }
      if (earlyCfg.cameraFacing !== undefined) {
        session.cameraFacing = earlyCfg.cameraFacing;
      }
      if (earlyCfg.cameraEnabled !== undefined) {
        session.cameraEnabled = Boolean(
          earlyCfg.cameraEnabled && session.controlEnabled && this.#cachedCameraSupported,
        );
      }
      if (earlyCfg.clipboardSyncEnabled !== undefined) {
        session.clipboardSyncEnabled = Boolean(earlyCfg.clipboardSyncEnabled && this.#deviceSupportsStage(deviceId));
      }
      if (earlyCfg.quality !== undefined) {
        session.quality = earlyCfg.quality;
        if (earlyCfg.maxDimension === undefined) session.explicitMaxDimension = undefined;
        if (earlyCfg.maxFps === undefined) session.explicitMaxFps = undefined;
      }
      if (earlyCfg.maxDimension !== undefined) session.explicitMaxDimension = earlyCfg.maxDimension;
      if (earlyCfg.maxFps !== undefined) session.explicitMaxFps = earlyCfg.maxFps;
      if (earlyCfg.clientMaxFps !== undefined) session.clientMaxFps = earlyCfg.clientMaxFps;
      if (earlyCfg.controlEnabled !== undefined) {
        session.clientRequestedControl = Boolean(earlyCfg.controlEnabled);
        session.controlEnabled = Boolean(session.clientRequestedControl && this.#policy.allowInput);
      }
      if (earlyCfg.stageMode !== undefined) session.stageMode = earlyCfg.stageMode;
      if (earlyCfg.viewportPoints !== undefined) session.stageViewportPoints = earlyCfg.viewportPoints;
      if (earlyCfg.targetWindowId !== undefined) session.stageTargetWindowId = earlyCfg.targetWindowId;
      if (earlyCfg.privacyCover !== undefined) session.stagePrivacyCover = earlyCfg.privacyCover;
    }
    if (hasPublicIpv4UdpCandidate(session.remoteUdp.candidates)) {
      session.udpPublicOfferReleased = true;
    }

    // Windows Lock Screen (`WinSta0\Winlogon`) renders `LogonUI.exe` strictly on the primary display while
    // leaving secondary/IddCx virtual monitors black; bypass Stage virtual-display capture while locked so
    // `OrbisDesktopService` immediately streams the primary Lock Screen for remote PIN/password entry.
    const winLockRequiresPrimaryMirror =
      this.#platformTag() === "win32" && this.#cachedSessionLocked && !this.#cachedDesktopBlocker;
    if (winLockRequiresPrimaryMirror && session.stageMode === "stage") {
      session.stageMode = "desktop";
    }

    const wantsStageSetup = Boolean(
      !winLockRequiresPrimaryMirror &&
        this.#deviceSupportsStage(deviceId) &&
        session.stageMode === "stage",
    );
    const wantsDesktopPrivacySetup = Boolean(
      !wantsStageSetup &&
        !winLockRequiresPrimaryMirror &&
        this.#deviceSupportsStage(deviceId) &&
        session.stagePrivacyCover === true,
    );
    if (wantsStageSetup || wantsDesktopPrivacySetup) {
      this.#stageController.adoptDeviceSession(deviceId, session.sessionId);
    }
    stageSetupInFlight = wantsStageSetup || wantsDesktopPrivacySetup;
    const udpAttachPromise = udpCreatePromise.then((createdUdp) => {
      if (!createdUdp) return;
      if (
        !this.#isStartCurrent(deviceId, deviceGen, globalGen) ||
        (this.#startingSessions.get(pendingKey) !== session && this.#sessions.get(deviceId) !== session)
      ) {
        createdUdp.close();
        return;
      }
      session.udp = createdUdp;
      if (hasPublicIpv4UdpCandidate(session.remoteUdp.candidates)) {
        session.udpPublicOfferReleased = true;
      }
      if (earlyActivatedPeer) {
        applyUdpActivation(session, earlyActivatedPeer);
        earlyActivatedPeer = undefined;
      }
      const initialOffer = createdUdp.offer;
      this.#options.log?.(
        `RemoteDesktop UDP ready for ${session.sessionId}: hostNat=${initialOffer.natKind ?? "unknown"} hostCands=${initialOffer.candidates.map((c) => `${c.address}:${c.port}`).join(",")} clientNat=${session.remoteUdp.natKind ?? "unknown"} delta=${session.remoteUdp.portDelta ?? 0} clientCands=${session.remoteUdp.candidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
      );
      createdUdp.punchCandidates(session.remoteUdp.candidates, session.remoteUdp);
      this.#sendStateToDevice(deviceId, session, undefined, undefined, true, stageSetupInFlight);
      this.#armPublicOfferBootstrapTimerIfNeeded(
        deviceId,
        session,
        pendingKey,
        () => stageSetupInFlight,
      );
    });

    let stageStartFallbackStateError: string | undefined;
    if (wantsStageSetup) {
      try {
        const stageOutcome = await this.#stageController.configureStage({
          deviceId,
          sessionId: session.sessionId,
          stageMode: "stage",
          viewportPoints: session.stageViewportPoints,
          targetWindowId: session.stageTargetWindowId,
          privacyCover: session.stagePrivacyCover,
          targetFps: session.explicitMaxFps ?? session.clientMaxFps ?? 120,
        });
        if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
          closeEarlyUdp();
          this.#closeSessionUdp(session);
          await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
          return;
        }
        if (stageOutcome.superseded) {
          closeEarlyUdp();
          this.#closeSessionUdp(session);
          this.#sendToDevice(deviceId, {
            type: "host.desktop.ended",
            protocolVersion: PROTOCOL_VERSION,
            sessionId: request.sessionId,
            reason: "replaced",
            error: "Stage session was superseded by another desktop transition.",
          });
          return;
        }
        if (stageOutcome.state.mode === "stage" && stageOutcome.displayId) {
          // ADR-0151 Invariant 2: `session.displayId` tracks the internal helper stream target
          // (Stage virtual display), while `this.#cachedDisplays` remains strictly physical.
          session.displayId = stageOutcome.displayId;
          // ADR-0157 §2.5: Reconcile stream ceiling profile against the newly created Stage virtual display's
          // refresh rate (e.g. 120 Hz) in case UDP P2P activated early while physical display Hz (e.g. 60 Hz) was active.
          const isUdpNow = session.transportMode === "udp_p2p" && Boolean(session.udp?.isActive);
          const stageProfile = selectDesktopStreamProfile({
            quality: session.quality,
            isDirectPath: isUdpNow || isDirectPath,
            transportMode: isUdpNow ? "udp_p2p" : "e2ee",
            explicitMaxDimension: session.explicitMaxDimension,
            explicitMaxFps: session.explicitMaxFps,
            clientMaxFps: session.clientMaxFps,
            hostDisplayRefreshHz: this.#effectiveDisplayRefreshHz(deviceId, session),
          });
          session.ceilingProfile = stageProfile;
          session.currentMaxDimension = stageProfile.maxDimension;
          session.currentFps = stageProfile.maxFps;
          session.currentBitrateKbps = stageProfile.bitrateKbps;
          session.lastConfiguredBitrateKbps = stageProfile.bitrateKbps;
          session.lastConfiguredFps = stageProfile.maxFps;
        } else {
          session.stageMode = "desktop";
          const rawStageErr = stageOutcome.error ?? "stage_setup_failed";
          this.#options.log?.(
            `RemoteDesktop Stage start fell back to desktop for ${session.sessionId} (${deviceId}): ${rawStageErr}`,
          );
          if ((this.#cachedDesktopBlocker === "no_displays" || !this.#pickDisplay(session.desktopDisplayId)) && this.#cachedDisplays.length === 0) {
            closeEarlyUdp();
            this.#closeSessionUdp(session);
            const formatted = formatDesktopBlockerError(stageOutcome.error ?? "no_displays", this.#platformTag());
            this.#sendStateToDevice(deviceId, undefined, request.requestId, formatted.stateError);
            this.#sendToDevice(deviceId, {
              type: "host.desktop.ended",
              protocolVersion: PROTOCOL_VERSION,
              sessionId: request.sessionId,
              reason: formatted.reason,
              error: formatted.endedError,
            });
            return;
          }
          if (this.#deviceSupportsNonFatalActiveStateError(deviceId)) {
            stageStartFallbackStateError = formatDesktopBlockerError(rawStageErr, this.#platformTag()).stateError;
          }
        }
      } finally {
        stageSetupInFlight = false;
      }
    } else {
      // ADR-0151 Invariant 2: Starting any Desktop Mode stream on the single Helper capture/input
      // pipeline must atomically transition StageController back to physical desktop first so capture
      // and OS input never diverge across single-device or cross-device takeovers, while honoring an
      // explicit Desktop Mode `privacyCover: true` request.
      try {
        if (wantsDesktopPrivacySetup) {
          if (
            this.#stageController.isStageActive() &&
            this.#stageController.getOwnerDeviceId() !== deviceId
          ) {
            await this.#stageController.ensureDesktopModeForStart();
            if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
              closeEarlyUdp();
              this.#closeSessionUdp(session);
              return;
            }
          }
          const desktopPrivacyOutcome = await this.#stageController.configureStage({
            deviceId,
            sessionId: session.sessionId,
            stageMode: "desktop",
            privacyCover: true,
          });
          session.stagePrivacyCover = desktopPrivacyOutcome.state.privacyCoverActive === true;
          if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
            closeEarlyUdp();
            this.#closeSessionUdp(session);
            await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
            return;
          }
        } else {
          await this.#stageController.ensureDesktopModeForStart();
          if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
            closeEarlyUdp();
            this.#closeSessionUdp(session);
            return;
          }
        }
      } finally {
        stageSetupInFlight = false;
      }
    }

    await udpAttachPromise;
    if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
      this.#closeSessionUdp(session);
      if (wantsStageSetup || wantsDesktopPrivacySetup) {
        await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
      }
      return;
    }

    let reusedExistingStream = false;
    this.#startingStreamCount += 1;
    try {
      const startOutcome = await this.#withStreamLifecycleLock(async () => {
        if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
          return "cancelled" as const;
        }
        const isExclusiveStageSession =
          (wantsStageSetup && this.#stageController.isStageActiveFor(deviceId, session.sessionId)) ||
          this.#isStageDisplayId(session.displayId);
        const otherSameDisplaySessions = isExclusiveStageSession
          ? []
          : [...this.#sessions.entries()]
              .filter(([id, existing]) =>
                id !== deviceId &&
                existing.displayId === session.displayId &&
                existing.stageMode !== "stage" &&
                !this.#isStageDisplayId(existing.displayId),
              )
              .map(([, existing]) => existing);

        const sharedPreferredCodecs = this.#computeSharedPreferredCodecs([...otherSameDisplaySessions, session]);
        const canReuseRunningStream =
          otherSameDisplaySessions.length > 0 &&
          this.#helper.isRunning &&
          this.#helperStreamDisplayId === session.displayId &&
          this.#activeStreamCodec !== undefined &&
          sharedPreferredCodecs.includes(this.#activeStreamCodec);

        const aggregateTarget = this.#computeAggregateStreamConfig([...otherSameDisplaySessions, session]);
        if (canReuseRunningStream) {
          try {
            await this.#helper.configureStream({
              displayId: session.displayId,
              maxDimension: aggregateTarget.maxDimension,
              maxFps: aggregateTarget.maxFps,
              bitrateKbps: aggregateTarget.bitrateKbps,
              audio: aggregateTarget.audio,
              requestKeyframe: true,
            });
            session.codec = this.#activeStreamCodec!;
            this.#appliedHelperConfig = {
              displayId: session.displayId,
              maxDimension: aggregateTarget.maxDimension,
              maxFps: aggregateTarget.maxFps,
              bitrateKbps: aggregateTarget.bitrateKbps,
              audio: aggregateTarget.audio,
            };
            reusedExistingStream = true;
            return undefined;
          } catch {
            // Helper stream died concurrently; fall through to startStream below.
          }
        }

        this.#pendingInitialFrame = undefined;
        const started = await this.#helper.startStream({
          displayId: session.displayId,
          maxDimension: aggregateTarget.maxDimension,
          maxFps: aggregateTarget.maxFps,
          bitrateKbps: aggregateTarget.bitrateKbps,
          preferredCodecs: sharedPreferredCodecs,
          audio: aggregateTarget.audio,
        });
        if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
          if (this.#sessions.size === 0) {
            this.#resetStreamTracking();
            await this.#helper.stopStream().catch(() => {});
          }
          return "cancelled" as const;
        }
        session.displayId = started.displayId || session.displayId;
        session.codec = started.codec;
        for (const other of otherSameDisplaySessions) {
          if (other.codec !== started.codec) {
            other.codec = started.codec;
            this.#sendStateToDevice(other.deviceId, other);
          }
        }
        this.#helperStreamDisplayId = session.displayId;
        this.#activeStreamCodec = started.codec;
        this.#appliedHelperConfig = {
          displayId: session.displayId,
          maxDimension: aggregateTarget.maxDimension,
          maxFps: aggregateTarget.maxFps,
          bitrateKbps: aggregateTarget.bitrateKbps,
          audio: aggregateTarget.audio,
        };
        return undefined;
      });
      if (startOutcome === "cancelled") {
        this.#closeSessionUdp(session);
        await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
        return;
      }
    } catch (err) {
      this.#closeSessionUdp(session);
      await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
      if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
        return;
      }
      const rawMessage = (err instanceof Error ? err.message : String(err)).slice(0, 512);
      const formatted = formatDesktopBlockerError(rawMessage, this.#platformTag());
      this.#sendStateToDevice(deviceId, undefined, request.requestId, formatted.stateError);
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: formatted.reason,
        error: formatted.endedError,
      });
      return;
    } finally {
      this.#startingStreamCount = Math.max(0, this.#startingStreamCount - 1);
    }

    // Re-check allowInput after all awaits before committing controlEnabled.
    session.controlEnabled = Boolean(session.clientRequestedControl && this.#policy.allowInput);
    if (!session.controlEnabled || !this.#cachedMicSupported) {
      session.micEnabled = false;
    }
    if (!session.controlEnabled || !this.#cachedCameraSupported) {
      session.cameraEnabled = false;
    }

    // Close any prior session owned by this device and any other device on a different displayId.
    const previous = this.#sessions.get(deviceId);
    if (previous) {
      this.#sessions.delete(deviceId);
      this.#releaseHeldButtonsForSession(previous);
      this.#closeSessionUdp(previous);
      if (previous.sessionId !== request.sessionId) {
        this.#sendToDevice(deviceId, {
          type: "host.desktop.ended",
          protocolVersion: PROTOCOL_VERSION,
          sessionId: previous.sessionId,
          reason: "replaced",
        });
      }
    }
    const committedStageActive = this.#stageController.isStageActiveFor(deviceId, session.sessionId);
    this.#closeConflictingDisplaySessions(deviceId, session.displayId, committedStageActive);

    this.#sessions.set(deviceId, session);
    this.#startingSessions.delete(pendingKey);
    const lateStartConfigs = this.#pendingStartConfigures.get(pendingKey)?.splice(0) ?? [];
    for (const cfg of lateStartConfigs) {
      await this.#handleConfigure(deviceId, cfg);
    }
    await this.#reconcileHelperMicState();
    await this.#reconcileHelperCameraState();
    void this.#reconcileHelperNotificationsState();
    this.#reconcileClipboardSyncTimer();
    if (session.udp?.isActive && session.transportMode !== "udp_p2p") {
      session.transportMode = "udp_p2p";
      void this.#reconfigureHelperForActiveSessions(true);
    } else if (reusedExistingStream) {
      // Re-sync in case early/late configures or concurrent session state shifted aggregate bounds.
      void this.#reconfigureHelperForActiveSessions(false);
    }
    this.#recordDesktopUdpPunchIfNeeded(session);
    this.#sendStateToDevice(deviceId, session, request.requestId, stageStartFallbackStateError, true);
    if (committedStageActive) {
      this.#syncActiveStagePluginForDevice(deviceId);
    }
    const earlyFrame = !reusedExistingStream ? this.#takePendingInitialFrame() : undefined;
    if (earlyFrame && earlyFrame.decoded.keyframe && this.#now() - earlyFrame.atMs <= 1_000) {
      this.#deliverFrameToSession(session, earlyFrame.raw, earlyFrame.decoded, this.#now());
    }
    this.#emitStatusChange();
  }

  async #handleConfigure(deviceId: string, request: HostDesktopConfigureRequest): Promise<void> {
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId) {
      const pendingKey = `${deviceId}|${request.sessionId}`;
      const pendingQueue = this.#pendingStartConfigures.get(pendingKey);
      if (pendingQueue) {
        const inFlight = this.#inFlightStarts.get(deviceId);
        if (inFlight && inFlight.sessionId === request.sessionId && request.controlEnabled !== undefined) {
          inFlight.requestedControl = Boolean(request.controlEnabled);
        }
        const starting = this.#startingSessions.get(pendingKey);
        if (starting && starting.sessionId === request.sessionId) {
          const udpChanged = updateDesktopUdp(starting, request);
          if (request.audioEnabled !== undefined) starting.audioEnabled = request.audioEnabled;
          if (request.quality !== undefined) {
            starting.quality = request.quality;
            if (request.maxDimension === undefined) starting.explicitMaxDimension = undefined;
            if (request.maxFps === undefined) starting.explicitMaxFps = undefined;
          }
          if (request.maxDimension !== undefined) starting.explicitMaxDimension = request.maxDimension;
          if (request.maxFps !== undefined) starting.explicitMaxFps = request.maxFps;
          if (request.clientMaxFps !== undefined) starting.clientMaxFps = request.clientMaxFps;
          if (request.controlEnabled !== undefined) {
            starting.clientRequestedControl = Boolean(request.controlEnabled);
            starting.controlEnabled = Boolean(starting.clientRequestedControl && this.#policy.allowInput);
          }
          if (request.stageMode !== undefined) starting.stageMode = request.stageMode;
          if (request.viewportPoints !== undefined) starting.stageViewportPoints = request.viewportPoints;
          if (request.targetWindowId !== undefined) starting.stageTargetWindowId = request.targetWindowId;
          if (udpChanged) {
            this.#options.log?.(
              `RemoteDesktop early client UDP candidates during start for ${starting.sessionId}: nat=${starting.remoteUdp.natKind ?? "unknown"} cands=${(request.udpCandidates ?? []).map((c) => `${c.address}:${c.port}`).join(",")}`,
            );
            // Always punch outbound FIRST so Host NAT (`nf_conntrack`) opens the tuple before client probes it.
            starting.udp?.punchCandidates(starting.remoteUdp.candidates, starting.remoteUdp);
            if (hasPublicIpv4UdpCandidate(starting.remoteUdp.candidates) && !starting.udpPublicOfferReleased) {
              starting.udpPublicOfferReleased = true;
              if (starting.udpPublicOfferReleaseTimer !== undefined) {
                clearTimeout(starting.udpPublicOfferReleaseTimer);
                starting.udpPublicOfferReleaseTimer = undefined;
              }
              if (starting.udp) {
                this.#sendStateToDevice(deviceId, starting, request.requestId, undefined, true, true);
              }
            } else {
              this.#maybeRecoverTimedOutBootstrapPort(
                deviceId,
                starting,
                pendingKey,
                () => this.#startingSessions.get(pendingKey) === starting,
              );
            }
          }
          const hasNonUdpFields =
            request.displayId !== undefined ||
            request.stageMode !== undefined ||
            request.viewportPoints !== undefined ||
            request.targetWindowId !== undefined ||
            request.privacyCover !== undefined ||
            request.quality !== undefined ||
            request.maxDimension !== undefined ||
            request.maxFps !== undefined ||
            request.clientMaxFps !== undefined ||
            request.controlEnabled !== undefined ||
            request.audioEnabled !== undefined ||
            request.micEnabled !== undefined ||
            request.cameraEnabled !== undefined ||
            request.cameraFacing !== undefined ||
            request.clipboardSyncEnabled !== undefined ||
            request.requestKeyframe !== undefined;
          if (hasNonUdpFields) {
            const nonUdpConfigure = { ...request };
            delete nonUdpConfigure.udpCandidates;
            delete nonUdpConfigure.udpCandidateGeneration;
            delete nonUdpConfigure.udpSupportsExplicitNomination;
            delete nonUdpConfigure.udpNatKind;
            delete nonUdpConfigure.udpPortDelta;
            pendingQueue.push(nonUdpConfigure);
          }
        } else {
          pendingQueue.push(request);
        }
        return;
      }
      if (request.sessionId.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX) && request.requestKeyframe !== true) {
        const now = this.#now();
        this.#prunePreStartConfigures(now);
        const existingPre = this.#preStartConfigures.get(pendingKey);
        if (existingPre) {
          if (existingPre.requests.length < 8) {
            existingPre.requests.push(request);
          }
        } else {
          if (this.#preStartConfigures.size >= 32) {
            const oldest = this.#preStartConfigures.keys().next().value;
            if (oldest !== undefined) this.#preStartConfigures.delete(oldest);
          }
          this.#preStartConfigures.set(pendingKey, { atMs: now, requests: [request] });
        }
        return;
      }
      this.#sendStateToDevice(deviceId, session, request.requestId, "unknown_desktop_session");
      return;
    }

    let requiresHelperUpdate = false;
    let forceKeyframe = request.requestKeyframe === true;

    if (request.displayId !== undefined && request.displayId !== session.displayId) {
      const target = this.#pickDisplay(request.displayId);
      session.displayId = target?.id ?? request.displayId;
      if (!this.#stageController.isStageActiveFor(deviceId, session.sessionId) && request.stageMode !== "stage") {
        session.desktopDisplayId = session.displayId;
      }
      this.#helperStreamDisplayId = session.displayId;
      this.#closeConflictingDisplaySessions(deviceId, session.displayId);
      requiresHelperUpdate = true;
      forceKeyframe = true;
    }

    let stageConfigureStateError: string | undefined;
    let helperPromotedDuringConfigure = false;
    let stageConfigureSuperseded = false;
    if (
      this.#deviceSupportsStage(deviceId) &&
      (request.stageMode !== undefined ||
        request.viewportPoints !== undefined ||
        request.targetWindowId !== undefined ||
        request.privacyCover !== undefined)
    ) {
      const wasStageActive = this.#stageController.isStageActiveFor(deviceId, session.sessionId);
      if (
        request.stageMode === "desktop" &&
        (wasStageActive ||
          session.stageMode === "stage" ||
          this.#cachedDisplays.length === 0 ||
          this.#cachedDesktopBlocker !== undefined)
      ) {
        if (this.#cachedDisplays.length === 0 || this.#cachedDesktopBlocker !== undefined) {
          await this.#probeHelperSafe();
        }
        const admittedPhysical = this.#pickDisplay(request.displayId ?? session.desktopDisplayId);
        if (!admittedPhysical || this.#cachedDesktopBlocker) {
          const formatted = formatDesktopBlockerError(this.#cachedDesktopBlocker ?? "no_displays", this.#platformTag());
          this.#sendStateToDevice(deviceId, session, request.requestId, formatted.stateError);
          return;
        }
      }
      const stageOutcome = await this.#stageController.configureStage({
        deviceId,
        sessionId: session.sessionId,
        stageMode: request.stageMode,
        viewportPoints: request.viewportPoints,
        targetWindowId: request.targetWindowId,
        privacyCover: request.privacyCover,
        targetFps: request.maxFps ?? request.clientMaxFps ?? session.explicitMaxFps ?? session.clientMaxFps ?? 120,
      });
      if (this.#sessions.get(deviceId) !== session) {
        return;
      }
      if (stageOutcome.helperPromoted === true) {
        helperPromotedDuringConfigure = true;
        requiresHelperUpdate = true;
        forceKeyframe = true;
      }
      if (!stageOutcome.superseded) {
        session.stageMode = stageOutcome.state.mode;
        if (request.viewportPoints !== undefined) session.stageViewportPoints = request.viewportPoints;
        if (request.targetWindowId !== undefined) session.stageTargetWindowId = request.targetWindowId;
        if (request.privacyCover !== undefined) {
          session.stagePrivacyCover = stageOutcome.state.privacyCoverActive ?? request.privacyCover;
        }
        if (stageOutcome.state.mode === "stage") {
          if (
            stageOutcome.displayId &&
            (stageOutcome.displayId !== session.displayId ||
              this.#helperStreamDisplayId !== stageOutcome.displayId ||
              this.#appliedHelperConfig?.displayId !== stageOutcome.displayId)
          ) {
            session.displayId = stageOutcome.displayId;
            this.#helperStreamDisplayId = session.displayId;
            requiresHelperUpdate = true;
            forceKeyframe = true;
          } else if (request.viewportPoints !== undefined || request.targetWindowId !== undefined) {
            forceKeyframe = true;
          }
          this.#closeConflictingDisplaySessions(deviceId, session.displayId, true);
        } else {
          if (request.stageMode === "stage") {
            const rawStageErr = stageOutcome.error ?? "stage_configure_failed";
            this.#options.log?.(
              `RemoteDesktop Stage configure failed for ${session.sessionId} (${deviceId}): ${rawStageErr}`,
            );
            if (this.#deviceSupportsNonFatalActiveStateError(deviceId)) {
              stageConfigureStateError = formatDesktopBlockerError(rawStageErr, this.#platformTag()).stateError;
            }
          }
          if (stageOutcome.state.mode === "desktop") {
            const restoredTarget = this.#pickDisplay(request.displayId ?? session.desktopDisplayId);
            if (restoredTarget) {
              session.desktopDisplayId = restoredTarget.id;
              if (
                restoredTarget.id !== session.displayId ||
                this.#helperStreamDisplayId !== restoredTarget.id ||
                this.#appliedHelperConfig?.displayId !== restoredTarget.id
              ) {
                session.displayId = restoredTarget.id;
                this.#helperStreamDisplayId = session.displayId;
                requiresHelperUpdate = true;
                forceKeyframe = true;
              }
            }
          }
        }
      } else {
        // Sync session mode & displayId to the live committed StageController state so a superseded
        // configure request never reconfigures Helper back onto a stale displayId.
        stageConfigureSuperseded = true;
        session.stageMode = stageOutcome.state.mode;
        if (stageOutcome.state.mode === "stage") {
          const liveStageDisplayId = stageOutcome.displayId ?? this.#stageController.getVirtualDisplayId();
          if (liveStageDisplayId && liveStageDisplayId !== session.displayId) {
            session.displayId = liveStageDisplayId;
            this.#helperStreamDisplayId = session.displayId;
          }
          this.#closeConflictingDisplaySessions(deviceId, session.displayId, true);
        } else if (stageOutcome.state.mode === "desktop") {
          const restoredTarget = this.#pickDisplay(request.displayId ?? session.desktopDisplayId);
          if (restoredTarget) {
            session.desktopDisplayId = restoredTarget.id;
            session.displayId = restoredTarget.id;
            this.#helperStreamDisplayId = session.displayId;
          }
        }
      }
    }

    if (request.quality !== undefined) {
      if (request.quality !== session.quality) {
        session.quality = request.quality;
        requiresHelperUpdate = true;
      }
      if (request.maxDimension === undefined && session.explicitMaxDimension !== undefined) {
        session.explicitMaxDimension = undefined;
        requiresHelperUpdate = true;
        forceKeyframe = true;
      }
      if (request.maxFps === undefined && session.explicitMaxFps !== undefined) {
        session.explicitMaxFps = undefined;
        requiresHelperUpdate = true;
      }
    }
    if (request.maxDimension !== undefined && request.maxDimension !== session.explicitMaxDimension) {
      session.explicitMaxDimension = request.maxDimension;
      requiresHelperUpdate = true;
      forceKeyframe = true;
    }
    if (request.maxFps !== undefined && request.maxFps !== session.explicitMaxFps) {
      session.explicitMaxFps = request.maxFps;
      requiresHelperUpdate = true;
    }
    if (request.clientMaxFps !== undefined && request.clientMaxFps !== session.clientMaxFps) {
      session.clientMaxFps = request.clientMaxFps;
      requiresHelperUpdate = true;
    }
    if (request.controlEnabled !== undefined) {
      const prevControl = session.controlEnabled;
      session.clientRequestedControl = Boolean(request.controlEnabled);
      const nextControl = Boolean(session.clientRequestedControl && this.#policy.allowInput);
      if (session.controlEnabled && !nextControl) {
        this.#releaseHeldButtonsForSession(session);
        session.micEnabled = false;
        session.cameraEnabled = false;
      }
      session.controlEnabled = nextControl;
      if (prevControl !== nextControl) {
        this.#syncActiveStagePluginForDevice(deviceId);
      }
    }
    let audioChanged = false;
    if (request.audioEnabled !== undefined && request.audioEnabled !== session.audioEnabled) {
      session.audioEnabled = request.audioEnabled;
      audioChanged = true;
    }
    let micChanged = false;
    if (request.micEnabled !== undefined) {
      if (request.micEnabled && !this.#cachedMicSupported) {
        await this.#probeHelperSafe();
      }
      const nextMic = Boolean(
        request.micEnabled && session.controlEnabled && this.#policy.allowInput && this.#cachedMicSupported,
      );
      if (nextMic !== session.micEnabled) {
        session.micEnabled = nextMic;
        micChanged = true;
      }
    }
    let cameraChanged = false;
    if (request.cameraFacing !== undefined && request.cameraFacing !== session.cameraFacing) {
      session.cameraFacing = request.cameraFacing;
      cameraChanged = true;
    }
    if (request.cameraEnabled !== undefined) {
      if (request.cameraEnabled && !this.#cachedCameraSupported) {
        await this.#probeHelperSafe();
      }
      const nextCamera = Boolean(
        request.cameraEnabled && session.controlEnabled && this.#policy.allowInput && this.#cachedCameraSupported,
      );
      if (nextCamera !== session.cameraEnabled) {
        session.cameraEnabled = nextCamera;
        cameraChanged = true;
      }
    }
    if (request.clipboardSyncEnabled !== undefined) {
      session.clipboardSyncEnabled = Boolean(request.clipboardSyncEnabled && this.#deviceSupportsStage(deviceId));
      this.#reconcileClipboardSyncTimer();
    }
    let udpCandidatesUpdated = false;
    if (updateDesktopUdp(session, request)) {
      this.#options.log?.(
        `RemoteDesktop client UDP candidates configured for ${session.sessionId}: nat=${session.remoteUdp.natKind ?? "unknown"} delta=${session.remoteUdp.portDelta ?? 0} cands=${(request.udpCandidates ?? []).map((c) => `${c.address}:${c.port}`).join(",")}`,
      );
      if (this.#now() - session.startedAt >= 5_000) {
        session.udp?.refreshCandidates();
      }
      session.udp?.punchCandidates(session.remoteUdp.candidates, session.remoteUdp);
      let rebindTriggered = false;
      if (hasPublicIpv4UdpCandidate(session.remoteUdp.candidates) && !session.udpPublicOfferReleased) {
        session.udpPublicOfferReleased = true;
        if (session.udpPublicOfferReleaseTimer !== undefined) {
          clearTimeout(session.udpPublicOfferReleaseTimer);
          session.udpPublicOfferReleaseTimer = undefined;
        }
      } else {
        rebindTriggered = this.#maybeRecoverTimedOutBootstrapPort(deviceId, session);
      }
      udpCandidatesUpdated = !rebindTriggered;
    }

    if (requiresHelperUpdate) {
      const isUdpActive = session.transportMode === "udp_p2p" && Boolean(session.udp?.isActive);
      const isDirect =
        isUdpActive || this.#transport?.getDevicePath?.(deviceId) === "lan";
      const profile = selectDesktopStreamProfile({
        quality: session.quality,
        isDirectPath: isDirect,
        transportMode: isUdpActive ? "udp_p2p" : "e2ee",
        explicitMaxDimension: session.explicitMaxDimension,
        explicitMaxFps: session.explicitMaxFps,
        clientMaxFps: session.clientMaxFps,
        hostDisplayRefreshHz: this.#effectiveDisplayRefreshHz(deviceId, session),
      });
      session.ceilingProfile = profile;
      session.currentMaxDimension = profile.maxDimension;
      session.currentFps = profile.maxFps;
      session.currentBitrateKbps = profile.bitrateKbps;
      session.lastConfiguredBitrateKbps = profile.bitrateKbps;
      session.lastConfiguredFps = profile.maxFps;
      session.lastCongestedAtMs = -Infinity;
      session.lastLossBackoffAtMs = -Infinity;
      session.lastLossCeilingKbps = undefined;
    }

    if (forceKeyframe) {
      session.needsKeyframe = true;
    }

    const deferStreamReconfigureToSupersedingStage =
      stageConfigureSuperseded &&
      !requiresHelperUpdate &&
      !audioChanged &&
      !helperPromotedDuringConfigure &&
      Boolean(this.#activeStreamCodec);

    if (!deferStreamReconfigureToSupersedingStage && (requiresHelperUpdate || forceKeyframe || audioChanged || !this.#activeStreamCodec)) {
      let streamReady = await this.#reconfigureHelperForActiveSessions(forceKeyframe);
      if (!streamReady && this.#sessions.get(deviceId) === session) {
        if (session.stageMode === "stage" || this.#stageController.isStageActiveFor(deviceId, session.sessionId)) {
          await this.#stageController.configureStage({
            deviceId,
            sessionId: session.sessionId,
            stageMode: "desktop",
          }).catch(() => {});
          session.stageMode = "desktop";
          const restoredTarget = this.#pickDisplay(request.displayId ?? session.desktopDisplayId);
          if (restoredTarget) {
            session.desktopDisplayId = restoredTarget.id;
            session.displayId = restoredTarget.id;
            this.#helperStreamDisplayId = session.displayId;
          }
          if (this.#deviceSupportsNonFatalActiveStateError(deviceId) && !stageConfigureStateError) {
            stageConfigureStateError = formatDesktopBlockerError(
              "stage_virtual_display_stream_start_failed",
              this.#platformTag(),
            ).stateError;
          }
          streamReady = await this.#reconfigureHelperForActiveSessions(true);
        }
        if (!streamReady && this.#sessions.get(deviceId) === session) {
          this.#handleHelperUnexpectedExit("远程画面初始化失败，请稍后重试");
          return;
        }
      }
    }
    if (helperPromotedDuringConfigure || micChanged || !session.controlEnabled) {
      await this.#reconcileHelperMicState();
    }
    if (helperPromotedDuringConfigure || cameraChanged || !session.controlEnabled) {
      await this.#reconcileHelperCameraState();
    }
    if (helperPromotedDuringConfigure) {
      void this.#reconcileHelperNotificationsState();
    }

    this.#sendStateToDevice(deviceId, session, request.requestId, stageConfigureStateError, udpCandidatesUpdated);
    this.#emitStatusChange();
  }

  async #handleStop(deviceId: string, request: HostDesktopStopRequest): Promise<void> {
    this.#bumpDeviceGeneration(deviceId);
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId) {
      return;
    }
    this.#sessions.delete(deviceId);
    this.#releaseHeldButtonsForSession(session);
    this.#closeSessionUdp(session);
    await this.#reconcileHelperMicState().catch(() => {});
    await this.#reconcileHelperCameraState().catch(() => {});
    this.#reconcileClipboardSyncTimer();
    if (this.#sessions.size === 0) {
      if (this.#startingStreamCount === 0) {
        this.#resetStreamTracking();
      } else {
        this.#helperStreamDisplayId = undefined;
        this.#activeStreamCodec = undefined;
        this.#appliedHelperConfig = undefined;
      }
      await this.#helper.stopStream().catch(() => {});
      await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: session.sessionId,
        reason: "stopped",
      });
    } else {
      await this.#stageController.handleSessionStopped(deviceId, session.sessionId).catch(() => {});
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: session.sessionId,
        reason: "stopped",
      });
      await this.#reconfigureHelperForActiveSessions(true);
    }
    this.#emitStatusChange();
  }

  #handleMicFrame(deviceId: string, request: HostDesktopMicFrameRequest): void {
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId) return;
    let raw: Buffer;
    try {
      raw = Buffer.from(request.dataBase64, "base64");
    } catch {
      return;
    }
    this.#forwardClientMicPacket(session, raw);
  }

  #handleFrameAck(deviceId: string, ack: HostDesktopFrameAck, onActivePath = true): void {
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== ack.sessionId) return;

    // A v0.1.37 Android may keep sending authenticated ACKs over a blackholed UDP path.
    // Delivery credit belongs to the session; only the selected UDP path can prove its media tier.
    const creditOnly = session.transportMode === "udp_p2p" && !onActivePath;
    const udp = session.transportMode === "udp_p2p" && onActivePath ? session.udp : undefined;
    const now = this.#now();
    if (ack.requestKeyframe === true) {
      if (creditOnly) return;
      // Touch only peer control liveness — NEVER call `noteFrameAck` on undecoded PLI frames,
      // otherwise dropped UDP IDR bursts get falsely marked as delivered!
      udp?.touchLiveness();
      // Break in-flight window stalls immediately: the client discarded broken-GOP frames up to `ack.lastSeq`.
      session.inFlightFrames.length = 0;

      // Suppress duplicate back-to-back IDR stacking if a newer IDR (`seq > ack.lastSeq`) is already flying on the wire:
      // a PLI carrying `lastSeq < lastKeyframeSentSeq` within `idrDedupMs` was triggered before that IDR arrived!
      const baseDedupMs = Math.min(260, Math.max(90, Math.round((session.baselineMinRttMs ?? 45) * 1.5)));
      const idrDedupMs = session.pendingE2eeRescueKeyframeSeq !== undefined ? Math.max(baseDedupMs, 550) : baseDedupMs;
      const newerKeyframeInFlight =
        session.lastKeyframeSentSeq !== undefined &&
        ack.lastSeq < session.lastKeyframeSentSeq &&
        (Boolean(udp?.hasQueuedKeyframe()) || now - (session.lastKeyframeSentAtMs ?? -Infinity) < idrDedupMs);

      if (newerKeyframeInFlight) {
        return;
      }

      if (session.pendingE2eeRescueKeyframeSeq === undefined) {
        udp?.noteMediaExpected();
      }
      session.consecutivePliCount += 1;
      session.needsKeyframe = true;
      this.#requestHelperKeyframe(now, session.consecutivePliCount <= 2);

      // Never ramp ABR bitrate UP on an undecoded PLI! On repeated PLIs, gently trim bitrate so the
      // recovery IDR shrinks to clear narrow WAN / Wi-Fi upload bottlenecks without tail-drop loops.
      if (session.consecutivePliCount >= 2 && now - session.lastCongestedAtMs >= 600) {
        const isUdp = session.transportMode === "udp_p2p" && Boolean(udp?.isActive);
        const bitrateFloor = this.#bitrateFloorForSession(session, isUdp);
        const effectiveBase = this.#effectiveEncoderBitrateKbpsFor(session);
        const trimmed = Math.max(bitrateFloor, Math.round(effectiveBase * 0.8));
        session.lastCongestedAtMs = now;
        if (trimmed < session.currentBitrateKbps) {
          session.currentBitrateKbps = trimmed;
          session.lastConfiguredBitrateKbps = trimmed;
          session.lastAdaptedAtMs = now;
          void this.#reconfigureHelperForActiveSessions(false);
        }
      }
      return;
    }

    const rescuedViaE2ee =
      session.pendingE2eeRescueKeyframeSeq !== undefined &&
      ack.lastSeq >= session.pendingE2eeRescueKeyframeSeq;
    if (rescuedViaE2ee) {
      session.pendingE2eeRescueKeyframeSeq = undefined;
    }
    udp?.noteFrameAck(ack.lastSeq);
    if (rescuedViaE2ee || ack.lastSeq > session.lastAckedSeq) {
      udp?.clearMediaExpected();
    }

    let measuredRttMs: number | undefined;
    const remaining: InFlightFrameEntry[] = [];
    for (const entry of session.inFlightFrames) {
      if (entry.seq <= ack.lastSeq && (!creditOnly || entry.via === "e2ee")) {
        if (entry.seq === ack.lastSeq || measuredRttMs === undefined) {
          measuredRttMs = Math.max(0, now - entry.sentAtMs);
        }
      } else {
        remaining.push(entry);
      }
    }
    session.inFlightFrames = remaining;
    if (creditOnly) return;
    session.consecutivePliCount = 0;
    if (ack.lastSeq > session.lastAckedSeq) {
      session.lastAckedSeq = ack.lastSeq;
    }

    const maxInFlight = this.#maxInFlightFor(session);
    if (session.needsKeyframe && session.inFlightFrames.length < maxInFlight) {
      this.#requestHelperKeyframe(now, false);
    }

    this.#adaptQualityOnAck(session, ack, measuredRttMs, now);
  }

  #bitrateFloorForSession(session: ActiveDesktopSession, isUdp: boolean): number {
    if (!isUdp) {
      const e2eeRaw = session.quality === "sharp" ? 1_200 : session.quality === "fluency" ? 600 : 800;
      return Math.min(session.ceilingProfile.bitrateKbps, e2eeRaw);
    }
    const udpRaw = session.quality === "sharp" ? 10_000 : session.quality === "fluency" ? 5_000 : 8_000;
    return Math.min(session.ceilingProfile.bitrateKbps, udpRaw);
  }

  #handleUdpCongestionLoss(session: ActiveDesktopSession, sample: UdpCongestionLossSample): void {
    if (session.transportMode !== "udp_p2p" || !session.udp?.isActive) return;
    const now = this.#now();
    const cooldownMs = Math.max(180, Math.min(450, Math.round((session.baselineMinRttMs ?? 45) * 2.5)));
    if (now - session.lastLossBackoffAtMs < cooldownMs) return;

    const bitrateFloor = this.#bitrateFloorForSession(session, true);
    const effectiveBase = this.#effectiveEncoderBitrateKbpsFor(session);
    const lossCutFactor = 1 - Math.min(0.42, Math.max(0.18, sample.lossRatio * 1.4));
    let nextBitrate = Math.round(effectiveBase * lossCutFactor);
    if (sample.deliveredKbps !== undefined && sample.deliveredKbps > 0) {
      const goodputTarget = Math.round(sample.deliveredKbps * 0.92);
      const minStepFloor = sample.sentChunks >= 20 ? 0.25 : 0.5;
      nextBitrate = Math.min(nextBitrate, Math.max(Math.round(effectiveBase * minStepFloor), goodputTarget));
    }
    nextBitrate = Math.max(bitrateFloor, Math.min(session.ceilingProfile.bitrateKbps, nextBitrate));
    if (nextBitrate >= session.currentBitrateKbps) return;

    const rawFpsFloor = session.quality === "fluency" ? 60 : 45;
    const fpsFloor = Math.min(session.ceilingProfile.maxFps, rawFpsFloor);
    let nextFps = session.currentFps;
    if (nextBitrate < 24_000 && nextFps > 60 && session.explicitMaxFps === undefined) {
      nextFps = Math.max(fpsFloor, 60);
    }

    const preLossBitrate = session.currentBitrateKbps;
    const measuredCeiling =
      sample.deliveredKbps !== undefined && sample.deliveredKbps > 0
        ? Math.min(preLossBitrate, Math.max(nextBitrate, Math.round(sample.deliveredKbps * 1.05)))
        : preLossBitrate;
    const fpsChanged = nextFps !== session.currentFps;
    session.lastLossCeilingKbps = measuredCeiling;
    session.currentBitrateKbps = nextBitrate;
    session.currentFps = nextFps;
    session.lastLossBackoffAtMs = now;
    session.lastCongestedAtMs = now;
    session.lastAdaptedAtMs = now;

    const relDiff =
      Math.abs(nextBitrate - session.lastConfiguredBitrateKbps) / Math.max(1, session.lastConfiguredBitrateKbps);
    if (nextBitrate === bitrateFloor || relDiff >= 0.08 || Math.abs(nextFps - session.lastConfiguredFps) >= 2) {
      session.lastConfiguredBitrateKbps = nextBitrate;
      session.lastConfiguredFps = nextFps;
      void this.#reconfigureHelperForActiveSessions(false);
    }
    if (fpsChanged) {
      this.#sendStateToDevice(session.deviceId, session);
    }
  }

  #adaptQualityOnAck(
    session: ActiveDesktopSession,
    ack: HostDesktopFrameAck,
    rttMs: number | undefined,
    now: number,
  ): void {
    const isUdp = session.transportMode === "udp_p2p" && Boolean(session.udp?.isActive);
    const isDirect = isUdp || this.#transport?.getDevicePath?.(session.deviceId) === "lan";
    const hadNewDrops = session.droppedFrames > session.lastAdaptedDropCount;
    session.lastAdaptedDropCount = session.droppedFrames;

    // Measure standing queue delay above baseline path RTT (like nnDesk ABR) rather than raw RTT,
    // so high-base-RTT Relay / 5G paths and brief Wi-Fi AWDL spikes are never misclassified as congested.
    if (rttMs !== undefined) {
      if (session.baselineMinRttMs === undefined || rttMs <= session.baselineMinRttMs) {
        session.baselineMinRttMs = rttMs;
      } else if (!hadNewDrops) {
        session.baselineMinRttMs = session.baselineMinRttMs * 0.995 + rttMs * 0.005;
      }
    }
    const queueDelayMs =
      rttMs !== undefined && session.baselineMinRttMs !== undefined
        ? Math.max(0, rttMs - session.baselineMinRttMs)
        : 0;

    const highDecode = ack.decodeMs !== undefined && ack.decodeMs > 50;
    const highQueueDelay = isUdp ? queueDelayMs > 95 : isDirect ? queueDelayMs > 120 : queueDelayMs > 140;
    const congested = hadNewDrops || highDecode || highQueueDelay;

    const clearDecode = ack.decodeMs === undefined || ack.decodeMs <= 28;
    const clearQueueDelay = isDirect ? queueDelayMs <= 50 : queueDelayMs <= 60;
    const clear = !hadNewDrops && clearDecode && clearQueueDelay;

    const bitrateFloor = this.#bitrateFloorForSession(session, isUdp);
    // Keep motion locked at >= 60 FPS on UDP Direct fluency, >= 45 FPS on UDP Direct auto/sharp, and >= 30 FPS on TCP E2EE.
    const rawFpsFloor = !isUdp ? 30 : session.quality === "fluency" ? 60 : 45;
    const fpsFloor = Math.min(session.ceilingProfile.maxFps, rawFpsFloor);

    // IdleHold (from nnDesk): freeze upward bitrate probing after >= 2s of continuous tiny static P_SKIP frames,
    // ONLY once bitrate has already recovered to >= 75% of ceiling (never trapping a session at a congested floor during reading!).
    const inIdleHold =
      session.currentBitrateKbps >= Math.round(session.ceilingProfile.bitrateKbps * 0.75) &&
      session.stillSmallFrameStreak >= 45 &&
      session.stillSinceMs !== undefined &&
      now - session.stillSinceMs >= 2_000;

    const recentLossCeiling =
      isUdp &&
      session.lastLossCeilingKbps !== undefined &&
      now - session.lastLossBackoffAtMs < 8_000
        ? session.lastLossCeilingKbps
        : undefined;
    const inPostLossHold = isUdp && now - session.lastLossBackoffAtMs < 1_200;
    const nearLossCeiling =
      recentLossCeiling !== undefined && session.currentBitrateKbps >= Math.round(recentLossCeiling * 0.78);
    const probeIntervalMs = nearLossCeiling ? 650 : isDirect ? 350 : 400;

    let nextBitrate = session.currentBitrateKbps;
    let nextFps = session.currentFps;

    if (congested && now - session.lastCongestedAtMs >= 1_000) {
      const effectiveBitrate = this.#effectiveEncoderBitrateKbpsFor(session);
      const effectiveFps = this.#effectiveEncoderFpsFor(session);
      nextBitrate = Math.max(bitrateFloor, Math.round(effectiveBitrate * 0.78));
      nextFps = Math.max(fpsFloor, Math.round(effectiveFps * 0.8));
      session.lastCongestedAtMs = now;
    } else if (!congested && clear && !inIdleHold && !inPostLossHold && now - session.lastAdaptedAtMs >= probeIntervalMs) {
      if (session.currentBitrateKbps < session.ceilingProfile.bitrateKbps) {
        let stepped: number;
        if (nearLossCeiling) {
          stepped = Math.max(
            Math.round(session.currentBitrateKbps * 1.06),
            session.currentBitrateKbps + 600,
          );
        } else {
          const quietEventDrivenKeepalive =
            isUdp && now - session.lastAdaptedAtMs >= 850 && queueDelayMs <= 30;
          stepped = quietEventDrivenKeepalive
            ? Math.max(
                Math.round(session.currentBitrateKbps * 1.35),
                session.currentBitrateKbps + 2_500,
              )
            : Math.round(session.currentBitrateKbps * (isDirect ? 1.2 : 1.15));
        }
        nextBitrate = Math.min(session.ceilingProfile.bitrateKbps, stepped);
        if (recentLossCeiling !== undefined && nextBitrate > Math.round(recentLossCeiling * 1.05)) {
          session.lastLossCeilingKbps = undefined;
        }
      }
      // Match `#handleUdpCongestionLoss`'s 24 Mbps FPS downshift with a 26 Mbps hysteresis ceiling
      // so `< 24 Mbps` WAN / 5G links hold a steady 60 FPS instead of sawtoothing `60 <-> 70 FPS` every 350ms.
      const bandwidthFpsCap =
        isUdp && session.explicitMaxFps === undefined && nextBitrate < 26_000
          ? Math.min(session.ceilingProfile.maxFps, Math.max(fpsFloor, 60))
          : session.ceilingProfile.maxFps;
      if (session.currentFps < bandwidthFpsCap) {
        nextFps = Math.min(bandwidthFpsCap, session.currentFps + (isDirect ? 10 : 5));
      }
    }

    if (nextBitrate !== session.currentBitrateKbps || nextFps !== session.currentFps) {
      const fpsChanged = nextFps !== session.currentFps;
      session.currentBitrateKbps = nextBitrate;
      session.currentFps = nextFps;
      session.lastAdaptedAtMs = now;

      const relBitrateDiff =
        Math.abs(nextBitrate - session.lastConfiguredBitrateKbps) /
        Math.max(1, session.lastConfiguredBitrateKbps);
      const hitBoundary =
        (nextBitrate === session.ceilingProfile.bitrateKbps &&
          session.lastConfiguredBitrateKbps !== nextBitrate) ||
        (nextBitrate === bitrateFloor && session.lastConfiguredBitrateKbps !== nextBitrate);
      if (hitBoundary || relBitrateDiff >= 0.12 || Math.abs(nextFps - session.lastConfiguredFps) >= 2) {
        session.lastConfiguredBitrateKbps = nextBitrate;
        session.lastConfiguredFps = nextFps;
        void this.#reconfigureHelperForActiveSessions(false);
      }
      if (fpsChanged) {
        this.#sendStateToDevice(session.deviceId, session);
      }
    }
  }

  async #handleInput(deviceId: string, request: HostDesktopInputRequest): Promise<void> {
    if (!this.#policy.enabled || !this.#policy.allowInput) return;
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId || !session.controlEnabled) return;

    const now = this.#now();
    for (const ev of request.events) {
      if (ev.kind === "mouse") {
        session.lastClientPointerAtMs = now;
        const btn = ev.button ?? "left";
        if (ev.action === "down") {
          session.heldMouseButtons.add(btn);
        } else if (ev.action === "up" || ev.action === "click" || ev.action === "double_click") {
          session.heldMouseButtons.delete(btn);
        }
      } else if (ev.kind === "touch") {
        session.lastClientPointerAtMs = now;
        if (ev.action === "down" || ev.action === "move") {
          session.hasActiveTouchOrPen = true;
        } else if (ev.action === "cancel") {
          session.hasActiveTouchOrPen = false;
        }
      }
    }

    const stageActive = this.#stageController.isStageActiveFor(deviceId, session.sessionId);
    const stageShownArea = stageActive ? this.#stageController.getShownArea() : undefined;
    const stageDisplayId = stageActive ? (this.#stageController.getVirtualDisplayId() ?? session.displayId) : undefined;
    const defaultDisplay = stageActive ? undefined : this.#pickDisplay(session.displayId);
    const enrichedEvents: DesktopHelperEnrichedInputEvent[] = request.events.map((event) => {
      if (event.kind === "touch") {
        const pts = event.points ?? event.touches ?? [];
        const inferredPointerType =
          event.pointerType ??
          (pts.some((p) => p.pointerType === "pen") ? "pen" : pts[0]?.pointerType);
        return {
          ...event,
          points: pts,
          touches: pts,
          ...(inferredPointerType ? { pointerType: inferredPointerType } : {}),
          ...(stageDisplayId ? { displayId: stageDisplayId } : event.displayId ? {} : { displayId: session.displayId }),
        };
      }
      if (event.kind !== "mouse") return event;
      if (stageActive) {
        if (stageShownArea && event.normX !== undefined && event.normY !== undefined) {
          const globalX = Math.round((stageShownArea.x + (event.normX / 1000) * stageShownArea.width) * 100) / 100;
          const globalY = Math.round((stageShownArea.y + (event.normY / 1000) * stageShownArea.height) * 100) / 100;
          return {
            ...event,
            ...(stageDisplayId ? { displayId: stageDisplayId } : {}),
            x: globalX,
            y: globalY,
          };
        }
        return {
          ...event,
          ...(stageDisplayId ? { displayId: stageDisplayId } : {}),
        };
      }
      const display = this.#pickDisplay(event.displayId ?? session.displayId) ?? defaultDisplay;
      if (!display || event.normX === undefined || event.normY === undefined) {
        return {
          ...event,
          ...(display ? { displayId: display.id } : {}),
        };
      }
      const resolved = resolveDisplayCoordinates(display, { normX: event.normX, normY: event.normY });
      if (!resolved) return event;
      return {
        ...event,
        displayId: display.id,
        x: resolved.globalX,
        y: resolved.globalY,
        displayX: resolved.displayX,
        displayY: resolved.displayY,
        physicalX: resolved.physicalX,
        physicalY: resolved.physicalY,
        scaleFactor: resolved.scaleFactor,
      };
    });

    const inputPayload = {
      displayId: stageDisplayId ?? session.displayId,
      events: enrichedEvents,
    };
    if (this.#helper.sendInputFast?.(inputPayload)) {
      return;
    }
    await this.#helper.sendInput(inputPayload).catch((err) => {
      this.#options.log?.(`Desktop input injection failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async #handleClipboard(deviceId: string, request: HostDesktopClipboardRequest): Promise<void> {
    let session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId) {
      const inFlight = this.#inFlightStarts.get(deviceId);
      if (
        inFlight &&
        inFlight.sessionId === request.sessionId &&
        this.#isStartCurrent(deviceId, inFlight.deviceGen, inFlight.globalGen)
      ) {
        await inFlight.promise;
        session = this.#sessions.get(deviceId);
      }
    }
    const deny = (error: string) => {
      this.#sendToDevice(deviceId, {
        type: "host.desktop.clipboard.result",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        error,
      });
    };

    if (!this.#policy.enabled) {
      deny("Remote desktop is disabled on this computer.");
      return;
    }
    if (!session || session.sessionId !== request.sessionId) {
      deny("No active remote desktop session matches sessionId.");
      return;
    }
    if (request.action === "write") {
      if (!this.#policy.allowInput || !session.controlEnabled) {
        deny("Remote desktop session is in view-only mode; clipboard write is denied.");
        return;
      }
      if (typeof request.text !== "string") {
        deny("Clipboard write requires a text string.");
        return;
      }
    }
    let verifiedPaths: string[] | undefined;
    if (request.action === "write_files") {
      if (!this.#policy.allowInput || !session.controlEnabled) {
        deny("Remote desktop session is in view-only mode; file input is denied.");
        return;
      }
      if (!Array.isArray(request.paths) || request.paths.length === 0) {
        deny("Clipboard write_files requires at least one staged file path.");
        return;
      }
      try {
        const uploadDir = this.resolveUploadDirectory();
        await mkdir(uploadDir, { recursive: true });
        const realUploadDir = await realpath(uploadDir);
        verifiedPaths = [];
        for (const rawPath of request.paths) {
          if (!isAbsolute(rawPath)) {
            deny("File input path must be an absolute staged path.");
            return;
          }
          const realCandidate = await realpath(rawPath);
          const rel = relative(realUploadDir, realCandidate);
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
            deny("File input path is outside the Remote Desktop staging directory.");
            return;
          }
          const info = await lstat(realCandidate);
          if (!info.isFile()) {
            deny("File input path must reference a regular file.");
            return;
          }
          verifiedPaths.push(realCandidate);
        }
      } catch (err) {
        deny(`Staged file unavailable: ${(err instanceof Error ? err.message : String(err)).slice(0, 240)}`);
        return;
      }
    }

    try {
      const wantPaste = request.paste ?? true;
      const res = await this.#helper.clipboard({
        action: request.action,
        ...(request.action === "write" && request.text !== undefined ? { text: request.text } : {}),
        ...(request.action === "write_files" && verifiedPaths !== undefined
          ? {
              paths: verifiedPaths,
              paste: wantPaste,
              pasteMode: request.pasteMode ?? "auto",
            }
          : {}),
      });
      if (request.action === "write" && typeof request.text === "string") {
        this.#lastSyncedClipboardText = request.text;
        this.#clipboardSyncSeeded = true;
      }
      this.#sendToDevice(deviceId, {
        type: "host.desktop.clipboard.result",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        ...(request.action === "read" ? { text: res.text ?? "" } : {}),
        ...(request.action === "write_files"
          ? {
              paths: res.paths ?? verifiedPaths ?? [],
              pasted: res.pasted ?? wantPaste,
            }
          : {}),
      });
    } catch (err) {
      deny((err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #handleStageLauncherList(deviceId: string, request: HostDesktopStageLauncherListRequest): Promise<void> {
    if (!this.#deviceSupportsStage(deviceId)) return;
    const session = this.#sessions.get(deviceId);
    if (!this.#policy.enabled || !session || session.sessionId !== request.sessionId) {
      this.#sendToDevice(deviceId, {
        type: "host.desktop.stage.launcher.state",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        windows: [],
        apps: [],
        error: !this.#policy.enabled
          ? "Remote desktop is disabled on this computer."
          : "No active remote desktop session matches sessionId.",
      });
      return;
    }
    const response = await this.#stageController.handleLauncherList(deviceId, request);
    this.#sendToDevice(deviceId, {
      ...response,
      protocolVersion: PROTOCOL_VERSION,
    });
  }

  async #handleStageWindowAction(deviceId: string, request: HostDesktopStageWindowActionRequest): Promise<void> {
    if (!this.#deviceSupportsStage(deviceId)) return;
    const session = this.#sessions.get(deviceId);
    const deny = (error: string) => {
      this.#sendToDevice(deviceId, {
        type: "host.desktop.stage.window.action.result",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        action: request.action,
        error,
      });
    };
    if (!this.#policy.enabled) {
      deny("Remote desktop is disabled on this computer.");
      return;
    }
    if (!session || session.sessionId !== request.sessionId) {
      deny("No active remote desktop session matches sessionId.");
      return;
    }
    if (!this.#policy.allowInput || !session.controlEnabled) {
      deny("Remote desktop session is in view-only mode; stage window action is denied.");
      return;
    }
    const response = await this.#stageController.handleWindowAction(deviceId, request);
    this.#sendToDevice(deviceId, {
      ...response,
      protocolVersion: PROTOCOL_VERSION,
    });
  }

  async #handleStageTextCommit(deviceId: string, request: HostDesktopStageTextCommitRequest): Promise<void> {
    if (!this.#deviceSupportsStage(deviceId)) return;
    const session = this.#sessions.get(deviceId);
    const deny = (error: string) => {
      this.#sendToDevice(deviceId, {
        type: "host.desktop.stage.text.commit.result",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        error,
      });
    };
    if (!this.#policy.enabled) {
      deny("Remote desktop is disabled on this computer.");
      return;
    }
    if (!session || session.sessionId !== request.sessionId) {
      deny("No active remote desktop session matches sessionId.");
      return;
    }
    if (!this.#policy.allowInput || !session.controlEnabled) {
      deny("Remote desktop session is in view-only mode; stage text commit is denied.");
      return;
    }
    const response = await this.#stageController.handleTextCommit(deviceId, request);
    this.#sendToDevice(deviceId, {
      ...response,
      protocolVersion: PROTOCOL_VERSION,
    });
  }

  async #handleStageMenuList(deviceId: string, request: HostDesktopStageMenuListRequest): Promise<void> {
    if (!this.#deviceSupportsStage(deviceId)) return;
    const session = this.#sessions.get(deviceId);
    if (!this.#policy.enabled || !session || session.sessionId !== request.sessionId) {
      this.#sendToDevice(deviceId, {
        type: "host.desktop.stage.menu.state",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        items: [],
        error: !this.#policy.enabled
          ? "Remote desktop is disabled on this computer."
          : "No active remote desktop session matches sessionId.",
      });
      return;
    }
    const response = await this.#stageController.handleMenuList(deviceId, request);
    this.#sendToDevice(deviceId, {
      ...response,
      protocolVersion: PROTOCOL_VERSION,
    });
  }

  async #handleStageMenuInvoke(deviceId: string, request: HostDesktopStageMenuInvokeRequest): Promise<void> {
    if (!this.#deviceSupportsStage(deviceId)) return;
    const session = this.#sessions.get(deviceId);
    const deny = (error: string) => {
      this.#sendToDevice(deviceId, {
        type: "host.desktop.stage.menu.invoke.result",
        protocolVersion: PROTOCOL_VERSION,
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        error,
      });
    };
    if (!this.#policy.enabled) {
      deny("Remote desktop is disabled on this computer.");
      return;
    }
    if (!session || session.sessionId !== request.sessionId) {
      deny("No active remote desktop session matches sessionId.");
      return;
    }
    if (!this.#policy.allowInput || !session.controlEnabled) {
      deny("Remote desktop session is in view-only mode; stage menu action is denied.");
      return;
    }
    const response = await this.#stageController.handleMenuInvoke(deviceId, request);
    this.#sendToDevice(deviceId, {
      ...response,
      protocolVersion: PROTOCOL_VERSION,
    });
  }

  async #handleStagePluginAction(
    deviceId: string,
    request: HostDesktopStagePluginActionRequest,
  ): Promise<void> {
    if (!this.#deviceSupportsStagePlugins(deviceId)) return;
    if (!this.#policy.enabled || !this.#policy.allowInput) return;
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId || !session.controlEnabled) return;
    await this.#stagePluginManager.handleAction(deviceId, request);
  }

  // ── Helper Stream Callbacks & Zero-Queue-Bloat Pre-Seal Frame Drop ──

  #maxInFlightFor(session: ActiveDesktopSession): number {
    return session.transportMode === "udp_p2p" && session.udp?.isActive
      ? REMOTE_DESKTOP_UDP_MAX_IN_FLIGHT
      : REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT;
  }

  #maxInFlightBytesFor(session: ActiveDesktopSession): number {
    const isUdp = session.transportMode === "udp_p2p" && session.udp?.isActive;
    const minFloor = isUdp ? REMOTE_DESKTOP_UDP_MIN_IN_FLIGHT_BYTES : REMOTE_DESKTOP_E2EE_MIN_IN_FLIGHT_BYTES;
    const maxCap = isUdp ? REMOTE_DESKTOP_MAX_IN_FLIGHT_BYTES_CAP : REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT_BYTES_CAP;
    // Allow ~350ms on UDP P2P (up to 8 MiB for 4K/120fps) and cap E2EE TCP at 256..512 KiB (~250ms) to prevent TCP bufferbloat.
    const windowSeconds = isUdp ? 0.35 : 0.25;
    const bdpBytes = Math.round(((session.currentBitrateKbps * 1_000) / 8) * windowSeconds);
    return Math.min(maxCap, Math.max(minFloor, bdpBytes));
  }

  #inFlightStaleMsFor(session: ActiveDesktopSession): number {
    const isUdp = session.transportMode === "udp_p2p" && Boolean(session.udp?.isActive);
    if (!isUdp) {
      return REMOTE_DESKTOP_IN_FLIGHT_STALE_MS;
    }
    const rttGuessMs = session.baselineMinRttMs ?? 70;
    return Math.min(
      REMOTE_DESKTOP_IN_FLIGHT_STALE_MS,
      Math.max(480, Math.round(rttGuessMs * 4 + 220)),
    );
  }

  #pruneStaleInFlight(session: ActiveDesktopSession, now: number): void {
    if (session.inFlightFrames.length === 0) return;
    const staleThresholdMs = this.#inFlightStaleMsFor(session);
    let firstFreshIdx = 0;
    while (
      firstFreshIdx < session.inFlightFrames.length &&
      now - session.inFlightFrames[firstFreshIdx]!.sentAtMs > staleThresholdMs
    ) {
      firstFreshIdx += 1;
    }
    if (firstFreshIdx > 0) {
      session.inFlightFrames.splice(0, firstFreshIdx);
      if (session.codec === "h264" || session.codec === "hevc") {
        session.needsKeyframe = true;
        // Auto-rekey when the tail frame before a motionless screen timed out without ACK (`remote-control` rule).
        if (session.inFlightFrames.length === 0) {
          this.#requestHelperKeyframe(now);
        }
      }
    }
  }

  #hasFlightCredit(
    session: ActiveDesktopSession,
    rawOrbdBytes: number,
    now: number,
    isKeyframe = false,
  ): boolean {
    this.#pruneStaleInFlight(session, now);
    const maxInFlight = this.#maxInFlightFor(session);
    if (session.inFlightFrames.length >= maxInFlight) {
      return false;
    }
    if (!isKeyframe && session.transportMode === "udp_p2p" && Boolean(session.udp?.isActive)) {
      const pacedBytes = session.udp?.pendingPacedBytes ?? 0;
      const maxPacerBacklogBytes = Math.max(
        220 * 1024,
        Math.round(((session.currentBitrateKbps * 1_000) / 8) * 0.16),
      );
      if (pacedBytes > 0 && pacedBytes + rawOrbdBytes > maxPacerBacklogBytes) {
        return false;
      }
    }
    // Always admit at least 1 frame when the window is empty so a large 2.5K IDR keyframe never deadlocks.
    if (session.inFlightFrames.length === 0) {
      return true;
    }
    let inFlightBytes = !isKeyframe ? (session.udp?.pendingPacedBytes ?? 0) : 0;
    for (const entry of session.inFlightFrames) {
      inFlightBytes += entry.bytes;
    }
    return inFlightBytes + rawOrbdBytes <= this.#maxInFlightBytesFor(session);
  }

  #handleHelperFrame(rawOrbdFrame: Uint8Array, decoded: RemoteDesktopMediaFrame): void {
    if (this.#closed) return;
    const normalized = this.#normalizeHelperFrame(rawOrbdFrame, decoded);
    const now = this.#now();
    if (this.#sessions.size === 0) {
      if (this.#startingStreamCount > 0 && normalized.decoded.keyframe) {
        this.#pendingInitialFrame = { raw: normalized.raw, decoded: normalized.decoded, atMs: now };
      }
      return;
    }

    for (const session of this.#sessions.values()) {
      this.#deliverFrameToSession(session, normalized.raw, normalized.decoded, now);
    }
  }

  #handleHelperAudio(rawOrbaPacket: Uint8Array, decoded: RemoteDesktopAudioPacket): void {
    if (this.#closed || this.#sessions.size === 0) return;
    for (const session of this.#sessions.values()) {
      if (!session.audioEnabled) continue;
      if (session.transportMode === "udp_p2p" && session.udp?.isActive) {
        if (session.udp.sendAudioPacket(rawOrbaPacket)) {
          continue;
        }
      }
      const transport = this.#transport;
      if (!transport) continue;
      const artifactFrame = encodeArtifactChunkFrame({
        runtimeId: REMOTE_DESKTOP_BINARY_RUNTIME_ID,
        transferId: session.sessionId,
        offset: decoded.seq,
        data: rawOrbaPacket,
      });
      if (!transport.canSendBulk(session.deviceId, artifactFrame.byteLength)) {
        continue;
      }
      transport.publishBinary(session.deviceId, artifactFrame);
    }
  }

  #deliverFrameToSession(
    session: ActiveDesktopSession,
    rawOrbdFrame: Uint8Array,
    decoded: RemoteDesktopMediaFrame,
    now: number,
  ): void {
    let creditAvailable = this.#hasFlightCredit(session, rawOrbdFrame.byteLength, now, decoded.keyframe);
    const isPredictiveCodec = decoded.codec === "h264" || decoded.codec === "hevc";
    const isVideoDelta = isPredictiveCodec && !decoded.keyframe;

    if (decoded.codec === "hevc" && !this.#deviceSupportsHevc(session.deviceId)) {
      session.droppedFrames += 1;
      session.needsKeyframe = true;
      void this.#reconfigureHelperForActiveSessions(true);
      return;
    }

    // Never block a needed recovery IDR keyframe behind pre-drop frames of a superseded broken GOP
    // or behind stale un-ACKed frames whose ACKs were lost!
    if (!creditAvailable && decoded.keyframe && session.needsKeyframe && session.inFlightFrames.length > 0) {
      const newestSentAt = session.inFlightFrames[session.inFlightFrames.length - 1]!.sentAtMs;
      const recoveryGraceMs = Math.max(200, Math.round((session.baselineMinRttMs ?? 50) * 2.5));
      if (now - newestSentAt >= recoveryGraceMs) {
        session.inFlightFrames.length = 0;
        creditAvailable = true;
      } else if (session.inFlightFrames.length < this.#maxInFlightFor(session)) {
        creditAvailable = true;
      }
    }

    // Never forward a predictive delta P-frame whose reference chain was broken by a prior drop!
    if (session.needsKeyframe && isVideoDelta) {
      session.droppedFrames += 1;
      if (creditAvailable && this.#hasTransportRoom(session, rawOrbdFrame.byteLength)) {
        this.#requestHelperKeyframe(now);
      }
      return;
    }

    if (!creditAvailable) {
      session.droppedFrames += 1;
      if (isPredictiveCodec) {
        session.needsKeyframe = true;
      }
      return;
    }

    if (
      session.pendingE2eeRescueKeyframeSeq !== undefined &&
      now - (session.lastKeyframeSentAtMs ?? 0) > REMOTE_DESKTOP_IN_FLIGHT_STALE_MS
    ) {
      session.pendingE2eeRescueKeyframeSeq = undefined;
    }

    // Path 1: Authenticated UDP P2P direct media transport.
    // Rescue rule: give paced UDP IDR 2 clean attempts first; only if the client has sent >= 3 consecutive PLIs
    // without decoding a frame (e.g. severe router fragmentation blackhole), deliver a recovery IDR keyframe over
    // lossless E2EE ArtifactChunkFrame when bulk credit permits — AND keep follow-up delta P-frames ordered behind
    // that E2EE rescue IDR until the client ACKs it so fast UDP P-frames never overtake the TCP IDR!
    const rescueKeyframeViaE2ee =
      decoded.keyframe &&
      session.transportMode === "udp_p2p" &&
      session.consecutivePliCount >= 2 &&
      Boolean(this.#transport?.canSendBulk(session.deviceId, rawOrbdFrame.byteLength + 96));

    const awaitingE2eeRescueIdrAck =
      session.transportMode === "udp_p2p" &&
      session.pendingE2eeRescueKeyframeSeq !== undefined &&
      !decoded.keyframe;

    if (!rescueKeyframeViaE2ee && !awaitingE2eeRescueIdrAck && session.transportMode === "udp_p2p" && session.udp?.isActive) {
      if (
        session.udp.sendMediaFrame(decoded.seq, rawOrbdFrame, {
          keyframe: decoded.keyframe,
          targetBitrateKbps: this.#effectiveEncoderBitrateKbpsFor(session),
        })
      ) {
        session.needsKeyframe = false;
        if (decoded.keyframe) {
          session.lastKeyframeSentSeq = decoded.seq;
          session.lastKeyframeSentAtMs = now;
          session.pendingE2eeRescueKeyframeSeq = undefined;
        }
        session.sentFrames += 1;
        this.#noteDeliveredFrameActivity(session, rawOrbdFrame.byteLength, decoded.keyframe, now);
        session.inFlightFrames.push({ via: "udp_p2p", seq: decoded.seq, sentAtMs: now, bytes: rawOrbdFrame.byteLength });
        this.#applyProactiveSoftBackpressure(session, now, true);
        return;
      }
      // Socket error or oversized frame falls through to E2EE check below.
    }

    // Path 2: E2EE ArtifactChunkFrame over DeviceLink bulk channel (pre-seal admission gate!)
    const transport = this.#transport;
    if (!transport) {
      session.droppedFrames += 1;
      if (isPredictiveCodec) session.needsKeyframe = true;
      return;
    }

    const artifactFrame = encodeArtifactChunkFrame({
      runtimeId: REMOTE_DESKTOP_BINARY_RUNTIME_ID,
      transferId: session.sessionId,
      offset: decoded.seq,
      data: rawOrbdFrame,
    });

    if (!transport.canSendBulk(session.deviceId, artifactFrame.byteLength)) {
      // Pre-seal drop: consumes 0 E2EE nonces and 0 mux queue memory!
      session.droppedFrames += 1;
      if (isPredictiveCodec) {
        session.needsKeyframe = true;
      }
      return;
    }

    const sent = transport.publishBinary(session.deviceId, artifactFrame);
    if (!sent) {
      session.droppedFrames += 1;
      if (isPredictiveCodec) {
        session.needsKeyframe = true;
      }
      return;
    }

    session.needsKeyframe = false;
    session.udp?.noteE2eeFallbackFrameSent(decoded.seq, decoded.keyframe);
    if (decoded.keyframe) {
      session.lastKeyframeSentSeq = decoded.seq;
      session.lastKeyframeSentAtMs = now;
      if (rescueKeyframeViaE2ee) {
        session.pendingE2eeRescueKeyframeSeq = decoded.seq;
        session.udp?.clearMediaExpected();
      }
    }
    session.sentFrames += 1;
    this.#noteDeliveredFrameActivity(session, rawOrbdFrame.byteLength, decoded.keyframe, now);
    session.inFlightFrames.push({ via: "e2ee", seq: decoded.seq, sentAtMs: now, bytes: rawOrbdFrame.byteLength });
    this.#applyProactiveSoftBackpressure(session, now, false);
  }

  #noteDeliveredFrameActivity(
    session: ActiveDesktopSession,
    byteLength: number,
    keyframe: boolean,
    now: number,
  ): void {
    if (!keyframe && byteLength <= 1_400) {
      if (session.stillSmallFrameStreak === 0) {
        session.stillSinceMs = now;
      }
      session.stillSmallFrameStreak += 1;
    } else {
      session.stillSmallFrameStreak = 0;
      session.stillSinceMs = undefined;
    }
  }

  #applyProactiveSoftBackpressure(session: ActiveDesktopSession, now: number, isUdp: boolean): void {
    const minFrames = isUdp ? 10 : 6;
    const fillRatio = isUdp ? 0.72 : 0.65;
    if (session.inFlightFrames.length < minFrames || now - session.lastCongestedAtMs < 750) {
      return;
    }
    let inFlightBytes = isUdp ? (session.udp?.pendingPacedBytes ?? 0) : 0;
    for (const entry of session.inFlightFrames) inFlightBytes += entry.bytes;
    if (inFlightBytes > this.#maxInFlightBytesFor(session) * fillRatio) {
      const bitrateFloor = this.#bitrateFloorForSession(session, isUdp);
      const effectiveBase = this.#effectiveEncoderBitrateKbpsFor(session);
      const trimmed = Math.max(bitrateFloor, Math.round(effectiveBase * 0.82));
      if (trimmed < session.currentBitrateKbps) {
        session.currentBitrateKbps = trimmed;
        session.lastConfiguredBitrateKbps = trimmed;
        session.lastCongestedAtMs = now;
        session.lastAdaptedAtMs = now;
        void this.#reconfigureHelperForActiveSessions(false);
      }
    }
  }

  #hasTransportRoom(session: ActiveDesktopSession, rawOrbdBytes: number): boolean {
    if (session.transportMode === "udp_p2p" && session.udp?.isActive) {
      return true;
    }
    const estimatedArtifactBytes = rawOrbdBytes + 96;
    return this.#transport?.canSendBulk(session.deviceId, estimatedArtifactBytes) ?? false;
  }

  #requestHelperKeyframe(now = this.#now(), force = false): void {
    if (this.#keyframeRequestInFlight || this.#sessions.size === 0) return;
    if (!force && now - this.#lastKeyframeRequestedAtMs < REMOTE_DESKTOP_KEYFRAME_MIN_INTERVAL_MS) {
      return;
    }
    this.#lastKeyframeRequestedAtMs = now;
    this.#keyframeRequestInFlight = true;
    void this.#helper
      .configureStream({ requestKeyframe: true })
      .catch(() => {})
      .finally(() => {
        this.#keyframeRequestInFlight = false;
      });
  }

  async #reconfigureHelperForActiveSessions(requestKeyframe: boolean): Promise<boolean> {
    return this.#withStreamLifecycleLock(async () => {
      if (this.#sessions.size === 0) return true;
      const agg = this.#computeAggregateStreamConfig();
      const displayId = agg.displayId ?? this.#helperStreamDisplayId;
      const prev = this.#appliedHelperConfig;
      const sharedPreferredCodecs = this.#computeSharedPreferredCodecs();
      const codecIncompatible =
        this.#activeStreamCodec !== undefined && !sharedPreferredCodecs.includes(this.#activeStreamCodec);
      const needsStreamStart = (!this.#activeStreamCodec || codecIncompatible) && displayId !== undefined;
      const configChanged =
        needsStreamStart ||
        !prev ||
        (displayId !== undefined && prev.displayId !== displayId) ||
        prev.maxDimension !== agg.maxDimension ||
        prev.maxFps !== agg.maxFps ||
        prev.bitrateKbps !== agg.bitrateKbps ||
        prev.audio !== agg.audio;

      if (!configChanged && !requestKeyframe) {
        return this.#activeStreamCodec !== undefined;
      }

      try {
        if (needsStreamStart && displayId) {
          const started = await this.#helper.startStream({
            displayId,
            maxDimension: agg.maxDimension,
            maxFps: agg.maxFps,
            bitrateKbps: agg.bitrateKbps,
            preferredCodecs: sharedPreferredCodecs,
            audio: agg.audio,
          });
          const actualDisplayId = started.displayId || displayId;
          this.#helperStreamDisplayId = actualDisplayId;
          this.#activeStreamCodec = started.codec;
          for (const s of this.#sessions.values()) {
            const prevCodec = s.codec;
            s.codec = started.codec;
            if (prevCodec !== started.codec) {
              this.#sendStateToDevice(s.deviceId, s);
            }
          }
          this.#appliedHelperConfig = {
            displayId: actualDisplayId,
            maxDimension: agg.maxDimension,
            maxFps: agg.maxFps,
            bitrateKbps: agg.bitrateKbps,
            audio: agg.audio,
          };
        } else {
          await this.#helper.configureStream({
            ...(displayId ? { displayId } : {}),
            maxDimension: agg.maxDimension,
            maxFps: agg.maxFps,
            bitrateKbps: agg.bitrateKbps,
            audio: agg.audio,
            ...(requestKeyframe ? { requestKeyframe: true } : {}),
          });
          if (displayId !== undefined) {
            this.#appliedHelperConfig = {
              displayId,
              maxDimension: agg.maxDimension,
              maxFps: agg.maxFps,
              bitrateKbps: agg.bitrateKbps,
              audio: agg.audio,
            };
          }
        }
        return this.#activeStreamCodec !== undefined;
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 512);
        this.#options.log?.(
          `RemoteDesktop stream ${needsStreamStart ? "start" : "configure"} failed (display=${displayId ?? "none"}): ${message}`,
        );
        return !needsStreamStart && this.#activeStreamCodec !== undefined;
      }
    });
  }

  #handleHelperCursor(cursor: RemoteDesktopCursorState): void {
    if (this.#closed || this.#sessions.size === 0) return;
    const now = this.#now();
    for (const session of this.#sessions.values()) {
      const shapeChanged = cursor.shape !== session.lastSentCursorShape;
      const visibleChanged = cursor.visible !== session.lastSentCursorVisible;
      // Suppress stale position-only cursor echoes while the user is actively moving the pointer
      // from this device so Relay RTT echoes never fight or rubber-band the local 0ms cursor.
      if (
        session.controlEnabled &&
        now - session.lastClientPointerAtMs < 1_200 &&
        !shapeChanged &&
        !visibleChanged
      ) {
        continue;
      }
      session.lastSentCursorShape = cursor.shape;
      session.lastSentCursorVisible = cursor.visible;
      this.#sendToDevice(session.deviceId, {
        type: "host.desktop.cursor",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: session.sessionId,
        cursor,
      });
    }
  }

  #handleHelperUnexpectedExit(reason: string): void {
    this.#stageController.handleHelperUnexpectedExit();
    const shouldRecoverNotifications =
      !this.#closed && this.#policy.forwardNotifications && this.#notificationDevices.size > 0;
    this.#appliedHelperNotificationsEnabled = false;
    if (shouldRecoverNotifications && this.#notificationRetryTimer === undefined) {
      this.#notificationRetryTimer = setTimeout(() => {
        this.#notificationRetryTimer = undefined;
        void this.#reconcileHelperNotificationsState();
      }, 1_500);
      this.#notificationRetryTimer.unref?.();
    }
    if (this.#sessions.size === 0) {
      this.#emitStatusChange();
      return;
    }
    const active = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#resetStreamTracking();
    const safeError = reason.slice(0, 512);
    for (const session of active) {
      this.#closeSessionUdp(session);
      this.#sendToDevice(session.deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: session.sessionId,
        reason: "helper_error",
        error: safeError,
      });
    }
    this.#emitStatusChange();
  }

  #platformTag(): "darwin" | "win32" | "linux" | "other" {
    return hostPlatformTag(this.#options.platform ?? process.platform);
  }

  #applyProbeSnapshot(probed: DesktopHelperProbeResult): void {
    const plat = this.#platformTag();
    const activeVirtualId = this.#stageController.getVirtualDisplayId();
    const physicalDisplays = activeVirtualId
      ? probed.displays.filter((d) => d.id !== activeVirtualId)
      : probed.displays;
    this.#cachedDisplays = physicalDisplays;
    this.#cachedSessionLocked = Boolean(probed.sessionLocked);
    let blocker = probed.desktopBlocker;
    let perms = probed.permissions;
    if (plat === "win32" && perms.screenRecording === "denied") {
      perms = { screenRecording: "granted", accessibility: "granted" };
      if (!blocker) {
        blocker = physicalDisplays.length === 0 && !probed.sessionLocked
          ? "no_displays"
          : "secure_desktop_service_required";
      }
    } else if (plat === "win32" && !blocker && physicalDisplays.length === 0 && !probed.sessionLocked) {
      blocker = "no_displays";
    }
    this.#cachedPermissions = perms;
    this.#cachedDesktopBlocker = blocker;
    this.#cachedSupportedCodecs =
      probed.supportedCodecs && probed.supportedCodecs.length > 0
        ? probed.supportedCodecs
        : ["h264", "jpeg"];
    this.#cachedMicSupported = Boolean(probed.capabilities?.includes("virtual_mic"));
    this.#cachedMicDeviceName = probed.virtualMicDeviceName;
    this.#cachedCameraSupported = Boolean(probed.capabilities?.includes("virtual_camera"));
    this.#cachedCameraDeviceName = probed.virtualCameraDeviceName;
    this.#stageController.setHelperCapabilities(probed.capabilities);
  }

  async #probeHelperSafe(): Promise<string | undefined> {
    try {
      const probed = await this.#helper.probe();
      this.#applyProbeSnapshot(probed);
      return undefined;
    } catch (err) {
      return (err instanceof Error ? err.message : String(err)).slice(0, 512);
    }
  }

  #pickDisplay(displayId: string | undefined): RemoteDesktopDisplay | undefined {
    if (displayId) {
      const exact = this.#cachedDisplays.find((d) => d.id === displayId);
      if (exact) return exact;
    }
    return this.#cachedDisplays.find((d) => d.isPrimary) ?? this.#cachedDisplays[0];
  }

  #sendStateToDevice(
    deviceId: string,
    session: ActiveDesktopSession | undefined,
    requestId?: string,
    error?: string,
    includeUdpOffer = false,
    omitStageState = false,
  ): void {
    const stageActiveForSession =
      session !== undefined &&
      this.#stageController.isStageActiveFor(deviceId, session.sessionId);
    const physicalActiveDisplayId = session
      ? stageActiveForSession
        ? (this.#pickDisplay(session.desktopDisplayId)?.id ?? null)
        : (this.#pickDisplay(session.displayId)?.id ?? (this.#cachedDisplays.length > 0 ? session.displayId : null))
      : null;

    const state: HostDesktopStateMessage & { protocolVersion: typeof PROTOCOL_VERSION } = {
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      ...(requestId ? { requestId } : {}),
      platform: this.#platformTag(),
      policy: {
        enabled: this.#policy.enabled,
        allowInput: this.#policy.allowInput,
        mcpMode: this.#policy.mcpMode,
        ...(this.#deviceSupportsNotifications(deviceId)
          ? { forwardNotifications: this.#policy.forwardNotifications }
          : {}),
      },
      permissions: { ...this.#cachedPermissions },
      displays: this.#cachedDisplays.slice(0, 16),
      supportedCodecs: this.#deviceSupportsHevc(deviceId)
        ? this.#cachedSupportedCodecs.slice(0, 3)
        : (() => {
            const legacy = this.#cachedSupportedCodecs.filter((c) => c !== "hevc").slice(0, 2);
            return legacy.length > 0 ? legacy : ["h264", "jpeg"];
          })(),
      activeSessionId: session?.sessionId ?? null,
      activeDisplayId: physicalActiveDisplayId,
      activeCodec:
        session?.codec === "hevc" && !this.#deviceSupportsHevc(deviceId)
          ? "h264"
          : (session?.codec ?? null),
      uploadDirectory: this.resolveUploadDirectory(),
      ...(session ? {
        controlEnabled: session.controlEnabled,
        audioEnabled: session.audioEnabled,
        transportMode: session.transportMode,
        targetBitrateKbps: this.#effectiveEncoderBitrateKbpsFor(session),
        targetFps: this.#effectiveEncoderFpsFor(session),
      } : {}),
      ...(includeUdpOffer && session?.udp
        ? (() => {
            const effectiveOffer = this.#effectiveUdpOfferForSession(session);
            return effectiveOffer ? { udpOffer: effectiveOffer } : {};
          })()
        : {}),
      ...(this.#deviceSupportsStage(deviceId)
        ? {
            ...(omitStageState
              ? {}
              : { stage: this.#stageController.getStageStateForSession(deviceId, session?.sessionId) }),
            micSupported: this.#cachedMicSupported,
            ...(this.#cachedMicDeviceName ? { micDeviceName: this.#cachedMicDeviceName } : {}),
            ...(session ? { micEnabled: session.micEnabled } : {}),
            cameraSupported: this.#cachedCameraSupported,
            ...(this.#cachedCameraDeviceName ? { cameraDeviceName: this.#cachedCameraDeviceName } : {}),
            ...(session
              ? {
                  cameraEnabled: session.cameraEnabled,
                  cameraFacing: session.cameraFacing,
                  clipboardSyncEnabled: session.clipboardSyncEnabled,
                }
              : {}),
          }
        : {}),
      ...(error ? { error: error.slice(0, 512) } : {}),
    };
    this.#sendToDevice(deviceId, state);
  }

  #sendToDevice(deviceId: string, message: RelayToDeviceMessage): void {
    this.#transport?.sendMessage(deviceId, message);
  }

  #emitTelemetry(event: RemoteDesktopTelemetryEvent): void {
    const callback = this.#transport?.onTelemetryEvent ?? this.#options.onTelemetryEvent;
    callback?.(event);
  }

  #recordDesktopUdpPunchIfNeeded(session: ActiveDesktopSession): void {
    if (
      !session.udpPunchRecorded &&
      this.#sessions.get(session.deviceId) === session &&
      (session.transportMode === "udp_p2p" || Boolean(session.udp?.isActive))
    ) {
      session.udpPunchRecorded = true;
      this.#emitTelemetry({
        type: "p2p.desktop_succeeded",
        deviceId: session.deviceId,
        sessionId: session.sessionId,
      });
    }
  }

  #syncStageTelemetry(): void {
    let nextStage: { deviceId: string; sessionId: string } | undefined;
    for (const [devId, sess] of this.#sessions) {
      if (this.#stageController.isStageActiveFor(devId, sess.sessionId)) {
        nextStage = { deviceId: devId, sessionId: sess.sessionId };
        break;
      }
    }
    const prev = this.#activeStageTelemetry;
    if (prev?.deviceId === nextStage?.deviceId && prev?.sessionId === nextStage?.sessionId) {
      return;
    }
    this.#activeStageTelemetry = nextStage;
    if (prev) {
      this.#emitTelemetry({ type: "stage.end", deviceId: prev.deviceId, sessionId: prev.sessionId });
    }
    if (nextStage) {
      this.#emitTelemetry({ type: "stage.start", deviceId: nextStage.deviceId, sessionId: nextStage.sessionId });
    }
  }

  #emitStatusChange(): void {
    this.#syncStageTelemetry();
    this.#options.onStatusChange?.(this.getStatus());
  }

  // ── Shared MCP Desktop Control Primitives (ADR-0120 §6) ──

  #assertMcpViewAllowed(): void {
    if (this.#policy.mcpMode === "off") {
      throw new Error("MCP desktop control is disabled by Host policy (mcpMode=off).");
    }
  }

  #assertMcpControlAllowed(operation: string): void {
    if (this.#policy.mcpMode === "off") {
      throw new Error("MCP desktop control is disabled by Host policy (mcpMode=off).");
    }
    if (this.#policy.mcpMode === "view_only") {
      throw new Error(`MCP desktop control is in view_only mode; ${operation} is not permitted.`);
    }
  }

  async #withMcpActivity<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureLoaded();
    const wasActive = this.#mcpInFlightCount > 0;
    this.#mcpInFlightCount += 1;
    this.#mcpLastActiveAt = this.#now();
    if (!wasActive) {
      this.#emitStatusChange();
    }
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error) {
        const msg = err.message.trim();
        if (msg === "accessibility_denied") {
          throw new Error(
            "accessibility_denied: Accessibility permission is not granted for Orbis Host (on macOS: System Settings -> Privacy & Security -> Accessibility). Grant Accessibility to enable desktop_inspect and OS input injection, or use desktop_screenshot(include_ocr=true) + desktop_annotate in the meantime.",
          );
        }
        if (msg === "uipi_permission_denied") {
          throw new Error(
            "uipi_permission_denied: Target Windows window runs at higher integrity (Administrator/SYSTEM) than Orbis Host (UIPI blocked input). Run Orbis Host elevated or target a standard-privilege window.",
          );
        }
        if (msg === "secure_desktop_service_required") {
          throw new Error(
            "secure_desktop_service_required: Windows is on the Lock Screen or UAC secure desktop and OrbisDesktopService is not installed. Run `orbis-desktop-helper.exe --install-service` once as Administrator.",
          );
        }
        if (msg === "rdp_session_disconnected") {
          throw new Error(
            "rdp_session_disconnected: The Windows interactive session was left disconnected after a system RDP (`mstsc`) client closed. Unlock on the physical computer or install OrbisDesktopService for automatic console reattach.",
          );
        }
        if (msg === "secure_field_refused") {
          throw new Error(
            "secure_field_refused: Refused to inject plaintext into a focused password/secure text field (set allow_secure_field=true only when explicitly authorized by the user).",
          );
        }
        if (msg === "off_target_window" || msg.startsWith("off_target_window:")) {
          const blocker = msg.includes(":") ? msg.slice(msg.indexOf(":") + 1).trim() : "";
          throw new Error(
            `off_target_window: Target click point is occluded by another window${blocker ? ` ('${blocker}')` : ""}. Activate the target window first via desktop_windows(action='activate') or set background=true to deliver input directly to the target process.`,
          );
        }
      }
      throw err;
    } finally {
      this.#mcpInFlightCount = Math.max(0, this.#mcpInFlightCount - 1);
      this.#mcpLastActiveAt = this.#now();
      if (this.#mcpInFlightCount === 0) {
        this.#emitStatusChange();
      }
    }
  }

  async #requireDisplayForMcp(displayId: string | undefined): Promise<RemoteDesktopDisplay> {
    const probed = await this.#helper.probe();
    this.#applyProbeSnapshot(probed);
    if (this.#cachedDesktopBlocker) {
      throw new Error(this.#cachedDesktopBlocker);
    }

    if (probed.displays.length === 0) {
      throw new Error("No active displays reported by orbis-desktop-helper");
    }
    if (displayId !== undefined && displayId.trim().length > 0) {
      const match = probed.displays.find((d) => d.id === displayId.trim());
      if (!match) {
        const known = probed.displays.map((d) => d.id).join(", ");
        throw new Error(`Unknown display_id '${displayId}'. Available displays: ${known}`);
      }
      return match;
    }
    return probed.displays.find((d) => d.isPrimary) ?? probed.displays[0]!;
  }

  async mcpListDisplays(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      this.#assertMcpViewAllowed();
      const probed = await this.#helper.probe();
      this.#applyProbeSnapshot(probed);
      return {
        platform: this.#platformTag(),
        mcp_mode: this.#policy.mcpMode,
        permissions: this.#cachedPermissions,
        displays: probed.displays,
        ...(typeof probed.sessionLocked === "boolean" ? { session_locked: probed.sessionLocked } : {}),
        ...(this.#cachedDesktopBlocker ? { desktop_blocker: this.#cachedDesktopBlocker } : {}),
        ...(typeof probed.lastPhysicalInputAgeMs === "number"
          ? { last_physical_input_age_ms: probed.lastPhysicalInputAgeMs }
          : {}),
        ...(probed.frontmostWindow ? { frontmost_window: probed.frontmostWindow } : {}),
        ...(probed.capabilities ? { capabilities: probed.capabilities } : {}),
        coordinate_guide: {
          normalized_range: [0, 1000],
          description:
            "Pass norm_x and norm_y in [0..1000] relative to display_id (0,0 = top-left, 1000,1000 = bottom-right, invariant to Retina/HiDPI scaleFactor), or pass observation_id from desktop_screenshot to use cropped-region-local [0..1000] coordinates automatically.",
        },
      };
    });
  }

  async mcpScreenshot(
    args: DesktopMcpScreenshotArgs = {},
    signal?: AbortSignal,
  ): Promise<DesktopMcpScreenshotOutput> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      this.#assertMcpViewAllowed();

      const display = await this.#requireDisplayForMcp(args.display_id);
      if (this.#cachedPermissions.screenRecording === "denied") {
        throw new Error("Screen recording permission is denied on this computer.");
      }

      if (args.region) {
        const { x, y, width, height } = args.region;
        if (
          !Number.isFinite(x) || !Number.isFinite(y) ||
          !Number.isFinite(width) || !Number.isFinite(height) ||
          width <= 0 || height <= 0
        ) {
          throw new Error("region requires finite x, y and positive width, height");
        }
      }

      const defaultDim = args.zoom ? MAX_DESKTOP_MCP_MAX_DIMENSION : DEFAULT_DESKTOP_MCP_MAX_DIMENSION;
      const rawMaxDim = typeof args.max_dimension === "number" && Number.isFinite(args.max_dimension)
        ? Math.floor(args.max_dimension)
        : defaultDim;
      const maxDimension = Math.min(
        Math.max(rawMaxDim, MIN_DESKTOP_MCP_MAX_DIMENSION),
        MAX_DESKTOP_MCP_MAX_DIMENSION,
      );
      const requestedFormat: "jpeg" | "png" = args.format === "png" ? "png" : (args.zoom ? "png" : "jpeg");
      const rawQuality = typeof args.quality === "number" && Number.isFinite(args.quality)
        ? Math.floor(args.quality)
        : 82;
      const requestedQuality = Math.min(100, Math.max(1, rawQuality));

      const excludeApps = Array.isArray(args.exclude_apps)
        ? args.exclude_apps.map((a) => a.trim()).filter((a) => a.length > 0)
        : undefined;
      const maskSecureFields = args.mask_secure_fields !== false;

      let shot = await this.#helper.screenshot({
        displayId: display.id,
        ...(args.region ? { region: args.region } : {}),
        maxDimension,
        format: requestedFormat,
        quality: requestedQuality,
        ...(args.include_ocr ? { ocr: true } : {}),
        ...(args.show_cursor !== undefined ? { showCursor: args.show_cursor } : {}),
        ...(excludeApps && excludeApps.length > 0 ? { excludeApps } : {}),
        maskSecureFields,
      });
      signal?.throwIfAborted();

      let imageBuf = Buffer.from(shot.dataBase64, "base64");
      const initialHash = shot.frameHash ?? computeImageFallbackHash(imageBuf);
      const initialOcr = shot.ocrBlocks;
      const initialMaskedSecure = shot.maskedSecureFields;
      let recompressed = false;

      if (imageBuf.byteLength > MAX_DESKTOP_MCP_IMAGE_BYTES) {
        const fallbackSteps: Array<{ dim: number; quality: number }> = [
          { dim: maxDimension, quality: Math.min(requestedQuality, 70) },
          { dim: Math.min(maxDimension, 1280), quality: 60 },
          { dim: Math.min(maxDimension, 1024), quality: 48 },
          { dim: Math.min(maxDimension, 768), quality: 36 },
        ];
        for (const step of fallbackSteps) {
          signal?.throwIfAborted();
          shot = await this.#helper.screenshot({
            displayId: display.id,
            ...(args.region ? { region: args.region } : {}),
            maxDimension: step.dim,
            format: "jpeg",
            quality: step.quality,
            ...(args.show_cursor !== undefined ? { showCursor: args.show_cursor } : {}),
            ...(excludeApps && excludeApps.length > 0 ? { excludeApps } : {}),
            maskSecureFields,
          });
          imageBuf = Buffer.from(shot.dataBase64, "base64");
          recompressed = true;
          if (imageBuf.byteLength <= MAX_DESKTOP_MCP_IMAGE_BYTES) break;
        }
      }

      if (imageBuf.byteLength > MAX_DESKTOP_MCP_IMAGE_BYTES) {
        throw new Error(
          `Desktop screenshot output (${imageBuf.byteLength} bytes) exceeds 2.5 MiB MCP transport cap (${MAX_DESKTOP_MCP_IMAGE_BYTES} bytes). Specify a smaller max_dimension or region.`,
        );
      }

      const nowMs = this.#now();
      const frameHash = shot.frameHash ?? initialHash;
      const prevObs = args.since_observation_id
        ? this.#observations.peek(args.since_observation_id, nowMs)
        : undefined;
      const unchanged =
        prevObs !== undefined &&
        prevObs.displayId === display.id &&
        prevObs.frameHash === frameHash &&
        JSON.stringify(prevObs.region ?? null) === JSON.stringify(args.region ?? null);

      // Same-turn Freefall-style Image + AX Element Table fusion (`elements.py` parity, ADR-0127):
      // Automatically attach compact `#e1 Role "Title" @normX,normY` entries alongside the screenshot
      // so models can act on `#eN` in the very next turn without a separate desktop_inspect round-trip.
      let inlineSnapshotId: string | undefined;
      let inlineElementMeta: Record<string, unknown> | undefined;
      const wantInlineElements = !unchanged && args.include_elements !== false;
      if (wantInlineElements && this.#helper.inspect && this.#cachedPermissions.accessibility !== "denied") {
        try {
          const maxTableItems = Math.max(
            1,
            Math.min(
              MAX_INLINE_ELEMENT_TABLE_LIMIT,
              Math.round(args.max_elements ?? DEFAULT_INLINE_ELEMENT_TABLE_LIMIT),
            ),
          );
          let targetWinId = args.window_id;
          let targetPid = args.pid;
          const targetApp = args.target_app?.trim() || undefined;

          if (!targetWinId && !targetPid && !targetApp && this.#helper.windows) {
            try {
              const listed = await this.#helper.windows({ action: "list" });
              const onThisDisplay = (listed.windows ?? []).find(
                (w) => !w.isMinimized && (w.displayId === display.id || !w.displayId),
              );
              if (onThisDisplay) {
                targetWinId = onThisDisplay.windowId;
                targetPid = onThisDisplay.pid;
              }
            } catch {
              // Fall back to default frontmost window inspect
            }
          }

          const treeRes = await this.#helper.inspect({
            action: "tree",
            ...(targetWinId !== undefined ? { windowId: targetWinId } : {}),
            ...(targetPid !== undefined ? { pid: targetPid } : {}),
            ...(targetApp !== undefined ? { appName: targetApp } : {}),
            maxNodes: Math.max(120, maxTableItems),
          });
          const win: DesktopHelperWindowInfo = treeRes.window ?? {
            windowId: targetWinId ?? "0",
            pid: targetPid ?? 0,
            appName: targetApp ?? "",
            title: "",
            bounds: { x: display.originX, y: display.originY, width: display.width, height: display.height },
            isFocused: true,
            isMinimized: false,
          };
          if (!win.displayId || win.displayId === display.id || args.window_id || args.pid || args.target_app) {
            const snap = this.#inspectSnapshots.issue(
              {
                display,
                window: win,
                dialogScoped: treeRes.dialogScoped === true,
                truncated: treeRes.truncated === true,
                rawNodes: treeRes.nodes ?? [],
              },
              nowMs,
            );
            const formatted = formatFreefallElementTable(snap, {
              display,
              region: args.region,
              limit: maxTableItems,
            });
            inlineSnapshotId = snap.snapshotId;
            inlineElementMeta = {
              snapshot_id: snap.snapshotId,
              target_window: {
                window_id: win.windowId,
                pid: win.pid,
                app_name: win.appName,
                title: win.title,
                is_focused: win.isFocused,
                ...(snap.dialogScoped ? { dialog_scoped: true } : {}),
              },
              element_count: formatted.lines.length,
              ...(formatted.truncated ? { element_table_truncated: true } : {}),
              element_table: formatted.lines,
              element_usage:
                `Act directly on #e1..#e${snap.elements.length} in 1 call via desktop_batch(commands=['click #e1', 'type #e2 "text"', 'press Enter'], background=true, observe_after=true) or desktop_mouse(element_id='#e1').`,
            };
          }
        } catch {
          // Best-effort inline fusion: screenshot still succeeds when target app has no AX window
        }
      }

      const obs = this.#observations.issue(
        {
          displayId: display.id,
          originX: display.originX,
          originY: display.originY,
          displayWidth: display.width,
          displayHeight: display.height,
          scaleFactor: display.scaleFactor,
          ...(args.region ? { region: args.region } : {}),
          frameHash,
          imageWidth: shot.width,
          imageHeight: shot.height,
          ...(inlineSnapshotId ? { snapshotId: inlineSnapshotId } : {}),
        },
        nowMs,
      );

      const rawOcrBlocks = shot.ocrBlocks ?? initialOcr;
      const maskedSecureCount = shot.maskedSecureFields ?? initialMaskedSecure;
      const localReg = args.region ? normalizeRegionToDisplayLocal(args.region, display) : undefined;
      const ocrBlocks = rawOcrBlocks
        ? rawOcrBlocks.map((block) => {
            if (!localReg || !block.bounds) return block;
            const cx = block.bounds.x + block.bounds.width * 0.5;
            const cy = block.bounds.y + block.bounds.height * 0.5;
            const regionNormX =
              Math.round(Math.min(1000, Math.max(0, ((cx - localReg.x) / Math.max(1, localReg.width)) * 1000)) * 10) /
              10;
            const regionNormY =
              Math.round(Math.min(1000, Math.max(0, ((cy - localReg.y) / Math.max(1, localReg.height)) * 1000)) * 10) /
              10;
            return {
              ...block,
              regionNormX,
              regionNormY,
            };
          })
        : undefined;

      const metadata: Record<string, unknown> = {
        observation_id: obs.observationId,
        frame_hash: frameHash,
        unchanged,
        ...(args.since_observation_id ? { since_observation_id: args.since_observation_id } : {}),
        ...(args.zoom ? { zoom: true } : {}),
        display_id: display.id,
        display_name: display.name,
        is_primary: display.isPrimary,
        mime_type: shot.mimeType,
        bytes: imageBuf.byteLength,
        image_width: shot.width,
        image_height: shot.height,
        max_dimension: maxDimension,
        recompressed,
        logical_bounds: {
          origin_x: display.originX,
          origin_y: display.originY,
          width: display.width,
          height: display.height,
        },
        physical_size: {
          width: display.physicalWidth,
          height: display.physicalHeight,
        },
        scale_factor: display.scaleFactor,
        ...(args.region ? { region: args.region } : {}),
        ...(excludeApps && excludeApps.length > 0 ? { excluded_apps: excludeApps } : {}),
        ...(typeof maskedSecureCount === "number" && maskedSecureCount > 0
          ? { masked_secure_fields: maskedSecureCount }
          : {}),
        ...(inlineElementMeta ?? {}),
        ...(ocrBlocks ? { ocr_count: ocrBlocks.length, ocr_blocks: ocrBlocks } : {}),
        coordinate_guide: {
          normalized: {
            range_x: [0, 1000],
            range_y: [0, 1000],
            usage: args.region
              ? `WARNING: desktop_mouse coordinates remain full-display-relative (NOT cropped-region-local) UNLESS you pass observation_id="${obs.observationId}". Without observation_id, for a point at fractional position (u, v) in [0..1] inside the cropped image, compute logical x = region.x + u * region.width (${args.region.x} + u * ${args.region.width}), y = region.y + v * region.height (${args.region.y} + v * ${args.region.height}), then norm_x = (x / ${display.width}) * 1000, norm_y = (y / ${display.height}) * 1000 and pass display_id="${display.id}".`
              : `Pass display_id="${display.id}" (or observation_id="${obs.observationId}") with norm_x in [0..1000] and norm_y in [0..1000] to desktop_mouse (0,0 = top-left of this screenshot/display, 1000,1000 = bottom-right).`,
          },
          logical: {
            range_x: [0, display.width],
            range_y: [0, display.height],
            origin_x: display.originX,
            origin_y: display.originY,
            scale_factor: display.scaleFactor,
            usage: args.region
              ? `desktop_mouse logical coordinates remain full-display-relative: x = region.x + u * region.width, y = region.y + v * region.height (with x in [0..${display.width}], y in [0..${display.height}]). Host automatically applies origin (${display.originX}, ${display.originY}) and HiDPI scaleFactor (${display.scaleFactor}x).`
              : `Or pass display_id="${display.id}" with logical x in [0..${display.width}] and y in [0..${display.height}]. Host automatically applies origin (${display.originX}, ${display.originY}) and HiDPI scaleFactor (${display.scaleFactor}x).`,
          },
          ...(args.region
            ? {
                region_offset: {
                  region: args.region,
                  display_relative: true,
                  formula: `x = region.x + u * region.width; y = region.y + v * region.height; norm_x = (x / ${display.width}) * 1000; norm_y = (y / ${display.height}) * 1000`,
                },
                observation_scoped: {
                  observation_id: obs.observationId,
                  usage: `Pass observation_id="${obs.observationId}" with norm_x/norm_y in [0..1000] relative directly to this cropped image; Host projects back to full display automatically.`,
                },
              }
            : {}),
        },
      };

      return {
        unchanged,
        imageBase64: unchanged ? "" : imageBuf.toString("base64"),
        mimeType: shot.mimeType,
        metadata,
      };
    });
  }

  #resolveScopedContext(
    displayId: string | undefined,
    observationId: string | undefined,
    explicitRegion: DesktopHelperScreenshotRegion | undefined,
    displays: RemoteDesktopDisplay[],
  ): { display: RemoteDesktopDisplay; region: DesktopHelperScreenshotRegion | undefined } {
    const nowMs = this.#now();
    if (observationId && observationId.trim()) {
      const peeked = this.#observations.peek(observationId, nowMs);
      const targetDispId = displayId?.trim() || peeked?.displayId;
      const disp = targetDispId
        ? displays.find((d) => d.id === targetDispId)
        : (displays.find((d) => d.isPrimary) ?? displays[0]);
      if (!disp) {
        throw new Error(`Unknown display_id '${String(targetDispId)}' referenced by observation.`);
      }
      const validObs = this.#observations.getValid(observationId, nowMs, disp);
      return {
        display: disp,
        region: explicitRegion ?? validObs.region,
      };
    }
    const disp = displayId && displayId.trim()
      ? displays.find((d) => d.id === displayId.trim())
      : (displays.find((d) => d.isPrimary) ?? displays[0]);
    if (!disp) {
      const known = displays.map((d) => d.id).join(", ");
      throw new Error(`Unknown display_id '${String(displayId)}'. Available displays: ${known}`);
    }
    return { display: disp, region: explicitRegion };
  }

  async mcpMouse(args: DesktopMcpMouseArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      if (!args.dry_run) {
        this.#assertMcpControlAllowed("desktop_mouse");
      } else {
        this.#assertMcpViewAllowed();
      }

      const validActions = new Set(["move", "click", "double_click", "down", "up", "drag", "scroll"]);
      if (!validActions.has(args.action)) {
        throw new Error(`Unsupported mouse action: ${String(args.action)}`);
      }

      await this.#requireDisplayForMcp(undefined);
      const nowMs = this.#now();
      const peekedObs = args.observation_id?.trim()
        ? this.#observations.peek(args.observation_id, nowMs)
        : undefined;

      let resolvedSnapElement:
        | ReturnType<DesktopInspectSnapshotStore["resolveElement"]>
        | undefined;
      if (args.element_id && args.element_id.trim()) {
        resolvedSnapElement = this.#inspectSnapshots.resolveElement(
          args.snapshot_id ?? peekedObs?.snapshotId,
          args.element_id,
          nowMs,
          args.display_id ?? peekedObs?.displayId,
        );
      }

      const { display, region: scopedRegion } = this.#resolveScopedContext(
        args.display_id ?? resolvedSnapElement?.snapshot.displayId,
        args.observation_id,
        args.region,
        this.#cachedDisplays,
      );
      const button: "left" | "right" | "middle" =
        args.button === "right" || args.button === "middle" ? args.button : "left";
      const modifiers = normalizeModifiersList(args.modifiers);
      const isBackground = args.background === true;
      const effectiveTargetPid =
        args.target_pid ??
        (resolvedSnapElement && resolvedSnapElement.snapshot.window.pid > 0
          ? resolvedSnapElement.snapshot.window.pid
          : undefined);
      const effectiveWindowId =
        args.window_id ??
        (resolvedSnapElement && resolvedSnapElement.snapshot.window.windowId !== "0"
          ? resolvedSnapElement.snapshot.window.windowId
          : undefined);
      const checkOcclusion =
        args.check_occlusion ?? (!isBackground && (effectiveTargetPid !== undefined || effectiveWindowId !== undefined));

      let startCoordsInput: { normX?: number; normY?: number; x?: number; y?: number };
      if (
        resolvedSnapElement &&
        args.norm_x === undefined &&
        args.norm_y === undefined &&
        args.x === undefined &&
        args.y === undefined
      ) {
        const eb = resolvedSnapElement.element.displayLocalBounds;
        if (eb && eb.width > 0 && eb.height > 0) {
          startCoordsInput = {
            x: eb.x + eb.width * 0.5,
            y: eb.y + eb.height * 0.5,
          };
        } else if (
          resolvedSnapElement.element.normX !== undefined &&
          resolvedSnapElement.element.normY !== undefined
        ) {
          startCoordsInput = {
            normX: resolvedSnapElement.element.normX,
            normY: resolvedSnapElement.element.normY,
          };
        } else {
          throw new Error(
            `Element '${resolvedSnapElement.element.id}' has no screen bounds for mouse '${args.action}'.`,
          );
        }
      } else {
        startCoordsInput = projectRegionCoordinatesToFullDisplay(display, scopedRegion, {
          normX: args.norm_x,
          normY: args.norm_y,
          x: args.x,
          y: args.y,
        });
      }

      const projectedEnd = projectRegionCoordinatesToFullDisplay(display, scopedRegion, {
        normX: args.end_norm_x,
        normY: args.end_norm_y,
        x: args.end_x,
        y: args.end_y,
      });

      const startPoint = resolveDisplayCoordinates(display, startCoordsInput);
      const endPoint = resolveDisplayCoordinates(display, projectedEnd);

      if (args.action === "move" && !startPoint) {
        throw new Error("desktop_mouse action='move' requires (norm_x, norm_y), logical (x, y), or element_id");
      }
      if (args.action === "drag" && (!startPoint || !endPoint)) {
        throw new Error(
          "desktop_mouse action='drag' requires both start ((norm_x, norm_y), (x, y), or element_id) and end ((end_norm_x, end_norm_y) or (end_x, end_y)) coordinates",
        );
      }

      if (args.dry_run) {
        return {
          ok: true,
          mode: "dry_run",
          action: args.action,
          display_id: display.id,
          button,
          ...(isBackground ? { background: true } : {}),
          ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
          ...(resolvedSnapElement
            ? {
                snapshot_id: resolvedSnapElement.snapshot.snapshotId,
                element_id: resolvedSnapElement.element.id,
              }
            : {}),
          ...(args.observation_id ? { observation_id: args.observation_id } : {}),
          ...(scopedRegion ? { region: scopedRegion } : {}),
          ...(modifiers.length > 0 ? { modifiers } : {}),
          ...(startPoint ? { point: startPoint } : {}),
          ...(endPoint ? { end_point: endPoint } : {}),
        };
      }

      // Freefall Background Mode (`Executor.swift` `preferAX = true`): when clicking an inspected element
      // in background mode with left button and no modifiers, attempt native AX press first before PID events.
      if (
        isBackground &&
        resolvedSnapElement &&
        args.action === "click" &&
        button === "left" &&
        modifiers.length === 0 &&
        this.#helper.inspect
      ) {
        try {
          await this.#helper.inspect({
            action: "press",
            windowId: resolvedSnapElement.snapshot.window.windowId,
            pid: resolvedSnapElement.snapshot.window.pid,
            ...(resolvedSnapElement.snapshot.window.appName
              ? { appName: resolvedSnapElement.snapshot.window.appName }
              : {}),
            elementPath: resolvedSnapElement.element.path,
            expectedRole: resolvedSnapElement.element.role,
            ...(resolvedSnapElement.element.title ? { expectedTitle: resolvedSnapElement.element.title } : {}),
            background: true,
          });
          return {
            ok: true,
            action: "click",
            via: "ax-press",
            background: true,
            display_id: display.id,
            button,
            snapshot_id: resolvedSnapElement.snapshot.snapshotId,
            element_id: resolvedSnapElement.element.id,
            ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
            ...(startPoint ? { point: startPoint } : {}),
          };
        } catch {
          // Fall through seamlessly to background PID mouse event injection
        }
      }

      type MouseCoordFields = {
        displayId: string;
        normX?: number;
        normY?: number;
        x?: number;
        y?: number;
        displayX?: number;
        displayY?: number;
        physicalX?: number;
        physicalY?: number;
        scaleFactor?: number;
      };

      const withCoords = (
        pt: ResolvedDesktopCoordinates | undefined,
      ): MouseCoordFields =>
        pt
          ? {
              displayId: display.id,
              normX: pt.normX,
              normY: pt.normY,
              x: pt.globalX,
              y: pt.globalY,
              displayX: pt.displayX,
              displayY: pt.displayY,
              physicalX: pt.physicalX,
              physicalY: pt.physicalY,
              scaleFactor: pt.scaleFactor,
            }
          : { displayId: display.id };

      const modField = modifiers.length > 0 ? { modifiers } : {};
      const routingMeta: {
        background?: boolean;
        preferAx?: boolean;
        targetPid?: number;
        windowId?: string;
        checkOcclusion?: boolean;
      } = {
        ...(isBackground ? { background: true, preferAx: true } : {}),
        ...(effectiveTargetPid !== undefined ? { targetPid: effectiveTargetPid } : {}),
        ...(effectiveWindowId !== undefined ? { windowId: effectiveWindowId } : {}),
        ...(checkOcclusion ? { checkOcclusion: true } : {}),
      };
      const events: DesktopHelperEnrichedInputEvent[] = [];

      if (args.action === "drag") {
        if (args.duration_ms !== undefined || args.steps !== undefined) {
          events.push({
            kind: "mouse",
            action: "drag",
            button,
            ...withCoords(startPoint),
            ...(endPoint
              ? {
                  endNormX: endPoint.normX,
                  endNormY: endPoint.normY,
                  endX: endPoint.globalX,
                  endY: endPoint.globalY,
                  endDisplayId: display.id,
                }
              : {}),
            ...(typeof args.duration_ms === "number" && Number.isFinite(args.duration_ms)
              ? { durationMs: Math.max(24, Math.min(5_000, Math.round(args.duration_ms))) }
              : {}),
            ...(typeof args.steps === "number" && Number.isFinite(args.steps)
              ? { steps: Math.max(4, Math.min(48, Math.round(args.steps))) }
              : {}),
            ...modField,
            ...routingMeta,
          });
        } else {
          events.push(
            { kind: "mouse", action: "move", ...withCoords(startPoint), ...modField, ...routingMeta },
            { kind: "mouse", action: "down", button, ...withCoords(startPoint), ...modField, ...routingMeta },
            { kind: "mouse", action: "move", ...withCoords(endPoint), ...modField, ...routingMeta },
            { kind: "mouse", action: "up", button, ...withCoords(endPoint), ...modField, ...routingMeta },
          );
        }
      } else if (args.action === "scroll") {
        const scrollX = typeof args.scroll_x === "number" && Number.isFinite(args.scroll_x) ? args.scroll_x : 0;
        const scrollY = typeof args.scroll_y === "number" && Number.isFinite(args.scroll_y) ? args.scroll_y : 0;
        if (startPoint && !isBackground) {
          events.push({ kind: "mouse", action: "move", ...withCoords(startPoint), ...modField, ...routingMeta });
        }
        events.push({
          kind: "mouse",
          action: "scroll",
          scrollX,
          scrollY,
          ...withCoords(startPoint),
          ...modField,
          ...routingMeta,
        });
      } else if (args.action === "move") {
        events.push({ kind: "mouse", action: "move", ...withCoords(startPoint), ...modField, ...routingMeta });
      } else {
        events.push({
          kind: "mouse",
          action: args.action,
          button,
          ...withCoords(startPoint),
          ...modField,
          ...routingMeta,
        });
      }

      await this.#helper.sendInput({
        displayId: display.id,
        events,
      });

      return {
        ok: true,
        action: args.action,
        display_id: display.id,
        button,
        ...(isBackground ? { background: true, via: "pid-events" } : {}),
        ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
        ...(resolvedSnapElement
          ? {
              snapshot_id: resolvedSnapElement.snapshot.snapshotId,
              element_id: resolvedSnapElement.element.id,
            }
          : {}),
        ...(args.observation_id ? { observation_id: args.observation_id } : {}),
        ...(modifiers.length > 0 ? { modifiers } : {}),
        ...(startPoint ? { point: startPoint } : {}),
        ...(endPoint ? { end_point: endPoint } : {}),
      };
    });
  }

  async mcpKeyboard(args: DesktopMcpKeyboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      if (!args.dry_run) {
        this.#assertMcpControlAllowed("desktop_keyboard");
      } else {
        this.#assertMcpViewAllowed();
      }

      const events: DesktopHelperEnrichedInputEvent[] = [];
      const isBackground = args.background === true;
      let resolvedSnapElement:
        | ReturnType<DesktopInspectSnapshotStore["resolveElement"]>
        | undefined;
      if (args.element_id && args.element_id.trim()) {
        resolvedSnapElement = this.#inspectSnapshots.resolveElement(
          args.snapshot_id,
          args.element_id,
          this.#now(),
        );
      }

      let effectiveTargetPid =
        args.target_pid ??
        (resolvedSnapElement && resolvedSnapElement.snapshot.window.pid > 0
          ? resolvedSnapElement.snapshot.window.pid
          : undefined);

      const ensureTargetWindowAndFocusIfNeeded = async () => {
        if (args.dry_run) return;
        if (args.target_window && args.target_window.trim()) {
          if (!this.#helper.windows) {
            throw new Error("Target window guard is not supported by the active desktop helper.");
          }
          if (isBackground) {
            if (!effectiveTargetPid) {
              const listed = await this.#helper.windows({ action: "list" });
              const needle = args.target_window.trim().toLowerCase();
              const hit = (listed.windows ?? []).find(
                (w) =>
                  w.title.toLowerCase().includes(needle) ||
                  w.appName.toLowerCase().includes(needle),
              );
              if (!hit) {
                throw new Error(`window_not_found: No visible window matches '${args.target_window}'`);
              }
              effectiveTargetPid = hit.pid;
            }
          } else {
            const activated = await this.#helper.windows({
              action: "activate",
              title: args.target_window.trim(),
            });
            if (!effectiveTargetPid && activated.window?.pid) {
              effectiveTargetPid = activated.window.pid;
            }
          }
        }
        if (resolvedSnapElement) {
          let focusedViaAx = false;
          if (this.#helper.inspect) {
            try {
              await this.#helper.inspect({
                action: "focus",
                windowId: resolvedSnapElement.snapshot.window.windowId,
                pid: resolvedSnapElement.snapshot.window.pid,
                ...(resolvedSnapElement.snapshot.window.appName
                  ? { appName: resolvedSnapElement.snapshot.window.appName }
                  : {}),
                elementPath: resolvedSnapElement.element.path,
                expectedRole: resolvedSnapElement.element.role,
                ...(resolvedSnapElement.element.title
                  ? { expectedTitle: resolvedSnapElement.element.title }
                  : {}),
                background: isBackground,
              });
              focusedViaAx = true;
            } catch {
              focusedViaAx = false;
            }
          }
          if (
            !focusedViaAx &&
            resolvedSnapElement.element.normX !== undefined &&
            resolvedSnapElement.element.normY !== undefined
          ) {
            await this.mcpMouse(
              {
                action: "click",
                display_id: resolvedSnapElement.snapshot.displayId,
                norm_x: resolvedSnapElement.element.normX,
                norm_y: resolvedSnapElement.element.normY,
                background: isBackground,
                ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
              },
              signal,
            );
          }
        }
      };

      const keyRoutingMeta = (): { background?: boolean; targetPid?: number } => ({
        ...(isBackground ? { background: true } : {}),
        ...(effectiveTargetPid !== undefined ? { targetPid: effectiveTargetPid } : {}),
      });

      if (args.action === "type") {
        if (typeof args.text !== "string" || args.text.length === 0) {
          throw new Error("desktop_keyboard action='type' requires a non-empty text string");
        }
        if (args.text.length > 16_384) {
          throw new Error("desktop_keyboard text exceeds 16384 character single-call limit");
        }
        const allowSecure = args.allow_secure_field === true;
        if (resolvedSnapElement?.element.isSecure && !allowSecure) {
          throw new Error(
            "secure_field_refused: Refused to inject plaintext into a focused password/secure text field (set allow_secure_field=true only when explicitly authorized by the user).",
          );
        }
        const chars = [...args.text];
        if (args.dry_run) {
          return {
            ok: true,
            mode: "dry_run",
            action: "type",
            characters: chars.length,
            ...(isBackground ? { background: true } : {}),
            ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
            ...(resolvedSnapElement
              ? {
                  snapshot_id: resolvedSnapElement.snapshot.snapshotId,
                  element_id: resolvedSnapElement.element.id,
                }
              : {}),
            ...(args.target_window ? { target_window: args.target_window } : {}),
          };
        }
        await ensureTargetWindowAndFocusIfNeeded();
        let chunk = "";
        for (const ch of chars) {
          if (chunk.length + ch.length > 4096) {
            events.push({
              kind: "text",
              text: chunk,
              ...(allowSecure ? { allowSecureField: true } : {}),
              ...keyRoutingMeta(),
            });
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        if (chunk.length > 0) {
          events.push({
            kind: "text",
            text: chunk,
            ...(allowSecure ? { allowSecureField: true } : {}),
            ...keyRoutingMeta(),
          });
        }
        await this.#helper.sendInput({ events });
        return {
          ok: true,
          action: "type",
          characters: chars.length,
          ...(isBackground ? { background: true } : {}),
          ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
          ...(resolvedSnapElement
            ? {
                snapshot_id: resolvedSnapElement.snapshot.snapshotId,
                element_id: resolvedSnapElement.element.id,
              }
            : {}),
          ...(args.target_window ? { target_window: args.target_window } : {}),
        };
      }

      if (args.action === "press") {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          throw new Error("desktop_keyboard action='press' requires a non-empty key");
        }
        const modifiers = normalizeModifiersList(args.modifiers);
        const forbiddenReason = checkForbiddenKeyChord({
          key,
          modifiers,
          background: isBackground,
        });
        if (forbiddenReason) {
          throw new Error(forbiddenReason);
        }
        if (args.dry_run) {
          return {
            ok: true,
            mode: "dry_run",
            action: "press",
            key,
            ...(isBackground ? { background: true } : {}),
            ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
            ...(modifiers.length > 0 ? { modifiers } : {}),
            ...(args.target_window ? { target_window: args.target_window } : {}),
          };
        }
        await ensureTargetWindowAndFocusIfNeeded();
        events.push({
          kind: "key",
          action: "press",
          key,
          ...(modifiers.length > 0 ? { modifiers } : {}),
          ...keyRoutingMeta(),
        });
        await this.#helper.sendInput({ events });
        return {
          ok: true,
          action: "press",
          key,
          ...(isBackground ? { background: true } : {}),
          ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
          ...(modifiers.length > 0 ? { modifiers } : {}),
          ...(args.target_window ? { target_window: args.target_window } : {}),
        };
      }

      if (args.action === "hotkey") {
        const rawTokens: string[] = [];
        if (Array.isArray(args.modifiers)) {
          for (const m of args.modifiers) {
            if (typeof m === "string" && m.trim()) rawTokens.push(m.trim());
          }
        }
        if (Array.isArray(args.keys)) {
          for (const k of args.keys) {
            if (typeof k === "string" && k.trim()) rawTokens.push(k.trim());
          }
        }
        if (typeof args.key === "string" && args.key.trim()) {
          rawTokens.push(args.key.trim());
        }
        if (rawTokens.length === 0) {
          throw new Error("desktop_keyboard action='hotkey' requires keys (e.g. ['cmd', 'c']) or key + modifiers");
        }

        const modifiersSet = new Set<CanonicalModifier>();
        const nonModifiers: string[] = [];
        for (const token of rawTokens) {
          const mod = normalizeModifierToken(token);
          if (mod) {
            modifiersSet.add(mod);
          } else {
            nonModifiers.push(token);
          }
        }
        if (nonModifiers.length === 0) {
          throw new Error("desktop_keyboard action='hotkey' requires a primary non-modifier key (e.g. ['cmd', 'c'])");
        }
        if (nonModifiers.length > 1) {
          throw new Error(`desktop_keyboard action='hotkey' accepts one primary key, got: ${nonModifiers.join(", ")}`);
        }
        const primaryKey = nonModifiers[0]!;
        const modifiers = [...modifiersSet];
        const forbiddenReason = checkForbiddenKeyChord({
          key: primaryKey,
          modifiers,
          background: isBackground,
        });
        if (forbiddenReason) {
          throw new Error(forbiddenReason);
        }
        if (args.dry_run) {
          return {
            ok: true,
            mode: "dry_run",
            action: "hotkey",
            key: primaryKey,
            modifiers,
            ...(isBackground ? { background: true } : {}),
            ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
            ...(args.target_window ? { target_window: args.target_window } : {}),
          };
        }
        await ensureTargetWindowAndFocusIfNeeded();
        events.push({
          kind: "key",
          action: "press",
          key: primaryKey,
          ...(modifiers.length > 0 ? { modifiers } : {}),
          ...keyRoutingMeta(),
        });
        await this.#helper.sendInput({ events });
        return {
          ok: true,
          action: "hotkey",
          key: primaryKey,
          modifiers,
          ...(isBackground ? { background: true } : {}),
          ...(effectiveTargetPid ? { target_pid: effectiveTargetPid } : {}),
          ...(args.target_window ? { target_window: args.target_window } : {}),
        };
      }

      throw new Error(`Unsupported keyboard action: ${String(args.action)}`);
    });
  }

  async mcpClipboard(args: DesktopMcpClipboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      if (args.action === "read") {
        this.#assertMcpViewAllowed();
        const res = await this.#helper.clipboard({ action: "read" });
        return {
          ok: true,
          action: "read",
          text: res.text ?? "",
        };
      }
      if (args.action === "write") {
        this.#assertMcpControlAllowed("desktop_clipboard write");
        if (typeof args.text !== "string") {
          throw new Error("desktop_clipboard action='write' requires a text string");
        }
        await this.#helper.clipboard({ action: "write", text: args.text });
        return {
          ok: true,
          action: "write",
          bytes: Buffer.byteLength(args.text, "utf8"),
        };
      }
      throw new Error(`Unsupported clipboard action: ${String(args.action)}`);
    });
  }

  // ── Skydive-Inspired Extended Desktop MCP Primitives (ADR-0123) ──

  async mcpWindows(args: DesktopMcpWindowsArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      const action = args.action ?? "list";
      if (action === "list") {
        this.#assertMcpViewAllowed();
      } else {
        this.#assertMcpControlAllowed(`desktop_windows ${action}`);
      }
      if (!this.#helper.windows) {
        throw new Error("desktop_windows is not supported by the active desktop helper.");
      }
      if (action === "open_url") {
        const url = typeof args.url === "string" ? args.url.trim() : "";
        if (!/^https?:\/\//i.test(url)) {
          throw new Error("desktop_windows action='open_url' requires an http:// or https:// URL");
        }
      }
      if (action === "launch_app" && (!args.app || !args.app.trim())) {
        throw new Error("desktop_windows action='launch_app' requires a non-empty app name or path");
      }

      let beforeWindowIds: Set<string> | undefined;
      if (action === "launch_app" && args.wait_for_window !== false) {
        try {
          const before = await this.#helper.windows({ action: "list" });
          beforeWindowIds = new Set((before.windows ?? []).map((w) => w.windowId));
        } catch {
          // Best-effort pre-launch window snapshot
        }
      }

      const res = await this.#helper.windows({
        action,
        ...(args.window_id !== undefined ? { windowId: args.window_id } : {}),
        ...(args.pid !== undefined ? { pid: args.pid } : {}),
        ...(args.app_name !== undefined ? { appName: args.app_name } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.include_minimized !== undefined ? { includeMinimized: args.include_minimized } : {}),
        ...(args.bounds !== undefined ? { bounds: args.bounds } : {}),
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(args.app !== undefined ? { app: args.app } : {}),
        ...(args.background !== undefined ? { background: args.background } : {}),
      });

      let resolvedWindow = res.window;
      if (action === "launch_app" && !resolvedWindow && args.wait_for_window !== false && beforeWindowIds) {
        const rawStem = (args.app ?? "")
          .trim()
          .replace(/^.*[/\\]/, "")
          .replace(/\.(?:exe|app|lnk|cmd|bat)$/i, "")
          .toLowerCase();
        const deadline = Date.now() + 1_500;
        let reusedMatch: DesktopHelperWindowInfo | undefined;
        while (true) {
          signal?.throwIfAborted();
          try {
            const after = await this.#helper.windows({ action: "list" });
            const list = after.windows ?? [];
            const newlyCreated = list.find((w) => !w.isMinimized && !beforeWindowIds.has(w.windowId));
            if (newlyCreated) {
              resolvedWindow = newlyCreated;
              break;
            }
            if (rawStem.length >= 2) {
              const hit = list.find(
                (w) =>
                  !w.isMinimized &&
                  (w.appName.toLowerCase().includes(rawStem) || w.title.toLowerCase().includes(rawStem)),
              );
              if (hit) {
                reusedMatch = hit;
                if (hit.isFocused || args.background) {
                  resolvedWindow = hit;
                  break;
                }
              }
            }
          } catch {
            break;
          }
          if (Date.now() >= deadline) {
            resolvedWindow = reusedMatch;
            break;
          }
          await new Promise<void>((r) => setTimeout(r, 110));
        }
      }

      return {
        ok: true,
        action,
        ...(args.background ? { background: true } : {}),
        ...(res.windows ? { count: res.windows.length, windows: res.windows } : {}),
        ...(resolvedWindow ? { window: resolvedWindow } : {}),
        ...(res.appliedBounds ? { applied_bounds: res.appliedBounds } : {}),
        ...(res.url ? { url: res.url } : {}),
        ...(res.app ? { app: res.app } : {}),
      };
    });
  }

  async mcpInspect(args: DesktopMcpInspectArgs = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      const action = args.action ?? "tree";
      if (action === "tree") {
        this.#assertMcpViewAllowed();
      } else {
        this.#assertMcpControlAllowed(`desktop_inspect ${action}`);
      }
      if (!this.#helper.inspect) {
        throw new Error("desktop_inspect is not supported by the active desktop helper.");
      }

      if (action === "tree") {
        const primaryDisplay = await this.#requireDisplayForMcp(undefined);
        const res = await this.#helper.inspect({
          action: "tree",
          ...(args.window_id !== undefined ? { windowId: args.window_id } : {}),
          ...(args.pid !== undefined ? { pid: args.pid } : {}),
          ...(args.app_name !== undefined ? { appName: args.app_name } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.max_depth !== undefined ? { maxDepth: args.max_depth } : {}),
          ...(args.max_nodes !== undefined ? { maxNodes: args.max_nodes } : {}),
          ...(args.query !== undefined ? { query: args.query } : {}),
        });
        const win: DesktopHelperWindowInfo = res.window ?? {
          windowId: "0",
          pid: args.pid ?? 0,
          appName: args.app_name ?? "",
          title: args.title ?? "",
          bounds: { x: 0, y: 0, width: primaryDisplay.width, height: primaryDisplay.height },
          isFocused: true,
          isMinimized: false,
        };
        const targetDisplay = win.displayId
          ? (this.#cachedDisplays.find((d) => d.id === win.displayId) ?? primaryDisplay)
          : primaryDisplay;
        const snapshot = this.#inspectSnapshots.issue(
          {
            display: targetDisplay,
            window: win,
            dialogScoped: res.dialogScoped === true,
            truncated: res.truncated === true,
            rawNodes: res.nodes ?? [],
          },
          this.#now(),
        );
        const formatted = formatFreefallElementTable(snapshot, {
          display: targetDisplay,
          limit: Math.max(1, Math.min(250, snapshot.elements.length || 80)),
        });
        return {
          ok: true,
          snapshot_id: snapshot.snapshotId,
          display_id: snapshot.displayId,
          window: snapshot.window,
          dialog_scoped: snapshot.dialogScoped,
          truncated: snapshot.truncated,
          element_count: snapshot.elements.length,
          element_table: formatted.lines,
          elements: snapshot.elements,
          usage: `Pass snapshot_id="${snapshot.snapshotId}" and element_id (e.g. "#e1") to desktop_batch(commands=['click #e1', 'set #e2 "text"']), desktop_inspect (action='press' | 'focus' | 'set_value'), or desktop_annotate.`,
        };
      }

      if (!args.element_id) {
        throw new Error(`desktop_inspect action='${action}' requires element_id (e.g. 'e1' or '#e1')`);
      }
      if (action === "set_value" && typeof args.value !== "string") {
        throw new Error("desktop_inspect action='set_value' requires a string value");
      }
      const { snapshot, element } = this.#inspectSnapshots.resolveElement(
        args.snapshot_id,
        args.element_id,
        this.#now(),
      );
      if (action === "set_value" && element.isSecure) {
        throw new Error("Refusing to set_value on a secure password field.");
      }

      try {
        const res = await this.#helper.inspect({
          action,
          windowId: snapshot.window.windowId,
          pid: snapshot.window.pid,
          ...(snapshot.window.appName ? { appName: snapshot.window.appName } : {}),
          elementPath: element.path,
          expectedRole: element.role,
          ...(element.title ? { expectedTitle: element.title } : {}),
          ...(action === "set_value" && args.value !== undefined ? { value: args.value } : {}),
          ...(args.background !== undefined ? { background: args.background } : {}),
        });
        return {
          ok: true,
          action,
          ...(args.background ? { background: true } : {}),
          snapshot_id: snapshot.snapshotId,
          element_id: element.id,
          ...(snapshot.window.pid > 0 ? { target_pid: snapshot.window.pid } : {}),
          role: res.role ?? element.role,
          title: res.title ?? element.title,
        };
      } catch (err) {
        if (
          action === "press" &&
          args.fallback_click &&
          element.normX !== undefined &&
          element.normY !== undefined
        ) {
          await this.mcpMouse(
            {
              action: "click",
              display_id: snapshot.displayId,
              norm_x: element.normX,
              norm_y: element.normY,
              ...(args.background ? { background: true } : {}),
              ...(snapshot.window.pid > 0 ? { target_pid: snapshot.window.pid } : {}),
              ...(snapshot.window.windowId !== "0" ? { window_id: snapshot.window.windowId } : {}),
            },
            signal,
          );
          return {
            ok: true,
            action: "press",
            method: "fallback_coordinate_click",
            ...(args.background ? { background: true } : {}),
            snapshot_id: snapshot.snapshotId,
            element_id: element.id,
            ...(snapshot.window.pid > 0 ? { target_pid: snapshot.window.pid } : {}),
            norm_x: element.normX,
            norm_y: element.normY,
          };
        }
        throw err;
      }
    });
  }

  async mcpAnnotate(args: DesktopMcpAnnotateArgs = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      // Allowed in BOTH view_only (Skydive Visual Tutor / Guide mode) and full_control!
      this.#assertMcpViewAllowed();
      if (!this.#helper.annotate) {
        throw new Error("desktop_annotate is not supported by the active desktop helper.");
      }

      await this.#requireDisplayForMcp(undefined);
      const { display, region: scopedRegion } = this.#resolveScopedContext(
        args.display_id,
        args.observation_id,
        args.region,
        this.#cachedDisplays,
      );

      const rawShapes = args.shapes ?? [];
      if (args.clear || rawShapes.length === 0) {
        const cleared = await this.#helper.annotate({
          displayId: display.id,
          clear: true,
          shapes: [],
        });
        return {
          ok: true,
          display_id: cleared.displayId,
          cleared: true,
          shapes_count: 0,
          capture_excluded: cleared.captureExcluded,
        };
      }

      const resolvedShapes: DesktopHelperAnnotateShape[] = [];
      for (const s of rawShapes.slice(0, 24)) {
        if (s.element_id) {
          const { element } = this.#inspectSnapshots.resolveElement(
            s.snapshot_id,
            s.element_id,
            this.#now(),
            display.id,
          );
          const b = element.displayLocalBounds;
          if (!b) {
            throw new Error(`Element '${s.element_id}' has no screen bounds to annotate.`);
          }
          if (s.kind === "box") {
            resolvedShapes.push({
              kind: "box",
              x: b.x,
              y: b.y,
              width: b.width,
              height: b.height,
              ...(s.color ? { color: s.color } : {}),
              ...(s.label ? { label: s.label } : {}),
            });
          } else {
            const cx = b.x + b.width * 0.5;
            const cy = b.y + b.height * 0.5;
            resolvedShapes.push({
              kind: s.kind === "label" ? "label" : "circle",
              x: cx,
              y: cy,
              radius: s.radius ?? Math.max(18, Math.min(96, Math.max(b.width, b.height) * 0.55)),
              ...(s.color ? { color: s.color } : {}),
              ...(s.label ? { label: s.label } : {}),
            });
          }
          continue;
        }

        const projStart = projectRegionCoordinatesToFullDisplay(display, scopedRegion, {
          normX: s.norm_x,
          normY: s.norm_y,
          x: s.x,
          y: s.y,
        });
        const pt = resolveDisplayCoordinates(display, projStart);
        if (!pt) {
          throw new Error(`Annotation shape '${s.kind}' requires (norm_x, norm_y), logical (x, y), or (snapshot_id, element_id)`);
        }

        const activeReg = scopedRegion ? normalizeRegionToDisplayLocal(scopedRegion, display) : undefined;
        const baseW = activeReg ? activeReg.width : display.width;
        const baseH = activeReg ? activeReg.height : display.height;
        const width = s.width !== undefined
          ? s.width
          : s.norm_width !== undefined
            ? (s.norm_width / 1000) * baseW
            : 96;
        const height = s.height !== undefined
          ? s.height
          : s.norm_height !== undefined
            ? (s.norm_height / 1000) * baseH
            : 48;

        let toX = pt.displayX + 48;
        let toY = pt.displayY + 48;
        if (s.kind === "arrow") {
          const projEnd = projectRegionCoordinatesToFullDisplay(display, scopedRegion, {
            normX: s.end_norm_x,
            normY: s.end_norm_y,
            x: s.end_x,
            y: s.end_y,
          });
          const endPt = resolveDisplayCoordinates(display, projEnd);
          if (!endPt) {
            throw new Error("Annotation shape 'arrow' requires end coordinates (end_norm_x/end_norm_y or end_x/end_y)");
          }
          toX = endPt.displayX;
          toY = endPt.displayY;
        }

        resolvedShapes.push({
          kind: s.kind,
          x: pt.displayX,
          y: pt.displayY,
          width,
          height,
          radius: s.radius ?? 28,
          toX,
          toY,
          ...(s.color ? { color: s.color } : {}),
          ...(s.label ? { label: s.label } : {}),
        });
      }

      const ttlMs = typeof args.ttl_ms === "number" && Number.isFinite(args.ttl_ms)
        ? Math.max(250, Math.min(30_000, Math.round(args.ttl_ms)))
        : 4_000;
      const out = await this.#helper.annotate({
        displayId: display.id,
        clear: false,
        ttlMs,
        shapes: resolvedShapes,
      });
      return {
        ok: out.ok,
        display_id: out.displayId,
        shapes_count: out.shapesCount,
        cleared: out.cleared,
        ttl_ms: out.ttlMs,
        capture_excluded: out.captureExcluded,
      };
    });
  }

  async mcpWait(args: DesktopMcpWaitArgs, signal?: AbortSignal): Promise<DesktopMcpWaitOutput> {
    return this.#withMcpActivity(async () => {
      this.#assertMcpViewAllowed();
      const { signal: opSignal, release } = this.#stopController.register(signal);
      try {
        opSignal.throwIfAborted();
        const explicitDelayMs =
          typeof args.duration_ms === "number" && Number.isFinite(args.duration_ms)
            ? args.duration_ms
            : typeof args.seconds === "number" && Number.isFinite(args.seconds)
              ? args.seconds * 1_000
              : undefined;
        const effectiveCondition: NonNullable<DesktopMcpWaitArgs["condition"]> =
          args.condition ??
          (explicitDelayMs !== undefined ? "delay" : args.text || args.role ? "ui_present" : "stable");

        const timeoutMs = Math.max(0, Math.min(25_000, Math.round(args.timeout_ms ?? explicitDelayMs ?? 4_000)));
        const stableMs = Math.max(80, Math.min(5_000, Math.round(args.stable_ms ?? 350)));
        const pollMs = Math.max(40, Math.min(1_000, Math.round(args.poll_ms ?? 140)));
        const startedAt = this.#now();

        await this.#requireDisplayForMcp(undefined);
        const { display, region: scopedRegion } = this.#resolveScopedContext(
          args.display_id,
          args.observation_id,
          args.region,
          this.#cachedDisplays,
        );

        const sleepAbortable = (ms: number) =>
          new Promise<void>((resolveSleep, rejectSleep) => {
            if (opSignal.aborted) {
              rejectSleep(opSignal.reason ?? new Error("Aborted"));
              return;
            }
            const timer = setTimeout(() => {
              opSignal.removeEventListener("abort", onAbort);
              resolveSleep();
            }, ms);
            const onAbort = () => {
              clearTimeout(timer);
              rejectSleep(opSignal.reason ?? new Error("Aborted"));
            };
            opSignal.addEventListener("abort", onAbort, { once: true });
          });

        if (effectiveCondition === "delay") {
          const delayMs = Math.max(0, Math.min(25_000, Math.round(explicitDelayMs ?? args.timeout_ms ?? 500)));
          if (delayMs > 0) {
            await sleepAbortable(delayMs);
          }
          const elapsedMs = Math.max(0, this.#now() - startedAt);
          if (args.include_screenshot) {
            const shot = await this.mcpScreenshot(
              {
                display_id: display.id,
                ...(scopedRegion ? { region: scopedRegion } : {}),
              },
              opSignal,
            );
            return {
              matched: true,
              timedOut: false,
              elapsedMs,
              condition: "delay",
              imageBase64: shot.imageBase64,
              mimeType: shot.mimeType,
              metadata: {
                ...shot.metadata,
                ok: true,
                condition: "delay",
                matched: true,
                timed_out: false,
                elapsed_ms: elapsedMs,
              },
            };
          }
          return {
            matched: true,
            timedOut: false,
            elapsedMs,
            condition: "delay",
            metadata: {
              ok: true,
              condition: "delay",
              matched: true,
              timed_out: false,
              elapsed_ms: elapsedMs,
            },
          };
        }

        if (effectiveCondition === "ui_present" || effectiveCondition === "ui_absent") {
          const needleText = (args.text ?? "").trim().toLowerCase();
          const needleRole = (args.role ?? "").trim().toLowerCase();
          if (!needleText && !needleRole) {
            throw new Error(`desktop_wait condition='${effectiveCondition}' requires text and/or role`);
          }
          if (!this.#helper.inspect && !this.#helper.windows) {
            throw new Error("desktop_wait UI condition requires helper inspect or windows support.");
          }

          let matched = false;
          let matchedSummary: Record<string, unknown> | undefined;
          while (true) {
            opSignal.throwIfAborted();
            let foundNow = false;
            if (this.#helper.inspect) {
              try {
                const tree = await this.#helper.inspect({
                  action: "tree",
                  ...(args.pid !== undefined ? { pid: args.pid } : {}),
                  ...(args.app_name !== undefined ? { appName: args.app_name } : {}),
                  ...(needleText ? { query: needleText } : {}),
                  maxNodes: 150,
                });
                const hit = (tree.nodes ?? []).find((n) => {
                  const roleOk = !needleRole || n.role.toLowerCase().includes(needleRole);
                  const textOk =
                    !needleText ||
                    n.title.toLowerCase().includes(needleText) ||
                    (n.value ?? "").toLowerCase().includes(needleText) ||
                    (n.description ?? "").toLowerCase().includes(needleText);
                  return roleOk && textOk;
                });
                if (hit) {
                  foundNow = true;
                  matchedSummary = { role: hit.role, title: hit.title, path: hit.path };
                }
              } catch {
                // Window may not exist yet while waiting for ui_present
              }
            }
            if (!foundNow && this.#helper.windows && needleText) {
              const wins = await this.#helper.windows({ action: "list" });
              const winHit = (wins.windows ?? []).find(
                (w) =>
                  w.title.toLowerCase().includes(needleText) ||
                  w.appName.toLowerCase().includes(needleText),
              );
              if (winHit && (!needleRole || needleRole === "window")) {
                foundNow = true;
                matchedSummary = { window_id: winHit.windowId, title: winHit.title, app_name: winHit.appName };
              }
            }

            if ((effectiveCondition === "ui_present" && foundNow) || (effectiveCondition === "ui_absent" && !foundNow)) {
              matched = true;
              break;
            }
            if (this.#now() - startedAt >= timeoutMs) {
              break;
            }
            await sleepAbortable(pollMs);
          }

          const elapsedMs = Math.max(0, this.#now() - startedAt);
          if (args.include_screenshot) {
            const shot = await this.mcpScreenshot(
              {
                display_id: display.id,
                ...(scopedRegion ? { region: scopedRegion } : {}),
              },
              opSignal,
            );
            return {
              matched,
              timedOut: !matched,
              elapsedMs,
              condition: effectiveCondition,
              imageBase64: shot.imageBase64,
              mimeType: shot.mimeType,
              metadata: {
                ...shot.metadata,
                wait_matched: matched,
                wait_timed_out: !matched,
                elapsed_ms: elapsedMs,
                ...(matchedSummary ? { matched_element: matchedSummary } : {}),
              },
            };
          }
          return {
            matched,
            timedOut: !matched,
            elapsedMs,
            condition: effectiveCondition,
            metadata: {
              ok: true,
              condition: effectiveCondition,
              matched,
              timed_out: !matched,
              elapsed_ms: elapsedMs,
              ...(matchedSummary ? { matched_element: matchedSummary } : {}),
            },
          };
        }

        // Visual pixel hash condition: 'changed' | 'stable'
        const captureQuickFrame = async () => {
          const raw = await this.#helper.screenshot({
            displayId: display.id,
            ...(scopedRegion ? { region: scopedRegion } : {}),
            maxDimension: DEFAULT_DESKTOP_MCP_MAX_DIMENSION,
            format: "jpeg",
            quality: 80,
          });
          const buf = Buffer.from(raw.dataBase64, "base64");
          const hash = raw.frameHash ?? computeImageFallbackHash(buf);
          return { raw, buf, hash };
        };

        const baselineObs = args.observation_id
          ? this.#observations.peek(args.observation_id, startedAt)
          : undefined;
        let baselineHash = baselineObs?.frameHash;
        let latestCapture = await captureQuickFrame();
        if (!baselineHash) {
          baselineHash = latestCapture.hash;
        }

        let matched = false;
        let stableSinceMs = this.#now();
        let prevHash = latestCapture.hash;

        while (true) {
          opSignal.throwIfAborted();
          if (effectiveCondition === "changed") {
            if (latestCapture.hash !== baselineHash) {
              matched = true;
              break;
            }
          } else {
            // 'stable'
            const now = this.#now();
            if (latestCapture.hash !== prevHash) {
              prevHash = latestCapture.hash;
              stableSinceMs = now;
            } else if (now - stableSinceMs >= stableMs) {
              matched = true;
              break;
            }
          }

          if (this.#now() - startedAt >= timeoutMs) {
            break;
          }
          await sleepAbortable(pollMs);
          latestCapture = await captureQuickFrame();
        }

        const elapsedMs = Math.max(0, this.#now() - startedAt);
        const includeShot = args.include_screenshot !== false;
        if (!includeShot) {
          return {
            matched,
            timedOut: !matched,
            elapsedMs,
            condition: effectiveCondition,
            metadata: {
              ok: true,
              condition: effectiveCondition,
              matched,
              timed_out: !matched,
              elapsed_ms: elapsedMs,
              frame_hash: latestCapture.hash,
            },
          };
        }

        const finalShot = await this.mcpScreenshot(
          {
            display_id: display.id,
            ...(scopedRegion ? { region: scopedRegion } : {}),
          },
          opSignal,
        );
        return {
          matched,
          timedOut: !matched,
          elapsedMs,
          condition: effectiveCondition,
          imageBase64: finalShot.imageBase64,
          mimeType: finalShot.mimeType,
          metadata: {
            ...finalShot.metadata,
            wait_condition: effectiveCondition,
            wait_matched: matched,
            wait_timed_out: !matched,
            elapsed_ms: elapsedMs,
          },
        };
      } finally {
        release();
      }
    });
  }

  async mcpBatch(args: DesktopMcpBatchArgs, signal?: AbortSignal): Promise<DesktopMcpBatchOutput> {
    return this.#withMcpActivity(async () => {
      const effectiveMode: DesktopExecutionMode =
        args.dry_run === true
          ? "dry_run"
          : (args.mode ?? (args.background === true ? "background" : "drive"));
      const dryRun = effectiveMode === "dry_run";
      const isBackground = effectiveMode === "background";
      const isGuide = effectiveMode === "guide";

      const defaultDisp = this.#pickDisplay(args.display_id);
      const parsedCommands =
        Array.isArray(args.commands) && args.commands.length > 0
          ? parseFreefallCommands(args.commands, {
              displayHeight: defaultDisp?.height,
              defaultSnapshotId: args.snapshot_id,
            })
          : [];
      const rawSteps = Array.isArray(args.steps) ? args.steps : [];
      const steps: DesktopMcpBatchStep[] = [...rawSteps, ...parsedCommands];

      if (steps.length === 0 || steps.length > 24) {
        throw new Error(
          "desktop_batch requires between 1 and 24 total steps across steps[] and/or commands[]",
        );
      }

      if (isGuide) {
        this.#assertMcpViewAllowed();
        const nonGuideIdx = steps.findIndex((s) => s.type !== "annotate" && s.type !== "wait");
        if (nonGuideIdx !== -1) {
          throw new Error(
            `Step ${nonGuideIdx + 1}: Guide mode only permits visual annotations ('point'/'circle'/'box'/'annotate') and 'wait' steps; mutating input is refused.`,
          );
        }
      } else if (dryRun) {
        this.#assertMcpViewAllowed();
      } else {
        const hasMutating = steps.some((s) => s.type !== "annotate" && s.type !== "wait");
        if (hasMutating) {
          this.#assertMcpControlAllowed("desktop_batch");
        } else {
          this.#assertMcpViewAllowed();
        }
      }

      // Upfront validation of every step before injecting any OS input (munim-computer-use / Freefall rule)
      for (let i = 0; i < steps.length; i += 1) {
        const st = steps[i]!;
        if (!st || typeof st !== "object" || typeof st.type !== "string") {
          throw new Error(`Step ${i + 1}: invalid step object`);
        }
        if (st.type === "wait") {
          if (typeof st.wait_ms !== "number" || !Number.isFinite(st.wait_ms) || st.wait_ms < 0 || st.wait_ms > 10_000) {
            throw new Error(`Step ${i + 1}: wait_ms must be between 0 and 10000`);
          }
        } else if (st.type === "mouse") {
          if (!st.action) throw new Error(`Step ${i + 1}: mouse step requires action`);
        } else if (st.type === "keyboard") {
          if (!st.action) throw new Error(`Step ${i + 1}: keyboard step requires action`);
        } else if (st.type === "window") {
          if (!st.action) throw new Error(`Step ${i + 1}: window step requires action`);
        } else if (st.type === "inspect_action") {
          if (!st.element_id) {
            throw new Error(`Step ${i + 1}: inspect_action requires element_id (e.g. 'e1')`);
          }
        } else if (st.type !== "annotate") {
          throw new Error(`Step ${i + 1}: unsupported step type '${String((st as { type?: unknown }).type)}'`);
        }
      }

      const { signal: opSignal, release } = this.#stopController.register(signal);
      try {
        const intervalMs = Math.max(0, Math.min(1_000, Math.round(args.interval_ms ?? 80)));
        // Freefall Background Mode lets the user keep moving their physical mouse in other apps without aborting
        const respectHuman = isBackground
          ? args.respect_human_input === true
          : args.respect_human_input !== false;
        const stepResults: Array<Record<string, unknown>> = [];
        let completedSteps = 0;
        let stoppedReason: string | undefined;
        let activeTargetPid: number | undefined = args.target_pid;

        const sleepAbortable = (ms: number) =>
          new Promise<void>((resolveSleep, rejectSleep) => {
            if (ms <= 0) {
              resolveSleep();
              return;
            }
            if (opSignal.aborted) {
              rejectSleep(opSignal.reason ?? new Error("Aborted"));
              return;
            }
            const timer = setTimeout(() => {
              opSignal.removeEventListener("abort", onAbort);
              resolveSleep();
            }, ms);
            const onAbort = () => {
              clearTimeout(timer);
              rejectSleep(opSignal.reason ?? new Error("Aborted"));
            };
            opSignal.addEventListener("abort", onAbort, { once: true });
          });

        for (let i = 0; i < steps.length; i += 1) {
          if (opSignal.aborted) {
            stoppedReason = "preempted_by_stop";
            await this.#helper.releaseInputs?.({ clearAnnotations: false }).catch(() => {});
            break;
          }

          if (!dryRun && respectHuman && i > 0) {
            const probed = await this.#helper.probe();
            if (
              typeof probed.lastPhysicalInputAgeMs === "number" &&
              probed.lastPhysicalInputAgeMs < DEFAULT_HUMAN_TAKEOVER_IDLE_THRESHOLD_MS
            ) {
              stoppedReason = "human_input_takeover";
              await this.#helper.releaseInputs?.({ clearAnnotations: false }).catch(() => {});
              break;
            }
          }

          const st = steps[i]!;
          const t0 = this.#now();
          try {
            let res: Record<string, unknown>;
            if (st.type === "mouse") {
              const { type: _omit, ...mouseRest } = st;
              void _omit;
              const mouseDisplayId = st.display_id ?? args.display_id;
              const mouseObsId = st.observation_id ?? args.observation_id;
              const mouseRegion = st.region ?? args.region;
              const mouseSnapId = st.snapshot_id ?? args.snapshot_id;
              const stepBg = st.background ?? isBackground;
              const stepPid = st.target_pid ?? (stepBg ? activeTargetPid : undefined);
              res = await this.mcpMouse(
                {
                  ...mouseRest,
                  ...(mouseDisplayId !== undefined ? { display_id: mouseDisplayId } : {}),
                  ...(mouseObsId !== undefined ? { observation_id: mouseObsId } : {}),
                  ...(mouseRegion !== undefined ? { region: mouseRegion } : {}),
                  ...(mouseSnapId !== undefined ? { snapshot_id: mouseSnapId } : {}),
                  ...(stepBg ? { background: true } : {}),
                  ...(stepPid !== undefined ? { target_pid: stepPid } : {}),
                  dry_run: dryRun,
                },
                opSignal,
              );
              if (typeof res.target_pid === "number" && res.target_pid > 0) {
                activeTargetPid = res.target_pid;
              }
            } else if (st.type === "keyboard") {
              const { type: _omit, ...keyRest } = st;
              void _omit;
              const keySnapId = st.snapshot_id ?? args.snapshot_id;
              const stepBg = st.background ?? isBackground;
              const stepPid = st.target_pid ?? (stepBg ? activeTargetPid : undefined);
              res = await this.mcpKeyboard(
                {
                  ...keyRest,
                  ...(keySnapId !== undefined ? { snapshot_id: keySnapId } : {}),
                  ...(stepBg ? { background: true } : {}),
                  ...(stepPid !== undefined ? { target_pid: stepPid } : {}),
                  dry_run: dryRun,
                },
                opSignal,
              );
              if (typeof res.target_pid === "number" && res.target_pid > 0) {
                activeTargetPid = res.target_pid;
              }
            } else if (st.type === "window") {
              const { type: _omit, ...winRest } = st;
              void _omit;
              const stepBg = st.background ?? isBackground;
              if (dryRun) {
                res = { ok: true, mode: "dry_run", type: "window", action: st.action, ...(stepBg ? { background: true } : {}) };
              } else if (stepBg && st.action === "activate" && this.#helper.windows) {
                // In background mode, resolve target PID without pulling the window in front of the user!
                const listed = await this.#helper.windows({ action: "list", includeMinimized: true });
                const needle = (st.app_name ?? st.title ?? "").trim().toLowerCase();
                const hit = (listed.windows ?? []).find(
                  (w) =>
                    (st.window_id && w.windowId === st.window_id) ||
                    (st.pid && w.pid === st.pid) ||
                    (needle && (w.appName.toLowerCase().includes(needle) || w.title.toLowerCase().includes(needle))),
                );
                if (!hit) {
                  throw new Error(`window_not_found: No window matches '${st.app_name ?? st.title ?? st.window_id ?? ""}'`);
                }
                activeTargetPid = hit.pid;
                res = { ok: true, action: "activate", mode: "background_target_bound", background: true, window: hit };
              } else {
                res = await this.mcpWindows({ ...winRest, ...(stepBg ? { background: true } : {}) }, opSignal);
                const winObj = res.window as DesktopHelperWindowInfo | undefined;
                if (winObj?.pid) {
                  activeTargetPid = winObj.pid;
                }
              }
            } else if (st.type === "inspect_action") {
              const { type: _omit, ...inspRest } = st;
              void _omit;
              const inspSnapId = st.snapshot_id ?? args.snapshot_id;
              const stepBg = st.background ?? isBackground;
              res = dryRun
                ? {
                    ok: true,
                    mode: "dry_run",
                    type: "inspect_action",
                    action: st.action,
                    element_id: st.element_id,
                    ...(stepBg ? { background: true } : {}),
                  }
                : await this.mcpInspect(
                    {
                      ...inspRest,
                      ...(inspSnapId !== undefined ? { snapshot_id: inspSnapId } : {}),
                      ...(stepBg ? { background: true } : {}),
                    },
                    opSignal,
                  );
              if (typeof res.target_pid === "number" && res.target_pid > 0) {
                activeTargetPid = res.target_pid;
              }
            } else if (st.type === "annotate") {
              const { type: _omit, ...annRest } = st;
              void _omit;
              const annDisplayId = st.display_id ?? args.display_id;
              res = dryRun
                ? { ok: true, mode: "dry_run", type: "annotate", shapes_count: st.shapes?.length ?? 0 }
                : await this.mcpAnnotate(
                    {
                      ...annRest,
                      ...(annDisplayId !== undefined ? { display_id: annDisplayId } : {}),
                      ...(args.observation_id !== undefined ? { observation_id: args.observation_id } : {}),
                      ...(args.region !== undefined ? { region: args.region } : {}),
                    },
                    opSignal,
                  );
            } else {
              if (!dryRun) {
                await sleepAbortable(st.wait_ms);
              }
              res = { ok: true, action: "wait", wait_ms: st.wait_ms };
            }

            completedSteps += 1;
            stepResults.push({
              step: i + 1,
              type: st.type,
              ok: true,
              elapsed_ms: Math.max(0, this.#now() - t0),
              result: res,
            });
          } catch (err) {
            stoppedReason = err instanceof Error ? err.message : String(err);
            stepResults.push({
              step: i + 1,
              type: st.type,
              ok: false,
              elapsed_ms: Math.max(0, this.#now() - t0),
              error: stoppedReason,
            });
            if (!dryRun) {
              await this.#helper.releaseInputs?.({ clearAnnotations: false }).catch(() => {});
            }
            break;
          }

          if (!dryRun && i + 1 < steps.length && intervalMs > 0 && st.type !== "wait") {
            await sleepAbortable(intervalMs);
          }
        }

        const allOk = completedSteps === steps.length && !stoppedReason;

        if (!dryRun && (args.wait_after || args.observe_after)) {
          if (args.wait_after) {
            const waited = await this.mcpWait(
              {
                condition: args.wait_after.condition,
                ...(args.display_id !== undefined ? { display_id: args.display_id } : {}),
                ...(args.observation_id !== undefined ? { observation_id: args.observation_id } : {}),
                ...(args.region !== undefined ? { region: args.region } : {}),
                ...(activeTargetPid !== undefined ? { pid: activeTargetPid } : {}),
                timeout_ms: args.wait_after.timeout_ms ?? 1_500,
                stable_ms: args.wait_after.stable_ms ?? 250,
                ...(args.wait_after.text !== undefined ? { text: args.wait_after.text } : {}),
                ...(args.wait_after.role !== undefined ? { role: args.wait_after.role } : {}),
                include_screenshot: args.observe_after !== false,
              },
              opSignal,
            );
            return {
              ok: allOk,
              dryRun: false,
              completedSteps,
              totalSteps: steps.length,
              ...(stoppedReason ? { stoppedReason } : {}),
              ...(waited.imageBase64 ? { imageBase64: waited.imageBase64, mimeType: waited.mimeType } : {}),
              summary: {
                ok: allOk,
                mode: effectiveMode,
                ...(isBackground ? { background: true } : {}),
                completed_steps: completedSteps,
                total_steps: steps.length,
                ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
                steps: stepResults,
                wait_after: {
                  condition: waited.condition,
                  matched: waited.matched,
                  timed_out: waited.timedOut,
                  elapsed_ms: waited.elapsedMs,
                },
                observation: waited.metadata,
              },
            };
          }

          const shot = await this.mcpScreenshot(
            {
              ...(args.display_id !== undefined ? { display_id: args.display_id } : {}),
              ...(args.region ? { region: args.region } : {}),
              ...(activeTargetPid !== undefined ? { pid: activeTargetPid } : {}),
            },
            opSignal,
          );
          return {
            ok: allOk,
            dryRun: false,
            completedSteps,
            totalSteps: steps.length,
            ...(stoppedReason ? { stoppedReason } : {}),
            imageBase64: shot.imageBase64,
            mimeType: shot.mimeType,
            summary: {
              ok: allOk,
              mode: effectiveMode,
              ...(isBackground ? { background: true } : {}),
              completed_steps: completedSteps,
              total_steps: steps.length,
              ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
              steps: stepResults,
              observation: shot.metadata,
            },
          };
        }

        return {
          ok: allOk,
          dryRun,
          completedSteps,
          totalSteps: steps.length,
          ...(stoppedReason ? { stoppedReason } : {}),
          summary: {
            ok: allOk,
            mode: dryRun ? "dry_run" : effectiveMode,
            ...(isBackground ? { background: true } : {}),
            completed_steps: completedSteps,
            total_steps: steps.length,
            ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
            steps: stepResults,
          },
        };
      } finally {
        release();
      }
    });
  }

  async mcpStop(args: DesktopMcpStopArgs = {}): Promise<Record<string, unknown>> {
    await this.ensureLoaded();
    this.#assertMcpViewAllowed();
    const { preemptedInFlight, stoppedCount } = this.#stopController.preempt();
    const clearAnnotations = args.clear_annotations !== false;
    let released = false;
    if (this.#helper.releaseInputs) {
      try {
        const res = await this.#helper.releaseInputs({ clearAnnotations });
        released = res.released;
      } catch {
        released = false;
      }
    }
    return {
      ok: true,
      preempted_in_flight: preemptedInFlight,
      stopped_count: stoppedCount,
      released_inputs: released,
      cleared_annotations: clearAnnotations,
    };
  }
}
