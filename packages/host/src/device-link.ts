/**
 * 一台设备的链路聚合：把该设备的多条 Path 收成一条「能收发字节的通道」（spec §6.2）。
 *
 * 三条不变量：
 * 1. **每条路径一套独立的会话密钥。** §6.2 要求「每次切换重跑一次握手，不沿用密钥」，
 *    所以换路不是换个 socket，而是换一整套 `k_h2d` / `k_d2h`。这里因此按路径存会话，
 *    而不是按设备存会话。
 * 2. **入站跟着来路回，出站跟着生效路径走。** 握手应答必须原路返回（对端只在等那条路），
 *    而主动推送（`device.ready` / `runtime.event`）走当前认定的最优路径。
 * 3. **延迟采样与选路分离。** 可用路径每两秒采样，只有生效路径的 RTT 公告给设备；采样不换路。
 */
import { E2eError, type DeviceRecord } from "@orbis/e2e";
import {
  EnvelopeReassembler,
  OutboundChannelMux,
  PIECE_HEADER_BYTES,
  PIECE_MAX_CT_CHARS,
  fragmentEnvelope,
  isPieceEnvelope,
  type EnvelopeChannel,
  type EnvelopeV2,
  type OutboundQueueDiagnostic,
  type OutboundQueueSource,
  type PathKind,
  type SessionSyncRange,
} from "@orbis/protocol";

import { HostDeviceSession } from "./device-session.js";
import { UnsupportedDeviceEventError, type DeviceProtocolVersion } from "./device-protocol.js";
import { PathSelector, type PathChange } from "./path.js";
import { relayHistoryMode, type RelayHistoryMode } from "./history-delivery.js";

/**
 * 一条路径的出站出口。谁提供的不重要，重要的是它只说「把这条信封送出去」。
 *
 * `backlog` 是这条路径**还没发出去的字节数**（`ws.bufferedAmount` / `bufferedAmount`）。
 * 它在多路复用里是水位判据：`bulk` 只在 backlog 低时才往 socket 里写，这样一条新产生的
 * 控制帧前面最多只剩水位那点字节。不提供就退化成「只按优先级重排，不做水位控制」。
 */
export type PathSink = ((envelope: EnvelopeV2) => void) & {
  backlog?: () => number;
  channelBacklog?: (channel: EnvelopeChannel) => number;
  supportsHistoryStreams?: () => boolean;
  onDrain?: (listener: (() => void) | undefined) => void;
  close?: () => void;
};

export const SESSION_SYNC_WIRE_LIMIT_BYTES = 12 * 1024 * 1024;
export type SessionSyncRejection = {
  reason: "closed" | "path_unavailable" | "session_not_ready" | "delivery_limit" | "sync_byte_limit" | "message_byte_limit";
  path: PathKind | undefined;
  deliveries: number;
  syncQueuedBytes: number;
  nonBulkQueuedBytes: number;
  bulkQueuedBytes: number;
  wireBytes: number;
};
export type QueueAdmissionRejection = {
  channel: EnvelopeChannel;
  requestedBytes: number;
  queuedBytes: number;
  queueLimitBytes: number;
  sessionReset?: boolean;
  source?: OutboundQueueSource;
};
/** Includes AEAD/base64 and conservative escaped routing headers on every slice. */
export function sessionSyncWireBytes(payloadBytes: number): number {
  const ctChars = Math.ceil((payloadBytes + 16) * 4 / 3);
  return ctChars + Math.max(1, Math.ceil(ctChars / PIECE_MAX_CT_CHARS)) * 4096;
}
type SyncDelivery = {
  kind: PathKind; bytes: number; remaining: number; done: (written: boolean) => void;
  detail?: boolean;
  /** ADR-0037 §7：每写出一片就报告一次进展；协调者据此区分"慢"与"卡死"。 */
  onProgress?: () => void;
};

/**
 * 探针载荷的首字节。
 *
 * 两端各自只认**自己的**标签：是自己的就说明这是自己那条的回声（算 RTT），不是就原样回一遍。
 * 之所以要标签而不是「在待测表里找得到」：两边计数器都从 0 开始，靠数值判身份必然撞车，
 * 撞车的表现是「对端永远收不到回声、延迟越测越大」。
 */
export const PROBE_TAG_HOST = 0x48; // 'H'
const PROBE_BYTES = 9;
const DEFAULT_PROBE_INTERVAL_MS = 2_000;
const PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_REACTIVE_RESET_INTERVAL_MS = 2_000;
export const DEFAULT_STALE_PATH_SUSPECT_MS = 2_500;
export const DEFAULT_P2P_STALE_PATH_SUSPECT_MS = 4_500;
export const DEFAULT_SUSPECT_PROBE_DEADLINE_MS = 1_200;
export const DEFAULT_P2P_SUSPECT_PROBE_DEADLINE_MS = 1_800;
const PATH_PRIORITY_ORDER: readonly PathKind[] = ["lan", "p2p", "relay"];
type InboundFreshnessTrigger = "handshake" | "data" | "peer_ping" | "host_pong";

export type ActivePathChange = {
  from: PathKind | undefined;
  to: PathKind | undefined;
  rttMs: number | undefined;
};

export type DeviceLinkOptions = {
  compatible?: boolean;
  hostId: string;
  device: DeviceRecord;
  /** 0 表示不探测；默认每两秒采样可用路径的 RTT。 */
  probeIntervalMs?: number;
  /** ADR-0146 §2：高优路径多久无入站即在低优路径新鲜入站时进入 suspect 降级探测（默认 3000ms）。 */
  stalePathSuspectMs?: number;
  /** ADR-0146 §2：suspect 路径主动取证探针的剔除截止时间（默认 1200ms）。 */
  suspectProbeDeadlineMs?: number;
  /** 生效路径变了。HostService 据此给手机发 `device.path`（§6.2 / §14 B4）。 */
  onActivePathChange?: (change: ActivePathChange) => void;
  /**
   * 实时控制可达性变了（是否存在至少一条 `ready` 且未标记 `isPeerAbsent` 的可用路径）。
   * ADR-0151 Invariant 3：把「E2EE 会话仍驻留」与「对端当前实时可达」显式解耦，使单路径中继
   * 收到 `device_offline`（`markPeerAbsent("relay")`）时同样立即释放远端手势并启动 60s 租约。
   */
  onReachabilityChange?: (reachable: boolean) => void;
  /** 当前生效路径的新 RTT 样本。仅更新展示，不执行换路时的业务清理。 */
  onActiveRttUpdated?: (kind: PathKind, rttMs: number) => void;
  /**
   * 一条路径上的握手**刚刚完成**——包括在**同一条**路上重新握手（手机重开就是这样：
   * 它连的还是那条中继，Host 这边压根不知道中间断过）。
   *
   * 与 `onActivePathChange` 分开，是因为这两件事的触发条件不同：重新握手不改变生效路径，
   * 但对端在断开期间错过的东西一样多（`runtime.online` / `offline`），需要同样被补一次。
   */
  onSessionReady?: (kind: PathKind, active: PathKind, change: PathChange) => void;
  /** 收到业务载荷（`data` 帧解密后的明文）。`frame` 区分 JSON 文本与裸字节。 */
  onPayload?: (payload: Buffer, frame: "data" | "bin", path: PathKind) => void;
  /**
   * 一片分片因为 `bulk` 限速被丢掉（见 `BulkTokenBucket`）。
   *
   * 给它一个回调而不是静默丢弃：限速是「主动降速」，不是故障，但运维时得看得见它，
   * 否则「速度上不去」会被当成链路问题查。
   */
  onBulkThrottled?: (bytes: number) => void;
  /**
   * 一片 `bulk` 在应用层队列里等了超过一秒（链路积压把水位顶住）。
   *
   * 这是「控制面为什么还慢」的直接证据：分片排队说明 socket 还没消化完，而此时一条控制帧
   * 虽然能插队，但它前面那点**已经写进 socket、收不回来**的字节就是它要等的。
   */
  onBulkQueuedTooLong?: (kind: PathKind, queuedMs: number, queuedBytes: number) => void;
  /** Bounded queue attribution samples; contains metadata and counters only. */
  onQueueDiagnostic?: (kind: PathKind, sample: OutboundQueueDiagnostic) => void;
  /** 普通出站队列封帧前拒绝，记录后摘除当前路径以触发重新握手。 */
  onQueueAdmissionRejected?: (kind: PathKind, rejection: QueueAdmissionRejection) => void;
  /** 一条入站帧被判重放丢弃（限频后回调）：水位线错位的唯一可见信号。 */
  onStaleFrame?: (kind: PathKind, info: { channel: string; n: number; last: number }) => void;
  /**
   * `bulk` 等待队列的字节上限（见 `OutboundChannelMux`）。缺省 `DEFAULT_BULK_QUEUE_LIMIT_BYTES`。
   *
   * 它是**内存护栏**，比任何一条传输自己的在途窗口都大得多，正常传输撞不到它；调小它只会让
   * `sendBinary` 更早丢片（丢片由 pull 重传自愈，代价是一次 RTO）。测试用它把丢片路径逼出来。
   */
  bulkQueueLimitBytes?: number;
  /** 普通 `msg` 等待队列每路径上限，缺省 32 MiB。 */
  msgQueueLimitBytes?: number;
  /** `msg` 封帧前合并高水位（字节）；高于它时上层暂缓序列化并合并中间状态。 */
  msgCoalesceHighWaterBytes?: number;
  /** `msg` 队列排空并回到低水位以下时回调，唤醒上层冲刷合并后的最新状态。 */
  onMsgDrained?: (kind: PathKind) => void;
  /** 被动 `hs_reset` 提示的最小发送间隔（毫秒），缺省 2000ms。 */
  reactiveResetIntervalMs?: number;
  /** 控制 `ctl` 等待队列每路径上限，缺省 4 MiB。 */
  ctlQueueLimitBytes?: number;
  /** `bulk` channel 的速率上限（字节/秒）。`0`/缺省 = 不限速。 */
  bulkBytesPerSecond?: number;
  /** Opt-in: background catchup uses bulk on Relay; preview, manual history and LAN stay msg. */
  relayHistoryMode?: RelayHistoryMode;
  /**
   * 一条路径的底层写入**重试耗尽**——那几帧已经丢了，而它们的序号已经消耗。
   *
   * 调用方应当判死这条路径（`detach`）让选路回落：重发只会换一个新序号，接收侧的洞
   * 永远补不上。正常情况不该触发（写被拒先重试，见 `OutboundChannelMux`）。
   */
  onPathWriteAbandoned?: (kind: PathKind, error: unknown) => void;
  onError?: (error: unknown) => void;
};

/**
 * `bulk` channel 的令牌桶。
 *
 * 「channel 可以控制传输速率」的落地形态：桶空就丢这一片。丢分片在这个协议里是便宜的
 * ——pull 调度器按 chunk 重传（ADR-0005），一次丢片的代价是一次 RTO，而不是一次重连。
 *
 * `bytesPerSecond <= 0` 表示不限速（默认），此时永远有令牌，等于没有这道闸门。
 */
class BulkTokenBucket {
  #bytesPerSecond: number;
  #tokens: number;
  #updatedAt: number;
  readonly #now: () => number;

  constructor(bytesPerSecond: number, now: () => number = Date.now) {
    this.#bytesPerSecond = bytesPerSecond;
    this.#now = now;
    // 满桶开局：第一次发送不该被自己卡住。
    this.#tokens = Math.max(bytesPerSecond, 0);
    this.#updatedAt = now();
  }

  /** 桶最多攒一秒的量：允许一小段突发，但不允许攒出一次大爆发。 */
  #capacity(): number {
    return Math.max(this.#bytesPerSecond, 0);
  }

  hasTokens(bytes: number): boolean {
    if (this.#bytesPerSecond <= 0) return true;
    const now = this.#now();
    const capacity = this.#capacity();
    this.#tokens = Math.min(capacity, this.#tokens + ((now - this.#updatedAt) / 1000) * this.#bytesPerSecond);
    this.#updatedAt = now;
    const required = Math.min(bytes, capacity);
    return this.#tokens >= required;
  }

  take(bytes: number): boolean {
    if (this.#bytesPerSecond <= 0) return true;
    const now = this.#now();
    const capacity = this.#capacity();
    this.#tokens = Math.min(capacity, this.#tokens + ((now - this.#updatedAt) / 1000) * this.#bytesPerSecond);
    this.#updatedAt = now;
    // 单块不可再拆分的分片（如 1 MiB ArtifactChunk）可能大于 1 秒桶容量（如 128 KB/s 限速）：
    // 与 Relay BulkSendBudget 对齐，满桶无欠账时放行单块并扣成负令牌，靠后续偿还时间维持平均速率，避免永久死锁。
    const required = Math.min(bytes, capacity);
    if (this.#tokens < required) return false;
    this.#tokens -= bytes;
    return true;
  }
}

/**
 * 信封上该按哪个 channel 调度。
 *
 * **加密帧必须携带 `ch`**（ADR-0011 取消了"缺省 = 单流"）。缺失就是发送侧的 bug：
 * 这里直接抛，而不是默默当成 `ctl`——默默降级正是当初难查的那类问题。
 */
function muxChannelOf(envelope: EnvelopeV2): EnvelopeChannel {
  const channel = envelope.hdr.ch;
  if (channel === undefined) {
    throw new Error(`加密帧 ${envelope.hdr.k} 缺少 hdr.ch`);
  }
  return channel;
}

/** 路由头与 JSON 外壳的粗估开销。只用于队列记账，宁大勿小。 */
const ENVELOPE_HEADER_BYTES = 512;

/**
 * 明文 `payload` 封成信封、再切成片之后的线上字节数粗估：
 * `ct` 是 base64url（4/3），而每一片还要背一个片头（见 `piece.ts`）。
 *
 * 片头必须算进去：它决定 `hasBulkRoom()` 是否会提前丢掉一片合法分片。
 */
function envelopeBytesForPayload(payloadBytes: number): number {
  const ctChars = Math.ceil((payloadBytes + 32) / 3) * 4;
  const pieces = Math.max(1, Math.ceil(ctChars / PIECE_MAX_CT_CHARS));
  return ctChars + ENVELOPE_HEADER_BYTES + pieces * PIECE_HEADER_BYTES;
}

export class DeviceLink {
  readonly #options: DeviceLinkOptions;
  /** `bulk` channel 的限速令牌桶（见 `BulkTokenBucket`）。 */
  readonly #bulkBucket: BulkTokenBucket;
  readonly #deviceId: string;
  readonly #pskRoot: Buffer;
  readonly #selector: PathSelector;
  readonly #sessions = new Map<PathKind, HostDeviceSession>();
  readonly #sinks = new Map<PathKind, PathSink>();
  /**
   * 每条路径一个出站多路复用器（见 `OutboundChannelMux`）。
   *
   * 它存在的唯一理由是**延迟**：`hdr.ch` 把序号分开了，但所有 channel 的帧最终都写进同一个
   * socket，后写的超不过先写的。要让控制帧不排在分片后面，就必须在**写 socket 之前**把分片
   * 留下来——分片排队、控制插队。
   */
  readonly #muxes = new Map<PathKind, OutboundChannelMux<EnvelopeV2>>();
  readonly #syncDeliveries = new Set<SyncDelivery>();
  readonly #syncPieces = new WeakMap<EnvelopeV2, SyncDelivery>();
  #syncBytes = 0;
  #toolBytes = 0;
  #syncRejection: SessionSyncRejection | undefined;
  /**
   * 入站片的重组缓冲（见 `piece.ts`）。
   *
   * 放在 link 上而不是每条路径一份：**一条消息的所有片只会在一条路径上**（发送时
   * 一次性入队到当刻生效路径的 mux），所以拆开反而会弄丢掉属于另一条路径的半截消息。
   */
  readonly #reassembler: EnvelopeReassembler;
  /** 尚未回来的探测：`key` → 发出时刻与所属路径。 */
  readonly #pending = new Map<string, { sentAt: number; kind: PathKind }>();
  readonly #lastInboundAt = new Map<PathKind, number>();
  readonly #suspectTimers = new Map<PathKind, ReturnType<typeof setTimeout>>();
  readonly #handshakeVerifyTimers = new Map<PathKind, ReturnType<typeof setTimeout>>();
  readonly #missedDirectProbes = new Map<PathKind, number>();
  #lastDeviceInboundAt: number | undefined;
  #notificationProbe: { key: string; kind: PathKind; promise: Promise<boolean>; finish: (reachable: boolean) => void } | undefined;
  #probeTimer: NodeJS.Timeout | undefined;
  #probeCounter = 0;
  #reachable = false;
  #closed = false;
  readonly #lastReactiveResetAt = new Map<PathKind, number>();
  /**
   * 中继回报对端已不在的路径（`device_offline`）。中继不通知设备掉线，会话仍是 ready，
   * 探针会每轮换回一条回绝；对端在这条路上发来任何帧（重连后的 HS1 等）前不再探测它。
   * 会话、出口与选路保持不动，原因见 host-service 处理 `device_offline` 的注释。
   */
  readonly #absentPeers = new Set<PathKind>();

  constructor(options: DeviceLinkOptions) {
    this.#options = options;
    this.#deviceId = options.device.deviceId;
    this.#pskRoot = Buffer.from(options.device.pskRoot, "base64url");
    if (this.#pskRoot.length !== 32) {
      throw new E2eError("invalid_key_length", `设备 ${this.#deviceId} 的 pskRoot 不是 32 字节`);
    }
    this.#selector = new PathSelector();
    this.#bulkBucket = new BulkTokenBucket(options.bulkBytesPerSecond ?? 0);
    this.#reassembler = new EnvelopeReassembler({
      onRejected: (reason) => this.#options.onError?.(
        new Error(`片层丢弃了一条未完成的消息（${reason}）`),
      ),
    });
  }

  /** 当前生效路径。`undefined` 表示所有路径都不可用。 */
  get active(): PathKind | undefined {
    return this.#selector.active;
  }

  /** 是否存在至少一条当前会话已就绪（`ready`）且对端未标记缺席的实时可达控制路径（ADR-0151 Invariant 3）。 */
  get hasReachablePath(): boolean {
    if (this.#closed) return false;
    for (const kind of this.#selector.available) {
      if (!this.#absentPeers.has(kind) && this.#sessions.get(kind)?.state === "ready") {
        return true;
      }
    }
    return false;
  }

  /** APNS-L18: a retained session is not evidence that the phone can receive
   * an event. Probe the actual delivery path without changing reconnect state.
   * Concurrent notification edges share one bounded round trip. */
  confirmNotificationReachability(timeoutMs = 1_500): Promise<boolean> {
    const kind = this.active;
    if (this.#closed || kind === undefined || this.#absentPeers.has(kind)) return Promise.resolve(false);
    if (this.#notificationProbe?.kind === kind) return this.#notificationProbe.promise;
    this.#notificationProbe?.finish(false);
    const token = Buffer.alloc(8);
    token.writeBigUInt64BE(BigInt(this.#probeCounter++));
    const key = token.toString("hex");
    let finish!: (reachable: boolean) => void;
    const promise = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      finish = reachable => {
        clearTimeout(timer);
        this.#pending.delete(key);
        if (this.#notificationProbe?.key === key) this.#notificationProbe = undefined;
        resolve(reachable);
      };
    });
    this.#notificationProbe = { key, kind, promise, finish };
    this.#pending.set(key, { sentAt: performance.now(), kind });
    if (!this.#sendSealed("ping", Buffer.concat([Buffer.from([PROBE_TAG_HOST]), token]), kind, "ctl")) finish(false);
    return promise;
  }

  get activeRttMs(): number | undefined {
    return this.#selector.activeRttMs;
  }

  get paths(): readonly PathKind[] {
    return this.#selector.available;
  }

  isPathSuspect(kind: PathKind): boolean {
    return this.#selector.isSuspect(kind);
  }

  lastDeviceInboundAt(): number | undefined {
    return this.#lastDeviceInboundAt;
  }

  /** 是否存在除 `excluding` 之外当前已就绪且非怀疑态的活跃路径（ADR-0146 §1 多路径热备判据）。 */
  hasOtherFreshReadyPath(excluding: PathKind, now: number = performance.now()): boolean {
    for (const candidate of this.#selector.available) {
      if (candidate === excluding) continue;
      if (this.#absentPeers.has(candidate) || this.#selector.isSuspect(candidate)) continue;
      if (this.#sessions.get(candidate)?.state !== "ready") continue;
      const threshold = this.#staleSuspectThresholdMsFor(candidate);
      if (threshold !== undefined) {
        const lastAt = this.#lastInboundAt.get(candidate);
        if (lastAt === undefined || now - lastAt >= threshold) continue;
      }
      return true;
    }
    return false;
  }

  /**
   * 低优路径刚完成新握手时，对仍挂在账上但近期未收帧的高优直连路径发一帧非抢占式取证探针：
   * - 若高优直连仍存活（如仅 Relay 1006 闪断重连），探针回声在 1 个 RTT 内返回，直连全程 0 切路抖动；
   * - 若对端实际已强杀重启，直连在截止期内无任何入站回音，自动转入驱逐并关闭底层 `sink.close()`。
   */
  probeHigherPathsOnHandshake(handshakedKind: PathKind, freshnessWindowMs = 1_000): void {
    if (this.#closed) return;
    const rank = PATH_PRIORITY_ORDER.indexOf(handshakedKind);
    if (rank <= 0) return;
    const now = performance.now();
    for (let i = 0; i < rank; i += 1) {
      const higher = PATH_PRIORITY_ORDER[i]!;
      if (!this.#selector.available.includes(higher) || this.#selector.isSuspect(higher)) continue;
      if (this.#absentPeers.has(higher) || this.#sessions.get(higher)?.state !== "ready") continue;
      const lastAt = this.#lastInboundAt.get(higher);
      if (lastAt !== undefined && now - lastAt < freshnessWindowMs) continue;
      if (this.#handshakeVerifyTimers.has(higher)) continue;
      this.#sendHostProbe(higher);
      const deadlineMs = this.#suspectProbeDeadlineMsFor(higher);
      const probedAt = now;
      const timer = setTimeout(() => {
        this.#handshakeVerifyTimers.delete(higher);
        if (this.#closed || !this.#selector.available.includes(higher)) return;
        const latest = this.#lastInboundAt.get(higher);
        if (latest !== undefined && latest > probedAt) return;
        this.#evictDeadPath(higher);
      }, deadlineMs);
      timer.unref?.();
      this.#handshakeVerifyTimers.set(higher, timer);
    }
  }

  /**
   * 一条路径的出站出口（重新）挂上。**幂等**：同一个 `kind` 重复调用只更新出口引用。
   *
   * ## 为什么必须幂等
   *
   * LAN 的调用方是**每收到一帧**就调一次（`host-service` 的 `onEnvelope` 把随帧传下来的
   * 出口原样转给这里）。如果这里顺手重建多路复用器，`stop()` 会清掉队列里已封好、还没写进
   * socket 的 `bulk` 帧——它们的发送序号在 `seal()` 时就消耗掉了，对端收到的是一个**永久**
   * 空洞（见 `outbound-mux.ts` 文件头），表现为「下载卡死，重连才好」。
   *
   * ## 旧队列什么时候才该丢
   *
   * 不是「attach 时」，而是「**新会话确认时**」：每次 HS1 都换一套临时密钥、两侧序号从 0 重新
   * 开始（见 `HostDeviceSession`），那一刻旧会话的帧才真的作废。所以重建只发生在 `#resetMux`
   * 的两个调用点：`detach()`（这条 socket 死了）与 `handle()` 的 `confirmed`。
   */
  /** 该路径当前是否挂有出站物理出口。 */
  hasSink(kind: PathKind): boolean {
    return this.#sinks.has(kind);
  }

  /** 当前生效路径的 `msg` 通道是否处于积压态（供上层封帧前合并门控使用）。 */
  isMsgCongested(): boolean {
    const mux = this.#muxForActivePath();
    if (mux === undefined) return false;
    return mux.isMsgCongested(this.#options.msgCoalesceHighWaterBytes);
  }

  attach(kind: PathKind, sink: PathSink): void {
    const previous = this.#sinks.get(kind);
    if (previous !== undefined && previous !== sink) {
      previous.onDrain?.(undefined);
    }
    this.#sinks.set(kind, sink);
    if (!this.#muxes.has(kind)) this.#muxes.set(kind, this.#createMux(kind));
    sink.onDrain?.(() => {
      this.#muxes.get(kind)?.notifyDrained();
    });
  }

  #lastStaleReportAt = 0;

  #reportStale(kind: PathKind, info: { channel: string; n: number; last: number }): void {
    const now = Date.now();
    if (now - this.#lastStaleReportAt < 10_000) return;
    this.#lastStaleReportAt = now;
    this.#options.onStaleFrame?.(kind, info);
  }

  /** 一条路径的出站多路复用器。出口是**动态**读的——理由见 `attach`。 */
  #createMux(kind: PathKind): OutboundChannelMux<EnvelopeV2> {
    return new OutboundChannelMux<EnvelopeV2>({
      ...(this.#options.onQueueDiagnostic === undefined ? {} : {
        onQueueDiagnostic: (sample: OutboundQueueDiagnostic) => this.#options.onQueueDiagnostic?.(kind, sample),
      }),
      ...(this.#options.onMsgDrained === undefined ? {} : {
        onMsgDrained: () => {
          if (this.#selector.active === kind) this.#options.onMsgDrained?.(kind);
        },
      }),
      // 出口不能在这里捕获：调用方可能在后续帧到来时替换 sink 对象，捕获构造时那一个会把帧写进一条已经作废的 socket。
      write: (envelope) => {
        const sink = this.#sinks.get(kind);
        if (sink === undefined) throw new Error("path_unavailable");
        sink(envelope);
        const delivery = this.#syncPieces.get(envelope);
        if (delivery !== undefined) {
          this.#syncPieces.delete(envelope);
          delivery.remaining -= 1;
          // 进展先于完成：最后一片也算一次进展，随后才结束这条投递。
          try { delivery.onProgress?.(); } catch { /* 进展回调不能影响发送路径 */ }
          if (delivery.remaining === 0) this.#finishSyncDelivery(delivery, true);
        }
      },
      backlog: () => this.#sinks.get(kind)?.backlog?.() ?? 0,
      channelBacklog: (channel) => {
        const sink = this.#sinks.get(kind);
        return sink?.channelBacklog?.(channel) ?? sink?.backlog?.() ?? 0;
      },
      ...(this.#options.bulkQueueLimitBytes === undefined
        ? {}
        : { bulkQueueLimitBytes: this.#options.bulkQueueLimitBytes }),
      ...(this.#options.msgQueueLimitBytes === undefined
        ? {}
        : { msgQueueLimitBytes: this.#options.msgQueueLimitBytes }),
      ...(this.#options.ctlQueueLimitBytes === undefined
        ? {}
        : { ctlQueueLimitBytes: this.#options.ctlQueueLimitBytes }),
      // 主机侧要丢 `bulk` 就在**封帧之前**丢（`#sendSealed` 里问 `hasBulkRoom`）。这里的帧
      // 已经封好了，丢弃会让发送序号推进却到不了对端——接收侧就是一个永久空洞。
      onWriteAbandoned: (_channel, _attempts, error) => {
        this.resetSession(kind);
        this.#options.onPathWriteAbandoned?.(kind, error);
      },
      ...(this.#options.onBulkQueuedTooLong === undefined
        ? {}
        : { onBulkQueuedTooLong: (queuedMs: number, queuedBytes: number) => {
          this.#options.onBulkQueuedTooLong?.(kind, queuedMs, queuedBytes);
        } }),
    });
  }

  /**
   * 一条路径上刚确认了一次**新会话**：旧队列里压着的帧属于已经死掉的会话，在这里丢掉。
   *
   * 两个调用点都满足「新会话 = 新序号空间」：`detach()`（socket 死了，重连必然重跑握手）与
   * `handle()` 的 `confirmed`（每次 HS1 都换密钥、`E2eChannel` 序号从 0 开始）。只有在这两处
   * 丢已封帧才留不下空洞；在别处丢（例如逐帧的 `attach`）就是那个永久空洞。
   */
  #resetMux(kind: PathKind): void {
    if (this.#notificationProbe?.kind === kind) this.#notificationProbe.finish(false);
    this.#muxes.get(kind)?.stop();
    this.#loseSyncDeliveries(kind);
    this.#muxes.set(kind, this.#createMux(kind));
  }

  /**
   * 重置一条路径上的 E2E 会话（队列准入拒绝、写入重试耗尽、握手帧异常等），但**保留物理出站出口**。
   *
   * 常驻中继连接（Relay WebSocket）在单设备队列溢出时并不会断线重连，若把 `#sinks` 一并删掉，
   * 对端后续发来的 `HS1` 重新握手帧会因「路径没有出口」被永久丢弃。仅物理通道本身断开时才调 `detach()`。
   */
  resetSession(kind: PathKind): void {
    const relaySink = kind === "relay" ? this.#sinks.get("relay") : undefined;
    const activeReset = relaySink === undefined ? undefined : this.#sessions.get("relay")?.buildActiveResetEnvelope();
    if (this.#notificationProbe?.kind === kind) this.#notificationProbe.finish(false);
    this.#clearSuspectTimer(kind);
    this.#lastInboundAt.delete(kind);
    this.#missedDirectProbes.delete(kind);
    this.#sessions.delete(kind);
    this.#absentPeers.delete(kind);
    this.#lastReactiveResetAt.delete(kind);
    if (this.#sinks.has(kind)) {
      this.#resetMux(kind);
    } else {
      this.#muxes.get(kind)?.stop();
      this.#muxes.delete(kind);
      this.#loseSyncDeliveries(kind);
    }
    for (const [key, pending] of this.#pending) {
      if (pending.kind === kind) this.#pending.delete(key);
    }
    const unavailableChange = this.#selector.markUnavailable(kind);
    if (this.#selector.active === undefined) this.#reassembler.clear();
    this.#syncProbeTimer();
    this.#syncReachability();
    this.#announce(unavailableChange);
    if (activeReset !== undefined && relaySink !== undefined) {
      try { relaySink(activeReset); } catch { /* 提示帧尽力发送，底层掉线由连接状态机单独处理 */ }
    }
  }

  /**
   * 一条路径的物理传输连接断开（如 LAN socket 关闭或 Host 自身中继连接断开）。
   * 连同出站出口与会话一并摘除；如果它正是生效路径，选路器会**立刻**换到剩下的最优路径——不等采样。
   */
  detach(kind: PathKind): void {
    const oldSink = this.#sinks.get(kind);
    oldSink?.onDrain?.(undefined);
    this.#sinks.delete(kind);
    this.resetSession(kind);
  }

  /** 处理一条入站帧。返回它是否被某条路径消化掉。 */
  handle(kind: PathKind, envelope: EnvelopeV2, lanVersion?: DeviceProtocolVersion): boolean {
    const sink = this.#sinks.get(kind);
    if (sink === undefined) return false;
    // 片先拼回整条信封：解密、序号检查、`ch` 校验都只认完整信封——片层自己什么都不判
    // （见 `piece.ts`），否则就会存在第二份合法性真相。
    const complete = this.#reassembler.accept(envelope);
    if (complete === undefined) return isPieceEnvelope(envelope);
    const session = this.#session(kind);
    if (kind === "relay" && session.state === "idle" && complete.hdr.k !== "hs" && complete.hdr.k !== "pair") {
      const now = Date.now();
      const minInterval = Math.max(0, this.#options.reactiveResetIntervalMs ?? DEFAULT_REACTIVE_RESET_INTERVAL_MS);
      const lastAt = this.#lastReactiveResetAt.get("relay");
      if (lastAt === undefined || now - lastAt >= minInterval) {
        const reactiveReset = session.buildReactiveResetEnvelope(complete);
        if (reactiveReset !== undefined) {
          this.#lastReactiveResetAt.set("relay", now);
          try { sink(reactiveReset); } catch { /* 提示帧失败不影响既有 not_ready 诊断流程 */ }
        }
      }
    }
    const outcome = session.handle(complete, kind === "lan" || kind === "p2p" ? lanVersion : undefined);
    if (outcome.kind === "handshake-reply") {
      if (this.#options.compatible) {
        this.#announce(this.#selector.markUnavailable(kind));
        this.#syncProbeTimer();
      }
      this.#syncReachability();
      // HS1 invalidates the previous key before HS3 arrives. Stop old sealed
      // slices now; otherwise a stalled old queue can drain after HS2.
      this.#resetMux(kind);
      sink(outcome.envelope);
      return true;
    }
    if (outcome.kind === "confirmed") {
      // 新会话确认：序号空间从头开始（每次 HS1 都换一套临时密钥），所以旧队列里那些属于上一条
      // 会话的帧在这里作废。必须排在 `onSessionReady` **之前**——那个回调会立刻发出
      // `device.ready` / runtime 目录，它们得走新的调度器，否则会被随旧队列一起丢掉。
      this.#resetMux(kind);
      // 新会话 = 新的序号空间：上一条会话留下的半截消息永远凑不齐了。
      this.#reassembler.clear();
      this.#noteVerifiedInbound(kind, "handshake");
      // An encrypted Relay request must select the business format before this
      // path can replace an already usable path or publish versioned ready/state.
      if (session.protocolVersion === undefined) return true;
      // 刻意走 `onSessionReady` 而不是 `onActivePathChange`：一条路上**重新**握手时生效路径
      // 不变（`markAvailable` 会返回「没变」），但对端同样是「刚接上来」——它需要一份新的
      // runtime 目录。把它挂在「路径变了」上，手机重开就永远补不到（实测症状：多出一个 cwd
      // 是用户目录的进程，真正的 Pi 进程看起来全不在线）。
      this.#announceSessionReady(kind);
      return true;
    }
    if (outcome.kind === "stale") {
      // 重放帧：已被处理过，按幂等丢弃。通道健康，别让上层把它当故障。
      // 但**完全静默**会让「发送端的序号计数与接收端水位线错位」这类问题不可诊断
      // （2026-09-17：上传分片全部被当重放丢弃，进度永远 0%，日志里一个字都没有），
      // 所以限频留痕。
      this.#noteVerifiedInbound(kind, "data");
      this.#reportStale(kind, outcome);
      return true;
    }
    if (outcome.frame === "ping") {
      const isHostPong =
        outcome.payload.byteLength === PROBE_BYTES && outcome.payload[0] === PROBE_TAG_HOST;
      this.#noteVerifiedInbound(kind, isHostPong ? "host_pong" : "peer_ping");
      this.#handleProbe(kind, outcome.payload);
      return true;
    }
    this.#noteVerifiedInbound(kind, "data");
    this.#options.onPayload?.(outcome.payload, outcome.frame === "bin" ? "bin" : "data", kind);
    return true;
  }

  /** 记下对端已不在 `kind` 上；返回这是否开启了一段新的缺席（同一段内重复回报返回 `false`）。 */
  markPeerAbsent(kind: PathKind): boolean {
    if (this.#absentPeers.has(kind)) return false;
    this.#absentPeers.add(kind);
    if (this.#notificationProbe?.kind === kind) this.#notificationProbe.finish(false);
    this.#syncReachability();
    return true;
  }

  /** 返回对端当前是否被标记为不在 `kind` 路径上（如中继刚回报 `device_offline` 且尚未收到新入站帧）。 */
  isPeerAbsent(kind: PathKind): boolean {
    return this.#absentPeers.has(kind);
  }

  protocolVersion(kind: PathKind): DeviceProtocolVersion | undefined { return this.#sessions.get(kind)?.protocolVersion; }
  bindProtocolVersion(kind: PathKind, version: DeviceProtocolVersion): boolean {
    const session = this.#sessions.get(kind);
    const pending = session?.protocolVersion === undefined;
    if (!session?.bindProtocolVersion(version)) return false;
    if (pending) this.#announceSessionReady(kind);
    return true;
  }

  #announceSessionReady(kind: PathKind): void {
    const change = this.#selector.markAvailable(kind);
    this.#syncProbeTimer();
    this.#syncReachability();
    this.#options.onSessionReady?.(kind, this.#selector.active ?? kind, change);
  }

  /**
   * 用当前生效路径发一条业务载荷。没有可用路径时返回 `false`——
   * 调用方据此决定是记账重发还是回报，而不是静默丢掉。
   *
   * [channel] **必填**（ADR-0011）：不再有"对端不支持就降回单流"这回事。
   */
  send(payload: Uint8Array, channel: EnvelopeChannel, source?: OutboundQueueSource): boolean {
    return this.#sendSealed("data", payload, this.#selector.active, channel, source);
  }

  /** ADR-0045 §8：详情在封帧前独立准入，满时返回 busy，不摘除聊天路径。 */
  sendToolContent(payload: Uint8Array, source?: OutboundQueueSource): boolean {
    const kind = this.#selector.active;
    if (this.#closed || kind === undefined || payload.byteLength > 64 * 1024) return false;
    const session = this.#sessions.get(kind), mux = this.#muxes.get(kind);
    const bytes = sessionSyncWireBytes(payload.byteLength);
    if (session?.state !== "ready" || !mux || this.#toolBytes + bytes > 256 * 1024 ||
      !mux.hasRoom("bulk", envelopeBytesForPayload(payload.byteLength))) return false;
    const attribution = source ?? { type: "runtime.event", eventType: "session.tool.content.page", payloadBytes: payload.byteLength };
    let delivery: SyncDelivery | undefined;
    this.#toolBytes += bytes;
    try {
      const pieces = fragmentEnvelope(session.seal("data", payload, "bulk"));
      delivery = { kind, bytes, remaining: pieces.length, done: () => undefined, detail: true };
      this.#syncDeliveries.add(delivery);
      for (const piece of pieces) this.#syncPieces.set(piece, delivery);
      for (const piece of pieces) if (!mux.enqueue("bulk", piece, piece.ct.length + PIECE_HEADER_BYTES, attribution)) {
        this.resetSession(kind); return false;
      }
      return true;
    } catch (error) {
      if (!delivery) this.#toolBytes -= bytes; else this.resetSession(kind);
      this.#options.onError?.(error); return false;
    }
  }

  get toolContentQueuedBytes(): number { return this.#toolBytes; }

  get sessionSyncQueuedBytes(): number { return this.#syncBytes; }
  get sessionSyncRejection(): Readonly<SessionSyncRejection> | undefined { return this.#syncRejection; }

  #rejectSync(reason: SessionSyncRejection["reason"], path: PathKind | undefined, wireBytes: number): false {
    const mux = path === undefined ? undefined : this.#muxes.get(path);
    this.#syncRejection = { reason, path, wireBytes, deliveries: this.#syncDeliveries.size,
      syncQueuedBytes: this.#syncBytes, nonBulkQueuedBytes: (mux?.queuedBytes ?? 0) - (mux?.bulkQueuedBytes ?? 0),
      bulkQueuedBytes: mux?.bulkQueuedBytes ?? 0 };
    return false;
  }

  /** Both bootstrap ordering and sealing use the negotiated wire channel. */
  sessionSnapshotChannel(range?: SessionSyncRange): EnvelopeChannel {
    if (this.active !== "relay" || relayHistoryMode(this.#options.relayHistoryMode) !== "background") return "msg";
    const streams = this.#sessions.get("relay")?.historyStreams;
    if (range === "catchup") return streams ? "catchup" : "bulk";
    return range === "history" && streams ? "history" : "msg";
  }

  /** Admission happens before seal consumes a nonce. A delivery owns all of its slices until
   * the last socket write, or until its entire path session is invalidated. */
  sendSessionSnapshot(payload: Uint8Array, done: (written: boolean) => void, onProgress?: () => void, source?: OutboundQueueSource,
    range?: SessionSyncRange): boolean {
    this.#syncRejection = undefined;
    const kind = this.#selector.active;
    const bytes = sessionSyncWireBytes(payload.byteLength);
    if (this.#closed) return this.#rejectSync("closed", kind, bytes);
    if (kind === undefined) return this.#rejectSync("path_unavailable", kind, bytes);
    const session = this.#sessions.get(kind);
    const mux = this.#muxes.get(kind);
    if (session?.state !== "ready" || mux === undefined) return this.#rejectSync("session_not_ready", kind, bytes);
    const lane = this.sessionSnapshotChannel(range);
    if ([...this.#syncDeliveries].filter(delivery => !delivery.detail).length >= 32) return this.#rejectSync("delivery_limit", kind, bytes);
    if (this.#syncBytes + bytes > SESSION_SYNC_WIRE_LIMIT_BYTES) return this.#rejectSync("sync_byte_limit", kind, bytes);
    // ADR-0013 §6：bulk 有独立预算，不能以下载积压拒绝优先级更高的同步。
    const queueBytes = envelopeBytesForPayload(payload.byteLength);
    const attribution = source ?? { type: "runtime.event", eventType: "session.snapshot", payloadBytes: payload.byteLength };
    if (!mux.hasRoom(lane, queueBytes)) {
      const rejected = this.#rejectSync("message_byte_limit", kind, bytes);
      // Background history shares bulk with files. A full file queue must not
      // retire an otherwise healthy chat path; nothing has been sealed yet.
      if (lane === "msg") this.#rejectQueueAdmission(kind, mux, lane, queueBytes, attribution);
      return rejected;
    }
    this.#syncBytes += bytes;
    let delivery: SyncDelivery | undefined;
    try {
      const pieces = fragmentEnvelope(session.seal("data", payload, lane));
      delivery = { kind, bytes, remaining: pieces.length, done, ...(onProgress === undefined ? {} : { onProgress }) };
      this.#syncDeliveries.add(delivery);
      for (const piece of pieces) this.#syncPieces.set(piece, delivery);
      for (const piece of pieces) {
        if (!mux.enqueue(lane, piece, piece.ct.length + PIECE_HEADER_BYTES, attribution)) {
          this.resetSession(kind);
          return false;
        }
      }
      return true;
    } catch (error) {
      if (delivery === undefined) this.#syncBytes -= bytes;
      else this.resetSession(kind);
      this.#options.onError?.(error);
      return false;
    }
  }

  #finishSyncDelivery(delivery: SyncDelivery, written: boolean): void {
    if (!this.#syncDeliveries.delete(delivery)) return;
    if (delivery.detail) this.#toolBytes -= delivery.bytes;
    else this.#syncBytes -= delivery.bytes;
    delivery.done(written);
  }

  #loseSyncDeliveries(kind: PathKind): void {
    for (const delivery of this.#syncDeliveries) {
      if (delivery.kind === kind) this.#finishSyncDelivery(delivery, false);
    }
  }

  /**
   * 同上，但封成 `bin` 帧。artifact 分片走这里，channel = `bulk`。
   *
   * 两者在**路由**上完全一样（同一条生效路径、同一套密钥），区别只在收端怎么解读明文：
   * `data` 是 JSON，`bin` 是裸字节。序号则按 channel 各自推进（票 07）。
   *
   * 分片还要过一道**限速令牌桶**：桶空就丢这一片并返回 `false`。丢分片是安全的——
   * pull 调度器等不到推进就会重请求这一段（ADR-0005 的重传本来就是按 chunk 的）。
   * 拿「丢一片、等重传」代替「排队等发送」，是因为排队会把内存变成链路的缓冲，
   * 而那条路已经在 `cdc1d80` 里翻过车。
   */
  /**
   * Pre-seal admission check for real-time Remote Desktop video frames (ADR-0120 §3).
   * Verifies active E2EE session readiness, bulk token bucket budget, and bounded bulk queue headroom
   * without consuming any E2EE nonce or sequence number.
   */
  canSendDesktopBinary(payloadBytes: number, maxBulkQueuedBytes = 2 * 1024 * 1024): boolean {
    if (this.#closed || !Number.isFinite(payloadBytes) || payloadBytes <= 0) return false;
    const kind = this.#selector.active;
    if (kind === undefined || this.#absentPeers.has(kind)) return false;
    const session = this.#sessions.get(kind);
    const mux = this.#muxes.get(kind);
    if (session?.state !== "ready" || mux === undefined) return false;
    if (!this.#bulkBucket.hasTokens(payloadBytes)) return false;
    const estimatedBytes = envelopeBytesForPayload(payloadBytes);
    if (!mux.hasBulkRoom(estimatedBytes)) return false;
    const cap = Math.min(mux.queueLimitBytes("bulk"), maxBulkQueuedBytes);
    return mux.bulkQueuedBytes + estimatedBytes <= cap;
  }

  sendBinary(payload: Uint8Array): boolean {
    if (!this.#bulkBucket.take(payload.byteLength)) {
      this.#options.onBulkThrottled?.(payload.byteLength);
      return false;
    }
    // 队列也已经排满：**在封帧之前**丢掉这一片。封了再丢虽然不再毒化通道（接收侧只查
    // 高水位线，见 issue 04），但那条 nonce 和那点带宽白白烧掉，省下来没有任何代价。
    const mux = this.#muxForActivePath();
    if (mux !== undefined && !mux.hasBulkRoom(envelopeBytesForPayload(payload.byteLength))) {
      this.#options.onBulkThrottled?.(payload.byteLength);
      return false;
    }
    return this.#sendSealed("bin", payload, this.#selector.active, "bulk");
  }

  /**
   * 在**指定**路径上发一条业务载荷（不经过选路）。
   *
   * 握手刚完成时用得上：那一刻「生效路径」可能还停在一条其实已经死掉的路上——Host 不可能
   * 知道手机的 socket 断过（中继不会替它转告），而这条路刚刚证明了自己能通。跟握手应答
   * 原路返回是同一个理由。
   */
  sendOn(kind: PathKind, payload: Uint8Array, channel: EnvelopeChannel, source?: OutboundQueueSource): boolean {
    return this.#sendSealed("data", payload, kind, channel, source);
  }

  #sendSealed(
    frame: "data" | "bin" | "ping",
    payload: Uint8Array,
    kind = this.#selector.active,
    channel: EnvelopeChannel,
    source?: OutboundQueueSource,
  ): boolean {
    if (kind === undefined) return false;
    const session = this.#sessions.get(kind);
    const mux = this.#muxes.get(kind);
    if (session === undefined || mux === undefined) return false;
    const attribution = source ?? { type: frame === "bin" ? "artifact.binary" : frame === "ping" ? "transport.ping" : "unattributed", payloadBytes: payload.byteLength };
    const estimatedBytes = envelopeBytesForPayload(payload.byteLength);
    if (!mux.hasRoom(channel, estimatedBytes)) {
      this.#rejectQueueAdmission(kind, mux, channel, estimatedBytes, attribution);
      return false;
    }
    try {
      const envelope = session.seal(frame, payload, channel);
      return this.#enqueueSealed(mux, envelope, attribution);
    } catch (error) {
      if (error instanceof UnsupportedDeviceEventError) return false;
      this.#options.onError?.(error);
      return false;
    }
  }

  #rejectQueueAdmission(
    kind: PathKind,
    mux: OutboundChannelMux<EnvelopeV2>,
    channel: EnvelopeChannel,
    requestedBytes: number,
    source?: OutboundQueueSource,
  ): void {
    const queueLimitBytes = mux.queueLimitBytes(channel);
    // ADR-0151 Invariant 1: The frame has NOT been sealed, so zero AEAD nonces or sequence numbers
    // were consumed. Reset the E2E session ONLY when cumulative `"msg"` backpressure overflows an
    // ordered delta stream (`requestedBytes <= queueLimitBytes`), so the client reconnects and
    // resyncs via `device.ready`. Never self-destruct the entire E2E session when a single pre-seal
    // frame structurally exceeds `queueLimitBytes` (which could never fit even after reset) or on
    // non-stream `"ctl"` / `"bulk"` single-frame admission rejection.
    const shouldResetSession = channel === "msg" && requestedBytes <= queueLimitBytes;
    this.#options.onQueueAdmissionRejected?.(kind, {
      channel,
      requestedBytes,
      queuedBytes: channel === "ctl" ? mux.ctlQueuedBytes : channel === "msg" ? mux.msgQueuedBytes : mux.bulkQueuedBytes,
      queueLimitBytes,
      sessionReset: shouldResetSession,
      ...(source === undefined ? {} : { source }),
    });
    if (shouldResetSession) {
      this.resetSession(kind);
    }
  }

  /**
   * 把一条已封好的信封交给多路复用器——**大消息先切成片**。
   *
   * 这是 issue 03 的落点：不改传输层片大小，而是把「一次交付给 socket 的量」与它解耦。
   * 一片一条队列项，水位（`OutboundChannelMux` 的 64 KiB / 1 MiB）因此重新变成一个
   * 精细的节拍器——否则一条 1.34 MB 的信封会把两个水位同时跨过，闸门关死到它被链路排空，
   * 弱链路上就是秒级的控制帧延迟。
   */
  #enqueueSealed(mux: OutboundChannelMux<EnvelopeV2>, envelope: EnvelopeV2, source: OutboundQueueSource): boolean {
    let accepted = true;
    for (const piece of fragmentEnvelope(envelope)) {
      const ok = mux.enqueue(muxChannelOf(piece), piece, piece.ct.length + PIECE_HEADER_BYTES, source);
      accepted = accepted && ok;
    }
    return accepted;
  }

  /** 当前生效路径上的多路复用器。没有可用路径时 `undefined`。 */
  #muxForActivePath(): OutboundChannelMux<EnvelopeV2> | undefined {
    const kind = this.#selector.active;
    return kind === undefined ? undefined : this.#muxes.get(kind);
  }

  close(): void {
    this.#closed = true;
    this.#notificationProbe?.finish(false);
    for (const [kind, mux] of this.#muxes) {
      mux.stop();
      this.#loseSyncDeliveries(kind);
    }
    this.#muxes.clear();
    this.#reassembler.clear();
    if (this.#probeTimer !== undefined) {
      clearInterval(this.#probeTimer);
      this.#probeTimer = undefined;
    }
    for (const timer of this.#suspectTimers.values()) clearTimeout(timer);
    this.#suspectTimers.clear();
    for (const timer of this.#handshakeVerifyTimers.values()) clearTimeout(timer);
    this.#handshakeVerifyTimers.clear();
    this.#missedDirectProbes.clear();
    this.#lastInboundAt.clear();
    this.#pending.clear();
    this.#lastReactiveResetAt.clear();
  }

  // ─────────────────────────────────────────────────────────────────────────────

  #session(kind: PathKind): HostDeviceSession {
    const existing = this.#sessions.get(kind);
    if (existing !== undefined) return existing;
    const session = new HostDeviceSession({ hostId: this.#options.hostId, device: this.#options.device, compatible: this.#options.compatible === true,
      supportsHistoryStreams: () => kind === "relay" && relayHistoryMode(this.#options.relayHistoryMode) === "background" &&
        this.#sinks.get(kind)?.supportsHistoryStreams?.() === true });
    this.#sessions.set(kind, session);
    return session;
  }

  /**
   * `ping` 的两种身份：自己那条探针的回声，或者对端的探针。
   *
   * 判据是首字节而不是「这个 token 在不在待测表里」——见 `PROBE_TAG_HOST` 的注释。
   */
  #handleProbe(kind: PathKind, payload: Buffer): void {
    if (payload.length === PROBE_BYTES && payload[0] === PROBE_TAG_HOST) {
      const key = payload.subarray(1).toString("hex");
      const pending = this.#pending.get(key);
      if (pending === undefined || pending.kind !== kind) return;
      this.#pending.delete(key);
      const rttMs = Math.max(0, performance.now() - pending.sentAt);
      if (rttMs > PROBE_TIMEOUT_MS) return;
      if (this.#notificationProbe?.key === key) this.#notificationProbe.finish(true);
      this.#selector.observeRtt(kind, rttMs);
      if (this.#selector.active === kind) this.#options.onActiveRttUpdated?.(kind, rttMs);
      return;
    }
    // 对端在探我：原样回一遍，它才算得出这条路自己的往返。
    this.#sendSealed("ping", payload, kind, "ctl");
  }

  /** 单路径连接也采样，让设置页始终能显示手机与 Host 间的实际 RTT。 */
  #syncProbeTimer(): void {
    const interval = this.#options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    const shouldProbe = !this.#closed && interval > 0 && this.#readyPaths().length > 0;
    if (!shouldProbe) {
      if (this.#probeTimer !== undefined) {
        clearInterval(this.#probeTimer);
        this.#probeTimer = undefined;
      }
      return;
    }
    if (this.#probeTimer !== undefined) return;
    this.#probeTimer = setInterval(() => {
      this.#probe();
    }, interval);
    this.#probeTimer.unref?.();
  }

  #probe(): void {
    this.#probeOnce();
  }

  /** 对外暴露一次同步探测，供测试验证采样与公告。 */
  probeNow(): void {
    this.#probeOnce();
  }

  #staleSuspectThresholdMsFor(kind: PathKind): number | undefined {
    if (this.#options.stalePathSuspectMs !== undefined) {
      return this.#options.stalePathSuspectMs > 0 ? this.#options.stalePathSuspectMs : undefined;
    }
    const probeInterval = this.#options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    if (probeInterval <= 0) return undefined;
    if (kind === "p2p") {
      return Math.max(DEFAULT_P2P_STALE_PATH_SUSPECT_MS, probeInterval * 2 + 500);
    }
    return Math.max(DEFAULT_STALE_PATH_SUSPECT_MS, probeInterval + 500);
  }

  #suspectProbeDeadlineMsFor(kind: PathKind): number {
    if (this.#options.suspectProbeDeadlineMs !== undefined) {
      return Math.max(100, this.#options.suspectProbeDeadlineMs);
    }
    return kind === "p2p" ? DEFAULT_P2P_SUSPECT_PROBE_DEADLINE_MS : DEFAULT_SUSPECT_PROBE_DEADLINE_MS;
  }

  #clearSuspectTimer(kind: PathKind): void {
    const existing = this.#suspectTimers.get(kind);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#suspectTimers.delete(kind);
    }
    const handshakeVerify = this.#handshakeVerifyTimers.get(kind);
    if (handshakeVerify !== undefined) {
      clearTimeout(handshakeVerify);
      this.#handshakeVerifyTimers.delete(kind);
    }
  }

  #evictDeadPath(kind: PathKind): void {
    this.#clearSuspectTimer(kind);
    this.#missedDirectProbes.delete(kind);
    const sink = this.#sinks.get(kind);
    if (kind === "lan" || kind === "p2p") {
      this.detach(kind);
      try { sink?.close?.(); } catch { /* 底层销毁幂等保底 */ }
    } else {
      this.resetSession(kind);
    }
  }

  #suspectPath(kind: PathKind, suspectedAt: number = performance.now()): void {
    if (this.#closed || !this.#selector.available.includes(kind)) return;
    const handshakeVerify = this.#handshakeVerifyTimers.get(kind);
    if (handshakeVerify !== undefined) {
      clearTimeout(handshakeVerify);
      this.#handshakeVerifyTimers.delete(kind);
    }
    this.#announce(this.#selector.markSuspect(kind));
    if (this.#suspectTimers.has(kind)) return;
    if (!this.#absentPeers.has(kind) && this.#sessions.get(kind)?.state === "ready") {
      this.#sendHostProbe(kind);
    }
    const deadlineMs = this.#suspectProbeDeadlineMsFor(kind);
    const timer = setTimeout(() => {
      this.#suspectTimers.delete(kind);
      if (this.#closed || !this.#selector.isSuspect(kind)) return;
      const latest = this.#lastInboundAt.get(kind);
      if (latest !== undefined && latest > suspectedAt) {
        this.#announce(this.#selector.clearSuspect(kind));
        return;
      }
      this.#evictDeadPath(kind);
    }, deadlineMs);
    timer.unref?.();
    this.#suspectTimers.set(kind, timer);
  }

  #noteVerifiedInbound(kind: PathKind, trigger: InboundFreshnessTrigger): void {
    const now = performance.now();
    this.#absentPeers.delete(kind);
    this.#lastInboundAt.set(kind, now);
    this.#lastDeviceInboundAt = now;
    this.#missedDirectProbes.delete(kind);
    this.#clearSuspectTimer(kind);
    this.#announce(this.#selector.clearSuspect(kind));
    this.#syncReachability();
    // Host 自身周期性 RTT 采样回声（host_pong）与刚完成的新握手（handshake）不直接触发高优直连抢占降级；
    // 新握手后的直连验活统一由 probeHigherPathsOnHandshake 非抢占式取证，避免 Relay 1006 重连引发切路抖动。
    if (trigger === "host_pong" || trigger === "handshake") return;
    const rank = PATH_PRIORITY_ORDER.indexOf(kind);
    if (rank <= 0) return;
    for (let i = 0; i < rank; i += 1) {
      const higher = PATH_PRIORITY_ORDER[i]!;
      if (!this.#selector.available.includes(higher) || this.#selector.isSuspect(higher)) continue;
      if (this.#sessions.get(higher)?.state !== "ready") continue;
      const threshold = this.#staleSuspectThresholdMsFor(higher);
      if (threshold === undefined) continue;
      const lastHigher = this.#lastInboundAt.get(higher);
      if (lastHigher === undefined || now - lastHigher >= threshold) {
        this.#suspectPath(higher, now);
      }
    }
  }

  #sendHostProbe(kind: PathKind): boolean {
    const token = Buffer.alloc(8);
    token.writeBigUInt64BE(BigInt(this.#probeCounter++));
    const payload = Buffer.concat([Buffer.from([PROBE_TAG_HOST]), token]);
    const key = token.toString("hex");
    this.#pending.set(key, { sentAt: performance.now(), kind });
    const sent = this.#sendSealed("ping", payload, kind, "ctl");
    if (!sent) this.#pending.delete(key);
    return sent;
  }

  #probeOnce(): void {
    if (this.#closed) return;
    const now = performance.now();
    const unansweredDirect = new Set<PathKind>();
    for (const [key, pending] of this.#pending) {
      if (now - pending.sentAt > PROBE_TIMEOUT_MS) {
        this.#pending.delete(key);
      } else if ((pending.kind === "lan" || pending.kind === "p2p") && key !== this.#notificationProbe?.key) {
        const lastInbound = this.#lastInboundAt.get(pending.kind);
        if (lastInbound === undefined || lastInbound <= pending.sentAt) {
          unansweredDirect.add(pending.kind);
        }
      }
    }
    for (const kind of this.#readyPaths()) {
      if (this.#absentPeers.has(kind)) continue;
      if ((kind === "lan" || kind === "p2p") && unansweredDirect.has(kind)) {
        const misses = (this.#missedDirectProbes.get(kind) ?? 0) + 1;
        this.#missedDirectProbes.set(kind, misses);
        const maxMisses = kind === "p2p" ? 3 : 2;
        if (misses >= maxMisses) {
          this.#suspectPath(kind, now);
          continue;
        }
      }
      this.#sendHostProbe(kind);
    }
  }

  #readyPaths(): PathKind[] {
    return this.#selector.available.filter((kind) => this.#sessions.get(kind)?.state === "ready");
  }

  #syncReachability(): void {
    const next = this.hasReachablePath;
    if (next === this.#reachable) return;
    this.#reachable = next;
    if (!this.#closed) {
      this.#options.onReachabilityChange?.(next);
    }
  }

  #announce(change: PathChange): void {
    if (!change.changed) return;
    this.#options.onActivePathChange?.({
      from: change.from,
      to: change.to,
      rttMs: change.to === undefined ? undefined : this.#selector.rttOf(change.to),
    });
  }
}
