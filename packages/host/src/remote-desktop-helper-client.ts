import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  RemoteDesktopCursorStateSchema,
  RemoteDesktopDisplaySchema,
  RemoteDesktopPermissionsSchema,
  decodeRemoteDesktopAudioPacket,
  decodeRemoteDesktopMediaFrame,
  type RemoteDesktopAudioPacket,
  type RemoteDesktopClipboardPasteMode,
  type RemoteDesktopCodec,
  type RemoteDesktopCursorState,
  type RemoteDesktopDisplay,
  type RemoteDesktopInputEvent,
  type RemoteDesktopMediaFrame,
  type RemoteDesktopPermissions,
} from "@orbis/protocol";

export const DESKTOP_HELPER_MAGIC = Uint8Array.from([0x4f, 0x52, 0x48]); // "ORH"
export const DESKTOP_HELPER_HEADER_BYTES = 8;
export const DESKTOP_HELPER_PACKET_JSON = 1 as const;
export const DESKTOP_HELPER_PACKET_FRAME = 2 as const;
export const DESKTOP_HELPER_PACKET_AUDIO = 3 as const;
export const DESKTOP_HELPER_MAX_PACKET_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DESKTOP_HELPER_IDLE_TIMEOUT_MS = 15_000;
export const DEFAULT_DESKTOP_HELPER_RPC_TIMEOUT_MS = 15_000;

export type DesktopHelperCommandName =
  | "probe"
  | "screenshot"
  | "stream.start"
  | "stream.configure"
  | "stream.stop"
  | "input"
  | "input.release"
  | "clipboard"
  | "windows"
  | "inspect"
  | "annotate";

export interface DesktopHelperWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopHelperWindowInfo {
  windowId: string;
  pid: number;
  appName: string;
  bundleId?: string;
  exePath?: string;
  title: string;
  displayId?: string;
  bounds: DesktopHelperWindowBounds;
  isFocused: boolean;
  isMinimized: boolean;
  layer?: number;
  isSecureFieldFocused?: boolean;
}

export interface DesktopHelperOcrBlock {
  text: string;
  confidence: number;
  normX: number;
  normY: number;
  bounds: DesktopHelperWindowBounds;
}

export interface DesktopHelperProbeResult {
  displays: RemoteDesktopDisplay[];
  permissions: RemoteDesktopPermissions;
  supportedCodecs: RemoteDesktopCodec[];
  sessionLocked?: boolean;
  lastPhysicalInputAgeMs?: number;
  frontmostWindow?: DesktopHelperWindowInfo;
  capabilities?: string[];
}

export interface DesktopHelperScreenshotRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopHelperScreenshotParams {
  displayId?: string;
  region?: DesktopHelperScreenshotRegion;
  maxDimension?: number;
  format?: "jpeg" | "png";
  quality?: number;
  ocr?: boolean;
  showCursor?: boolean;
  excludeApps?: string[];
  maskSecureFields?: boolean;
}

export interface DesktopHelperScreenshotResult {
  displayId: string;
  mimeType: "image/jpeg" | "image/png";
  dataBase64: string;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  scaleFactor: number;
  originX: number;
  originY: number;
  frameHash?: string;
  ocrBlocks?: DesktopHelperOcrBlock[];
  maskedSecureFields?: number;
}

export interface DesktopHelperStreamStartParams {
  displayId?: string;
  maxDimension: number;
  maxFps: number;
  bitrateKbps: number;
  preferredCodecs?: RemoteDesktopCodec[];
  audio?: boolean;
  losslessTiles?: boolean;
}

export interface DesktopHelperStreamStartResult {
  displayId: string;
  codec: RemoteDesktopCodec;
  width?: number;
  height?: number;
}

export interface DesktopHelperStreamConfigureParams {
  displayId?: string;
  maxDimension?: number;
  maxFps?: number;
  bitrateKbps?: number;
  requestKeyframe?: boolean;
  audio?: boolean;
  losslessTiles?: boolean;
}

export type DesktopHelperEnrichedInputEvent = (RemoteDesktopInputEvent | {
  kind: "mouse";
  action: "drag";
  button?: "left" | "right" | "middle";
  displayId?: string;
  normX?: number;
  normY?: number;
  endNormX?: number;
  endNormY?: number;
  endDisplayId?: string;
  durationMs?: number;
  steps?: number;
  modifiers?: Array<"shift" | "ctrl" | "alt" | "meta">;
}) & {
  /** Global virtual-desktop logical X coordinate when resolved by Host. */
  x?: number;
  /** Global virtual-desktop logical Y coordinate when resolved by Host. */
  y?: number;
  /** Global virtual-desktop logical end X coordinate for drag. */
  endX?: number;
  /** Global virtual-desktop logical end Y coordinate for drag. */
  endY?: number;
  /** Display-local logical X coordinate when resolved by Host. */
  displayX?: number;
  /** Display-local logical Y coordinate when resolved by Host. */
  displayY?: number;
  /** Display-local physical pixel X coordinate when resolved by Host. */
  physicalX?: number;
  /** Display-local physical pixel Y coordinate when resolved by Host. */
  physicalY?: number;
  scaleFactor?: number;
  endNormX?: number;
  endNormY?: number;
  endDisplayId?: string;
  durationMs?: number;
  steps?: number;
  allowSecureField?: boolean;
  background?: boolean;
  targetPid?: number;
  windowId?: string;
  checkOcclusion?: boolean;
  preferAx?: boolean;
};

export interface DesktopHelperReleaseInputsParams {
  clearAnnotations?: boolean;
}

export interface DesktopHelperReleaseInputsResult {
  released: boolean;
  clearedAnnotations: boolean;
}

export type DesktopHelperWindowsAction =
  | "list"
  | "activate"
  | "minimize"
  | "restore"
  | "close"
  | "move_resize"
  | "open_url"
  | "launch_app";

export interface DesktopHelperWindowsParams {
  action: DesktopHelperWindowsAction;
  windowId?: string | number;
  pid?: number;
  appName?: string;
  title?: string;
  includeMinimized?: boolean;
  bounds?: Partial<DesktopHelperWindowBounds>;
  url?: string;
  app?: string;
  background?: boolean;
}

export interface DesktopHelperWindowsResult {
  ok?: boolean;
  action?: string;
  windows?: DesktopHelperWindowInfo[];
  window?: DesktopHelperWindowInfo;
  appliedBounds?: DesktopHelperWindowBounds;
  url?: string;
  app?: string;
}

export type DesktopHelperInspectAction = "tree" | "press" | "focus" | "set_value";

export interface DesktopHelperInspectNode {
  path: string;
  depth: number;
  role: string;
  subrole?: string;
  title: string;
  description?: string;
  value?: string;
  isSecure?: boolean;
  enabled: boolean;
  focused: boolean;
  bounds?: DesktopHelperWindowBounds;
  actions?: string[];
}

export interface DesktopHelperInspectParams {
  action: DesktopHelperInspectAction;
  windowId?: string | number;
  pid?: number;
  appName?: string;
  title?: string;
  maxDepth?: number;
  maxNodes?: number;
  query?: string;
  elementPath?: string;
  expectedRole?: string;
  expectedTitle?: string;
  value?: string;
  background?: boolean;
}

export interface DesktopHelperInspectResult {
  ok?: boolean;
  action?: string;
  window?: DesktopHelperWindowInfo;
  dialogScoped?: boolean;
  truncated?: boolean;
  nodes?: DesktopHelperInspectNode[];
  path?: string;
  role?: string;
  title?: string;
}

export interface DesktopHelperAnnotateShape {
  kind: "circle" | "box" | "arrow" | "label";
  x: number;
  y: number;
  width?: number;
  height?: number;
  radius?: number;
  toX?: number;
  toY?: number;
  color?: string;
  label?: string;
}

export interface DesktopHelperAnnotateParams {
  displayId?: string;
  clear?: boolean;
  ttlMs?: number;
  shapes?: DesktopHelperAnnotateShape[];
}

export interface DesktopHelperAnnotateResult {
  ok: boolean;
  displayId: string;
  shapesCount: number;
  cleared: boolean;
  ttlMs: number;
  captureExcluded: boolean;
}

export interface DesktopHelperInputParams {
  displayId?: string;
  events: DesktopHelperEnrichedInputEvent[];
}

export interface DesktopHelperClipboardParams {
  action: "read" | "write" | "write_files";
  text?: string;
  paths?: string[];
  paste?: boolean;
  pasteMode?: RemoteDesktopClipboardPasteMode;
}

export interface DesktopHelperClipboardResult {
  text?: string;
  paths?: string[];
  pasted?: boolean;
}

export interface DesktopHelperCallbacks {
  onFrame?: (rawOrbdFrame: Uint8Array, decoded: RemoteDesktopMediaFrame) => void;
  onAudio?: (rawOrbaPacket: Uint8Array, decoded: RemoteDesktopAudioPacket) => void;
  onCursor?: (cursor: RemoteDesktopCursorState) => void;
  onUnexpectedExit?: (reason: string) => void;
}

export interface DesktopHelperDriver {
  readonly isRunning: boolean;
  probe(): Promise<DesktopHelperProbeResult>;
  screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult>;
  startStream(params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult>;
  configureStream(params: DesktopHelperStreamConfigureParams): Promise<void>;
  stopStream(): Promise<void>;
  sendInput(params: DesktopHelperInputParams): Promise<void>;
  sendInputFast?(params: DesktopHelperInputParams): boolean;
  releaseInputs?(params?: DesktopHelperReleaseInputsParams): Promise<DesktopHelperReleaseInputsResult>;
  clipboard(params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult>;
  windows?(params: DesktopHelperWindowsParams): Promise<DesktopHelperWindowsResult>;
  inspect?(params: DesktopHelperInspectParams): Promise<DesktopHelperInspectResult>;
  annotate?(params: DesktopHelperAnnotateParams): Promise<DesktopHelperAnnotateResult>;
  setCallbacks(callbacks: DesktopHelperCallbacks): void;
  stop(): Promise<void>;
}

export interface SpawnedHelperProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (err: Error) => void): this;
  once(event: "close" | "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  removeAllListeners?(event?: string): this;
}

export type DesktopHelperProcessSpawner = (executablePath: string) => SpawnedHelperProcess;

export type DesktopHelperPacketKind =
  | typeof DESKTOP_HELPER_PACKET_JSON
  | typeof DESKTOP_HELPER_PACKET_FRAME
  | typeof DESKTOP_HELPER_PACKET_AUDIO;

/**
 * Encodes an 8-byte `"ORH"` length-prefixed packet produced by `orbis-desktop-helper`.
 * - Bytes 0..2: `"ORH"` (`0x4f, 0x52, 0x48`)
 * - Byte 3: `kind` (`1` = UTF-8 JSON, `2` = `"ORBD"` binary video frame, `3` = `"ORBA"` binary audio packet)
 * - Bytes 4..7: `uint32` Big-Endian payload length
 */
export function encodeDesktopHelperPacket(
  kind: DesktopHelperPacketKind,
  payload: Uint8Array,
): Buffer {
  if (payload.byteLength > DESKTOP_HELPER_MAX_PACKET_BYTES) {
    throw new Error(`Helper packet exceeds maximum size (${payload.byteLength} bytes)`);
  }
  const out = Buffer.allocUnsafe(DESKTOP_HELPER_HEADER_BYTES + payload.byteLength);
  out[0] = DESKTOP_HELPER_MAGIC[0]!;
  out[1] = DESKTOP_HELPER_MAGIC[1]!;
  out[2] = DESKTOP_HELPER_MAGIC[2]!;
  out[3] = kind;
  out.writeUInt32BE(payload.byteLength, 4);
  out.set(payload, DESKTOP_HELPER_HEADER_BYTES);
  return out;
}

export interface ParsedDesktopHelperPacket {
  kind: DesktopHelperPacketKind;
  payload: Buffer;
}

/**
 * Streaming parser for 8-byte `"ORH"` length-prefixed packets from `orbis-desktop-helper` stdout.
 */
export class DesktopHelperPacketParser {
  #buffer: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): ParsedDesktopHelperPacket[] {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.#buffer = this.#buffer.length === 0 ? incoming : Buffer.concat([this.#buffer, incoming]);

    const packets: ParsedDesktopHelperPacket[] = [];
    let offset = 0;
    while (this.#buffer.length - offset >= DESKTOP_HELPER_HEADER_BYTES) {
      if (
        this.#buffer[offset] !== DESKTOP_HELPER_MAGIC[0] ||
        this.#buffer[offset + 1] !== DESKTOP_HELPER_MAGIC[1] ||
        this.#buffer[offset + 2] !== DESKTOP_HELPER_MAGIC[2]
      ) {
        throw new Error("Invalid ORH packet magic from orbis-desktop-helper");
      }
      const kind = this.#buffer[offset + 3];
      if (
        kind !== DESKTOP_HELPER_PACKET_JSON &&
        kind !== DESKTOP_HELPER_PACKET_FRAME &&
        kind !== DESKTOP_HELPER_PACKET_AUDIO
      ) {
        throw new Error(`Invalid ORH packet kind from orbis-desktop-helper: ${String(kind)}`);
      }
      const payloadLength = this.#buffer.readUInt32BE(offset + 4);
      if (payloadLength > DESKTOP_HELPER_MAX_PACKET_BYTES) {
        throw new Error(`Oversized ORH packet from orbis-desktop-helper: ${payloadLength} bytes`);
      }
      const totalPacketLength = DESKTOP_HELPER_HEADER_BYTES + payloadLength;
      if (this.#buffer.length - offset < totalPacketLength) {
        break;
      }
      const payloadStart = offset + DESKTOP_HELPER_HEADER_BYTES;
      const payload = Buffer.from(this.#buffer.subarray(payloadStart, payloadStart + payloadLength));
      packets.push({ kind, payload });
      offset += totalPacketLength;
    }

    if (offset > 0) {
      this.#buffer = offset === this.#buffer.length
        ? Buffer.alloc(0)
        : Buffer.from(this.#buffer.subarray(offset));
    }
    return packets;
  }

  reset(): void {
    this.#buffer = Buffer.alloc(0);
  }
}

export interface ResolveDesktopHelperOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  moduleDir?: string;
  exists?: (candidate: string) => boolean;
}

function extractMacAppBundleRoot(targetPath: string): string | undefined {
  const normalized = targetPath.replace(/\\/g, "/");
  const marker = ".app/Contents/";
  const idx = normalized.indexOf(marker);
  if (idx === -1) return undefined;
  return normalized.slice(0, idx + 4);
}

/**
 * Resolves the native `orbis-desktop-helper` executable path across macOS, Windows, and Linux.
 */
export function resolveDesktopHelperExecutable(options: ResolveDesktopHelperOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const osPlatform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const moduleDir = options.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const exists = options.exists ?? existsSync;

  const pathImpl = osPlatform === "win32" && (/^[a-zA-Z]:[\\/]/u.test(execPath) || execPath.includes("\\"))
    ? win32
    : posix;

  const envOverride = env.ORBIS_DESKTOP_HELPER_PATH?.trim();
  if (envOverride) {
    const ovImpl = /^[a-zA-Z]:[\\/]/u.test(envOverride) || envOverride.includes("\\") ? win32 : pathImpl;
    const resolvedOverride = ovImpl.resolve(envOverride);
    if (exists(resolvedOverride)) return resolvedOverride;
    return undefined;
  }

  const candidates: string[] = [];
  const addCandidate = (p: string | undefined) => {
    if (!p) return;
    const resolved = pathImpl.resolve(p);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  if (osPlatform === "darwin") {
    for (const source of [execPath, moduleDir, process.argv[1] ?? ""]) {
      const appBundle = extractMacAppBundleRoot(source);
      if (appBundle) {
        addCandidate(posix.join(appBundle, "Contents", "MacOS", "orbis-desktop-helper"));
        addCandidate(posix.join(appBundle, "Contents", "Helpers", "orbis-desktop-helper"));
        addCandidate(posix.join(appBundle, "Contents", "Resources", "orbis-desktop-helper"));
      }
    }
    if (env.ORBIS_HOST_DIR?.trim()) {
      addCandidate(posix.join(env.ORBIS_HOST_DIR.trim(), "orbis-desktop-helper"));
    }
    addCandidate(posix.join(posix.dirname(execPath), "orbis-desktop-helper"));
    addCandidate(pathImpl.join(moduleDir, "..", "..", "windows-host", "build", "orbis-desktop-helper"));
    addCandidate(pathImpl.join(moduleDir, "..", "..", "windows-host", "build", "helper-bin", "orbis-desktop-helper"));
    addCandidate(
      pathImpl.join(moduleDir, "..", "..", "windows-host", "build", "OrbisHost.app", "Contents", "MacOS", "orbis-desktop-helper"),
    );
    addCandidate(
      pathImpl.join(moduleDir, "..", "..", "windows-host", "build", "Orbis Host.app", "Contents", "MacOS", "orbis-desktop-helper"),
    );
    addCandidate(pathImpl.join(moduleDir, "..", "..", "windows-host", "macos", "build", "orbis-desktop-helper"));
  } else if (osPlatform === "win32") {
    if (env.ORBIS_HOST_DIR?.trim()) {
      addCandidate(pathImpl.join(env.ORBIS_HOST_DIR.trim(), "orbis-desktop-helper.exe"));
    }
    addCandidate(pathImpl.join(pathImpl.dirname(execPath), "orbis-desktop-helper.exe"));
    addCandidate(pathImpl.join(pathImpl.dirname(execPath), "..", "..", "orbis-desktop-helper.exe"));
    if (process.argv[1]) {
      const argImpl = /^[a-zA-Z]:[\\/]/u.test(process.argv[1]) || process.argv[1].includes("\\") ? win32 : pathImpl;
      addCandidate(argImpl.join(argImpl.dirname(process.argv[1]), "orbis-desktop-helper.exe"));
      addCandidate(argImpl.join(argImpl.dirname(process.argv[1]), "..", "orbis-desktop-helper.exe"));
    }
    const modImpl = /^[a-zA-Z]:[\\/]/u.test(moduleDir) || moduleDir.includes("\\") ? win32 : pathImpl;
    addCandidate(modImpl.join(moduleDir, "..", "..", "orbis-desktop-helper.exe"));
    addCandidate(modImpl.join(moduleDir, "..", "..", "..", "orbis-desktop-helper.exe"));
    addCandidate(modImpl.join(moduleDir, "..", "..", "..", "..", "orbis-desktop-helper.exe"));
    addCandidate(modImpl.join(moduleDir, "..", "..", "windows-host", "build", "Release", "orbis-desktop-helper.exe"));
    addCandidate(modImpl.join(moduleDir, "..", "..", "windows-host", "build", "orbis-desktop-helper.exe"));
  } else {
    if (env.ORBIS_HOST_DIR?.trim()) {
      addCandidate(posix.join(env.ORBIS_HOST_DIR.trim(), "orbis-desktop-helper"));
    }
    addCandidate(posix.join(posix.dirname(execPath), "orbis-desktop-helper"));
    addCandidate("/usr/local/bin/orbis-desktop-helper");
    addCandidate("/usr/bin/orbis-desktop-helper");
  }

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

interface PendingRpc {
  readonly cmd: DesktopHelperCommandName;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RemoteDesktopHelperClientOptions {
  /** Optional explicit helper binary path. */
  executablePath?: string;
  /** Optional custom resolver options (env, platform, execPath). */
  resolveOptions?: ResolveDesktopHelperOptions;
  /** Optional custom process spawner for unit testing the binary ORH framing & idle lifecycle. */
  spawnProcess?: DesktopHelperProcessSpawner;
  /** Idle timeout in ms before automatically killing helper when no stream or RPC is active (default 15_000). */
  idleTimeoutMs?: number;
  /** Per-command RPC timeout in ms (default 15_000). */
  rpcTimeoutMs?: number;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseHelperBounds(raw: unknown): DesktopHelperWindowBounds | undefined {
  if (!isRecord(raw)) return undefined;
  const x = typeof raw.x === "number" && Number.isFinite(raw.x) ? Math.round(raw.x) : undefined;
  const y = typeof raw.y === "number" && Number.isFinite(raw.y) ? Math.round(raw.y) : undefined;
  const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? Math.max(1, Math.round(raw.width)) : undefined;
  const height = typeof raw.height === "number" && Number.isFinite(raw.height) ? Math.max(1, Math.round(raw.height)) : undefined;
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
  return { x, y, width, height };
}

function parseHelperWindowInfo(raw: unknown): DesktopHelperWindowInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const windowId = typeof raw.windowId === "string"
    ? raw.windowId
    : typeof raw.windowId === "number"
      ? String(Math.round(raw.windowId))
      : "";
  const pid = typeof raw.pid === "number" && Number.isFinite(raw.pid) ? Math.round(raw.pid) : 0;
  const bounds = parseHelperBounds(raw.bounds) ?? { x: 0, y: 0, width: 1, height: 1 };
  if (!windowId && pid <= 0) return undefined;
  return {
    windowId: windowId || String(pid),
    pid,
    appName: typeof raw.appName === "string" ? raw.appName : "",
    ...(typeof raw.bundleId === "string" && raw.bundleId ? { bundleId: raw.bundleId } : {}),
    ...(typeof raw.exePath === "string" && raw.exePath ? { exePath: raw.exePath } : {}),
    title: typeof raw.title === "string" ? raw.title : "",
    ...(typeof raw.displayId === "string" && raw.displayId ? { displayId: raw.displayId } : {}),
    bounds,
    isFocused: raw.isFocused === true,
    isMinimized: raw.isMinimized === true,
    ...(typeof raw.layer === "number" && Number.isFinite(raw.layer) ? { layer: Math.round(raw.layer) } : {}),
    ...(typeof raw.isSecureFieldFocused === "boolean" ? { isSecureFieldFocused: raw.isSecureFieldFocused } : {}),
  };
}

function parseHelperOcrBlock(raw: unknown): DesktopHelperOcrBlock | undefined {
  if (!isRecord(raw) || typeof raw.text !== "string" || !raw.text.trim()) return undefined;
  const bounds = parseHelperBounds(raw.bounds) ?? { x: 0, y: 0, width: 1, height: 1 };
  return {
    text: raw.text,
    confidence: typeof raw.confidence === "number" && Number.isFinite(raw.confidence) ? raw.confidence : 1,
    normX: typeof raw.normX === "number" && Number.isFinite(raw.normX) ? raw.normX : 0,
    normY: typeof raw.normY === "number" && Number.isFinite(raw.normY) ? raw.normY : 0,
    bounds,
  };
}

function parseHelperInspectNode(raw: unknown): DesktopHelperInspectNode | undefined {
  if (!isRecord(raw) || typeof raw.path !== "string" || !raw.path) return undefined;
  const bounds = parseHelperBounds(raw.bounds);
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((a): a is string => typeof a === "string")
    : undefined;
  return {
    path: raw.path,
    depth: typeof raw.depth === "number" && Number.isFinite(raw.depth) ? Math.max(0, Math.round(raw.depth)) : 0,
    role: typeof raw.role === "string" && raw.role ? raw.role : "Unknown",
    ...(typeof raw.subrole === "string" && raw.subrole ? { subrole: raw.subrole } : {}),
    title: typeof raw.title === "string" ? raw.title : "",
    ...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
    ...(typeof raw.value === "string" && raw.value ? { value: raw.value } : {}),
    ...(raw.isSecure === true ? { isSecure: true } : {}),
    enabled: raw.enabled !== false,
    focused: raw.focused === true,
    ...(bounds ? { bounds } : {}),
    ...(actions && actions.length > 0 ? { actions } : {}),
  };
}

/**
 * On-demand client for `orbis-desktop-helper`.
 * Spawns the native helper process only when needed and kills it after `idleTimeoutMs`
 * of inactivity (no active stream and zero pending RPCs) so idle memory footprint is 0 bytes.
 */
export class RemoteDesktopHelperClient implements DesktopHelperDriver {
  readonly #options: RemoteDesktopHelperClientOptions;
  readonly #idleTimeoutMs: number;
  readonly #rpcTimeoutMs: number;
  readonly #pending = new Map<string, PendingRpc>();
  readonly #parser = new DesktopHelperPacketParser();

  #callbacks: DesktopHelperCallbacks = {};
  #child: SpawnedHelperProcess | undefined;
  #nextRpcId = 1;
  #inFlightRpcCount = 0;
  #streamActive = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #stoppingPromise: Promise<void> | undefined;
  #stderrTail = "";

  constructor(options: RemoteDesktopHelperClientOptions = {}) {
    this.#options = options;
    this.#idleTimeoutMs = Math.max(10, options.idleTimeoutMs ?? DEFAULT_DESKTOP_HELPER_IDLE_TIMEOUT_MS);
    this.#rpcTimeoutMs = Math.max(100, options.rpcTimeoutMs ?? DEFAULT_DESKTOP_HELPER_RPC_TIMEOUT_MS);
  }

  get isRunning(): boolean {
    return this.#child !== undefined && this.#stoppingPromise === undefined;
  }

  setCallbacks(callbacks: DesktopHelperCallbacks): void {
    this.#callbacks = callbacks;
  }

  async probe(): Promise<DesktopHelperProbeResult> {
    const raw = await this.#call("probe", {});
    const obj = isRecord(raw) ? raw : {};
    const rawDisplays = Array.isArray(obj.displays) ? obj.displays : [];
    const displays: RemoteDesktopDisplay[] = [];
    for (const item of rawDisplays) {
      const parsed = RemoteDesktopDisplaySchema.safeParse(item);
      if (parsed.success) displays.push(parsed.data);
    }
    const parsedPerms = RemoteDesktopPermissionsSchema.safeParse(obj.permissions);
    const permissions: RemoteDesktopPermissions = parsedPerms.success
      ? parsedPerms.data
      : { screenRecording: "unknown", accessibility: "unknown" };
    const rawCodecs = Array.isArray(obj.supportedCodecs) ? obj.supportedCodecs : [];
    const supportedCodecs: RemoteDesktopCodec[] = rawCodecs.filter(
      (c): c is RemoteDesktopCodec => c === "h264" || c === "jpeg",
    );
    const rawCaps = Array.isArray(obj.capabilities) ? obj.capabilities : undefined;
    const capabilities = rawCaps?.filter((c): c is string => typeof c === "string");
    const frontmostWindow = isRecord(obj.frontmostWindow)
      ? parseHelperWindowInfo(obj.frontmostWindow)
      : undefined;
    return {
      displays,
      permissions,
      supportedCodecs: supportedCodecs.length > 0 ? supportedCodecs : ["h264", "jpeg"],
      ...(typeof obj.sessionLocked === "boolean" ? { sessionLocked: obj.sessionLocked } : {}),
      ...(typeof obj.lastPhysicalInputAgeMs === "number" && Number.isFinite(obj.lastPhysicalInputAgeMs)
        ? { lastPhysicalInputAgeMs: Math.max(0, Math.round(obj.lastPhysicalInputAgeMs)) }
        : {}),
      ...(frontmostWindow ? { frontmostWindow } : {}),
      ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
    };
  }

  async screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    const raw = await this.#call("screenshot", {
      ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
      ...(params.region !== undefined ? { region: params.region } : {}),
      ...(params.maxDimension !== undefined ? { maxDimension: params.maxDimension } : {}),
      ...(params.format !== undefined ? { format: params.format } : {}),
      ...(params.quality !== undefined ? { quality: params.quality } : {}),
      ...(params.ocr !== undefined ? { ocr: params.ocr } : {}),
      ...(params.showCursor !== undefined ? { showCursor: params.showCursor } : {}),
      ...(params.excludeApps !== undefined && params.excludeApps.length > 0 ? { excludeApps: params.excludeApps } : {}),
      ...(params.maskSecureFields !== undefined ? { maskSecureFields: params.maskSecureFields } : {}),
    });
    if (!isRecord(raw)) {
      throw new Error("Invalid screenshot response from orbis-desktop-helper");
    }
    const dataBase64 = typeof raw.dataBase64 === "string"
      ? raw.dataBase64
      : typeof raw.data === "string"
        ? raw.data
        : "";
    if (!dataBase64) {
      throw new Error("Empty screenshot payload from orbis-desktop-helper");
    }
    const mimeType: "image/jpeg" | "image/png" =
      raw.mimeType === "image/png" || raw.format === "png" ? "image/png" : "image/jpeg";
    const nestedDisplay = isRecord(raw.display) ? raw.display : undefined;
    const width = typeof raw.width === "number" && raw.width > 0 ? Math.round(raw.width) : 1;
    const height = typeof raw.height === "number" && raw.height > 0 ? Math.round(raw.height) : 1;
    const logicalWidth =
      typeof raw.logicalWidth === "number" && raw.logicalWidth > 0
        ? Math.round(raw.logicalWidth)
        : typeof nestedDisplay?.width === "number" && nestedDisplay.width > 0
          ? Math.round(nestedDisplay.width)
          : width;
    const logicalHeight =
      typeof raw.logicalHeight === "number" && raw.logicalHeight > 0
        ? Math.round(raw.logicalHeight)
        : typeof nestedDisplay?.height === "number" && nestedDisplay.height > 0
          ? Math.round(nestedDisplay.height)
          : height;
    const scaleFactor =
      typeof raw.scaleFactor === "number" && raw.scaleFactor > 0
        ? raw.scaleFactor
        : typeof nestedDisplay?.scaleFactor === "number" && nestedDisplay.scaleFactor > 0
          ? nestedDisplay.scaleFactor
          : 1;
    const originX =
      typeof raw.originX === "number" && Number.isFinite(raw.originX)
        ? Math.round(raw.originX)
        : typeof nestedDisplay?.originX === "number" && Number.isFinite(nestedDisplay.originX)
          ? Math.round(nestedDisplay.originX)
          : 0;
    const originY =
      typeof raw.originY === "number" && Number.isFinite(raw.originY)
        ? Math.round(raw.originY)
        : typeof nestedDisplay?.originY === "number" && Number.isFinite(nestedDisplay.originY)
          ? Math.round(nestedDisplay.originY)
          : 0;
    const displayId =
      typeof raw.displayId === "string" && raw.displayId
        ? raw.displayId
        : typeof nestedDisplay?.id === "string" && nestedDisplay.id
          ? nestedDisplay.id
          : (params.displayId ?? "1");

    const frameHash = typeof raw.frameHash === "string" && raw.frameHash.trim()
      ? raw.frameHash.trim()
      : undefined;
    const ocrBlocks = Array.isArray(raw.ocrBlocks)
      ? raw.ocrBlocks.map(parseHelperOcrBlock).filter((b): b is DesktopHelperOcrBlock => b !== undefined)
      : undefined;
    const maskedSecureFields =
      typeof raw.maskedSecureFields === "number" && Number.isFinite(raw.maskedSecureFields)
        ? Math.max(0, Math.round(raw.maskedSecureFields))
        : undefined;

    return {
      displayId,
      mimeType,
      dataBase64,
      width,
      height,
      logicalWidth,
      logicalHeight,
      scaleFactor,
      originX,
      originY,
      ...(frameHash ? { frameHash } : {}),
      ...(ocrBlocks ? { ocrBlocks } : {}),
      ...(maskedSecureFields !== undefined ? { maskedSecureFields } : {}),
    };
  }

  async startStream(params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
    this.#streamActive = true;
    this.#clearIdleTimer();
    let raw: unknown;
    try {
      raw = await this.#call("stream.start", {
        ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
        maxDimension: params.maxDimension,
        maxFps: params.maxFps,
        bitrateKbps: params.bitrateKbps,
        ...(params.preferredCodecs !== undefined && params.preferredCodecs[0] !== undefined
          ? { codec: params.preferredCodecs[0], preferredCodecs: params.preferredCodecs }
          : {}),
        ...(params.audio !== undefined ? { audio: params.audio } : {}),
        ...(params.losslessTiles !== undefined ? { losslessTiles: params.losslessTiles } : {}),
      });
    } catch (err) {
      this.#streamActive = false;
      this.#refreshIdleTimer();
      throw err;
    }
    this.#clearIdleTimer();
    const obj = isRecord(raw) ? raw : {};
    const codec: RemoteDesktopCodec = obj.codec === "jpeg" ? "jpeg" : "h264";
    const displayId = typeof obj.displayId === "string" && obj.displayId ? obj.displayId : (params.displayId ?? "1");
    return {
      displayId,
      codec,
      ...(typeof obj.width === "number" && obj.width > 0 ? { width: Math.round(obj.width) } : {}),
      ...(typeof obj.height === "number" && obj.height > 0 ? { height: Math.round(obj.height) } : {}),
    };
  }

  async configureStream(params: DesktopHelperStreamConfigureParams): Promise<void> {
    await this.#call("stream.configure", {
      ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
      ...(params.maxDimension !== undefined ? { maxDimension: params.maxDimension } : {}),
      ...(params.maxFps !== undefined ? { maxFps: params.maxFps } : {}),
      ...(params.bitrateKbps !== undefined ? { bitrateKbps: params.bitrateKbps } : {}),
      ...(params.requestKeyframe !== undefined ? { requestKeyframe: params.requestKeyframe } : {}),
      ...(params.audio !== undefined ? { audio: params.audio } : {}),
      ...(params.losslessTiles !== undefined ? { losslessTiles: params.losslessTiles } : {}),
    });
  }

  async stopStream(): Promise<void> {
    const hadChild = this.#child !== undefined;
    this.#streamActive = false;
    if (!hadChild) return;
    try {
      await this.#call("stream.stop", {});
    } catch {
      // Helper may have already exited; ensure idle timer reaps if still running.
    } finally {
      this.#streamActive = false;
      this.#refreshIdleTimer();
    }
  }

  async sendInput(params: DesktopHelperInputParams): Promise<void> {
    await this.#call("input", {
      ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
      events: params.events,
    });
  }

  /**
   * Zero-wait fire-and-forget input write when the helper process is already alive.
   * Avoids RPC id/timer allocation and stdout round-trip contention behind video frames.
   */
  sendInputFast(params: DesktopHelperInputParams): boolean {
    if (this.#stoppingPromise !== undefined || !this.#child?.stdin || this.#child.stdin.destroyed) {
      return false;
    }
    this.#clearIdleTimer();
    const payload = {
      cmd: "input",
      params: {
        ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
        events: params.events,
      },
    };
    try {
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
      this.#refreshIdleTimer();
      return true;
    } catch {
      return false;
    }
  }

  async clipboard(params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    const raw = await this.#call("clipboard", {
      action: params.action,
      ...(params.text !== undefined ? { text: params.text } : {}),
      ...(params.paths !== undefined ? { paths: params.paths } : {}),
      ...(params.paste !== undefined ? { paste: params.paste } : {}),
      ...(params.pasteMode !== undefined ? { pasteMode: params.pasteMode } : {}),
    });
    const obj = isRecord(raw) ? raw : {};
    const paths = Array.isArray(obj.paths)
      ? obj.paths.filter((item): item is string => typeof item === "string" && item.length > 0)
      : undefined;
    return {
      ...(typeof obj.text === "string" ? { text: obj.text } : {}),
      ...(paths !== undefined ? { paths } : {}),
      ...(typeof obj.pasted === "boolean" ? { pasted: obj.pasted } : {}),
    };
  }

  async releaseInputs(params: DesktopHelperReleaseInputsParams = {}): Promise<DesktopHelperReleaseInputsResult> {
    const raw = await this.#call("input.release", {
      ...(params.clearAnnotations !== undefined ? { clearAnnotations: params.clearAnnotations } : {}),
    });
    const obj = isRecord(raw) ? raw : {};
    return {
      released: obj.released !== false,
      clearedAnnotations: obj.clearedAnnotations !== false,
    };
  }

  async windows(params: DesktopHelperWindowsParams): Promise<DesktopHelperWindowsResult> {
    const raw = await this.#call("windows", {
      action: params.action,
      ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
      ...(params.pid !== undefined ? { pid: params.pid } : {}),
      ...(params.appName !== undefined ? { appName: params.appName } : {}),
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.includeMinimized !== undefined ? { includeMinimized: params.includeMinimized } : {}),
      ...(params.bounds !== undefined ? { bounds: params.bounds } : {}),
      ...(params.url !== undefined ? { url: params.url } : {}),
      ...(params.app !== undefined ? { app: params.app } : {}),
      ...(params.background !== undefined ? { background: params.background } : {}),
    });
    const obj = isRecord(raw) ? raw : {};
    const windows = Array.isArray(obj.windows)
      ? obj.windows.map(parseHelperWindowInfo).filter((w): w is DesktopHelperWindowInfo => w !== undefined)
      : undefined;
    const window = isRecord(obj.window) ? parseHelperWindowInfo(obj.window) : undefined;
    const appliedBounds = isRecord(obj.appliedBounds) ? parseHelperBounds(obj.appliedBounds) : undefined;
    return {
      ...(typeof obj.ok === "boolean" ? { ok: obj.ok } : {}),
      ...(typeof obj.action === "string" ? { action: obj.action } : {}),
      ...(windows ? { windows } : {}),
      ...(window ? { window } : {}),
      ...(appliedBounds ? { appliedBounds } : {}),
      ...(typeof obj.url === "string" ? { url: obj.url } : {}),
      ...(typeof obj.app === "string" ? { app: obj.app } : {}),
    };
  }

  async inspect(params: DesktopHelperInspectParams): Promise<DesktopHelperInspectResult> {
    const raw = await this.#call("inspect", {
      action: params.action,
      ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
      ...(params.pid !== undefined ? { pid: params.pid } : {}),
      ...(params.appName !== undefined ? { appName: params.appName } : {}),
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.maxDepth !== undefined ? { maxDepth: params.maxDepth } : {}),
      ...(params.maxNodes !== undefined ? { maxNodes: params.maxNodes } : {}),
      ...(params.query !== undefined ? { query: params.query } : {}),
      ...(params.elementPath !== undefined ? { elementPath: params.elementPath } : {}),
      ...(params.expectedRole !== undefined ? { expectedRole: params.expectedRole } : {}),
      ...(params.expectedTitle !== undefined ? { expectedTitle: params.expectedTitle } : {}),
      ...(params.value !== undefined ? { value: params.value } : {}),
      ...(params.background !== undefined ? { background: params.background } : {}),
    });
    const obj = isRecord(raw) ? raw : {};
    const window = isRecord(obj.window) ? parseHelperWindowInfo(obj.window) : undefined;
    const nodes = Array.isArray(obj.nodes)
      ? obj.nodes.map(parseHelperInspectNode).filter((n): n is DesktopHelperInspectNode => n !== undefined)
      : undefined;
    return {
      ...(typeof obj.ok === "boolean" ? { ok: obj.ok } : {}),
      ...(typeof obj.action === "string" ? { action: obj.action } : {}),
      ...(window ? { window } : {}),
      ...(typeof obj.dialogScoped === "boolean" ? { dialogScoped: obj.dialogScoped } : {}),
      ...(typeof obj.truncated === "boolean" ? { truncated: obj.truncated } : {}),
      ...(nodes ? { nodes } : {}),
      ...(typeof obj.path === "string" ? { path: obj.path } : {}),
      ...(typeof obj.role === "string" ? { role: obj.role } : {}),
      ...(typeof obj.title === "string" ? { title: obj.title } : {}),
    };
  }

  async annotate(params: DesktopHelperAnnotateParams): Promise<DesktopHelperAnnotateResult> {
    const raw = await this.#call("annotate", {
      ...(params.displayId !== undefined ? { displayId: params.displayId } : {}),
      ...(params.clear !== undefined ? { clear: params.clear } : {}),
      ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      ...(params.shapes !== undefined ? { shapes: params.shapes } : {}),
    });
    const obj = isRecord(raw) ? raw : {};
    return {
      ok: obj.ok !== false,
      displayId: typeof obj.displayId === "string" ? obj.displayId : (params.displayId ?? "primary"),
      shapesCount: typeof obj.shapesCount === "number" ? Math.max(0, Math.round(obj.shapesCount)) : 0,
      cleared: obj.cleared === true,
      ttlMs: typeof obj.ttlMs === "number" ? Math.max(0, Math.round(obj.ttlMs)) : 0,
      captureExcluded: obj.captureExcluded !== false,
    };
  }

  async stop(): Promise<void> {
    this.#clearIdleTimer();
    this.#streamActive = false;
    if (this.#stoppingPromise) return this.#stoppingPromise;
    const child = this.#child;
    if (!child) return;

    this.#child = undefined;
    this.#parser.reset();
    this.#rejectAllPending(new Error("orbis-desktop-helper stopped"));

    const stopping = new Promise<void>((resolveStop) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let hardDeadline: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (hardDeadline !== undefined) clearTimeout(hardDeadline);
        resolveStop();
      };
      child.once("close", finish);
      child.once("exit", finish);
      try {
        child.stdin?.end();
      } catch {
        // ignore closed pipe
      }
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
      if (settled) return;
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 400);
      killTimer.unref?.();
      hardDeadline = setTimeout(finish, 1_000);
      hardDeadline.unref?.();
    }).finally(() => {
      if (this.#stoppingPromise === stopping) {
        this.#stoppingPromise = undefined;
      }
    });
    this.#stoppingPromise = stopping;
    return stopping;
  }

  async #ensureProcess(): Promise<SpawnedHelperProcess> {
    if (this.#stoppingPromise) {
      await this.#stoppingPromise;
    }
    if (this.#child) return this.#child;

    const executable = this.#options.executablePath
      ?? (this.#options.spawnProcess ? "orbis-desktop-helper" : resolveDesktopHelperExecutable(this.#options.resolveOptions));
    if (!executable) {
      throw new Error("orbis-desktop-helper executable not found");
    }

    const spawner: DesktopHelperProcessSpawner = this.#options.spawnProcess ?? ((binPath) =>
      spawn(binPath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }) as ChildProcess);

    const child = spawner(executable);
    this.#child = child;
    this.#stderrTail = "";
    this.#parser.reset();

    child.stdout?.on("data", (chunk: Buffer | Uint8Array) => {
      if (this.#child !== child) return;
      try {
        const packets = this.#parser.push(chunk);
        for (const pkt of packets) {
          this.#handlePacket(pkt);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.#options.log?.(`orbis-desktop-helper framing error: ${message}`);
        this.#handleUnexpectedClose(child, message);
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.#child !== child) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.#stderrTail = (this.#stderrTail + text).slice(-2048);
    });

    child.once("error", (err) => {
      if (this.#child !== child) return;
      this.#handleUnexpectedClose(child, err.message);
    });

    child.once("close", (code, signal) => {
      if (this.#child !== child) return;
      const detail = this.#stderrTail.trim();
      const summary = `orbis-desktop-helper exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`;
      this.#handleUnexpectedClose(child, summary);
    });

    return child;
  }

  #handlePacket(packet: ParsedDesktopHelperPacket): void {
    if (packet.kind === DESKTOP_HELPER_PACKET_FRAME) {
      let decoded: RemoteDesktopMediaFrame;
      try {
        decoded = decodeRemoteDesktopMediaFrame(packet.payload);
      } catch {
        this.#options.log?.("Dropped malformed ORBD media frame from orbis-desktop-helper");
        return;
      }
      this.#callbacks.onFrame?.(packet.payload, decoded);
      return;
    }

    if (packet.kind === DESKTOP_HELPER_PACKET_AUDIO) {
      let decoded: RemoteDesktopAudioPacket;
      try {
        decoded = decodeRemoteDesktopAudioPacket(packet.payload);
      } catch {
        this.#options.log?.("Dropped malformed ORBA audio packet from orbis-desktop-helper");
        return;
      }
      this.#callbacks.onAudio?.(packet.payload, decoded);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(packet.payload.toString("utf8"));
    } catch {
      this.#options.log?.("Dropped malformed JSON packet from orbis-desktop-helper");
      return;
    }
    if (!isRecord(parsed)) return;

    if (typeof parsed.id === "string") {
      const pending = this.#pending.get(parsed.id);
      if (!pending) return;
      this.#pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.ok === false) {
        const errMsg = typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : `Helper command ${pending.cmd} failed`;
        pending.reject(new Error(errMsg));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    if (parsed.event === "cursor" && isRecord(parsed.cursor)) {
      const cursorParsed = RemoteDesktopCursorStateSchema.safeParse(parsed.cursor);
      if (cursorParsed.success) {
        this.#callbacks.onCursor?.(cursorParsed.data);
      }
    }
  }

  #handleUnexpectedClose(child: SpawnedHelperProcess, reason: string): void {
    if (this.#child !== child) return;
    this.#child = undefined;
    this.#clearIdleTimer();
    this.#parser.reset();
    const wasStreaming = this.#streamActive;
    const hadPending = this.#pending.size > 0;
    this.#streamActive = false;
    this.#rejectAllPending(new Error(reason));
    if (wasStreaming || hadPending) {
      this.#callbacks.onUnexpectedExit?.(reason);
    }
  }

  #rejectAllPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(error);
    }
  }

  async #call(cmd: DesktopHelperCommandName, params: Record<string, unknown>): Promise<unknown> {
    this.#inFlightRpcCount += 1;
    this.#clearIdleTimer();
    try {
      const child = await this.#ensureProcess();
      if (!child.stdin) {
        throw new Error("orbis-desktop-helper stdin is unavailable");
      }
      const id = `rpc-${this.#nextRpcId++}`;
      const line = `${JSON.stringify({ id, cmd, params })}\n`;

      return await new Promise<unknown>((resolveRpc, rejectRpc) => {
        const timer = setTimeout(() => {
          this.#pending.delete(id);
          rejectRpc(new Error(`orbis-desktop-helper command '${cmd}' timed out after ${this.#rpcTimeoutMs}ms`));
        }, this.#rpcTimeoutMs);
        timer.unref?.();

        this.#pending.set(id, { cmd, resolve: resolveRpc, reject: rejectRpc, timer });
        child.stdin!.write(line, "utf8", (err) => {
          if (err) {
            const entry = this.#pending.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              this.#pending.delete(id);
              entry.reject(err);
            }
          }
        });
      });
    } finally {
      this.#inFlightRpcCount = Math.max(0, this.#inFlightRpcCount - 1);
      this.#refreshIdleTimer();
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #refreshIdleTimer(): void {
    this.#clearIdleTimer();
    if (!this.#child || this.#streamActive || this.#inFlightRpcCount > 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (!this.#streamActive && this.#inFlightRpcCount === 0) {
        void this.stop();
      }
    }, this.#idleTimeoutMs);
    this.#idleTimer.unref?.();
  }
}
