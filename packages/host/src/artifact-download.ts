/**
 * Host 侧的 artifact 下载（spec §8.1）。
 *
 * 为什么是 Host 来服务：文件在这台机器的磁盘上，而 Host 常驻。正在跑的那个 Pi 进程
 * 只是「谁产生过这个文件」的记录者——它退出不等于文件不能下载。所以手机发来的
 * `file.download` / `artifact.download` 由 Host 就地读盘，按设备的范围请求应答。
 *
 * **只有一种传输模式：接收方驱动的范围下载（ADR-0005）。** 旧的 `stream`（16 帧滑窗 + 累计
 * ack）已删（ADR-0005）：它需要发送方持有窗口与重传定时器，而进度真相在接收方的磁盘上。
 */
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, stat, writeFile, type FileHandle } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import {
  ARTIFACT_CHUNK_BYTES,
  FILE_PREVIEW_CHUNK_BYTES,
  NATIVE_FILE_PREVIEW_BYTES,
  nativeFilePreviewFormat,
  type NativePreviewFormat,
  type WebPreviewRequest,
  MESSAGE_FILE_PREFIX,
  PROTOCOL_VERSION,
  encodeArtifactChunkFrame,
  type RelayToDeviceMessage,
  type HostFilesState,
  type RemoteArtifact,
  type RuntimeCommand,
  type RuntimeEvent,
} from "@orbis/protocol";
import { locateWebPreview, readNativeFilePreview, readWebPreview } from "./file-preview-source.js";

/** 同时在跑的下载条数上限。这是防手滑，不是安全边界。 */
const DEFAULT_MAX_CONCURRENT = 4;
/** 索引里最多留多少个 artifact（超出按最久未见淘汰）。 */
const MAX_INDEX_ENTRIES = 500;
/** pull 传输多久没有任何 `artifact.read` 就回收（手机静默消失时的兜底）。 */
const PULL_IDLE_TIMEOUT_MS = 60_000;
/** 活跃拉取的只读文件句柄空闲自动释放时间（保留 pull 记录可续传，但不常驻占用 OS fd）。 */
const PULL_HANDLE_IDLE_MS = 5_000;
/** A preview transfer is released when its receiver stops asking for ranges; slow links keep it alive. */
const PREVIEW_IDLE_MS = 30_000;
/** Devices that may hold preview bodies at once. */
const MAX_HOST_PREVIEWS = 2;
/** FILE-PREVIEW-03: concurrent responses for one open page (entry plus what its WebView requested). */
const MAX_WEB_TRANSFERS_PER_DEVICE = 6;
/** Prepared web bodies held in Host memory across all devices. */
const MAX_WEB_PREVIEW_HOST_BYTES = 48 * 1024 * 1024;
type PreviewFailed = Extract<RelayToDeviceMessage, { type: "file.preview.failed" }>;
type PreviewStarted = Extract<RelayToDeviceMessage, { type: "file.preview.started" }>;

type DownloadCommand = Extract<RuntimeCommand, { type: "file.download" | "artifact.download" }>;

export type HostDownloadServiceOptions = {
  /** 一条 `runtime.event` 发给某台设备。序号由调用方（Host）补齐。 */
  publishEvent: (deviceId: string, runtimeId: string, event: RuntimeEvent) => void;
  /** 一条 Host→设备的 E2E 控制载荷（不经 `runtime.event`，没有序号）。 */
  publishMessage?: (deviceId: string, message: RelayToDeviceMessage) => void;
  /** 一片 artifact 二进制帧发给某台设备。 */
  publishBinary: (deviceId: string, frame: Uint8Array) => void;
  /** artifact 索引落盘位置（`<stateDir>/artifacts.json`）。 */
  indexPath: string;
  resolveMessageReference?: (id: string, deviceId: string) => Promise<string>;
  resolvePreviewReference?: (id: string, deviceId: string) => Promise<{ path: string; identity: string; site?: string }>;
  log?: (line: string) => void;
  maxConcurrent?: number;
};

type IndexedArtifact = RemoteArtifact & { runtimeId: string; seenAt: number };

/** `RemoteArtifact.path` 是可选的，但 Host 服务下载的前提就是已解析出真实路径。 */
type ResolvedArtifact = RemoteArtifact & { path: string; referenceId?: string };

/**
 * 一条 receiver-driven 的范围下载（ADR-0005）。
 *
 * 不持文件句柄或发送窗口。普通下载每次按范围读盘，预览读取已经准备好的小快照。
 */
type ActivePull = {
  deviceId: string;
  runtimeId: string;
  commandId: string;
  transferId: string;
  artifact: ResolvedArtifact;
  startOffset: number;
  cancelled: boolean;
  lastActivityAt: number;
  /** 已服务的范围请求数（含重传），用来在完成日志里说清「传了多少次」。 */
  reads: number;
  startedAt: number;
  fileHandle?: FileHandle | undefined;
  fileHandlePromise?: Promise<FileHandle | undefined> | undefined;
  handleIdleTimer?: ReturnType<typeof setTimeout> | undefined;
  inFlightReads?: number | undefined;
  preview?: { format: "web" | NativePreviewFormat; bytes: Uint8Array; deadline: ReturnType<typeof setTimeout>; page?: string; reply?: PreviewStarted };
};

type PreparingWebPreview = { deviceId: string; page: string; commandId: string; abandoned: boolean };

type PreparingPreview = {
  commandId: string;
  abandoned: boolean;
  next?: { commandId: string; run: () => void; discard: () => void };
};

type CommandRecord = {
  transferId: string | undefined;
  terminal: boolean;
};

const MIME_TYPES: Record<string, string> = {
  ".apk": "application/vnd.android.package-archive",
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp4": "video/mp4",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
  ".zip": "application/zip",
};

/**
 * 把任意路径的 basename 洗成手机侧能接受的文件名
 * （不能含路径分隔符与控制字符——`RemoteArtifactSchema.fileName` 要求）。
 */
function safeDownloadFileName(path: string): string {
  const source = basename(path);
  let safe = "";
  for (const character of source) {
    const code = character.charCodeAt(0);
    const next = character === "/" || character === "\\" || code < 0x20 || code === 0x7f ? "_" : character;
    if (safe.length + next.length > 255) break;
    safe += next;
  }
  if (safe === "" || safe === "." || safe === "..") return "download";
  return safe;
}

async function sha256File(path: string, size: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(ARTIFACT_CHUNK_BYTES);
    let offset = 0;
    while (offset < size) {
      const result = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (result.bytesRead === 0) throw new Error("artifact_size_mismatch");
      hash.update(buffer.subarray(0, result.bytesRead));
      offset += result.bytesRead;
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}


/**
 * 从已打开的只读句柄读取一段连续字节。短读（文件被截断）返回 `undefined`——由调用方回 `read.failed`，
 * 而不是把一段比请求短的字节当成成功发给设备。
 */
async function readRangeFromHandle(handle: FileHandle, offset: number, length: number): Promise<Uint8Array | undefined> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const result = await handle.read(buffer, filled, length - filled, offset + filled);
    if (result.bytesRead === 0) break;
    filled += result.bytesRead;
  }
  return filled === length ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : undefined;
}

export class HostDownloadService {
  readonly #options: HostDownloadServiceOptions;
  readonly #pulls = new Map<string, ActivePull>();
  readonly #commands = new Map<string, CommandRecord>();
  readonly #preparingPreviews = new Map<string, PreparingPreview>();
  /** Keyed by the App-chosen transfer id. */
  readonly #preparingWeb = new Map<string, PreparingWebPreview>();
  /** artifactId → 元数据（含 path）。来源是各个 runtime 上报的 `artifact.started`。 */
  readonly #index = new Map<string, IndexedArtifact>();
  readonly #inFlightReadTasks = new Set<Promise<void>>();
  readonly #pendingHandleCloses = new Set<Promise<void>>();
  #indexWriteChain: Promise<void> = Promise.resolve();
  #indexTruncated = false;
  #indexLoaded = false;

  constructor(options: HostDownloadServiceOptions) {
    this.#options = options;
  }

  /** Metadata only. Indexed paths are private, and an unprobed disk file is explicitly unknown. */
  inventory(): HostFilesState {
    return { files: [...this.#index.values()].filter(artifact => artifact.runtimeId).slice(-MAX_INDEX_ENTRIES).map(artifact => ({
      fileId: artifact.artifactId, runtimeId: artifact.runtimeId, fileName: artifact.fileName, size: artifact.size,
      mimeType: artifact.mimeType, sha256: artifact.sha256, availability: "unknown" as const,
    })), truncated: !this.#indexLoaded || this.#indexTruncated };
  }

  get activeDownloads(): number { return this.#pulls.size; }

  /** Resolve a registered artifact UUID to its local disk path for thumbnail or preview reads. */
  resolveArtifactPath(artifactId: string): { path: string; fileName: string } | undefined {
    const known = this.#index.get(artifactId);
    if (!known?.path) return undefined;
    return { path: known.path, fileName: known.fileName };
  }

  /** 从盘上恢复索引：Host 重启后，老会话里的 artifact 仍然能下载。 */
  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.#options.indexPath, "utf8")) as {
        version?: unknown;
        artifacts?: unknown;
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.artifacts)) return;
      for (const entry of parsed.artifacts) {
        const artifact = entry as Partial<IndexedArtifact>;
        if (typeof artifact.artifactId !== "string" || typeof artifact.path !== "string") continue;
        if (typeof artifact.size !== "number" || typeof artifact.sha256 !== "string") continue;
        if (typeof artifact.fileName !== "string" || typeof artifact.mimeType !== "string") continue;
        this.#index.set(artifact.artifactId, {
          artifactId: artifact.artifactId,
          fileName: artifact.fileName,
          mimeType: artifact.mimeType,
          size: artifact.size,
          sha256: artifact.sha256,
          path: artifact.path,
          runtimeId: typeof artifact.runtimeId === "string" ? artifact.runtimeId : "",
          seenAt: typeof artifact.seenAt === "number" ? artifact.seenAt : 0,
        });
        if (this.#index.size > MAX_INDEX_ENTRIES) {
          this.#index.delete(this.#index.keys().next().value!); this.#indexTruncated = true;
        }
      }
      this.#indexLoaded = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        this.#options.log?.(`artifact 索引读取失败（按空索引继续）：${describe(error)}`);
      }
      else this.#indexLoaded = true;
    }
  }

  /**
   * 记下一条 artifact 元数据。
   *
   * 调用方在事件转发路径上，所以这里只做记账 + 落盘。没有 `path` 的 artifact
   * （老版本 Pi 上报的）记下来也没用——那种只能回落到 runtime 自己去解析。
   */
  noteArtifact(runtimeId: string, artifact: RemoteArtifact): void {
    if (typeof artifact.path !== "string" || artifact.path === "") return;
    const previous = this.#index.get(artifact.artifactId);
    this.#index.set(artifact.artifactId, { ...artifact, runtimeId, seenAt: Date.now() });
    while (this.#index.size > MAX_INDEX_ENTRIES) {
      const oldest = [...this.#index.values()].sort((a, b) => a.seenAt - b.seenAt)[0];
      if (oldest === undefined) break;
      this.#index.delete(oldest.artifactId);
      this.#indexTruncated = true;
    }
    // 路径变了（同名 artifactId 不该发生，但真变了就得重写索引）。
    if (previous?.path !== artifact.path) this.#persistIndex();
  }

  /**
   * 由 Host 服务一条下载命令（spec §9.4：下载是 Host→APP，Host 是唯一服务方）。
   *
   * 拿下来了返回 `true` 并开始分片；服务不了（索引里没有、文件不在、偏移不合法、
   * 并发已满）返回 `false`，并给设备回一条 `artifact.failed`——**不再回落给某个
   * runtime**：下载这条路上 Host 就是权威，它读不到这个文件就是读不到，报「进程不在线」
   * 只会把排查方向带偏。
   */
  async offerDownload(
    deviceId: string,
    runtimeId: string,
    commandId: string,
    command: DownloadCommand,
  ): Promise<boolean> {
    if (command.web !== undefined) return this.#offerWebPreview(deviceId, runtimeId, commandId, command, command.web);
    if (command.maxBytes !== undefined || command.previewFormat !== undefined) return this.#offerPreview(deviceId, runtimeId, commandId, command, command.maxBytes ?? 0);
    const known = this.#commands.get(commandId);
    if (known !== undefined) {
      // 同一条命令重发（手机重连后重放）：把还活着的那次重新宣告一遍，不再开第二条。
      const existingPull = known.transferId === undefined ? undefined : this.#pulls.get(known.transferId);
      if (existingPull !== undefined && existingPull.deviceId === deviceId && existingPull.runtimeId === runtimeId && !existingPull.preview) {
        this.#publishPullStarted(existingPull);
        return true;
      }
      if (!known.terminal) return true;
    }
    this.#sweepIdlePulls(Date.now());
    const max = this.#options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    if ([...this.#pulls.values()].filter(pull => !pull.preview).length >= max) {
      this.#options.log?.(`下载已达上限（${max}），拒绝 ${commandId}`);
      this.#failDownload(deviceId, runtimeId, commandId, "下载任务已达上限，请稍后重试");
      this.#commands.set(commandId, { transferId: undefined, terminal: true });
      this.#trimCommands();
      return false;
    }
    const artifact = await this.#resolve(command, deviceId);
    if (artifact === undefined) {
      this.#options.log?.(`Host 无法读取下载目标：${command.type === "artifact.download" ? command.artifactId : command.path}`);
      this.#failDownload(deviceId, runtimeId, commandId, "电脑上找不到这个文件");
      this.#commands.set(commandId, { transferId: undefined, terminal: true });
      this.#trimCommands();
      return false;
    }
    const requestedOffset = command.offset ?? 0;
    if (requestedOffset < 0 || requestedOffset > artifact.size) {
      this.#failDownload(deviceId, runtimeId, commandId, "下载起点无效");
      this.#commands.set(commandId, { transferId: undefined, terminal: true });
      this.#trimCommands();
      return false;
    }
    const transferId = randomUUID();
    const active: ActivePull = {
      deviceId,
      runtimeId,
      commandId,
      transferId,
      artifact,
      startOffset: requestedOffset,
      cancelled: false,
      lastActivityAt: Date.now(),
      reads: 0,
      startedAt: Date.now(),
    };
    this.#pulls.set(transferId, active);
    this.#commands.set(commandId, { transferId, terminal: false });
    this.#trimCommands();
    this.#publishPullStarted(active);
    this.#options.log?.(
      `下载由 Host 服务：${artifact.fileName}（${artifact.size} 字节，从 ${requestedOffset} 开始）`,
    );
    return true;
  }

  async #offerPreview(deviceId: string, runtimeId: string, commandId: string, command: DownloadCommand, maxBytes: number): Promise<boolean> {
    const fail = (reason: PreviewFailed["reason"]): false => {
      this.#options.publishMessage?.(deviceId, { type: "file.preview.failed", protocolVersion: PROTOCOL_VERSION,
        runtimeId, commandId, reason });
      return false;
    };
    if (!commandId || commandId.length > 128) return false;
    const native = command.previewFormat;
    if (!native || (command.offset ?? 0) !== 0 || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > NATIVE_FILE_PREVIEW_BYTES[native]) {
      return fail("invalid_request");
    }
    const active = [...this.#pulls.values()].filter(pull => pull.preview);
    const duplicate = active.find(pull => pull.deviceId === deviceId && pull.runtimeId === runtimeId && pull.commandId === commandId);
    if (duplicate) { this.#publishPullStarted(duplicate); return true; }
    const preparation = this.#preparingPreviews.get(deviceId);
    if (preparation) {
      if (preparation.commandId === commandId || preparation.next?.commandId === commandId) return true;
      // Keep at most the latest explicit selection while an obsolete snapshot finishes off-thread.
      preparation.abandoned = true;
      preparation.next?.discard();
      return await new Promise(resolve => {
        preparation.next = { commandId, discard: () => resolve(false),
          run: () => { void this.#offerPreview(deviceId, runtimeId, commandId, command, maxBytes).then(resolve); } };
      });
    }
    if (this.#previewDevices(deviceId) >= MAX_HOST_PREVIEWS) return fail("busy");
    // A new explicit selection supersedes only this device's previous *preview*, never its downloads.
    for (const pull of active) if (pull.deviceId === deviceId) this.#removePull(pull);
    this.#abandonWeb(deviceId);
    const pending: PreparingPreview = { commandId, abandoned: false };
    this.#preparingPreviews.set(deviceId, pending);
    try {
      const referenceId = command.type === "file.download" ? command.path : undefined;
      const indexed = command.type === "artifact.download" ? this.#index.get(command.artifactId) : undefined;
      const reference = referenceId?.startsWith(MESSAGE_FILE_PREFIX)
        ? await this.#options.resolvePreviewReference?.(referenceId, deviceId) : undefined;
      if (pending.abandoned) return false;
      const path = indexed?.path ?? reference?.path;
      if (!path) return fail("unavailable");
      const fileName = indexed?.fileName ?? safeDownloadFileName(path);
      const extension = extname(fileName).toLowerCase();
      if (native !== nativeFilePreviewFormat(fileName)) return fail("unsupported");
      const result = await readNativeFilePreview(path, native, maxBytes, reference?.identity);
      if (pending.abandoned) return false;
      if ("reason" in result) return fail(result.reason);
      const transferId = randomUUID();
      const pull: ActivePull = {
        deviceId, runtimeId, commandId, transferId, startOffset: 0, cancelled: false,
        artifact: { artifactId: indexed?.artifactId ?? randomUUID(), fileName, mimeType: MIME_TYPES[extension] ?? "application/octet-stream", path,
          size: result.bytes.byteLength, sha256: result.sha256, ...(referenceId === undefined ? {} : { referenceId }) },
        lastActivityAt: Date.now(), startedAt: Date.now(), reads: 0, preview: { format: native, bytes: result.bytes, deadline: this.#previewDeadline(transferId) },
      };
      this.#pulls.set(transferId, pull);
      this.#publishPullStarted(pull);
      return true;
    } catch { return pending.abandoned ? false : fail("unavailable"); }
    finally {
      this.#preparingPreviews.delete(deviceId);
      pending.next?.run();
    }
  }

  /**
   * FILE-PREVIEW-03. One response of an open page: the entry, or one file its offline WebView asked for.
   * The reply carries the first range, so a small resource costs one round trip; the rest is receiver-driven.
   */
  async #offerWebPreview(deviceId: string, runtimeId: string, commandId: string, command: DownloadCommand, web: WebPreviewRequest): Promise<boolean> {
    const fail = (reason: PreviewFailed["reason"]): false => {
      this.#options.publishMessage?.(deviceId, { type: "file.preview.failed", protocolVersion: PROTOCOL_VERSION, runtimeId, commandId, reason });
      return false;
    };
    if (!commandId || commandId.length > 128) return false;
    const existing = this.#pulls.get(web.transferId);
    if (existing !== undefined || this.#preparingWeb.has(web.transferId)) {
      if (existing?.deviceId === deviceId && existing.commandId === commandId) { this.#publishPullStarted(existing); return true; }
      return this.#preparingWeb.get(web.transferId)?.commandId === commandId ? true : fail("invalid_request");
    }
    if ((command.offset ?? 0) !== 0) return fail("invalid_request");
    // Opening another page (or another file) supersedes every earlier preview of this device, never its downloads.
    for (const pull of this.#pulls.values()) if (pull.deviceId === deviceId && pull.preview && pull.preview.page !== web.page) this.#removePull(pull);
    this.#abandonWeb(deviceId, web.page);
    const pending = this.#preparingPreviews.get(deviceId);
    if (pending) { pending.abandoned = true; pending.next?.discard(); delete pending.next; }
    const sameDevice = [...this.#pulls.values()].filter(pull => pull.deviceId === deviceId && pull.preview).length +
      [...this.#preparingWeb.values()].filter(entry => entry.deviceId === deviceId).length;
    const held = [...this.#pulls.values()].reduce((total, pull) => total + (pull.preview?.page !== undefined ? pull.preview.bytes.byteLength : 0), 0);
    if (sameDevice >= MAX_WEB_TRANSFERS_PER_DEVICE || held >= MAX_WEB_PREVIEW_HOST_BYTES || this.#previewDevices(deviceId) >= MAX_HOST_PREVIEWS) return fail("busy");
    const preparing: PreparingWebPreview = { deviceId, page: web.page, commandId, abandoned: false };
    this.#preparingWeb.set(web.transferId, preparing);
    try {
      const referenceId = command.type === "file.download" ? command.path : undefined;
      const indexed = command.type === "artifact.download" ? this.#index.get(command.artifactId) : undefined;
      const reference = referenceId?.startsWith(MESSAGE_FILE_PREFIX)
        ? await this.#options.resolvePreviewReference?.(referenceId, deviceId) : undefined;
      if (preparing.abandoned) return false;
      const entry = indexed?.path ?? reference?.path;
      if (!entry) return fail("unavailable");
      const target = await locateWebPreview(entry, reference?.site, web.resource);
      if (preparing.abandoned) return false;
      if ("reason" in target) return fail(target.reason);
      const result = await readWebPreview(target, web.resource === undefined ? reference?.identity : undefined);
      if (preparing.abandoned) return false;
      if ("reason" in result) return fail(result.reason);
      const artifactId = indexed?.artifactId ?? randomUUID();
      const reply: PreviewStarted = { type: "file.preview.started", protocolVersion: PROTOCOL_VERSION, runtimeId, commandId, transferId: web.transferId,
        artifactId, format: "web", size: result.body.byteLength, sha256: result.sha256, contentSize: result.contentSize,
        encoding: result.encoding, mimeType: result.mimeType, resource: target.resource,
        ...(referenceId === undefined ? {} : { referenceId }) };
      if (web.ifNoneMatch === result.sha256) {
        this.#options.publishMessage?.(deviceId, { ...reply, notModified: true });
        return true;
      }
      const pull: ActivePull = {
        deviceId, runtimeId, commandId, transferId: web.transferId, startOffset: 0, cancelled: false,
        artifact: { artifactId, fileName: safeDownloadFileName(target.path), mimeType: result.mimeType, path: target.path,
          size: result.body.byteLength, sha256: result.sha256, ...(referenceId === undefined ? {} : { referenceId }) },
        lastActivityAt: Date.now(), startedAt: Date.now(), reads: 1,
        preview: { format: "web", bytes: result.body, deadline: this.#previewDeadline(web.transferId), page: web.page, reply },
      };
      this.#pulls.set(web.transferId, pull);
      this.#options.publishMessage?.(deviceId, reply);
      this.#options.publishBinary(deviceId, encodeArtifactChunkFrame({ runtimeId, transferId: web.transferId, offset: 0,
        data: result.body.subarray(0, Math.min(FILE_PREVIEW_CHUNK_BYTES, result.body.byteLength)) }));
      return true;
    } catch { return preparing.abandoned ? false : fail("unavailable"); }
    finally { this.#preparingWeb.delete(web.transferId); }
  }

  /** Other devices currently holding or preparing preview bodies. */
  #previewDevices(deviceId: string): number {
    const devices = new Set<string>();
    for (const pull of this.#pulls.values()) if (pull.preview) devices.add(pull.deviceId);
    for (const key of this.#preparingPreviews.keys()) devices.add(key);
    for (const entry of this.#preparingWeb.values()) devices.add(entry.deviceId);
    devices.delete(deviceId);
    return devices.size;
  }

  /** Abandon this device's web responses still being prepared, except those of `keepPage`. */
  #abandonWeb(deviceId: string, keepPage?: string): void {
    for (const entry of this.#preparingWeb.values()) if (entry.deviceId === deviceId && entry.page !== keepPage) entry.abandoned = true;
  }

  #previewDeadline(transferId: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const pull = this.#pulls.get(transferId);
      if (!pull?.preview) return;
      this.#removePull(pull);
      this.#options.publishMessage?.(pull.deviceId, { type: "file.preview.failed", protocolVersion: PROTOCOL_VERSION,
        runtimeId: pull.runtimeId, commandId: pull.commandId, reason: "transfer_failed" });
    }, PREVIEW_IDLE_MS);
    timer.unref();
    return timer;
  }

  #trackHandleClose(handle: FileHandle): void {
    const closing = handle
      .close()
      .catch(() => undefined)
      .finally(() => {
        this.#pendingHandleCloses.delete(closing);
      });
    this.#pendingHandleCloses.add(closing);
  }

  #releasePullHandle(pull: ActivePull): void {
    if (pull.handleIdleTimer !== undefined) {
      clearTimeout(pull.handleIdleTimer);
      pull.handleIdleTimer = undefined;
    }
    if ((pull.inFlightReads ?? 0) > 0) return;
    const handle = pull.fileHandle;
    pull.fileHandle = undefined;
    pull.fileHandlePromise = undefined;
    if (handle !== undefined) {
      this.#trackHandleClose(handle);
    }
  }

  #touchPullHandleIdleTimer(pull: ActivePull): void {
    if (pull.handleIdleTimer !== undefined) {
      clearTimeout(pull.handleIdleTimer);
      pull.handleIdleTimer = undefined;
    }
    if (pull.cancelled || pull.fileHandle === undefined) return;
    const timer = setTimeout(() => {
      pull.handleIdleTimer = undefined;
      this.#releasePullHandle(pull);
    }, PULL_HANDLE_IDLE_MS);
    timer.unref?.();
    pull.handleIdleTimer = timer;
  }

  async #acquirePullHandle(pull: ActivePull): Promise<FileHandle | undefined> {
    if (pull.cancelled) return undefined;
    if (pull.fileHandle !== undefined) return pull.fileHandle;
    if (pull.fileHandlePromise !== undefined) return pull.fileHandlePromise;
    const opening = open(pull.artifact.path, "r")
      .then((handle) => {
        if (pull.cancelled || this.#pulls.get(pull.transferId) !== pull) {
          this.#trackHandleClose(handle);
          return undefined;
        }
        pull.fileHandle = handle;
        return handle;
      })
      .catch(() => undefined)
      .finally(() => {
        if (pull.fileHandlePromise === opening) {
          pull.fileHandlePromise = undefined;
        }
      });
    pull.fileHandlePromise = opening;
    return opening;
  }

  #removePull(pull: ActivePull): void {
    pull.cancelled = true;
    this.#pulls.delete(pull.transferId);
    this.#releasePullHandle(pull);
    if (pull.preview) clearTimeout(pull.preview.deadline);
    else {
      this.#commands.set(pull.commandId, { transferId: pull.transferId, terminal: true });
      this.#trimCommands();
    }
  }

  /** Host 停止时等待所有在途读盘结束并关闭全部缓存只读句柄与预览定时器。 */
  async close(): Promise<void> {
    for (const pull of [...this.#pulls.values()]) {
      this.#removePull(pull);
    }
    while (this.#inFlightReadTasks.size > 0 || this.#pendingHandleCloses.size > 0) {
      if (this.#inFlightReadTasks.size > 0) {
        await Promise.allSettled([...this.#inFlightReadTasks]);
      }
      if (this.#pendingHandleCloses.size > 0) {
        await Promise.allSettled([...this.#pendingHandleCloses]);
      }
    }
    await this.#indexWriteChain.catch(() => undefined);
  }

  /**
   * 一次 `artifact.read`：按范围读盘并回一个分片帧。
   *
   * 幂等：重复到达就重读重发，不做「发过没发过」的记忆。读盘期间传输被取消/回收时
   * 直接丢弃结果，不再发帧。
   */
  async handleRead(
    deviceId: string,
    request: { transferId: string; requestId: string; offset: number; length: number },
  ): Promise<void> {
    const active = this.#pulls.get(request.transferId);
    if (active === undefined || active.cancelled) {
      // 未知 transfer：Host 重启过、或这条传输已被回收/删除。必须**明确回绝**，
      // 否则设备会对着一个永远不存在的传输重传到天荒地老（旧流式模型里这叫 ack 黑洞）。
      this.#options.publishMessage?.(deviceId, {
        type: "artifact.read.failed",
        protocolVersion: PROTOCOL_VERSION,
        transferId: request.transferId,
        requestId: request.requestId,
        reason: "unknown_transfer",
      });
      return;
    }
    if (active.deviceId !== deviceId) return;
    active.lastActivityAt = Date.now();
    if (active.preview) { clearTimeout(active.preview.deadline); active.preview.deadline = this.#previewDeadline(active.transferId); }
    const end = request.offset + request.length;
    if (request.offset < 0 || request.length < 1 || request.length > (active.preview ? FILE_PREVIEW_CHUNK_BYTES : ARTIFACT_CHUNK_BYTES) || end > active.artifact.size) {
      this.#publishReadFailed(active, request.requestId, "range_out_of_bounds");
      return;
    }
    let data: Uint8Array | undefined;
    if (active.preview) {
      data = active.preview.bytes.subarray(request.offset, end);
    } else {
      const readTask = (async (): Promise<Uint8Array | undefined> => {
        active.inFlightReads = (active.inFlightReads ?? 0) + 1;
        try {
          const handle = await this.#acquirePullHandle(active);
          return handle === undefined
            ? undefined
            : await readRangeFromHandle(handle, request.offset, request.length).catch(() => undefined);
        } finally {
          active.inFlightReads = Math.max(0, (active.inFlightReads ?? 1) - 1);
          if (active.cancelled || this.#pulls.get(active.transferId) !== active) {
            this.#releasePullHandle(active);
          } else {
            this.#touchPullHandleIdleTimer(active);
          }
        }
      })();
      const tracked = readTask.then(
        () => undefined,
        () => undefined,
      );
      this.#inFlightReadTasks.add(tracked);
      try {
        data = await readTask;
      } finally {
        this.#inFlightReadTasks.delete(tracked);
      }
    }
    // 读盘期间可能被取消/回收/换设备：结果作废，不发帧。
    if (this.#pulls.get(request.transferId) !== active || active.cancelled) return;
    if (data === undefined) {
      this.#publishReadFailed(active, request.requestId, "read_failed");
      return;
    }
    active.reads += 1;
    this.#options.publishBinary(active.deviceId, encodeArtifactChunkFrame({
      runtimeId: active.runtimeId,
      transferId: active.transferId,
      offset: request.offset,
      data,
    }));
  }

  /** 设备声明已完成（已校验 sha256 并发布）：释放该条 pull 的上下文。 */
  handleDone(deviceId: string, transferId: string): boolean {
    const active = this.#pulls.get(transferId);
    if (active === undefined || active.deviceId !== deviceId) return false;
    this.#removePull(active);
    this.#options.log?.(
      `下载完成（pull）：${active.artifact.fileName} ${active.artifact.size} 字节，` +
      `${active.reads} 次范围请求，${Date.now() - active.startedAt}ms`,
    );
    return true;
  }

  #publishReadFailed(active: ActivePull, requestId: string, reason: string): void {
    this.#options.publishMessage?.(active.deviceId, {
      type: "artifact.read.failed",
      protocolVersion: PROTOCOL_VERSION,
      transferId: active.transferId,
      requestId,
      reason,
    });
  }

  #publishPullStarted(active: ActivePull): void {
    if (active.preview?.reply) { this.#options.publishMessage?.(active.deviceId, active.preview.reply); return; }
    if (active.preview) {
      this.#options.publishMessage?.(active.deviceId, { type: "file.preview.started", protocolVersion: PROTOCOL_VERSION,
        runtimeId: active.runtimeId, commandId: active.commandId, transferId: active.transferId,
        artifactId: active.artifact.artifactId, format: active.preview.format, size: active.artifact.size, sha256: active.artifact.sha256,
        ...(active.artifact.referenceId === undefined ? {} : { referenceId: active.artifact.referenceId }) });
      return;
    }
    this.#options.publishEvent(active.deviceId, active.runtimeId, {
      type: "artifact.started",
      commandId: active.commandId,
      transferId: active.transferId,
      offset: active.startOffset,
      artifact: {
        artifactId: active.artifact.artifactId,
        fileName: active.artifact.fileName,
        mimeType: active.artifact.mimeType,
        size: active.artifact.size,
        sha256: active.artifact.sha256,
        ...(active.artifact.path === undefined ? {} : { path: active.artifact.referenceId ?? active.artifact.path }),
      },
    });
  }

  /** 手机静默消失时回收 pull 上下文（不持资源，只是别让它占着并发名额）。 */
  #sweepIdlePulls(now: number): void {
    for (const active of this.#pulls.values()) {
      if (active.preview || now - active.lastActivityAt <= PULL_IDLE_TIMEOUT_MS) continue;
      this.#removePull(active);
    }
  }

  /**
   * Host 服务不了这条下载：回一条失败的 `command.result`（手机按 pendingDownloads
   * 里的 commandId 把对应任务标失败）。**不用 `artifact.failed`**——那个事件要求
   * artifactId/transferId，而这里连传输都还没建立起来。
   */
  #failDownload(deviceId: string, runtimeId: string, commandId: string, error: string): void {
    this.#options.publishEvent(deviceId, runtimeId, {
      type: "command.result",
      commandId,
      ok: false,
      status: "failure",
      error,
    });
  }

  /** `artifact.cancel` 终止一条 pull。下载没有 ack：发起方的 `offset` 就是进度。 */
  handleTransferControl(deviceId: string, runtimeId: string, command: RuntimeCommand): boolean {
    if (command.type !== "artifact.cancel") return false;
    const pull = this.#pulls.get(command.transferId);
    if (pull === undefined) return false;
    if (pull.runtimeId !== runtimeId || pull.deviceId !== deviceId) return false;
    this.#removePull(pull);
    // pull 路径上没有 ack：进度由设备下一个 read 表达，忽略 ack 即可。
    return true;
  }

  /** 一台设备的链路没了：它名下的下载提前收场。 */
  releaseDevice(deviceId: string): void {
    this.#abandonWeb(deviceId);
    const pending = this.#preparingPreviews.get(deviceId);
    if (pending) {
      pending.abandoned = true;
      pending.next?.discard();
      delete pending.next;
    }
    for (const pull of this.#pulls.values()) if (pull.deviceId === deviceId) this.#removePull(pull);
  }

  /**
   * 中继告知某条下载的转发路径没了（路由已被删/设备背压）。
   *
   * pull 路径上这仍然值得处理：分片是端到端 ack 重传的，而路由没了就永远不会到，
   * 设备会一直重试。这里以确定原因结束这条传输，手机重连后带已落盘偏移重试。
   */
  failTransferFromRelay(transferId: string, reason: string): boolean {
    const active = this.#pulls.get(transferId);
    if (active === undefined) return false;
    this.#options.log?.(`中继报告下载路径失效：${active.artifact.fileName} ${reason}`);
    this.#removePull(active);
    if (active.preview) {
      this.#options.publishMessage?.(active.deviceId, { type: "file.preview.failed", protocolVersion: PROTOCOL_VERSION,
        runtimeId: active.runtimeId, commandId: active.commandId, reason: "transfer_failed" });
      return true;
    }
    // 用 `artifact.failed`（不是 `command.result`）：手机按 transferId 把这条任务标成可续传。
    this.#options.publishEvent(active.deviceId, active.runtimeId, {
      type: "artifact.failed",
      artifactId: active.artifact.artifactId,
      transferId,
      error: reason,
    });
    return true;
  }

  /**
   * 中继告知某台设备此刻不在线（v2 帧是端到端加密的，中继只能给出设备 id，给不出 transferId）。
   *
   * 该设备名下的传输立刻以确定原因收场：分片泵在收到回绝前已经排了一窗，不收场就会对着
   * 黑洞一窗一窗重传——实测一次 88MB 的断线下载能把 Host 日志刷到十几 MB，传输也不会结束。
   * 手机重连后由 APP 自己按已落盘偏移续传。
   */
  failDeviceTransfers(deviceId: string, reason: string): number {
    let failed = 0;
    this.#abandonWeb(deviceId);
    const pending = this.#preparingPreviews.get(deviceId);
    if (pending) {
      pending.abandoned = true;
      pending.next?.discard();
      delete pending.next;
    }
    for (const pull of this.#pulls.values()) {
      if (pull.deviceId !== deviceId) continue;
      this.#options.log?.(`中继报告设备离线：${pull.artifact.fileName} ${reason}（pull）`);
      this.#removePull(pull);
      failed += 1;
    }
    this.#trimCommands();
    return failed;
  }

  // ─────────────────────────────────────────────────────────────────────────────

  async #resolve(command: DownloadCommand, deviceId: string): Promise<ResolvedArtifact | undefined> {
    if (command.type === "artifact.download") {
      const known = this.#index.get(command.artifactId);
      if (known?.path === undefined || known.path === "") return undefined;
      return await this.#fromPath(known.path, known);
    }
    if (command.path.startsWith(MESSAGE_FILE_PREFIX)) {
      try {
        const path = await this.#options.resolveMessageReference?.(command.path, deviceId);
        return path === undefined ? undefined : this.#fromPath(path, undefined, command.path);
      } catch { return undefined; }
    }
    return await this.#fromPath(command.path, undefined);
  }

  /**
   * 把一条本地路径变成一个可流式下载的 artifact。
   *
   * `sha256` 是手机侧校验的硬要求（`artifact.started` 里缺它会被判成「无法安全处理」），
   * 索引里没有现成摘要时得现算——大文件会花上几百毫秒，这是它唯一的代价。
   */
  async #fromPath(path: string, known: RemoteArtifact | undefined, referenceId?: string): Promise<ResolvedArtifact | undefined> {
    try {
      const info = await stat(path);
      if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0) return undefined;
      const fileName = known?.fileName ?? safeDownloadFileName(path);
      const mimeType = known?.mimeType ?? MIME_TYPES[extname(fileName).toLowerCase()] ?? "application/octet-stream";
      const sha256 = known !== undefined && known.size === info.size && known.sha256 !== ""
        ? known.sha256
        : await sha256File(path, info.size);
      return {
        artifactId: known?.artifactId ?? randomUUID(),
        fileName,
        mimeType,
        size: info.size,
        sha256,
        path,
        ...(referenceId === undefined ? {} : { referenceId }),
      };
    } catch {
      // 文件不在、没权限、或不是普通文件：都不该在这里报错，交给调用方回落。
      return undefined;
    }
  }

  #trimCommands(): void {
    while (this.#commands.size > 256) {
      const oldest = this.#commands.keys().next();
      if (oldest.done === true) return;
      this.#commands.delete(oldest.value);
    }
  }

  #persistIndex(): void {
    const snapshot = { version: 1 as const, artifacts: [...this.#index.values()] };
    const path = this.#options.indexPath;
    const temporary = `${path}.${process.pid}.tmp`;
    this.#indexWriteChain = this.#indexWriteChain
      .then(async () => {
        await writeFile(temporary, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
        await rename(temporary, path);
      })
      .catch((error: unknown) => {
        this.#options.log?.(`artifact 索引写入失败：${describe(error)}`);
      });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** artifact 索引文件的默认位置。 */
export function hostArtifactIndexPath(stateDir: string): string {
  return join(stateDir, "artifacts.json");
}
