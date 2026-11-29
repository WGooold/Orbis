import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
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
  AGENT_EXTENSIONS_FEATURE,
  DEVICE_FEATURE_HERMES,
  DEVICE_FEATURE_OPENCODE,
  EnvelopeReassembler,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  fragmentEnvelope,
  type EnvelopeV2,
} from "@orbis/protocol";
import { ExtensionManager } from "./extension-manager.js";
import { ALL_EXTENSION_TARGETS, resolveAllTargetPaths } from "./extension-targets.js";
import { HostService } from "./host-service.js";

const hub = vi.hoisted(() => ({
  hostSocket: undefined as (EventEmitter & { send: (t: string) => void }) | undefined,
  phones: new Map<string, (env: EnvelopeV2) => void>(),
}));

vi.mock("./relay-socket.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./relay-socket.js")>();
  return {
    ...actual,
    closeRelaySocket: async (sock: { readyState: number; emit: (e: string) => boolean }) => {
      sock.readyState = WebSocket.CLOSED;
      sock.emit("close");
    },
    prepareRelaySocket: async () => {
      const sock = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN as number,
        bufferedAmount: 0,
        ping() { sock.emit("pong"); },
        close() { sock.readyState = WebSocket.CLOSED; sock.emit("close"); },
        terminate() { sock.readyState = WebSocket.CLOSED; sock.emit("close"); },
        send(text: string) {
          const msg = JSON.parse(text) as { type?: string; runtime?: { runtimeId: string }; envelope?: EnvelopeV2 };
          if (msg.type === "runtime.authenticate" && msg.runtime) {
            queueMicrotask(() => {
              sock.emit("message", Buffer.from(JSON.stringify({
                type: "runtime.ready",
                protocolVersion: PROTOCOL_VERSION,
                runtimeId: msg.runtime!.runtimeId,
              })), false);
            });
          } else if (msg.type === "v2.frame" && msg.envelope) {
            const env = msg.envelope;
            queueMicrotask(() => hub.phones.get(env.hdr.to)?.(env));
          }
        },
      });
      hub.hostSocket = sock;
      return { socket: sock as unknown as import("./relay-socket.js").RelaySocket, kind: "ws" as const };
    },
  };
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

describe("HostService E2EE paired device extension negotiation", () => {
  it("gates extension RPCs on AGENT_EXTENSIONS_FEATURE, filters targets per device, and redacts raw values", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-ext-e2e-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    const homeDir = join(root, "home");
    await mkdir(stateDir, { recursive: true });
    const targetPaths = await resolveAllTargetPaths({ homeDir, env: {} });
    for (const target of ALL_EXTENSION_TARGETS) {
      await mkdir(targetPaths[target].rootDir, { recursive: true });
      if (targetPaths[target].mcpConfigPath) await mkdir(dirname(targetPaths[target].mcpConfigPath!), { recursive: true });
    }

    const buildDoc = (title: string, body: string) => ["---", `name: ${title}`, "---", body, ""].join("\n");
    const manager = new ExtensionManager(stateDir, { homeDir, env: {} });
    await manager.saveMcpServer({
      id: "team_mcp",
      name: "Team MCP",
      spec: { type: "stdio", command: "echo", args: ["--arg=never-on-wire-123"], env: { TEAM_ENV_KEY: "never-on-wire-456" } },
      enabledTargets: { claude: true, hermes: true },
    });
    await manager.installSkill({
      directory: "team-item",
      markdown: buildDoc("Team Item", "Guide"),
      enabledTargets: { claude: true },
    });

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk1 = randomBytes(32);
    const psk2 = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        { deviceId: "dev-legacy", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk1), label: "Legacy", createdAt: 1, revoked: false },
        { deviceId: "dev-modern", devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk2), label: "Modern", createdAt: 2, revoked: false },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "rt-cred",
      stateDir,
      sessionsRoot: join(stateDir, "pi-sessions"),
      loopback: false,
      lan: false,
      reconnect: false,
      extensionManager: manager,
    });
    await activeHost.start();

    const legacyPhone = new MemoryPhone("dev-legacy", identity.hostId, psk1);
    await legacyPhone.openHandshake();
    const legacyReady = await legacyPhone.waitFor((m) => m.type === "device.ready");
    expect(legacyReady["hostFeatures"]).toContain(AGENT_EXTENSIONS_FEATURE);

    legacyPhone.send({ type: "agent.extensions.read", requestId: "legacy-read" });
    expect(await legacyPhone.waitFor((m) => m["requestId"] === "legacy-read")).toMatchObject({
      type: "protocol.error",
      code: "agent_feature_required",
    });

    const modernPhone = new MemoryPhone("dev-modern", identity.hostId, psk2);
    await modernPhone.openHandshake();
    await modernPhone.waitFor((m) => m.type === "device.ready");

    modernPhone.send({ type: "device.features", features: [AGENT_EXTENSIONS_FEATURE, DEVICE_FEATURE_OPENCODE] });
    await modernPhone.waitFor((m) => m.type === "device.ready" && Array.isArray(m["deviceFeatures"]) && (m["deviceFeatures"] as string[]).includes(AGENT_EXTENSIONS_FEATURE));

    modernPhone.send({ type: "agent.extensions.read", requestId: "ext-read-1" });
    const rawReadReply = await modernPhone.waitFor((m) => m["requestId"] === "ext-read-1");
    const parsedReadReply = RelayToDeviceMessageSchema.parse(rawReadReply);
    if (parsedReadReply.type !== "agent.extensions.snapshot") throw new Error("unreachable");

    expect(parsedReadReply.snapshot.targets.map((t) => t.target).sort()).toEqual(["claude", "codex", "dsh", "opencode", "pi"]);
    expect(JSON.stringify(rawReadReply)).not.toContain("never-on-wire-123");
    expect(JSON.stringify(rawReadReply)).not.toContain("never-on-wire-456");

    modernPhone.send({
      type: "agent.extensions.mcp.toggle",
      requestId: "toggle-hermes-denied",
      serverId: "team_mcp",
      target: "hermes",
      enabled: false,
      expectedRevision: parsedReadReply.snapshot.revision,
    });
    expect(await modernPhone.waitFor((m) => m["requestId"] === "toggle-hermes-denied")).toMatchObject({
      type: "protocol.error",
      code: "agent_feature_required",
    });

    legacyPhone.drainBuffered();
    modernPhone.send({
      type: "agent.extensions.skill.toggle",
      requestId: "toggle-skill-opencode",
      skillId: "team-item",
      target: "opencode",
      enabled: true,
      expectedRevision: parsedReadReply.snapshot.revision,
    });
    expect(RelayToDeviceMessageSchema.parse(await modernPhone.waitFor((m) => m["requestId"] === "toggle-skill-opencode"))).toMatchObject({
      type: "agent.extensions.result",
      status: "applied",
    });
    expect((await lstat(join(targetPaths.opencode.skillsDir, "team-item"))).isSymbolicLink()).toBe(true);
    expect(legacyPhone.drainBuffered().some((m) => String(m["type"] ?? "").startsWith("agent.extensions."))).toBe(false);
  });
});
