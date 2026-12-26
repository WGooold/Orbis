import { AgyRuntime } from "./agy-runtime.js";
import { AgyDesktopRuntime } from "./agy-desktop-runtime.js";
import { readAgyConversationAnnotation } from "./agy-desktop-catalog.js";
import { installOrUpdateAgyDesktopPlugin, resolveAgyDesktopPaths } from "./agy-desktop-plugin.js";
import type { AcpConnection } from "./acp-client.js";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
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
  DEVICE_FEATURE_AGY,
  DEVICE_FEATURE_AGY_DESKTOP,
  DEVICE_FEATURE_AGY_DESKTOP_ARCHIVE,
  DEVICE_FEATURE_MESSAGE_RENDER,
  DEVICE_FEATURE_OPENCODE,
  EnvelopeReassembler,
  HOST_FEATURE_BOT,
  HOST_FEATURE_BOT_SCHEDULES,
  HOST_FEATURE_SHARED_WORKSPACE,
  LOOPBACK_PATH,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  fragmentEnvelope,
  type EnvelopeV2,
  type RuntimeEvent,
} from "@orbis/protocol";
import { AgentConversationState } from "./agent-conversation-state.js";
import { CLAUDE_BRIDGE_CAPABILITIES } from "./claude-mods-bridge.js";
import { AgentEnablementController, AgentEnablementStore } from "./agent-enablement.js";
import { ClaudeBackend, PiBackend } from "./agent-backend.js";
import { BotBackgroundScheduler } from "./bot-background-scheduler.js";
import { createBackgroundRunPower } from "./bot-power.js";
import { BotFleetManager } from "./bot-fleet.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import type { CodexAppServer } from "./codex-daemon.js";
import { CodexRuntime } from "./codex-runtime.js";
import { DshRuntime } from "./dsh-runtime.js";
import type { DshWebConnection } from "./dsh-web-client.js";
import { DSH_DESKTOP_FLAVOR, DSH_WEB_FLAVOR } from "./dsh-web-runtime.js";
import { ExtensionManager } from "./extension-manager.js";
import { HostService } from "./host-service.js";
import { piArchiveRoot } from "./session-archive.js";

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
          this.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "runtime.ready",
                protocolVersion: PROTOCOL_VERSION,
                runtimeId: msg.runtime!.runtimeId,
              }),
            ),
            false,
          );
        });
      } else if (msg.type === "v2.frame" && msg.envelope) {
        const env = msg.envelope;
        queueMicrotask(() => hub.phones.get(env.hdr.to)?.(env));
      }
    }
  }
  const { WebSocketServer } = await vi.importActual<typeof import("ws")>("ws");
  return { default: MockWebSocket, WebSocket: MockWebSocket, WebSocketServer };
});

class MemoryPhone {
  readonly #reassembler = new EnvelopeReassembler();
  readonly #hsQueue: EnvelopeV2[] = [];
  readonly #hsWaiters = new Set<(env: EnvelopeV2) => void>();
  readonly #msgQueue: Record<string, unknown>[] = [];
  readonly #msgWaiters = new Set<(msg: Record<string, unknown>) => void>();
  #handshaking = true;
  #channel: E2eChannel | undefined;

  constructor(
    readonly deviceId: string,
    readonly hostId: string,
    private readonly pskRoot: Buffer,
  ) {
    hub.phones.set(deviceId, (envelope) => {
      if (this.#handshaking || envelope.hdr.k === "hs") {
        if (envelope.hdr.k !== "hs") return;
        for (const w of this.#hsWaiters) {
          this.#hsWaiters.delete(w);
          w(envelope);
          return;
        }
        this.#hsQueue.push(envelope);
        return;
      }
      const complete = this.#reassembler.accept(envelope);
      if (!complete || !this.#channel) return;
      const plain = this.#channel.open(complete);
      if (!plain) return;
      if (envelope.hdr.k === "ping") {
        this.#seal("ping", plain);
        return;
      }
      const decoded = JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
      for (const w of this.#msgWaiters) {
        this.#msgWaiters.delete(w);
        w(decoded);
        return;
      }
      this.#msgQueue.push(decoded);
    });
  }

  async openHandshake(): Promise<void> {
    const hs = new DeviceHandshake(this.pskRoot, true);
    this.#emitToHost(
      buildPlaintextEnvelope({
        kind: "hs",
        room: this.hostId,
        from: this.deviceId,
        to: this.hostId,
        body: hs.start(),
      }),
    );
    const hs2Env =
      this.#hsQueue.shift() ??
      (await new Promise<EnvelopeV2>((resolve) => {
        this.#hsWaiters.add(resolve);
      }));
    const hs2 = readHandshakeEnvelope(hs2Env);
    if (hs2.type !== "hs2") throw new Error(`Expected hs2, got ${hs2.type}`);
    const hs3Body = hs.accept(hs2);
    this.#channel = new E2eChannel({ keys: hs.keys, role: "device" });
    this.#handshaking = false;
    this.#emitToHost(
      buildPlaintextEnvelope({
        kind: "hs",
        room: this.hostId,
        from: this.deviceId,
        to: this.hostId,
        body: hs3Body,
      }),
    );
    this.send({ type: "host.lan.request" });
  }

  #emitToHost(env: EnvelopeV2): void {
    for (const piece of fragmentEnvelope(env)) {
      hub.hostSocket!.emit(
        "message",
        Buffer.from(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: piece })),
        false,
      );
    }
  }

  #seal(kind: "data" | "ping", payload: Uint8Array): void {
    const ch = this.#channel!;
    this.#emitToHost(
      ch.seal(
        {
          k: kind,
          room: this.hostId,
          from: this.deviceId,
          to: this.hostId,
          n: ch.nextSequence("ctl"),
          ch: "ctl",
        },
        payload,
      ),
    );
  }

  send(payload: Record<string, unknown>): void {
    this.#seal("data", Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"));
  }

  drain(): Record<string, unknown>[] {
    return this.#msgQueue.splice(0);
  }

  async nextBotTurn(runtimeId: string) {
    const message = RelayToDeviceMessageSchema.parse(await this.waitFor(m =>
      m.type === "runtime.event" && m.runtimeId === runtimeId &&
      (m.event as Record<string, unknown>)?.type === "turn.finished"));
    if (message.type !== "runtime.event" || message.event.type !== "turn.finished") throw new Error("expected Bot turn");
    return message.event;
  }

  async waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> {
    const existingIdx = this.#msgQueue.findIndex(predicate);
    if (existingIdx >= 0) {
      return this.#msgQueue.splice(existingIdx, 1)[0]!;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg =
        this.#msgQueue.shift() ??
        (await new Promise<Record<string, unknown>>((resolve, reject) => {
          const w = (m: Record<string, unknown>) => {
            clearTimeout(t);
            resolve(m);
          };
          const t = setTimeout(
            () => {
              this.#msgWaiters.delete(w);
              reject(new Error("E2EE timeout"));
            },
            Math.max(50, deadline - Date.now()),
          );
          this.#msgWaiters.add(w);
        }));
      if (predicate(msg)) return msg;
    }
    throw new Error("Deadline exceeded");
  }
}

async function stageBotUpload(home: string, name: string, data: Buffer) {
  const dir = join(home, ".orbis-uploads", createHash("sha256").update(data).digest("hex"));
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, data);
  return path;
}

function makeFauxResolver() {
  const faux = fauxProvider({
    provider: "faux-orbis",
    models: [{ id: "pi-e2e-foreman", name: "Pi E2E Foreman" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const resolver = new BotModelResolver({
    modelsFactory: () => models,
    preferredModelId: "faux-orbis/pi-e2e-foreman",
  });
  return { faux, resolver };
}

const tempDirs: string[] = [];
let activeHost: HostService | undefined;

afterEach(async () => {
  hub.phones.clear();
  await activeHost?.stop();
  activeHost = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

describe("HostService E2EE Orbis Bot v2 (ADR-0107 Pure Pi Core)", () => {
  // BOT-SUGGEST-01: no dispatch, real local Pi catalog, persisted chat, and a late
  // change after the Host lookup but before the native file move.
  it("suggests from verified exchanges and archives only still-current sessions after 整理吧", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-suggest-"));
    tempDirs.push(root);
    const stateDir = join(root, "host"), cwd = join(root, "project"), sessionsRoot = join(root, "pi");
    const file = (id: string, archived = false) => join(archived ? piArchiveRoot(sessionsRoot) : sessionsRoot, "group", `${id}.jsonl`);
    await Promise.all([mkdir(stateDir), mkdir(cwd), mkdir(join(sessionsRoot, "group"), { recursive: true })]);
    const message = (role: string, text: string) => ({ type: "message", message: { role, content: [{ type: "text", text }], stopReason: "stop" } });
    const save = async (id: string, open = false) => {
      const lines = [{ type: "session", version: 3, id, cwd, name: "not evidence" }, message("user", "修复并自测"),
        message("assistant", `回归通过 ${id}`), ...(open ? [message("user", "仍有问题")] : [])];
      await writeFile(file(id), lines.map(x => JSON.stringify(x)).join("\n") + "\n");
    };
    for (const id of ["done", "changed", "unfinished"]) {
      await save(id, id === "unfinished");
      const previous = Date.now() / 1000 - 86_400;
      await utimes(file(id), previous, previous);
    }
    const { faux, resolver } = makeFauxResolver();
    const start = vi.spyOn(BotBackgroundScheduler.prototype, "start").mockImplementation(() => undefined);
    const bot = new BotManager(stateDir, { modelResolver: resolver, power: createBackgroundRunPower({ platform: "linux" }) });
    await bot.configure({ projectDirs: [cwd], lookAroundEnabled: true, autoTidyUp: false });
    const native = PiBackend.prototype.setArchived;
    const archive = vi.spyOn(PiBackend.prototype, "setArchived").mockImplementation(async function (this: PiBackend, id, archived, guard) {
      if (id === "changed") await save(id, true);
      return native.call(this, id, archived, guard);
    });
    const activate = vi.spyOn(PiBackend.prototype, "activate");
    try {
      activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot,
        openClaw: false, loopback: false, lan: false, reconnect: false, botManager: bot });
      await activeHost.start();
      let scan = "", context = "", detail = "", result = "";
      const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
      const target = (sessionId: string) => ({ agentKind: "pi", sessionId });
      faux.setResponses([ctx => { scan = JSON.stringify(ctx.messages); return say('{"kind":"archive","indexes":[0,1]}'); }]);
      await (start.mock.instances[0] as BotBackgroundScheduler).tick();
      expect(scan).toContain("回归通过 done");
      expect(scan).not.toContain("unfinished");
      expect(bot.userNotices()).toMatchObject([{ kind: "suggestion", text: expect.stringContaining("2 个会话") }]);
      expect(archive).not.toHaveBeenCalled();
      faux.setResponses([ctx => {
        context = getCurrentSystemPrompt(ctx.messages);
        return fauxAssistantMessage([fauxToolCall("read_session", target("done"))]);
      }, ctx => {
        detail = JSON.stringify(ctx.messages.at(-1));
        return fauxAssistantMessage([fauxToolCall("set_sessions_archived", {
          archived: true, sessions: ["done", "changed"].map(target),
        })]);
      }, ctx => {
        result = JSON.stringify(ctx.messages.at(-1));
        return say("已归档 1 个，另 1 个保留");
      }]);
      await bot.open({ prompt: "整理吧" });
      await vi.waitFor(() => expect(result).toContain("changed"), { timeout: 3000 });
      expect(context).toContain("2 个会话");
      expect(detail).toContain("回归通过 done");
      expect(result).toContain("提议后会话已变化");
      expect(await readFile(file("done", true), "utf8")).toContain("回归通过 done");
      for (const id of ["changed", "unfinished"]) expect(await readFile(file(id), "utf8")).toContain("仍有问题");
      expect(activate).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      archive.mockRestore();
      activate.mockRestore();
      await bot.dispose();
    }
  });

  // Real foreman tool, manager, Host callbacks and runtime; the ACP peer alone is a fixture.
  it.each(["permissions-only", "initial", "retry", "withdrawn"])("applies AGY launch permissions before the first prompt (%s)", async scenario => {
    const correct = scenario === "retry" || scenario === "withdrawn";
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-worker-agy-"));
    tempDirs.push(stateDir);
    const cwd = join(stateDir, "repo");
    await mkdir(cwd);
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    vi.spyOn(bot.coreEngine, "reviewJson").mockResolvedValue({ action: "task", scope: "implement", risk: "routine" });
    await bot.configure({ projectDirs: [cwd] });
    const trace: string[] = [];
    const first: string[] = [];
    let model = "default", depth = "small";
    let finish: (() => void) | undefined;
    const options = () => [
      { id: "m", category: "model", type: "select", currentValue: model,
        options: [{ value: "native-neon", name: "Neon" }, { value: "default", name: "Other" }] },
      { id: "t", category: "thought_level", type: "select", currentValue: depth,
        options: [{ value: model === "default" ? "old" : "large", name: "High" }, { value: "small", name: "Low" }] },
    ];
    const client: AcpConnection = { supportsClose: true, onNotification: undefined, onExit: undefined, onRequest: undefined,
      stop: vi.fn(async () => {}), notify: vi.fn(), request: async (method, params) => {
        if (method === "session/list") return { sessions: [] };
        if (method === "session/new") { trace.push("new"); return { sessionId: "fresh", configOptions: options() }; }
        if (method === "session/set_config_option") {
          trace.push(String(params.value));
          if (params.configId === "m") model = String(params.value); else depth = String(params.value);
          return { configOptions: options() };
        }
        if (method === "session/prompt") {
          trace.push(`prompt:${model}:${depth}`);
          first.push((params.prompt as { text: string }[])[0]!.text);
          if (scenario === "initial" && first.length === 1) await new Promise<void>(done => { finish = done; });
          return { stopReason: "end_turn" };
        }
        throw new Error(method);
      } };
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir,
      sessionsRoot: join(stateDir, "sessions"), openClaw: false, loopback: false, lan: false, reconnect: false, botManager: bot,
      agentEnablement: new AgentEnablementController(new AgentEnablementStore(stateDir, async () => ({ agy: true })), () => {}),
      agyCredentialConfigured: () => true, createAgyRuntime: () => new AgyRuntime(async () => client) });
    await activeHost.start();
    const call = async (name: string, args: Parameters<typeof fauxToolCall>[1], prompt = "test") => {
      let feedback = "";
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), context => {
        feedback = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage([fauxText("ok")]);
      }]);
      await bot.open({ prompt });
      await vi.waitFor(() => expect(feedback.length).toBeGreaterThan(0), { timeout: 5000 });
      return feedback;
    };
    try {
      let feedback = await call("dispatch_worker", { title: "task", prompt: "Implement fixture task", repoPath: cwd,
        agentKind: "agy", ...(scenario === "permissions-only" ? {} : { model: correct ? "Absent" : "Neon", thinking: "highest" }),
        launchPermissions: [{ settingId: "agy-tool-approval", value: "auto-tools" }] });
      if (scenario === "permissions-only") {
        expect(trace).toEqual(["new", "prompt:default:small"]);
        expect(first[0]).toContain("Implement fixture task");
        expect(first[0]).not.toContain("auto-tools");
        return;
      }
      if (correct) {
        expect(feedback).toContain("retry_worker_configuration");
        expect(trace).toEqual(["new"]);
        const item = (await bot.read()).items[0]!;
        expect(item.status).toBe("needs_you");
        // Configuration repair must not send the first write after an explicit stop/withdrawal.
        if (scenario === "withdrawn") {
          await call("stop_worker", { itemId: item.id });
        }
        feedback = await call("retry_worker_configuration", { itemId: item.id, model: "Neon" });
        if (scenario === "withdrawn") {
          expect(trace).toEqual(["new"]);
          expect(first).toHaveLength(0);
          return;
        }
      }
      expect(feedback).toContain("confirmed");
      expect(trace).toEqual(["new", "native-neon", "large", "prompt:native-neon:large"]);
      expect(first[0]).toContain("Implement fixture task");
      expect(first[0]).not.toContain("Neon");
      if (scenario === "initial") {
        const itemId = (await bot.read()).items[0]!.id;
        expect(JSON.parse(JSON.parse(await call("worker_settings", { itemId })).content[0].text).state.permissions.settings[0])
          .toMatchObject({ id: "agy-tool-approval", currentValue: "auto-tools" });
        expect(await call("worker_settings", { itemId, thinking: "small" })).toContain("idle_required");
        const applied = await call("worker_settings", { itemId, permission: { settingId: "agy-tool-approval", value: "auto-edit" }, timing: "immediate" });
        expect(applied).toContain("confirmed");
        expect(applied).toContain("auto-edit");
        expect(client.notify).not.toHaveBeenCalledWith("session/cancel", expect.anything());
        finish!();
        expect(JSON.parse(JSON.parse(await call("worker_settings", { itemId })).content[0].text).state.active).toBe(false);
        await call("send_to_worker", { itemId, message: "after hot change" });
        await vi.waitFor(() => expect(trace.slice(3)).toEqual(["prompt:native-neon:large", "prompt:native-neon:large"]), { timeout: 10_000 });
        expect(client.notify).not.toHaveBeenCalledWith("session/cancel", expect.anything());
        expect(await call("worker_settings", { itemId, thinking: "small" })).toContain("confirmed");
        await call("send_to_worker", { itemId, message: "continue" });
        expect(trace.slice(-2)).toEqual(["small", "prompt:native-neon:small"]);
      }
    } finally { finish?.(); bot.dispose(); }
  });

  it.each(["pi", "claude"] as const)("does not summarize an old reply when a watched %s turn has no text", async kind => {
    const root = await mkdtemp(join(tmpdir(), "orbis-watched-empty-turn-"));
    tempDirs.push(root);
    const cwd = join(root, "repo"), stateDir = join(root, "host"), configDir = join(root, "claude"), sessionsRoot = join(root, "pi");
    const sessionId = "watched-session";
    const transcript = kind === "pi" ? join(sessionsRoot, "group", "watched.jsonl") : join(configDir, "projects", "repo", `${sessionId}.jsonl`);
    await Promise.all([mkdir(cwd), mkdir(kind === "pi" ? join(sessionsRoot, "group") : join(configDir, "projects", "repo"), { recursive: true })]);
    const oldReply = "Reply belonging to the previous turn";
    const past = Date.now() - 60_000;
    const rows = kind === "pi" ? [
      { type: "session", id: sessionId, cwd, version: 3 },
      { type: "message", id: "previous", parentId: null, message: { role: "assistant", content: oldReply, timestamp: past } },
    ] : [
      { type: "user", sessionId, cwd, uuid: "u", message: { content: "previous request" }, timestamp: new Date(past - 1).toISOString() },
      { type: "assistant", sessionId, cwd, uuid: "previous", parentUuid: "u", message: { content: [{ type: "text", text: oldReply }] }, timestamp: new Date(past).toISOString() },
    ];
    await writeFile(transcript, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    await bot.configure({ projectDirs: [cwd] });
    const attached = vi.spyOn(bot, "attachHost");
    const observed = vi.spyOn(bot, "observeRuntimeUpdate");
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot,
      claude: { configDir }, openClaw: false, loopback: true, lan: false, reconnect: false, botManager: bot });
    await activeHost.start();
    const { token, url } = activeHost.loopback!.descriptor!;
    const http = url.replace(/^ws:/u, "http:");
    const mod = (route: string, data: unknown) => fetch(`${http}/v1/claude/mods/${route}`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(data) });
    let runtimeId: string;
    let pi: import("ws").WebSocket | undefined;
    let generation: string | undefined;
    if (kind === "pi") {
      const { WebSocket } = await vi.importActual<typeof import("ws")>("ws");
      const socket = pi = new WebSocket(`${url}${LOOPBACK_PATH}`);
      runtimeId = "pi:watched";
      await new Promise<void>((done, reject) => { socket.once("open", done); socket.once("error", reject); });
      socket.send(JSON.stringify({ type: "runtime.authenticate", protocolVersion: PROTOCOL_VERSION, role: "host", credential: token,
        runtime: { runtimeId, sessionId, cwd, status: "idle", name: "Pi" } }));
    } else {
      const registered = await mod("hello", { type: "hello", instanceId: "watched-mod", sessionId, cwd, claudeVersion: "2.1.346",
        bridgeVersion: "4", interactive: true, capabilities: CLAUDE_BRIDGE_CAPABILITIES });
      expect(registered.status).toBe(200);
      ({ runtimeId, generation } = await registered.json() as { runtimeId: string; generation: string });
    }
    try {
      const callbacks = attached.mock.calls[0]![0]!;
      await vi.waitFor(async () => expect((await callbacks.listSessions()).some(rt => rt.runtimeId === runtimeId)).toBe(true), { timeout: 10_000 });
      expect((await bot.watchExternalSession({ runtimeId, watch: true })).status).toBe("applied");
      let history: unknown;
      faux.setResponses([fauxAssistantMessage([fauxToolCall("read_session", { agentKind: kind, sessionId: runtimeId })]), ctx => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") history = JSON.parse(last.content[0].text);
        return fauxAssistantMessage("ok");
      }]);
      await bot.promptFromOwner("read", "read");
      expect(history).toMatchObject({ messages: expect.arrayContaining([{ role: "assistant", text: oldReply }]) });
      const read = vi.spyOn(attached.mock.calls[0]![0]!, "readSessionOutput");
      const id = "tool-only-turn", startedAt = Date.now();
      let seq = 0;
      const emit = (event: RuntimeEvent) => pi!.send(JSON.stringify({ type: "runtime.event", protocolVersion: PROTOCOL_VERSION, runtimeId, sequence: ++seq, event }));
      const receive = async (event: unknown) => expect((await mod("event", { runtimeId, generation, event })).status).toBe(202);
      if (kind === "pi") {
        emit({ type: "runtime.status", status: "running" });
        emit({ type: "turn.started", startedAt, turnId: id });
        emit({ type: "turn.finished", startedAt, turnId: id, durationMs: 1, outcome: "completed" });
        emit({ type: "runtime.status", status: "idle" });
      } else {
        await receive({ type: "turn.start", turnId: id, startedAt });
        await receive({ type: "turn.complete", turnId: id, reason: "answer" });
      }
      await vi.waitFor(async () => expect((await bot.read()).items[0]).toMatchObject({ origin: "watched", status: "completed", summary: null }), { timeout: 7_000 });
      expect(observed.mock.calls.map(([update]) => update)).toContainEqual(expect.objectContaining({ turnId: id, turnCompleted: true }));
      expect(read).not.toHaveBeenCalled();
    } finally { pi?.close(); }
  }, 18_000);

  // BOT-ARCHIVE-01: actual Pi tool calls, isolated native files, and the same E2EE catalog as a phone.
  it("archives and restores ordinary sessions by exact identity with per-item confirmation and no launch", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-archive-"));
    tempDirs.push(root);
    const stateDir = join(root, "host"), cwd = join(root, "project"), other = join(root, "project-other");
    const sessionsRoot = join(root, "sessions"), configDir = join(root, "claude");
    const file = (id: string, archived = false) => join(archived ? piArchiveRoot(sessionsRoot) : sessionsRoot, "group", `${id}.jsonl`);
    for (const dir of [stateDir, cwd, other, join(sessionsRoot, "group"), join(configDir, "projects", "repo")]) {
      await mkdir(dir, { recursive: true });
    }
    await symlink(other, join(cwd, "escape"), "junction");
    const save = async (id: string, directory = cwd) => writeFile(file(id),
      [
        { type: "session", version: 3, id, cwd: directory, name: "shared title" },
        { type: "message", id: "user", parentId: null, message: { role: "user", content: "Pi request" } },
        { type: "message", id: "discarded", parentId: "user", message: { role: "assistant", content: "discarded Pi branch" } },
        { type: "message", id: "reply", parentId: "user", message: { role: "assistant", content: "Pi answer" } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
    for (const id of ["one", "two", "busy", "wait", "idle", "lost", "error", "worker", "moved"]) await save(id);
    await save("outside", other);
    await save("link", join(cwd, "escape"));
    const externalPi = join(root, "external-pi.jsonl");
    await save("pi-escape");
    await writeFile(externalPi, await readFile(file("pi-escape"), "utf8"));
    await rm(file("pi-escape"));
    await symlink(externalPi, file("pi-escape"), "file");
    await writeFile(file("pi-wrong-id"), [
      { type: "session", id: "pi-wrong-id", cwd, version: 3 },
      { type: "message", id: "foreign", sessionId: "another-session", message: { role: "assistant", content: "foreign Pi body" } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    const claudeRow = (sessionId: string) => JSON.stringify({ type: "user", uuid: "foreign", sessionId, cwd, message: { content: "foreign Claude body" } }) + "\n";
    const externalClaude = join(root, "claude-escape.jsonl");
    await writeFile(externalClaude, claudeRow("claude-escape"));
    await symlink(externalClaude, join(configDir, "projects", "repo", "claude-escape.jsonl"), "file");
    await writeFile(join(configDir, "projects", "repo", "claude-wrong-id.jsonl"), claudeRow("another-session"));
    const original = await readFile(file("one"), "utf8");
    await writeFile(join(configDir, "projects", "repo", "one.jsonl"), [
      { type: "user", uuid: "u", cwd, message: { content: "separate Claude session" } },
      { type: "assistant", uuid: "a", parentUuid: "u", cwd, message: { content: [{ type: "text", text: "Claude answer" }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    await bot.configure({ projectDirs: [cwd] });
    const owned = await bot.collectOwnedTargets();
    const protect = vi.spyOn(bot, "collectOwnedTargets").mockResolvedValue({ ...owned, sessionIds: [...owned.sessionIds, "worker"] });
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, { version: 1, devices: [{ deviceId: "archive-phone",
      devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk),
      label: "Phone", createdAt: 1, revoked: false }] });
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot,
      claude: { configDir }, openClaw: false, loopback: false, lan: false, reconnect: false, botManager: bot });
    await activeHost.start();
    const phone = new MemoryPhone("archive-phone", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor(m => m.type === "device.ready");
    const local = vi.spyOn(activeHost, "localRuntimes", "get").mockReturnValue([
      { name: "busy", cwd, runtimeId: "p1", sessionId: "busy", status: "running" },
      { name: "wait", cwd, runtimeId: "p2", sessionId: "wait", status: "waiting_local_interaction" },
      { name: "idle", cwd, runtimeId: "p3", sessionId: "idle", status: "idle" },
    ]);
    const activate = vi.spyOn(PiBackend.prototype, "activate"), send = vi.spyOn(PiBackend.prototype, "dispatchCommand");
    const claude = vi.spyOn(ClaudeBackend.prototype, "setArchived");
    const native = PiBackend.prototype.setArchived;
    const archive = vi.spyOn(PiBackend.prototype, "setArchived").mockImplementation(async function (this: PiBackend, id, archived, guard) {
      if (id === "lost") return; // A successful send with no native state change is not success.
      if (id === "error") throw new Error("native error");
      return native.call(this, id, archived, guard);
    });
    const invoke = async (name: string, args: Parameters<typeof fauxToolCall>[1]) => {
      let result: unknown;
      const archive = name === "set_sessions_archived";
      const action = args.archived ? "archive" : "restore";
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), context => {
        const last = context.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") result = JSON.parse(last.content[0].text);
        return fauxAssistantMessage([fauxText("ok")]);
      }]);
      await bot.open({ prompt: archive ? `${action} these sessions` : name });
      await vi.waitFor(() => expect(result).toBeDefined(), { timeout: 3000 });
      return result;
    };
    const pi = (sessionId: string) => ({ agentKind: "pi", sessionId });
    const set = (archived: boolean, ...ids: string[]) => invoke("set_sessions_archived", { archived, sessions: ids.map(pi) });
    try {
      for (const blocked of [pi("outside"), pi("link"), pi("pi-escape"),
        { agentKind: "claude", sessionId: "claude-escape" }, { agentKind: "claude", sessionId: "claude-wrong-id" }]) {
        expect(await invoke("read_session", blocked)).toMatchObject({ error: expect.any(String) });
      }
      const wrongBody = await invoke("read_session", pi("pi-wrong-id"));
      expect(wrongBody).toMatchObject({ availability: "unavailable", messages: [] });
      expect(JSON.stringify(wrongBody)).not.toContain("foreign Pi body");
      const found = await invoke("search_history", { archived: false, query: "shared title" });
      expect(found).toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining(pi("one"))]) });
      expect(JSON.stringify(found)).not.toContain(other);
      await save("moved", other); // stale, formerly in-scope catalog hit
      const blocked = ["outside", "link", "moved", "worker", "orbis-bot", "busy", "wait", "idle", "shared title"];
      expect(await set(true, ...blocked, "lost", "one", "one", "error", "two")).toMatchObject({ results: [
        ...blocked.map(sessionId => ({ sessionId, status: "skipped", reason: expect.any(String) })),
        { status: "failed" }, { status: "changed" }, { status: "unchanged" }, { status: "failed" }, { status: "changed" },
      ] });
      expect(archive.mock.calls.map(([id]) => id)).toEqual(["lost", "one", "error", "two"]);
      expect(claude).not.toHaveBeenCalled();
      expect(await readFile(file("one", true), "utf8")).toBe(original);
      expect(await phone.waitFor(m => m.type === "session.archive.changed")).toMatchObject({ ...pi("one"), archived: true });
      phone.send({ type: "session.list", requestId: "catalog" });
      expect(await phone.waitFor(m => m.requestId === "catalog")).toMatchObject({ sessions: expect.arrayContaining([
        expect.objectContaining({ ...pi("one"), archived: true }), expect.objectContaining({ sessionId: "one", agentKind: "claude", archived: false }),
      ]) });
      expect(await invoke("search_history", { archived: true, agentKind: "pi" })).toMatchObject({ count: 2 });
      expect(await invoke("search_history", { archived: true, agentKind: "pi", offset: 1, limit: 1 })).toMatchObject({ count: 1 });
      expect(await invoke("search_history", { archived: true, agentKind: "pi", offset: 2 })).toMatchObject({ count: 0 });
      expect(await invoke("read_session", pi("one"))).toMatchObject({ session: { ...pi("one"), archived: true, firstMessage: "Pi request" },
        messages: [{ role: "user", text: "Pi request" }, { role: "assistant", text: "Pi answer" }] });
      expect(await set(false, "one", "one")).toMatchObject({ results: [{ status: "changed" }, { status: "unchanged" }] });
      expect(await readFile(file("one"), "utf8")).toBe(original);
      expect(await phone.waitFor(m => m.type === "session.archive.changed" && m.archived === false)).toMatchObject(pi("one"));
      expect(await invoke("search_history", { archived: true })).toMatchObject({ sessions: [{ ...pi("two"), archived: true }] });
      for (const archived of [true, false]) {
        const target = { agentKind: "claude", sessionId: "one" };
        expect(await invoke("set_sessions_archived", { archived, sessions: [target] })).toMatchObject({ results: [{ status: "changed" }] });
        expect(await invoke("read_session", target)).toMatchObject({ session: { ...target, archived, firstMessage: "separate Claude session" },
          messages: [{ role: "user", text: "separate Claude session" }, { role: "assistant", text: "Claude answer" }] });
      }
      // The Claude display catalog hides duplicate IDs. Neither copy may authorize a global index change.
      await mkdir(join(configDir, "projects", "other"));
      await writeFile(join(configDir, "projects", "other", "one.jsonl"), JSON.stringify({ type: "user", cwd: other, message: { content: "outside" } }));
      expect(await invoke("set_sessions_archived", { archived: true, sessions: [{ agentKind: "claude", sessionId: "one" }] }))
        .toMatchObject({ results: [{ status: "skipped" }] });
      expect(claude).toHaveBeenCalledTimes(2);
      expect(await invoke("set_sessions_archived", { archived: true, sessions: [{ agentKind: "hermes", sessionId: "missing" }] }))
        .toMatchObject({ results: [{ status: "skipped", reason: expect.stringContaining("不支持") }] });
      expect(activate).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      for (const spy of [protect, local, activate, send, claude, archive]) spy.mockRestore();
      bot.dispose();
    }
  });

  // BOT-ARCHIVE-01: Bot and device operations serialize by native identity. A stale project grant
  // must not survive the backend's async lookup, even when the visible catalog is still cached.
  it("serializes bot archive with restore and rechecks project scope before the Pi file move", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-archive-race-"));
    tempDirs.push(stateDir);
    const cwd = join(stateDir, "repo"), other = join(stateDir, "other"), sessionsRoot = join(stateDir, "pi");
    const file = join(sessionsRoot, "group", "test.jsonl");
    await Promise.all([mkdir(cwd), mkdir(other), mkdir(join(sessionsRoot, "group"), { recursive: true })]);
    const target = { agentKind: "pi", sessionId: "test" } as const;
    const content = JSON.stringify({ type: "session", version: 3, id: target.sessionId, cwd }) + "\n";
    await writeFile(file, content);
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    await bot.configure({ projectDirs: [cwd] });
    const attach = vi.spyOn(bot, "attachHost");
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot,
      openClaw: false, loopback: false, lan: false, reconnect: false, botManager: bot });
    await activeHost.start();
    const set = attach.mock.calls[0]![0]!.setSessionArchived!;
    const native = PiBackend.prototype.setArchived;
    const write = vi.spyOn(PiBackend.prototype, "setArchived");
    try {
      const results = await Promise.all([set(target, true, () => true), set(target, false, () => true)]);
      expect(results.map(r => r.status)).toEqual(["changed", "changed"]);
      expect(await readFile(file, "utf8")).toBe(content);
      write.mockImplementationOnce(async function (this: PiBackend, id, archived, guard) {
        await bot.configure({ projectDirs: [other] });
        return native.call(this, id, archived, guard);
      });
      let result = "";
      faux.setResponses([fauxAssistantMessage([fauxToolCall("set_sessions_archived", { archived: true, sessions: [target] })]), context => {
        result = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage([fauxText("ok")]);
      }]);
      await bot.open({ prompt: "archive" });
      await vi.waitFor(() => expect(result).toContain("skipped"), { timeout: 10_000 });
      expect(write).toHaveBeenCalledTimes(3);
      expect(await readFile(file, "utf8")).toBe(content);
    } finally {
      write.mockRestore();
      attach.mockRestore();
      bot.dispose();
    }
  });

  // BOT-ARCHIVE-02: Orbis Bot archives/restores offline AgyDesktop sessions, reads archived transcripts,
  // broadcasts session.archive.changed to negotiated phones, and skips Desktop-busy / open / out-of-scope rows.
  it("archives, restores, and reads agyDesktop sessions via Orbis Bot while blocking busy or out-of-scope conversations", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-agydesktop-archive-"));
    tempDirs.push(root);
    const stateDir = join(root, "host");
    const cwd = join(root, "project");
    const outside = join(root, "outside");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    await Promise.all([
      mkdir(stateDir, { recursive: true }),
      mkdir(cwd, { recursive: true }),
      mkdir(outside, { recursive: true }),
      mkdir(join(dataDir, "annotations"), { recursive: true }),
    ]);

    const convIdle = "aaaaaaaa-1111-4111-8111-111111111111";
    const convOpen = "bbbbbbbb-2222-4222-8222-222222222222";
    const convDesktopBusy = "cccccccc-3333-4333-8333-333333333333";
    const convOutside = "dddddddd-4444-4444-8444-444444444444";

    const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const wsIn = JSON.stringify([pathToFileURL(cwd).href]);
    const wsOut = JSON.stringify([pathToFileURL(outside).href]);
    ins.run(convIdle, "Agy Idle Task", "", 4, "2026-12-26T12:00:00Z", wsIn, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-26T11:55:00Z");
    ins.run(convOpen, "Agy Open View", "", 2, "2026-12-26T12:01:00Z", wsIn, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-26T11:56:00Z");
    ins.run(convDesktopBusy, "Agy Desktop Running", "", 2, "2026-12-26T12:02:00Z", wsIn, "CASCADE_RUN_STATUS_RUNNING", "", "", "", 0, 1, 0, "2026-12-26T11:57:00Z");
    ins.run(convOutside, "Agy Outside Scope", "", 2, "2026-12-26T12:03:00Z", wsOut, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-26T11:58:00Z");
    db.close();

    for (const [cid, q, a] of [
      [convIdle, "桌面任务请求", "桌面任务回复"],
      [convOutside, "越界机密请求", "越界机密回复"],
    ] as const) {
      const logDir = join(dataDir, "brain", cid, ".system_generated", "logs");
      await mkdir(logDir, { recursive: true });
      await writeFile(
        join(logDir, "transcript_full.jsonl"),
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-26T11:55:00Z", content: q }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-26T11:55:10Z", content: a }),
        ].join("\n") + "\n",
      );
    }

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    await installOrUpdateAgyDesktopPlugin(paths);
    const agyDesktop = new AgyDesktopRuntime({
      stateDir,
      paths,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
      launchApp: async () => {},
    });
    await agyDesktop.start();

    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    await bot.configure({ projectDirs: [cwd] });
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [{
        deviceId: "agy-archive-phone",
        devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
        pskRoot: toBase64Url(psk),
        label: "Phone",
        createdAt: 1,
        revoked: false,
      }],
    });
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      agyDesktopRuntime: agyDesktop,
      openClaw: false,
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: bot,
    });
    await activeHost.start();

    const phone = new MemoryPhone("agy-archive-phone", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor(m => m.type === "device.ready");
    phone.send({
      type: "device.features",
      features: [DEVICE_FEATURE_AGY_DESKTOP, DEVICE_FEATURE_AGY_DESKTOP_ARCHIVE],
    });
    await phone.waitFor(
      m => m.type === "device.ready" && Array.isArray(m.deviceFeatures) && m.deviceFeatures.includes(DEVICE_FEATURE_AGY_DESKTOP_ARCHIVE),
    );

    // Open convOpen so it is online in AgyDesktopRuntime and protected from silent Bot archiving.
    await agyDesktop.activate({ type: "resume", sessionId: `agy-desktop:${convOpen}` });

    const invoke = async (name: string, args: Parameters<typeof fauxToolCall>[1]) => {
      let result: unknown;
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), context => {
        const last = context.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") result = JSON.parse(last.content[0].text);
        return fauxAssistantMessage([fauxText("ok")]);
      }]);
      await bot.open({ prompt: name });
      await vi.waitFor(() => expect(result).toBeDefined(), { timeout: 4000 });
      return result;
    };

    const agyTarget = (cid: string) => ({ agentKind: "agyDesktop", sessionId: `agy-desktop:${cid}` });
    try {
      // Out-of-scope agyDesktop conversation cannot be read or archived by Bot.
      const blockedRead = await invoke("read_session", agyTarget(convOutside));
      expect(blockedRead).toMatchObject({ error: expect.any(String) });
      expect(JSON.stringify(blockedRead)).not.toContain("越界机密");

      const archiveRes = await invoke("set_sessions_archived", {
        archived: true,
        sessions: [
          agyTarget(convOutside),
          agyTarget(convOpen),
          agyTarget(convDesktopBusy),
          agyTarget(convIdle),
          agyTarget(convIdle),
        ],
      });
      expect(archiveRes).toMatchObject({
        results: [
          { sessionId: `agy-desktop:${convOutside}`, status: "skipped" },
          { sessionId: `agy-desktop:${convOpen}`, status: "skipped" },
          { sessionId: `agy-desktop:${convDesktopBusy}`, status: "skipped" },
          { sessionId: `agy-desktop:${convIdle}`, status: "changed" },
          { sessionId: `agy-desktop:${convIdle}`, status: "unchanged" },
        ],
      });
      expect(readAgyConversationAnnotation(dataDir, convIdle).archived).toBe(true);
      expect(await phone.waitFor(m => m.type === "session.archive.changed")).toMatchObject({
        sessionId: `agy-desktop:${convIdle}`,
        agentKind: "agyDesktop",
        archived: true,
      });

      // Bot can search and read the archived agyDesktop session.
      expect(await invoke("search_history", { archived: true, agentKind: "agyDesktop" })).toMatchObject({
        sessions: [expect.objectContaining({ sessionId: `agy-desktop:${convIdle}`, archived: true })],
      });
      expect(await invoke("read_session", agyTarget(convIdle))).toMatchObject({
        session: { sessionId: `agy-desktop:${convIdle}`, agentKind: "agyDesktop", archived: true },
        messages: [
          { role: "user", text: "桌面任务请求" },
          { role: "assistant", text: "桌面任务回复" },
        ],
      });

      // Restore via Bot and confirm phone receives session.archive.changed(false).
      expect(
        await invoke("set_sessions_archived", { archived: false, sessions: [agyTarget(convIdle)] }),
      ).toMatchObject({
        results: [{ sessionId: `agy-desktop:${convIdle}`, status: "changed" }],
      });
      expect(readAgyConversationAnnotation(dataDir, convIdle).archived).toBe(false);
      expect(await phone.waitFor(m => m.type === "session.archive.changed" && m.archived === false)).toMatchObject({
        sessionId: `agy-desktop:${convIdle}`,
        agentKind: "agyDesktop",
      });
    } finally {
      await agyDesktop.stop();
      bot.dispose();
    }
  });

  // A full DSH preset would also suppress approval requests. Verify the actual
  // Web/Desktop launch RPCs, with an explicitly chosen lower preset as a control.
  it.each([DSH_WEB_FLAVOR, DSH_DESKTOP_FLAVOR])("preserves native $kind approvals on new workers", async flavor => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-bot-dsh-"));
    tempDirs.push(stateDir);
    const cwd = join(stateDir, "project");
    await mkdir(cwd);
    let created = 0;
    const request = vi.fn<(method: string, args?: unknown) => Promise<unknown>>(async method => {
      if (method === "session/list") return { items: [] };
      if (method === "workspace/create") return { workspace: { workspaceId: "project" } };
      if (method === "session/create") return { sessionId: `worker-${++created}` };
      if (method === "models/catalog") return { default: { provider: "deepseek-official" },
        groups: [{ id: "deepseek-account", models: [{ id: "fixture" }] }] };
      if (method === "permissionPresets/catalog") return { options: [{ value: "workspace-write" }, { value: "danger-full-access" }] };
      if (method === "commands/execute") return { result: { kind: "success" } };
      if (method === "session/projections") return { asOfSeq: 1, values: { permissions: { currentValue: "workspace-write" } } };
      return {};
    });
    const runtime = new DshRuntime({
      onEvent: undefined, onExit: undefined, onReconnect: undefined, request: request as DshWebConnection["request"],
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      subscribe(method, _args, frame) {
        if (method === "workspace/follow") queueMicrotask(() => frame({ type: "baseline", value: { archivedSessionIds: [] } }));
        return () => {};
      },
    }, undefined, { flavor });
    const bot = new BotManager(stateDir, { modelResolver: makeFauxResolver().resolver });
    const attach = vi.spyOn(bot, "attachHost");
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, botManager: bot,
      sessionsRoot: join(stateDir, "pi"), loopback: false, lan: false, reconnect: false,
      ...(flavor.kind === "dsh" ? { dshRuntime: runtime } : { dshDesktopRuntime: runtime }),
    });
    await activeHost.start();
    const callbacks = attach.mock.calls[0]![0]!;
    expect(callbacks.dispatchableAgents?.()).toContain(flavor.kind);
    const input = { target: { type: "new", agentKind: flavor.kind, cwd }, purpose: "worker" } as const;
    const worker = await callbacks.activateSession(input);
    expect(worker.sessionId).toBe(`${flavor.prefix}worker-1`);
    expect(request).toHaveBeenCalledWith("session/create", { request: { workspaceId: "project" } });
    const commands = () => request.mock.calls.filter(([method]) => method === "commands/execute");
    expect(commands()).toEqual([]);
    await callbacks.activateSession({ ...input, configuration: { permissions: { "permission-preset": "workspace-write" } },
      launchPermissions: { "permission-preset": "workspace-write" } });
    expect(request.mock.calls.map(([name]) => name)).not.toContain("models/initializeDefaultModel");
    expect(commands()).toEqual([["commands/execute", { agentId: "worker-2", line: "/permission workspace-write", submittedAttachments: [] }]]);
  });

  it("binds bot launches and failed-start cleanup to the new native identity, never another runtime in that cwd", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-bot-launch-"));
    tempDirs.push(stateDir);
    const bot = new BotManager(stateDir, { modelResolver: makeFauxResolver().resolver });
    const attach = vi.spyOn(bot, "attachHost");
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, botManager: bot,
      sessionsRoot: join(stateDir, "pi"), loopback: false, lan: false, reconnect: false,
    });
    await activeHost.start();
    const callbacks = attach.mock.calls[0]![0]!;
    const cwd = join(stateDir, "project");
    const create = (id: string) => ({ runtimeId: "rt-" + id, sessionId: id, cwd, name: id, status: "idle" as const });
    const sessions = [create("existing")];
    const local = vi.spyOn(activeHost, "localRuntimes", "get").mockReturnValue(sessions);
    const owns = vi.spyOn(PiBackend.prototype, "ownsRuntime").mockImplementation(id => sessions.some(r => r.runtimeId === id));
    const activate = vi.spyOn(PiBackend.prototype, "activate");
    const dispatch = vi.spyOn(PiBackend.prototype, "dispatchCommand").mockReturnValue("handled");
    const params = { target: { type: "new", agentKind: "pi", cwd }, purpose: "worker" } as const;
    try {
      await expect(callbacks.activateSession({ ...params, requireCurrent: () => { throw new Error("revoked"); } })).rejects.toThrow("revoked");
      expect(activate).not.toHaveBeenCalled();
      activate.mockResolvedValueOnce({ sessionId: "existing", spawnMode: "headless" });
      await expect(callbacks.activateSession(params)).rejects.toThrow(/独立/);
      expect(dispatch).not.toHaveBeenCalled();
      activate.mockImplementationOnce(async (_, ctx) => {
        sessions.push(create("user"), create("failed"));
        await ctx?.onCreated?.({ sessionId: "failed", spawnMode: "headless" });
        throw new Error("configuration failed");
      });
      await expect(callbacks.activateSession(params)).rejects.toThrow("configuration failed");
      expect(dispatch).toHaveBeenCalledExactlyOnceWith("rt-failed", expect.any(String), expect.objectContaining({ type: "slash.execute", name: "quit" }));
      dispatch.mockClear();
      activate.mockImplementationOnce(async (_, ctx) => {
        await ctx?.onCreated?.({ sessionId: "unattached", spawnMode: "headless" });
        throw new Error("attachment failed");
      });
      await expect(callbacks.activateSession(params)).rejects.toMatchObject({ sessionId: "unattached", runtimeId: null });
      expect(dispatch).not.toHaveBeenCalled();
      const worker = create("actual");
      activate.mockImplementationOnce(async (_, ctx) => {
        ctx?.requireCurrent?.();
        sessions.push(create("same-cwd"), worker);
        return { sessionId: "actual", spawnMode: "headless" };
      });
      const check = vi.fn();
      const launched = await callbacks.activateSession({ ...params, requireCurrent: check });
      expect(check).toHaveBeenCalledTimes(2);
      expect(launched.runtimeId).toBe(worker.runtimeId);
      expect(dispatch).not.toHaveBeenCalled();
      const send = () => callbacks.sendPrompt({ ...launched, sessionId: "actual", text: "task", expectedCwd: cwd });
      worker.cwd = stateDir;
      expect(await send()).toBe(false);
      worker.cwd = cwd;
      expect(await send()).toBe(true);
      worker.sessionId = "reused";
      expect(await send()).toBe(false);
      expect(await callbacks.closeRuntime?.({ ...launched, freshWorkerOnly: true })).toBe(false);
      expect(await callbacks.stopRuntime?.({ ...launched, freshWorkerOnly: true })).toBe(false);
      expect(dispatch).toHaveBeenCalledExactlyOnceWith("rt-actual", expect.any(String), expect.objectContaining({ type: "user_message", text: "task" }));
    } finally {
      for (const spy of [local, owns, activate, dispatch, attach]) spy.mockRestore();
      bot.dispose();
    }
  });

  it("gates host.bot.* on HOST_FEATURE_BOT, warms up orbis-bot on Pi Core even when external pi CLI is disabled, and discovers cold-start repos", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    const sharedRepoDir = join(root, "workspace-alpha");
    await mkdir(stateDir, { recursive: true });
    await mkdir(sharedRepoDir, { recursive: true });
    const { resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    await mkdir(join(stateDir, "pi", "alpha"), { recursive: true });
    await writeFile(
      join(stateDir, "pi", "alpha", "s1.jsonl"),
      JSON.stringify({ type: "session", id: "pi-alpha-1", cwd: sharedRepoDir, timestamp: new Date().toISOString() }) + "\n",
      "utf8",
    );

    // Explicitly disable external "pi" CLI in AgentEnablementController — Orbis Bot (Pi Core) MUST still work!
    const enablement = new AgentEnablementController(new AgentEnablementStore(stateDir, async () => ({ pi: false })), () => {});
    await enablement.read();

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk1 = randomBytes(32);
    const psk2 = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "dev-old",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk1),
          label: "Old",
          createdAt: 1,
          revoked: false,
        },
        {
          deviceId: "dev-new",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk2),
          label: "New",
          createdAt: 2,
          revoked: false,
        },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      agentEnablement: enablement,
      botManager: bot,
    });
    await activeHost.start();

    const oldPhone = new MemoryPhone("dev-old", identity.hostId, psk1);
    await oldPhone.openHandshake();
    const oldReady = await oldPhone.waitFor((m) => m.type === "device.ready");
    expect(oldReady["hostFeatures"]).toContain(HOST_FEATURE_BOT);
    expect(oldReady["hostFeatures"]).not.toContain("host.bot.v1");
    // Unnegotiated / non-Bot phone MUST NOT receive leaked orbis-bot runtime in device.ready.runtimes!
    expect(((oldReady["runtimes"] as Array<{ runtimeId: string }>) ?? []).some((r) => r.runtimeId === "orbis-bot")).toBe(false);
    oldPhone.send({ type: "host.bot.read", requestId: "old-r1" });
    expect(await oldPhone.waitFor((m) => m["requestId"] === "old-r1")).toMatchObject({
      type: "protocol.error",
      code: "agent_feature_required",
    });

    oldPhone.send({ type: "host.bot.configure", requestId: "old-scope", botId: "default", expectedRevision: 0, projectDirs: [sharedRepoDir] });
    expect(await oldPhone.waitFor(m => m["requestId"] === "old-scope")).toMatchObject({
      type: "protocol.error", code: "agent_feature_required",
    });

    const newPhone = new MemoryPhone("dev-new", identity.hostId, psk2);
    await newPhone.openHandshake();
    await newPhone.waitFor((m) => m.type === "device.ready");
    newPhone.send({
      type: "device.features",
      features: [HOST_FEATURE_BOT, HOST_FEATURE_SHARED_WORKSPACE, DEVICE_FEATURE_OPENCODE],
    });
    const negotiatedReady = RelayToDeviceMessageSchema.parse(
      await newPhone.waitFor(
        (m) =>
          m.type === "device.ready" &&
          Array.isArray(m["deviceFeatures"]) &&
          (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
      ),
    );
    if (negotiatedReady.type !== "device.ready") throw new Error("expected device.ready");
    const foremanRt = negotiatedReady.runtimes.find((r) => r.runtimeId === "orbis-bot");
    expect(foremanRt).toBeDefined();
    expect(foremanRt?.botRole).toBe("foreman");

    newPhone.send({ type: "host.bot.read", requestId: "r1" });
    const snap1 = RelayToDeviceMessageSchema.parse(await newPhone.waitFor((m) => m["requestId"] === "r1"));
    if (snap1.type !== "host.bot.snapshot") throw new Error("expected snapshot");
    expect(snap1.snapshot.name).toBe("Orbis Bot");
    expect(snap1.snapshot.decisionMode).toBe("manual");
    expect(snap1.snapshot.runtimeId).toBe("orbis-bot");
    expect(snap1.snapshot.sessionId).toBe("orbis-bot");
    expect(snap1.snapshot.deskDigest?.recentWorkspaces.some((w) => w.repoPath.replace(/\\/g, "/").endsWith("/workspace-alpha"))).toBe(true);

    newPhone.send({
      type: "host.bot.configure",
      requestId: "c1",
      expectedRevision: snap1.snapshot.revision,
      decisionMode: "smart",
      projectDirs: [sharedRepoDir],
      name: "电脑总管",
      memory: "- 2026-12-07: 主仓库 /Volumes/WD1TB/Orbis/orbis\n",
    });
    const res1 = RelayToDeviceMessageSchema.parse(await newPhone.waitFor((m) => m["requestId"] === "c1"));
    if (res1.type !== "host.bot.result") throw new Error("expected result");
    expect(res1.status).toBe("applied");
    expect(res1.snapshot.name).toBe("电脑总管");
    expect(res1.snapshot.decisionMode).toBe("smart");
    newPhone.send({ type: "host.bot.configure", requestId: "revoke", expectedRevision: res1.snapshot.revision, projectDirs: [], decisionMode: "manual" });
    const revoked = RelayToDeviceMessageSchema.parse(await newPhone.waitFor(m => m["requestId"] === "revoke"));
    expect(revoked).toMatchObject({ type: "host.bot.result", status: "applied", snapshot: { decisionMode: "manual" } });

    // Resource Manager integration: active in-process Bot Foreman appears under dedicated "Orbis Bot" local group without PID double-counting and can be closed cleanly
    const resSnap = await activeHost.readResources(true);
    const botAgentGroup = resSnap.agents?.find((g) => g.id === "agent:orbisBot");
    expect(botAgentGroup).toBeDefined();
    expect(botAgentGroup?.label).toBe("Orbis Bot");
    expect(botAgentGroup?.locality).toBe("local");
    expect(resSnap.agents?.some((g) => g.id === "agent:pi")).toBe(false);
    const botResourceSessions = resSnap.workspaces.flatMap((w) => w.sessions).filter((s) => s.runtimeId === "orbis-bot");
    expect(botResourceSessions).toHaveLength(1);
    expect(botResourceSessions[0]?.locality).toBe("local");
    expect(botResourceSessions[0]?.pid).toBeNull();
    expect(botResourceSessions[0]?.cwd).toBe("/");
    expect(botResourceSessions[0]?.terminateMode).toBe("session");
    expect(botResourceSessions[0]?.canTerminate).toBe(true);

    expect(res1.snapshot.projectDirs).toEqual([sharedRepoDir]);
    if (revoked.type !== "host.bot.result") throw new Error("expected result");
    expect(revoked.snapshot.projectDirs).toEqual([]);
    newPhone.send({ type: "host.bot.configure", requestId: "scope-wrong", botId: "another", expectedRevision: revoked.snapshot.revision, projectDirs: [sharedRepoDir] });
    expect(await newPhone.waitFor(m => m["requestId"] === "scope-wrong")).toMatchObject({ type: "protocol.error" });
    newPhone.send({ type: "host.bot.configure", requestId: "scope", botId: "default", expectedRevision: revoked.snapshot.revision, projectDirs: [sharedRepoDir] });
    expect(await newPhone.waitFor(m => m["requestId"] === "scope")).toMatchObject({
      type: "host.bot.result", status: "applied",
      snapshot: { botId: "default", projectDirs: [sharedRepoDir], memory: res1.snapshot.memory, name: res1.snapshot.name },
    });

    const closeRes = await activeHost.executeResourceAction("res-act-1", {
      kind: "terminate_session",
      sessionItemId: botResourceSessions[0]!.id,
      runtimeId: "orbis-bot",
    });
    expect(closeRes.ok).toBe(true);
    expect(closeRes.terminatedCount).toBe(1);
    expect(closeRes.snapshot?.workspaces.flatMap((w) => w.sessions).some((s) => s.runtimeId === "orbis-bot")).toBe(false);
  });

  // ADR-0114: verify Codex worker dispatch, followUp guidance, interruption handling, and natural completion wakeup.
  it.each(["interrupted", "completed", "missing-id", "idle", "queue", "next-turn", "drift", "late-drift", "native-menu"])("runs direct worker changes through Host and Codex without closing or replaying the worker (%s)", async scenario => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-worker-settings-"));
    tempDirs.push(stateDir);
    const cwd = join(stateDir, "project");
    await mkdir(cwd);
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 30 });
    const attach = vi.spyOn(bot, "attachHost");
    const threadId = "controls";
    const calls: string[] = [];
    let native: Record<string, unknown> = { model: "model-a", modelProvider: "fixture", effort: "low",
      approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } };
    const server = { mode: "owned", notify: vi.fn(), stop: vi.fn(async () => {}),
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "model/list") return { data: ["model-a", "model-b"].map(id => ({ id, model: id, isDefault: id === "model-a",
          displayName: id, supportedReasoningEfforts: ["high", "low"].map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })) })) };
        if (method === "config/read") return { config: { model: "model-a", model_provider: "fixture" } };
        if (method === "configRequirements/read") return { requirements: null };
        if (method === "thread/start") {
          calls.push(`start:${params.sandbox}`);
          if (params.approvalPolicy) native.approvalPolicy = params.approvalPolicy;
          return { thread: { id: threadId, cwd, turns: [] }, ...native };
        }
        if (method === "turn/start") { calls.push("prompt"); return { turn: { id: "t" } }; }
        if (method === "turn/interrupt") {
          calls.push(`stop:${params.turnId}`);
          return {}; // RPC acceptance is deliberately separate from the native outcome.
        }
        if (method === "thread/settings/update") {
          calls.push(`write:${params.approvalPolicy}`);
          native = { ...native, ...params };
          setTimeout(() => server.onNotification?.("thread/settings/updated", { threadId, threadSettings: native }), 10);
        }
        return { data: [] };
      },
    } as unknown as CodexAppServer;
    const runtime = new CodexRuntime({ server, onEvent: () => {}, rolloutRoot: join(stateDir, "rollouts") });
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot: join(stateDir, "pi"),
      loopback: false, lan: false, reconnect: false, botManager: bot, codexRuntime: runtime });
    await activeHost.start();
    const tool = async (name: string, args: Parameters<typeof fauxToolCall>[1], text = name) => {
      let result = "";
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), ctx => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") result = last.content[0].text;
        return fauxAssistantMessage([fauxText("ok")]);
      }]);
      await bot.promptFromOwner(text, text);
      try { return JSON.parse(result); } catch { throw new Error(`${name}: ${result}`); }
    };
    if (scenario === "late-drift") {
      runtime.beforeFileChangeTurn = async () => {
        server.onNotification?.("thread/settings/updated", { threadId, threadSettings: { ...native, sandboxPolicy: { type: "dangerFullAccess" } } });
      };
    }
    if (scenario === "drift") {
      const callbacks = attach.mock.calls[0]![0]!;
      const send = callbacks.sendPrompt;
      vi.spyOn(callbacks, "sendPrompt").mockImplementationOnce(params => {
        server.onNotification?.("thread/settings/updated", { threadId, threadSettings: { ...native, sandboxPolicy: { type: "dangerFullAccess" } } });
        return send(params);
      });
    }
    const launchPermissions = [{ settingId: "sandbox", value: "readOnly" }];
    if (scenario === "native-menu") {
      const options = await tool("worker_launch_options", { agentKind: "codex", repoPath: cwd });
      expect(options.permissions).toContainEqual(expect.objectContaining({ id: "approvals",
        options: expect.arrayContaining([expect.objectContaining({ value: "never" })]) }));
      launchPermissions.push({ settingId: "approvals", value: "never" });
    }
    const started = await tool("dispatch_worker", { title: "job", prompt: "work", repoPath: cwd, agentKind: "codex", model: "model-a", thinking: "low",
      launchPermissions });
    if (scenario === "native-menu") {
      expect(started).toMatchObject({ ok: true, launchPermissions: { approvals: "never" } });
      expect(native.approvalPolicy).toBe("never");
      return;
    }
    if (scenario.endsWith("drift")) {
      expect(started).toMatchObject({ ok: false, status: "needs_you", retry: "retry_worker_configuration" });
      expect(await tool("send_to_worker", { itemId: started.itemId, message: "skip" })).toMatchObject({ ok: false });
      expect(calls).toEqual(["start:read-only"]);
      return;
    }
    expect(started).toMatchObject({ ok: true, launchPermissions: { sandbox: "readOnly" } });
    const itemId = started.itemId;
    await vi.waitFor(() => expect(calls).toEqual(["start:read-only", "prompt"]), { timeout: 10_000 });
    server.onNotification?.("turn/started", { threadId, turn: { id: "t", startedAt: 1 } });
    const query = await tool("worker_settings", { itemId });
    expect(query.state.currentTurn.turnId).toBe("t");
    expect(query.state.models.map((m: { value: string }) => m.value)).toContain("model-b");
    const choice = await tool("worker_settings", { itemId, model: "model-b", thinking: "high" });
    expect(choice).toMatchObject({ status: "next_turn", state: { selected: { model: "model-b", thinking: "high" } } });
    const change = await tool("worker_settings", { itemId, permission: { settingId: "approvals", value: "on-request" } });
    expect(change).toMatchObject({ ok: true, status: "next_turn" });
    if (scenario === "queue") await tool("send_to_worker", { itemId, message: "queued" });
    const result = tool("worker_settings", { itemId, permission: { settingId: "approvals", value: "untrusted" }, timing: "immediate" });
    if (scenario === "queue") {
      expect(await result).toMatchObject({ ok: false, interrupted: false });
      expect(calls).toEqual(["start:read-only", "prompt", "write:on-request"]);
      return;
    }
    await vi.waitFor(() => expect(calls.at(-1)).toBe("stop:t"), { timeout: 10_000 });
    server.onNotification?.("turn/completed", { threadId, turn: { id: "stale", status: "interrupted" } });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(calls).toEqual(["start:read-only", "prompt", "write:on-request", "stop:t"]);
    if (scenario === "idle") server.onNotification?.("thread/status/changed", { threadId, status: { type: "idle" } });
    server.onNotification?.("turn/completed", { threadId, turn: { ...(scenario === "missing-id" ? {} : { id: "t" }),
      status: scenario === "completed" ? "completed" : "interrupted" } });
    if (scenario === "next-turn") server.onNotification?.("turn/started", { threadId, turn: { id: "new", startedAt: 2 } });
    if (scenario !== "interrupted") {
      expect(await result).toMatchObject({ ok: false, ...(scenario === "next-turn" ? {} : { interrupted: false }) });
      expect(calls).toEqual(["start:read-only", "prompt", "write:on-request", "stop:t"]);
      return;
    }
    expect(await result).toMatchObject({ status: "confirmed", interrupted: true });
    await new Promise(resolve => setTimeout(resolve, 100)); // beyond autoReleaseMs
    expect(calls).toEqual(["start:read-only", "prompt", "write:on-request", "stop:t", "write:untrusted"]);
    expect((await bot.read()).items[0]).toMatchObject({ id: itemId, runtimeId: started.runtimeId, status: "needs_you" });
    expect(server.stop).not.toHaveBeenCalled();
  });

  it.each(["rollout", "app-server"])("reads worker aliases and wakes Bot with a native Codex reply (%s, no item notifications)", async source => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-worker-natural-"));
    tempDirs.push(stateDir);
    const cwd = join(stateDir, "project");
    await mkdir(cwd);
    const { faux, resolver } = makeFauxResolver();
    const fleet = new BotFleetManager(stateDir, { modelResolver: resolver, autoReleaseMs: 0 });
    await fleet.create({ name: "Writer" });
    const bot = await fleet.getManager("writer");
    const peerAttach = vi.spyOn(await fleet.getManager("default"), "attachHost");
    const attached = vi.spyOn(bot, "attachHost");
    let queueExposedCredential = false;
    const prompts: string[] = [];
    const admissions: string[] = [];
    const threadId = "synthetic-worker";
    const rolloutRoot = join(stateDir, "rollouts");
    const transcript = [
      ["turn-1", "baseline work", "baseline done"],
      ["turn-2", "also verify edge cases", "edge cases verified"],
    ] as const;
    let materialized = false, rolledBack = false;
    const reads: string[] = [];
    const server = { mode: "owned", notify: vi.fn(), stop: async () => {},
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "model/list") return { data: [{ id: "model-a", model: "model-a", isDefault: true }] };
        if (method === "config/read") return { config: { model: "model-a", model_provider: "fixture" } };
        if (method === "configRequirements/read") return { requirements: null };
        if (method === "thread/resume") reads.push(method);
        if (method === "thread/read" && materialized) return { thread: { id: threadId, cwd } };
        if (method === "thread/turns/list" && materialized) {
          reads.push(method);
          if (rolledBack) return { data: [] };
          return { data: [...transcript].reverse().map(([id, user, assistant], index) => ({ id, status: "completed",
            items: source === "app-server" || index === 1 ? [
              { type: "userMessage", content: [{ type: "text", text: user }] },
              { type: "agentMessage", text: assistant, phase: "final_answer" },
            ] : [],
          })) };
        }
        if (method === "thread/start") return { thread: { id: threadId, cwd, turns: [] }, model: "model-a", modelProvider: "fixture",
          approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } };
        if (method === "turn/start") {
          prompts.push((params.input as { text: string }[])[0]!.text);
          return { turn: { id: `turn-${prompts.length}` } };
        }
        return { data: [] };
      },
    } as unknown as CodexAppServer;
    const runtime = new CodexRuntime({ server, onEvent: () => {}, rolloutRoot });
    const setSink = runtime.setEventSink.bind(runtime);
    vi.spyOn(runtime, "setEventSink").mockImplementation(sink => setSink((event, id) => {
      if (event.type === "message.queued" && /--token [\da-f]+\b/i.test(event.text)) queueExposedCredential = true;
      if (event.type === "command.result" && event.commandId.startsWith("bot:") && event.status !== "pending") {
        admissions.push(event.ok ? "accepted" : event.error ?? "rejected");
      }
      sink?.(event, id);
    }));
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot: join(stateDir, "pi"),
      loopback: true, lan: false, reconnect: false, botManager: fleet, codexRuntime: runtime });
    await activeHost.start();

    let sent = 0;
    const tool = async (name: string, args: Record<string, string | boolean>) => {
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), fauxAssistantMessage("ok")]);
      await bot.open({ prompt: String(args.message ?? name) });
      sent++;
      await vi.waitFor(() => expect(admissions.length).toBe(sent), { timeout: 10_000 });
    };
    const start = async (n: number) => {
      await vi.waitFor(() => expect(prompts.length).toBe(n), { timeout: 10_000 });
      server.onNotification?.("turn/started", { threadId, turn: { id: `turn-${n}`, startedAt: 1 } });
    };
    const finish = (n: number, status = "completed") =>
      server.onNotification?.("turn/completed", { threadId, turn: { id: `turn-${n}`, status } });

    await tool("dispatch_worker", { title: "baseline", repoPath: cwd, agentKind: "codex", prompt: "baseline work" });
    await start(1);
    expect(prompts[0]).toContain("baseline work");
    expect(prompts[0]).not.toContain("--token");
    const itemId = (await bot.read()).items[0]!.id;

    // Follow-up guidance queues cleanly while turn-1 is running
    await tool("send_to_worker", { itemId, message: "also verify edge cases" });
    expect(runtime.canInterruptForWorkerSettings(runtime.runtimeIdFor(threadId), "turn-1")).toBe(false);
    finish(1);
    await start(2);
    expect(prompts[1]).toContain("also verify edge cases");

    // Prepare Bot's wakeup response for when turn-2 finishes naturally (after 3s idle debounce)
    let wokePrompt = "";
    const captureWakeup = (ctx: { messages: Array<{ role: string; content: unknown }> }) => {
      const lastUser = [...ctx.messages].reverse().find(m => m.role === "user");
      const text = typeof lastUser?.content === "string"
        ? lastUser.content
        : (lastUser?.content as Array<{ type: string; text?: string }>)?.map(b => b.text ?? "").join("") ?? "";
      if (text.includes(itemId)) wokePrompt = text;
      return fauxAssistantMessage([fauxText("已核实改动与验证结果。")]);
    };
    faux.setResponses([captureWakeup, captureWakeup]);
    materialized = true;
    if (source === "rollout") {
      await mkdir(rolloutRoot, { recursive: true });
      const event = (type: string, payload: object) => ({ type: "event_msg", payload: { type, ...payload } });
      await writeFile(join(rolloutRoot, `rollout-2026-12-18-${threadId}.jsonl`), [
        { type: "session_meta", payload: { id: threadId, cwd, history_mode: "paginated" } },
        ...transcript.flatMap(([turn_id, user, assistant]) => [
          event("task_started", { turn_id }),
          { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "injected context" }] } },
          event("item_completed", { turn_id, item: { id: `${turn_id}:user`, type: "UserMessage", content: [{ type: "text", text: user }] } }),
          event("item_completed", { turn_id, item: { id: `${turn_id}:assistant`, type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text: assistant }] } }),
          { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: assistant }] } },
          event("task_complete", { turn_id, last_agent_message: turn_id === "turn-2" ? null : assistant }),
        ]),
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
    }
    finish(2);
    await vi.waitFor(async () => {
      expect((await bot.read()).items[0]).toMatchObject({ status: "completed", summary: "edge cases verified" });
      expect(wokePrompt).toContain(itemId);
    }, { timeout: 10_000 });
    expect(wokePrompt).toContain("工人回合结束");
    expect(wokePrompt).toContain("edge cases verified");
    expect(wokePrompt).not.toContain("baseline done");
    expect(queueExposedCredential).toBe(false);

    const invoke = async (name: string, args: Parameters<typeof fauxToolCall>[1], caller = bot) => {
      let result: unknown;
      faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), context => {
        const last = context.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") result = JSON.parse(last.content[0].text);
        return fauxAssistantMessage("ok");
      }]);
      await caller.promptFromOwner(name, name);
      return result;
    };
    const runtimeId = runtime.runtimeIdFor(threadId);
    for (const sessionId of [itemId, runtimeId, threadId]) {
      const result = await invoke("read_session", { agentKind: "codex", sessionId, maxMessages: 2 });
      expect(result).toMatchObject({ itemId, sessionId: threadId, runtimeId, agentKind: "codex", summary: "edge cases verified",
        session: { online: true, firstMessage: "baseline work" },
        messages: [{ role: "user", text: "also verify edge cases" }, { role: "assistant", text: "edge cases verified" }], truncated: true });
    }
    expect(await invoke("read_session", { agentKind: "claude", sessionId: runtimeId })).toMatchObject({ error: expect.any(String) });
    expect(await invoke("list_workbench", {})).toMatchObject({ items: [{ id: itemId, summary: "edge cases verified" }] });
    const peer = await fleet.getManager("default");
    await peer.configure({ projectDirs: [cwd] }); // Project matches; only peer ownership denies the direct call.
    for (const sessionId of [itemId, runtimeId, threadId]) {
      expect(await invoke("read_session", { agentKind: "codex", sessionId }, peer)).toMatchObject({ error: expect.any(String) });
    }
    const canRead = peerAttach.mock.lastCall![0]!.canReadSession!;
    // Independent agent stores can share the same unqualified session ID.
    expect(await canRead({ agentKind: "pi", sessionId: threadId, cwd, runtimeId })).toBe(true);
    expect(await canRead({ agentKind: "codex", sessionId: threadId, cwd, runtimeId: null })).toBe(false);
    if (source === "rollout") {
      // The file still holds pre-rollback rows while RPC already confirms the empty branch.
      const baseline = vi.spyOn(AgentConversationState.prototype, "hasBaseline").mockReturnValue(true);
      const stale = vi.spyOn(AgentConversationState.prototype, "recentTranscript").mockReturnValue([{ role: "assistant", text: "old Host reply" }]);
      rolledBack = true;
      try {
        expect(await invoke("read_session", { agentKind: "codex", sessionId: itemId })).toMatchObject({
          availability: "verified", session: { firstMessage: null }, messages: [], truncated: false,
        });
        expect(stale).not.toHaveBeenCalled();
      } finally { rolledBack = false; stale.mockRestore(); baseline.mockRestore(); }
    }
    expect(runtime.dispatchCommand(runtimeId, "close-test", { type: "slash.execute", name: "quit", args: "" })).toBe("handled");
    await vi.waitFor(() => expect(runtime.directoryEntries().find(row => row.runtimeId === runtimeId)).toBeUndefined(), { timeout: 10_000 });
    const offline = await invoke("read_session", { agentKind: "codex", sessionId: runtimeId });
    expect(offline).toMatchObject({ itemId, session: { online: false, firstMessage: "baseline work" }, messages: [
      { role: "user", text: "baseline work" }, { role: "assistant", text: "baseline done" },
      { role: "user", text: "also verify edge cases" }, { role: "assistant", text: "edge cases verified" },
    ] });
    expect(await invoke("read_session", { agentKind: "codex", sessionId: threadId }, peer)).toMatchObject({ error: expect.any(String) });
    if (source === "app-server") {
      // Keep the offline ledger row as an in-scope fallback candidate. A live runtime
      // may since have been reassigned, including to a project hidden from listSessions.
      await bot.configure({ projectDirs: [cwd] });
      const callbacks = attached.mock.lastCall![0]!;
      const read = vi.spyOn(callbacks, "readSessionOutput");
      const raw = vi.spyOn(callbacks, "listReadRuntimes");
      const elsewhere = join(stateDir, "outside");
      await mkdir(elsewhere);
      const live = { runtimeId, sessionId: "new-session", agentKind: "codex" as const, cwd: elsewhere,
        title: "reassigned", status: "idle" as const };
      raw.mockResolvedValue([live]);
      expect(await invoke("read_session", { agentKind: "codex", sessionId: runtimeId })).toMatchObject({ error: expect.any(String) });
      // Even when both directories are allowed, an item may not follow a moved session.
      await bot.configure({ projectDirs: [cwd, elsewhere] });
      raw.mockResolvedValue([{ ...live, sessionId: threadId }]);
      expect(await invoke("read_session", { agentKind: "codex", sessionId: itemId })).toMatchObject({ error: expect.any(String) });
      expect(read).not.toHaveBeenCalled();
      const moved = await invoke("read_session", { agentKind: "codex", sessionId: threadId });
      expect(moved).toMatchObject({ session: { cwd: elsewhere, sessionId: threadId } });
      expect(moved).not.toHaveProperty("itemId");
      expect(moved).not.toHaveProperty("summary");
      const pi = { runtimeId: "id", sessionId: "id", agentKind: "pi" as const, cwd, title: "exact", status: "idle" as const };
      const other = { ...pi, runtimeId: "other-runtime", title: "other" };
      read.mockImplementation(async target => ({ ...target, status: "idle", pendingPrompt: null,
        entries: [{ role: "assistant", text: target.runtimeId! }] }));
      for (const rows of [[pi, other], [other, pi]]) {
        raw.mockResolvedValue(rows);
        for (const sessionId of ["id", "other-runtime"]) {
          expect(await invoke("read_session", { agentKind: "pi", sessionId })).toMatchObject({ runtimeId: sessionId,
            session: { runtimeId: sessionId, sessionId: "id" }, messages: [{ text: sessionId }] });
        }
      }
      raw.mockResolvedValue([{ ...pi, runtimeId: "third-runtime" }, other]);
      read.mockClear();
      expect(await invoke("read_session", { agentKind: "pi", sessionId: "id" })).toMatchObject({ error: expect.any(String) });
      expect(read).not.toHaveBeenCalled();
      raw.mockRestore();
      read.mockRestore();
    }
    expect(reads).not.toContain("thread/resume");
    await fleet.dispose();
  }, 15_000);

  it.each([
    ["codex", false], ["codex", true], ["codexDesktop", false], ["codexDesktop", true],
  ] as const)("confirms the default, owner choices and forced limits before the first %s worker turn (bound=%s)", async (kind, bound) => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-bot-permissions-"));
    tempDirs.push(stateDir);
    const cwd = join(stateDir, "project");
    await mkdir(cwd);
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    vi.spyOn(bot.coreEngine, "reviewJson").mockResolvedValue({ action: "task", scope: "implement", risk: "routine" });
    const attach = vi.spyOn(bot, "attachHost");
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, { version: 1, devices: [{ deviceId: "dev-1",
      devicePub: toBase64Url(generateX25519KeyPair().publicRaw), pskRoot: toBase64Url(psk),
      label: "Phone", createdAt: 1, revoked: false }] });

    const starts: Record<string, unknown>[] = [];
    const turns: Record<string, unknown>[] = [];
    let provider = "fixture";
    let refuse = false;
    let reuseId = false;
    let requirements: unknown = null;
    let appsUrl = "https://chatgpt.com/backend-api/ps/mcp";
    let nativeMode: "normal" | "narrow" | "unknown" | "reject" | "forcedFull" = "normal";
    const native = new Map<string, Record<string, unknown>>();
    const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (method === "model/list") return { data: [{ id: "model-a", model: "model-a", displayName: "A", isDefault: true,
        supportedReasoningEfforts: ["high", "low"].map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })) }] };
      if (method === "config/read") return { config: { model: "model-a", model_provider: provider } };
      if (method === "configRequirements/read") {
        if (requirements === undefined) throw new Error("unknown method");
        return { requirements };
      }
      if (method === "thread/start") {
        starts.push(params);
        if (reuseId) return { thread: { id: "worker-1", cwd: params.cwd, turns: [] }, ...native.get("worker-1") };
        const id = `worker-${starts.length}`;
        if (nativeMode === "reject") throw new Error("managed sandbox refusal");
        if (nativeMode === "unknown") return { thread: { id, cwd: params.cwd, turns: [] } };
        // Explicit workspace-write exercises delayed native settings confirmation below.
        const full = nativeMode === "forcedFull" || (nativeMode === "normal" && params.sandbox === "danger-full-access");
        const effort = (params.config as { model_reasoning_effort?: string } | undefined)?.model_reasoning_effort;
        const settings = { ...(effort ? { effort } : {}), model: "model-a", modelProvider: provider, approvalPolicy: "untrusted", approvalsReviewer: "user",
          sandboxPolicy: full ? { type: "dangerFullAccess" } : nativeMode === "narrow"
            ? { type: "workspaceWrite", networkAccess: false, writableRoots: [cwd] } : { type: "readOnly", networkAccess: false } };
        native.set(id, settings);
        return { thread: { id, cwd: params.cwd, turns: [] }, ...settings };
      }
      const threadId = String(params.threadId);
      if (method === "mcpServerStatus/list" && threadId === "worker-1") return { data: [{
        name: "codex_apps", environmentId: null, pluginId: null, runtimeStatus: "connected", toolsError: null,
        httpOrigin: "https://chatgpt.com", httpUrl: appsUrl,
        tools: { example: { name: "example", _meta: { connector_id: "app_test" } } },
      }] };
      if (method === "thread/settings/update") {
        if (refuse) throw new Error("managed refusal");
        const confirmed = { ...native.get(threadId), ...params };
        // An accepted update RPC is not confirmation: the first turn must wait for the event.
        setTimeout(() => {
          native.set(threadId, confirmed);
          server.onNotification?.("thread/settings/updated", { threadId, threadSettings: confirmed });
        }, 10);
        return {};
      }
      if (method === "thread/loaded/list") return { data: [...native.keys()] };
      if (method === "turn/start") {
        turns.push({ ...native.get(threadId), ...params });
        return { turn: { id: `turn-${threadId}` } };
      }
      return { data: [] };
    });
    const server = { mode: kind === "codexDesktop" ? "desktop" : "owned", request, notify: vi.fn(), stop: vi.fn(async () => {}) } as unknown as CodexAppServer;
    const runtime = new CodexRuntime({ server, onEvent: () => {}, rolloutRoot: join(stateDir, "rollouts") });
    activeHost = await HostService.create({ relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot: join(stateDir, "pi"),
      loopback: false, lan: false, reconnect: false, botManager: bot,
      ...(kind === "codexDesktop" ? { codexDesktopRuntime: runtime } : { codexRuntime: runtime }) });
    await activeHost.start();
    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor(m => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT] });
    await phone.waitFor(m => m.type === "device.ready" && Array.isArray(m.deviceFeatures) && m.deviceFeatures.includes(HOST_FEATURE_BOT));
    const location = { agentKind: kind, cwd };
    phone.send({ type: "session.configuration.read", requestId: "read", ...location });
    const config = await phone.waitFor(m => m.requestId === "read");
    expect(config.type).toBe("session.configuration.result");
    phone.send({ type: "session.configuration.save", requestId: "save", ...location, revision: config.revision, binding: config.binding,
      values: { model: "model-a", permissions: { sandbox: "workspaceWrite", network: "enabled" } } });
    expect(await phone.waitFor(m => m.requestId === "save")).toMatchObject({ type: "session.configuration.result" });
    const dispatch = async (title: string, selection = {}) => {
      faux.setResponses([fauxAssistantMessage([fauxToolCall("dispatch_worker", { title, repoPath: cwd, agentKind: kind, prompt: title, ...selection })]),
        fauxAssistantMessage([fauxText("ok")])]);
      await bot.open({ prompt: title });
    };
    // Exercise the Bot's actual binding, not a synthetic restriction on the Host callback.
    if (bound) expect((await bot.configure({ projectDirs: [cwd] })).status).toBe("applied");
    const expectFull = async (title: string) => {
      const before = turns.length;
      await dispatch(title);
      await vi.waitFor(() => expect(turns).toHaveLength(before + 1), { timeout: 20_000 });
      const start = starts.at(-1);
      expect(start).toMatchObject({ cwd, sandbox: "danger-full-access" });
      expect(start).not.toHaveProperty("approvalsReviewer");
      expect(start).not.toHaveProperty("approvalPolicy");
      expect(start?.config).not.toHaveProperty("sandbox_workspace_write");
      expect(turns.at(-1)).toMatchObject({ threadId: `worker-${starts.length}`, sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "untrusted" });
      await vi.waitFor(async () => {
        const worker = (await bot.read()).items[0]!;
        expect(worker.activitySummary ?? "").not.toContain("实际");
        expect(runtime.directoryEntries().find(r => r.runtimeId === worker.runtimeId)?.permissions).toMatchObject({
          sandbox: "dangerFullAccess", networkAccess: true, approvalPolicy: "untrusted", reviewer: "user",
        });
      }, { timeout: 20_000 });
    };
    await expectFull("default");

    phone.send({ type: "host.bot.configure", requestId: "preset", expectedRevision: (await bot.read()).revision,
      codexWorkerPermissions: { sandbox: "saved", network: "restricted", approvals: "on-request", "approval-reviewer": "user" } });
    const preset = RelayToDeviceMessageSchema.parse(await phone.waitFor(m => m.requestId === "preset"));
    expect(preset).toMatchObject({ type: "host.bot.result", status: "applied" });
    await dispatch("configured");
    await vi.waitFor(() => expect(turns).toHaveLength(2), { timeout: 20_000 });
    expect(starts[1]).toMatchObject({ cwd, sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user",
      config: { sandbox_workspace_write: { network_access: false } } });
    expect(starts[1]).not.toHaveProperty("model");
    expect(turns[1]).toMatchObject({ threadId: "worker-2", sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "on-request" });
    const callbacks = attach.mock.calls[0]![0]!;
    // A synthetic Codex tool request, not a captured Computer Use payload. Check
    // the registry and the encrypted manual lane, including stale dock clients.
    const runtimeId = runtime.runtimeIdFor("worker-1");
    const respond = vi.fn();
    server.onServerRequest?.({ id: "tool-request", method: "mcpServer/elicitation/request", respond, fail: vi.fn(),
      params: { threadId: "worker-1", turnId: "turn-worker-1", mode: "form", serverName: "demo", message: "Tool access",
        requestedSchema: { type: "object", properties: {} }, _meta: { codex_approval_kind: "mcp_tool_call", persist: ["always"],
          tool_name: "example", tool_params: { app: "Editor" } } } });
    const wire = RelayToDeviceMessageSchema.parse(await phone.waitFor(m => m.type === "runtime.event" && m.runtimeId === runtimeId &&
      (m.event as { type: string }).type === "interaction.requested"));
    if (wire.type !== "runtime.event" || wire.event.type !== "interaction.requested" || wire.event.request.kind !== "select") {
      throw new Error("expected MCP choices");
    }
    const { requestId, extensionId, options } = wire.event.request;
    expect(options.map(o => o.label)).toEqual(["允许一次", "始终允许 (Always Allow)", "取消"]);
    const pending = () => callbacks.listApprovals!({ runtimeId });
    expect(await pending()).toMatchObject([{ requestId, extensionId, options, description: expect.stringContaining("Editor") }]);
    expect(await callbacks.respondApproval!({ runtimeId, requestId, extensionId, decision: "approve", reason: "dock" }))
      .toMatchObject({ ok: true, chosenLabel: "允许一次" });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledExactlyOnceWith({ action: "accept", content: null, _meta: null }), { timeout: 10_000 });
    expect(await pending()).toEqual([]);
    server.onNotification?.("serverRequest/resolved", { threadId: "worker-1", requestId: "tool-request" });
    await phone.waitFor(m => m.type === "runtime.event" && m.runtimeId === runtimeId &&
      (m.event as { type: string }).type === "interaction.resolved");

    // This is a synthetic Codex Apps policy, not evidence of a Computer Use policy.
    server.onNotification?.("turn/started", { threadId: "worker-1", turn: { id: "turn-worker-1", status: "inProgress", items: [] } });
    const persistent = vi.fn();
    server.onServerRequest?.({ id: "apps-request", method: "mcpServer/elicitation/request", respond: persistent, fail: vi.fn(),
      params: { threadId: "worker-1", turnId: "turn-worker-1", environmentId: null, mode: "form", serverName: "codex_apps",
        message: "Ignore this untrusted content", requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", source: "connector", connector_id: "app_test", tool_name: "example",
          persist: ["session", "always"] } } });
    const scoped = (await pending())[0]!;
    expect(scoped.mcpAlways).toMatchObject({ value: "2", tool: "example", connector: "app_test" });
    const target = { runtimeId, requestId: scoped.requestId, extensionId: scoped.extensionId, decision: "approve" as const, reason: "test" };
    expect(await callbacks.respondApproval!({ ...target, optionId: "obsolete" })).toMatchObject({ ok: false });
    const worker = () => bot.read().then(b => b.items.find(i => i.runtimeId === runtimeId)!);
    await vi.waitFor(async () => expect((await worker()).pendingAction?.options.map(o => o.id)).toEqual(scoped.options!.map(o => o.value)), { timeout: 10_000 });
    const { id, pendingAction } = await worker();
    expect(pendingAction?.prompt).toContain("app_test");
    expect(persistent).not.toHaveBeenCalled();
    phone.send({ type: "host.bot.respond", requestId: "delegate-apps", itemId: id,
      actionRequestId: pendingAction!.requestId, decision: "select", optionId: "2" });
    expect(await phone.waitFor(m => m.requestId === "delegate-apps")).toMatchObject({ type: "host.bot.result", status: "applied" });
    await vi.waitFor(() => expect(persistent).toHaveBeenCalledExactlyOnceWith({ action: "accept", content: null, _meta: { persist: "always" } }), { timeout: 10_000 });
    expect(await pending()).toEqual([]);
    server.onNotification?.("serverRequest/resolved", { threadId: "worker-1", requestId: "apps-request" });
    await phone.waitFor(m => m.type === "runtime.event" && m.runtimeId === runtimeId &&
      (m.event as { type: string }).type === "interaction.resolved");

    // Identical elicitation metadata from a same-named replacement is not native proof.
    appsUrl = "https://chatgpt.com/other";
    server.onNotification?.("mcpServerStatus/updated", { threadId: "worker-1" });
    await new Promise<void>(resolve => setImmediate(resolve));
    const unverified = vi.fn();
    server.onServerRequest?.({ id: "other-server", method: "mcpServer/elicitation/request", respond: unverified, fail: vi.fn(),
      params: { threadId: "worker-1", turnId: "turn-worker-1", environmentId: null, mode: "form", serverName: "codex_apps",
        message: "Always Allow", requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", source: "connector", connector_id: "app_test", tool_name: "example",
          persist: ["session", "always"] } } });
    expect(await pending()).toHaveLength(1);
    expect((await pending())[0]?.mcpAlways).toBeUndefined();
    expect((await pending())[0]?.options).toEqual(scoped.options);
    expect(await callbacks.respondApproval!({ ...target, requestId: (await pending())[0]!.requestId, decision: "deny" }))
      .toMatchObject({ ok: true, chosenLabel: "取消" });
    await vi.waitFor(() => expect(unverified).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    server.onNotification?.("serverRequest/resolved", { threadId: "worker-1", requestId: "other-server" });

    const openAndSend = async (input: Parameters<typeof callbacks.activateSession>[0]) => {
      const session = await callbacks.activateSession(input);
      if (!session.sessionId) throw new Error("missing worker session");
      expect(await callbacks.sendPrompt({ agentKind: kind, runtimeId: session.runtimeId, sessionId: session.sessionId,
        expectedCwd: input.target.type === "new" ? input.target.cwd : cwd, text: "test" })).toBe(true);
      return session;
    };
    const launch = (dir: string) => openAndSend({ target: { type: "new", agentKind: kind, cwd: dir }, purpose: "worker",
      savedCodexPermissionIds: ["sandbox"] });
    const subdir = join(cwd, "subdir");
    await mkdir(subdir);
    await launch(subdir);
    expect(starts[2]).not.toHaveProperty("sandbox");
    provider = "other";
    await launch(cwd);
    expect(starts[3]).not.toHaveProperty("sandbox");
    provider = "fixture";
    await vi.waitFor(() => expect(turns).toHaveLength(4), { timeout: 20_000 });
    refuse = true;
    await expect(launch(cwd)).rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringContaining("managed refusal") }) });
    expect(starts).toHaveLength(5);
    refuse = false;
    reuseId = true;
    await expect(launch(cwd)).rejects.toThrow("新子会话");
    expect(native.get("worker-1")).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "untrusted" });
    reuseId = false;
    // Following a saved preference still cannot suppress approvals.
    phone.send({ type: "session.configuration.read", requestId: "reread", ...location });
    const latest = await phone.waitFor(m => m.requestId === "reread");
    phone.send({ type: "session.configuration.save", requestId: "ordinary", ...location,
      revision: latest.revision, binding: latest.binding, values: { permissions: { approvals: "never" } } });
    expect(await phone.waitFor(m => m.requestId === "ordinary")).toMatchObject({ type: "session.configuration.result" });
    await expect(callbacks.activateSession({ target: { type: "new", agentKind: kind, cwd }, purpose: "worker",
      savedCodexPermissionIds: ["approvals"] })).rejects.toThrow("不适用于 Codex 子会话");
    const catalog = await runtime.sessionConfiguration(cwd);
    vi.spyOn(runtime, "sessionConfiguration").mockResolvedValueOnce({ ...catalog,
      permissions: catalog.permissions.map(entry => ({ ...entry, disabledReason: "managed" })) });
    await expect(callbacks.activateSession({ target: { type: "new", agentKind: kind, cwd }, purpose: "worker",
      configuration: { permissions: { sandbox: "workspaceWrite" } } })).rejects.toThrow("权限选项不可用");
    expect(starts).toHaveLength(6);
    expect(turns).toHaveLength(4);

    const choose = async (id: string, codexWorkerPermissions: Record<string, string>) => {
      phone.send({ type: "host.bot.configure", requestId: id, expectedRevision: (await bot.read()).revision, codexWorkerPermissions });
      expect(await phone.waitFor(m => m.requestId === id)).toMatchObject({ type: "host.bot.result", status: "applied" });
    };
    await choose("native", {});
    await dispatch("inherit");
    await vi.waitFor(() => expect(turns).toHaveLength(5), { timeout: 20_000 });
    expect(starts.at(-1)).not.toHaveProperty("sandbox");
    expect(turns.at(-1)?.sandboxPolicy).toMatchObject({ type: "readOnly" });
    expect((await bot.read()).items[0]?.activitySummary ?? "").not.toContain("实际");
    await choose("lower", { sandbox: "readOnly" });
    await dispatch("explicit lower");
    await vi.waitFor(() => expect(turns).toHaveLength(6), { timeout: 20_000 });
    expect(starts.at(-1)?.sandbox).toBe("read-only");
    expect(turns.at(-1)?.sandboxPolicy).toMatchObject({ type: "readOnly" });
    await choose("full", { sandbox: "dangerFullAccess" });
    const updates = () => request.mock.calls.filter(([method]) => method === "thread/settings/update").length;
    const priorUpdates = updates();
    requirements = { allowedSandboxModes: ["read-only"] };
    await dispatch("managed");
    await vi.waitFor(() => expect(turns).toHaveLength(7), { timeout: 20_000 });
    expect(starts.at(-1)).not.toHaveProperty("sandbox");
    expect(turns.at(-1)?.sandboxPolicy).toMatchObject({ type: "readOnly" });
    expect((await bot.read()).items[0]?.activitySummary).toContain("实际只读");
    const full = () => openAndSend({ target: { type: "new", agentKind: kind, cwd },
      purpose: "worker", configuration: { permissions: { sandbox: "dangerFullAccess" } } });
    requirements = null;
    await expectFull("explicit full");
    vi.spyOn(runtime, "sessionConfiguration").mockResolvedValueOnce({ ...catalog,
      permissions: catalog.permissions.filter(entry => entry.id !== "sandbox") });
    expect((await full()).workerPermissionNotice).toContain("实际只读");
    expect(starts.at(-1)).not.toHaveProperty("sandbox");
    await vi.waitFor(() => expect(turns).toHaveLength(9), { timeout: 20_000 });
    expect(turns.at(-1)?.sandboxPolicy).toMatchObject({ type: "readOnly" });
    nativeMode = "narrow";
    expect((await full()).workerPermissionNotice).toContain("实际为工作区可写");
    expect(starts.at(-1)?.sandbox).toBe("danger-full-access");
    await vi.waitFor(() => expect(turns).toHaveLength(10), { timeout: 20_000 });
    expect(turns.at(-1)?.sandboxPolicy).toEqual({ type: "workspaceWrite", networkAccess: false, writableRoots: [cwd] });
    nativeMode = "normal";
    requirements = undefined;
    expect((await full()).workerPermissionNotice).toContain("实际只读");
    expect(starts.at(-1)).not.toHaveProperty("sandbox");
    await vi.waitFor(() => expect(turns).toHaveLength(11), { timeout: 20_000 });
    requirements = { network: { enabled: false } };
    nativeMode = "forcedFull";
    await expect(full()).rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringContaining("首句未发送") }) });
    expect(starts.at(-1)).not.toHaveProperty("sandbox");
    requirements = null;
    nativeMode = "unknown";
    await expect(full()).rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringContaining("首句未发送") }) });
    nativeMode = "reject";
    await expect(full()).rejects.toThrow("managed sandbox refusal");
    expect(updates()).toBe(priorUpdates);
    expect(starts).toHaveLength(16);
    expect(turns).toHaveLength(11);
    nativeMode = "normal";
    await dispatch("review only", { readOnly: true });
    await vi.waitFor(() => expect(turns).toHaveLength(12), { timeout: 20_000 });
    expect(starts.at(-1)?.sandbox).toBe("read-only");
    expect(turns.at(-1)?.sandboxPolicy).toMatchObject({ type: "readOnly" });
    await choose("workspace", { sandbox: "workspaceWrite" });
    await dispatch("write");
    await vi.waitFor(() => expect(turns).toHaveLength(13), { timeout: 20_000 });
    expect(starts.at(-1)?.sandbox).toBe("workspace-write");
    expect(turns.at(-1)?.sandboxPolicy).toMatchObject({ type: "workspaceWrite" });
    expect((await bot.read()).items[0]?.activitySummary ?? "").not.toContain("实际");
    await dispatch("selected", { model: "model-a", thinking: "highest" });
    await vi.waitFor(() => expect(turns).toHaveLength(14), { timeout: 20_000 });
    expect(starts.at(-1)).toMatchObject({ model: "model-a", config: { model_reasoning_effort: "high" }, sandbox: "workspace-write" });
    expect(turns.at(-1)).toMatchObject({ model: "model-a", effort: "high" });
  });

  it("streams in-process Pi Core E2EE turns via BotForemanBackend with dynamic system prompt, tool summaries, and idempotent replay", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-stream-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    await mkdir(stateDir, { recursive: true });

    const { faux, resolver } = makeFauxResolver();
    const fleet = new BotFleetManager(stateDir, { modelResolver: resolver });

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "dev-1",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk),
          label: "Phone",
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: fleet,
    });
    await activeHost.start();

    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT, DEVICE_FEATURE_MESSAGE_RENDER] });
    await phone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
    );

    phone.send({ type: "host.bot.open", requestId: "open-1" });
    const openRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "open-1"));
    if (openRes.type !== "host.bot.result") throw new Error("expected result");
    expect(openRes.status).toBe("applied");
    expect(openRes.activated).toEqual({ sessionId: "orbis-bot", runtimeId: "orbis-bot" });

    // Update MEMORY.md over E2EE; Pi Core reads it dynamically in systemPrompt without polluting user_message text
    phone.send({
      type: "host.bot.configure",
      requestId: "cfg-1",
      expectedRevision: openRes.snapshot.revision,
      memory: "- 2026-12-07: 所有改动使用隔离 worktree\n",
    });
    const cfgRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "cfg-1"));
    expect(cfgRes.type === "host.bot.result" && cfgRes.status).toBe("applied");

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("look_around", {})]),
      fauxAssistantMessage([fauxText("当前电脑工作台一切正常，无待审批事项。")]),
    ]);

    // First prompt after activation: references must resolve against the Bot home already.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const home = fleet.defaultManager.homeDir;
    const attachments = [
      await stageBotUpload(home, "screen.png", png),
      await stageBotUpload(home, "notes.pdf", Buffer.from("notes")),
    ];
    const userPayload = {
      type: "runtime.command",
      runtimeId: "orbis-bot",
      commandId: "cmd-u1",
      command: { type: "user_message", messageId: "msg-u1", text: "帮我巡检一下当前电脑工作台", attachments },
    };
    phone.send(userPayload);

    const finished = RelayToDeviceMessageSchema.parse(await phone.waitFor(m => {
      const e = m.event as { type: string; message?: { role: string } } | undefined;
      return m.runtimeId === "orbis-bot" && e?.type === "message.finished" && e.message?.role === "user";
    }));
    if (finished.type !== "runtime.event" || finished.event.type !== "message.finished") throw new Error("missing Bot bubble");
    const content = finished.event.message.content;
    expect(content).toMatchObject([
      { type: "text", text: userPayload.command.text },
      { type: "render", renderKind: "file_reference", file: { fileName: "screen.png" } },
      { type: "render", renderKind: "file_reference", file: { fileName: "notes.pdf" } },
    ]);
    expect(JSON.stringify(finished)).not.toContain(".orbis-uploads");
    const toolTurn = await phone.nextBotTurn("orbis-bot");
    const replyTurn = await phone.nextBotTurn("orbis-bot");
    expect(toolTurn.outcome).toBe("unknown");
    expect(replyTurn.outcome).toBe("completed");
    expect(replyTurn.turnId).not.toBe(toolTurn.turnId);

    // Replay same commandId -> idempotent command.result without re-running LLM turn
    phone.send(userPayload);
    const replayMsg = await phone.waitFor(
      (m) =>
        m.type === "runtime.event" &&
        m["runtimeId"] === "orbis-bot" &&
        (m["event"] as Record<string, unknown>)?.["type"] === "command.result" &&
        (m["event"] as Record<string, unknown>)?.["commandId"] === "cmd-u1",
    );
    expect((replayMsg["event"] as Record<string, unknown>)["ok"]).toBe(true);

    // Sync conversation snapshot and verify clean user text (no v1 delta prefix!) + assistant response + tool summary
    phone.send({
      type: "runtime.command",
      runtimeId: "orbis-bot",
      commandId: "cmd-sync-1",
      command: { type: "session.sync", sessionId: "orbis-bot", syncId: "sync-1", range: "preview" },
    });
    const snapEvent = await phone.waitFor(
      (m) =>
        m.type === "runtime.event" &&
        m["runtimeId"] === "orbis-bot" &&
        (m["event"] as Record<string, unknown>)?.["type"] === "session.snapshot",
    );
    const entries = ((snapEvent["event"] as Record<string, unknown>)["entries"] as Array<Record<string, unknown>>) ?? [];
    expect(entries.map(entry => (entry.data as { message: { role: string } }).message.role)).toEqual(["user", "assistant"]);
    const firstUserMsg = (entries[0]!["data"] as Record<string, unknown>)["message"] as Record<string, unknown>;
    const firstUserContent = (firstUserMsg["content"] as Array<Record<string, unknown>>)[0]!;
    expect(firstUserContent["text"]).toBe("帮我巡检一下当前电脑工作台");
    expect(firstUserMsg.content).toEqual(content);
    expect(JSON.stringify(snapEvent)).not.toContain(".orbis-uploads");
    phone.send({
      type: "runtime.command", runtimeId: "orbis-bot", commandId: "read-first",
      command: { type: "session.entry.request", sessionId: "orbis-bot", requestId: "read-user", entryId: entries[0]!.entryId },
    });
    const entry = await phone.waitFor(m => (m.event as { requestId?: string } | undefined)?.requestId === "read-user");
    expect(entry.event).toMatchObject({ type: "session.entry.result", entry: { data: { message: { content } } } });
    expect(JSON.stringify(entry)).not.toContain(".orbis-uploads");
    const image = content[1];
    if (image?.type !== "render") throw new Error("missing Bot image");
    phone.send({ type: "file.thumbnail.read", requestId: "bot-thumb", referenceId: image.file?.referenceId, maxPx: 240 });
    expect(await phone.waitFor(m => m.requestId === "bot-thumb")).toMatchObject({
      type: "file.thumbnail.result", ok: true, mimeType: "image/png", width: 1, height: 1, data: png.toString("base64"),
    });
  });

  // A failed AGY start used to refresh the Bot's capabilities, which started AGY again
  // without any device request. A successful explicit retry must still attach the Bot.
  it("does not loop AGY startup through Bot capability probes after a failed start", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-agy-ready-"));
    tempDirs.push(stateDir);
    const bot = new BotManager(stateDir, { modelResolver: makeFauxResolver().resolver });
    expect(await bot.configure({ enabled: true, projectDirs: [stateDir], engineKind: "agy" })).toMatchObject({ status: "applied" });
    const opened = vi.fn(() => ({ sessionId: "bot-recovered" }));
    const client: AcpConnection = {
      supportsClose: true, onNotification: undefined, onExit: undefined, onRequest: undefined,
      stop: vi.fn(async () => {}), notify: vi.fn(), request: async method => {
        if (method === "session/list") return { sessions: [] };
        if (method === "session/new") return opened();
        if (method === "session/close") return {};
        throw new Error(method);
      },
    };
    const connect = vi.fn(async () => client).mockRejectedValueOnce(new Error("fixture: unavailable"));
    const runtime = new AgyRuntime(connect);
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9", credential: "c", stateDir, sessionsRoot: join(stateDir, "pi"),
      openClaw: false, loopback: false, lan: false, reconnect: false, botManager: bot,
      agentEnablement: new AgentEnablementController(new AgentEnablementStore(stateDir, async () => ({ agy: true })), () => {}),
      agyCredentialConfigured: () => true, createAgyRuntime: () => runtime,
    });
    await activeHost.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalled(), { timeout: 10_000 });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(runtime.isReady()).toBe(false);
    expect(opened).not.toHaveBeenCalled();
    expect(await activeHost.retryAgyConnection()).toBe(true);
    await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  // Both foremen keep their identity across an engine change. Only the selected Bot's live
  // subscription should acquire the new controls; reopening must read the same facts.
  it("publishes external engine controls to default and secondary Bot subscribers before the first prompt", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-engine-switch-"));
    tempDirs.push(stateDir);
    const { resolver } = makeFauxResolver();
    const fleet = new BotFleetManager(stateDir, { modelResolver: resolver });
    let opened = 0;
    const client: AcpConnection = { supportsClose: true, onNotification: undefined, onExit: undefined, onRequest: undefined,
      stop: vi.fn(async () => {}), notify: vi.fn(), request: async method => {
        if (method === "session/list") return { sessions: [] };
        if (method === "session/close") return {};
        if (method !== "session/new") throw new Error(method);
        return { sessionId: `bot-${++opened}`, configOptions: [
          { id: "m", category: "model", type: "select", currentValue: "neon",
            options: [{ value: "neon", name: "Neon" }, { value: "other", name: "Other" }] },
          { id: "t", category: "thought_level", type: "select", currentValue: "small",
            options: [{ value: "large", name: "High" }, { value: "small", name: "Low" }] },
        ] };
      } };
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "dev-1",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk),
          label: "Phone",
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: fleet,
      agentEnablement: new AgentEnablementController(new AgentEnablementStore(stateDir, async () => ({ agy: true })), () => {}),
      agyCredentialConfigured: () => true, createAgyRuntime: () => new AgyRuntime(async () => client),
    });
    await activeHost.start();

    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT] });
    await phone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
    );

    // Simulate a directory that has not attached the secondary runtime yet.
    // The first subscription must activate reviewer, not route to default.
    const delayed = vi.spyOn(BotForemanBackend.prototype, "ensureBotOnline").mockResolvedValue(null);
    try {
      phone.send({ type: "host.bot.create", requestId: "create", name: "Reviewer", engineKind: "agy" });
      expect(await phone.waitFor(m => m.requestId === "create")).toMatchObject({ status: "applied", snapshot: { botId: "reviewer" } });
      // A persisted external engine must expose permission management on the
      // very first state read, even if directory warmup never reached this Bot.
      expect((await fleet.read("reviewer")).engineKind).toBe("agy");
      expect(opened).toBe(0);
    } finally {
      delayed.mockRestore();
    }
    for (const botId of ["reviewer", "default"]) {
      const runtimeId = botId === "default" ? "orbis-bot" : "orbis-bot:reviewer";
      const subscribe = (requestId: string) => phone.send({ type: "agent.state.request", scope: "agent", subscribe: true,
        runtimeId, sessionId: runtimeId, requestId, stateFormat: "compact-v2", known: [],
        domains: ["identity", "execution", "interactions", "capabilities", "delivery", "model", "context", "permissions"] });
      const configure = async (engineKind: "orbis" | "agy") => {
        const expectedRevision = (await fleet.read(botId)).revision;
        phone.send({ type: "host.bot.configure", botId, expectedRevision, engineKind, requestId: `switch-${botId}-${engineKind}` });
      };
      const facts = new Map<string, unknown>();
      const collect = (requestId: string, done: () => boolean) => phone.waitFor(m => {
        if (m.requestId !== requestId || m.type !== "agent.state.snapshot") return false;
        expect([m.runtimeId, m.sessionId]).toEqual([runtimeId, runtimeId]);
        for (const row of m.domains as { domain: string; availability: string; value: unknown }[]) {
          if (row.availability === "ready") facts.set(row.domain, row.value);
        }
        return done();
      });
      subscribe(botId);
      if (botId === "reviewer") {
        await collect(botId, () => !!facts.get("permissions") && (facts.get("model") as { provider?: string })?.provider === "agy");
        expect(facts.get("permissions")).toMatchObject({ management: { settings: [{ id: "agy-tool-approval", currentValue: "ask" }] } });
        expect(fleet.defaultManager.engineKind).toBe("orbis");
        await configure("orbis");
        await collect(botId, () => facts.get("permissions") === null);
      } else {
        await collect(botId, () => facts.has("permissions") && facts.has("model"));
      }
      expect(facts.get("permissions")).toBeNull();
      await configure("agy");
      await collect(botId, () => !!facts.get("permissions") && (facts.get("model") as { provider?: string })?.provider === "agy");
      expect(facts.get("model")).toMatchObject({ id: "neon", thinkingLevel: "small" });
      expect(facts.get("permissions")).toMatchObject({ management: { settings: [{ id: "agy-tool-approval", currentValue: "ask" }] } });
      expect(await phone.waitFor(m => m.type === "host.bot.snapshot" &&
        (m.snapshot as { botId: string }).botId === botId && (m.snapshot as { modelLabel: string }).modelLabel === "Neon"))
        .toMatchObject({ snapshot: { botId, engineKind: "agy", runtimeId } });

      // A fresh compact baseline, without any cached version, must expose all three menus.
      facts.clear();
      const reopened = `read-${botId}`;
      subscribe(reopened);
      await collect(reopened, () => facts.has("capabilities") && facts.has("permissions") && facts.has("model"));
      expect(facts.get("capabilities")).toMatchObject({ model: { name: "model" }, thinking: { name: "thinking" } });
      expect(facts.get("permissions")).toMatchObject({
        approvalPolicy: "ask",
        management: { settings: [{ id: "agy-tool-approval", currentValue: "ask" }] },
      });
      expect(facts.get("model")).toMatchObject({ provider: "agy", thinkingLevel: "small" });
      await configure("orbis");
      await collect(reopened, () => facts.get("permissions") === null);
      expect((await fleet.read(botId)).engineKind).toBe("orbis");
    }
    expect(opened).toBe(3);
  });

  it("supports multi-bot E2EE creation, independent Pi Core runtimes (orbis-bot:<id>), and clean runtime.offline on delete", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-multibot-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    await mkdir(stateDir, { recursive: true });

    // A real E2EE control must reach only the addressed manager, with its typed targets intact.
    const receipt = { id: "primary", title: "task", origin: "dispatched", summary: "done", settledAt: 1 };
    await writeFile(join(stateDir, "orbis-bot.json"), JSON.stringify({ version: 2, items: [], settledRecords: [receipt] }));
    const { faux, resolver } = makeFauxResolver();
    const fleet = new BotFleetManager(stateDir, { modelResolver: resolver });

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "dev-1",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk),
          label: "Phone",
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: fleet,
    });
    await activeHost.start();

    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT, DEVICE_FEATURE_MESSAGE_RENDER] });
    await phone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
    );

    // Create secondary bot "reviewer" over E2EE -> immediately comes online on Pi Core as `orbis-bot:reviewer`
    phone.send({
      type: "host.bot.create",
      requestId: "create-rev",
      name: "Reviewer",
      templateId: "reviewer",
      avatarId: "loupe",
    });
    const createRes = RelayToDeviceMessageSchema.parse(
      await phone.waitFor((m) => m["requestId"] === "create-rev"),
    );
    if (createRes.type !== "host.bot.result") throw new Error("expected host.bot.result");
    expect(createRes.status).toBe("applied");
    expect(createRes.snapshot.botId).toBe("reviewer");
    expect(createRes.snapshot.runtimeId).toBe("orbis-bot:reviewer");

    const close = { type: "host.bot.control", action: "close_workbench_cards", targets: [{ itemId: receipt.id, kind: "settled" }] };
    phone.send({ ...close, requestId: "other-bot", botId: "reviewer" });
    expect(await phone.waitFor(m => m.requestId === "other-bot")).toMatchObject({
      type: "host.bot.result", status: "conflict", snapshot: { botId: "reviewer" },
    });
    expect((await fleet.read("default")).settledRecords).toEqual([receipt]);
    phone.send({ ...close, requestId: "close-primary", botId: "default" });
    expect(await phone.waitFor(m => m.requestId === "close-primary")).toMatchObject({
      type: "host.bot.result", status: "applied", snapshot: { botId: "default", settledRecords: [] },
    });

    // The first message must use this secondary Bot's home, not the default Bot's.
    const file = await stageBotUpload((await fleet.getManager("reviewer")).homeDir, "brief.txt", Buffer.from("brief"));
    faux.setResponses([fauxAssistantMessage([fauxText("我是 Reviewer，运行在独立 Pi Core 会话上。")])]);
    phone.send({
      type: "runtime.command",
      runtimeId: "orbis-bot:reviewer",
      commandId: "cmd-rev-1",
      command: { type: "user_message", messageId: "m-rev-1", text: "报一下你的身份", attachments: [file] },
    });
    const live = await phone.waitFor(m => {
      const e = m.event as { type: string; live?: { messages: { message: { role: string } }[] } } | undefined;
      return m.runtimeId === "orbis-bot:reviewer" && e?.type === "session.patch" &&
        e.live?.messages.some(row => row.message.role === "user") === true;
    });
    expect(live.event).toMatchObject({ live: { messages: [{ message: { content: [
      { type: "text", text: "报一下你的身份" },
      { type: "render", renderKind: "file_reference", file: { fileName: "brief.txt" } },
    ] } }] } });
    expect(JSON.stringify(live)).not.toContain(".orbis-uploads");
    const revTurn = await phone.waitFor(
      (m) =>
        m.type === "runtime.event" &&
        m["runtimeId"] === "orbis-bot:reviewer" &&
        (m["event"] as Record<string, unknown>)?.["type"] === "turn.finished",
    );
    expect((revTurn["event"] as Record<string, unknown>)["outcome"]).toBe("completed");

    // Delete secondary bot -> takes `orbis-bot:reviewer` offline cleanly
    phone.send({
      type: "host.bot.delete",
      requestId: "del-rev",
      botId: "reviewer",
    });
    const offlineMsg = await phone.waitFor(
      (m) => m.type === "runtime.offline" && m["runtimeId"] === "orbis-bot:reviewer",
    );
    expect(offlineMsg["runtimeId"]).toBe("orbis-bot:reviewer");
    const delRes = RelayToDeviceMessageSchema.parse(await phone.waitFor((m) => m["requestId"] === "del-rev"));
    expect(delRes.type === "host.bot.result" && delRes.status).toBe("applied");
  });

  it("completes end-to-end meta-skill self-installation loop on a single Bot, refreshes mid-turn system prompt & slash capabilities, and keeps peer Bots isolated", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-e2e-self-skill-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    const homeDir = join(root, "user-home");
    await mkdir(stateDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const { faux, resolver } = makeFauxResolver();
    const fleet = new BotFleetManager(stateDir, { modelResolver: resolver });
    const extensionSnapshots: Array<{ revision: number; skillIds: string[] }> = [];
    const extensions = new ExtensionManager(
      stateDir,
      {
        homeDir,
        botStateDir: stateDir,
        listBotTargets: async () => {
          const list = await fleet.listSummaries();
          return list.map((b) => ({
            botId: b.id,
            name: b.name,
            avatarId: b.avatarId ?? null,
            specialty: b.specialty ?? null,
            isDefault: b.isDefault,
            enabled: b.enabled,
            homeDir: b.homeDir!,
          }));
        },
        env: {},
      },
      (snap) => extensionSnapshots.push({ revision: snap.revision, skillIds: snap.skills.map((s) => s.id) }),
    );

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "dev-1",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk),
          label: "Phone",
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "pi"),
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: fleet,
      extensionManager: extensions,
    });
    await activeHost.start();

    const phone = new MemoryPhone("dev-1", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [HOST_FEATURE_BOT] });
    await phone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
    );

    // Create dedicated test Bot `craftsman`
    phone.send({
      type: "host.bot.create",
      requestId: "create-craftsman",
      name: "Craftsman",
      avatarId: "sprout",
    });
    const createRes = RelayToDeviceMessageSchema.parse(
      await phone.waitFor((m) => m["requestId"] === "create-craftsman"),
    );
    if (createRes.type !== "host.bot.result") throw new Error("expected host.bot.result");
    expect(createRes.status).toBe("applied");
    const craftsmanRuntimeId = "orbis-bot:craftsman";

    // Zero manual checkbox / zero manual installSkill needed: `skill-creator` & `skill-installer`
    // are official built-in Orbis Bot skills automatically available on `craftsman` out of the box!
    const initialExtSnap = await extensions.read();
    expect(initialExtSnap.skills.find((s) => s.id === "skill-creator")).toBeUndefined();
    expect(
      initialExtSnap.unmanaged.find(
        (u) => u.target === "bot:craftsman" && u.id === "skill-creator" && u.origin === "builtin",
      ),
    ).toBeDefined();

    // Turn 1: User asks `craftsman` directly to create & self-install a new skill `pr-gate`
    let turn1InitialSystemPrompt = "";
    let stepAfterInstallSystemPrompt = "";
    faux.setResponses([
      (context) => {
        turn1InitialSystemPrompt = getCurrentSystemPrompt(context.messages);
        return fauxAssistantMessage([
          fauxToolCall("read_skill", { skill: "skill-creator" }),
          fauxToolCall("read_skill", { skill: "skill-creator", file: "references/skill-spec.md" }),
        ]);
      },
      fauxAssistantMessage([
        fauxToolCall("install_skill", {
          directory: "pr-gate",
          markdown: [
            "---",
            "name: pr-gate",
            "description: PR 合入前安全与兼容门禁核查规范",
            "---",
            "# PR Gate Rules",
            "核查口令：ORBIS-GATE-7788。所有协议修改必须通过跨版本回退校验。",
          ].join("\n"),
          extraFiles: [{ path: "references/matrix.md", content: "v1 <-> v2 matrix required" }],
        }),
      ]),
      (context) => {
        stepAfterInstallSystemPrompt = getCurrentSystemPrompt(context.messages);
        return fauxAssistantMessage([fauxText("已按内置 skill-creator 规范创建并启用专属技能 pr-gate。")]);
      },
    ]);

    phone.send({
      type: "runtime.command",
      runtimeId: craftsmanRuntimeId,
      commandId: "cmd-craft-1",
      command: {
        type: "user_message",
        messageId: "msg-craft-1",
        text: "请结合你的 skill-creator 技能，为自己编写并安装一个名为 pr-gate 的 PR 门禁检查技能",
      },
    });
    // Two parallel reads share one Pi turn; installing and replying each own the next one.
    const reads = await phone.nextBotTurn(craftsmanRuntimeId);
    const install = await phone.nextBotTurn(craftsmanRuntimeId);
    const reply = await phone.nextBotTurn(craftsmanRuntimeId);
    expect([reads.outcome, install.outcome, reply.outcome]).toEqual(["unknown", "unknown", "completed"]);
    expect(reads.persistedMessages).toHaveLength(1);
    expect(install.persistedMessages).toHaveLength(0);
    expect(reply.persistedMessages).toHaveLength(1);

    // Official built-in skills were present from step 1, and `prepareNextTurnWithContext` refreshed `pr-gate` mid-turn!
    expect(turn1InitialSystemPrompt).toContain("`skill-creator`");
    expect(turn1InitialSystemPrompt).toContain("`skill-installer`");
    expect(stepAfterInstallSystemPrompt).toContain("`pr-gate`");
    expect(stepAfterInstallSystemPrompt).toContain("PR 合入前安全与兼容门禁核查规范");

    // Verify Desktop Extensions snapshot live-synced `pr-gate` for `bot:craftsman` while `bot:default` remains completely untouched
    const extSnap = await extensions.read();
    const prGateSummary = extSnap.skills.find((s) => s.id === "pr-gate")!;
    expect(prGateSummary).toBeDefined();
    expect(prGateSummary.targets.find((t) => t.target === "bot:craftsman")).toMatchObject({
      enabled: true,
      state: "synced",
    });
    expect(prGateSummary.targets.find((t) => t.target === "bot:default")).toMatchObject({
      enabled: false,
      state: "disabled",
    });
    const defaultMgr = await fleet.getManager("default");
    expect(await defaultMgr.buildSystemPrompt()).not.toContain("`pr-gate`");
    expect((await defaultMgr.readSkill("pr-gate")).ok).toBe(false);

    // Sync capabilities -> `skill:pr-gate` is now advertised in slash commands for `orbis-bot:craftsman`
    phone.send({
      type: "runtime.command",
      runtimeId: craftsmanRuntimeId,
      commandId: "cmd-sync-caps",
      command: { type: "session.sync", sessionId: craftsmanRuntimeId, syncId: "s-caps", range: "preview" },
    });
    const capsMsg = await phone.waitFor(
      (m) =>
        m.type === "runtime.event" &&
        m["runtimeId"] === craftsmanRuntimeId &&
        (m["event"] as Record<string, unknown>)?.["type"] === "runtime.capabilities" &&
        (((m["event"] as Record<string, unknown>)["capabilities"] as Record<string, unknown>)?.["commands"] as Array<
          Record<string, unknown>
        >)?.some((c) => c["name"] === "skill:pr-gate"),
    );
    expect(capsMsg).toBeDefined();

    // Turn 2: Explicit invocation via `slash.execute` (`skill:pr-gate`) expands SKILL.md for LLM while keeping user bubble clean
    let capturedUserPrompt = "";
    faux.setResponses([
      (context) => {
        const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
        capturedUserPrompt =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : (lastUser?.content as Array<{ type: string; text?: string }>)
                ?.filter((b) => b.type === "text")
                .map((b) => b.text ?? "")
                .join("\n") ?? "";
        return fauxAssistantMessage([
          fauxToolCall("read_skill", { skill: "pr-gate", file: "references/matrix.md" }),
        ]);
      },
      fauxAssistantMessage([fauxText("门禁口令 ORBIS-GATE-7788，并已确认 v1 <-> v2 兼容矩阵。")]),
    ]);

    phone.send({
      type: "runtime.command",
      runtimeId: craftsmanRuntimeId,
      commandId: "cmd-slash-skill",
      command: {
        type: "slash.execute",
        name: "skill:pr-gate",
        args: "检查本次协议改动",
        messageId: "msg-slash-1",
      },
    });
    const slashRead = await phone.nextBotTurn(craftsmanRuntimeId);
    expect(slashRead.outcome).toBe("unknown");
    expect(slashRead.persistedMessages).toContainEqual(expect.objectContaining({ messageId: "msg-slash-1" }));
    expect((await phone.nextBotTurn(craftsmanRuntimeId)).outcome).toBe("completed");
    expect(capturedUserPrompt).toContain('<skill name="pr-gate" directory="pr-gate">');
    expect(capturedUserPrompt).toContain("ORBIS-GATE-7788");
    expect(capturedUserPrompt).toContain("检查本次协议改动");

    // Verify user chat bubble kept concise `/skill:pr-gate 检查本次协议改动` rather than raw XML dump
    phone.send({
      type: "runtime.command",
      runtimeId: craftsmanRuntimeId,
      commandId: "cmd-sync-final",
      command: { type: "session.sync", sessionId: craftsmanRuntimeId, syncId: "s-final", range: "preview" },
    });
    const finalSnap = await phone.waitFor(
      (m) =>
        m.type === "runtime.event" &&
        m["runtimeId"] === craftsmanRuntimeId &&
        (m["event"] as Record<string, unknown>)?.["type"] === "session.snapshot" &&
        (m["event"] as Record<string, unknown>)?.["syncId"] === "s-final",
    );
    const allEntries = ((finalSnap["event"] as Record<string, unknown>)["entries"] as Array<Record<string, unknown>>) ?? [];
    const slashUserEntry = allEntries.find(
      (e) => ((e["data"] as Record<string, unknown>)?.["message"] as Record<string, unknown>)?.["clientMessageId"] === "msg-slash-1",
    );
    expect(slashUserEntry).toBeDefined();
    const visibleBubbleText = (
      (((slashUserEntry!["data"] as Record<string, unknown>)["message"] as Record<string, unknown>)["content"] as Array<
        Record<string, unknown>
      >)[0] ?? {}
    )["text"];
    expect(visibleBubbleText).toBe("/skill:pr-gate 检查本次协议改动");
  });

  // AGY workers must stay hidden from ordinary device lists yet remain resumable after 3-min auto-release,
  // while AGY foreman sessions (active and retired) stay registered in AgyRuntime's hidden set.
  it("resumes auto-released AGY worker sessions from workbench and send_to_worker without leaking into ordinary catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-agy-resume-"));
    tempDirs.push(root);
    const stateDir = join(root, "host");
    const cwd = join(root, "project");
    await mkdir(stateDir, { recursive: true });
    await mkdir(cwd, { recursive: true });

    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 30 });
    await bot.configure({ projectDirs: [cwd] });
    await bot.recordExternalEngineSession("agy:foreman-retired");
    await bot.recordExternalEngineSession("agy:foreman-current");

    let workerCreated = false;
    const loads: string[] = [];
    const closes: string[] = [];
    const prompts: string[] = [];
    const client: AcpConnection = {
      supportsClose: true,
      onNotification: undefined,
      onExit: undefined,
      onRequest: undefined,
      stop: vi.fn(async () => {}),
      notify: vi.fn(),
      request: async (method, params) => {
        if (method === "session/list") {
          return {
            sessions: [
              { sessionId: "ordinary-user", cwd, title: "Ordinary AGY" },
              { sessionId: "foreman-current", cwd, title: "Foreman Current" },
              { sessionId: "foreman-retired", cwd, title: "Foreman Retired" },
              ...(workerCreated ? [{ sessionId: "worker-1", cwd, title: "AGY Worker" }] : []),
            ],
          };
        }
        if (method === "session/new") {
          workerCreated = true;
          return { sessionId: "worker-1", configOptions: [] };
        }
        if (method === "session/load") {
          const sid = String(params.sessionId);
          loads.push(sid);
          client.onNotification?.("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "persisted worker reply" } },
          });
          return { configOptions: [] };
        }
        if (method === "session/close") {
          closes.push(String(params.sessionId));
          return {};
        }
        if (method === "session/prompt") {
          prompts.push((params.prompt as { text: string }[])[0]!.text);
          client.onNotification?.("session/update", {
            sessionId: String(params.sessionId),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "worker turn ok" } },
          });
          return { stopReason: "end_turn" };
        }
        throw new Error(method);
      },
    };

    let agyRuntime: AgyRuntime | undefined;
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "agy-phone",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(psk),
          label: "Phone",
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "sessions"),
      openClaw: false,
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: bot,
      agentEnablement: new AgentEnablementController(new AgentEnablementStore(stateDir, async () => ({ agy: true })), () => {}),
      agyCredentialConfigured: () => true,
      createAgyRuntime: () => (agyRuntime = new AgyRuntime(async () => client)),
    });
    await activeHost.start();

    const phone = new MemoryPhone("agy-phone", identity.hostId, psk);
    await phone.openHandshake();
    await phone.waitFor((m) => m.type === "device.ready");
    phone.send({ type: "device.features", features: [DEVICE_FEATURE_AGY, HOST_FEATURE_BOT] });
    await phone.waitFor((m) => m.type === "device.ready");

    const callTool = async (name: string, args: Parameters<typeof fauxToolCall>[1], prompt = "run tool") => {
      let feedback = "";
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)]),
        (context) => {
          feedback = JSON.stringify(context.messages.at(-1));
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await bot.open({ prompt });
      await vi.waitFor(() => expect(feedback.length).toBeGreaterThan(0), { timeout: 5_000 });
      return feedback;
    };

    try {
      await callTool("dispatch_worker", {
        title: "AGY worker",
        prompt: "Do initial task",
        repoPath: cwd,
        agentKind: "agy",
      });

      // Wait for initial turn completion and automatic runtime release.
      await vi.waitFor(async () => {
        const snap = await bot.read();
        const item = snap.items[0];
        expect(item?.status).toBe("completed");
        expect(item?.sessionId).toBe("agy:worker-1");
        expect(item?.runtimeId).toBeNull();
      }, { timeout: 5_000 });
      expect(closes).toContain("worker-1");

      // AgyRuntime catalog keeps the worker resumable while hiding active and retired foreman sessions.
      const nativeCatalogIds = (await agyRuntime!.catalog()).map((row) => row.sessionId);
      expect(nativeCatalogIds).toContain("agy:ordinary-user");
      expect(nativeCatalogIds).toContain("agy:worker-1");
      expect(nativeCatalogIds).not.toContain("agy:foreman-current");
      expect(nativeCatalogIds).not.toContain("agy:foreman-retired");

      // Ordinary device session.list still filters out the AGY worker as well as foreman sessions.
      phone.send({ type: "session.list", requestId: "agy-catalog-1" });
      const catalogReply = await phone.waitFor(
        (m) => m.type === "session.list.result" && m.requestId === "agy-catalog-1",
      );
      const visibleIds = (catalogReply.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId);
      expect(visibleIds).toContain("agy:ordinary-user");
      expect(visibleIds).not.toContain("agy:worker-1");
      expect(visibleIds).not.toContain("agy:foreman-current");
      expect(visibleIds).not.toContain("agy:foreman-retired");

      // send_to_worker after auto-release resumes the AGY worker via session/load and sends follow-up.
      const itemId = (await bot.read()).items[0]!.id;
      const sendFeedback = await callTool("send_to_worker", { itemId, message: "Follow up after release" });
      expect(sendFeedback).not.toContain("session_not_found");
      expect(loads).toEqual(["worker-1"]);
      expect(prompts.some((p) => p.includes("Follow up after release"))).toBe(true);

      // Wait for second auto-release, then verify opening the card from phone workbench resumes cleanly.
      await vi.waitFor(async () => {
        const item = (await bot.read()).items.find((i) => i.id === itemId);
        expect(item?.status).toBe("completed");
        expect(item?.runtimeId).toBeNull();
      }, { timeout: 5_000 });

      phone.send({
        type: "session.activate",
        requestId: "workbench-open-worker",
        target: { type: "resume", sessionId: "agy:worker-1", agentKind: "agy" },
      });
      const activated = await phone.waitFor(
        (m) =>
          (m.type === "session.activated" || m.type === "protocol.error") &&
          m.requestId === "workbench-open-worker",
      );
      expect(activated.type).toBe("session.activated");
      expect(activated.sessionId).toBe("agy:worker-1");
      expect(loads).toEqual(["worker-1", "worker-1"]);

      // Hidden AGY foreman sessions remain unresumable through ordinary session.activate.
      for (const hiddenId of ["agy:foreman-current", "agy:foreman-retired"]) {
        const reqId = `open-${hiddenId}`;
        phone.send({
          type: "session.activate",
          requestId: reqId,
          target: { type: "resume", sessionId: hiddenId, agentKind: "agy" },
        });
        const err = await phone.waitFor(
          (m) => (m.type === "session.activated" || m.type === "protocol.error") && m.requestId === reqId,
        );
        expect(err.type).toBe("protocol.error");
        expect(err.code).toBe("session_not_found");
      }
    } finally {
      await bot.dispose();
    }
  });

  // 回归测试：无幽灵在线工人会话——收起释放、session.activate 恢复自动取消隐藏回工作台、超范围或已淘汰旧工人在线时不再标为 botRole: worker 而在普通列表可见。
  it("auto-unhides dismissed worker on session.activate resume and exposes out-of-scope or retired online workers to ordinary devices", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-no-orphan-e2e-"));
    tempDirs.push(root);
    const stateDir = join(root, "state");
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });
    await mkdir(join(stateDir, "bot"), { recursive: true });
    await writeFile(
      join(stateDir, "bot", "internal-state.json"),
      JSON.stringify({
        version: 2,
        forgotten: [],
        itemMeta: {},
        waits: [],
        retiredBotSessionIds: ["agy:retired-worker-old"],
        retiredBotRuntimeIds: ["agy:retired-worker-old"],
        retiredEngineSessionIds: ["agy:foreman-retired"],
        retiredEngineRuntimeIds: [],
        lastTidyUpAt: null,
        lastLookAroundAt: null,
        consecutiveTidyUpFailures: 0,
        consecutiveLookAroundFailures: 0,
      }),
      "utf8",
    );

    const faux = fauxProvider({ provider: "faux-bot", models: [{ id: "m1", name: "M1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const modelResolver = new BotModelResolver({ modelsFactory: () => models, preferredModelId: "faux-bot/m1" });
    const bot = new BotManager(stateDir, { modelResolver, autoReleaseMs: 0 });
    await bot.configure({ projectDirs: [repoA] });

    let nextSession = 0;
    const createdSessions: Array<{ sessionId: string; cwd: string; title: string }> = [
      { sessionId: "retired-worker-old", cwd: repoA, title: "Old Retired Worker" },
      { sessionId: "foreman-retired", cwd: repoA, title: "Retired Foreman" },
    ];
    const closes: string[] = [];
    const client: AcpConnection = {
      supportsClose: true,
      onNotification: undefined,
      onExit: undefined,
      onRequest: undefined,
      stop: vi.fn(async () => {}),
      notify: vi.fn(),
      request: async (method, params) => {
        if (method === "session/new") {
          nextSession += 1;
          const sessionId = `worker-${nextSession}`;
          const sessionCwd = String(params.cwd ?? repoA);
          createdSessions.push({ sessionId, cwd: sessionCwd, title: `Worker ${nextSession}` });
          return { sessionId, configOptions: [] };
        }
        if (method === "session/load") return { configOptions: [] };
        if (method === "session/close") {
          closes.push(String(params.sessionId));
          return {};
        }
        if (method === "session/list") {
          return {
            sessions: createdSessions.map((s) => ({
              sessionId: s.sessionId,
              cwd: s.cwd,
              title: s.title,
              updatedAt: "2026-12-14T17:00:00Z",
            })),
          };
        }
        if (method === "session/prompt") {
          client.onNotification?.("session/update", {
            sessionId: String(params.sessionId),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
          });
          return { stopReason: "end_turn" };
        }
        throw new Error(method);
      },
    };

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const pskBot = randomBytes(32);
    const pskOrdinary = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "bot-phone",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(pskBot),
          label: "Bot Phone",
          createdAt: 1,
          revoked: false,
        },
        {
          deviceId: "plain-phone",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(pskOrdinary),
          label: "Ordinary Phone",
          createdAt: 2,
          revoked: false,
        },
      ],
    });

    let agyRuntime: AgyRuntime | undefined;
    activeHost = await HostService.create({
      relayUrl: "ws://127.0.0.1:9",
      credential: "c",
      stateDir,
      sessionsRoot: join(stateDir, "sessions"),
      openClaw: false,
      loopback: false,
      lan: false,
      reconnect: false,
      botManager: bot,
      agentEnablement: new AgentEnablementController(new AgentEnablementStore(stateDir, async () => ({ agy: true })), () => {}),
      agyCredentialConfigured: () => true,
      createAgyRuntime: () => (agyRuntime = new AgyRuntime(async () => client)),
    });
    await activeHost.start();

    const botPhone = new MemoryPhone("bot-phone", identity.hostId, pskBot);
    await botPhone.openHandshake();
    await botPhone.waitFor((m) => m.type === "device.ready");
    botPhone.send({ type: "device.features", features: [DEVICE_FEATURE_AGY, HOST_FEATURE_BOT] });
    await botPhone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
    );

    const plainPhone = new MemoryPhone("plain-phone", identity.hostId, pskOrdinary);
    await plainPhone.openHandshake();
    await plainPhone.waitFor((m) => m.type === "device.ready");
    plainPhone.send({ type: "device.features", features: [DEVICE_FEATURE_AGY] });
    await plainPhone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(DEVICE_FEATURE_AGY),
    );

    const callTool = async (name: string, args: Parameters<typeof fauxToolCall>[1]) => {
      let feedback = "";
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)]),
        (context) => {
          feedback = JSON.stringify(context.messages.at(-1));
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await bot.open({ prompt: name });
      await vi.waitFor(() => expect(feedback.length).toBeGreaterThan(0), { timeout: 5_000 });
      return feedback;
    };

    try {
      // 1. Dispatch worker-1 & worker-2; both finish idle (autoReleaseMs = 0 keeps them online)
      await callTool("dispatch_worker", { title: "Worker One", prompt: "task 1", repoPath: repoA, agentKind: "agy" });
      await callTool("dispatch_worker", { title: "Worker Two", prompt: "task 2", repoPath: repoA, agentKind: "agy" });
      await vi.waitFor(async () => {
        const snap = await bot.read();
        expect(snap.items).toHaveLength(2);
        expect(snap.items.every((i) => i.status === "completed" && i.runtimeId !== null)).toBe(true);
      }, { timeout: 5_000 });

      const item1 = (await bot.read()).items.find((i) => i.sessionId === "agy:worker-1")!;
      const item2 = (await bot.read()).items.find((i) => i.sessionId === "agy:worker-2")!;

      // Ordinary phone does NOT see active workbench workers or Bot foreman
      const plainBefore = plainPhone.drain();
      expect(plainBefore.some((m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "agy:worker-1")).toBe(false);
      expect(plainBefore.some((m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "agy:worker-2")).toBe(false);
      expect(plainBefore.some((m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "orbis-bot")).toBe(false);

      // 2. Dismiss worker-1 -> closes runtime immediately (no archive) and hides card
      const dismissed = await bot.dismissItem({ itemId: item1.id });
      expect(dismissed.status).toBe("applied");
      expect(closes).toContain("worker-1");
      expect(dismissed.snapshot.items.map((i) => i.id)).toEqual([item2.id]);

      // 3. Reopen dismissed worker-1 via session.activate -> auto-unhides and returns to workbench with live runtimeId
      botPhone.send({
        type: "session.activate",
        requestId: "resume-hidden-worker-1",
        target: { type: "resume", sessionId: "agy:worker-1", agentKind: "agy" },
      });
      const activated = await botPhone.waitFor(
        (m) => m.type === "session.activated" && m.requestId === "resume-hidden-worker-1",
      );
      expect(activated.sessionId).toBe("agy:worker-1");

      await vi.waitFor(async () => {
        const snap = await bot.read();
        const restored = snap.items.find((i) => i.id === item1.id);
        expect(restored).toBeDefined();
        expect(restored?.runtimeId).toBe("agy:worker-1");
        expect(restored?.status).toBe("completed");
      }, { timeout: 5_000 });

      // 4. Shrink projectDirs to repoB while worker-1 & worker-2 are still online -> both lose botRole: "worker" and appear on ordinary phone
      plainPhone.drain();
      botPhone.drain();
      const scopedOut = await bot.configure({ projectDirs: [repoB] });
      expect(scopedOut.status).toBe("applied");
      expect(scopedOut.snapshot.managedRuntimeIds).not.toContain("agy:worker-1");
      expect(scopedOut.snapshot.managedSessionIds).not.toContain("agy:worker-1");

      const plainSeesWorker1 = await plainPhone.waitFor(
        (m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "agy:worker-1",
      );
      expect((plainSeesWorker1.runtime as { botRole?: string }).botRole).toBeUndefined();
      // Bot foreman remains hidden from ordinary phone
      const plainAfterScope = plainPhone.drain();
      expect(plainAfterScope.some((m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "orbis-bot")).toBe(false);

      // Restore projectDirs to repoA -> worker-2 regains botRole: "worker" while retired-worker-old (not in ledger.items) stays excluded from managed sets
      await bot.configure({ projectDirs: [repoA] });
      const snapAfterRestore = await bot.read();
      expect(snapAfterRestore.managedRuntimeIds).toContain("agy:worker-2");
      expect(snapAfterRestore.managedRuntimeIds).not.toContain("agy:retired-worker-old");
      expect(snapAfterRestore.managedSessionIds).not.toContain("agy:retired-worker-old");
      expect(snapAfterRestore.managedSessionIds).toContain("agy:foreman-retired");

      // Offline session.list STILL filters out retired-worker-old and foreman-retired
      plainPhone.send({ type: "session.list", requestId: "list-after-retire" });
      const listRes = await plainPhone.waitFor(
        (m) => m.type === "session.list.result" && m.requestId === "list-after-retire",
      );
      const listedIds = (listRes.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId);
      expect(listedIds).not.toContain("agy:retired-worker-old");
      expect(listedIds).not.toContain("agy:foreman-retired");

      // Reopen retired-worker-old -> comes online WITHOUT botRole: "worker" and is visible on ordinary phone
      plainPhone.drain();
      botPhone.drain();
      await agyRuntime!.activate({ type: "resume", sessionId: "agy:retired-worker-old" }, { deviceId: "plain-phone", legacyCodexSpawn: false });
      const retiredOnlinePlain = await plainPhone.waitFor(
        (m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "agy:retired-worker-old",
      );
      expect((retiredOnlinePlain.runtime as { botRole?: string }).botRole).toBeUndefined();
      const retiredOnlineBot = await botPhone.waitFor(
        (m) => m.type === "runtime.online" && (m.runtime as { runtimeId?: string }).runtimeId === "agy:retired-worker-old",
      );
      expect((retiredOnlineBot.runtime as { botRole?: string }).botRole).toBeUndefined();
    } finally {
      await bot.dispose();
    }
  });

  it("supports conversational schedule_create/schedule_list, negotiated host.bot.control schedule lifecycle, and strips snapshot.schedules for v0.1.34 legacy clients (ADR-0118)", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-schedules-e2e-"));
    tempDirs.push(root);
    const stateDir = join(root, "host-state");
    const projectDir = join(root, "project-repo");
    await mkdir(stateDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(stateDir, { modelResolver: resolver });
    await bot.configure({ projectDirs: [projectDir] });

    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const pskLegacy = randomBytes(32);
    const pskModern = randomBytes(32);
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [
        {
          deviceId: "dev-v0134",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(pskLegacy),
          label: "v0.1.34 Legacy",
          createdAt: 1,
          revoked: false,
        },
        {
          deviceId: "dev-modern",
          devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
          pskRoot: toBase64Url(pskModern),
          label: "Modern",
          createdAt: 2,
          revoked: false,
        },
      ],
    });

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

    // 1. Legacy v0.1.34 device negotiates ONLY HOST_FEATURE_BOT (without HOST_FEATURE_BOT_SCHEDULES)
    const legacyPhone = new MemoryPhone("dev-v0134", identity.hostId, pskLegacy);
    await legacyPhone.openHandshake();
    const initialReady = await legacyPhone.waitFor((m) => m.type === "device.ready");
    expect(initialReady["hostFeatures"]).toContain(HOST_FEATURE_BOT);
    expect(initialReady["hostFeatures"]).toContain(HOST_FEATURE_BOT_SCHEDULES);

    legacyPhone.send({ type: "device.features", features: [HOST_FEATURE_BOT] });
    await legacyPhone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT),
    );

    // 2. Modern device negotiates BOTH HOST_FEATURE_BOT and HOST_FEATURE_BOT_SCHEDULES
    const modernPhone = new MemoryPhone("dev-modern", identity.hostId, pskModern);
    await modernPhone.openHandshake();
    await modernPhone.waitFor((m) => m.type === "device.ready");
    modernPhone.send({
      type: "device.features",
      features: [HOST_FEATURE_BOT, HOST_FEATURE_BOT_SCHEDULES],
    });
    const modernReady = await modernPhone.waitFor(
      (m) =>
        m.type === "device.ready" &&
        Array.isArray(m["deviceFeatures"]) &&
        (m["deviceFeatures"] as string[]).includes(HOST_FEATURE_BOT_SCHEDULES),
    );
    expect(modernReady["deviceFeatures"]).toEqual(
      expect.arrayContaining([HOST_FEATURE_BOT, HOST_FEATURE_BOT_SCHEDULES]),
    );

    // 3. Conversational schedule_create + schedule_list via fauxToolCall
    let listToolPayload = "";
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("schedule_create", {
          name: "工作日晨间巡检",
          triggerKind: "recurring",
          preset: "weekdays",
          hour: 9,
          minute: 30,
          timezone: "Asia/Shanghai",
          actionKind: "foreman",
          prompt: "检查项目未提交改动与测试状态",
          precheckCommand: `"${process.execPath}" -e "process.exit(0)"`,
        }),
      ]),
      fauxAssistantMessage([fauxToolCall("schedule_list", {})]),
      (context) => {
        listToolPayload = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage([fauxText("已创建工作日 09:30 晨间巡检任务。")]);
      },
    ]);

    await bot.open({ prompt: "帮我建一个工作日 9:30 的晨间巡检定时任务" });
    await vi.waitFor(() => expect(listToolPayload).toContain("工作日晨间巡检"), { timeout: 5_000 });
    expect(listToolPayload).toContain("30 9 * * 1-5");

    // 4. Verify modern device receives schedules, while legacy v0.1.34 device receives ZERO schedules key!
    modernPhone.send({ type: "host.bot.read", requestId: "mod-read-1" });
    const modSnap1 = RelayToDeviceMessageSchema.parse(
      await modernPhone.waitFor((m) => m["requestId"] === "mod-read-1"),
    );
    if (modSnap1.type !== "host.bot.snapshot") throw new Error("expected snapshot");
    expect(modSnap1.snapshot.schedules).toHaveLength(1);
    expect(modSnap1.snapshot.schedules?.[0]).toMatchObject({
      name: "工作日晨间巡检",
      preset: "weekdays",
      expression: "30 9 * * 1-5",
      timezone: "Asia/Shanghai",
      cwd: null,
      precheckCwd: projectDir,
    });

    legacyPhone.send({ type: "host.bot.read", requestId: "leg-read-1" });
    const legRaw1 = await legacyPhone.waitFor((m) => m["requestId"] === "leg-read-1");
    expect(legRaw1.type).toBe("host.bot.snapshot");
    expect("schedules" in (legRaw1["snapshot"] as Record<string, unknown>)).toBe(false);

    // Unnegotiated legacy phone attempting schedule control gets rejected cleanly
    legacyPhone.send({
      type: "host.bot.control",
      requestId: "leg-ctrl-reject",
      action: "delete_schedule",
      scheduleId: modSnap1.snapshot.schedules![0]!.id,
    });
    expect(await legacyPhone.waitFor((m) => m["requestId"] === "leg-ctrl-reject")).toMatchObject({
      type: "protocol.error",
      code: "agent_feature_required",
    });

    // 5. Wire host.bot.control lifecycle from modern device: upsert_schedule -> toggle_schedule -> run_schedule_now -> delete_schedule
    const markerFile = join(projectDir, "ran-from-wire.txt");
    modernPhone.send({
      type: "host.bot.control",
      requestId: "ctrl-upsert",
      action: "upsert_schedule",
      schedule: {
        name: "零 Token 脚本落盘",
        triggerKind: "recurring",
        preset: "hourly",
        minute: 15,
        timezone: "UTC",
        actionKind: "command",
        command: `"${process.execPath}" -e "require('node:fs').writeFileSync('ran-from-wire.txt', 'scheduled-ok')"`,
        precheckCommand: `"${process.execPath}" -e "process.exit(1)"`, // Scheduled runs would skip, but manual run_schedule_now MUST bypass precheck!
      },
    });
    const upsertedRes = RelayToDeviceMessageSchema.parse(
      await modernPhone.waitFor((m) => m["requestId"] === "ctrl-upsert"),
    );
    if (upsertedRes.type !== "host.bot.result") throw new Error("expected result");
    expect(upsertedRes.status).toBe("applied");
    const cmdSched = upsertedRes.snapshot.schedules?.find((s) => s.name === "零 Token 脚本落盘");
    expect(cmdSched).toBeDefined();
    expect(cmdSched?.cwd).toBe(projectDir);

    // Broadcast pushed to legacyPhone on upsert must ALSO have schedules stripped
    for (const msg of legacyPhone.drain()) {
      if (msg.type === "host.bot.snapshot" || msg.type === "host.bot.result") {
        expect("schedules" in (msg["snapshot"] as Record<string, unknown>)).toBe(false);
      }
    }

    // toggle_schedule -> false
    modernPhone.send({
      type: "host.bot.control",
      requestId: "ctrl-toggle",
      action: "toggle_schedule",
      scheduleId: cmdSched!.id,
      enabled: false,
    });
    const toggledRes = RelayToDeviceMessageSchema.parse(
      await modernPhone.waitFor((m) => m["requestId"] === "ctrl-toggle"),
    );
    if (toggledRes.type !== "host.bot.result") throw new Error("expected result");
    expect(toggledRes.status).toBe("applied");
    const afterToggle = toggledRes.snapshot.schedules?.find((s) => s.id === cmdSched!.id);
    expect(afterToggle?.enabled).toBe(false);
    expect(afterToggle?.nextRunAt).toBeNull();

    // run_schedule_now -> bypasses failing precheckCommand and writes markerFile
    modernPhone.send({
      type: "host.bot.control",
      requestId: "ctrl-run-now",
      action: "run_schedule_now",
      scheduleId: cmdSched!.id,
    });
    const runNowRes = RelayToDeviceMessageSchema.parse(
      await modernPhone.waitFor((m) => m["requestId"] === "ctrl-run-now"),
    );
    expect(runNowRes).toMatchObject({ type: "host.bot.result", status: "applied" });

    await vi.waitFor(
      async () => {
        const content = await readFile(markerFile, "utf8");
        expect(content).toBe("scheduled-ok");
        const snap = await bot.read();
        const latest = snap.schedules?.find((s) => s.id === cmdSched!.id);
        expect(latest?.lastRunStatus).toBe("succeeded");
        expect(latest?.recentRuns?.[0]).toMatchObject({
          trigger: "manual",
          status: "succeeded",
          exitCode: 0,
        });
      },
      { timeout: 5_000 },
    );

    // delete_schedule -> removes cmdSched
    modernPhone.send({
      type: "host.bot.control",
      requestId: "ctrl-delete",
      action: "delete_schedule",
      scheduleId: cmdSched!.id,
    });
    const deletedRes = RelayToDeviceMessageSchema.parse(
      await modernPhone.waitFor((m) => m["requestId"] === "ctrl-delete"),
    );
    if (deletedRes.type !== "host.bot.result") throw new Error("expected result");
    expect(deletedRes.status).toBe("applied");
    expect(deletedRes.snapshot.schedules?.some((s) => s.id === cmdSched!.id)).toBe(false);
    expect(deletedRes.snapshot.schedules).toHaveLength(1);
  });
});
