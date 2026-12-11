/**
 * Host 侧的一台设备会话（spec §5.3 / §5.4）。
 *
 * 一台设备可能反复上下线，每次上下线都重跑一遍握手、重新派生 `k_h2d` / `k_d2h`——
 * 这是「换网络不掉线」和「前向保密」的共同来源。业务层只看到一条能收发字节的通道。
 */
import { PROTOCOL_VERSION, type EnvelopeChannel, type EnvelopeV2 } from "@orbis/protocol";
import { convertDeviceBinary, encodeDeviceResponse, UnsupportedDeviceEventError, type DeviceProtocolVersion } from "./device-protocol.js";

import {
  E2eChannel,
  E2eError,
  HostHandshake,
  buildActiveHandshakeReset,
  buildPlaintextEnvelope,
  buildReactiveHandshakeReset,
  readHandshakeEnvelope,
  type DeviceRecord,
} from "@orbis/e2e";

export type DeviceSessionState = "idle" | "handshaking" | "ready";

/**
 * 一条入站帧被消化之后的结果。
 *
 * 刻意返回结构而不是回调：调用方需要知道**这是哪一种帧**才能正确地转手——
 * `ping` 要就地回一个回声（它测的就是这条路自己的往返），`data` 是 JSON 业务载荷，
 * `bin` 是裸字节（artifact 分片）。回调式签名会把这个区别抹掉。
 */
export type SessionOutcome =
  | { kind: "handshake-reply"; envelope: EnvelopeV2 }
  | { kind: "confirmed" }
  | { kind: "stale"; channel: string; n: number; last: number }
  | { kind: "payload"; frame: "data" | "ping" | "bin"; payload: Buffer };

export class HostDeviceSession {
  readonly #hostId: string;
  readonly #deviceId: string;
  readonly #pskRoot: Buffer;
  #room: string | undefined;
  #handshake: HostHandshake | undefined;
  #channel: E2eChannel | undefined;
  readonly #supportsHistoryStreams: () => boolean;
  /** 最近一次被判重放的帧信息（由通道的 onStale 回填），随 stale 结果交给调用方。 */
  #lastStale: { channel: string; n: number; last: number } | undefined;
  readonly #compatible: boolean;
  #protocolVersion: DeviceProtocolVersion | undefined;
  #lanVersion: DeviceProtocolVersion | undefined;

  constructor(input: { hostId: string; device: DeviceRecord; compatible?: boolean; supportsHistoryStreams?: () => boolean }) {
    this.#compatible = input.compatible === true;
    this.#supportsHistoryStreams = input.supportsHistoryStreams ?? (() => false);
    this.#hostId = input.hostId;
    this.#deviceId = input.device.deviceId;
    this.#pskRoot = Buffer.from(input.device.pskRoot, "base64url");
    if (this.#pskRoot.length !== 32) {
      throw new E2eError("invalid_key_length", `设备 ${this.#deviceId} 的 pskRoot 不是 32 字节`);
    }
  }

  get protocolVersion(): DeviceProtocolVersion | undefined {
    return this.#compatible ? this.#protocolVersion : PROTOCOL_VERSION;
  }

  bindProtocolVersion(version: DeviceProtocolVersion): boolean {
    if (this.state !== "ready" || this.#protocolVersion !== undefined && this.#protocolVersion !== version) return false;
    this.#protocolVersion = version;
    return true;
  }

  get state(): DeviceSessionState {
    if (this.#channel !== undefined) return "ready";
    if (this.#handshake !== undefined) return "handshaking";
    return "idle";
  }

  get historyStreams(): boolean { return this.#channel !== undefined && this.#handshake?.keys.historyStreams === true; }

  /**
   * 主动会话重置通知：在销毁已确认的会话前用单向临时密钥 `k_h2d` 签名，通知对端立即重跑 HS1。
   * 仅在会话已 `ready` 时可用；每次新握手都会换新 `k_h2d`，旧重置帧天然不可重放。
   */
  buildActiveResetEnvelope(): EnvelopeV2 | undefined {
    if (this.#channel === undefined || this.#handshake === undefined) return undefined;
    return buildPlaintextEnvelope({
      kind: "hs",
      room: this.#room ?? this.#hostId,
      from: this.#hostId,
      to: this.#deviceId,
      body: buildActiveHandshakeReset({
        kHostToDevice: this.#handshake.keys.kHostToDevice,
        hostId: this.#hostId,
        deviceId: this.#deviceId,
      }),
    });
  }

  /**
   * 被动会话重置通知：Host 重启或早已无会话（`idle`）时收到对端发来的加密帧，
   * 用 `pskRoot` 绑定该入站密文摘要签名，供对端对照当前通道最近出站记录后立即重握手。
   */
  buildReactiveResetEnvelope(envelope: EnvelopeV2): EnvelopeV2 | undefined {
    if (this.state !== "idle") return undefined;
    const { hdr, ct } = envelope;
    if (hdr.k === "hs" || hdr.k === "pair" || hdr.ch === undefined || !Number.isSafeInteger(hdr.n) || hdr.n < 1) {
      return undefined;
    }
    return buildPlaintextEnvelope({
      kind: "hs",
      room: hdr.room,
      from: this.#hostId,
      to: this.#deviceId,
      body: buildReactiveHandshakeReset({
        pskRoot: this.#pskRoot,
        hostId: this.#hostId,
        deviceId: this.#deviceId,
        ch: hdr.ch,
        n: hdr.n,
        ct,
      }),
    });
  }

  /**
   * 处理一条来自该设备的帧。
   *
   * 一条会话只服务于一条路径：换路径就是换一套临时密钥（spec §6.2「每次切换重跑一次
   * 握手，不沿用密钥」），所以这里不做任何跨路径的状态复用。
   */
  handle(envelope: EnvelopeV2, lanVersion?: DeviceProtocolVersion): SessionOutcome {
    const { hdr } = envelope;
    this.#room = hdr.room;

    if (hdr.k === "hs") {
      const body = readHandshakeEnvelope(envelope);
      if (body.type === "hs1") {
        this.#protocolVersion = undefined;
        this.#lanVersion = lanVersion;
        // 每次 HS1 都换一套临时密钥：重连不是「恢复旧会话」，而是新会话。
        this.#handshake = new HostHandshake(this.#pskRoot, this.#supportsHistoryStreams());
        this.#channel = undefined;
        return {
          kind: "handshake-reply",
          envelope: buildPlaintextEnvelope({
            kind: "hs",
            room: hdr.room,
            from: this.#hostId,
            to: this.#deviceId,
            body: this.#handshake.acceptHello(body),
          }),
        };
      }
      const handshake = this.#handshake;
      if (handshake === undefined) {
        throw new E2eError("not_ready", "还没收到 HS1，无法处理 HS3");
      }
      if (body.type !== "hs3") {
        throw new E2eError("malformed", `Host 不处理 ${body.type}`);
      }
      handshake.confirm(body);
      // LAN has a socket-bound outer version. It is only used after PSK MAC confirmation.
      // Relay outer versions are unrelated to the encrypted business version.
      this.#protocolVersion = this.#lanVersion;
      this.#channel = new E2eChannel({
        keys: handshake.keys,
        role: "host",
        onStale: (channel, n, last) => {
          this.#lastStale = { channel, n, last };
        },
      });
      return { kind: "confirmed" };
    }

    const channel = this.#channel;
    if (channel === undefined) {
      throw new E2eError("not_ready", "握手尚未完成，不能收发加密帧");
    }
    const frame = hdr.k === "ping" ? "ping" : hdr.k === "bin" ? "bin" : "data";
    const payload = channel.open(envelope);
    // 重放（n <= last）按幂等丢弃，不是故障：返回 "stale" 让调用方安静地当没看见。
    // 把它当错误上报的话，中继可以用重放把接收方刷进错误处理。
    // 但丢弃原因（n 与水位线的差距）要带给调用方留痕——完全静默会让
    // 「发送端序号回退」这类问题不可诊断。
    if (payload === undefined) {
      const stale = this.#lastStale ?? { channel: "unknown", n: -1, last: -1 };
      this.#lastStale = undefined;
      return { kind: "stale", ...stale };
    }
    if (this.#compatible && frame === "bin") {
      if (this.#protocolVersion === undefined) throw new E2eError("not_ready", "业务协议尚未确定");
      return { kind: "payload", frame, payload: Buffer.from(convertDeviceBinary(payload, this.#protocolVersion, PROTOCOL_VERSION)) };
    }
    return { kind: "payload", frame, payload };
  }

  /**
   * 封一条出站帧。序号由通道自己按 channel 推进，调用方不需要关心。
   *
   * [channel] **必填**（ADR-0011）：不再有"对端不支持就降回单流"的分支。
   */
  seal(kind: "data" | "ping" | "bin", payload: Uint8Array, channel: EnvelopeChannel): EnvelopeV2 {
    const e2e = this.#channel;
    const room = this.#room;
    if (e2e === undefined || room === undefined) {
      throw new E2eError("not_ready", "握手尚未完成，不能发送数据");
    }
    if (this.#compatible && kind !== "ping") {
      const version = this.#protocolVersion;
      if (version === undefined) {
        // A rejected first request can receive a versionless, correlated protocol.error.
        const message = kind === "data" ? JSON.parse(Buffer.from(payload).toString("utf8")) as { type?: unknown; protocolVersion?: unknown } : undefined;
        if (message?.type !== "protocol.error" || message.protocolVersion !== undefined) throw new E2eError("not_ready", "业务协议尚未确定");
      } else if (kind === "bin") payload = convertDeviceBinary(payload, PROTOCOL_VERSION, version);
      else {
        const encoded = encodeDeviceResponse(payload, version);
        if (encoded === undefined) throw new UnsupportedDeviceEventError("旧设备不订阅后台任务事件");
        payload = encoded;
      }
    }
    return e2e.seal(
      {
        k: kind,
        room,
        from: this.#hostId,
        to: this.#deviceId,
        n: e2e.nextSequence(channel),
        ch: channel,
      },
      payload,
    );
  }
}
