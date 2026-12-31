import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { availableParallelism } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { dirname } from "node:path";
import {
  decodeJson,
  RelayDeviceClientMessageSchema,
  PROTOCOL_VERSION,
  OutboundChannelMux,
  DEFAULT_BULK_LOW_WATER_BYTES,
  type MuxChannel,
  type RelayToDeviceMessage,
  type RelayToRuntimeMessage,
  RelayRuntimeClientMessageSchema,
  RelayWireProtocolVersionSchema,
  type RelayWireProtocolVersion,
} from "@orbis/protocol";
import { WebSocketServer, WebSocket } from "ws";
import { RegistrationError, type RegistrationAuthority } from "./registration.js";
import { RelayAdmin } from "./admin.js";
import { HttpError, jsonResponse, readJson, requestSource } from "./http-utils.js";
import { createWebHandler } from "./web.js";
import { RelayBandwidth } from "./bandwidth.js";
import {
  hashTelemetryHostId,
  RelayTelemetry,
  USAGE_GRANULARITIES,
  type RuntimeDeviceTelemetryInput,
  type UsageGranularity,
} from "./telemetry.js";
import { BulkSendBudget, DEFAULT_BULK_BYTES_PER_SECOND } from "./bulk-send-budget.js";
export { BulkSendBudget, DEFAULT_BULK_BYTES_PER_SECOND };
import { APNsSender, type APNsConfig } from "./apns.js";
import { RelayLiveActivities, liveActivityPairingRef, parseLiveActivityUpdate } from "./live-activities.js";
import { McpTunnelBroker, type McpBrokerOptions } from "./mcp-broker.js";
import {
  startRelayDualPortStunResponder,
  parseRelayStunPortsEnv,
  type RelayStunResponder,
} from "./stun-responder.js";
export { startRelayDualPortStunResponder, parseRelayStunPortsEnv, type RelayStunResponder };

export interface RelayDeviceCredential {
  deviceId: string;
  credential: string;
  name: string;
  hostId?: string;
}

export interface RelayServerOptions {
  port?: number;
  host?: string;
  runtimeCredentials?: string[];
  /** QA-ACT-01: only this explicitly configured token may pair its one currently connected Host. */
  qaPairingCredential?: string;
  deviceCredentials?: RelayDeviceCredential[];
  adminToken?: string;
  pairingTtlMs?: number;
  heartbeatIntervalMs?: number;
  stateFile?: string;
  apns?: APNsConfig;
  /** APNS-L16: enable additional destinations while preserving the legacy default. */
  apnsAdditional?: APNsConfig[];
  registration?: RegistrationAuthority;
  adminStateFile?: string;
  /** X11: defaults to a separate file beside stateFile; counts only the device edge. */
  bandwidthStateFile?: string;
  downloadsDir?: string;
  /** Android APK 与版本元数据所在目录；未设置时与 downloadsDir 相同。 */
  androidDownloadsDir?: string;
  /** Enable only when a trusted reverse proxy overwrites X-Real-IP. */
  trustProxy?: boolean;
  buildCommit?: string;
  /** Aggregate device-bound bulk JSON bytes/second; defaults to 2 MB/s, 0 disables pacing. */
  bulkBytesPerSecond?: number;
  /** Optional L4 TCP + TLS SNI passthrough broker for Gemini Web MCP remote connectors. */
  mcp?: McpBrokerOptions;
  /** Optional remote Relay URL (POST /v1/mcp/verify-host) for split-node MCP Relay authentication. */
  mcpAuthVerifyUrl?: string;
  /** Optional shared secret protecting POST /v1/mcp/verify-host and /v1/mcp/telemetry between split Relay nodes. */
  mcpVerifySecret?: string;
  /** Optional remote Relay URL (POST /v1/mcp/telemetry) for split-node MCP telemetry reporting ("off" disables). */
  mcpTelemetryReportUrl?: string;
  /** Interval in ms between remote MCP telemetry reports (default: 60_000). */
  mcpTelemetryReportIntervalMs?: number;
  /** Optional non-3478 UDP port pair for Relay's built-in RFC 5389 STUN responder (bypasses campus UDP 3478 blocks). */
  stunPorts?: readonly [number, number] | false;
}

export interface RelayServer {
  readonly url: string;
  readonly mcpSniPort?: number;
  readonly stunPorts?: readonly [number, number];
  close(): Promise<void>;
}

type RuntimeConnection = {
  socket: WebSocket;
  name: string;
  connectedAt: number;
  credentialHash: string;
};

type DeviceConnection = {
  socket: WebSocket;
  deviceId: string;
  hostId?: string;
  connectedAt: number;
  telemetrySessionId: string;
};

const hashCredential = (credential: string): Buffer => createHash("sha256").update(credential).digest();

const hasCredential = (hashes: Buffer[], candidate: string): boolean => {
  const candidateHash = hashCredential(candidate);
  return hashes.some((hash) => hash.length === candidateHash.length && timingSafeEqual(hash, candidateHash));
};

/**
 * 每台设备的出站多路复用器（见 `OutboundChannelMux`）。按 socket 存，连接换了自然换新的。
 *
 * 中继转发 v2 帧时**不做任何背压判断**（只有二进制推送路由有，阈值还是 64 MiB），于是下载
 * 一起来，分片就一路堆进设备 socket，控制帧按字节流顺序排在那几十兆后面——这正是「下载一开，
 * 所有控制都不响应」。`hdr.ch` 是**明文**（不在 `ct` 里、也不进 AAD），所以中继不必解密就能
 * 按 channel 调度，零知识一点没少。
 */
const deviceMuxes = new WeakMap<WebSocket, OutboundChannelMux<string>>();
// Each authenticated transport keeps its own outer version. The recipient's
// version is used when forwarding, without changing any envelope or ciphertext.
const relayWireVersions = new WeakMap<WebSocket, RelayWireProtocolVersion>();
const deviceBandwidth = new WeakMap<WebSocket, { telemetry: RelayBandwidth; deviceId: string }>();
const deviceUsage = new WeakMap<WebSocket, { telemetry: RelayTelemetry; deviceId: string }>();
const deviceTelemetryOptIn = new WeakMap<WebSocket, { enabled: boolean; generation: number }>();
const deviceBulkBudgets = new WeakMap<WebSocket, BulkSendBudget>();
const stopMux = (socket: WebSocket): void => {
  deviceMuxes.get(socket)?.stop();
  deviceMuxes.delete(socket);
  deviceBulkBudgets.get(socket)?.cancel(socket);
};
const MUX_WARN_INTERVAL_MS = 10_000;
let lastMuxWarnAt = 0;

/**
 * 一帧该按哪个 channel 调度。
 *
 * `v2.frame` 直接读明文的 `hdr.ch`（**加密帧必填**，ADR-0011）；握手/配对帧（`hs`/`pair`）
 * 不参与加密流、本来就没有 `ch`，按 `ctl` 走（它们必须立即有序地送出去）；其余（状态、目录、
 * 交互、推送通知）都是小帧，一律当 `ctl`。
 */
type WithRelayWireVersion<T> = T extends { protocolVersion: number }
  ? Omit<T, "protocolVersion"> & { protocolVersion: RelayWireProtocolVersion } : T;
type RelayOutboundMessage = WithRelayWireVersion<RelayToDeviceMessage | RelayToRuntimeMessage>;

const muxChannelOfMessage = (message: RelayOutboundMessage): MuxChannel => {
  if (message.type !== "v2.frame") return "ctl";
  const { k, ch } = message.envelope.hdr;
  if (k === "hs" || k === "pair") return "ctl";
  if (ch === undefined) throw new Error(`加密帧 ${k} 缺少 hdr.ch`);
  return ch;
};

const muxFor = (socket: WebSocket): OutboundChannelMux<string> => {
  const existing = deviceMuxes.get(socket);
  if (existing !== undefined) return existing;
  // 中继现在只搬 JSON 帧（推送删除后连原始二进制帧都没有了，见 ADR-0009）——所有帧共用
  // 同一个 socket 字节流，分成多条队列的话优先级就形同虚设：先入队的那条一样能把控制帧堵住。
  const created = new OutboundChannelMux<string>({
    write: (frame) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const meter = deviceBandwidth.get(socket);
      if (!meter) { socket.send(frame); return; }
      const consentAtQueue = deviceTelemetryOptIn.get(socket);
      const consentGeneration = consentAtQueue?.enabled ? consentAtQueue.generation : undefined;
      // Count actual transport writes, never queued frames retired by a new handshake.
      socket.send(frame, error => {
        if (!error) {
          const currentConsent = deviceTelemetryOptIn.get(socket);
          if (consentGeneration === undefined || !currentConsent?.enabled || currentConsent.generation !== consentGeneration) return;
          const bytes = Buffer.byteLength(frame);
          meter.telemetry.record(meter.deviceId, "download", bytes);
          deviceUsage.get(socket)?.telemetry.recordDeviceTraffic(meter.deviceId, "download", bytes);
        }
      });
    },
    backlog: () => socket.bufferedAmount,
    bulkSendDelayMs: bytes => deviceBulkBudgets.get(socket)?.delayMs(socket, bytes,
      () => socket.readyState === WebSocket.OPEN && socket.bufferedAmount <= DEFAULT_BULK_LOW_WATER_BYTES,
      () => deviceMuxes.get(socket)?.notifyDrained()) ?? 0,
    // 这个类**绝不**丢弃已封好的帧：中继看不到 `transferId`，丢了没法让任何一方自愈，而丢一个
    // v2 帧在接收侧是**永久**空洞（发送序号推进了、对端永远收不到，整条会话报废）。队列超上限
    // 时只报警，照发——等于没有这条上限；内存由设备侧的 pull 窗口兜住。
    onBulkQueuedTooLong: (queuedMs, queuedBytes) => {
      const now = Date.now();
      if (now - lastMuxWarnAt < MUX_WARN_INTERVAL_MS) return;
      lastMuxWarnAt = now;
      console.warn(JSON.stringify({
        event: "relay.bulk.queued",
        queuedMs: Math.round(queuedMs),
        queuedBytes,
        bufferedAmount: socket.bufferedAmount,
      }));
    },
    // 队列撞上护栏（每个连接只报一次）：说明有一方在无限地从上往下灌分片。照发不丢，
    // 但这条日志是唯一能看见「内存正在被链路当缓冲」的地方。
    onBulkOverflow: (queuedBytes) => {
      console.warn(JSON.stringify({
        event: "relay.bulk.overflow",
        queuedBytes,
        bufferedAmount: socket.bufferedAmount,
      }));
    },
  });
  deviceMuxes.set(socket, created);
  return created;
};

const send = (socket: WebSocket, message: RelayOutboundMessage): void => {
  if (socket.readyState !== WebSocket.OPEN) return;
  // 先序列化再入队：多路复用器要拿字节数记账。`ctl` 在同一个 tick 内就写出去，
  // 所以相对顺序与直接 `socket.send` 完全一致；只有 `bulk` 会在链路积压时留在队列里等。
  const text = JSON.stringify("protocolVersion" in message
    ? { ...message, protocolVersion: relayWireVersions.get(socket) ?? PROTOCOL_VERSION }
    : message);
  muxFor(socket).enqueue(muxChannelOfMessage(message), text, Buffer.byteLength(text));
};

const reject = (socket: WebSocket, code: string, message: string): void => {
  send(socket, { type: "protocol.error", code, message });
  setTimeout(() => socket.close(1008, code), 0);
};

const hasIncompatibleProtocolVersion = (value: unknown, authenticateType: string): boolean => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  return message.type === authenticateType
    && typeof message.protocolVersion === "number"
    && Number.isInteger(message.protocolVersion)
    && !RelayWireProtocolVersionSchema.safeParse(message.protocolVersion).success;
};

const protocolValidationMessage = (value: unknown, issues: readonly { path: PropertyKey[] }[]): string => {
  const message = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  const type = typeof message?.type === "string" ? message.type : "<missing>";
  const event = message?.event && typeof message.event === "object" ? message.event as Record<string, unknown> : undefined;
  const eventType = typeof event?.type === "string" ? event.type : undefined;
  const fieldNames = message === undefined ? "<non-object>" : Object.keys(message).sort().join(",").slice(0, 256);
  const paths = issues.map((issue) => issue.path.map(String).join(".") || "<root>").join(",").slice(0, 256);
  return `Message does not match the runtime protocol (type=${type}${eventType === undefined ? "" : `, eventType=${eventType}`}, fields=${fieldNames}, issuePaths=${paths || "<root>"})`;
};

const logProtocolValidationFailure = (value: unknown, issues: readonly { path: PropertyKey[] }[]): void => {
  const message = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  const event = message?.event && typeof message.event === "object" ? message.event as Record<string, unknown> : undefined;
  console.warn(JSON.stringify({
    event: "runtime.protocol.invalid_message",
    type: typeof message?.type === "string" ? message.type : "<missing>",
    eventType: typeof event?.type === "string" ? event.type : undefined,
    fields: message === undefined ? "<non-object>" : Object.keys(message).sort().join(",").slice(0, 256),
    issuePaths: issues.map((issue) => issue.path.map(String).join(".") || "<root>").join(",").slice(0, 256),
  }));
};

export async function createRelayServer(options: RelayServerOptions = {}): Promise<RelayServer> {
  const bulkBudget = new BulkSendBudget(options.bulkBytesPerSecond ?? DEFAULT_BULK_BYTES_PER_SECOND);
  const serveWeb = await createWebHandler(options.downloadsDir, options.androidDownloadsDir);
  const runtimeWss = new WebSocketServer({ noServer: true });
  const deviceWss = new WebSocketServer({ noServer: true });
  const mcpTunnelWss = new WebSocketServer({ noServer: true });
  const telemetry = new RelayTelemetry(options.stateFile ? `${options.stateFile}.telemetry.sqlite` : ":memory:");
  const mcpTelemetryReportUrl = (() => {
    const explicit = options.mcpTelemetryReportUrl?.trim();
    if (explicit === "off" || explicit === "false" || explicit === "0") return undefined;
    if (explicit) return explicit;
    if (!options.mcpAuthVerifyUrl) return undefined;
    try {
      const parsed = new URL(options.mcpAuthVerifyUrl);
      if (parsed.pathname.endsWith("/v1/mcp/verify-host")) {
        parsed.pathname = `${parsed.pathname.slice(0, -"/v1/mcp/verify-host".length)}/v1/mcp/telemetry`;
        return parsed.toString();
      }
    } catch { /* ignore malformed url */ }
    return undefined;
  })();
  const mcpSessions = new Map<string, { hostId: string; hostHash: string; lastReportedAt: number }>();
  const pendingMcpReport = {
    activeHostHashes: new Set<string>(),
    sessions: 0,
    connectedMs: 0,
    streams: 0,
    uploadBytes: 0,
    downloadBytes: 0,
    tunnelsPeak: 0,
    streamsPeak: 0,
  };
  let remoteMcpLive: { activeTunnels: number; activeStreams: number; reportedAt: number } | null = null;
  const mcpBroker = options.mcp ? await McpTunnelBroker.create({
    ...options.mcp,
    ...(options.mcp.stateFile === undefined && options.stateFile ? { stateFile: `${options.stateFile}.mcp.json` } : {}),
    onStreamOpen: (tunnel, activeStreams) => {
      options.mcp?.onStreamOpen?.(tunnel, activeStreams);
      telemetry.recordMcpStreamOpen(tunnel.hostId, activeStreams);
      if (mcpTelemetryReportUrl) {
        if (pendingMcpReport.activeHostHashes.size < 10_000) {
          pendingMcpReport.activeHostHashes.add(hashTelemetryHostId(tunnel.hostId));
        }
        pendingMcpReport.streams += 1;
        pendingMcpReport.streamsPeak = Math.max(pendingMcpReport.streamsPeak, activeStreams);
      }
    },
    onStreamBytes: (tunnel, direction, bytes) => {
      options.mcp?.onStreamBytes?.(tunnel, direction, bytes);
      telemetry.recordMcpTraffic(direction, bytes);
      if (mcpTelemetryReportUrl) {
        if (direction === "upload") pendingMcpReport.uploadBytes += bytes;
        else pendingMcpReport.downloadBytes += bytes;
      }
    },
  }) : undefined;
  const mcpVerifySecretDigest = options.mcpVerifySecret
    ? createHash("sha256").update(options.mcpVerifySecret, "utf8").digest()
    : undefined;
  const mcpVerifyFailures = new Map<string, { count: number; resetAt: number }>();
  const checkMcpVerifyRateLimit = (sourceIp: string): boolean => {
    const now = Date.now();
    if (mcpVerifyFailures.size > 4096) {
      for (const [k, v] of mcpVerifyFailures) if (v.resetAt <= now) mcpVerifyFailures.delete(k);
    }
    const existing = mcpVerifyFailures.get(sourceIp);
    return !existing || existing.resetAt <= now || existing.count < 30;
  };
  const recordMcpVerifyFailure = (sourceIp: string): void => {
    const now = Date.now();
    const existing = mcpVerifyFailures.get(sourceIp);
    if (!existing || existing.resetAt <= now) {
      mcpVerifyFailures.set(sourceIp, { count: 1, resetAt: now + 60_000 });
    } else {
      existing.count += 1;
    }
  };
  const responsiveSockets = new WeakSet<WebSocket>();
  const authenticatedSockets = new WeakSet<WebSocket>();
  const monitorSocket = (socket: WebSocket): void => {
    socket.once("close", () => {
      stopMux(socket);
      deviceBulkBudgets.delete(socket);
    });
    responsiveSockets.add(socket);
    socket.on("pong", () => responsiveSockets.add(socket));
  };
  const markAuthenticated = (socket: WebSocket): void => {
    authenticatedSockets.add(socket);
    responsiveSockets.add(socket);
  };
  const runtimeCredentialHashes = (options.runtimeCredentials ?? []).map(hashCredential);
  const devicesByCredential = new Map(
    (options.deviceCredentials ?? []).map((device) => [
      hashCredential(device.credential).toString("hex"),
      { deviceId: device.deviceId, name: device.name, ...(device.hostId === undefined ? {} : { hostId: device.hostId }) },
    ]),
  );
  const pushTokens = new Map<string, { deviceId: string; hostId: string; token: string; environment?: "sandbox" | "production" }>();
  const pushStateFile = options.stateFile ? `${options.stateFile}.push.json` : undefined;
  if (pushStateFile) {
    try {
      const state = JSON.parse(await readFile(pushStateFile, "utf8")) as { version?: unknown; tokens?: unknown };
      if (state.version !== 1 || !Array.isArray(state.tokens)) throw new Error("Invalid Relay push state file");
      for (const item of state.tokens) {
        if (item && typeof item === "object" && typeof item.deviceId === "string" && typeof item.hostId === "string" &&
          typeof item.token === "string" && /^[a-fA-F0-9]{64,200}$/u.test(item.token)) {
          pushTokens.set(item.deviceId, { deviceId: item.deviceId, hostId: item.hostId, token: item.token,
            ...(item.environment === "sandbox" || item.environment === "production" ? { environment: item.environment } : {}) });
        }
      }
    } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  }
  let pushPersistence = Promise.resolve();
  const persistPushTokens = (): Promise<void> => {
    if (!pushStateFile) return Promise.resolve();
    const data = JSON.stringify({ version: 1, tokens: [...pushTokens.values()] }, null, 2);
    const pending = pushPersistence.then(async () => {
      const temporary = `${pushStateFile}.${process.pid}.tmp`;
      await mkdir(dirname(pushStateFile), { recursive: true });
      await writeFile(temporary, data, { mode: 0o600 });
      await rename(temporary, pushStateFile);
    });
    pushPersistence = pending.catch(() => {});
    return pending;
  };
  const apns = new Map<APNsConfig["environment"], APNsSender>();
  if (options.apns) {
    for (const config of [options.apns, ...(options.apnsAdditional ?? [])]) {
      if (apns.has(config.environment)) throw new Error("Duplicate APNs environment");
      apns.set(config.environment, new APNsSender(config));
    }
  }
  // APNS-L02: serialize mutation + persistence + rollback, not network delivery.
  // A failed older write must never roll a more recent registration back.
  let pushMutation = Promise.resolve();
  const mutatePush = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = pushMutation.then(operation);
    pushMutation = pending.then(() => {}, () => {});
    return pending;
  };
  if (options.stateFile) {
    try {
      const persisted = JSON.parse(await readFile(options.stateFile, "utf8")) as {
        version?: unknown;
        devices?: Array<{ credentialHash?: unknown; deviceId?: unknown; name?: unknown; hostId?: unknown }>;
      };
      if (persisted.version !== 1 || !Array.isArray(persisted.devices)) throw new Error("Invalid Relay state file");
      for (const device of persisted.devices) {
        if (
          typeof device.credentialHash === "string" && /^[a-f0-9]{64}$/.test(device.credentialHash) &&
          typeof device.deviceId === "string" && typeof device.name === "string"
        ) {
          devicesByCredential.set(device.credentialHash, { deviceId: device.deviceId, name: device.name, ...(typeof device.hostId === "string" ? { hostId: device.hostId } : {}) });
        }
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  let persistence = Promise.resolve();
  const persistDevices = (): Promise<void> => {
    if (!options.stateFile) return Promise.resolve();
    const devices = [...devicesByCredential].map(([credentialHash, device]) => ({ credentialHash, ...device }));
    const pending = persistence.then(async () => {
      const temporary = `${options.stateFile}.${process.pid}.tmp`;
      await mkdir(dirname(options.stateFile!), { recursive: true });
      await writeFile(temporary, JSON.stringify({ version: 1, devices }, null, 2), { mode: 0o600 });
      await rename(temporary, options.stateFile!);
    });
    persistence = pending.catch(() => {});
    return pending;
  };
  const pairingCodes = new Map<string, { expiresAt: number; hostId?: string }>();
  const runtimes = new Map<string, RuntimeConnection>();
  const devices = new Set<DeviceConnection>();
  const findDevice = (deviceId: string): DeviceConnection | undefined => {
    let latest: DeviceConnection | undefined;
    for (const device of devices) {
      if (device.deviceId === deviceId) latest = device;
    }
    return latest;
  };
  const adminTokenHash = options.adminToken ? hashCredential(options.adminToken) : undefined;
  const admin = await RelayAdmin.create({
    ...(options.adminToken === undefined ? {} : { token: options.adminToken }),
    ...(options.adminStateFile || options.stateFile ? { stateFile: options.adminStateFile ?? `${options.stateFile}.admin.json` } : {}),
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
  });
  const isPushDevice = (deviceId: string, hostId: string): boolean => !admin.isDisabled(hostId) &&
    [...devicesByCredential.values()].some(device => device.deviceId === deviceId && device.hostId === hostId);
  // Device revocation is authoritative even if the separate push file survived
  // a crash, restore, or older deployment. Do not revive orphaned destinations.
  const restoredPushCount = pushTokens.size;
  for (const [id, target] of pushTokens) {
    if (!isPushDevice(id, target.hostId)) pushTokens.delete(id);
  }
  if (pushTokens.size !== restoredPushCount) await persistPushTokens();
  const liveActivities = await RelayLiveActivities.create({
    ...(options.stateFile ? { stateFile: `${options.stateFile}.live-activities.json` } : {}),
    isPaired: (deviceId, hostId, pairingRef) => pairingRef === undefined ? isPushDevice(deviceId, hostId) : !admin.isDisabled(hostId) &&
      [...devicesByCredential].some(([hash, device]) => device.deviceId === deviceId && device.hostId === hostId && liveActivityPairingRef(hostId, deviceId, hash) === pairingRef),
    currentConnection: hostId => {
      const current = runtimes.get(hostId);
      return current?.socket.readyState === WebSocket.OPEN && !admin.isDisabled(hostId) ? current : undefined;
    },
    hasEnvironment: environment => apns.has(environment),
    send: async (environment, token, push) => {
      const sender = apns.get(environment);
      if (!sender) throw new Error("Live activity push environment unavailable");
      return sender.sendActivity(token, push);
    },
  });
  const bandwidth = await RelayBandwidth.create({
    ...(options.bandwidthStateFile || options.stateFile ? { stateFile: options.bandwidthStateFile ?? `${options.stateFile}.bandwidth.json` } : {}),
  });
  const telemetryOptOuts = new Set(await telemetry.optedOutDeviceIds());
  const isDeviceTelemetryEnabled = (deviceId: string): boolean => !telemetryOptOuts.has(deviceId);
  // Device usage telemetry is enabled by default; scrub any residual history for opted-out devices.
  await bandwidth.forgetDevices(telemetryOptOuts);
  const startedAt = Date.now();
  const registrationStatus = () => ({
    enabled: options.registration !== undefined && (!admin.qqEmailVerificationRequired || options.registration.enabled),
    emailDomain: "qq.com",
    qqEmailVerificationRequired: admin.qqEmailVerificationRequired,
    mailConfigured: options.registration?.enabled ?? false,
    // HOST-ACT-15: older desktops ignore this; newer ones attempt key recovery only when it is true.
    hostKeyRecovery: options.registration !== undefined,
  });
  const isAdmin = (request: IncomingMessage): boolean => {
    if (!adminTokenHash) return false;
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) return false;
    const candidate = hashCredential(authorization.slice("Bearer ".length));
    return timingSafeEqual(adminTokenHash, candidate);
  };
  const revokeDevice = (deviceId: string): Promise<void> => mutatePush(async () => {
    const removed = [...devicesByCredential].filter(([, device]) => device.deviceId === deviceId);
    const previousPush = pushTokens.get(deviceId);
    for (const [hash, device] of devicesByCredential) {
      if (device.deviceId === deviceId) devicesByCredential.delete(hash);
    }
    pushTokens.delete(deviceId);
    try { await persistPushTokens(); await persistDevices(); await liveActivities.removeDevice(deviceId); }
    catch (error) {
      for (const [hash, device] of removed) devicesByCredential.set(hash, device);
      if (previousPush) pushTokens.set(deviceId, previousPush);
      await Promise.allSettled([persistDevices(), persistPushTokens()]);
      throw error;
    }
    telemetryOptOuts.delete(deviceId);
    for (const device of devices) {
      if (device.deviceId !== deviceId) continue;
      const consent = deviceTelemetryOptIn.get(device.socket);
      if (consent) { consent.enabled = false; consent.generation++; }
      deviceBandwidth.delete(device.socket);
      deviceUsage.delete(device.socket);
    }
    await Promise.all([telemetry.forgetDevice(deviceId), bandwidth.forgetDevice(deviceId)]);
    for (const device of devices) {
      if (device.deviceId === deviceId) device.socket.close(4003, "device revoked");
    }
  });

  const server: HttpServer = createServer((request, response) => {
    void (async () => {
      const requestURL = new URL(request.url ?? "/", "http://relay.invalid");
      const path = requestURL.pathname;
      const isSiteView = request.method === "GET" && path === "/";
      const downloadName = request.method === "GET" && path.startsWith("/downloads/") ? path.slice("/downloads/".length) : "";
      const isReleaseDownload = downloadName.length > 0 && !downloadName.endsWith(".sha256");
      if (isSiteView || isReleaseDownload) {
        response.once("finish", () => {
          if (response.statusCode !== 200) return;
          if (isSiteView) telemetry.recordWebsiteView("home");
          else {
            const platform = /windows|win32/i.test(downloadName) ? "windows" : /macos|darwin/i.test(downloadName) ? "macos" : /\.apk$/i.test(downloadName) ? "android" : /\.ipa$/i.test(downloadName) ? "ios" : "other";
            telemetry.recordDownload(platform, Number(response.getHeader("content-length")) || 0);
          }
        });
      }
      if (await serveWeb(request, response, path)) return;
      const pushBearer = (): string | undefined => {
        const value = request.headers.authorization;
        return value?.startsWith("Bearer ") ? value.slice("Bearer ".length) : undefined;
      };
      // LA-R03: a separate HTTP capability keeps released strict clients and
      // old Relays on their unchanged alert-only registration contract.
      if (request.method === "GET" && path === "/v1/live-activities/config") {
        const bearer = pushBearer();
        const device = bearer ? devicesByCredential.get(hashCredential(bearer).toString("hex")) : undefined;
        if (!device?.hostId || !isPushDevice(device.deviceId, device.hostId)) throw new HttpError(401, "unauthorized");
        if (!options.apns) throw new HttpError(503, "push_unavailable");
        const environment = requestURL.searchParams.get("environment") ?? options.apns.environment;
        if (!apns.has(environment as APNsConfig["environment"])) throw new HttpError(409, "push_environment_mismatch");
        jsonResponse(response, 200, { version: 1, environment,
          ...(requestURL.searchParams.get("launch") === "1" ? { launch: true } : {}) }); return;
      }
      if (request.method === "POST" && path === "/v1/live-activities/register") {
        const bearer = pushBearer();
        const hash = bearer ? hashCredential(bearer).toString("hex") : undefined;
        const device = hash ? devicesByCredential.get(hash) : undefined;
        if (!device?.hostId || !isPushDevice(device.deviceId, device.hostId)) throw new HttpError(401, "unauthorized");
        const body = await readJson(request);
        if (body && typeof body === "object" && "token" in body && body.token !== null && apns.size === 0) throw new HttpError(503, "push_unavailable");
        await liveActivities.register(device.deviceId, device.hostId, body, () => devicesByCredential.get(hash!) === device);
        jsonResponse(response, 204); return;
      }
      if (request.method === "POST" && ["/v1/live-activities/register-start", "/v1/live-activities/claim", "/v1/live-activities/claim/cancel"].includes(path)) {
        const bearer = pushBearer();
        const hash = bearer ? hashCredential(bearer).toString("hex") : undefined;
        const device = hash ? devicesByCredential.get(hash) : undefined;
        if (!device?.hostId || !isPushDevice(device.deviceId, device.hostId)) throw new HttpError(401, "unauthorized");
        const body = await readJson(request);
        const authorized = () => devicesByCredential.get(hash!) === device;
        if (path === "/v1/live-activities/register-start") {
          if (body && typeof body === "object" && "token" in body && body.token !== null && apns.size === 0) throw new HttpError(503, "push_unavailable");
          await liveActivities.registerStart(device.deviceId, device.hostId, liveActivityPairingRef(device.hostId, device.deviceId, hash!), body, authorized);
        } else if (path === "/v1/live-activities/claim/cancel") {
          await liveActivities.cancelClaim(device.deviceId, device.hostId, body, authorized);
        } else {
          // Without an ActivityKit provider there is no authoritative update
          // channel; do not start an orphan via the legacy local fallback.
          if (apns.size === 0) throw new HttpError(409, "push_unavailable");
          response.setHeader("cache-control", "no-store");
          const claim = await liveActivities.claim(device.deviceId, device.hostId, body, authorized);
          if (claim) { jsonResponse(response, 200, claim); return; }
        }
        jsonResponse(response, 204); return;
      }
      if (request.method === "POST" && path === "/v1/live-activities/update") {
        const bearer = pushBearer();
        if (!bearer) throw new HttpError(401, "unauthorized");
        const hash = hashCredential(bearer).toString("hex");
        // Bind before asynchronous body reception. A request admitted by an old
        // Host connection cannot claim a replacement socket with the same key.
        const admitted = new Map([...runtimes].filter(([, host]) => host.credentialHash === hash && host.socket.readyState === WebSocket.OPEN));
        if (admitted.size === 0) throw new HttpError(401, "unauthorized");
        const update = parseLiveActivityUpdate(await readJson(request));
        const host = admitted.get(update.hostId);
        const registeredHost = options.registration?.hostForCredential(bearer);
        if (!host || admin.isDisabled(update.hostId) || registeredHost !== undefined && registeredHost !== update.hostId) throw new HttpError(401, "unauthorized");
        if (runtimes.get(update.hostId) !== host || host.socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "host_connection_changed");
        const rawCount = request.headers["x-orbis-activity-sessions"];
        const sessionCount = typeof rawCount === "string" && /^\d{1,4}$/u.test(rawCount) ? Number(rawCount) : undefined;
        const { runningCount, pendingCount, phase } = update.contentState;
        if (rawCount !== undefined && (sessionCount === undefined || sessionCount < runningCount + (phase === "attention" ? 1 : 0) ||
          sessionCount > Math.min(2048, runningCount + pendingCount))) throw new HttpError(400, "invalid_live_activity_session_count");
        const result = await liveActivities.publish(update, host, sessionCount);
        jsonResponse(response, result.failed.length > 0 ? 502 : 200, result); return;
      }
      if (request.method === "GET" && path === "/v1/push/config") {
        const bearer = pushBearer();
        const device = bearer ? devicesByCredential.get(hashCredential(bearer).toString("hex")) : undefined;
        if (!device?.hostId || admin.isDisabled(device.hostId)) throw new HttpError(401, "unauthorized");
        if (!options.apns) throw new HttpError(503, "push_unavailable");
        const environment = requestURL.searchParams.get("environment") ?? options.apns.environment;
        if (!apns.has(environment as APNsConfig["environment"])) throw new HttpError(409, "push_environment_mismatch");
        jsonResponse(response, 200, { version: 1, environment }); return;
      }
      if (request.method === "POST" && path === "/v1/push/register") {
        const bearer = pushBearer();
        const hash = bearer ? hashCredential(bearer).toString("hex") : undefined;
        if (!hash || !devicesByCredential.get(hash)?.hostId) throw new HttpError(401, "unauthorized");
        const body = await readJson(request) as { token?: unknown; environment?: unknown };
        if (!body || (body.token !== null && (typeof body.token !== "string" || !/^[a-fA-F0-9]{64,200}$/u.test(body.token)))) throw new HttpError(400, "invalid_token");
        if (body.environment !== undefined && body.environment !== "sandbox" && body.environment !== "production") throw new HttpError(400, "invalid_environment");
        if (body.token !== null && !options.apns) throw new HttpError(503, "push_unavailable");
        const environment = body.environment as APNsConfig["environment"] | undefined ?? options.apns?.environment;
        if (body.token !== null && (environment === undefined || !apns.has(environment))) throw new HttpError(409, "push_environment_mismatch");
        await mutatePush(async () => {
          // Authentication may have been revoked while the request body arrived.
          const device = devicesByCredential.get(hash);
          if (!device?.hostId || admin.isDisabled(device.hostId)) throw new HttpError(401, "unauthorized");
          const previous = pushTokens.get(device.deviceId);
          if (body.token === null) pushTokens.delete(device.deviceId);
          else pushTokens.set(device.deviceId, { deviceId: device.deviceId, hostId: device.hostId,
            token: (body.token as string).toLowerCase(), environment: environment! });
          try { await persistPushTokens(); }
          catch (error) {
            if (previous) pushTokens.set(device.deviceId, previous); else pushTokens.delete(device.deviceId);
            await persistPushTokens().catch(() => {});
            throw error;
          }
        });
        jsonResponse(response, 204); return;
      }
      if (request.method === "POST" && path === "/v1/push/wake") {
        if (apns.size === 0) throw new HttpError(503, "push_unavailable");
        const body = await readJson(request) as { hostId?: unknown; deviceIds?: unknown; category?: unknown; eventId?: unknown };
        if (!body || typeof body.hostId !== "string" || body.hostId.length === 0 || body.hostId.length > 128 || !Array.isArray(body.deviceIds) || body.deviceIds.length > 128 ||
          !body.deviceIds.every(id => typeof id === "string" && id.length > 0 && id.length <= 128) ||
          !["task-completed", "approval-requested"].includes(String(body.category)) ||
          typeof body.eventId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(body.eventId)) throw new HttpError(400, "invalid_request");
        const bearer = pushBearer();
        const authenticatedHost = runtimes.get(body.hostId);
        const registeredHost = bearer ? options.registration?.hostForCredential(bearer) : undefined;
        if (!bearer || authenticatedHost?.credentialHash !== hashCredential(bearer).toString("hex") || registeredHost !== undefined && registeredHost !== body.hostId) throw new HttpError(401, "unauthorized");
        if (!authenticatedHost || authenticatedHost.socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "host_not_connected");
        if (admin.isDisabled(body.hostId)) throw new HttpError(401, "unauthorized");
        const hint = { category: body.category as "task-completed" | "approval-requested", eventId: body.eventId, hostId: body.hostId };
        const sent: string[] = [];
        const failed: string[] = [];
        const deliveries = new Map<string, Promise<"sent" | "invalid-token">>();
        await Promise.all([...new Set(body.deviceIds as string[])].map(async deviceId => {
          const target = pushTokens.get(deviceId);
          if (!target || target.hostId !== body.hostId || !isPushDevice(deviceId, target.hostId)) return;
          const environment = target.environment ?? options.apns?.environment;
          const sender = environment === undefined ? undefined : apns.get(environment);
          if (!sender) return;
          try {
            // Reinstall/re-pair may leave two device IDs for one app installation.
            // Deliver once without deleting either authenticated pairing.
            const destination = `${environment}:${target.token}`;
            let delivery = deliveries.get(destination);
            if (!delivery) { delivery = sender.send(target.token, hint); deliveries.set(destination, delivery); }
            const result = await delivery;
            if (result === "invalid-token") {
              await mutatePush(async () => {
                // Object identity also protects a newer registration of the same token.
                if (pushTokens.get(deviceId) !== target) return;
                pushTokens.delete(deviceId);
                try { await persistPushTokens(); }
                catch (error) { pushTokens.set(deviceId, target); throw error; }
              });
            }
            else sent.push(deviceId);
          } catch {
            failed.push(deviceId);
          }
        }));
        jsonResponse(response, failed.length === 0 ? 200 : 502, { sent, failed }); return;
      }
      if (request.method === "POST" && path === "/v1/admin/login") {
        const body = await readJson(request) as { token?: unknown };
        const session = admin.login(request, response, body && typeof body === "object" ? body.token : undefined);
        jsonResponse(response, 200, { csrf: session.csrf, expiresInSeconds: Math.floor((session.expiresAt - Date.now()) / 1000) });
        return;
      }
      if (request.method === "POST" && path === "/v1/admin/logout") {
        admin.logout(request, response);
        jsonResponse(response, 204);
        return;
      }
      if (request.method === "GET" && path === "/v1/admin/session") {
        const session = admin.authenticate(request);
        jsonResponse(response, 200, { csrf: session.csrf, expiresAt: session.expiresAt });
        return;
      }
      if (request.method === "GET" && path === "/v1/admin/usage") {
        admin.authenticate(request);
        const requested = requestURL.searchParams.get("granularity") ?? "day";
        if (!USAGE_GRANULARITIES.includes(requested as UsageGranularity)) throw new HttpError(400, "invalid_granularity");
        const selectedDevice = requestURL.searchParams.get("deviceId") ?? undefined;
        if (selectedDevice !== undefined && (selectedDevice.length > 128 || !/^[a-zA-Z0-9_-]+$/u.test(selectedDevice))) throw new HttpError(400, "invalid_device_id");
        const snapshot = await telemetry.snapshot(requested as UsageGranularity, selectedDevice);
        const measuredRows = snapshot.users as Array<Record<string, any>>;
        const credentials = new Map([...devicesByCredential.values()].map(device => [device.deviceId, device]));
        const online = new Set([...devices].filter(device => device.socket.readyState === WebSocket.OPEN).map(device => device.deviceId));
        if (selectedDevice) {
          const credential = credentials.get(selectedDevice);
          const deviceHistory = measuredRows.map(metrics => ({
            ...metrics, name: credential?.name ?? "已撤销设备", hostId: credential?.hostId ?? null,
            online: online.has(selectedDevice), revoked: credential === undefined,
          }));
          jsonResponse(response, 200, { ...snapshot, users: [], deviceHistory });
          return;
        }
        const measured = new Map(measuredRows.map(user => [user.deviceId as string, user]));
        // Per-device history is available only after explicit consent.
        const ids = new Set(measured.keys());
        const users = [...ids].map(deviceId => {
          const credential = credentials.get(deviceId);
          const row = measured.get(deviceId) ?? null;
          return {
            deviceId, name: credential?.name ?? "已撤销设备", hostId: credential?.hostId ?? null,
            online: online.has(deviceId), revoked: credential === undefined,
            metrics: row,
            totals: (row?.totals as Record<string, unknown> | undefined) ?? null,
          };
        });
        jsonResponse(response, 200, { ...snapshot, users, deviceHistory: [] });
        return;
      }
      if (request.method === "GET" && path === "/v1/admin/bandwidth") {
        admin.authenticate(request);
        const snapshot = bandwidth.snapshot();
        const credentials = new Map([...devicesByCredential.values()].map(device => [device.deviceId, device]));
        // Only opted-in devices have detailed bandwidth rows; keep revoked opt-ins for the retention window.
        const measured = new Map(snapshot.devices.map(device => [device.deviceId, device]));
        const ids = new Set(measured.keys());
        jsonResponse(response, 200, {
          ...snapshot,
          devices: [...ids].map(deviceId => {
            const credential = credentials.get(deviceId);
            return {
              deviceId, name: credential?.name ?? "已撤销设备", hostId: credential?.hostId ?? null,
              online: [...devices].some(device => device.deviceId === deviceId && device.socket.readyState === WebSocket.OPEN),
              revoked: credential === undefined,
              ...measured.get(deviceId),
            };
          }),
        });
        return;
      }
      if (request.method === "POST" && path === "/v1/admin/registration") {
        admin.authenticate(request, true);
        if (!options.registration) throw new HttpError(503, "registration_unavailable");
        const body = await readJson(request) as { qqEmailVerificationRequired?: unknown };
        if (!body || typeof body.qqEmailVerificationRequired !== "boolean") throw new HttpError(400, "invalid_request");
        await admin.record("registration.email_verification", body.qqEmailVerificationRequired ? "required" : "optional", { qqEmailVerificationRequired: body.qqEmailVerificationRequired });
        jsonResponse(response, 200, registrationStatus());
        return;
      }
      if (request.method === "GET" && path === "/v1/admin/overview") {
        admin.authenticate(request);
        const deviceMap = new Map([...devicesByCredential.values()].map(device => [device.deviceId, device]));
        const deviceList = [...deviceMap.values()].map(device => ({ ...device, online: [...devices].some(connection => connection.deviceId === device.deviceId && connection.socket.readyState === WebSocket.OPEN) }));
        const registered = options.registration?.listHosts() ?? [];
        const hostIds = new Set([...registered.map(host => host.hostId), ...runtimes.keys(), ...deviceList.flatMap(device => device.hostId ? [device.hostId] : []), ...admin.disabledHosts()]);
        const hosts = [...hostIds].map(hostId => ({
          hostId, ...registered.find(host => host.hostId === hostId),
          name: runtimes.get(hostId)?.name ?? hostId,
          connectedAt: runtimes.get(hostId)?.connectedAt ?? null,
          online: runtimes.get(hostId)?.socket.readyState === WebSocket.OPEN,
          disabled: admin.isDisabled(hostId),
          registered: options.registration?.hasHost(hostId) ?? false,
          deviceCount: deviceList.filter(device => device.hostId === hostId).length,
        }));
        const localMcpTunnels = mcpBroker?.activeTunnelCount ?? 0;
        const localMcpStreams = mcpBroker?.activeStreamCount ?? 0;
        const remoteMcpFresh = remoteMcpLive !== null && Date.now() - remoteMcpLive.reportedAt <= 180_000;
        const mcpOverview = {
          enabled: Boolean(mcpBroker) || remoteMcpFresh,
          activeTunnels: localMcpTunnels + (remoteMcpFresh ? remoteMcpLive!.activeTunnels : 0),
          activeStreams: localMcpStreams + (remoteMcpFresh ? remoteMcpLive!.activeStreams : 0),
          mode: mcpBroker && remoteMcpFresh ? "hybrid" : mcpBroker ? "local" : remoteMcpFresh ? "remote" : "idle",
          lastReportedAt: remoteMcpLive?.reportedAt ?? null,
        };
        jsonResponse(response, 200, {
          buildCommit: options.buildCommit,
          uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
          registration: { ...registrationStatus(), hosts: registered.length, verifiedHosts: registered.filter(host => host.verifiedAt !== null).length },
          hosts: { online: hosts.filter(host => host.online).length, list: hosts },
          devices: deviceList,
          sockets: { hosts: runtimes.size, devices: devices.size, total: runtimes.size + devices.size },
          mcp: mcpOverview,
          audit: admin.events(),
        });
        return;
      }
      const resetHostMatch = /^\/v1\/admin\/hosts\/([^/]+)\/reset-activation$/.exec(path);
      if (request.method === "POST" && resetHostMatch) {
        admin.authenticate(request, true);
        const hostId = decodeURIComponent(resetHostMatch[1] ?? "");
        if (admin.isDisabled(hostId)) throw new HttpError(409, "host_disabled");
        if (!options.registration?.hasHost(hostId)) throw new HttpError(404, "host_not_found");
        // Persist the audit before removing the credential; failure leaves access unchanged.
        await admin.record("host.reset_activation", hostId);
        await options.registration.resetHost(hostId);
        runtimes.get(hostId)?.socket.close(4003, "activation reset");
        mcpBroker?.disconnectHost(hostId, 4003, "activation reset");
        for (const [key, pairing] of pairingCodes) if (pairing.hostId === hostId) pairingCodes.delete(key);
        jsonResponse(response, 204);
        return;
      }
      const disableHostMatch = /^\/v1\/admin\/hosts\/([^/]+)$/.exec(path);
      if (request.method === "POST" && disableHostMatch) {
        admin.authenticate(request, true);
        const hostId = decodeURIComponent(disableHostMatch[1] ?? "");
        if (!options.registration?.hasHost(hostId) && !runtimes.has(hostId) && !admin.isDisabled(hostId) && ![...devicesByCredential.values()].some(device => device.hostId === hostId)) throw new HttpError(404, "host_not_found");
        const body = await readJson(request) as { disabled?: unknown };
        if (!body || typeof body.disabled !== "boolean") throw new HttpError(400, "invalid_request");
        await admin.record(body.disabled ? "host.disable" : "host.enable", hostId, { disabled: body.disabled });
        if (body.disabled) {
          runtimes.get(hostId)?.socket.close(4003, "host disabled");
          mcpBroker?.disconnectHost(hostId, 4003, "host disabled");
          for (const device of devices) if (device.hostId === hostId) device.socket.close(4003, "host disabled");
          for (const [key, pairing] of pairingCodes) if (pairing.hostId === hostId) pairingCodes.delete(key);
          await mutatePush(async () => {
            for (const [deviceId, token] of pushTokens) if (token.hostId === hostId) pushTokens.delete(deviceId);
            await persistPushTokens();
            await liveActivities.removeHost(hostId);
          });
        }
        jsonResponse(response, 204);
        return;
      }
      const adminDeviceMatch = /^\/v1\/admin\/devices\/([^/]+)$/.exec(path);
      if (request.method === "DELETE" && adminDeviceMatch) {
        admin.authenticate(request, true);
        const deviceId = decodeURIComponent(adminDeviceMatch[1] ?? "");
        if (![...devicesByCredential.values()].some(device => device.deviceId === deviceId)) throw new HttpError(404, "device_not_found");
        await revokeDevice(deviceId);
        await admin.record("device.revoke", deviceId);
        jsonResponse(response, 204);
        return;
      }
      if (request.method === "GET" && path === "/healthz") {
        jsonResponse(response, 200, { status: "ok", ...(options.buildCommit ? { commit: options.buildCommit } : {}) });
        return;
      }
      if (request.method === "POST" && path === "/v1/mcp/verify-host") {
        response.setHeader("cache-control", "no-store");
        const sourceIp = requestSource(request, options.trustProxy === true);
        if (!checkMcpVerifyRateLimit(sourceIp)) {
          jsonResponse(response, 429, { error: "too_many_requests" });
          return;
        }
        if (mcpVerifySecretDigest) {
          const provided = request.headers["x-orbis-mcp-verify-secret"];
          const providedStr = typeof provided === "string" ? provided : "";
          const providedDigest = createHash("sha256").update(providedStr, "utf8").digest();
          if (!providedStr || !timingSafeEqual(mcpVerifySecretDigest, providedDigest)) {
            recordMcpVerifyFailure(sourceIp);
            jsonResponse(response, 401, { error: "unauthorized" });
            return;
          }
        }
        const body = await readJson(request) as { hostId?: unknown; credential?: unknown };
        if (!body || typeof body.hostId !== "string" || typeof body.credential !== "string" || !body.hostId || !body.credential) {
          jsonResponse(response, 400, { error: "invalid_request" });
          return;
        }
        const registeredHost = options.registration?.hostForCredential(body.credential);
        if (admin.isDisabled(body.hostId)) {
          recordMcpVerifyFailure(sourceIp);
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        const allowStaticFallback = !options.registration?.enabled && hasCredential(runtimeCredentialHashes, body.credential);
        if (registeredHost !== body.hostId && (registeredHost !== undefined || options.registration?.hasHost(body.hostId) || !allowStaticFallback)) {
          recordMcpVerifyFailure(sourceIp);
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        jsonResponse(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && path === "/v1/mcp/telemetry") {
        response.setHeader("cache-control", "no-store");
        const sourceIp = requestSource(request, options.trustProxy === true);
        if (!checkMcpVerifyRateLimit(sourceIp)) {
          jsonResponse(response, 429, { error: "too_many_requests" });
          return;
        }
        if (mcpVerifySecretDigest) {
          const provided = request.headers["x-orbis-mcp-verify-secret"];
          const providedStr = typeof provided === "string" ? provided : "";
          const providedDigest = createHash("sha256").update(providedStr, "utf8").digest();
          if (!providedStr || !timingSafeEqual(mcpVerifySecretDigest, providedDigest)) {
            recordMcpVerifyFailure(sourceIp);
            jsonResponse(response, 401, { error: "unauthorized" });
            return;
          }
        }
        const body = await readJson(request) as Record<string, unknown>;
        const parseNonNegInt = (value: unknown, max: number): number | null =>
          typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= max ? value : null;
        const hashRe = /^[0-9a-f]{64}$/u;
        const rawHashes = body?.activeHostHashes === undefined ? [] : body.activeHostHashes;
        const sessions = parseNonNegInt(body?.sessions ?? 0, 1_000_000);
        const connectedMs = parseNonNegInt(body?.connectedMs ?? 0, 365 * 86_400_000);
        const streams = parseNonNegInt(body?.streams ?? 0, 1_000_000);
        const uploadBytes = parseNonNegInt(body?.uploadBytes ?? 0, Number.MAX_SAFE_INTEGER);
        const downloadBytes = parseNonNegInt(body?.downloadBytes ?? 0, Number.MAX_SAFE_INTEGER);
        const tunnelsPeak = parseNonNegInt(body?.tunnelsPeak ?? 0, 1_000_000);
        const streamsPeak = parseNonNegInt(body?.streamsPeak ?? 0, 1_000_000);
        const activeTunnels = parseNonNegInt(body?.activeTunnels ?? 0, 1_000_000);
        const activeStreams = parseNonNegInt(body?.activeStreams ?? 0, 1_000_000);
        if (
          !body || typeof body !== "object" || Array.isArray(body) ||
          !Array.isArray(rawHashes) || rawHashes.length > 5_000 ||
          !rawHashes.every((item): item is string => typeof item === "string" && hashRe.test(item)) ||
          sessions === null || connectedMs === null || streams === null ||
          uploadBytes === null || downloadBytes === null ||
          tunnelsPeak === null || streamsPeak === null ||
          activeTunnels === null || activeStreams === null
        ) {
          jsonResponse(response, 400, { error: "invalid_request" });
          return;
        }
        const now = Date.now();
        remoteMcpLive = { activeTunnels, activeStreams, reportedAt: now };
        telemetry.recordMcpRemoteReport({
          activeHostHashes: rawHashes,
          sessions,
          connectedMs,
          streams,
          uploadBytes,
          downloadBytes,
          tunnelsPeak: Math.max(tunnelsPeak, activeTunnels),
          streamsPeak: Math.max(streamsPeak, activeStreams),
        }, now);
        jsonResponse(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && path === "/v1/runtime/telemetry") {
        response.setHeader("cache-control", "no-store");
        const authorization = request.headers.authorization;
        const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
        if (!bearer) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        const body = await readJson(request) as Record<string, unknown>;
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).some(key => key !== "hostId" && key !== "reportId" && key !== "devices")
        ) {
          jsonResponse(response, 400, { error: "invalid_request" });
          return;
        }
        const hostId = body.hostId;
        const rawReportId = body.reportId;
        const rawDevices = body.devices;
        if (
          typeof hostId !== "string" ||
          hostId.length === 0 ||
          hostId.length > 128 ||
          (rawReportId !== undefined &&
            (typeof rawReportId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(rawReportId))) ||
          !Array.isArray(rawDevices) ||
          rawDevices.length === 0 ||
          rawDevices.length > 64
        ) {
          jsonResponse(response, 400, { error: "invalid_request" });
          return;
        }
        if (admin.isDisabled(hostId)) {
          jsonResponse(response, 403, { error: "host_disabled" });
          return;
        }
        const registeredHost = options.registration?.hostForCredential(bearer);
        if (
          registeredHost !== hostId &&
          (registeredHost !== undefined ||
            options.registration?.hasHost(hostId) ||
            !hasCredential(runtimeCredentialHashes, bearer))
        ) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        const parseNonNegInt = (value: unknown, max: number): number | null =>
          typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= max
            ? value
            : null;
        const allowedKeys = new Set([
          "deviceId",
          "occurredAt",
          "stageSessions",
          "stageConnectedMs",
          "p2pSessionSuccesses",
          "p2pDesktopSuccesses",
        ]);
        const validated: Array<{
          deviceId: string;
          occurredAt?: number;
          stageSessions: number;
          stageConnectedMs: number;
          p2pSessionSuccesses: number;
          p2pDesktopSuccesses: number;
        }> = [];
        for (const entry of rawDevices) {
          if (
            !entry ||
            typeof entry !== "object" ||
            Array.isArray(entry) ||
            Object.keys(entry).some(key => !allowedKeys.has(key))
          ) {
            jsonResponse(response, 400, { error: "invalid_request" });
            return;
          }
          const item = entry as Record<string, unknown>;
          const deviceId = item.deviceId;
          const occurredAt = item.occurredAt === undefined
            ? undefined
            : parseNonNegInt(item.occurredAt, 9_999_999_999_999);
          const stageSessions = parseNonNegInt(item.stageSessions ?? 0, 100_000);
          const stageConnectedMs = parseNonNegInt(item.stageConnectedMs ?? 0, 7 * 86_400_000);
          const p2pSessionSuccesses = parseNonNegInt(item.p2pSessionSuccesses ?? 0, 100_000);
          const p2pDesktopSuccesses = parseNonNegInt(item.p2pDesktopSuccesses ?? 0, 100_000);
          if (
            typeof deviceId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,128}$/u.test(deviceId) ||
            (item.occurredAt !== undefined && occurredAt === null) ||
            stageSessions === null ||
            stageConnectedMs === null ||
            p2pSessionSuccesses === null ||
            p2pDesktopSuccesses === null
          ) {
            jsonResponse(response, 400, { error: "invalid_request" });
            return;
          }
          validated.push({
            deviceId,
            ...(occurredAt !== undefined && occurredAt !== null ? { occurredAt } : {}),
            stageSessions,
            stageConnectedMs,
            p2pSessionSuccesses,
            p2pDesktopSuccesses,
          });
        }
        const devicesById = new Map(
          [...devicesByCredential.values()].map(device => [device.deviceId, device]),
        );
        const hostIsRegistered = Boolean(options.registration?.hasHost(hostId));
        const accepted: RuntimeDeviceTelemetryInput[] = [];
        for (const item of validated) {
          const record = devicesById.get(item.deviceId);
          if (!record) continue;
          if (record.hostId !== undefined ? record.hostId !== hostId : hostIsRegistered) continue;
          accepted.push({
            deviceId: record.deviceId,
            consented: isDeviceTelemetryEnabled(record.deviceId),
            ...(item.occurredAt !== undefined ? { occurredAt: item.occurredAt } : {}),
            stageSessions: item.stageSessions,
            stageConnectedMs: item.stageConnectedMs,
            p2pSessionSuccesses: item.p2pSessionSuccesses,
            p2pDesktopSuccesses: item.p2pDesktopSuccesses,
          });
        }
        if (accepted.length > 0) {
          telemetry.recordRuntimeDeviceTelemetry(accepted, {
            hostId,
            ...(rawReportId !== undefined ? { reportId: rawReportId } : {}),
          });
        }
        jsonResponse(response, 200, { ok: true });
        return;
      }
      if (path.startsWith("/v1/registration/")) {
        response.setHeader("cache-control", "no-store");
        if (request.method === "GET" && path === "/v1/registration/status") {
          jsonResponse(response, 200, registrationStatus());
          return;
        }
        if (!options.registration) throw new RegistrationError(503, "registration_unavailable");
        if (request.method === "POST" && path === "/v1/registration/code") {
          const body = await readJson(request) as { email?: unknown; hostId?: unknown };
          if (!body || typeof body !== "object") throw new RegistrationError(400, "invalid_request");
          const forwarded = request.headers["x-real-ip"];
          const source = options.trustProxy && typeof forwarded === "string" ? forwarded : request.socket.remoteAddress ?? "unknown";
          const challenge = await options.registration.requestCode(body, source);
          telemetry.recordRegistrationStart();
          jsonResponse(response, 202, challenge);
          return;
        }
        if (request.method === "POST" && path === "/v1/registration/activate") {
          const body = await readJson(request) as { email?: unknown; hostId?: unknown; challengeId?: unknown; code?: unknown };
          if (!body || typeof body !== "object") throw new RegistrationError(400, "invalid_request");
          let activated: Awaited<ReturnType<RegistrationAuthority["activate"]>>;
          try {
            activated = await options.registration.activate(body, requestSource(request, options.trustProxy), () => admin.qqEmailVerificationRequired);
          } catch (error) {
            if (error instanceof RegistrationError && error.code === "host_already_registered" && typeof body.hostId === "string") {
              jsonResponse(response, error.status, { error: error.code, recovery: options.registration.recoveryForHost(body.hostId) });
              return;
            }
            throw error;
          }
          telemetry.recordHostRegistration(activated.hostId);
          runtimes.get(activated.hostId)?.socket.close(4003, "credential rotated");
          mcpBroker?.disconnectHost(activated.hostId, 4003, "credential rotated");
          jsonResponse(response, 201, activated);
          return;
        }
        // HOST-ACT-15: a Host that still holds its recorded key replaces a lost credential itself.
        if (request.method === "POST" && path === "/v1/registration/recovery-challenge") {
          const body = await readJson(request) as { hostId?: unknown };
          if (!body || typeof body !== "object") throw new RegistrationError(400, "invalid_request");
          jsonResponse(response, 201, options.registration.recoveryChallenge(body, requestSource(request, options.trustProxy)));
          return;
        }
        if (request.method === "POST" && path === "/v1/registration/recover") {
          const body = await readJson(request) as { hostId?: unknown; challengeId?: unknown; proof?: unknown };
          if (!body || typeof body !== "object") throw new RegistrationError(400, "invalid_request");
          const recovered = await options.registration.recover(body);
          runtimes.get(recovered.hostId)?.socket.close(4003, "credential rotated");
          mcpBroker?.disconnectHost(recovered.hostId, 4003, "credential rotated");
          jsonResponse(response, 201, recovered);
          return;
        }
        if (request.method === "POST" && path === "/v1/registration/host-key") {
          const authorization = request.headers.authorization;
          const body = await readJson(request) as { hostPub?: unknown };
          if (!authorization?.startsWith("Bearer ")) throw new RegistrationError(401, "unauthorized");
          if (!body || typeof body !== "object") throw new RegistrationError(400, "invalid_request");
          await options.registration.bindHostKey(authorization.slice(7), body.hostPub);
          jsonResponse(response, 200, { bound: true });
          return;
        }
      }
      if (request.method === "GET" && path === "/v1/devices") {
        if (!isAdmin(request)) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        jsonResponse(response, 200, {
          devices: [...new Map(
            [...devicesByCredential.values()].map((device) => [device.deviceId, device]),
          ).values()],
        });
        return;
      }
      if (request.method === "POST" && path === "/v1/pairing-codes") {
        const authorization = request.headers.authorization;
        const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
        let hostId = bearer ? options.registration?.hostForCredential(bearer) : undefined;
        if (hostId === undefined && bearer && options.qaPairingCredential && hasCredential([hashCredential(options.qaPairingCredential)], bearer)) {
          const credentialHash = hashCredential(bearer).toString("hex");
          const hosts = [...runtimes].filter(([, runtime]) => runtime.credentialHash === credentialHash && runtime.socket.readyState === WebSocket.OPEN);
          // Ambiguous credentials never pair a phone to an arbitrary Host.
          if (hosts.length > 1) { jsonResponse(response, 409, { error: "qa_host_ambiguous" }); return; }
          hostId = hosts[0]?.[0];
        }
        if (hostId !== undefined && admin.isDisabled(hostId)) {
          jsonResponse(response, 403, { error: "host_disabled" });
          return;
        }
        if (hostId === undefined && !isAdmin(request)) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        for (const [key, entry] of pairingCodes) if (entry.expiresAt <= Date.now()) pairingCodes.delete(key);
        if (hostId !== undefined) for (const [key, entry] of pairingCodes) if (entry.hostId === hostId) pairingCodes.delete(key);
        if (pairingCodes.size >= 10_000) { jsonResponse(response, 429, { error: "too_many_requests" }); return; }
        const code = randomBytes(6).toString("base64url").toUpperCase();
        pairingCodes.set(hashCredential(code).toString("hex"), { expiresAt: Date.now() + (options.pairingTtlMs ?? 300_000), ...(hostId === undefined ? {} : { hostId }) });
        telemetry.recordPairingCode();
        jsonResponse(response, 201, { code, expiresInMs: options.pairingTtlMs ?? 300_000 });
        return;
      }

      if (request.method === "POST" && path === "/v1/pairings") {
        const body = await readJson(request) as { code?: unknown; deviceName?: unknown };
        if (typeof body.code !== "string" || typeof body.deviceName !== "string" || !body.deviceName.trim()) {
          jsonResponse(response, 400, { error: "invalid_request" });
          return;
        }
        const codeHash = hashCredential(body.code).toString("hex");
        const pairing = pairingCodes.get(codeHash);
        pairingCodes.delete(codeHash);
        if (!pairing || pairing.expiresAt < Date.now() || (pairing.hostId !== undefined && admin.isDisabled(pairing.hostId))) {
          jsonResponse(response, 401, { error: "invalid_pairing_code" });
          return;
        }
        const deviceId = randomBytes(16).toString("hex");
        const credential = randomBytes(32).toString("base64url");
        devicesByCredential.set(hashCredential(credential).toString("hex"), {
          deviceId,
          name: body.deviceName.trim().slice(0, 128),
          ...(pairing.hostId === undefined ? {} : { hostId: pairing.hostId }),
        });
        await persistDevices();
        jsonResponse(response, 201, { deviceId, credential });
        return;
      }

      if ((request.method === "GET" || request.method === "PUT") && path === "/v1/device/telemetry-consent") {
        response.setHeader("cache-control", "no-store");
        const authorization = request.headers.authorization;
        const credential = authorization?.startsWith("Bearer ")
          ? devicesByCredential.get(hashCredential(authorization.slice("Bearer ".length)).toString("hex"))
          : undefined;
        if (!credential) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        if (request.method === "GET") {
          jsonResponse(response, 200, { enabled: isDeviceTelemetryEnabled(credential.deviceId) });
          return;
        }
        const body = await readJson(request);
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { enabled?: unknown }).enabled !== "boolean" || Object.keys(body).some(key => key !== "enabled")) {
          jsonResponse(response, 400, { error: "invalid_request" });
          return;
        }
        const enabled = (body as { enabled: boolean }).enabled;
        if (enabled) {
          const wasEnabled = isDeviceTelemetryEnabled(credential.deviceId);
          await telemetry.setDeviceConsent(credential.deviceId, true);
          if (!wasEnabled) {
            telemetryOptOuts.delete(credential.deviceId);
            const at = Date.now();
            for (const connection of devices) {
              if (connection.deviceId !== credential.deviceId) continue;
              const consent = deviceTelemetryOptIn.get(connection.socket);
              if (consent) { consent.enabled = true; consent.generation++; }
              deviceBandwidth.set(connection.socket, { telemetry: bandwidth, deviceId: credential.deviceId });
              deviceUsage.set(connection.socket, { telemetry, deviceId: credential.deviceId });
              telemetry.startDeviceSession(connection.deviceId, connection.telemetrySessionId, at);
            }
          }
        } else {
          // Stop new samples before waiting for persistence and history removal.
          telemetryOptOuts.add(credential.deviceId);
          for (const connection of devices) {
            if (connection.deviceId !== credential.deviceId) continue;
            const consent = deviceTelemetryOptIn.get(connection.socket);
            if (consent) { consent.enabled = false; consent.generation++; }
            deviceBandwidth.delete(connection.socket);
            deviceUsage.delete(connection.socket);
          }
          await Promise.all([telemetry.setDeviceConsent(credential.deviceId, false), bandwidth.forgetDevice(credential.deviceId)]);
        }
        jsonResponse(response, 200, { enabled });
        return;
      }

      if (request.method === "DELETE" && path === "/v1/device") {
        const authorization = request.headers.authorization;
        const credential = authorization?.startsWith("Bearer ")
          ? devicesByCredential.get(hashCredential(authorization.slice("Bearer ".length)).toString("hex"))
          : undefined;
        if (!credential) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        await revokeDevice(credential.deviceId);
        jsonResponse(response, 204);
        return;
      }

      const revokeMatch = /^\/v1\/devices\/([^/]+)$/.exec(path);
      if (request.method === "DELETE" && revokeMatch) {
        if (!isAdmin(request)) {
          jsonResponse(response, 401, { error: "unauthorized" });
          return;
        }
        const deviceId = decodeURIComponent(revokeMatch[1] ?? "");
        await revokeDevice(deviceId);
        jsonResponse(response, 204);
        return;
      }

      jsonResponse(response, 404, { error: "not_found" });
    })().catch((error: unknown) => {
      if (error instanceof RegistrationError || error instanceof HttpError) {
        if (error.status === 429) response.setHeader("retry-after", "60");
        if (!response.headersSent) jsonResponse(response, error.status, { error: error.code });
        else response.destroy();
        return;
      }
      if (!response.headersSent) jsonResponse(response, error instanceof URIError ? 400 : 500, { error: error instanceof URIError ? "invalid_request" : "internal_error" });
      else response.destroy();
    });
  });

  const broadcastToDevices = (message: RelayToDeviceMessage): void => {
    for (const device of devices) {
      if ((message.type === "host.online" || message.type === "host.offline") && device.hostId !== undefined && device.hostId !== message.hostId) continue;
      if ((message.type === "host.online" || message.type === "host.offline") && device.hostId === undefined && options.registration?.hasHost(message.hostId)) continue;
      send(device.socket, message);
    }
  };

  /**
   * 手机的**进程目录**只包含 agent。网关（Host 自己）也挂在 `runtimes` 里，但那是因为
   * `hdr.to = hostId` 的路由要查这张表；把它当进程播出去的话，手机上会多出一条 cwd 是
   * 用户目录的假进程，而真正的 Pi 进程看起来全都不在线。
   */

  server.on("upgrade", (request, socket, head) => {
    const path = new URL(request.url ?? "/", "http://relay.invalid").pathname;
    const wss = path === "/v1/runtime" ? runtimeWss
      : path === "/v1/device" ? deviceWss
      : path === "/v1/mcp-tunnel" && mcpBroker ? mcpTunnelWss
      : undefined;
    if (!wss) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (webSocket) => wss.emit("connection", webSocket, request));
  });

  mcpTunnelWss.on("connection", (socket) => {
    monitorSocket(socket);
    let boundHostId: string | undefined;
    let mcpSessionId: string | undefined;
    let authenticating = false;
    const authTimer = setTimeout(() => {
      if (!boundHostId) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close(1008, "auth_timeout");
        } else {
          socket.terminate();
        }
      }
    }, 10_000);
    authTimer.unref?.();

    const completeMcpRegistration = (hostId: string, customDomain?: string | null): void => {
      if (socket.readyState !== WebSocket.OPEN) return;
      void mcpBroker!.registerTunnel(hostId, socket, customDomain).then((reg) => {
        if (socket.readyState !== WebSocket.OPEN) {
          mcpBroker!.unregisterTunnel(hostId, socket);
          return;
        }
        clearTimeout(authTimer);
        boundHostId = hostId;
        const connectedAt = Date.now();
        mcpSessionId = randomUUID();
        const hostHash = hashTelemetryHostId(hostId);
        mcpSessions.set(mcpSessionId, { hostId, hostHash, lastReportedAt: connectedAt });
        const activeTunnels = mcpBroker!.activeTunnelCount;
        telemetry.startMcpSession(hostId, mcpSessionId, activeTunnels, connectedAt);
        if (mcpTelemetryReportUrl) {
          if (pendingMcpReport.activeHostHashes.size < 10_000) {
            pendingMcpReport.activeHostHashes.add(hostHash);
          }
          pendingMcpReport.sessions += 1;
          pendingMcpReport.tunnelsPeak = Math.max(pendingMcpReport.tunnelsPeak, activeTunnels);
        }
        markAuthenticated(socket);
        socket.send(JSON.stringify({
          type: "mcp.registered",
          hostname: reg.hostname,
          endpointUrl: reg.endpointUrl,
          acmeDirectoryUrl: reg.acmeDirectoryUrl,
          supportsEab: reg.supportsEab,
        }));
      }).catch((err: unknown) => {
        clearTimeout(authTimer);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "mcp.error", code: err instanceof Error ? err.message : "register_failed" }));
          socket.close(1008, "register_failed");
        }
      });
    };

    socket.on("message", (raw, isBinary) => {
      if (isBinary) {
        if (!boundHostId || !mcpBroker) return;
        const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
        mcpBroker.handleBinaryFrame(boundHostId, socket, buf);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const parsed = decodeJson(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
        msg = parsed as Record<string, unknown>;
      } catch {
        socket.close(1008, "invalid_message");
        return;
      }
      if (!boundHostId) {
        if (authenticating) return;
        if (msg.type !== "mcp.authenticate" || typeof msg.hostId !== "string" || typeof msg.credential !== "string") {
          socket.close(1008, "unauthorized");
          return;
        }
        const hostId = msg.hostId;
        const credential = msg.credential;
        const customDomain = msg.customDomain === null
          ? null
          : typeof msg.customDomain === "string"
            ? (msg.customDomain.trim().length > 0 ? msg.customDomain.trim() : null)
            : undefined;
        if (admin.isDisabled(hostId)) {
          socket.close(4003, "host_disabled");
          return;
        }
        if (options.mcpAuthVerifyUrl) {
          authenticating = true;
          void fetch(options.mcpAuthVerifyUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(options.mcpVerifySecret ? { "x-orbis-mcp-verify-secret": options.mcpVerifySecret } : {}),
            },
            body: JSON.stringify({ hostId, credential }),
            signal: AbortSignal.timeout(8_000),
          }).then((res) => {
            if (socket.readyState !== WebSocket.OPEN) return;
            if (!res.ok) {
              socket.send(JSON.stringify({ type: "mcp.error", code: "unauthorized" }));
              socket.close(1008, "unauthorized");
              return;
            }
            completeMcpRegistration(hostId, customDomain);
          }).catch(() => {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "mcp.error", code: "auth_verify_unavailable" }));
              socket.close(1011, "auth_verify_unavailable");
            }
          });
          return;
        }
        const registeredHost = options.registration?.hostForCredential(credential);
        const allowStaticFallback = !options.registration?.enabled && hasCredential(runtimeCredentialHashes, credential);
        if (registeredHost !== hostId && (registeredHost !== undefined || options.registration?.hasHost(hostId) || !allowStaticFallback)) {
          socket.close(1008, "unauthorized");
          return;
        }
        authenticating = true;
        completeMcpRegistration(hostId, customDomain);
        return;
      }
      if (msg.type === "mcp.request_eab") {
        void mcpBroker!.requestBinding().then((binding) => {
          if (socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({ type: "mcp.eab", binding }));
        }).catch((err: unknown) => {
          if (socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({ type: "mcp.error", code: err instanceof Error ? err.message : "eab_failed" }));
        });
      }
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      if (mcpSessionId) {
        const closedAt = Date.now();
        const session = mcpSessions.get(mcpSessionId);
        if (session) {
          if (mcpTelemetryReportUrl && closedAt > session.lastReportedAt) {
            pendingMcpReport.connectedMs += closedAt - session.lastReportedAt;
          }
          mcpSessions.delete(mcpSessionId);
        }
        telemetry.endMcpSession(mcpSessionId, closedAt);
        mcpSessionId = undefined;
      }
      if (boundHostId && mcpBroker) mcpBroker.unregisterTunnel(boundHostId, socket);
    });
  });

  runtimeWss.on("connection", (socket) => {
    monitorSocket(socket);
    let runtimeId: string | undefined;

    socket.on("message", (raw) => {
      if (runtimeId !== undefined && runtimes.get(runtimeId)?.socket !== socket) return;
      let decoded: unknown;
      try {
        decoded = decodeJson(raw);
      } catch {
        reject(socket, "invalid_message", "Message must be valid JSON");
        return;
      }
      const parsed = RelayRuntimeClientMessageSchema.safeParse(decoded);
      if (!parsed.success) {
        if (!runtimeId && hasIncompatibleProtocolVersion(decoded, "runtime.authenticate")) {
          reject(socket, "protocol_version_mismatch", "Protocol version mismatch. Update Orbis Host to the latest version.");
          return;
        }
        logProtocolValidationFailure(decoded, parsed.error.issues);
        reject(socket, "invalid_message", protocolValidationMessage(decoded, parsed.error.issues));
        return;
      }
      const message = parsed.data;

      if (runtimeId && message.protocolVersion !== relayWireVersions.get(socket)) {
        reject(socket, "protocol_version_mismatch", "The protocol version is fixed by authentication");
        return;
      }

      if (!runtimeId) {
        if (message.type !== "runtime.authenticate") {
          reject(socket, "unauthorized", "Authenticate before sending runtime events");
          return;
        }
        const registeredHost = options.registration?.hostForCredential(message.credential);
        if (admin.isDisabled(message.runtime.runtimeId)) {
          reject(socket, "host_disabled", "This Host has been disabled by an administrator");
          return;
        }
        if (registeredHost !== message.runtime.runtimeId && (registeredHost !== undefined || options.registration?.hasHost(message.runtime.runtimeId) || !hasCredential(runtimeCredentialHashes, message.credential))) {
          reject(socket, "unauthorized", "Invalid runtime credential");
          return;
        }
        if (message.role !== "host") {
          // **只有网关（Host）能挂到中继上。** 中继上的"运行时"入口会把该连接的事件
          // 以**明文**广播给设备（中继解不开 E2E，而它是运行时的直连入口），
          // 那等于让中继看见会话内容——"中继零知识"是这个产品的设计前提。
          // 扩展在找不到本机 Host 时也不再连中继（见 pi-extension 的 resolveRuntimeTransport）。
          reject(socket, "runtime_role_not_allowed", "Only the host gateway may connect to the relay");
          return;
        }
        runtimeId = message.runtime.runtimeId;
        relayWireVersions.set(socket, message.protocolVersion);
        const previous = runtimes.get(runtimeId);
        if (previous) {
          stopMux(previous.socket);
          previous.socket.close(4001, "replaced");
        }
        runtimes.set(runtimeId, { socket, name: message.runtime.name.slice(0, 128), connectedAt: Date.now(), credentialHash: hashCredential(message.credential).toString("hex") });
        markAuthenticated(socket);
        send(socket, {
          type: "runtime.ready",
          protocolVersion: PROTOCOL_VERSION,
          runtimeId,
        });
        // 网关不上线/下线：它只是路由端点，不是手机要看见的进程。但它换进程这件事
        // 手机必须知道——手机只在自家 socket.open 时发 HS1，Host 重启后手机的 WS 还开着、
        // 不重握手的话，Host 侧握手永远 not_ready（UI「已连接」，请求全部石沉大海）。
        broadcastToDevices({ type: "host.online", hostId: runtimeId });
        return;
      }

      if (message.type === "v2.frame") {
        // 端到端加密帧：Relay 只看 `hdr.to` 决定送给哪台设备，不解析也不改写 `ct`。
        // 这条分支必须排在身份检查之前：v2 帧没有 `runtimeId` 字段，它完全靠 `hdr` 路由。
        if (runtimes.get(runtimeId)?.socket !== socket || admin.isDisabled(runtimeId)) return;
        if (message.envelope.hdr.from !== runtimeId) {
          reject(socket, "runtime_mismatch", "Frame sender must match the authenticated Host");
          return;
        }
        const target = findDevice(message.envelope.hdr.to);
        if (target && (target.hostId !== undefined ? target.hostId !== runtimeId : options.registration?.hasHost(runtimeId))) {
          reject(socket, "device_mismatch", "Device belongs to a different Host");
          return;
        }
        if (!target) {
          // 载荷是端到端加密的，中继只看得到收件人。回绝时必须把 `hdr.to` 一并交回：
          // Host 靠它知道是哪台设备不在了，从而把该设备名下的下载以确定原因收场，
          // 而不是对着黑洞一窗一窗重传（分片走的也是 v2 帧，中继取不到 transferId）。
          send(socket, {
            type: "protocol.error",
            code: "device_offline",
            message: "The destination device is offline",
            targetDeviceId: message.envelope.hdr.to,
          });
          return;
        }
        if (message.envelope.hdr.k === "hs") {
          // The authenticated Host has started a new key exchange. Already
          // written WS bytes remain FIFO; pending ciphertext belongs to the old key.
          stopMux(target.socket);
        }
        send(target.socket, message);
        return;
      }
      if (message.type === "runtime.authenticate" || message.runtimeId !== runtimeId) {
        reject(socket, "runtime_mismatch", "Runtime identity is bound to the authenticated connection");
        return;
      }
      if (runtimes.get(runtimeId)?.socket !== socket) return;
      if (message.type !== "runtime.event") return;
      // 中继不再转发运行时的明文事件：会话内容只能经 Host 的**端到端**通道到达设备。
      // 正常情况下这条分支到不了（只有 host 能认证），保留明确回绝是为了让"误接"立刻可见，
      // 而不是静默地把明文播出去。
      reject(socket, "runtime_event_not_allowed", "Runtime events must go through the host gateway");
    });

    socket.on("close", (_code, reason) => {
      if (!runtimeId) return;
      const active = runtimes.get(runtimeId);
      if (active?.socket !== socket) return;
      runtimes.delete(runtimeId);
      broadcastToDevices({ type: "host.offline", hostId: runtimeId, reason: reason.toString() || "disconnected" });
    });
  });

  deviceWss.on("connection", (socket) => {
    monitorSocket(socket);
    let connection: DeviceConnection | undefined;

    socket.on("message", (raw, isBinary) => {
      // A replacement may authenticate before the old transport receives close.
      // Retired connections must not keep forwarding to the Host in that gap.
      if (connection && !devices.has(connection)) return;
      const receivedBytes = Array.isArray(raw) ? raw.reduce((sum, part) => sum + part.byteLength, 0) : raw.byteLength;
      if (connection && isDeviceTelemetryEnabled(connection.deviceId)) {
        bandwidth.record(connection.deviceId, "upload", receivedBytes);
        telemetry.recordDeviceTraffic(connection.deviceId, "upload", receivedBytes);
      }
      if (isBinary) {
        reject(socket, "invalid_message", "Device messages must be JSON");
        return;
      }
      let parsed: ReturnType<typeof RelayDeviceClientMessageSchema.safeParse>;
      let decoded: unknown;
      try {
        decoded = decodeJson(raw);
        parsed = RelayDeviceClientMessageSchema.safeParse(decoded);
      } catch {
        reject(socket, "invalid_message", "Message must be valid JSON");
        return;
      }
      if (!parsed.success) {
        if (!connection && hasIncompatibleProtocolVersion(decoded, "device.authenticate")) {
          reject(socket, "protocol_version_mismatch", "Protocol version mismatch. Update Orbis App to the latest version.");
          return;
        }
        reject(socket, "invalid_message", "Message does not match the device protocol");
        return;
      }
      const message = parsed.data;

      if (connection && message.protocolVersion !== relayWireVersions.get(socket)) {
        reject(socket, "protocol_version_mismatch", "The protocol version is fixed by authentication");
        return;
      }

      if (!connection) {
        if (message.type !== "device.authenticate") {
          reject(socket, "unauthorized", "Authenticate before sending commands");
          return;
        }
        const credentialHash = hashCredential(message.credential).toString("hex");
        const credential = devicesByCredential.get(credentialHash);
        if (!credential) {
          reject(socket, "unauthorized", "Invalid device credential");
          return;
        }
        if (credential.hostId !== undefined && admin.isDisabled(credential.hostId)) {
          reject(socket, "host_disabled", "This Host has been disabled by an administrator");
          return;
        }
        // Preparation alone never takes ownership. After credentials validate,
        // retire the old route synchronously, before exposing the new ready.
        for (const previous of devices) {
          if (previous.deviceId !== credential.deviceId) continue;
          devices.delete(previous);
          stopMux(previous.socket);
          previous.socket.close(4001, "replaced");
        }
        const connectedAt = Date.now();
        const telemetrySessionId = randomUUID();
        connection = { socket, deviceId: credential.deviceId, connectedAt, telemetrySessionId, ...(credential.hostId === undefined ? {} : { hostId: credential.hostId }) };
        devices.add(connection);
        const telemetryEnabled = isDeviceTelemetryEnabled(credential.deviceId);
        deviceTelemetryOptIn.set(socket, { enabled: telemetryEnabled, generation: 0 });
        if (telemetryEnabled) {
          deviceBandwidth.set(socket, { telemetry: bandwidth, deviceId: credential.deviceId });
          deviceUsage.set(socket, { telemetry, deviceId: credential.deviceId });
          telemetry.startDeviceSession(credential.deviceId, telemetrySessionId, connectedAt);
        }
        deviceBulkBudgets.set(socket, bulkBudget);
        if (telemetryEnabled) {
          bandwidth.record(credential.deviceId, "upload", receivedBytes);
          telemetry.recordDeviceTraffic(credential.deviceId, "upload", receivedBytes, connectedAt);
        }
        relayWireVersions.set(socket, message.protocolVersion);
        markAuthenticated(socket);
        send(socket, {
          type: "device.ready",
          protocolVersion: PROTOCOL_VERSION,
          deviceId: credential.deviceId,
          notificationEpoch: null,
          // 中继只认网关，它手里没有手机该看见的进程目录——那由 Host 自己给。
          runtimes: [],
          // 中继不知道电脑装没装 codex：`null` = 不知道，Host 自己的 device.ready 会给权威数组。
          agents: null,
        });
        return;
      }

      if (message.type === "device.authenticate") {
        reject(socket, "invalid_message", "Device is already authenticated");
        return;
      }
      if (message.type === "v2.frame") {
        // `hdr.from` 必须就是本连接已认证的身份，否则设备 A 可以往设备 B 的会话里塞帧。
        if (socket.readyState !== WebSocket.OPEN || (connection.hostId !== undefined && admin.isDisabled(connection.hostId)) || admin.isDisabled(message.envelope.hdr.to)) return;
        // 这一条是路由正确性所需，不是安全加固——真正的内容认证由 `ct` 的 AEAD 标签保证。
        if (message.envelope.hdr.from !== connection.deviceId) {
          reject(socket, "device_mismatch", "v2 frame hdr.from does not match the authenticated device");
          return;
        }
        const v2Runtime = runtimes.get(message.envelope.hdr.to);
        if (connection.hostId !== undefined ? connection.hostId !== message.envelope.hdr.to : options.registration?.hasHost(message.envelope.hdr.to)) {
          reject(socket, "runtime_mismatch", "Device belongs to a different Host");
          return;
        }
        if (!v2Runtime) {
          send(socket, {
            type: "protocol.error",
            code: "runtime_offline",
            message: "The selected runtime is offline",
          });
          return;
        }
        if (message.envelope.hdr.k === "hs") {
          const { from, to } = message.envelope.hdr;
          deviceMuxes.get(v2Runtime.socket)?.retireSessionFrames(text => {
            const queued = JSON.parse(text) as RelayToRuntimeMessage;
            return queued.type === "v2.frame" && queued.envelope.hdr.from === from && queued.envelope.hdr.to === to;
          });
        }
        send(v2Runtime.socket, message);
        return;
      }
    });

    socket.on("close", () => {
      stopMux(socket);
      deviceBandwidth.delete(socket);
      deviceUsage.delete(socket);
      deviceTelemetryOptIn.delete(socket);
      if (!connection) return;
      if (isDeviceTelemetryEnabled(connection.deviceId)) telemetry.endDeviceSession(connection.telemetrySessionId);
      devices.delete(connection);
    });
  });

  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolve();
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const socket of [...runtimeWss.clients, ...deviceWss.clients, ...mcpTunnelWss.clients]) {
      if (!authenticatedSockets.has(socket)) continue;
      if (!responsiveSockets.has(socket)) {
        socket.terminate();
        continue;
      }
      responsiveSockets.delete(socket);
      socket.ping();
    }
  }, options.heartbeatIntervalMs ?? 30_000);
  heartbeatTimer.unref?.();
  const bandwidthTimer = setInterval(() => {
    void bandwidth.flush().catch(() => console.warn(JSON.stringify({ event: "relay.bandwidth.save_failed" })));
  }, 60_000);
  bandwidthTimer.unref();
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let previousCpu = process.cpuUsage();
  let previousSampleAt = Date.now();
  const flushMcpRemoteTelemetry = async (): Promise<void> => {
    if (!mcpTelemetryReportUrl || !mcpBroker) return;
    const now = Date.now();
    for (const session of mcpSessions.values()) {
      if (now > session.lastReportedAt) {
        pendingMcpReport.connectedMs += now - session.lastReportedAt;
        session.lastReportedAt = now;
      }
      if (pendingMcpReport.activeHostHashes.size < 10_000) {
        pendingMcpReport.activeHostHashes.add(session.hostHash);
      }
    }
    const activeTunnels = mcpBroker.activeTunnelCount;
    const activeStreams = mcpBroker.activeStreamCount;
    const payload = {
      activeHostHashes: [...pendingMcpReport.activeHostHashes].slice(0, 5_000),
      sessions: pendingMcpReport.sessions,
      connectedMs: pendingMcpReport.connectedMs,
      streams: pendingMcpReport.streams,
      uploadBytes: pendingMcpReport.uploadBytes,
      downloadBytes: pendingMcpReport.downloadBytes,
      tunnelsPeak: Math.max(pendingMcpReport.tunnelsPeak, activeTunnels),
      streamsPeak: Math.max(pendingMcpReport.streamsPeak, activeStreams),
      activeTunnels,
      activeStreams,
    };
    const hasActivity = payload.activeHostHashes.length > 0 || payload.sessions > 0 || payload.connectedMs > 0 ||
      payload.streams > 0 || payload.uploadBytes > 0 || payload.downloadBytes > 0 ||
      payload.activeTunnels > 0 || payload.activeStreams > 0;
    if (!hasActivity) return;
    pendingMcpReport.activeHostHashes.clear();
    pendingMcpReport.sessions = 0;
    pendingMcpReport.connectedMs = 0;
    pendingMcpReport.streams = 0;
    pendingMcpReport.uploadBytes = 0;
    pendingMcpReport.downloadBytes = 0;
    pendingMcpReport.tunnelsPeak = 0;
    pendingMcpReport.streamsPeak = 0;
    try {
      const res = await fetch(mcpTelemetryReportUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.mcpVerifySecret ? { "x-orbis-mcp-verify-secret": options.mcpVerifySecret } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`mcp_telemetry_http_${res.status}`);
    } catch {
      for (const hash of payload.activeHostHashes) {
        if (pendingMcpReport.activeHostHashes.size < 10_000) pendingMcpReport.activeHostHashes.add(hash);
      }
      pendingMcpReport.sessions += payload.sessions;
      pendingMcpReport.connectedMs += payload.connectedMs;
      pendingMcpReport.streams += payload.streams;
      pendingMcpReport.uploadBytes += payload.uploadBytes;
      pendingMcpReport.downloadBytes += payload.downloadBytes;
      pendingMcpReport.tunnelsPeak = Math.max(pendingMcpReport.tunnelsPeak, payload.tunnelsPeak);
      pendingMcpReport.streamsPeak = Math.max(pendingMcpReport.streamsPeak, payload.streamsPeak);
    }
  };
  const mcpReportTimer = mcpTelemetryReportUrl && mcpBroker
    ? setInterval(() => { void flushMcpRemoteTelemetry(); }, options.mcpTelemetryReportIntervalMs ?? 60_000)
    : undefined;
  mcpReportTimer?.unref();
  const telemetryTimer = setInterval(() => {
    const sampledAt = Date.now();
    const elapsedMicros = Math.max(1, (sampledAt - previousSampleAt) * 1_000);
    const cpu = process.cpuUsage(previousCpu);
    const cpuPercent = (cpu.user + cpu.system) / elapsedMicros / Math.max(1, availableParallelism()) * 100;
    const memory = process.memoryUsage();
    telemetry.recordResourceSample({
      sampledAt, cpuPercent, rssBytes: memory.rss, heapUsedBytes: memory.heapUsed,
      connectedDevices: devices.size, connectedHosts: runtimes.size,
      ...(mcpBroker ? { connectedMcpTunnels: mcpBroker.activeTunnelCount, activeMcpStreams: mcpBroker.activeStreamCount } : {}),
      eventLoopP95Ms: loopDelay.percentile(95) / 1_000_000, eventLoopMaxMs: loopDelay.max / 1_000_000,
    });
    for (const device of devices) if (isDeviceTelemetryEnabled(device.deviceId)) telemetry.checkpointDeviceSession(device.telemetrySessionId, sampledAt);
    for (const sessionId of mcpSessions.keys()) telemetry.checkpointMcpSession(sessionId, sampledAt);
    previousCpu = process.cpuUsage();
    previousSampleAt = sampledAt;
    loopDelay.reset();
    void telemetry.flush().catch(() => console.warn(JSON.stringify({ event: "relay.telemetry.save_failed" })));
  }, 60_000);
  telemetryTimer.unref();

  const address = server.address() as AddressInfo;
  const host = address.address === "::" ? "127.0.0.1" : address.address;
  let stunResponder: RelayStunResponder | undefined;
  if (options.stunPorts) {
    try {
      stunResponder = await startRelayDualPortStunResponder({
        host: options.host ?? "0.0.0.0",
        ports: options.stunPorts,
      });
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: "relay.stun.bind_failed",
          ports: options.stunPorts,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
  return {
    url: `ws://${host}:${address.port}`,
    ...(mcpBroker ? { mcpSniPort: mcpBroker.sniRouter.port } : {}),
    ...(stunResponder ? { stunPorts: stunResponder.ports } : {}),
    async close(): Promise<void> {
      clearInterval(heartbeatTimer);
      clearInterval(bandwidthTimer);
      if (mcpReportTimer) clearInterval(mcpReportTimer);
      clearInterval(telemetryTimer);
      loopDelay.disable();
      await flushMcpRemoteTelemetry().catch(() => {});
      await liveActivities.close();
      for (const sender of apns.values()) sender.close();
      for (const runtime of runtimes.values()) { stopMux(runtime.socket); runtime.socket.close(1001, "relay shutdown"); }
      for (const device of devices) { stopMux(device.socket); device.socket.close(1001, "relay shutdown"); }
      await Promise.all([
        persistence,
        pushPersistence,
        admin.close(),
        stunResponder?.close() ?? Promise.resolve(),
        mcpBroker?.close() ?? Promise.resolve(),
        options.registration?.close() ?? Promise.resolve(),
        new Promise<void>((resolve) => runtimeWss.close(() => resolve())),
        new Promise<void>((resolve) => deviceWss.close(() => resolve())),
        new Promise<void>((resolve) => mcpTunnelWss.close(() => resolve())),
        new Promise<void>((resolve, rejectClose) => server.close((error) => error ? rejectClose(error) : resolve())),
      ]);
      await bandwidth.flush().catch(() => console.warn(JSON.stringify({ event: "relay.bandwidth.save_failed" })));
      await telemetry.close().catch(() => console.warn(JSON.stringify({ event: "relay.telemetry.save_failed" })));
    },
  };
}
