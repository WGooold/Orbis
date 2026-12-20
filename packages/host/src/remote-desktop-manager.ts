import { randomBytes } from "node:crypto";
import { realpathSync as nodeRealpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  HostDesktopFrameAckSchema,
  HostDesktopInputRequestSchema,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_BINARY_RUNTIME_ID,
  REMOTE_DESKTOP_TRANSFER_PREFIX,
  encodeArtifactChunkFrame,
  type DeviceE2ePayload,
  type HostDesktopClipboardRequest,
  type HostDesktopConfigureRequest,
  type HostDesktopFrameAck,
  type HostDesktopInputRequest,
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
  type RemoteDesktopNatKind,
  type RemoteDesktopPermissions,
  type RemoteDesktopQualityPreset,
  type RemoteDesktopTransportMode,
  type RemoteDesktopUdpCandidate,
} from "@orbis/protocol";
import {
  RemoteDesktopHelperClient,
  type DesktopHelperDriver,
  type DesktopHelperEnrichedInputEvent,
  type DesktopHelperScreenshotRegion,
  type RemoteDesktopHelperClientOptions,
} from "./remote-desktop-helper-client.js";
import {
  RemoteDesktopUdpTransport,
  type RemoteDesktopUdpTransportOptions,
} from "./remote-desktop-udp.js";

export const REMOTE_DESKTOP_POLICY_FILE = "remote-desktop-policy.json";
export const REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT = 48;
export const REMOTE_DESKTOP_UDP_MAX_IN_FLIGHT = 96;
export const REMOTE_DESKTOP_E2EE_MIN_IN_FLIGHT_BYTES = 960 * 1024;
export const REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT_BYTES_CAP = 1_024 * 1024;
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
}

export function sanitizeDesktopUploadFileName(raw: string): string {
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

export interface RemoteDesktopHostTransport {
  sendMessage: (deviceId: string, message: RelayToDeviceMessage) => void;
  publishBinary: (deviceId: string, frame: Uint8Array) => boolean;
  canSendBulk: (deviceId: string, byteLength: number) => boolean;
  getDevicePath?: (deviceId: string) => PathKind | undefined;
  getDeviceLabel?: (deviceId: string) => string | undefined;
  getRelayUrl?: () => string | undefined;
}

export interface RemoteDesktopManagerOptions extends Partial<RemoteDesktopHostTransport> {
  /** Directory to persist `remote-desktop-policy.json`. */
  stateDir?: string;
  /** Optional directory where mobile Remote Desktop file/image inputs are staged before pasting. */
  uploadDir?: string;
  /** Optional injected helper driver for unit tests. */
  helper?: DesktopHelperDriver;
  /** Options forwarded to default `RemoteDesktopHelperClient` when `helper` is omitted. */
  helperOptions?: RemoteDesktopHelperClientOptions;
  /** Options forwarded when creating per-session `RemoteDesktopUdpTransport` instances (or `false` to disable UDP bind). */
  udpOptions?: Omit<RemoteDesktopUdpTransportOptions, "onActivated" | "onFallback" | "onCandidatesUpdated"> | false;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Invoked whenever policy, permissions, active sessions, or MCP activity status change. */
  onStatusChange?: (status: RemoteDesktopControlStatus) => void;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

export interface DesktopMcpScreenshotOutput {
  imageBase64: string;
  mimeType: "image/jpeg" | "image/png";
  metadata: Record<string, unknown>;
}

export interface DesktopMcpMouseArgs {
  action: "move" | "click" | "double_click" | "down" | "up" | "drag" | "scroll";
  display_id?: string;
  norm_x?: number;
  norm_y?: number;
  x?: number;
  y?: number;
  end_norm_x?: number;
  end_norm_y?: number;
  end_x?: number;
  end_y?: number;
  button?: "left" | "right" | "middle";
  scroll_x?: number;
  scroll_y?: number;
  modifiers?: string[];
}

export interface DesktopMcpKeyboardArgs {
  action: "type" | "press" | "hotkey";
  text?: string;
  key?: string;
  keys?: string[];
  modifiers?: string[];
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
}

export interface DesktopMcpController {
  mcpListDisplays(signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpScreenshot(args: DesktopMcpScreenshotArgs, signal?: AbortSignal): Promise<DesktopMcpScreenshotOutput>;
  mcpMouse(args: DesktopMcpMouseArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpKeyboard(args: DesktopMcpKeyboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
  mcpClipboard(args: DesktopMcpClipboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

type CanonicalModifier = "shift" | "ctrl" | "alt" | "meta";

interface StreamTargetProfile {
  maxDimension: number;
  maxFps: number;
  bitrateKbps: number;
}

interface InFlightFrameEntry {
  seq: number;
  sentAtMs: number;
  bytes: number;
}

interface ActiveDesktopSession {
  deviceId: string;
  sessionId: string;
  displayId: string;
  codec: RemoteDesktopCodec;
  quality: RemoteDesktopQualityPreset;
  explicitMaxDimension?: number | undefined;
  explicitMaxFps?: number | undefined;
  clientMaxFps?: number | undefined;
  preferredCodecs?: RemoteDesktopCodec[] | undefined;
  clientRequestedControl: boolean;
  controlEnabled: boolean;
  audioEnabled: boolean;
  transportMode: RemoteDesktopTransportMode;
  ceilingProfile: StreamTargetProfile;
  currentMaxDimension: number;
  currentFps: number;
  currentBitrateKbps: number;
  lastConfiguredBitrateKbps: number;
  lastConfiguredFps: number;
  baselineMinRttMs?: number | undefined;
  lastCongestedAtMs: number;
  lastClientPointerAtMs: number;
  heldMouseButtons: Set<"left" | "right" | "middle">;
  lastSentCursorShape?: RemoteDesktopCursorState["shape"] | undefined;
  lastSentCursorVisible?: boolean | undefined;
  udp?: RemoteDesktopUdpTransport | undefined;
  remoteUdpCandidates?: RemoteDesktopUdpCandidate[] | undefined;
  remoteUdpNatKind?: RemoteDesktopNatKind | undefined;
  remoteUdpPortDelta?: number | undefined;
  lastUdpMoveSeq?: number | undefined;
  inFlightFrames: InFlightFrameEntry[];
  lastAckedSeq: number;
  lastKeyframeSentSeq?: number | undefined;
  lastKeyframeSentAtMs?: number | undefined;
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

function hostPlatformTag(): "darwin" | "win32" | "linux" | "other" {
  if (process.platform === "darwin" || process.platform === "win32" || process.platform === "linux") {
    return process.platform;
  }
  return "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNewerUint32Seq(candidate: number, previous: number): boolean {
  if (candidate === previous) return false;
  const diff = (candidate - previous) >>> 0;
  return diff > 0 && diff < 0x8000_0000;
}

export function selectDesktopStreamProfile(opts: {
  quality: RemoteDesktopQualityPreset;
  isDirectPath: boolean;
  explicitMaxDimension?: number | undefined;
  explicitMaxFps?: number | undefined;
  clientMaxFps?: number | undefined;
  hostDisplayRefreshHz?: number | undefined;
}): StreamTargetProfile {
  let directFps = 60;
  if (opts.isDirectPath) {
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
  const highRefreshScale = directFps > 60 ? 1.25 : 1.0;

  let base: StreamTargetProfile;
  if (opts.quality === "sharp") {
    base = opts.isDirectPath
      ? { maxDimension: 3840, maxFps: directFps, bitrateKbps: Math.round(48_000 * highRefreshScale) }
      : { maxDimension: 1920, maxFps: 30, bitrateKbps: 3_800 };
  } else if (opts.quality === "fluency") {
    base = opts.isDirectPath
      ? { maxDimension: 2560, maxFps: directFps, bitrateKbps: Math.round(18_000 * highRefreshScale) }
      : { maxDimension: 1280, maxFps: 30, bitrateKbps: 1_500 };
  } else {
    // "auto" preset: full native 4K/Retina (up to 3840px) @ 60..120fps (32..40 Mbps) on Direct (LAN / UDP P2P),
    // and steady 1600p @ 30fps (2.5 Mbps -> ~415 KB/s after E2EE framing) on Relay.
    base = opts.isDirectPath
      ? { maxDimension: 3840, maxFps: directFps, bitrateKbps: Math.round(32_000 * highRefreshScale) }
      : { maxDimension: 1600, maxFps: 30, bitrateKbps: 2_500 };
  }
  const finalMaxDimension = opts.explicitMaxDimension ?? base.maxDimension;
  const finalMaxFps = opts.explicitMaxFps ?? base.maxFps;
  let finalBitrateKbps = base.bitrateKbps;
  if (opts.explicitMaxDimension !== undefined || opts.explicitMaxFps !== undefined) {
    if (opts.isDirectPath) {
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
            : finalMaxFps <= 90
              ? 1.2
              : 1.35;
      finalBitrateKbps = Math.min(60_000, Math.max(3_000, Math.round(dimBaseKbps * fpsFactor)));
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

export type HostDesktopDeviceRequest = Extract<
  DeviceE2ePayload,
  {
    type:
      | "host.desktop.state.read"
      | "host.desktop.start"
      | "host.desktop.configure"
      | "host.desktop.stop"
      | "host.desktop.frame.ack"
      | "host.desktop.input"
      | "host.desktop.clipboard";
  }
>;

const HOST_DESKTOP_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "host.desktop.state.read",
  "host.desktop.start",
  "host.desktop.configure",
  "host.desktop.stop",
  "host.desktop.frame.ack",
  "host.desktop.input",
  "host.desktop.clipboard",
]);

export function isHostDesktopDeviceRequest(message: { type: string }): message is HostDesktopDeviceRequest {
  return HOST_DESKTOP_REQUEST_TYPES.has(message.type);
}

/**
 * Central Host Remote Desktop & MCP Desktop Control coordinator (ADR-0120).
 */
export class RemoteDesktopManager implements DesktopMcpController {
  readonly #options: RemoteDesktopManagerOptions;
  readonly #helper: DesktopHelperDriver;
  readonly #now: () => number;
  readonly #policyPath: string | undefined;
  readonly #sessions = new Map<string, ActiveDesktopSession>();
  readonly #startingSessions = new Map<string, ActiveDesktopSession>();
  readonly #pendingStartConfigures = new Map<string, HostDesktopConfigureRequest[]>();
  readonly #preStartConfigures = new Map<string, { atMs: number; requests: HostDesktopConfigureRequest[] }>();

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
  #cachedSupportedCodecs: RemoteDesktopCodec[] = ["h264", "jpeg"];
  #helperStreamDisplayId: string | undefined;
  #pendingInitialFrame: { raw: Uint8Array; decoded: RemoteDesktopMediaFrame; atMs: number } | undefined;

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
    if (session.heldMouseButtons.size === 0) return;
    const buttons = [...session.heldMouseButtons];
    session.heldMouseButtons.clear();
    const events: DesktopHelperEnrichedInputEvent[] = buttons.map((button) => ({
      kind: "mouse" as const,
      action: "up" as const,
      button,
      displayId: session.displayId,
    }));
    const payload = { displayId: session.displayId, events };
    if (!this.#helper.sendInputFast?.(payload)) {
      void this.#helper.sendInput(payload).catch(() => {});
    }
  }

  #closeConflictingDisplaySessions(keepDeviceId: string, displayId: string): void {
    for (const [otherId, otherSession] of [...this.#sessions.entries()]) {
      if (otherId === keepDeviceId || otherSession.displayId === displayId) continue;
      this.#sessions.delete(otherId);
      this.#releaseHeldButtonsForSession(otherSession);
      otherSession.udp?.close();
      this.#sendToDevice(otherId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: otherSession.sessionId,
        reason: "replaced",
        error: `Active capture switched to display "${displayId}".`,
      });
    }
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
      };
    }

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
      onUnexpectedExit: (reason) => {
        this.#handleHelperUnexpectedExit(reason);
      },
    });
  }

  attachHostTransport(transport: RemoteDesktopHostTransport | undefined): void {
    this.#transport = transport;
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
   * Verifies that `deviceId` currently holds an active, control-enabled Remote Desktop
   * session permitted by Host policy to upload and paste files/images into the desktop.
   */
  canAcceptDeviceFileInput(deviceId: string): { ok: true } | { ok: false; error: string } {
    if (!this.#policy.enabled) {
      return { ok: false, error: "Remote desktop is disabled on this computer." };
    }
    if (!this.#policy.allowInput) {
      return { ok: false, error: "Remote desktop input is disabled by Host policy." };
    }
    const session = this.#sessions.get(deviceId);
    if (!session) {
      return { ok: false, error: "No active remote desktop session for this device." };
    }
    if (!session.controlEnabled) {
      return { ok: false, error: "Remote desktop session is in view-only mode; file input is denied." };
    }
    return { ok: true };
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
        targetBitrateKbps: session.currentBitrateKbps,
        targetFps: session.currentFps,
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

  async readStatus(probe = false): Promise<RemoteDesktopControlStatus> {
    await this.ensureLoaded();
    if (probe) {
      await this.#probeHelperSafe();
      this.#emitStatusChange();
    }
    return this.getStatus();
  }

  async setPolicy(patch: {
    enabled?: boolean;
    allowInput?: boolean;
    mcpMode?: RemoteDesktopMcpMode;
  }): Promise<RemoteDesktopControlStatus> {
    await this.ensureLoaded();
    this.#policyMutated = true;

    const next: RemoteDesktopFullPolicy = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : this.#policy.enabled,
      allowInput: typeof patch.allowInput === "boolean" ? patch.allowInput : this.#policy.allowInput,
      mcpMode:
        patch.mcpMode === "off" || patch.mcpMode === "view_only" || patch.mcpMode === "full_control"
          ? patch.mcpMode
          : this.#policy.mcpMode,
    };
    this.#policy = next;
    await this.#persistPolicyToDisk();

    if (!next.enabled) {
      this.#bumpGlobalGeneration();
      await this.disconnectAllSessions("disabled");
    } else if (!next.allowInput) {
      for (const session of this.#sessions.values()) {
        if (session.controlEnabled) {
          this.#releaseHeldButtonsForSession(session);
          session.controlEnabled = false;
          this.#sendStateToDevice(session.deviceId, session);
        }
      }
      this.#emitStatusChange();
    } else {
      for (const session of this.#sessions.values()) {
        if (session.clientRequestedControl && !session.controlEnabled) {
          session.controlEnabled = true;
        }
        this.#sendStateToDevice(session.deviceId, session);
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
    this.#helperStreamDisplayId = undefined;

    for (const session of entries) {
      this.#releaseHeldButtonsForSession(session);
      session.udp?.close();
      if (reason !== "disconnected") {
        this.#sendToDevice(session.deviceId, {
          type: "host.desktop.ended",
          protocolVersion: PROTOCOL_VERSION,
          sessionId: session.sessionId,
          reason,
        });
      }
    }

    await this.#helper.stopStream().catch(() => {});
    await this.#helper.stop().catch(() => {});
    this.#emitStatusChange();
    return this.getStatus();
  }

  /**
   * Cleans up any active session belonging to `deviceId` upon disconnect, feature withdrawal, or revocation.
   */
  handleDeviceDisconnected(deviceId: string): void {
    this.#bumpDeviceGeneration(deviceId);
    for (const key of this.#preStartConfigures.keys()) {
      if (key.startsWith(`${deviceId}|`)) {
        this.#preStartConfigures.delete(key);
      }
    }
    const session = this.#sessions.get(deviceId);
    if (!session) return;
    this.#sessions.delete(deviceId);
    this.#releaseHeldButtonsForSession(session);
    session.udp?.close();
    if (this.#sessions.size === 0) {
      this.#helperStreamDisplayId = undefined;
      void this.#helper.stopStream().catch(() => {});
    }
    this.#emitStatusChange();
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
    session.udp?.refreshCandidates();
    if (session.transportMode === "udp_p2p" && session.udp?.isActive) {
      // Dedicated UDP P2P media socket is already active and independent of DeviceLink (`relay`/`p2p`/`lan`):
      // never reset ABR bitrate or force an unrequested 4K IDR burst on background DeviceLink churn.
      this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
      return;
    }
    session.udp?.punchCandidates(session.remoteUdpCandidates, {
      natKind: session.remoteUdpNatKind,
      portDelta: session.remoteUdpPortDelta,
    });
    // Only physical LAN WebSocket (`nextPath === "lan"`) gets unlocked 4K/60Mbps E2EE ceiling;
    // ADR-0122 KCP (`nextPath === "p2p"`) stays on the 1 MiB-safe E2EE profile until UDP P2P media activates.
    const isDirect = nextPath === "lan";
    const profile = selectDesktopStreamProfile({
      quality: session.quality,
      isDirectPath: isDirect,
      explicitMaxDimension: session.explicitMaxDimension,
      explicitMaxFps: session.explicitMaxFps,
      clientMaxFps: session.clientMaxFps,
      hostDisplayRefreshHz: this.#pickDisplay(session.displayId)?.refreshHz,
    });
    session.ceilingProfile = profile;
    session.currentMaxDimension = profile.maxDimension;
    session.currentFps = profile.maxFps;
    session.currentBitrateKbps = profile.bitrateKbps;
    session.lastConfiguredBitrateKbps = profile.bitrateKbps;
    session.lastConfiguredFps = profile.maxFps;
    session.baselineMinRttMs = undefined;
    session.lastCongestedAtMs = -Infinity;
    session.needsKeyframe = true;
    void this.#reconfigureHelperForActiveSessions(true);
    this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
    this.#emitStatusChange();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#bumpGlobalGeneration();
    await this.disconnectAllSessions("disconnected");
  }

  // ── Device E2EE Protocol Message Dispatch ──

  async handleDeviceMessage(deviceId: string, message: HostDesktopDeviceRequest): Promise<void> {
    if (this.#closed) return;
    await this.ensureLoaded();

    switch (message.type) {
      case "host.desktop.state.read":
        await this.#handleStateRead(deviceId, message);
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
      case "host.desktop.clipboard":
        await this.#handleClipboard(deviceId, message);
        return;
    }
  }

  async #handleStateRead(deviceId: string, request: HostDesktopStateReadRequest): Promise<void> {
    let probeError: string | undefined;
    if (this.#policy.enabled) {
      probeError = await this.#probeHelperSafe();
    }
    const existing = this.#sessions.get(deviceId);
    existing?.udp?.refreshCandidates();
    if (existing && existing.transportMode !== "udp_p2p" && existing.remoteUdpCandidates?.length) {
      existing.udp?.punchCandidates(existing.remoteUdpCandidates, {
        natKind: existing.remoteUdpNatKind,
        portDelta: existing.remoteUdpPortDelta,
      });
    }
    this.#sendStateToDevice(deviceId, existing, request.requestId, probeError, true);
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

    try {
      await this.#handleStartInner(deviceId, request, deviceGen, globalGen, pendingKey);
    } finally {
      this.#pendingStartConfigures.delete(pendingKey);
      if (this.#startingSessions.get(pendingKey)?.sessionId === request.sessionId) {
        this.#startingSessions.delete(pendingKey);
      }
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

    const probeError = await this.#probeHelperSafe();
    if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
      return;
    }
    if (probeError) {
      this.#sendStateToDevice(deviceId, undefined, request.requestId, probeError);
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: "helper_error",
        error: probeError,
      });
      return;
    }

    if (this.#cachedPermissions.screenRecording === "denied") {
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

    const targetDisplay = this.#pickDisplay(request.displayId);
    const displayId = targetDisplay?.id ?? request.displayId ?? "1";
    const quality: RemoteDesktopQualityPreset = request.quality ?? "auto";
    const devicePath = this.#transport?.getDevicePath?.(deviceId);
    const isDirectPath = devicePath === "lan";
    const profile = selectDesktopStreamProfile({
      quality,
      isDirectPath,
      explicitMaxDimension: request.maxDimension,
      explicitMaxFps: request.maxFps,
      clientMaxFps: request.clientMaxFps,
      hostDisplayRefreshHz: targetDisplay?.refreshHz,
    });

    const supportedCodecs: RemoteDesktopCodec[] = this.#cachedSupportedCodecs.length > 0
      ? this.#cachedSupportedCodecs
      : ["jpeg"];
    const filteredCodecs = request.preferredCodecs
      ? request.preferredCodecs.filter((c) => supportedCodecs.includes(c))
      : supportedCodecs;
    const effectivePreferredCodecs: RemoteDesktopCodec[] = filteredCodecs.length > 0
      ? filteredCodecs
      : supportedCodecs.includes("jpeg")
        ? ["jpeg"]
        : [supportedCodecs[0]!];

    const requestedControl = request.controlEnabled ?? true;
    const session: ActiveDesktopSession = {
      deviceId,
      sessionId: request.sessionId,
      displayId,
      codec: effectivePreferredCodecs[0] ?? "jpeg",
      quality,
      explicitMaxDimension: request.maxDimension,
      explicitMaxFps: request.maxFps,
      clientMaxFps: request.clientMaxFps,
      preferredCodecs: effectivePreferredCodecs,
      clientRequestedControl: requestedControl,
      controlEnabled: Boolean(requestedControl && this.#policy.allowInput),
      audioEnabled: Boolean(request.audioEnabled),
      transportMode: "e2ee",
      ceilingProfile: profile,
      currentMaxDimension: profile.maxDimension,
      currentFps: profile.maxFps,
      currentBitrateKbps: profile.bitrateKbps,
      lastConfiguredBitrateKbps: profile.bitrateKbps,
      lastConfiguredFps: profile.maxFps,
      baselineMinRttMs: undefined,
      lastCongestedAtMs: -Infinity,
      lastClientPointerAtMs: -Infinity,
      heldMouseButtons: new Set(),
      remoteUdpCandidates: request.udpCandidates,
      remoteUdpNatKind: request.udpNatKind,
      remoteUdpPortDelta: request.udpPortDelta,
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
    // Drain any early `host.desktop.configure` (such as mobile STUN `srflx` arriving during `#probeHelperSafe`)
    for (const earlyCfg of this.#pendingStartConfigures.get(pendingKey)?.splice(0) ?? []) {
      if (earlyCfg.udpNatKind !== undefined) session.remoteUdpNatKind = earlyCfg.udpNatKind;
      if (earlyCfg.udpPortDelta !== undefined) session.remoteUdpPortDelta = earlyCfg.udpPortDelta;
      if (earlyCfg.udpCandidates !== undefined) session.remoteUdpCandidates = earlyCfg.udpCandidates;
      if (earlyCfg.audioEnabled !== undefined) session.audioEnabled = earlyCfg.audioEnabled;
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
    }

    if (this.#options.udpOptions !== false) {
      try {
        const activeRelayUrl = this.#transport?.getRelayUrl?.();
        session.udp = await RemoteDesktopUdpTransport.create({
          ...(activeRelayUrl ? { relayUrl: activeRelayUrl } : {}),
          ...(this.#options.udpOptions ?? {}),
          ...(this.#options.now ? { now: this.#options.now } : {}),
          ...(this.#options.log ? { log: this.#options.log } : {}),
          onActivated: (peer) => {
            if (this.#sessions.get(deviceId) !== session && this.#startingSessions.get(pendingKey) !== session) {
              return;
            }
            this.#options.log?.(
              `RemoteDesktop UDP P2P activated for ${session.sessionId} -> ${peer.address}:${peer.port} (${peer.family})`,
            );
            session.transportMode = "udp_p2p";
            session.inFlightFrames.length = 0;
            const directProfile = selectDesktopStreamProfile({
              quality: session.quality,
              isDirectPath: true,
              explicitMaxDimension: session.explicitMaxDimension,
              explicitMaxFps: session.explicitMaxFps,
              clientMaxFps: session.clientMaxFps,
              hostDisplayRefreshHz: this.#pickDisplay(session.displayId)?.refreshHz,
            });
            session.ceilingProfile = directProfile;
            session.currentMaxDimension = directProfile.maxDimension;
            session.currentFps = directProfile.maxFps;
            session.currentBitrateKbps = directProfile.bitrateKbps;
            session.lastConfiguredBitrateKbps = directProfile.bitrateKbps;
            session.lastConfiguredFps = directProfile.maxFps;
            session.baselineMinRttMs = undefined;
            session.lastCongestedAtMs = -Infinity;
            session.lastKeyframeSentSeq = undefined;
            session.lastKeyframeSentAtMs = undefined;
            session.needsKeyframe = true;
            session.consecutivePliCount = 0;
            if (this.#sessions.get(deviceId) === session) {
              void this.#reconfigureHelperForActiveSessions(true);
              this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
              this.#emitStatusChange();
            }
          },
          onCandidatesUpdated: (updatedOffer) => {
            if (this.#sessions.get(deviceId) !== session && this.#startingSessions.get(pendingKey) !== session) {
              return;
            }
            this.#options.log?.(
              `RemoteDesktop UDP offer updated for ${session.sessionId}: nat=${updatedOffer.natKind ?? "unknown"} candidates=${updatedOffer.candidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
            );
            if (session.transportMode !== "udp_p2p" && session.remoteUdpCandidates?.length) {
              session.udp?.punchCandidates(session.remoteUdpCandidates, {
                natKind: session.remoteUdpNatKind,
                portDelta: session.remoteUdpPortDelta,
              });
            }
            this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
          },
          onControlMessage: (rawPayload, meta) => {
            if (this.#sessions.get(deviceId) !== session) return;
            if (!isRecord(rawPayload) || typeof rawPayload.type !== "string") return;
            const { protocolVersion: _pv, ...cleanPayload } = rawPayload;
            if (cleanPayload.type === "host.desktop.input") {
              const parsed = HostDesktopInputRequestSchema.safeParse(cleanPayload);
              if (!parsed.success) return;
              if (!meta.requiresAck) {
                const allMoves = parsed.data.events.every((ev) => ev.kind === "mouse" && ev.action === "move");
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
              this.#handleFrameAck(deviceId, parsed.data);
            }
          },
          onFallback: (reason) => {
            if (this.#sessions.get(deviceId) !== session) return;
            this.#options.log?.(`RemoteDesktop UDP fallback (${reason}) for ${session.sessionId} -> E2EE`);
            session.transportMode = "e2ee";
            // Drop stale un-ACKed UDP in-flight accounting immediately so Relay E2EE emits IDR with 0ms delay.
            session.inFlightFrames.length = 0;
            session.udp?.refreshCandidates();
            const currentPath = this.#transport?.getDevicePath?.(deviceId);
            const fallbackProfile = selectDesktopStreamProfile({
              quality: session.quality,
              isDirectPath: currentPath === "lan",
              explicitMaxDimension: session.explicitMaxDimension,
              explicitMaxFps: session.explicitMaxFps,
              clientMaxFps: session.clientMaxFps,
              hostDisplayRefreshHz: this.#pickDisplay(session.displayId)?.refreshHz,
            });
            session.ceilingProfile = fallbackProfile;
            session.currentMaxDimension = fallbackProfile.maxDimension;
            session.currentFps = fallbackProfile.maxFps;
            session.currentBitrateKbps = fallbackProfile.bitrateKbps;
            session.lastConfiguredBitrateKbps = fallbackProfile.bitrateKbps;
            session.lastConfiguredFps = fallbackProfile.maxFps;
            session.baselineMinRttMs = undefined;
            session.lastCongestedAtMs = -Infinity;
            session.lastKeyframeSentSeq = undefined;
            session.lastKeyframeSentAtMs = undefined;
            session.needsKeyframe = true;
            session.consecutivePliCount = 0;
            void this.#reconfigureHelperForActiveSessions(true);
            this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
            this.#emitStatusChange();
          },
        });
      } catch (err) {
        this.#options.log?.(`Failed to bind RemoteDesktop UDP socket: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
        session.udp?.close();
        return;
      }
      if (session.udp) {
        const initialOffer = session.udp.offer;
        this.#options.log?.(
          `RemoteDesktop UDP ready for ${session.sessionId}: hostNat=${initialOffer.natKind ?? "unknown"} hostCands=${initialOffer.candidates.map((c) => `${c.address}:${c.port}`).join(",")} clientNat=${session.remoteUdpNatKind ?? "unknown"} delta=${session.remoteUdpPortDelta ?? 0} clientCands=${(session.remoteUdpCandidates ?? []).map((c) => `${c.address}:${c.port}`).join(",")}`,
        );
        this.#sendStateToDevice(deviceId, session, undefined, undefined, true);
      }
      session.udp?.punchCandidates(session.remoteUdpCandidates, {
        natKind: session.remoteUdpNatKind,
        portDelta: session.remoteUdpPortDelta,
      });
    }

    const hadOtherSessionsOnSameDisplay = [...this.#sessions.entries()].some(
      ([id, existing]) => id !== deviceId && existing.displayId === session.displayId,
    );
    const wantsAudio = session.audioEnabled || [...this.#sessions.entries()].some(
      ([id, existing]) => id !== deviceId && existing.displayId === session.displayId && existing.audioEnabled,
    );

    this.#startingStreamCount += 1;
    this.#pendingInitialFrame = undefined;
    try {
      const started = await this.#helper.startStream({
        displayId: session.displayId,
        maxDimension: session.currentMaxDimension,
        maxFps: session.currentFps,
        bitrateKbps: session.currentBitrateKbps,
        preferredCodecs: effectivePreferredCodecs,
        audio: wantsAudio,
      });
      if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
        session.udp?.close();
        if (this.#sessions.size === 0) {
          this.#helperStreamDisplayId = undefined;
          await this.#helper.stopStream().catch(() => {});
        }
        return;
      }
      session.displayId = started.displayId || session.displayId;
      session.codec = started.codec;
      this.#helperStreamDisplayId = session.displayId;
    } catch (err) {
      session.udp?.close();
      if (!this.#isStartCurrent(deviceId, deviceGen, globalGen)) {
        return;
      }
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 512);
      const isPerm = /permission|denied|not authorized/i.test(message);
      this.#sendStateToDevice(deviceId, undefined, request.requestId, message);
      this.#sendToDevice(deviceId, {
        type: "host.desktop.ended",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: isPerm ? "permission_denied" : "helper_error",
        error: message,
      });
      return;
    } finally {
      this.#startingStreamCount = Math.max(0, this.#startingStreamCount - 1);
    }

    // Re-check allowInput after all awaits before committing controlEnabled.
    session.controlEnabled = Boolean(session.clientRequestedControl && this.#policy.allowInput);

    // Close any prior session owned by this device and any other device on a different displayId.
    const previous = this.#sessions.get(deviceId);
    if (previous) {
      this.#sessions.delete(deviceId);
      this.#releaseHeldButtonsForSession(previous);
      previous.udp?.close();
      if (previous.sessionId !== request.sessionId) {
        this.#sendToDevice(deviceId, {
          type: "host.desktop.ended",
          protocolVersion: PROTOCOL_VERSION,
          sessionId: previous.sessionId,
          reason: "replaced",
        });
      }
    }
    this.#closeConflictingDisplaySessions(deviceId, session.displayId);

    this.#sessions.set(deviceId, session);
    this.#startingSessions.delete(pendingKey);
    const lateStartConfigs = this.#pendingStartConfigures.get(pendingKey)?.splice(0) ?? [];
    for (const cfg of lateStartConfigs) {
      await this.#handleConfigure(deviceId, cfg);
    }
    if (session.udp?.isActive && session.transportMode !== "udp_p2p") {
      session.transportMode = "udp_p2p";
      void this.#reconfigureHelperForActiveSessions(true);
    }
    this.#sendStateToDevice(deviceId, session, request.requestId, undefined, true);
    const earlyFrame = this.#takePendingInitialFrame();
    if (earlyFrame && earlyFrame.decoded.keyframe && this.#now() - earlyFrame.atMs <= 1_000) {
      this.#deliverFrameToSession(session, earlyFrame.raw, earlyFrame.decoded, this.#now());
    } else if (hadOtherSessionsOnSameDisplay) {
      void this.#helper.configureStream({ requestKeyframe: true }).catch(() => {});
    }
    this.#emitStatusChange();
  }

  async #handleConfigure(deviceId: string, request: HostDesktopConfigureRequest): Promise<void> {
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== request.sessionId) {
      const pendingKey = `${deviceId}|${request.sessionId}`;
      const pendingQueue = this.#pendingStartConfigures.get(pendingKey);
      if (pendingQueue) {
        pendingQueue.push(request);
        const starting = this.#startingSessions.get(pendingKey);
        if (starting && starting.sessionId === request.sessionId) {
          if (request.udpNatKind !== undefined) starting.remoteUdpNatKind = request.udpNatKind;
          if (request.udpPortDelta !== undefined) starting.remoteUdpPortDelta = request.udpPortDelta;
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
          if (request.udpCandidates !== undefined) {
            starting.remoteUdpCandidates = request.udpCandidates;
            this.#options.log?.(
              `RemoteDesktop early client UDP candidates during start for ${starting.sessionId}: nat=${starting.remoteUdpNatKind ?? "unknown"} cands=${request.udpCandidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
            );
            starting.udp?.punchCandidates(starting.remoteUdpCandidates, {
              natKind: starting.remoteUdpNatKind,
              portDelta: starting.remoteUdpPortDelta,
            });
          }
        }
        return;
      }
      if (request.sessionId.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX)) {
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
      this.#helperStreamDisplayId = session.displayId;
      this.#closeConflictingDisplaySessions(deviceId, session.displayId);
      requiresHelperUpdate = true;
      forceKeyframe = true;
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
      session.clientRequestedControl = Boolean(request.controlEnabled);
      const nextControl = Boolean(session.clientRequestedControl && this.#policy.allowInput);
      if (session.controlEnabled && !nextControl) {
        this.#releaseHeldButtonsForSession(session);
      }
      session.controlEnabled = nextControl;
    }
    let audioChanged = false;
    if (request.audioEnabled !== undefined && request.audioEnabled !== session.audioEnabled) {
      session.audioEnabled = request.audioEnabled;
      audioChanged = true;
    }
    let udpCandidatesUpdated = false;
    if (request.udpNatKind !== undefined) {
      session.remoteUdpNatKind = request.udpNatKind;
    }
    if (request.udpPortDelta !== undefined) {
      session.remoteUdpPortDelta = request.udpPortDelta;
    }
    if (request.udpCandidates !== undefined) {
      session.remoteUdpCandidates = request.udpCandidates;
      this.#options.log?.(
        `RemoteDesktop client UDP candidates configured for ${session.sessionId}: nat=${session.remoteUdpNatKind ?? "unknown"} delta=${session.remoteUdpPortDelta ?? 0} cands=${request.udpCandidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
      );
      session.udp?.refreshCandidates();
      session.udp?.punchCandidates(session.remoteUdpCandidates, {
        natKind: session.remoteUdpNatKind,
        portDelta: session.remoteUdpPortDelta,
      });
      udpCandidatesUpdated = true;
    }

    if (requiresHelperUpdate) {
      const isDirect =
        session.transportMode === "udp_p2p" || this.#transport?.getDevicePath?.(deviceId) === "lan";
      const profile = selectDesktopStreamProfile({
        quality: session.quality,
        isDirectPath: isDirect,
        explicitMaxDimension: session.explicitMaxDimension,
        explicitMaxFps: session.explicitMaxFps,
        clientMaxFps: session.clientMaxFps,
        hostDisplayRefreshHz: this.#pickDisplay(session.displayId)?.refreshHz,
      });
      session.ceilingProfile = profile;
      session.currentMaxDimension = profile.maxDimension;
      session.currentFps = profile.maxFps;
      session.currentBitrateKbps = profile.bitrateKbps;
      session.lastConfiguredBitrateKbps = profile.bitrateKbps;
      session.lastConfiguredFps = profile.maxFps;
      session.lastCongestedAtMs = -Infinity;
    }

    if (forceKeyframe) {
      session.needsKeyframe = true;
    }

    if (requiresHelperUpdate || forceKeyframe || audioChanged) {
      const anyAudio = [...this.#sessions.values()].some((s) => s.audioEnabled);
      await this.#helper.configureStream({
        displayId: session.displayId,
        maxDimension: session.currentMaxDimension,
        maxFps: session.currentFps,
        bitrateKbps: session.currentBitrateKbps,
        audio: anyAudio,
        ...(forceKeyframe ? { requestKeyframe: true } : {}),
      }).catch((err) => {
        this.#options.log?.(`Failed to configure desktop stream: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    this.#sendStateToDevice(deviceId, session, request.requestId, undefined, udpCandidatesUpdated);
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
    session.udp?.close();
    this.#sendToDevice(deviceId, {
      type: "host.desktop.ended",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.sessionId,
      reason: "stopped",
    });
    if (this.#sessions.size === 0) {
      this.#helperStreamDisplayId = undefined;
      await this.#helper.stopStream().catch(() => {});
    } else {
      await this.#reconfigureHelperForActiveSessions(false);
    }
    this.#emitStatusChange();
  }

  #handleFrameAck(deviceId: string, ack: HostDesktopFrameAck): void {
    const session = this.#sessions.get(deviceId);
    if (!session || session.sessionId !== ack.sessionId) return;

    const now = this.#now();
    if (ack.requestKeyframe === true) {
      // Touch only peer control liveness — NEVER call `noteFrameAck` on undecoded PLI frames,
      // otherwise dropped UDP IDR bursts get falsely marked as delivered!
      session.udp?.touchLiveness();
      // Break in-flight window stalls immediately: the client discarded broken-GOP frames up to `ack.lastSeq`.
      session.inFlightFrames.length = 0;

      // Suppress duplicate back-to-back IDR stacking if a newer IDR (`seq > ack.lastSeq`) is already flying on the wire:
      // a PLI carrying `lastSeq < lastKeyframeSentSeq` within `idrDedupMs` was triggered before that IDR arrived!
      const idrDedupMs = Math.min(260, Math.max(90, Math.round((session.baselineMinRttMs ?? 45) * 1.5)));
      const newerKeyframeInFlight =
        session.lastKeyframeSentSeq !== undefined &&
        ack.lastSeq < session.lastKeyframeSentSeq &&
        (Boolean(session.udp?.hasQueuedKeyframe()) || now - (session.lastKeyframeSentAtMs ?? -Infinity) < idrDedupMs);

      if (newerKeyframeInFlight) {
        return;
      }

      session.consecutivePliCount += 1;
      session.needsKeyframe = true;
      this.#requestHelperKeyframe(now, session.consecutivePliCount <= 2);

      // Never ramp ABR bitrate UP on an undecoded PLI! On repeated PLIs, gently trim bitrate so the
      // recovery IDR shrinks to clear narrow WAN / Wi-Fi upload bottlenecks without tail-drop loops.
      if (session.consecutivePliCount >= 2 && now - session.lastCongestedAtMs >= 600) {
        const isUdp = session.transportMode === "udp_p2p" && Boolean(session.udp?.isActive);
        const isDirect = isUdp || this.#transport?.getDevicePath?.(session.deviceId) === "lan";
        const rawFloor =
          session.quality === "sharp"
            ? (isDirect ? 2_500 : 1_200)
            : session.quality === "fluency"
              ? (isDirect ? 1_200 : 600)
              : (isDirect ? 1_500 : 800);
        const bitrateFloor = Math.min(session.ceilingProfile.bitrateKbps, rawFloor);
        const trimmed = Math.max(bitrateFloor, Math.round(session.currentBitrateKbps * 0.8));
        session.lastCongestedAtMs = now;
        if (trimmed < session.currentBitrateKbps) {
          session.currentBitrateKbps = trimmed;
          session.lastConfiguredBitrateKbps = trimmed;
          session.lastAdaptedAtMs = now;
          void this.#helper.configureStream({ bitrateKbps: trimmed }).catch(() => {});
        }
      }
      return;
    }

    session.consecutivePliCount = 0;
    session.udp?.noteFrameAck(ack.lastSeq);

    let measuredRttMs: number | undefined;
    const remaining: InFlightFrameEntry[] = [];
    for (const entry of session.inFlightFrames) {
      if (entry.seq <= ack.lastSeq) {
        if (entry.seq === ack.lastSeq || measuredRttMs === undefined) {
          measuredRttMs = Math.max(0, now - entry.sentAtMs);
        }
      } else {
        remaining.push(entry);
      }
    }
    session.inFlightFrames = remaining;
    if (ack.lastSeq > session.lastAckedSeq) {
      session.lastAckedSeq = ack.lastSeq;
    }

    const maxInFlight = this.#maxInFlightFor(session);
    if (session.needsKeyframe && session.inFlightFrames.length < maxInFlight) {
      this.#requestHelperKeyframe(now, false);
    }

    this.#adaptQualityOnAck(session, ack, measuredRttMs, now);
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

    const rawBitrateFloor =
      session.quality === "sharp"
        ? (isDirect ? 2_500 : 1_200)
        : session.quality === "fluency"
          ? (isDirect ? 1_200 : 600)
          : (isDirect ? 1_500 : 800);
    const bitrateFloor = Math.min(session.ceilingProfile.bitrateKbps, rawBitrateFloor);
    // Keep motion locked at >= 60 FPS on Direct fluency, >= 45 FPS on Direct auto/sharp, and >= 30 FPS on Relay.
    const rawFpsFloor = !isDirect ? 30 : session.quality === "fluency" ? 60 : 45;
    const fpsFloor = Math.min(session.ceilingProfile.maxFps, rawFpsFloor);

    // IdleHold (from nnDesk): freeze upward bitrate probing after >= 2s of continuous tiny static P_SKIP frames.
    const inIdleHold =
      session.stillSmallFrameStreak >= 45 &&
      session.stillSinceMs !== undefined &&
      now - session.stillSinceMs >= 2_000;

    let nextBitrate = session.currentBitrateKbps;
    let nextFps = session.currentFps;

    if (congested && now - session.lastCongestedAtMs >= 1_000) {
      nextBitrate = Math.max(bitrateFloor, Math.round(session.currentBitrateKbps * 0.78));
      nextFps = Math.max(fpsFloor, Math.round(session.currentFps * 0.8));
      session.lastCongestedAtMs = now;
    } else if (!congested && clear && !inIdleHold && now - session.lastAdaptedAtMs >= (isDirect ? 350 : 400)) {
      if (session.currentBitrateKbps < session.ceilingProfile.bitrateKbps) {
        nextBitrate = Math.min(
          session.ceilingProfile.bitrateKbps,
          Math.round(session.currentBitrateKbps * (isDirect ? 1.2 : 1.15)),
        );
      }
      if (session.currentFps < session.ceilingProfile.maxFps) {
        nextFps = Math.min(session.ceilingProfile.maxFps, session.currentFps + (isDirect ? 10 : 5));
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
        void this.#helper.configureStream({
          bitrateKbps: nextBitrate,
          maxFps: nextFps,
        }).catch(() => {});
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
      }
    }

    const defaultDisplay = this.#pickDisplay(session.displayId);
    const enrichedEvents: DesktopHelperEnrichedInputEvent[] = request.events.map((event) => {
      if (event.kind !== "mouse") return event;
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
      displayId: session.displayId,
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
    const session = this.#sessions.get(deviceId);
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
    // Allow ~350ms on UDP P2P (up to 8 MiB for 4K/120fps) and cap E2EE TCP at 1 MiB to prevent TCP bufferbloat.
    const windowSeconds = isUdp ? 0.35 : 0.65;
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
      if (session.codec === "h264") {
        session.needsKeyframe = true;
        // Auto-rekey when the tail frame before a motionless screen timed out without ACK (`remote-control` rule).
        if (session.inFlightFrames.length === 0) {
          this.#requestHelperKeyframe(now);
        }
      }
    }
  }

  #hasFlightCredit(session: ActiveDesktopSession, rawOrbdBytes: number, now: number): boolean {
    this.#pruneStaleInFlight(session, now);
    const maxInFlight = this.#maxInFlightFor(session);
    if (session.inFlightFrames.length >= maxInFlight) {
      return false;
    }
    // Always admit at least 1 frame when the window is empty so a large 2.5K IDR keyframe never deadlocks.
    if (session.inFlightFrames.length === 0) {
      return true;
    }
    let inFlightBytes = 0;
    for (const entry of session.inFlightFrames) {
      inFlightBytes += entry.bytes;
    }
    return inFlightBytes + rawOrbdBytes <= this.#maxInFlightBytesFor(session);
  }

  #handleHelperFrame(rawOrbdFrame: Uint8Array, decoded: RemoteDesktopMediaFrame): void {
    if (this.#closed) return;
    const now = this.#now();
    if (this.#sessions.size === 0) {
      if (this.#startingStreamCount > 0 && decoded.keyframe) {
        this.#pendingInitialFrame = { raw: rawOrbdFrame, decoded, atMs: now };
      }
      return;
    }

    for (const session of this.#sessions.values()) {
      this.#deliverFrameToSession(session, rawOrbdFrame, decoded, now);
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
    let creditAvailable = this.#hasFlightCredit(session, rawOrbdFrame.byteLength, now);
    const isH264Delta = decoded.codec === "h264" && !decoded.keyframe;

    // Never block a needed recovery IDR keyframe behind stale un-ACKed frames whose ACKs were lost!
    if (!creditAvailable && decoded.keyframe && session.needsKeyframe && session.inFlightFrames.length > 0) {
      const newestSentAt = session.inFlightFrames[session.inFlightFrames.length - 1]!.sentAtMs;
      const recoveryGraceMs = Math.max(200, Math.round((session.baselineMinRttMs ?? 50) * 2.5));
      if (now - newestSentAt >= recoveryGraceMs) {
        session.inFlightFrames.length = 0;
        creditAvailable = true;
      }
    }

    // Never forward an H.264 delta P-frame whose reference chain was broken by a prior drop!
    if (session.needsKeyframe && isH264Delta) {
      session.droppedFrames += 1;
      if (creditAvailable && this.#hasTransportRoom(session, rawOrbdFrame.byteLength)) {
        this.#requestHelperKeyframe(now);
      }
      return;
    }

    if (!creditAvailable) {
      session.droppedFrames += 1;
      if (decoded.codec === "h264") {
        session.needsKeyframe = true;
      }
      return;
    }

    // Path 1: Authenticated UDP P2P direct media transport.
    // Rescue rule: if the client has sent >= 2 consecutive PLIs without decoding a frame (e.g. a NAT router
    // keeps dropping chunks of a 200-chunk 2.5K UDP IDR micro-burst), deliver this recovery IDR keyframe over
    // lossless E2EE ArtifactChunkFrame when bulk credit permits while keeping 60fps P-frames on UDP P2P!
    const rescueKeyframeViaE2ee =
      decoded.keyframe &&
      session.transportMode === "udp_p2p" &&
      session.consecutivePliCount >= 2 &&
      Boolean(this.#transport?.canSendBulk(session.deviceId, rawOrbdFrame.byteLength + 96));

    if (!rescueKeyframeViaE2ee && session.transportMode === "udp_p2p" && session.udp?.isActive) {
      if (
        session.udp.sendMediaFrame(decoded.seq, rawOrbdFrame, {
          keyframe: decoded.keyframe,
          targetBitrateKbps: session.currentBitrateKbps,
        })
      ) {
        session.needsKeyframe = false;
        if (decoded.keyframe) {
          session.lastKeyframeSentSeq = decoded.seq;
          session.lastKeyframeSentAtMs = now;
        }
        session.sentFrames += 1;
        this.#noteDeliveredFrameActivity(session, rawOrbdFrame.byteLength, decoded.keyframe, now);
        session.inFlightFrames.push({ seq: decoded.seq, sentAtMs: now, bytes: rawOrbdFrame.byteLength });
        this.#applyProactiveSoftBackpressure(session, now, true);
        return;
      }
      // Socket error or oversized frame falls through to E2EE check below.
    }

    // Path 2: E2EE ArtifactChunkFrame over DeviceLink bulk channel (pre-seal admission gate!)
    const transport = this.#transport;
    if (!transport) {
      session.droppedFrames += 1;
      if (decoded.codec === "h264") session.needsKeyframe = true;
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
      if (decoded.codec === "h264") {
        session.needsKeyframe = true;
      }
      return;
    }

    const sent = transport.publishBinary(session.deviceId, artifactFrame);
    if (!sent) {
      session.droppedFrames += 1;
      if (decoded.codec === "h264") {
        session.needsKeyframe = true;
      }
      return;
    }

    session.needsKeyframe = false;
    if (decoded.keyframe) {
      session.lastKeyframeSentSeq = decoded.seq;
      session.lastKeyframeSentAtMs = now;
    }
    session.sentFrames += 1;
    this.#noteDeliveredFrameActivity(session, rawOrbdFrame.byteLength, decoded.keyframe, now);
    session.inFlightFrames.push({ seq: decoded.seq, sentAtMs: now, bytes: rawOrbdFrame.byteLength });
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
    let inFlightBytes = 0;
    for (const entry of session.inFlightFrames) inFlightBytes += entry.bytes;
    if (inFlightBytes > this.#maxInFlightBytesFor(session) * fillRatio) {
      const bitrateFloor = Math.min(session.ceilingProfile.bitrateKbps, isUdp ? 1_500 : 800);
      const trimmed = Math.max(bitrateFloor, Math.round(session.currentBitrateKbps * 0.82));
      if (trimmed < session.currentBitrateKbps) {
        session.currentBitrateKbps = trimmed;
        session.lastConfiguredBitrateKbps = trimmed;
        session.lastCongestedAtMs = now;
        session.lastAdaptedAtMs = now;
        void this.#helper.configureStream({ bitrateKbps: trimmed }).catch(() => {});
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

  async #reconfigureHelperForActiveSessions(requestKeyframe: boolean): Promise<void> {
    if (this.#sessions.size === 0) return;
    let maxDimension = 0;
    let maxFps = 0;
    let bitrateKbps = 0;
    let anyAudio = false;
    for (const s of this.#sessions.values()) {
      maxDimension = Math.max(maxDimension, s.currentMaxDimension);
      maxFps = Math.max(maxFps, s.currentFps);
      bitrateKbps = Math.max(bitrateKbps, s.currentBitrateKbps);
      if (s.audioEnabled) anyAudio = true;
    }
    await this.#helper.configureStream({
      ...(this.#helperStreamDisplayId ? { displayId: this.#helperStreamDisplayId } : {}),
      maxDimension,
      maxFps,
      bitrateKbps,
      audio: anyAudio,
      ...(requestKeyframe ? { requestKeyframe: true } : {}),
    }).catch(() => {});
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
    if (this.#sessions.size === 0) {
      this.#emitStatusChange();
      return;
    }
    const active = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#helperStreamDisplayId = undefined;
    const safeError = reason.slice(0, 512);
    for (const session of active) {
      session.udp?.close();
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

  async #probeHelperSafe(): Promise<string | undefined> {
    try {
      const probed = await this.#helper.probe();
      this.#cachedDisplays = probed.displays;
      this.#cachedPermissions = probed.permissions;
      this.#cachedSupportedCodecs = probed.supportedCodecs.length > 0 ? probed.supportedCodecs : ["h264", "jpeg"];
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
  ): void {
    const state: HostDesktopStateMessage & { protocolVersion: typeof PROTOCOL_VERSION } = {
      type: "host.desktop.state",
      protocolVersion: PROTOCOL_VERSION,
      ...(requestId ? { requestId } : {}),
      platform: hostPlatformTag(),
      policy: {
        enabled: this.#policy.enabled,
        allowInput: this.#policy.allowInput,
        mcpMode: this.#policy.mcpMode,
      },
      permissions: { ...this.#cachedPermissions },
      displays: this.#cachedDisplays.slice(0, 16),
      supportedCodecs: this.#cachedSupportedCodecs.slice(0, 2),
      activeSessionId: session?.sessionId ?? null,
      activeDisplayId: session?.displayId ?? null,
      activeCodec: session?.codec ?? null,
      uploadDirectory: this.resolveUploadDirectory(),
      ...(session ? {
        controlEnabled: session.controlEnabled,
        audioEnabled: session.audioEnabled,
        transportMode: session.transportMode,
        targetBitrateKbps: session.currentBitrateKbps,
        targetFps: session.currentFps,
      } : {}),
      ...(includeUdpOffer && session?.udp ? { udpOffer: session.udp.offer } : {}),
      ...(error ? { error: error.slice(0, 512) } : {}),
    };
    this.#sendToDevice(deviceId, state);
  }

  #sendToDevice(deviceId: string, message: RelayToDeviceMessage): void {
    this.#transport?.sendMessage(deviceId, message);
  }

  #emitStatusChange(): void {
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
    this.#cachedDisplays = probed.displays;
    this.#cachedPermissions = probed.permissions;
    this.#cachedSupportedCodecs = probed.supportedCodecs;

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
      this.#cachedDisplays = probed.displays;
      this.#cachedPermissions = probed.permissions;
      this.#cachedSupportedCodecs = probed.supportedCodecs;
      return {
        platform: hostPlatformTag(),
        mcp_mode: this.#policy.mcpMode,
        permissions: probed.permissions,
        displays: probed.displays,
        coordinate_guide: {
          normalized_range: [0, 1000],
          description:
            "Pass norm_x and norm_y in [0..1000] relative to display_id (0,0 = top-left, 1000,1000 = bottom-right, invariant to Retina/HiDPI scaleFactor), or pass display-relative logical points (x, y) in [0..width, 0..height] on display_id.",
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

      const rawMaxDim = typeof args.max_dimension === "number" && Number.isFinite(args.max_dimension)
        ? Math.floor(args.max_dimension)
        : DEFAULT_DESKTOP_MCP_MAX_DIMENSION;
      const maxDimension = Math.min(
        Math.max(rawMaxDim, MIN_DESKTOP_MCP_MAX_DIMENSION),
        MAX_DESKTOP_MCP_MAX_DIMENSION,
      );
      const requestedFormat: "jpeg" | "png" = args.format === "png" ? "png" : "jpeg";
      const rawQuality = typeof args.quality === "number" && Number.isFinite(args.quality)
        ? Math.floor(args.quality)
        : 82;
      const requestedQuality = Math.min(100, Math.max(1, rawQuality));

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

      let shot = await this.#helper.screenshot({
        displayId: display.id,
        ...(args.region ? { region: args.region } : {}),
        maxDimension,
        format: requestedFormat,
        quality: requestedQuality,
      });
      signal?.throwIfAborted();

      let imageBuf = Buffer.from(shot.dataBase64, "base64");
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

      const metadata: Record<string, unknown> = {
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
        coordinate_guide: {
          normalized: {
            range_x: [0, 1000],
            range_y: [0, 1000],
            usage: args.region
              ? `WARNING: desktop_mouse coordinates remain full-display-relative (NOT cropped-region-local). For a point at fractional position (u, v) in [0..1] inside the cropped image, compute logical x = region.x + u * region.width (${args.region.x} + u * ${args.region.width}), y = region.y + v * region.height (${args.region.y} + v * ${args.region.height}), then norm_x = (x / ${display.width}) * 1000, norm_y = (y / ${display.height}) * 1000 and pass display_id="${display.id}".`
              : `Pass display_id="${display.id}" with norm_x in [0..1000] and norm_y in [0..1000] to desktop_mouse (0,0 = top-left of this screenshot/display, 1000,1000 = bottom-right).`,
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
              }
            : {}),
        },
      };

      return {
        imageBase64: imageBuf.toString("base64"),
        mimeType: shot.mimeType,
        metadata,
      };
    });
  }

  async mcpMouse(args: DesktopMcpMouseArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      this.#assertMcpControlAllowed("desktop_mouse");

      const validActions = new Set(["move", "click", "double_click", "down", "up", "drag", "scroll"]);
      if (!validActions.has(args.action)) {
        throw new Error(`Unsupported mouse action: ${String(args.action)}`);
      }

      const display = await this.#requireDisplayForMcp(args.display_id);
      const button: "left" | "right" | "middle" =
        args.button === "right" || args.button === "middle" ? args.button : "left";
      const modifiers = normalizeModifiersList(args.modifiers);

      const startPoint = resolveDisplayCoordinates(display, {
        normX: args.norm_x,
        normY: args.norm_y,
        x: args.x,
        y: args.y,
      });

      const endPoint = resolveDisplayCoordinates(display, {
        normX: args.end_norm_x,
        normY: args.end_norm_y,
        x: args.end_x,
        y: args.end_y,
      });

      if (args.action === "move" && !startPoint) {
        throw new Error("desktop_mouse action='move' requires (norm_x, norm_y) or logical (x, y)");
      }
      if (args.action === "drag" && (!startPoint || !endPoint)) {
        throw new Error(
          "desktop_mouse action='drag' requires both start ((norm_x, norm_y) or (x, y)) and end ((end_norm_x, end_norm_y) or (end_x, end_y)) coordinates",
        );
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
      const events: DesktopHelperEnrichedInputEvent[] = [];

      if (args.action === "drag") {
        events.push(
          { kind: "mouse", action: "move", ...withCoords(startPoint), ...modField },
          { kind: "mouse", action: "down", button, ...withCoords(startPoint), ...modField },
          { kind: "mouse", action: "move", ...withCoords(endPoint), ...modField },
          { kind: "mouse", action: "up", button, ...withCoords(endPoint), ...modField },
        );
      } else if (args.action === "scroll") {
        const scrollX = typeof args.scroll_x === "number" && Number.isFinite(args.scroll_x) ? args.scroll_x : 0;
        const scrollY = typeof args.scroll_y === "number" && Number.isFinite(args.scroll_y) ? args.scroll_y : 0;
        if (startPoint) {
          events.push({ kind: "mouse", action: "move", ...withCoords(startPoint), ...modField });
        }
        events.push({
          kind: "mouse",
          action: "scroll",
          scrollX,
          scrollY,
          ...withCoords(startPoint),
          ...modField,
        });
      } else if (args.action === "move") {
        events.push({ kind: "mouse", action: "move", ...withCoords(startPoint), ...modField });
      } else {
        // click | double_click | down | up
        events.push({
          kind: "mouse",
          action: args.action,
          button,
          ...withCoords(startPoint),
          ...modField,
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
        ...(modifiers.length > 0 ? { modifiers } : {}),
        ...(startPoint ? { point: startPoint } : {}),
        ...(endPoint ? { end_point: endPoint } : {}),
      };
    });
  }

  async mcpKeyboard(args: DesktopMcpKeyboardArgs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.#withMcpActivity(async () => {
      signal?.throwIfAborted();
      this.#assertMcpControlAllowed("desktop_keyboard");

      const events: DesktopHelperEnrichedInputEvent[] = [];

      if (args.action === "type") {
        if (typeof args.text !== "string" || args.text.length === 0) {
          throw new Error("desktop_keyboard action='type' requires a non-empty text string");
        }
        if (args.text.length > 16_384) {
          throw new Error("desktop_keyboard text exceeds 16384 character single-call limit");
        }
        // Split cleanly along Unicode code points into <= 4096-char RemoteDesktopInputEvent chunks.
        const chars = [...args.text];
        let chunk = "";
        for (const ch of chars) {
          if (chunk.length + ch.length > 4096) {
            events.push({ kind: "text", text: chunk });
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        if (chunk.length > 0) {
          events.push({ kind: "text", text: chunk });
        }
        await this.#helper.sendInput({ events });
        return {
          ok: true,
          action: "type",
          characters: chars.length,
        };
      }

      if (args.action === "press") {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          throw new Error("desktop_keyboard action='press' requires a non-empty key");
        }
        const modifiers = normalizeModifiersList(args.modifiers);
        events.push({
          kind: "key",
          action: "press",
          key,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
        await this.#helper.sendInput({ events });
        return {
          ok: true,
          action: "press",
          key,
          ...(modifiers.length > 0 ? { modifiers } : {}),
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
        events.push({
          kind: "key",
          action: "press",
          key: primaryKey,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
        await this.#helper.sendInput({ events });
        return {
          ok: true,
          action: "hotkey",
          key: primaryKey,
          modifiers,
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
}
