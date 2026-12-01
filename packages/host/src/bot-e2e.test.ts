import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeviceHandshake,
  E2eChannel,
  buildPlaintextEnvelope,
  generateX25519KeyPair,
  loadOrCreateHostIdentity,
  readHandshakeEnvelope,
  saveDeviceStore,
  toBase64Url,
} from "@orbis/e2e";
import {
  HOST_FEATURE_BOT,
  DEVICE_FEATURE_OPENCODE,
  EnvelopeReassembler,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  fragmentEnvelope,
  type EnvelopeV2,
} from "@orbis/protocol";
import { BotManager } from "./bot-manager.js";
import { HostService } from "./host-service.js";

const hub = vi.hoisted(() => ({
  hostSocket: undefined as (EventEmitter & { send: (t: string) => void }) | undefined,
  phones: new Map<string, (env: EnvelopeV2) => void>(),
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  const { PROTOCOL_VERSION } = await import("@orbis/protocol");
  const OPEN = 1;
  const CLOSED = 3;
  class MockWebSocket extends EventEmitter {
    static readonly OPEN = OPEN;
    static readonly CLOSED = CLOSED;
    readyState = OPEN;
    bufferedAmount = 0;

    constructor(url: string) {
      void url;
      super();
      hub.hostSocket = this as unknown as EventEmitter & { send: (t: string) => void };
      queueMicrotask(() => this.emit("open"));
    }

    ping(): void {
      this.emit("pong");
    }

    close(): void {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      this.emit("close");
    }

    terminate(): void {
      this.close();
    }

    send(text: string): void {
      const msg = JSON.parse(text) as { type?: string; runtime?: { runtimeId: string }; envelope?: EnvelopeV2 };
      if (msg.type === "runtime.authenticate" && msg.runtime) {
        queueMicrotask(() => {
          this.emit("message", Buffer.from(JSON.stringify({
            type: "runtime.ready",
            protocolVersion: PROTOCOL_VERSION,
            runtimeId: msg.runtime!.runtimeId,
          })), false);
        });
      } else if (msg.type === "v2.frame" && msg.envelope) {
        const env = msg.envelope;
        queueMicrotask(() => hub.phones.get(env.hdr.to)?.(env));
      }
    }
  }
  return { default: MockWebSocket, WebSocket: MockWebSocket };
});
class MemoryPhone {
  readonly #reassembler = new EnvelopeReassembler();
  readonly #hsQueue: EnvelopeV2[] = [];
  readonly #hsWaiters = new Set<(env: EnvelopeV2) => void>();
  readonly #msgQueue: Record<string, unknown>[] = [];
  readonly #msgWaiters = new Set<(msg: Record<string, unknown>) => void>();
  #handshaking = true;
  #channel: E2eChannel | undefined;

  constructor(readonly deviceId: string, readonly hostId: string, private readonly pskRoot: Buffer) {
    hub.phones.set(deviceId, (envelope) => {
      if (this.#handshaking || envelope.hdr.k === "hs") {
        if (envelope.hdr.k !== "hs") return;
        for (const w of this.#hsWaiters) { this.#hsWaiters.delete(w); w(envelope); return; }
        this.#hsQueue.push(envelope);
        return;
      }
      const complete = this.#reassembler.accept(envelope);
      if (!complete || !this.#channel) return;
      const plain = this.#channel.open(complete);
      if (!plain) return;
      if (envelope.hdr.k === "ping") { this.#seal("ping", plain); return; }
      const decoded = JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
      for (const w of this.#msgWaiters) { this.#msgWaiters.delete(w); w(decoded); return; }
      this.#msgQueue.push(decoded);
    });
  }

  async openHandshake(): Promise<void> {
    const hs = new DeviceHandshake(this.pskRoot, true);
    this.#emitToHost(buildPlaintextEnvelope({ kind: "hs", room: this.hostId, from: this.deviceId, to: this.hostId, body: hs.start() }));
    const hs2Env = this.#hsQueue.shift() ?? await new Promise<EnvelopeV2>((resolve) => { this.#hsWaiters.add(resolve); });
    const hs2 = readHandshakeEnvelope(hs2Env);
    if (hs2.type !== "hs2") throw new Error(`Expected hs2, got ${hs2.type}`);
    const hs3Body = hs.accept(hs2);
    this.#channel = new E2eChannel({ keys: hs.keys, role: "device" });
    this.#handshaking = false;
    this.#emitToHost(buildPlaintextEnvelope({ kind: "hs", room: this.hostId, from: this.deviceId, to: this.hostId, body: hs3Body }));
    this.send({ type: "host.lan.request" });
  }

  #emitToHost(env: EnvelopeV2): void {
    for (const piece of fragmentEnvelope(env)) {
      hub.hostSocket!.emit("message", Buffer.from(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: piece })), false);
    }
  }

  #seal(kind: "data" | "ping", payload: Uint8Array): void {
    const ch = this.#channel!;
    this.#emitToHost(ch.seal({ k: kind, room: this.hostId, from: this.deviceId, to: this.hostId, n: ch.nextSequence("ctl"), ch: "ctl" }, payload));
  }

  send(payload: Record<string, unknown>): void {
    this.#seal("data", Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"));
  }

  async waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 4_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = this.#msgQueue.shift() ?? await new Promise<Record<string, unknown>>((resolve, reject) => {
        const w = (m: Record<string, unknown>) => { clearTimeout(t); resolve(m); };
        const t = setTimeout(() => { this.#msgWaiters.delete(w); reject(new Error("E2EE timeout")); }, Math.max(50, deadline - Date.now()));
        this.#msgWaiters.add(w);
      });
      if (predicate(msg)) return msg;
    }
    throw new Error("Deadline exceeded");
  }

  drainBuffered(): Record<string, unknown>[] { return this.#msgQueue.splice(0); }
}
const tempDirs: string[] = [];
let activeHost: HostService | undefined;
afterEach(async () => {
  hub.phones.clear();
  await activeHost?.stop();
  activeHost = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("HostService E2EE Orbis Bot negotiation (ADR-0102)", () => {
  it("gates host.bot.* on HOST_FEATURE_BOT and syncs live snapshots across E2EE", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    await mkdir(stateDir, { recursive: true });
    const bot = new BotManager(stateDir);
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk1 = randomBytes(32), psk2 = randomBytes(32);
    await saveDeviceStore(stateDir, { version: 1, devices: [
      { deviceId: "dev-old", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk1), label: "Old", createdAt: 1, revoked: false },
      { deviceId: "dev-new", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk2), label: "New", createdAt: 2, revoked: false },
    ]});
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot: join(stateDir, "pi"), loopback: false, lan: false, reconnect: false, botManager: bot });
    await activeHost.start();
    const oldPhone = new MemoryPhone("dev-old", identity.hostId, psk1);
    await oldPhone.openHandshake();
    const oldReady = await oldPhone.waitFor(m => m.type === "device.ready");
    expect(oldReady["hostFeatures"]).toContain(HOST_FEATURE_BOT);
    oldPhone.send({ type: "host.bot.read", requestId: "old-r1" });
    expect(await oldPhone.waitFor(m => m["requestId"] === "old-r1")).toMatchObject({ type: "protocol.error", code: "agent_feature_required" });

    const newPhone = new MemoryPhone("dev-new", identity.hostId, psk2);
    await newPhone.openHandshake();
    await newPhone.waitFor(m => m.type === "device.ready");
    newPhone.send({ type: "device.features", features: [HOST_FEATURE_BOT, DEVICE_FEATURE_OPENCODE] });
    await newPhone.waitFor(m => m.type === "device.ready" && Array.isArray(m["deviceFeatures"]) && (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT));
    newPhone.send({ type: "host.bot.read", requestId: "r1" });
    const snap1 = RelayToDeviceMessageSchema.parse(await newPhone.waitFor(m => m["requestId"] === "r1"));
    if (snap1.type !== "host.bot.snapshot") throw new Error("expected snapshot");
    expect(snap1.snapshot.name).toBe("Orbis Bot");
    newPhone.send({ type: "host.bot.configure", requestId: "c1", expectedRevision: snap1.snapshot.revision, name: "电脑总管", memory: "- 2026-11-30: 主仓库 /Volumes/WD1TB/Orbis/orbis\n" });
    const res1 = RelayToDeviceMessageSchema.parse(await newPhone.waitFor(m => m["requestId"] === "c1"));
    if (res1.type !== "host.bot.result") throw new Error("expected result");
    expect(res1.status).toBe("applied");
    expect(res1.snapshot.name).toBe("电脑总管");
  });
});
