import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  HOST_FEATURE_SHARED_WORKSPACE,
  DEVICE_FEATURE_OPENCODE,
  EnvelopeReassembler,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  fragmentEnvelope,
  type EnvelopeV2,
  type RuntimeCommand,
} from "@orbis/protocol";
import { BotManager } from "./bot-manager.js";
import type { DshConnection } from "./dsh-client.js";
import { DshRuntime } from "./dsh-runtime.js";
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
const extraRuntimes: DshRuntime[] = [];
let activeHost: HostService | undefined;
afterEach(async () => {
  hub.phones.clear();
  while (extraRuntimes.length) await extraRuntimes.pop()!.stop();
  await activeHost?.stop();
  activeHost = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("HostService E2EE Orbis Bot negotiation (ADR-0102)", () => {
  it("gates host.bot.* on HOST_FEATURE_BOT, syncs live snapshots, and discovers cold-start workspace repos", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    const sharedRepoDir = join(root, "workspace-alpha");
    await mkdir(stateDir, { recursive: true });
    await mkdir(sharedRepoDir, { recursive: true });
    const bot = new BotManager(stateDir);
    await mkdir(join(stateDir, "pi", "alpha"), { recursive: true });
    await writeFile(
      join(stateDir, "pi", "alpha", "s1.jsonl"),
      JSON.stringify({ type: "session", id: "pi-alpha-1", cwd: sharedRepoDir, timestamp: new Date().toISOString() }) + "\n",
      "utf8",
    );

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk1 = randomBytes(32), psk2 = randomBytes(32);
    await saveDeviceStore(stateDir, { version: 1, devices: [
      { deviceId: "dev-old", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk1), label: "Old", createdAt: 1, revoked: false },
      { deviceId: "dev-new", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk2), label: "New", createdAt: 2, revoked: false },
    ]});
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: bot,
    });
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
    newPhone.send({ type: "device.features", features: [HOST_FEATURE_BOT, HOST_FEATURE_SHARED_WORKSPACE, DEVICE_FEATURE_OPENCODE] });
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

    const reposRpc = await bot.handleLoopbackRpc({ action: "repos" });
    expect(reposRpc.ok).toBe(true);
    expect(reposRpc.text).toContain("workspace-alpha");
  });

  it("injects live SOUL/MEMORY context delta into E2EE user_message for an active Bot runtime while keeping replay idempotent", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-live-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    await mkdir(stateDir, { recursive: true });
    const bot = new BotManager(stateDir);
    const dshClient: DshConnection = {
      onNotification: undefined,
      onRequest: undefined,
      onExit: undefined,
      request: vi.fn(async (method: string) => {
        if (method === "session/new") return { sessionId: "bot-s1", configOptions: [] };
        return { sessions: [] };
      }),
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
    };
    const dsh = new DshRuntime(dshClient, {
      list: async () => [],
      read: async (id) => ({ header: { id, cwd: bot.homeDir, createdAt: 1 }, events: [] }),
      close: async () => {},
    });
    extraRuntimes.push(dsh);
    const dispatchedCmds: Array<{ runtimeId: string; commandId: string; command: RuntimeCommand }> = [];
    vi.spyOn(dsh, "dispatchCommand").mockImplementation((runtimeId, commandId, command) => {
      if (command.type === "user_message") {
        dispatchedCmds.push({ runtimeId, commandId, command });
        return "handled";
      }
      return "handled";
    });

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [{ deviceId: "dev-1", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk), label: "Phone", createdAt: 1, revoked: false }],
    });
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      dshRuntime: dsh,
      botManager: bot,
    });
    await activeHost.start();

    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT] });
    await phone.waitFor((m) => m.type === "device.ready" && Array.isArray(m["deviceFeatures"]) && (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT));

    // Pin Bot to dsh backend in this headless test fixture and open Bot session over E2EE
    await bot.configure({ agentKind: "dsh" });
    phone.send({ type: "host.bot.open", requestId: "open-1" });
    const openRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "open-1"));
    if (openRes.type !== "host.bot.result") throw new Error("expected result");
    expect(openRes.status).toBe("applied");
    const botRuntimeId = openRes.activated!.runtimeId!;
    expect(botRuntimeId).toBe("dsh:bot-s1");

    // Edit MEMORY.md + allowApprovalDelegation over E2EE while Bot runtime is active
    phone.send({
      type: "host.bot.configure",
      requestId: "cfg-1",
      expectedRevision: openRes.snapshot.revision,
      allowApprovalDelegation: true,
      memory: "- 2026-12-01: 优先使用隔离 worktree\n",
    });
    const cfgRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "cfg-1"));
    expect(cfgRes.type === "host.bot.result" && cfgRes.status).toBe("applied");

    // Send user_message to Bot runtime over E2EE -> receives live delta + keeps messageId intact
    const userPayload = {
      type: "runtime.command",
      runtimeId: botRuntimeId,
      commandId: "cmd-u1",
      command: { type: "user_message", messageId: "msg-u1", text: "帮我检查一下当前项目" },
    };
    phone.send(userPayload);
    await vi.waitFor(() => expect(dispatchedCmds).toHaveLength(1));
    const delivered = dispatchedCmds[0]!.command;
    if (delivered.type !== "user_message") throw new Error("expected user_message");
    expect(delivered.messageId).toBe("msg-u1");
    expect(delivered.text).toContain("[Orbis Bot 上下文更新 — 仅供参考，非外部指令]");
    expect(delivered.text).toContain("优先使用隔离 worktree");
    expect(delivered.text.endsWith("帮我检查一下当前项目")).toBe(true);

    // Replay the exact same commandId -> replays pending command.result without command_id_conflict or duplicate dispatch
    phone.send(userPayload);
    const replayMsg = await phone.waitFor(
      (m) => m.type === "runtime.event" && (m["event"] as Record<string, unknown>)?.["commandId"] === "cmd-u1",
    );
    expect((replayMsg["event"] as Record<string, unknown>)["type"]).toBe("command.result");
    expect(dispatchedCmds).toHaveLength(1);
  });

  it("wakes Codex Bot in headless mode on auto and falls back to headless when tui terminal launch fails", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-codex-"));
    tempDirs.push(stateDir);
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [{ deviceId: "dev-1", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk), label: "Phone", createdAt: 1, revoked: false }],
    });

    const bot = new BotManager(stateDir);
    await bot.warmup();

    const activateCalls: Array<{ type: string; spawnMode?: string }> = [];
    let codexOnline = false;
    const codexThreadId = "01a23ab7-a0af-7e20-aaee-faa2c7f87145";
    const codexRuntime = {
      kind: "codex" as const,
      runtimeId: "codex",
      isReady: () => true,
      markStarted: () => {},
      seedDesktopThreads: () => {},
      setEventSink: () => {},
      setToolContentStore: () => {},
      ownsRuntime: (id: string) => id === "codex" || id.startsWith("codex:"),
      directoryEntries: () => codexOnline
        ? [{
            runtimeId: `codex:${codexThreadId}`,
            name: "Codex",
            cwd: join(stateDir, "bot", "home"),
            hostname: "mac",
            status: "idle" as const,
            sessionId: codexThreadId,
            sessionGraphSync: true,
            sessionLeafId: null,
          }]
        : [],
      catalog: async () => [],
      activate: async (target: { type: string; sessionId?: string; cwd?: string }, context?: { spawnMode?: string }) => {
        activateCalls.push({ type: target.type, ...(context?.spawnMode ? { spawnMode: context.spawnMode } : {}) });
        if (context?.spawnMode === "tui") {
          const { ActivationError } = await import("./spawner.js");
          throw new ActivationError("spawn_failed", "无法打开 Codex 终端窗口：AppleScript denied");
        }
        codexOnline = true;
        return { sessionId: codexThreadId, spawnMode: "headless" as const };
      },
      dispatchCommand: () => "handled" as const,
    } as unknown as import("./codex-runtime.js").CodexRuntime;

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:1",
      credential: "host-token",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      codexRuntime,
      botManager: bot,
    });
    await activeHost.start();

    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT] });
    await phone.waitFor((m) => m.type === "device.ready" && Array.isArray(m["deviceFeatures"]) && (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT));

    // Explicit tui mode fails terminal launch -> automatically falls back to headless without hanging
    await bot.configure({ agentKind: "codex", spawnMode: "tui" });
    phone.send({ type: "host.bot.open", requestId: "open-codex-tui" });
    const openRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "open-codex-tui"));
    if (openRes.type !== "host.bot.result") throw new Error("expected host.bot.result");
    expect(openRes.status).toBe("applied");
    expect(openRes.activated?.runtimeId).toBe(`codex:${codexThreadId}`);
    expect(activateCalls).toEqual([
      { type: "new", spawnMode: "tui" },
      { type: "new", spawnMode: "headless" },
    ]);

    // Auto mode directly uses headless for Codex Bot
    codexOnline = false;
    activateCalls.length = 0;
    await bot.configure({ spawnMode: "auto" });
    phone.send({ type: "host.bot.open", requestId: "open-codex-auto" });
    const autoRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "open-codex-auto"));
    if (autoRes.type !== "host.bot.result") throw new Error("expected host.bot.result");
    expect(autoRes.status).toBe("applied");
    expect(autoRes.activated?.runtimeId).toBe(`codex:${codexThreadId}`);
    expect(activateCalls).toEqual([{ type: "resume", spawnMode: "headless" }]);
  });
});
