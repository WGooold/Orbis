/**
 * 共享文件工作区（Shared Workspace）弱网、极低带宽与高丢包端到端仿真验证套件。
 *
 * 完整串联真实生产组件（无 mock 加密、无 mock 调度器、无需本地端口监听即可在沙盒与 CI 稳定运行）：
 *   Host 侧：SharedWorkspaceManager + HostDownloadService + channelForDeviceMessage + DeviceLink (OutboundChannelMux + BulkTokenBucket + 8 KiB fragmentEnvelope)
 *     ↕ Relay 侧：OutboundChannelMux + BulkSendBudget（真实中继带宽预算器与低水位插队）
 *     ↕ PhysicalShapedLink（按真实 JSON/Base64 线长计算 bytes/sec 串行化耗时 + socket bufferedAmount 背压传导 + RTT 传播延迟 + 25% bulk 丢片 + 全黑洞断网）
 *     ↕ 手机侧：独立 X25519/AES-GCM E2eChannel + EnvelopeReassembler + 128 KiB 小分片窗口拉取 + LIFO 缩略图调度 + 软超时恢复
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  DeviceHandshake,
  E2eChannel,
  buildPlaintextEnvelope,
  generateX25519KeyPair,
  randomKey,
  readHandshakeEnvelope,
  toBase64Url,
  type DeviceRecord,
} from "@orbis/e2e";
import {
  EnvelopeReassembler,
  OutboundChannelMux,
  PROTOCOL_VERSION,
  SHARED_WORKSPACE_DEFAULT_LIST_LIMIT,
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
  decodeArtifactChunkFrame,
  fragmentEnvelope,
  type EnvelopeChannel,
  type EnvelopeV2,
  type RelayToDeviceMessage,
  type RuntimeCommand,
  type RuntimeEvent,
} from "@orbis/protocol";

import { BulkSendBudget } from "@orbis/relay";
import { HostDownloadService, hostArtifactIndexPath } from "./artifact-download.js";
import { DeviceLink, type PathSink } from "./device-link.js";
import { channelForDeviceMessage } from "./host-service.js";
import { SharedWorkspaceManager } from "./shared-workspace-manager.js";

const HOST_ID = "host-weaknet-1";
const DEVICE_ID = "phone-weaknet-1";
const ROOM = HOST_ID;

type ShaperProfile = {
  /** 单向传播延迟（RTT ≈ 2 * oneWayLatencyMs）。 */
  oneWayLatencyMs: number;
  /** 下行物理链路带宽上限（字节/秒，0 表示不限速）。 */
  downlinkBytesPerSec: number;
  /** 上行物理链路带宽上限（字节/秒，0 表示不限速）。 */
  uplinkBytesPerSec: number;
  /** 下行加密 bulk 逻辑消息丢包注入。 */
  shouldDropDownlinkBulk?: (logicalBulkIndex: number) => boolean;
  /** 全黑洞模式：模拟进电梯/隧道完全丢包但连接句柄未关闭。 */
  blackhole?: boolean;
};

type LinkMetrics = {
  uplinkWireBytes: number;
  downlinkWireBytes: number;
  downlinkFrames: number;
  downlinkDroppedBulkMessages: number;
  peakDownlinkFrameBytes: number;
  bulkThrottledCount: number;
};

/**
 * 物理弱网管道 + 真实中继转发器：
 * - Host 出站写入先进入 Host->Relay 缓冲，再经中继 `OutboundChannelMux` + `BulkSendBudget` 排入下行慢速无线管道；
 * - 下行无线管道严格维护 `bufferedAmount`（尚未排空到空中的字节数），实时反馈给中继 `OutboundChannelMux.backlog()`，
 *   并在中继积压超过 64 KiB 时向 Host `PathSink.backlog()` 传导 TCP 背压；
 * - 每一帧的线上耗时 = `wireBytes / bytesPerSec`（真实串行化排队）+ `oneWayLatencyMs`（传播延迟）。
 */
class ShapedRelayPipe {
  #profile: ShaperProfile;
  readonly #metrics: LinkMetrics = {
    uplinkWireBytes: 0,
    downlinkWireBytes: 0,
    downlinkFrames: 0,
    downlinkDroppedBulkMessages: 0,
    peakDownlinkFrameBytes: 0,
    bulkThrottledCount: 0,
  };
  readonly #timers = new Set<NodeJS.Timeout>();
  readonly #seenBulkKeys = new Set<string>();
  readonly #droppedBulkKeys = new Set<string>();
  #logicalBulkCounter = 0;

  #downlinkAvailableAt = performance.now();
  #uplinkAvailableAt = performance.now();
  #downlinkBufferedBytes = 0;

  readonly #relayBudget: BulkSendBudget;
  readonly #relayMux: OutboundChannelMux<{ wireText: string; envelope: EnvelopeV2; wireBytes: number }>;
  #onDeliverToPhone: ((envelope: EnvelopeV2) => void) | undefined;
  #onDeliverToHost: ((envelope: EnvelopeV2) => void) | undefined;

  constructor(profile: ShaperProfile, relayBulkBytesPerSec = 0) {
    this.#profile = { ...profile };
    this.#relayBudget = new BulkSendBudget(relayBulkBytesPerSec);
    const senderToken = {};
    this.#relayMux = new OutboundChannelMux({
      backlog: () => this.#downlinkBufferedBytes,
      write: (item) => {
        this.#scheduleDownlinkWire(item.wireText, item.envelope, item.wireBytes);
      },
      ...(relayBulkBytesPerSec > 0
        ? {
            bulkSendDelayMs: (bytes: number) =>
              this.#relayBudget.delayMs(
                senderToken,
                bytes,
                () => this.#downlinkBufferedBytes <= 64 * 1024,
                () => this.#relayMux.notifyDrained(),
              ),
          }
        : {}),
    });
  }

  get metrics(): Readonly<LinkMetrics> {
    return { ...this.#metrics };
  }

  noteHostBulkThrottled(): void {
    this.#metrics.bulkThrottledCount += 1;
  }

  resetMetrics(): void {
    this.#metrics.uplinkWireBytes = 0;
    this.#metrics.downlinkWireBytes = 0;
    this.#metrics.downlinkFrames = 0;
    this.#metrics.downlinkDroppedBulkMessages = 0;
    this.#metrics.peakDownlinkFrameBytes = 0;
    this.#metrics.bulkThrottledCount = 0;
  }

  updateProfile(patch: Partial<ShaperProfile>): void {
    this.#profile = { ...this.#profile, ...patch };
  }

  bindEndpoints( endpoints: {
    onDeliverToPhone: (envelope: EnvelopeV2) => void;
    onDeliverToHost: (envelope: EnvelopeV2) => void;
  }): PathSink {
    this.#onDeliverToPhone = endpoints.onDeliverToPhone;
    this.#onDeliverToHost = endpoints.onDeliverToHost;
    const sink: PathSink = (envelope: EnvelopeV2) => {
      const wireText = JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope });
      const wireBytes = Buffer.byteLength(wireText, "utf8");
      const channel: EnvelopeChannel = envelope.hdr.ch ?? "ctl";
      this.#relayMux.enqueue(channel, { wireText, envelope, wireBytes }, wireBytes);
    };
    // 当中继侧积压或下行套接字缓冲区积压升高时，背压传导回 Host 的 OutboundChannelMux
    sink.backlog = () => this.#downlinkBufferedBytes + this.#relayMux.queuedBytes;
    return sink;
  }

  sendFromPhone(envelope: EnvelopeV2): void {
    for (const piece of fragmentEnvelope(envelope)) {
      if (this.#profile.blackhole) continue;
      const wireText = JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: piece });
      const bytes = Buffer.byteLength(wireText, "utf8");
      this.#metrics.uplinkWireBytes += bytes;
      const now = performance.now();
      const rate = this.#profile.uplinkBytesPerSec;
      const serializationMs = rate > 0 ? (bytes / rate) * 1000 : 0;
      const departAt = Math.max(now, this.#uplinkAvailableAt) + serializationMs;
      this.#uplinkAvailableAt = departAt;
      const delayMs = Math.max(0, departAt - now + this.#profile.oneWayLatencyMs);
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        if (this.#profile.blackhole) return;
        this.#onDeliverToHost?.(piece);
      }, delayMs);
      this.#timers.add(timer);
    }
  }

  #scheduleDownlinkWire(wireText: string, envelope: EnvelopeV2, bytes: number): void {
    if (this.#profile.blackhole) return;

    if (this.#profile.shouldDropDownlinkBulk !== undefined && envelope.hdr.ch === "bulk") {
      const key = envelope.hdr.mid ?? `seq:${envelope.hdr.n}`;
      if (!this.#seenBulkKeys.has(key)) {
        this.#seenBulkKeys.add(key);
        const idx = this.#logicalBulkCounter++;
        if (this.#profile.shouldDropDownlinkBulk(idx)) {
          this.#droppedBulkKeys.add(key);
          this.#metrics.downlinkDroppedBulkMessages += 1;
        }
      }
      if (this.#droppedBulkKeys.has(key)) {
        // 同时覆盖首片到达但后续分片丢失（测试 EnvelopeReassembler 半包容错）与整块丢失
        if (envelope.hdr.last === true || envelope.hdr.idx === undefined || envelope.hdr.idx > 0) {
          return;
        }
      }
    }

    this.#metrics.downlinkWireBytes += bytes;
    this.#metrics.downlinkFrames += 1;
    if (bytes > this.#metrics.peakDownlinkFrameBytes) {
      this.#metrics.peakDownlinkFrameBytes = bytes;
    }

    // 计入真实下行套接字待发缓冲，直到物理链路串行化发送完毕才释放，驱动 OutboundChannelMux 64 KiB 水位闸门！
    this.#downlinkBufferedBytes += bytes;
    const now = performance.now();
    const rate = this.#profile.downlinkBytesPerSec;
    const serializationMs = rate > 0 ? (bytes / rate) * 1000 : 0;
    const departAt = Math.max(now, this.#downlinkAvailableAt) + serializationMs;
    this.#downlinkAvailableAt = departAt;
    const serializationWaitMs = Math.max(0, departAt - now);

    const drainTimer = setTimeout(() => {
      this.#timers.delete(drainTimer);
      this.#downlinkBufferedBytes = Math.max(0, this.#downlinkBufferedBytes - bytes);
      if (this.#profile.blackhole) return;
      const propTimer = setTimeout(() => {
        this.#timers.delete(propTimer);
        if (this.#profile.blackhole) return;
        this.#onDeliverToPhone?.(envelope);
      }, this.#profile.oneWayLatencyMs);
      this.#timers.add(propTimer);
    }, serializationWaitMs);
    this.#timers.add(drainTimer);
  }

  close(): void {
    this.#relayMux.stop();
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }
}

type DecryptedItem =
  | { kind: "json"; channel: string; message: Record<string, unknown>; byteLength: number }
  | { kind: "bin"; channel: string; payload: Buffer };

class SimulatedPhoneEndpoint {
  readonly #pskRoot: Buffer;
  readonly #pipe: ShapedRelayPipe;
  readonly #reassembler = new EnvelopeReassembler();
  #channel: E2eChannel | undefined;
  #handshakeCount = 0;
  #handshakeWaiter: ((envelope: EnvelopeV2) => void) | undefined;
  readonly #items: DecryptedItem[] = [];
  readonly #listeners = new Set<() => void>();

  constructor(pskRoot: Buffer, pipe: ShapedRelayPipe) {
    this.#pskRoot = pskRoot;
    this.#pipe = pipe;
  }

  get handshakeCount(): number {
    return this.#handshakeCount;
  }

  get connected(): boolean {
    return this.#channel !== undefined;
  }

  receiveEnvelope(envelope: EnvelopeV2): void {
    if (envelope.hdr.k === "hs") {
      this.#handshakeWaiter?.(envelope);
      return;
    }
    const complete = this.#reassembler.accept(envelope);
    if (!complete || !this.#channel) return;
    const opened = this.#channel.open(complete);
    if (opened === undefined) return;
    if (complete.hdr.k === "ping") {
      this.seal("ping", opened, "ctl");
      return;
    }
    if (complete.hdr.k === "bin") {
      this.#items.push({ kind: "bin", channel: complete.hdr.ch ?? "bulk", payload: opened });
    } else {
      const message = JSON.parse(opened.toString("utf8")) as Record<string, unknown>;
      this.#items.push({
        kind: "json",
        channel: complete.hdr.ch ?? "ctl",
        message,
        byteLength: opened.byteLength,
      });
    }
    for (const listener of [...this.#listeners]) listener();
  }

  async performHandshake(): Promise<void> {
    const hs = new DeviceHandshake(this.#pskRoot, false);
    const hs2Promise = new Promise<EnvelopeV2>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("HS2 timeout")), 10_000);
      this.#handshakeWaiter = (env) => {
        clearTimeout(timer);
        this.#handshakeWaiter = undefined;
        resolve(env);
      };
    });
    this.#pipe.sendFromPhone(
      buildPlaintextEnvelope({
        kind: "hs",
        room: ROOM,
        from: DEVICE_ID,
        to: HOST_ID,
        body: hs.start(),
      }),
    );
    const hs2Env = await hs2Promise;
    const hs2 = readHandshakeEnvelope(hs2Env);
    if (hs2.type !== "hs2") throw new Error(`Expected hs2, got ${hs2.type}`);
    const hs3 = hs.accept(hs2);
    this.#channel = new E2eChannel({ keys: hs.keys, role: "device" });
    this.#handshakeCount += 1;
    this.#pipe.sendFromPhone(
      buildPlaintextEnvelope({
        kind: "hs",
        room: ROOM,
        from: DEVICE_ID,
        to: HOST_ID,
        body: hs3,
      }),
    );
    // 发送首条认证协议版本绑定请求（与真实移动端一致）
    this.sendJson({ type: "host.shared_workspace.roots.read", requestId: "bootstrap-roots" });
    const boot = await this.waitForJson((m) => m.requestId === "bootstrap-roots", 10_000);
    expect(boot.message.ok).toBe(true);
  }

  seal(kind: "data" | "bin" | "ping", payload: Uint8Array, lane: "ctl" | "bulk" = "ctl"): void {
    if (!this.#channel) throw new Error("Channel not established");
    const envelope = this.#channel.seal(
      { k: kind, room: ROOM, from: DEVICE_ID, to: HOST_ID, n: this.#channel.nextSequence(lane), ch: lane },
      payload,
    );
    this.#pipe.sendFromPhone(envelope);
  }

  sendJson(payload: Record<string, unknown>): void {
    this.seal("data", Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"), "ctl");
  }

  async waitForJson(
    predicate: (message: Record<string, unknown>, channel: string) => boolean,
    timeoutMs = 15_000,
  ): Promise<{ message: Record<string, unknown>; channel: string; byteLength: number }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = this.#items.findIndex((item) => item.kind === "json" && predicate(item.message, item.channel));
      if (idx >= 0) {
        const matched = this.#items.splice(idx, 1)[0] as Extract<DecryptedItem, { kind: "json" }>;
        return { message: matched.message, channel: matched.channel, byteLength: matched.byteLength };
      }
      const remain = deadline - Date.now();
      if (remain <= 0) {
        throw new Error(`waitForJson timed out after ${timeoutMs}ms`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.#listeners.delete(onItem);
          resolve();
        }, remain);
        const onItem = (): void => {
          clearTimeout(timer);
          this.#listeners.delete(onItem);
          resolve();
        };
        this.#listeners.add(onItem);
      });
    }
  }

  async waitForChunk(
    transferId: string,
    timeoutMs = 15_000,
  ): Promise<{ offset: number; data: Buffer; channel: string }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = this.#items.findIndex((item) => {
        if (item.kind !== "bin") return false;
        const decoded = decodeArtifactChunkFrame(item.payload);
        return decoded.transferId === transferId;
      });
      if (idx >= 0) {
        const matched = this.#items.splice(idx, 1)[0] as Extract<DecryptedItem, { kind: "bin" }>;
        const decoded = decodeArtifactChunkFrame(matched.payload);
        return { offset: decoded.offset, data: Buffer.from(decoded.data), channel: matched.channel };
      }
      const remain = deadline - Date.now();
      if (remain <= 0) {
        throw new Error(`waitForChunk(${transferId}) timed out after ${timeoutMs}ms`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.#listeners.delete(onItem);
          resolve();
        }, remain);
        const onItem = (): void => {
          clearTimeout(timer);
          this.#listeners.delete(onItem);
          resolve();
        };
        this.#listeners.add(onItem);
      });
    }
  }
}

/** 构造 ~360 KB 的合法高分辨率 BMP 图像，用于实测服务端 sips 缩略图压缩比。 */
function createHighResBmpBuffer(width: number, height: number): Buffer {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const totalSize = 54 + pixelBytes;
  const buf = Buffer.alloc(totalSize);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(totalSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(pixelBytes, 34);
  const noise = randomBytes(4097);
  for (let y = 0; y < height; y++) {
    const base = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      const n = noise[(y * width + x) % noise.length]!;
      buf[base + x * 3] = (x + n) & 0xff;
      buf[base + x * 3 + 1] = (y + (n >> 1)) & 0xff;
      buf[base + x * 3 + 2] = ((x ^ y) + n) & 0xff;
    }
  }
  return buf;
}

describe("Shared Workspace degraded network & low-bandwidth end-to-end simulation", () => {
  let stateDir: string | undefined;
  let workspaceDir: string | undefined;
  let pipe: ShapedRelayPipe | undefined;
  let hostLink: DeviceLink | undefined;
  let phone: SimulatedPhoneEndpoint | undefined;

  afterEach(async () => {
    hostLink?.close();
    pipe?.close();
    if (stateDir) await rm(stateDir, { recursive: true, force: true });
    if (workspaceDir) await rm(workspaceDir, { recursive: true, force: true });
    hostLink = undefined;
    pipe = undefined;
    phone = undefined;
    stateDir = undefined;
    workspaceDir = undefined;
  });

  async function setupEnvironment(options: {
    shaper: ShaperProfile;
    hostBulkBytesPerSec?: number;
    relayBulkBytesPerSec?: number;
  }): Promise<{ rootId: string }> {
    stateDir = await mkdtemp(join(tmpdir(), "orbis-sw-weaknet-state-"));
    workspaceDir = await mkdtemp(join(tmpdir(), "orbis-sw-weaknet-files-"));

    const sharedWorkspaceManager = new SharedWorkspaceManager(stateDir);
    const added = await sharedWorkspaceManager.addRoot(workspaceDir, "工程共享目录", false);

    const pskRoot = randomKey();
    const record: DeviceRecord = {
      deviceId: DEVICE_ID,
      devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
      pskRoot: toBase64Url(pskRoot),
      label: "WeakNet Phone",
      createdAt: Date.now(),
      revoked: false,
    };

    pipe = new ShapedRelayPipe(options.shaper, options.relayBulkBytesPerSec ?? 0);

    let eventSeq = 1;
    const sendHostJson = (message: Record<string, unknown>): void => {
      const wireMsg = { protocolVersion: PROTOCOL_VERSION, ...message };
      const channel = channelForDeviceMessage(wireMsg as unknown as { type: string; event?: { type?: string } });
      hostLink?.send(Buffer.from(JSON.stringify(wireMsg), "utf8"), channel);
    };

    const downloads = new HostDownloadService({
      indexPath: hostArtifactIndexPath(stateDir),
      publishEvent: (_deviceId, runtimeId, event: RuntimeEvent) => {
        sendHostJson({
          type: "runtime.event",
          runtimeId,
          sequence: eventSeq++,
          event,
        });
      },
      publishMessage: (_deviceId, message: RelayToDeviceMessage) => {
        sendHostJson(message as unknown as Record<string, unknown>);
      },
      publishBinary: (_deviceId, frame: Uint8Array) => {
        hostLink?.sendBinary(frame);
      },
    });
    await downloads.load();

    hostLink = new DeviceLink({
      hostId: HOST_ID,
      device: record,
      probeIntervalMs: 0,
      ...(options.hostBulkBytesPerSec === undefined ? {} : { bulkBytesPerSecond: options.hostBulkBytesPerSec }),
      onBulkThrottled: () => pipe?.noteHostBulkThrottled(),
      onPayload: (payload, frame, pathKind) => {
        hostLink?.bindProtocolVersion(pathKind, PROTOCOL_VERSION);
        if (frame !== "data") return;
        const msg = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
        const type = msg.type as string;
        if (type === "host.shared_workspace.roots.read") {
          void sharedWorkspaceManager.handleRootsRead(msg.requestId as string).then((res) => sendHostJson(res));
          return;
        }
        if (type === "host.shared_workspace.list") {
          void sharedWorkspaceManager
            .handleList(
              msg.requestId as string,
              msg.rootId as string,
              (msg.relPath as string) ?? "",
              msg.query as string | undefined,
            )
            .then((res) => sendHostJson(res));
          return;
        }
        if (type === "host.shared_workspace.read_file") {
          void sharedWorkspaceManager
            .handleReadFile(
              msg.requestId as string,
              msg.rootId as string,
              msg.relPath as string,
              msg.maxBytes as number | undefined,
              msg.thumbnailMaxPx as number | undefined,
            )
            .then((res) => sendHostJson(res));
          return;
        }
        if (type === "host.shared_workspace.write_file") {
          void sharedWorkspaceManager
            .handleWriteFile(
              msg.requestId as string,
              msg.rootId as string,
              msg.relPath as string,
              msg.encoding as "utf8" | "base64",
              msg.content as string,
              Boolean(msg.overwrite),
            )
            .then((res) => sendHostJson(res));
          return;
        }
        if (type === "host.shared_workspace.rename") {
          void sharedWorkspaceManager
            .handleRename(msg.requestId as string, msg.rootId as string, msg.relPath as string, msg.newName as string)
            .then((res) => sendHostJson(res));
          return;
        }
        if (type === "runtime.command") {
          const cmd = msg.command as RuntimeCommand;
          if (cmd.type === "file.download" || cmd.type === "artifact.download") {
            void downloads.offerDownload(DEVICE_ID, msg.runtimeId as string, msg.commandId as string, cmd);
          } else if (cmd.type === "artifact.cancel") {
            downloads.handleTransferControl(DEVICE_ID, msg.runtimeId as string, cmd);
          }
          return;
        }
        if (type === "artifact.read") {
          void downloads.handleRead(DEVICE_ID, {
            transferId: msg.transferId as string,
            requestId: msg.requestId as string,
            offset: msg.offset as number,
            length: msg.length as number,
          });
          return;
        }
        if (type === "artifact.done") {
          downloads.handleDone(DEVICE_ID, msg.transferId as string);
        }
      },
    });

    phone = new SimulatedPhoneEndpoint(pskRoot, pipe);
    const sink = pipe.bindEndpoints({
      onDeliverToPhone: (env) => phone?.receiveEnvelope(env),
      onDeliverToHost: (env) => hostLink?.handle("relay", env),
    });
    hostLink.attach("relay", sink);
    await phone.performHandshake();
    pipe.resetMetrics();

    return { rootId: added.id };
  }

  it("Scenario 1: Host BulkTokenBucket < 1 MB/s admits indivisible 1 MiB chunks via debt repayment instead of deadlocking", async () => {
    // 验证本次定位并修复的真实缺陷：
    // 修复前：Host bulkBytesPerSecond = 384 KB/s (< 1.05 MB) 时，1 MiB ArtifactChunk 大于桶容量，BulkTokenBucket.take 永远返回 false（100% 永久死锁）。
    // 修复后：满桶且无欠账时放行单块 1 MiB 并记入负令牌欠账，欠账偿还期间主动节流丢弃突发的第 2 块，偿清后重传补齐并通过 SHA-256 校验。
    await setupEnvironment({
      shaper: { oneWayLatencyMs: 20, downlinkBytesPerSec: 0, uplinkBytesPerSec: 0 },
      hostBulkBytesPerSec: 384 * 1024,
    });

    const chunkLen = 1024 * 1024;
    const totalSize = 2 * chunkLen; // 两个完整 1 MiB 不可切分分片，均大于 384 KB/s 桶容量
    const rawContent = randomBytes(totalSize);
    const expectedSha256 = createHash("sha256").update(rawContent).digest("hex");
    const targetPath = join(workspaceDir!, "archive-2mb.bin");
    await writeFile(targetPath, rawContent);

    phone!.sendJson({
      type: "runtime.command",
      runtimeId: HOST_ID,
      commandId: "dl-bucket-1",
      command: { type: "file.download", path: targetPath },
    });
    const startedMsg = await phone!.waitForJson(
      (m) => m.type === "runtime.event" && (m.event as Record<string, unknown>)?.type === "artifact.started",
    );
    const transferId = ((startedMsg.message.event as Record<string, unknown>).transferId) as string;

    phone!.sendJson({
      type: "artifact.read",
      transferId,
      requestId: "r-chunk-0",
      offset: 0,
      length: chunkLen,
    });
    phone!.sendJson({
      type: "artifact.read",
      transferId,
      requestId: "r-chunk-1-early",
      offset: chunkLen,
      length: chunkLen,
    });

    // 异步读盘先完成的那一块 1 MiB 被满桶放行，另一块 1 MiB 因负欠账被主动节流丢弃（修复前两块均永久死锁）
    const firstArrived = await phone!.waitForChunk(transferId, 5_000);
    expect([0, chunkLen]).toContain(firstArrived.offset);
    expect(firstArrived.data.byteLength).toBe(chunkLen);
    expect(pipe!.metrics.bulkThrottledCount).toBeGreaterThanOrEqual(1);

    await expect(phone!.waitForChunk(transferId, 250)).rejects.toThrow(/timed out/);

    const missingOffset = firstArrived.offset === 0 ? chunkLen : 0;
    // 等待 1 MiB 负令牌欠账按 384 KB/s 偿清（约 2.75s）后，PullScheduler 单洞重传立即拿到缺失的 1 MiB 块
    await new Promise((r) => setTimeout(r, 2_750));
    phone!.sendJson({
      type: "artifact.read",
      transferId,
      requestId: "r-chunk-missing-retry",
      offset: missingOffset,
      length: chunkLen,
    });
    const secondArrived = await phone!.waitForChunk(transferId, 5_000);
    expect(secondArrived.offset).toBe(missingOffset);
    expect(secondArrived.data.byteLength).toBe(chunkLen);

    const assembled = firstArrived.offset === 0
      ? Buffer.concat([firstArrived.data, secondArrived.data])
      : Buffer.concat([secondArrived.data, firstArrived.data]);
    expect(createHash("sha256").update(assembled).digest("hex")).toBe(expectedSha256);
    phone!.sendJson({ type: "artifact.done", transferId });
  }, 20_000);

  it("Scenario 2: Extreme low bandwidth (64 KiB/s / 512 kbps, 180ms RTT) keeps ctl/msg snappy while streaming 1.75 MiB via 128 KiB chunks with zero RTO storms", async () => {
    const { rootId } = await setupEnvironment({
      shaper: {
        oneWayLatencyMs: 90, // 180ms RTT
        downlinkBytesPerSec: 64 * 1024, // 64 KiB/s (~512 kbps)
        uplinkBytesPerSec: 64 * 1024,
      },
      relayBulkBytesPerSec: 64 * 1024,
    });

    const largeSize = SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES + 262_144; // 1.75 MiB = 14 x 128 KiB
    const largeBytes = randomBytes(largeSize);
    const expectedSha = createHash("sha256").update(largeBytes).digest("hex");
    const largeFilePath = join(workspaceDir!, "mockup-bundle.pdf");
    await writeFile(largeFilePath, largeBytes);
    await writeFile(join(workspaceDir!, "notes.md"), "# 会议纪要\n弱网下依然秒开。\n", "utf8");

    // Step A: 点击 1.75 MiB PDF -> 1.5 MB 内联上限立即拦截并返回 tooLarge: true，不在 msg 通道塞入 ~2.4 MB Base64
    const tReadStart = performance.now();
    phone!.sendJson({
      type: "host.shared_workspace.read_file",
      requestId: "sw-read-oversized",
      rootId,
      relPath: "mockup-bundle.pdf",
      maxBytes: SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
    });
    const oversizedReply = await phone!.waitForJson((m) => m.requestId === "sw-read-oversized");
    const oversizedLatencyMs = Math.round(performance.now() - tReadStart);
    expect(oversizedReply.message).toMatchObject({
      ok: false,
      tooLarge: true,
      sizeBytes: largeSize,
    });
    expect(oversizedReply.byteLength).toBeLessThan(1024);
    expect(oversizedLatencyMs).toBeLessThan(700);

    // Step B: 回退到 bulk 通道 128 KiB 小分片拉取（模拟移动端高 RTT / 弱网小块模式），并在满载下载途中并发穿插交互操作
    phone!.sendJson({
      type: "runtime.command",
      runtimeId: HOST_ID,
      commandId: "dl-64k",
      command: { type: "file.download", path: largeFilePath },
    });
    const started = await phone!.waitForJson(
      (m) => m.type === "runtime.event" && (m.event as Record<string, unknown>)?.type === "artifact.started",
    );
    const transferId = ((started.message.event as Record<string, unknown>).transferId) as string;

    const chunkSize = 128 * 1024;
    const totalChunks = Math.ceil(largeSize / chunkSize); // 14 chunks
    const windowChunks = 4; // 512 KiB in-flight
    let nextChunkIdx = 0;
    let issuedRequests = 0;
    const receivedChunks = new Map<number, Buffer>();
    const chunkInterArrivalMs: number[] = [];
    let lastChunkAt = performance.now();

    const issueUpToWindow = (): void => {
      while (nextChunkIdx < totalChunks && nextChunkIdx - receivedChunks.size < windowChunks) {
        const offset = nextChunkIdx * chunkSize;
        const length = Math.min(chunkSize, largeSize - offset);
        nextChunkIdx += 1;
        issuedRequests += 1;
        phone!.sendJson({
          type: "artifact.read",
          transferId,
          requestId: `lowbw-${offset}`,
          offset,
          length,
        });
      }
    };

    const downloadStartAt = performance.now();
    issueUpToWindow();

    // 在 64 KiB/s 下行管道已被 bulk 分片塞满时，并发发起 ctl（读取根目录、重命名）与 msg（读取小 Markdown）
    const interactiveLatenciesMs: number[] = [];
    const interactiveProbeTask = (async () => {
      await new Promise((r) => setTimeout(r, 700));

      const t1 = performance.now();
      phone!.sendJson({ type: "host.shared_workspace.roots.read", requestId: "ctl-roots-mid-dl" });
      const rootsRes = await phone!.waitForJson((m) => m.requestId === "ctl-roots-mid-dl", 5_000);
      expect(rootsRes.channel).toBe("ctl");
      interactiveLatenciesMs.push(Math.round(performance.now() - t1));

      const t2 = performance.now();
      phone!.sendJson({ type: "host.shared_workspace.read_file", requestId: "msg-small-md", rootId, relPath: "notes.md" });
      const mdRes = await phone!.waitForJson((m) => m.requestId === "msg-small-md", 5_000);
      expect(mdRes.channel).toBe("msg");
      expect(mdRes.message).toMatchObject({ ok: true, content: expect.stringContaining("弱网下依然秒开") });
      interactiveLatenciesMs.push(Math.round(performance.now() - t2));

      const t3 = performance.now();
      phone!.sendJson({
        type: "host.shared_workspace.rename",
        requestId: "ctl-rename-mid-dl",
        rootId,
        relPath: "notes.md",
        newName: "notes-renamed.md",
      });
      const renameRes = await phone!.waitForJson((m) => m.requestId === "ctl-rename-mid-dl", 5_000);
      expect(renameRes.channel).toBe("ctl");
      expect(renameRes.message).toMatchObject({ ok: true, newRelPath: "notes-renamed.md" });
      interactiveLatenciesMs.push(Math.round(performance.now() - t3));
    })();

    while (receivedChunks.size < totalChunks) {
      const chunk = await phone!.waitForChunk(transferId, 12_000);
      const now = performance.now();
      chunkInterArrivalMs.push(Math.round(now - lastChunkAt));
      lastChunkAt = now;
      receivedChunks.set(chunk.offset, chunk.data);
      issueUpToWindow();
    }
    await interactiveProbeTask;
    phone!.sendJson({ type: "artifact.done", transferId });

    const totalDownloadMs = Math.round(performance.now() - downloadStartAt);
    const maxChunkGapMs = Math.max(...chunkInterArrivalMs);
    const maxInteractiveMs = Math.max(...interactiveLatenciesMs);
    const ordered = [...receivedChunks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, buf]) => buf);
    expect(createHash("sha256").update(Buffer.concat(ordered)).digest("hex")).toBe(expectedSha);

    // 1. 零伪超时重传：每个 128 KiB 分片到达间隔约 2.7s–3.3s (< 5,000ms 默认 RTO)，而旧 1 MiB 分片单块需 ~21.5s 会连撞两次 RTO
    expect(issuedRequests).toBe(totalChunks);
    expect(maxChunkGapMs).toBeLessThan(5_000);
    // 2. 控制与小文件交互插队：即便 64 KiB/s 链路持续满载约 38s，ctl/msg 操作仍在 ~0.3s–1.4s 内返回，无需等 38s
    expect(maxInteractiveMs).toBeLessThan(2_000);
    // 3. 写入层 8 KiB 分片将单条线上帧严格限制在 ~8.5 KB 以内
    expect(pipe!.metrics.peakDownlinkFrameBytes).toBeLessThan(12 * 1024);

    console.info(
      `[SIM-64KBps] oversizedGuard=${oversizedLatencyMs}ms, interactiveLatencies=${JSON.stringify(interactiveLatenciesMs)}ms, ` +
        `chunkGapsMax=${maxChunkGapMs}ms, totalDownload=${totalDownloadMs}ms, peakFrame=${pipe!.metrics.peakDownlinkFrameBytes}B`,
    );
  }, 65_000);

  it("Scenario 3: Congested cellular (128 KiB/s, 150ms RTT, 25% bulk packet loss) recovers dropped chunks cleanly & saves >92% wire bytes on 12-image scroll", async () => {
    const { rootId } = await setupEnvironment({
      shaper: {
        oneWayLatencyMs: 75, // 150ms RTT
        downlinkBytesPerSec: 128 * 1024, // 128 KiB/s (~1 Mbps)
        uplinkBytesPerSec: 128 * 1024,
        // 每 4 个逻辑 bulk 分片丢弃 1 个（25% 丢包率）
        shouldDropDownlinkBulk: (idx) => idx % 4 === 1,
      },
      relayBulkBytesPerSec: 128 * 1024,
    });

    const imgBuf = createHighResBmpBuffer(400, 300); // ~360 KB raw BMP
    const rawImagesTotalBytes = imgBuf.byteLength * 12;
    for (let i = 0; i < 12; i++) {
      await writeFile(join(workspaceDir!, `photo-${String(i).padStart(2, "0")}.bmp`), imgBuf);
    }
    const targetBin = randomBytes(6 * 128 * 1024); // 768 KiB = 6 x 128 KiB chunks
    const targetSha = createHash("sha256").update(targetBin).digest("hex");
    const targetBinPath = join(workspaceDir!, "release-patch.bin");
    await writeFile(targetBinPath, targetBin);

    // Part A: 模拟快速滑过 12 张大图（LIFO 视口淘汰前 8 张，并发上限 2 拉取最后可见 4 张 + Host sips 220px JPEG 缩略图）
    pipe!.resetMetrics();
    const scrollStart = performance.now();
    const visiblePhotos = ["photo-11.bmp", "photo-10.bmp", "photo-09.bmp", "photo-08.bmp"];
    for (let batch = 0; batch < visiblePhotos.length; batch += 2) {
      const slice = visiblePhotos.slice(batch, batch + 2);
      await Promise.all(
        slice.map(async (name) => {
          const reqId = `sw-thumb:${name}`;
          phone!.sendJson({
            type: "host.shared_workspace.read_file",
            requestId: reqId,
            rootId,
            relPath: name,
            maxBytes: SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
            thumbnailMaxPx: 220,
          });
          const reply = await phone!.waitForJson((m) => m.requestId === reqId, 10_000);
          expect(reply.message).toMatchObject({ ok: true, encoding: "base64" });
        }),
      );
    }
    const thumbScrollMs = Math.round(performance.now() - scrollStart);
    const thumbWireBytes = pipe!.metrics.downlinkWireBytes;
    const rawBase64IfUnthrottled = Math.ceil((rawImagesTotalBytes * 4) / 3);
    const wireSavingsRatio = 1 - thumbWireBytes / rawBase64IfUnthrottled;

    if (process.platform === "darwin") {
      expect(wireSavingsRatio).toBeGreaterThan(0.92);
    }

    // Part B: 25% bulk 丢包下执行 PullScheduler 单洞重传恢复
    phone!.sendJson({
      type: "runtime.command",
      runtimeId: HOST_ID,
      commandId: "dl-lossy",
      command: { type: "file.download", path: targetBinPath },
    });
    const started = await phone!.waitForJson(
      (m) => m.type === "runtime.event" && (m.event as Record<string, unknown>)?.type === "artifact.started",
    );
    const transferId = ((started.message.event as Record<string, unknown>).transferId) as string;

    const chunkLen = 128 * 1024;
    const received = new Map<number, Buffer>();
    let retransmitCount = 0;

    const pendingOffsets = [0, 1, 2, 3, 4, 5].map((i) => i * chunkLen);
    const inFlight = new Set<number>();
    const issueOffset = (offset: number, retry: boolean): void => {
      if (retry) retransmitCount += 1;
      inFlight.add(offset);
      phone!.sendJson({
        type: "artifact.read",
        transferId,
        requestId: `lossy-${offset}-${retry ? retransmitCount : 0}`,
        offset,
        length: chunkLen,
      });
    };

    while (inFlight.size < 4 && pendingOffsets.length > 0) {
      issueOffset(pendingOffsets.shift()!, false);
    }

    const lossyStart = performance.now();
    while (received.size < 6) {
      try {
        const chunk = await phone!.waitForChunk(transferId, 2_400);
        inFlight.delete(chunk.offset);
        received.set(chunk.offset, chunk.data);
        while (inFlight.size < 4 && pendingOffsets.length > 0) {
          issueOffset(pendingOffsets.shift()!, false);
        }
      } catch {
        // 严格只重传最靠前的缺片（oldest hole），避免整窗重复灌入慢链路
        const oldestHole = [...inFlight].sort((a, b) => a - b)[0];
        if (oldestHole !== undefined) {
          issueOffset(oldestHole, true);
        }
      }
    }
    const lossyElapsedMs = Math.round(performance.now() - lossyStart);
    phone!.sendJson({ type: "artifact.done", transferId });

    const finalBuf = Buffer.concat([0, 1, 2, 3, 4, 5].map((i) => received.get(i * chunkLen)!));
    expect(createHash("sha256").update(finalBuf).digest("hex")).toBe(targetSha);
    expect(pipe!.metrics.downlinkDroppedBulkMessages).toBeGreaterThanOrEqual(1);
    expect(retransmitCount).toBeGreaterThanOrEqual(1);
    expect(phone!.handshakeCount).toBe(1);

    console.info(
      `[SIM-128KBps-25%Loss] thumbScroll=${thumbScrollMs}ms, thumbWire=${thumbWireBytes}B (saved ${(wireSavingsRatio * 100).toFixed(1)}%), ` +
        `droppedBulk=${pipe!.metrics.downlinkDroppedBulkMessages}, holeRetransmits=${retransmitCount}, lossyDownload=${lossyElapsedMs}ms`,
    );
  }, 45_000);

  it("Scenario 4 & 5: High-RTT (300ms, 96 KiB/s) 2,000-file directory + 2 MB log excerpt + blackhole soft-timeout & zero-rehandshake recovery", async () => {
    const { rootId } = await setupEnvironment({
      shaper: {
        oneWayLatencyMs: 150, // 300ms RTT
        downlinkBytesPerSec: 96 * 1024, // 96 KiB/s
        uplinkBytesPerSec: 96 * 1024,
      },
    });

    const bigDir = join(workspaceDir!, "massive-logs");
    await mkdir(bigDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 2_000 }, (_, i) =>
        writeFile(join(bigDir, `item-${String(i).padStart(4, "0")}.txt`), `entry ${i}\n`, "utf8"),
      ),
    );
    const twoMbLog =
      "HEAD-MARKER-0001\n" +
      "2026-12-01 INFO worker heartbeat ok\n".repeat(58_000) +
      "TAIL-CRASH-REASON: upstream_gateway_timeout\n";
    await writeFile(join(workspaceDir!, "production.log"), twoMbLog, "utf8");

    // 4A: 2,000 文件大目录首屏扫描（Dirent 优先 + 仅 stat 前 200 项）
    pipe!.resetMetrics();
    const tList = performance.now();
    phone!.sendJson({
      type: "host.shared_workspace.list",
      requestId: "list-2000",
      rootId,
      relPath: "massive-logs",
    });
    const listReply = await phone!.waitForJson((m) => m.requestId === "list-2000", 10_000);
    const listLatencyMs = Math.round(performance.now() - tList);
    expect(listReply.message.entries as unknown[]).toHaveLength(SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);
    expect(listReply.message).toMatchObject({ ok: true, truncated: true, totalEntries: 2_000 });
    expect(listReply.byteLength).toBeLessThan(45 * 1024);

    // 4B: 服务端全量文件名搜索第 1,998 项（无需分页拉完 2,000 项）
    const tSearch = performance.now();
    phone!.sendJson({
      type: "host.shared_workspace.list",
      requestId: "search-1998",
      rootId,
      relPath: "massive-logs",
      query: "item-1998",
    });
    const searchReply = await phone!.waitForJson((m) => m.requestId === "search-1998", 10_000);
    const searchLatencyMs = Math.round(performance.now() - tSearch);
    expect(searchReply.message).toMatchObject({
      ok: true,
      totalEntries: 1,
      entries: [expect.objectContaining({ name: "item-1998.txt" })],
    });

    // 4C: 2.0 MB 运行日志预览 -> 仅传输 ~96 KB 首尾摘录，避免 2.0 MB 文本阻塞慢速链路 22 秒
    const tLog = performance.now();
    phone!.sendJson({
      type: "host.shared_workspace.read_file",
      requestId: "read-2mb-log",
      rootId,
      relPath: "production.log",
    });
    const logReply = await phone!.waitForJson((m) => m.requestId === "read-2mb-log", 10_000);
    const logLatencyMs = Math.round(performance.now() - tLog);
    const excerpt = logReply.message.content as string;
    expect(logReply.message).toMatchObject({ ok: true, truncated: true });
    expect(excerpt).toContain("HEAD-MARKER-0001");
    expect(excerpt).toContain("TAIL-CRASH-REASON: upstream_gateway_timeout");
    expect(Buffer.byteLength(excerpt, "utf8")).toBeLessThan(110 * 1024);

    // Scenario 5: 进电梯/地铁全黑洞断流 -> 软超时提示而不掐断加密会话 -> 恢复信号后零重握手直连恢复
    pipe!.updateProfile({ blackhole: true });
    phone!.sendJson({
      type: "host.shared_workspace.list",
      requestId: "blackhole-req",
      rootId,
      relPath: "",
    });
    await expect(phone!.waitForJson((m) => m.requestId === "blackhole-req", 1_500)).rejects.toThrow(/timed out/);
    expect(phone!.connected).toBe(true);

    pipe!.updateProfile({ blackhole: false });
    const tRecover = performance.now();
    phone!.sendJson({
      type: "host.shared_workspace.list",
      requestId: "after-blackhole-retry",
      rootId,
      relPath: "",
    });
    const recovered = await phone!.waitForJson((m) => m.requestId === "after-blackhole-retry", 5_000);
    const recoverLatencyMs = Math.round(performance.now() - tRecover);
    expect(recovered.message).toMatchObject({ ok: true });
    expect(phone!.handshakeCount).toBe(1);

    console.info(
      `[SIM-300msRTT+Blackhole] list2000=${listLatencyMs}ms (${listReply.byteLength}B), search1998=${searchLatencyMs}ms, ` +
        `log2MBExcerpt=${logLatencyMs}ms (${logReply.byteLength}B), blackholeRecover=${recoverLatencyMs}ms, handshakes=${phone!.handshakeCount}`,
    );
  }, 45_000);
});
