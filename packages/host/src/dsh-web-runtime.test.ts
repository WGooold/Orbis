// Orbis 测试用途（场景与判定见本文件断言）：
// - OPT-09 prompt / skill Slash（V10）（V10）
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeEventSchema, type RuntimeEvent } from "@orbis/protocol";
import { DshWebRemoteError, DshWebUnconfirmedError, type DshWebConnection } from "./dsh-web-client.js";
import { DSH_DESKTOP_FLAVOR, DshWebRuntime } from "./dsh-web-runtime.js";
import { AgentConversationState } from "./agent-conversation-state.js";
import { AgentStateRegistry, type StateScope } from "./agent-state-registry.js";
import { ToolContentStore } from "@orbis/runtime-bridge";
import { AgentToolInventory } from "./agent-tool-inventory.js";
import { ToolInventoryIngestion } from "./tool-inventory-ingestion.js";

const roots: string[] = [];
const runtimes: DshWebRuntime[] = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function discoveryFixture(decoder?: ConstructorParameters<typeof DshWebRuntime>[1], options?: ConstructorParameters<typeof DshWebRuntime>[2]) {
  let items: Record<string, unknown>[] = [];
  const subscriptions: { method: string; args: Record<string, unknown>; frame: (value: unknown) => void; fail?: ((error: Error) => void) | undefined; closed: boolean }[] = [];
  const request = vi.fn<(method: string, args?: unknown) => Promise<unknown>>(async method => {
    if (method === "session/list") return { items };
    if (method === "workspace/create") return { workspace: { workspaceId: "workspace" } };
    if (method === "session/events") return { records: [] };
    return {};
  });
  const client: DshWebConnection = {
    onEvent: undefined, onExit: undefined, onReconnect: undefined,
    request: request as DshWebConnection["request"],
    subscribe(method, args, frame, fail) {
      const subscription = { method, args, frame, fail, closed: false }; subscriptions.push(subscription);
      if (method === "workspace/follow") queueMicrotask(() => frame({ type: "baseline", value: { archivedSessionIds: ["archived"] } }));
      return () => { subscription.closed = true; };
    },
    respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
  };
  const runtime = new DshWebRuntime(client, decoder, options); runtimes.push(runtime);
  const events: { event: RuntimeEvent; runtimeId: string }[] = [];
  runtime.setEventSink((event, runtimeId) => { RuntimeEventSchema.parse(event); events.push({ event: structuredClone(event), runtimeId }); });
  const offline = vi.fn(); runtime.onOffline = offline;
  const archives = vi.fn(); runtime.onArchiveChange = archives;
  const metadata = vi.fn(); runtime.onMetadataChange = metadata;
  const changed = vi.fn(); runtime.onCatalogChange = changed;
  const emit = (event: string, ...args: unknown[]) => client.onEvent?.({ type: "emit", event, args });
  const live = (id: string, running = false) => ({ sessionId: id, cwd: "D:/work", projections: { kind: "sequenced", asOfSeq: 0, values: { title: `Title ${id}` } }, updatedAt: 1000, agentAvailable: true, running });
  const follows = () => subscriptions.filter(item => item.method === "session/follow" && !item.closed);
  return { runtime, client, events, offline, archives, metadata, changed, emit, live, follows, subscriptions, request,
    list: (next: Record<string, unknown>[]) => { items = next; } };
}
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("DeepSeek Web runtime adapter", () => {
  // DSH-ACCOUNT-03: activation must await native profile initialization even when
  // the App skipped configuration discovery; read-only session following must not initialize it.
  it.each(["new", "resume", "live", "configuration"] as const)("prepares account defaults before %s", async mode => {
    const f = discoveryFixture();
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-account-")); roots.push(cwd);
    const inherited = f.request.getMockImplementation()!;
    const initial = { default: { provider: "deepseek-official", model: "deepseek-flash" },
      groups: [{ id: "deepseek-account", models: [{ id: "account-model" }] }] };
    const confirmed = { ...initial, default: { provider: "deepseek-account", model: "account-model" } };
    const initialization = deferred<void>(); let prepared = false;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") return prepared ? confirmed : initial;
      if (method === "models/initializeDefaultModel") { await initialization.promise; prepared = true; return; }
      if (method === "session/create") { expect(prepared).toBe(true); return { sessionId: "account-session" }; }
      return inherited(method, args);
    });
    f.list([{ ...f.live("account-session", mode === "live"), cwd }]);
    await f.runtime.start();
    expect(f.request.mock.calls.some(([method]) => method === "models/initializeDefaultModel")).toBe(false);
    const operation = mode === "configuration" ? f.runtime.sessionConfiguration()
      : f.runtime.activate(mode === "new" ? { type: "new", cwd } : { type: "resume", sessionId: "dsh:account-session" });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith("models/initializeDefaultModel", {}));
    expect(f.request.mock.calls.some(([method]) => method === "session/create")).toBe(false);
    initialization.resolve();
    if (mode === "configuration") expect(await operation).toMatchObject({ defaults: { model: JSON.stringify(confirmed.default) } });
    else expect(await operation).toMatchObject({ sessionId: "dsh:account-session" });
  });

  // S56 / SC80: bind request/header to turn/start; a lastUsed projection alone can be stale.
  // SC86: DeepSeek Web already resolves both sides through the same catalog.
  it("uses the same catalog name for unchanged DeepSeek request and selection", async () => {
    const f = discoveryFixture();
    const inherited = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "models/catalog"
      ? Promise.resolve({ default: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" },
        groups: [{ id: "deepseek-official", models: [{ id: "deepseek-flash", name: "DeepSeek V4.1 Flash" }] }] })
      : inherited(method, args));
    f.list([f.live("same-configuration", true)]); await f.runtime.start();
    const metadata = () => f.runtime.directoryEntries()[0]!;
    await vi.waitFor(() => expect(metadata().model?.name).toBe("DeepSeek V4.1 Flash"));
    const selection = { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" };
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 1,
      records: [
        { event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } },
        { event: { seq: 1, time: 1001, type: "request/header", data: { header: { config: selection } } } },
      ], projections: { asOfSeq: 1, values: { modelSelection: { lastUsed: selection, next: selection } } } });
    expect(metadata().currentTurnConfiguration?.model).toEqual(metadata().model);
    expect(metadata().currentTurnConfiguration?.model?.name).toBe("DeepSeek V4.1 Flash");
    expect(metadata().currentTurnConfiguration?.thinkingLevel).toBe(metadata().thinkingLevel);
  });

  it("keeps request facts separate from next selection across active changes and snapshots", async () => {
    const f = discoveryFixture(); f.list([f.live("configuration", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    const record = (seq: number, type: string, data: unknown = {}) => ({ event: { seq, time: 1000 + seq, type, data } });
    const header = (model: string, reasoningEffort?: string) => ({ header: { config: { provider: "p", model, reasoningEffort } } });
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 1,
      records: [record(0, "turn/start", { turn: 1 }), record(1, "request/header", header("a", "low"))],
      projections: { asOfSeq: 1, values: { modelSelection: { lastUsed: { provider: "p", model: "a", reasoningEffort: "low" },
        next: { provider: "p", model: "b", reasoningEffort: "high" } } } } });
    const metadata = () => f.runtime.directoryEntries()[0]!;
    expect(metadata()).toMatchObject({ model: { id: "b" }, thinkingLevel: "high",
      modelSelection: { model: JSON.stringify({ provider: "p", model: "b" }), thinking: "high" },
      currentTurnConfiguration: { turnId: "dsh:configuration:web:0", model: { id: "a" }, thinkingLevel: "low" } });
    const event = (seq: number, type: string, data: unknown = {}) => follow.frame({ type: "event", ...record(seq, type, data) });
    event(2, "request/header", header("b", "high"));
    expect(metadata().currentTurnConfiguration).toMatchObject({ model: { id: "b" }, thinkingLevel: "high" });
    // A delayed pre-request snapshot must not rewind a newer observed request.
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 1,
      records: [record(0, "turn/start", { turn: 1 }), record(1, "request/header", header("a", "low"))] });
    expect(metadata().currentTurnConfiguration).toMatchObject({ model: { id: "b" }, thinkingLevel: "high" });
    // A bounded reconnect tail has no start; the already known turn is retained.
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 2, records: [record(2, "request/header", header("b", "high"))] });
    expect(metadata().currentTurnConfiguration?.turnId).toBe("dsh:configuration:web:0");
    event(3, "turn/end", { turn: 1 });
    expect(metadata().currentTurnConfiguration).toBeNull();
    event(4, "turn/start", { turn: 2 });
    expect(metadata().currentTurnConfiguration).toBeNull();
    event(5, "request/header", header("b"));
    expect(metadata().currentTurnConfiguration).toMatchObject({ turnId: "dsh:configuration:web:4", thinkingLevel: null });
  });
  it("projects large native tool events before shared publication and privately hydrates fixed result pages", async () => {
    const f = discoveryFixture(), root = await mkdtemp(join(tmpdir(), "orbis-dsh-tools-")); roots.push(root);
    const store = await ToolContentStore.create({ directory: root, producerId: "dsh-test" });
    try {
      f.runtime.setToolContentStore(store, "host");
      f.list([f.live("tools", true)]); await f.runtime.start();
      const raw = "PRIVATE_DSH_RESULT" + "x".repeat(10 * 1024 * 1024);
      const records = [
        { event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } },
        { event: { seq: 1, time: 1001, type: "tool/call", data: { turn: 1, step: 1, callId: "call", name: "bash", arguments: '{"command":"echo ok"}' } } },
        { event: { seq: 2, time: 1002, type: "tool/result", data: { turn: 1, step: 1, message: { id: "result", role: "tool", source: { kind: "tool", callId: "call" }, toolCallId: "call", content: [{ type: "text", text: raw }] } } } },
      ];
      f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 2, records, assistantStream: { revision: 0 } });
      f.runtime.dispatchCommand("dsh:tools", "sync", { type: "session.sync", sessionId: "dsh:tools", syncId: "sync", range: "preview" });
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot")).toBe(true));
      expect(JSON.stringify(f.events)).not.toContain("PRIVATE_DSH_RESULT");
      const base = f.request.getMockImplementation()!;
      const native = vi.fn(async () => ({ records }));
      f.request.mockImplementation((method, args) => method === "session/events" ? native() : base(method, args));
      const request = { type: "session.tool.content.read" as const, requestId: "private", runtimeId: "dsh:tools", viewerId: "v", read: null, offset: 0, maxBytes: 16_384,
        locator: { projectionVersion: 1 as const, tool: { agent: { hostId: "host", agentKind: "dsh" as const, sessionId: "dsh:tools" }, toolCallId: "call" }, part: "result" as const } };
      const page = await f.runtime.toolContents.read("device:v", request);
      expect(page.text).toContain("PRIVATE_DSH_RESULT"); expect(page.gaps).toEqual([]); expect(native).toHaveBeenCalledTimes(1);
      const count = f.events.length;
      const next = await f.runtime.toolContents.read("device:v", { ...request, requestId: "private-2", read: page.read, offset: page.nextCursor! });
      expect(next.fromOffset).toBe(page.throughOffset); expect(native).toHaveBeenCalledTimes(1); expect(f.events).toHaveLength(count);
    } finally { await f.runtime.stop(); await store.dispose(); }
  });
  it("keeps conversation updates and catchup valid when transient tools return to the committed inventory", async () => {
    // DSH-SYNC-01：两个工具批次在合并窗口内从空清单到非空再回空；读 live 会发布中间引用，
    // Host 必须接受内容相同但版本前进的最终清单，否则后续 patch 与 catchup 一起断链。
    const f = discoveryFixture(undefined, { coalesceMs: 20 });
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const inventory = new AgentToolInventory(registry), ingestion = new ToolInventoryIngestion(inventory);
    const agent = { hostId: "local", agentKind: "dsh" as const, sessionId: "dsh:inventory" };
    const scope: StateScope = { kind: "agent", key: agent };
    const rejected: string[] = [];
    f.runtime.setEventSink((event, runtimeId) => {
      RuntimeEventSchema.parse(event);
      f.events.push({ event: structuredClone(event), runtimeId });
      if (event.type === "session.tools.produced") {
        expect(ingestion.accept(runtimeId, agent, event)).toBe(true);
      } else if (event.type === "session.patch" || event.type === "session.snapshot") {
        try {
          model.accept(scope, event, ready => ready && event.source && event.live?.toolInventory
            ? ingestion.prepare(runtimeId, agent, event.source, event.live.toolInventory) : undefined,
          reason => rejected.push(reason));
        } catch (error) { rejected.push(error instanceof Error ? error.message : String(error)); }
      }
    });
    try {
      f.list([f.live("inventory", true)]); await f.runtime.start();
      const follow = f.follows()[0]!;
      const records: unknown[] = [];
      const native = (type: string, data: unknown) => {
        const event = { seq: records.length, time: 1000 + records.length, type, data };
        records.push({ event }); follow.frame({ type: "event", event });
      };
      follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: -1, records: [] });
      f.request.mockImplementation(async method => method === "session/events" ? { records } : {});
      native("turn/start", { turn: 1 });
      const sync = async (syncId: string, range: "preview" | "catchup") => {
        f.runtime.dispatchCommand(agent.sessionId, syncId, { type: "session.sync", sessionId: agent.sessionId, syncId, range });
        await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === syncId)).toBe(true));
      };
      await sync("initial", "preview");
      expect(model.hasBaseline(scope)).toBe(true);
      for (let batch = 0; batch < 2; batch++) {
        const attemptId = `attempt-${batch}`, callId = `call-${batch}`;
        follow.frame({ type: "assistant-stream", frame: { type: "start", attemptId, time: 1100 + batch } });
        follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId, index: 0,
          chunk: { type: "tool-call-delta", id: callId, name: "read", argumentsDelta: "{}" } } });
        native("tool/call", { turn: 1, step: batch + 1, callId, name: "read", arguments: "{}" });
        follow.frame({ type: "assistant-stream", frame: { type: "start", attemptId: `during-${batch}`, time: 1150 + batch } });
        follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: `during-${batch}`, index: 0,
          chunk: { type: "text-delta", text: "working" } } });
        native("tool/result", { turn: 1, step: batch + 1, message: { id: `result-${batch}`, role: "tool",
          source: { kind: "tool", callId }, toolCallId: callId, content: [{ type: "text", text: "ok" }] } });
        // A subsequent text chunk reads current live before the coalesced conversation is published.
        follow.frame({ type: "assistant-stream", frame: { type: "start", attemptId: `text-${batch}`, time: 1200 + batch } });
        follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: `text-${batch}`, index: 0,
          chunk: { type: "text-delta", text: "continued" } } });
        await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.patch" &&
          event.head.leafId === `${agent.sessionId}:web:${records.length - 1}`)).toBe(true));
        await sync(`catchup-${batch}`, "catchup");
      }
      expect(rejected).toEqual([]);
      expect(model.hasBaseline(scope)).toBe(true);
      expect(registry.read(scope, "history")?.value).toMatchObject({ head: { leafId: `${agent.sessionId}:web:4` } });
    } finally { inventory.dispose(); }
  });

  it("accepts preview and paged history through the Host conversation model", async () => {
    const f = discoveryFixture();
    const model = new AgentConversationState(new AgentStateRegistry());
    const scope: StateScope = { kind: "agent", key: { hostId: "isolated", agentKind: "dsh", sessionId: "dsh:browser" } };
    const rejected: RuntimeEvent[] = [];
    f.runtime.setEventSink((event, runtimeId) => {
      RuntimeEventSchema.parse(event);
      f.events.push({ event: structuredClone(event), runtimeId });
      if ((event.type === "session.patch" || event.type === "session.snapshot") && !model.accept(scope, event)) rejected.push(event);
    });
    f.list([f.live("browser", true)]); await f.runtime.start();
    const record = (seq: number, type = "custom") => ({ event: { seq, time: 1000 + seq, type, data: {} } });
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 12,
      records: [record(10), record(11), record(12, "turn/end")], assistantStream: { revision: 0 } });
    for (const syncId of ["preview-1", "preview-2"]) {
      f.runtime.dispatchCommand("dsh:browser", syncId, { type: "session.sync", sessionId: "dsh:browser", syncId, range: "preview" });
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === syncId)).toBe(true));
    }
    expect(model.hasBaseline(scope)).toBe(true);
    f.request.mockImplementation(async method => method === "session/events" ? { records: Array.from({ length: 10 }, (_, seq) => record(seq)) } : {});
    f.runtime.dispatchCommand("dsh:browser", "history", { type: "session.sync", sessionId: "dsh:browser", syncId: "history", range: "history", beforeEntryId: "dsh:browser:web:10" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "history")).toBe(true));
    expect(rejected).toEqual([]);
    expect(model.hasBaseline(scope)).toBe(true);
  });

  it("keeps a ready baseline when the running turn started before the bounded follow tail", async () => {
    // ADR-0020：有界 tail 里没有本轮 `turn/start` 只说明起点不在这一页。把它当成「清单不完整」
    // 会让 checkpoint 不再是基线：Host 丢掉 canonical、手机不能投影也不能应用 patch，
    // 运行期间的历史整段消失。live 正文来自 assistantStream 的完整前缀，缺口另有 #checkSource。
    const f = discoveryFixture();
    const model = new AgentConversationState(new AgentStateRegistry());
    const scope: StateScope = { kind: "agent", key: { hostId: "isolated", agentKind: "dsh", sessionId: "dsh:long" } };
    const rejected: RuntimeEvent[] = [];
    f.runtime.setEventSink((event, runtimeId) => {
      RuntimeEventSchema.parse(event);
      f.events.push({ event: structuredClone(event), runtimeId });
      if ((event.type === "session.patch" || event.type === "session.snapshot") && !model.accept(scope, event)) rejected.push(event);
    });
    f.list([f.live("long", true)]); await f.runtime.start();
    const record = (seq: number, type = "custom") => ({ event: { seq, time: 1000 + seq, type, data: {} } });
    // 尾部窗口从本轮中间开始：既没有 turn/start，也没有 turn/end。
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 42,
      records: [record(40), record(41), record(42, "tool/call")], assistantStream: { revision: 0 } });
    f.runtime.dispatchCommand("dsh:long", "preview", { type: "session.sync", sessionId: "dsh:long", syncId: "preview", range: "preview" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "preview")).toBe(true));
    const preview = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "preview")!.event;
    expect(preview).toMatchObject({ source: { ready: true }, live: { complete: true },
      checkpoint: { headCompleteness: "complete", inventoryComplete: true } });
    expect(rejected).toEqual([]);
    expect(model.hasBaseline(scope)).toBe(true);
  });

  it("keeps an in-flight preview alive across native connection replacement", async () => {
    const f = discoveryFixture(); f.list([f.live("recover", true)]); await f.runtime.start();
    const baseline = deferred<unknown>();
    const baseRequest = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/events" ? baseline.promise : baseRequest(method, args));

    // A preview starts the first source check and waits for its follow baseline.
    f.runtime.dispatchCommand("dsh:recover", "preview-after-gap", {
      type: "session.sync", sessionId: "dsh:recover", syncId: "preview-after-gap", range: "preview",
    });
    await vi.waitFor(() => expect(f.follows().length).toBe(1));

    // Carrier reconnect replaces the pending follow while the preview owns its source check.
    f.client.onReconnect?.();
    f.subscriptions.find(subscription => subscription.method === "workspace/follow")!.frame({
      type: "baseline", value: { archivedSessionIds: [] },
    });
    await vi.waitFor(() => expect(f.follows().length).toBe(1));
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: -1,
      records: [], assistantStream: { revision: 0 } });
    baseline.resolve({ records: [] });

    await vi.waitFor(() => expect(f.events.some(({ event }) =>
      event.type === "session.snapshot" && event.syncId === "preview-after-gap")).toBe(true));
    expect(f.events.some(({ event }) => event.type === "command.result" &&
      event.commandId === "preview-after-gap" && !event.ok)).toBe(false);
  });

  it("rebuilds retry and compaction from native durable events and settles only their explicit outcomes", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    const record = (seq: number, type: string, data: unknown) => ({ type: "event", event: { seq, type, time: seq + 1000, data } });
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 2, records: [
      record(0, "turn/start", { turn: 1 }),
      record(1, "compaction/start", { turn: 1, compactionId: "compact-1" }),
      record(2, "llm/retry", { turn: 1, retry: 2, retryId: "retry-1" }),
    ] });
    const activity = () => f.events.flatMap(item => item.event.type === "execution.activity" ? [item.event] : []).at(-1)!;
    expect(activity()).toEqual({ type: "execution.activity", retry: { phase: "running", turnId: "dsh:busy:web:0", attempt: 2 },
      compaction: { phase: "running", turnId: "dsh:busy:web:0" } });
    f.emit("api-session/status", "busy", false);
    expect(activity().retry).toMatchObject({ phase: "running" });
    follow.frame(record(3, "compaction/end", { turn: 1, compactionId: "compact-1", error: "summary failed" }));
    expect(activity().compaction).toEqual({ phase: "failed", turnId: "dsh:busy:web:0" });
    follow.frame(record(4, "assistant/message", { message: { id: "answer", content: [{ type: "text", text: "recovered" }] } }));
    expect(activity().retry).toEqual({ phase: "idle", turnId: "dsh:busy:web:0", attempt: 2 });
    f.runtime.announce();
    expect(activity().compaction).toEqual({ phase: "failed", turnId: "dsh:busy:web:0" });
  });

  it("recovers the native inbox including other frontends, fences old baselines and retains native cancellation ids", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]);
    const priorRequest = f.request.getMockImplementation()!;
    const inbox = { "next-turn": [{ id: "native-phone", source: { rpcId: "phone-id" }, content: [{ type: "text", text: "phone queued" }] }],
      "next-step": [{ id: "native-browser", source: { kind: "user" }, content: [{ type: "text", text: "browser steering" }] }] };
    let baseline: unknown = { asOfSeq: 10, values: { inbox } };
    f.request.mockImplementation((method, args) => method === "session/projections" ? Promise.resolve(baseline) : priorRequest(method, args));
    await f.runtime.start();
    const delivery = () => f.events.flatMap(item => item.event.type === "delivery.snapshot" ? [item.event] : []);
    await vi.waitFor(() => expect(delivery().at(-1)).toEqual({ type: "delivery.snapshot", complete: true, items: [
      { queueId: "phone-id", text: "phone queued", delivery: "followUp", state: "accepted" },
      { queueId: "native-browser", text: "browser steering", delivery: "steer", state: "accepted" },
    ] }));
    f.runtime.dispatchCommand("dsh:busy", "cancel", { type: "user_message.cancel", messageId: "phone-id" });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith("session/updateQueue", { request: {
      sessionId: "busy", itemId: "native-phone", action: { kind: "remove" },
    } }));
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    control.frame({ type: "projection", sessionId: "busy", key: "inbox", seq: 11, value: { "next-turn": [], "next-step": [] } });
    expect(delivery().at(-1)).toEqual({ type: "delivery.snapshot", items: [], complete: true });
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: -1, records: [],
      projections: { asOfSeq: 10, values: { inbox } } });
    expect(delivery().at(-1)?.items).toEqual([]);
    // A successful read with no inbox key still cannot prove the queue is empty.
    baseline = { asOfSeq: 12, values: {} };
    const count = delivery().length;
    f.runtime.announce(); await Promise.resolve(); await Promise.resolve();
    expect(delivery()).toHaveLength(count);
    expect(f.events).toContainEqual({ runtimeId: "dsh:busy", event: {
      type: "execution.activity", retry: "unavailable", compaction: "unavailable",
    } });
  });

  it("keeps runtime context out of the user queue across recovery, live updates and delivery", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]);
    const base = f.request.getMockImplementation()!;
    const context = ["user-approval", "agent-message", "subagent-settled", "plugin", "goal", "future-producer"].map((kind, index) => ({
      id: `context-${index}`, source: { kind, rpcId: "phone-id" },
      content: [{ type: "text", text: kind === "subagent-settled" ? "Background subagent finished" : `context from ${kind}` }],
    }));
    const human = { id: "native-phone", source: { kind: "user", rpcId: "phone-id" },
      // The text itself must not decide whether a message is human input.
      content: [{ type: "text", text: "Background subagent finished" }] };
    const inbox = { "next-turn": [...context, human], "next-step": context };
    const submission = deferred<unknown>();
    f.request.mockImplementation((method, args) => method === "session/projections"
      ? Promise.resolve({ asOfSeq: 10, values: { inbox } })
      : method === "session/prompt" ? submission.promise : base(method, args));
    await f.runtime.start();
    const delivery = () => f.events.flatMap(item => item.event.type === "delivery.snapshot" ? [item.event] : []);
    await vi.waitFor(() => expect(delivery().at(-1)).toEqual({ type: "delivery.snapshot", complete: true, items: [
      { queueId: "phone-id", text: "Background subagent finished", delivery: "followUp", state: "accepted" },
    ] }));
    const send = (commandId: string) => f.runtime.dispatchCommand("dsh:busy", commandId, {
      type: "user_message", messageId: "phone-id", text: "Background subagent finished",
    });
    const result = (commandId: string) => f.events.flatMap(({ event }) => event.type === "command.result" && event.commandId === commandId ? [event] : []).at(-1);
    send("original");
    await vi.waitFor(() => expect(result("original")?.status).toBe("pending"));
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: -1, records: [] });
    context.forEach((message, seq) => follow.frame({ type: "event", event: { seq, time: seq + 1, type: "user/message", data: message } }));
    const messages = () => f.events.flatMap(({ event }) => event.type === "session.patch" ? (event.entries ?? []).filter(entry => entry.type === "message") : []);
    expect(messages()).toHaveLength(0);
    expect(f.events.some(({ event }) => event.type === "message.queued" && event.state === "delivered")).toBe(false);
    send("after-context");
    await vi.waitFor(() => expect(result("after-context")?.status).toBe("pending"));
    follow.frame({ type: "event", event: { seq: context.length, time: 100, type: "user/message", data: human } });
    expect(messages()).toHaveLength(1);
    expect(f.events.filter(({ event }) => event.type === "message.queued" && event.state === "delivered")).toHaveLength(1);
    send("after-human");
    await vi.waitFor(() => expect(result("after-human")?.status).toBe("success"));
    submission.resolve({ accepted: true });
    await vi.waitFor(() => expect(result("original")?.status).toBe("success"));
    expect(f.request.mock.calls.filter(([method]) => method === "session/prompt")).toHaveLength(1);
    // Internal messages cannot hide human input behind the 256-item budget.
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    const notices = Array.from({ length: 300 }, (_, index) => ({ id: `notice-${index}`, source: { kind: "subagent-settled" } }));
    control.frame({ type: "projection", sessionId: "busy", key: "inbox", seq: 11, value: {
      "next-turn": [...notices, human], "next-step": [{ source: { kind: "user-approval" } }],
    } });
    expect(delivery().at(-1)).toEqual({ type: "delivery.snapshot", complete: true, items: [
      { queueId: "phone-id", text: "Background subagent finished", delivery: "followUp", state: "accepted" },
    ] });
    // A complete context-only inventory clears the old visible queue.
    control.frame({ type: "projection", sessionId: "busy", key: "inbox", seq: 12, value: {
      "next-turn": notices, "next-step": [{ source: { kind: "user-approval" } }],
    } });
    expect(delivery().at(-1)).toEqual({ type: "delivery.snapshot", complete: true, items: [] });
  });

  it("marks an oversized native inbox partial instead of claiming the truncated page is complete", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]); await f.runtime.start();
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    control.frame({ type: "projection", sessionId: "busy", key: "inbox", seq: 20, value: {
      "next-turn": Array.from({ length: 257 }, (_, index) => ({ id: `queued-${index}`, content: [{ type: "text", text: "queued" }] })),
      "next-step": [],
    } });
    const snapshot = f.events.flatMap(item => item.event.type === "delivery.snapshot" ? [item.event] : []).at(-1)!;
    expect(snapshot.complete).toBe(false);
    expect(snapshot.items).toHaveLength(256);
  });

  it("refreshes thinking choices on announce after model configuration changes", async () => {
    const f = discoveryFixture();
    let enabled = false;
    f.request.mockImplementation(async method => {
      if (method === "session/list") return { items: [f.live("busy", true)] };
      if (method === "models/catalog") return { default: { provider: "custom", model: "same-id" }, groups: [
        { id: "other", models: [{ id: "same-id" }] },
        { id: "custom", models: [{ id: "same-id", ...(enabled ? { reasoning: { efforts: [{ id: "high", name: "High" }] } } : {}) }] },
      ] };
      return {};
    });
    await f.runtime.start();
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.model?.id).toBe("same-id"));
    enabled = true;
    f.runtime.announce();
    await vi.waitFor(() => expect(f.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
      type: "runtime.capabilities", capabilities: expect.objectContaining({ commands: expect.arrayContaining([
        expect.objectContaining({ name: "thinking", argument: expect.objectContaining({ options: [{ value: "high", label: "High" }] }) }),
      ]) }),
    }) })));
  });
  it("reads native title hints for busy, cold and archived sessions and resumes with the catalog title", async () => {
    const f = discoveryFixture();
    f.list([f.live("busy", true), { ...f.live("cold"), agentAvailable: false, projections: { kind: "cached", asOfSeq: 500, values: { title: "冷会话标题" } } }, f.live("archived")]);
    await f.runtime.start();
    expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("Title busy");
    expect(await f.runtime.catalog()).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: "dsh:cold", name: "冷会话标题" })]));
    expect(await f.runtime.catalog(true)).toEqual([expect.objectContaining({ sessionId: "dsh:archived", name: "Title archived" })]);
    await f.runtime.activate({ type: "resume", sessionId: "dsh:cold" });
    expect(f.runtime.directoryEntries().find(item => item.sessionId === "dsh:cold")?.sessionName).toBe("冷会话标题");
    const follow = f.follows().find(item => (item.args.request as { address: { sessionId: string } }).address.sessionId === "cold")!;
    follow.frame({ type: "snapshot", header: { cwd: "D:/work", createdAt: 1000 }, cursor: -1, records: [], projections: { asOfSeq: 2, values: { title: "实时标题" } } });
    expect(f.runtime.directoryEntries().find(item => item.sessionId === "dsh:cold")?.sessionName).toBe("实时标题");
    expect((await f.runtime.catalog()).find(item => item.sessionId === "dsh:cold")?.name).toBe("实时标题");
  });

  it("resumes a blank browser draft that the sidebar deliberately hides", async () => {
    const f = discoveryFixture();
    // A brand new browser Session has no content yet: native `blank` is true.
    f.list([{ ...f.live("draft"), blank: true }]);
    await f.runtime.start();
    expect(f.runtime.directoryEntries()).toEqual([]);
    expect(await f.runtime.catalog()).toEqual([]);
    // The phone can still hold its id (last selection, fork, web link) and reopen it.
    await f.runtime.activate({ type: "resume", sessionId: "dsh:draft" });
    expect(f.runtime.directoryEntries().map(item => item.sessionId)).toEqual(["dsh:draft"]);
    expect(await f.runtime.catalog()).toEqual([]);
  });

  it("syncs title control baselines before discovery and fences stale updates and list hints", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true), f.live("idle")]);
    const starting = f.runtime.start();
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    control.frame({ type: "baseline", value: { projections: { busy: { asOfSeq: 10, values: { title: "基线标题" } }, idle: { asOfSeq: 10, values: { title: "未打开的会话" } } } } });
    await starting;
    expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("基线标题");
    control.frame({ type: "projection", sessionId: "busy", key: "title", seq: 12, value: "自动生成的标题" });
    control.frame({ type: "projection", sessionId: "busy", key: "title", seq: 11, value: "旧标题" });
    expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("自动生成的标题");
    expect(await f.runtime.catalog()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "dsh:busy", name: "自动生成的标题" }),
      expect.objectContaining({ sessionId: "dsh:idle", name: "未打开的会话" }),
    ]));
    expect(f.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "runtime.metadata", metadata: expect.objectContaining({ sessionName: "自动生成的标题" }) }) }));
    control.frame({ type: "projection", sessionId: "busy", key: "title", seq: 13, value: null });
    expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("");
    expect((await f.runtime.catalog()).find(item => item.sessionId === "dsh:busy")?.name).toBe("");
    control.frame({ type: "projection", sessionId: "idle", key: "title", seq: 14, value: { invalid: true } });
    expect((await f.runtime.catalog()).find(item => item.sessionId === "dsh:idle")?.name).toBe("未打开的会话");
    f.list([{ ...f.live("busy", true), projections: { kind: "sequenced", asOfSeq: 1, values: { title: "重连标题" } } }]);
    f.client.onReconnect?.();
    f.subscriptions[0]!.frame({ type: "baseline", value: { archivedSessionIds: [] } });
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("重连标题"));
  });

  it("recovers a failed title control stream and clears absent title capabilities in complete baselines", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true), f.live("idle")]); await f.runtime.start();
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    vi.useFakeTimers();
    try {
      control.fail!(new Error("control interrupted"));
      await vi.advanceTimersByTimeAsync(2_000);
      const replacement = f.subscriptions.filter(item => item.method === "session/control" && !item.closed).at(-1)!;
      expect(replacement).not.toBe(control);
      replacement.frame({ type: "baseline", value: { projections: { busy: { asOfSeq: 10, values: {} }, idle: { asOfSeq: 10, values: { title: "恢复后的目录标题" } } } } });
      expect(f.runtime.directoryEntries()[0]?.sessionName).toBeUndefined();
      expect((await f.runtime.catalog()).find(item => item.sessionId === "dsh:busy")?.name).toBe("");
      expect((await f.runtime.catalog()).find(item => item.sessionId === "dsh:idle")?.name).toBe("恢复后的目录标题");
    } finally { vi.useRealTimers(); }
  });

  it("syncs durable title events and normalized rename acknowledgements to the catalog", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    f.follows()[0]!.frame({ type: "event", event: { seq: 1, time: 1000, type: "session/title", data: { title: "日志中的标题" } } });
    expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("日志中的标题");
    expect((await f.runtime.catalog())[0]?.name).toBe("日志中的标题");
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/rename" ? Promise.resolve({ title: "服务端规范化标题", seq: 2 }) : base(method, args));
    f.runtime.dispatchCommand("dsh:browser", "rename", { type: "slash.execute", name: "name", args: "请求的标题" });
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.sessionName).toBe("服务端规范化标题"));
    expect((await f.runtime.catalog())[0]?.name).toBe("服务端规范化标题");
  });

  it("reports the session's own model selection and thinking level instead of the deployment default", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]);
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") return { default: { provider: "custom", model: "gpt-6-astra" }, groups: [
        { id: "custom", name: "Custom", models: [{ id: "gpt-6-astra", name: "GPT-6 Astra" }] },
        { id: "deepseek-official", name: "DeepSeek", models: [{ id: "deepseek-flash", name: "DeepSeek V4.1 Flash", reasoning: {
          efforts: [{ id: "high", name: "高" }, { id: "low", name: "低" }], defaultEffort: "high",
        } }] },
      ] };
      return base(method, args);
    });
    await f.runtime.start();
    // 还没有选择投影时，只有部署默认值可以显示。
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.model).toEqual({ provider: "custom", id: "gpt-6-astra", name: "GPT-6 Astra" }));
    expect(f.runtime.directoryEntries()[0]?.thinkingLevel).toBeUndefined();
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    control.frame({ type: "projection", sessionId: "busy", key: "modelSelection", seq: 5, value: {
      lastUsed: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" },
      next: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" },
    } });
    const entry = () => f.runtime.directoryEntries()[0];
    expect(entry()?.model).toEqual({ provider: "deepseek-official", id: "deepseek-flash", name: "DeepSeek V4.1 Flash" });
    expect(entry()?.thinkingLevel).toBe("high");
    expect(f.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "runtime.metadata",
      metadata: expect.objectContaining({ thinkingLevel: "high" }) }) }));
    // 重新读目录（手机重连时会做）不能把会话模型改回部署默认值。
    f.runtime.announce();
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith("models/catalog", {}));
    await Promise.resolve();
    expect(entry()?.model?.id).toBe("deepseek-flash");
    // 迟到的旧投影不能覆盖更新的事实。
    control.frame({ type: "projection", sessionId: "busy", key: "modelSelection", seq: 4, value: {
      lastUsed: { provider: "custom", model: "gpt-6-astra" }, next: { provider: "custom", model: "gpt-6-astra" },
    } });
    expect(entry()?.model?.id).toBe("deepseek-flash");
    // 待生效的选择（next）优先于上次请求用的选择（lastUsed）。
    control.frame({ type: "projection", sessionId: "busy", key: "modelSelection", seq: 6, value: {
      lastUsed: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "high" },
      next: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "low" },
    } });
    expect(entry()?.thinkingLevel).toBe("low");
  });

  it("applies the selection carried by a follow snapshot for a resumed session", async () => {
    const f = discoveryFixture(); f.list([f.live("cold")]);
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") return { default: { provider: "custom", model: "gpt-6-astra" }, groups: [
        { id: "deepseek-official", models: [{ id: "deepseek-flash", name: "DeepSeek V4.1 Flash" }] },
      ] };
      return base(method, args);
    });
    await f.runtime.start();
    await f.runtime.activate({ type: "resume", sessionId: "dsh:cold" });
    const follow = f.follows().find(item => (item.args.request as { address: { sessionId: string } }).address.sessionId === "cold")!;
    follow.frame({ type: "snapshot", header: { cwd: "D:/work", createdAt: 1000 }, cursor: -1, records: [], projections: {
      asOfSeq: 3, values: { modelSelection: {
        lastUsed: { provider: "deepseek-official", model: "deepseek-flash", reasoningEffort: "medium" }, next: null,
      } },
    } });
    const entry = f.runtime.directoryEntries().find(item => item.sessionId === "dsh:cold");
    expect(entry?.model).toEqual({ provider: "deepseek-official", id: "deepseek-flash", name: "DeepSeek V4.1 Flash" });
    expect(entry?.thinkingLevel).toBe("medium");
  });

  it("takes the normalized selection returned by /model and /thinking", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]);
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") return { default: { provider: "custom", model: "gpt-6-astra" }, groups: [
        { id: "custom", models: [{ id: "gpt-6-astra", name: "GPT-6 Astra", reasoning: { efforts: [{ id: "high", name: "高" }, { id: "max", name: "最高" }] } }] },
      ] };
      if (method === "session/selectModel") {
        const request = (args as { request: { provider: string; model: string; reasoningEffort?: string } }).request;
        return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : { reasoningEffort: "high" }) } };
      }
      return base(method, args);
    });
    await f.runtime.start();
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.model?.id).toBe("gpt-6-astra"));
    f.runtime.dispatchCommand("dsh:busy", "thinking", { type: "slash.execute", name: "thinking", args: "max" });
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.thinkingLevel).toBe("max"));
    f.runtime.dispatchCommand("dsh:busy", "model", { type: "slash.execute", name: "model", args: JSON.stringify({ provider: "custom", model: "gpt-6-astra", reasoningEffort: "high" }) });
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.thinkingLevel).toBe("high"));
  });

  it("confirms permissions during an active turn and retains native refusals", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]);
    const base = f.request.getMockImplementation()!;
    let profile = "workspace-write"; let seq = 10; let fail = false;
    f.request.mockImplementation(async (method, args) => {
      if (method === "permissionPresets/catalog") return { options: [{ value: "workspace-write", name: "Workspace" }, { value: "danger-full-access", name: "Full" }] };
      if (method === "session/projections") return { asOfSeq: seq, values: { permissions: { currentValue: profile } } };
      if (method === "commands/execute") {
        if (fail) return { result: { kind: "error", text: "native refusal" } };
        profile = "danger-full-access"; seq++;
        return { commandId: "native", result: { kind: "success" } };
      }
      return base(method, args);
    });
    await f.runtime.start();
    await vi.waitFor(() => expect(f.runtime.directoryEntries()[0]?.permissions?.profile).toBe(profile));
    expect(f.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "runtime.capabilities", capabilities: expect.objectContaining({ commands: expect.arrayContaining([expect.objectContaining({ name: "permission-preset" })]) }) }) }));
    const apply = (id: string, value: string) => f.runtime.dispatchCommand("dsh:browser", id, { type: "permissions.update", settingId: "permission-preset", value });
    const result = (id: string) => f.events.find(item => item.event.type === "command.result" && item.event.commandId === id)?.event;
    apply("busy", "danger-full-access");
    await vi.waitFor(() => expect(result("busy")).toMatchObject({ ok: true }));
    // SC73: the active turn remains running while subsequent permissions change.
    expect(f.runtime.directoryEntries()[0]?.status).toBe("running");
    f.emit("api-session/status", "browser", false);
    apply("invalid", "arbitrary");
    await vi.waitFor(() => expect(result("invalid")).toMatchObject({ ok: false }));
    apply("write", "danger-full-access");
    await vi.waitFor(() => expect(result("write")).toMatchObject({ ok: true }));
    expect(f.request).toHaveBeenCalledWith("commands/execute", { agentId: "browser", line: "/permission danger-full-access", submittedAttachments: [] });
    expect(f.request.mock.calls.some(([method]) => method === "session/prompt")).toBe(false);
    expect(f.runtime.directoryEntries()[0]?.permissions).toMatchObject({ profile: "danger-full-access", sandbox: "unknown" });
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    control.frame({ type: "projection", sessionId: "browser", key: "permissions", value: { currentValue: "workspace-write" }, seq: 12 });
    control.frame({ type: "projection", sessionId: "browser", key: "permissions", value: { currentValue: "danger-full-access" }, seq: 11 });
    expect(f.runtime.directoryEntries()[0]?.permissions?.profile).toBe("workspace-write");
    const follow = f.follows()[0]!;
    follow.frame({ type: "event", event: { seq: 0, time: 1, type: "sandbox/mode", data: { mode: "danger-full-access" } } });
    follow.frame({ type: "event", event: { seq: 1, time: 2, type: "approval/policy", data: { policy: "never" } } });
    expect(f.runtime.directoryEntries()[0]?.permissions).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
    fail = true; apply("refusal", "danger-full-access");
    await vi.waitFor(() => expect(result("refusal")).toMatchObject({ ok: false, error: "native refusal" }));
  });
  it("keeps recovery active until a valid current follow snapshot and isolates catalog recovery", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]);
    const base = f.request.getMockImplementation()!; let badSkills = true; let badModels = true;
    f.request.mockImplementation(async (method, args) => {
      if (method === "skills/list" && badSkills) throw new Error("skills unavailable");
      if (method === "models/catalog" && badModels) throw new Error("models unavailable");
      return base(method, args);
    });
    await f.runtime.start();
    const codes = () => f.events.filter(({event}) => event.type === "notification.source").at(-1)!.event;
    await vi.waitFor(() => expect(codes()).toMatchObject({ notifications: expect.arrayContaining([
      expect.objectContaining({code: "dsh.skills"}), expect.objectContaining({code: "dsh.models"}),
    ]) }));
    const old = f.follows()[0]!; f.client.onReconnect?.();
    expect(codes()).toMatchObject({ notifications: expect.arrayContaining([expect.objectContaining({code: "dsh.recovery"})]) });
    const snapshot = { type: "snapshot", header: {createdAt: 1000, cwd: "D:/work"}, cursor: -1, records: [] };
    old.frame(snapshot);
    f.subscriptions.find(item => item.method === "workspace/follow")!.frame({ type: "baseline", value: {archivedSessionIds: []} });
    await vi.waitFor(() => expect(f.follows()).toHaveLength(1));
    f.follows()[0]!.frame({ type: "snapshot" });
    expect(codes()).toMatchObject({ notifications: expect.arrayContaining([expect.objectContaining({code: "dsh.recovery"})]) });
    f.follows()[0]!.frame(snapshot);
    expect(codes()).toMatchObject({ notifications: expect.not.arrayContaining([expect.objectContaining({code: "dsh.recovery"})]) });
    badSkills = false; f.runtime.syncNotifications("dsh:browser");
    await vi.waitFor(() => expect(codes()).toMatchObject({ notifications: [expect.objectContaining({code: "dsh.models"})] }));
    badModels = false; f.runtime.syncNotifications("dsh:browser");
    await vi.waitFor(() => expect(codes()).toMatchObject({ notifications: [] }));
  });
  it("only follows working ordinary Agents and keeps resumable cold and idle sessions in the catalog", async () => {
    const f = discoveryFixture();
    f.list([f.live("busy", true), f.live("idle"), { ...f.live("cold"), agentAvailable: false }, f.live("archived"), { ...f.live("child"), origin: "subagent" }, { ...f.live("side"), origin: "side", parentSessionId: "busy" }, { ...f.live("rewound"), origin: "rewind", parentSessionId: "busy" }]);
    await f.runtime.start();
    expect(f.runtime.directoryEntries()).toEqual([
      expect.objectContaining({ sessionId: "dsh:busy", status: "running", sessionName: "Title busy" }),
    ]);
    expect(f.follows()).toHaveLength(1);
    expect((await f.runtime.catalog()).map(item => item.sessionId)).toEqual(["dsh:busy", "dsh:idle", "dsh:cold", "dsh:rewound"]);
    expect(f.request.mock.calls.some(([method]) => method === "session/create" || method === "workspace/create")).toBe(false);
    expect(f.metadata).toHaveBeenCalled();
  });

  // S33 / SC52: child work is a display-only inventory on the parent, not a new
  // runtime, a main turn, or an inferred terminal outcome. Reannounce recovers it.
  it("publishes bounded child task facts without changing parent admission or exposing native payloads", async () => {
    const f = discoveryFixture();
    f.list([f.live("parent", true)]); await f.runtime.start();
    const inventory = () => f.events.flatMap(({ event, runtimeId }) => runtimeId === "dsh:parent" && event.type === "execution.tasks" ? [event.tasks] : []).at(-1)!;
    f.emit("api-session/added", { ...f.live("child", true), origin: "subagent", parentSessionId: "parent", prompt: "private instruction", result: "private result" });
    expect(inventory()).toMatchObject({ availability: "unknown", truncated: true, items: [{ id: "child", title: "Title child", kind: "subagent", status: "running" }] });
    expect(JSON.stringify(inventory())).not.toContain("private");
    f.emit("api-session/status", "parent", false);
    expect(f.runtime.directoryEntries()[0]?.status).toBe("idle");
    expect(inventory().items[0]?.status).toBe("running");
    f.emit("api-session/status", "child", false);
    expect(inventory().items[0]?.status).toBe("idle");
    f.emit("api-session/removed", "child");
    expect(inventory().items[0]?.status).toBe("unknown");
    const before = f.events.length; f.runtime.announce();
    expect(f.events.slice(before).some(({ event }) => event.type === "execution.tasks")).toBe(true);
    expect(f.runtime.directoryEntries().map(item => item.sessionId)).toEqual(["dsh:parent"]);
    f.client.onDiagnostic?.({ event: "socket.closed" });
    expect(inventory()).toMatchObject({ availability: "unknown", truncated: false, items: [{ id: "child" }] });
  });

  it("uses the DSH control catalog for membership, including cold descendants, and registry rows for activity", async () => {
    const f = discoveryFixture();
    const child = { ...f.live("child", true), origin: "subagent", parentSessionId: "parent" };
    f.list([f.live("parent", true), child]);
    const cold = deferred<unknown>();
    const exact = (asOfSeq: number, subagentCatalog: unknown[]) => ({ kind: "sequenced", asOfSeq, values: { subagentCatalog } });
    const oldRequest = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/projections" && (args as { request: { sessionId: string } }).request.sessionId === "cold"
      ? cold.promise : oldRequest(method, args));
    await f.runtime.start();
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    const inventory = () => f.events.flatMap(({ event, runtimeId }) => runtimeId === "dsh:parent" && event.type === "execution.tasks" ? [event.tasks] : []).at(-1)!;
    const entry = (id: string, mode = "continuable") => ({ id, mode, createdAt: 1, label: `Label ${id}`, prompt: "do not forward" });
    control.frame({ type: "baseline", value: { projections: {
      parent: exact(4, [entry("child"), entry("cold")]), child: exact(0, []),
    } } });
    expect(inventory()).toMatchObject({ availability: "unknown", truncated: true, items: [{ id: "child", status: "running" }, { id: "cold", status: "unknown" }] });
    expect(f.request).toHaveBeenCalledWith("session/projections", { request: { sessionId: "cold" } });
    cold.resolve(exact(2, [entry("external", "external")]));
    await vi.waitFor(() => expect(inventory()).toEqual({ availability: "ready", truncated: false, items: [
      { id: "child", title: "Label child", kind: "subagent", status: "running" },
      { id: "cold", title: "Label cold", kind: "subagent", status: "unknown" },
      { id: "external", parentId: "cold", title: "Label external", kind: "subagent", status: "unknown" },
    ] }));
    expect(f.request).not.toHaveBeenCalledWith("session/projections", { request: { sessionId: "external" } });
    f.emit("api-session/status", "child", false);
    expect(inventory().items[0]?.status).toBe("idle");
    f.emit("api-session/removed", "child");
    expect(inventory()).toMatchObject({ availability: "ready", items: [{ id: "child", status: "unknown" }, { id: "cold" }, { id: "external" }] });
    control.frame({ type: "projection", sessionId: "parent", seq: 3, changes: [{ key: "subagentCatalog", val: [] }] });
    expect(inventory().items).toHaveLength(3);
    control.frame({ type: "projection", sessionId: "parent", seq: 5, changes: [{ key: "subagentCatalog", val: [] }] });
    expect(inventory()).toEqual({ availability: "ready", truncated: false, items: [] });
    control.frame({ type: "projection", sessionId: "parent", seq: 6, changes: [{ key: "subagentCatalog", val: [entry("new", "external")] }] });
    expect(inventory()).toMatchObject({ availability: "ready", truncated: false, items: [{ id: "new", status: "unknown" }] });
    control.frame({ type: "projection", sessionId: "parent", seq: 7, key: "subagentCatalog", value: [] });
    expect(inventory()).toEqual({ availability: "ready", truncated: false, items: [] });
  });

  it("does not restore task completeness from a stale cold read after disconnection", async () => {
    const f = discoveryFixture();
    const cold = deferred<unknown>();
    const oldRequest = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/projections" ? cold.promise : oldRequest(method, args));
    f.list([f.live("parent", true)]);
    await f.runtime.start();
    const control = f.subscriptions.find(item => item.method === "session/control")!;
    control.frame({ type: "baseline", value: { projections: { parent: { asOfSeq: 1, values: { subagentCatalog: [{ id: "cold", mode: "one-shot" }] } } } } });
    f.client.onDiagnostic?.({ event: "socket.closed" });
    const before = f.events.length;
    cold.resolve({ kind: "sequenced", asOfSeq: 1, values: { subagentCatalog: [] } });
    await new Promise<void>(done => setImmediate(done));
    expect(f.events.slice(before).filter(({ event }) => event.type === "execution.tasks")).toEqual([]);
  });

  it("does not add subagent runs or replacement blank drafts to the ordinary sidebar after each prompt", async () => {
    const f = discoveryFixture();
    const parent = f.live("parent", true);
    let rows: Record<string, unknown>[] = [parent];
    f.list(rows); await f.runtime.start();
    for (let turn = 1; turn <= 3; turn++) {
      rows = [...rows, { ...f.live(`child-${turn}`, true), origin: "subagent", parentSessionId: "parent", blank: false }, { ...f.live(`draft-${turn}`), blank: true }];
      f.list(rows);
      f.emit("api-session/added", rows.at(-2));
      f.emit("api-session/added", rows.at(-1));
      expect((await f.runtime.catalog()).map(item => item.sessionId)).toEqual(["dsh:parent"]);
      expect(f.runtime.directoryEntries().map(item => item.sessionId)).toEqual(["dsh:parent"]);
    }
    await expect(f.runtime.activate({ type: "resume", sessionId: "dsh:child-1" })).rejects.toThrow("找不到");
    expect(f.request.mock.calls.some(([method, args]) => method === "session/create" && (args as { request?: { sessionId?: string } }).request?.sessionId === "child-1")).toBe(false);
  });

  it("follows a browser Agent once it starts working, shares both directions, and keeps it online after it finishes", async () => {
    const f = discoveryFixture(); await f.runtime.start();
    f.emit("api-session/added", f.live("browser"));
    f.emit("api-session/added", f.live("browser"));
    expect(f.follows()).toHaveLength(0);
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false);
    f.emit("api-session/status", "browser", true);
    expect(f.follows()).toHaveLength(1);
    expect(f.runtime.directoryEntries()[0]?.status).toBe("running");
    const follow = f.follows()[0]!;
    follow.frame({ type: "event", event: { seq: 0, time: 1000, type: "user/message", data: { role: "user", source: { kind: "user", rpcId: "web-1" }, content: [{ type: "text", text: "from browser" }] } } });
    expect(f.events).toContainEqual(expect.objectContaining({ runtimeId: "dsh:browser", event: expect.objectContaining({ type: "session.patch", entries: [expect.objectContaining({ data: { message: expect.objectContaining({ content: [{ type: "text", text: "from browser" }] }) } })], live: expect.objectContaining({ messages: [] }) }) }));
    expect(f.runtime.dispatchCommand("dsh:browser", "mobile-1", { type: "user_message", text: "from phone", messageId: "mobile-1" })).toBe("handled");
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith("session/prompt", { request: expect.objectContaining({ sessionId: "browser", content: [{ type: "text", text: "from phone" }] }) }));
    f.emit("api-session/status", "browser", false);
    expect(f.runtime.directoryEntries()[0]?.status).toBe("idle");
    f.emit("api-session/removed", "browser");
    expect(f.runtime.directoryEntries()).toEqual([]);
    expect(f.offline).toHaveBeenCalledWith(expect.any(String), [expect.objectContaining({ runtimeId: "dsh:browser" })]);
    const count = f.events.length;
    follow.frame({ type: "event", event: { seq: 1, time: 1001, type: "turn/start", data: { turn: 1 } } });
    expect(f.events).toHaveLength(count);
  });

  it("reconciles missed additions and removals when the Web connection reconnects", async () => {
    const f = discoveryFixture(); f.list([f.live("old", true)]); await f.runtime.start();
    f.list([f.live("new", true), { ...f.live("old"), agentAvailable: false }]);
    f.client.onReconnect?.();
    f.subscriptions[0]!.frame({ type: "baseline", value: { archivedSessionIds: [] } });
    await vi.waitFor(() => expect(f.runtime.directoryEntries().map(item => item.sessionId)).toEqual(["dsh:new"]));
    expect(f.follows()).toHaveLength(1);
    expect(f.offline).toHaveBeenCalled();
  });

  it("does not let an older list response undo notifications received during that request", async () => {
    const f = discoveryFixture(); f.list([f.live("old")]); await f.runtime.start();
    const pending = deferred<unknown>();
    f.request.mockImplementationOnce(() => pending.promise);
    f.client.onReconnect?.();
    f.subscriptions[0]!.frame({ type: "baseline", value: { archivedSessionIds: [] } });
    expect(f.follows()).toHaveLength(0);
    f.emit("api-session/removed", "old");
    f.emit("api-session/added", f.live("new", true));
    pending.resolve({ items: [f.live("old")] });
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(4));
    expect(f.runtime.directoryEntries().map(item => item.sessionId)).toEqual(["dsh:new"]);
    expect(f.follows()).toHaveLength(1);
  });

  it("waits for the fresh archive baseline before following Agents after reconnect", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    f.client.onReconnect?.();
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2));
    expect(f.follows()).toHaveLength(0);
    f.subscriptions[0]!.frame({ type: "baseline", value: { archivedSessionIds: ["browser"] } });
    expect(f.follows()).toHaveLength(0);
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false);
  });

  it("reloads failed skills and model reads after the native session is verified on reconnect", async () => {
    const f = discoveryFixture();
    const baseRequest = f.request.getMockImplementation()!;
    let unavailable = true;
    f.request.mockImplementation((method, args) => {
      if (unavailable && ["skills/list", "models/catalog"].includes(method)) return Promise.reject(new Error("DSH Web is disconnected"));
      return baseRequest(method, args);
    });
    f.list([f.live("browser", true)]); await f.runtime.start();
    const notifications = () => f.events.map(({ event }) => event).filter(event => event.type === "notification.source").at(-1)?.notifications ?? [];
    await vi.waitFor(() => expect(notifications().map(item => item.code)).toEqual(expect.arrayContaining(["dsh.skills", "dsh.models"])));
    unavailable = false;
    const skillsReads = () => f.request.mock.calls.filter(([method]) => method === "skills/list").length;
    const before = skillsReads();
    f.client.onReconnect?.();
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2));
    expect(skillsReads()).toBe(before);
    f.subscriptions[0]!.frame({ type: "baseline", value: { archivedSessionIds: [] } });
    await vi.waitFor(() => expect(skillsReads()).toBe(before + 1));
    await vi.waitFor(() => expect(notifications().some(item => ["dsh.skills", "dsh.models"].includes(item.code))).toBe(false));
  });

  it("keeps a pending preview behind native membership and archive verification on reconnect", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: -1, records: [], assistantStream: { revision: 0 } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      f.runtime.dispatchCommand("dsh:browser", "pending-preview", {
        type: "session.sync", sessionId: "dsh:browser", syncId: "pending-preview", range: "preview",
      });
      expect(f.follows()).toHaveLength(1);
      f.client.onReconnect?.();
      expect(f.follows()).toHaveLength(0);
      await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2));
      f.subscriptions[0]!.frame({ type: "baseline", value: { archivedSessionIds: ["browser"] } });
      expect(f.follows()).toHaveLength(0);
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "command.result" && event.commandId === "pending-preview" && !event.ok)).toBe(true));
    } finally { clock.mockRestore(); }
  });

  it("retries a failed follow only after rechecking that its native Agent is still live", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    vi.useFakeTimers();
    try {
      f.follows()[0]!.fail!(new Error("follow interrupted"));
      expect(f.follows()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.follows()).toHaveLength(1);
      f.follows()[0]!.fail!(new Error("follow ended"));
      f.list([{ ...f.live("browser"), agentAvailable: false }]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.follows()).toHaveLength(0);
      expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("mirrors browser archive changes and keeps a quit Agent detached until it works again or the APP reopens it", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const workspace = f.subscriptions.find(item => item.method === "workspace/follow")!;
    workspace.frame({ type: "archived", archivedSessionIds: ["browser"] });
    expect(f.runtime.directoryEntries()).toEqual([]);
    expect(f.archives).toHaveBeenCalledWith("dsh:browser", true);
    workspace.frame({ type: "archived", archivedSessionIds: [] });
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(true);
    f.runtime.dispatchCommand("dsh:browser", "quit", { type: "slash.execute", name: "quit", args: "" });
    await vi.waitFor(() => expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false));
    // The work this Agent already had running is not new activity, so it stays detached.
    f.emit("api-session/added", f.live("browser", true));
    f.emit("api-session/status", "browser", true);
    f.client.onReconnect?.();
    workspace.frame({ type: "baseline", value: { archivedSessionIds: [] } });
    await vi.waitFor(() => expect(f.request.mock.calls.filter(([method]) => method === "session/list")).toHaveLength(2));
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false);
    workspace.frame({ type: "archived", archivedSessionIds: ["browser"] });
    workspace.frame({ type: "archived", archivedSessionIds: [] });
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false);
    // New browser work revives it without an APP action, and an explicit APP reopen always works.
    f.emit("api-session/status", "browser", false);
    f.emit("api-session/status", "browser", true);
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(true);
    f.runtime.dispatchCommand("dsh:browser", "quit", { type: "slash.execute", name: "quit", args: "" });
    await vi.waitFor(() => expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false));
    await f.runtime.activate({ type: "resume", sessionId: "dsh:browser" });
    expect(f.follows()).toHaveLength(1);
    expect(f.request.mock.calls.some(([method]) => method === "workspace/archiveSession")).toBe(false);
  });

  it("stops a running Agent before detaching on /quit and confirms the command first", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const order: string[] = [];
    f.runtime.setEventSink(event => { if (event.type === "command.result") order.push("result"); });
    f.runtime.onOffline = () => order.push("offline");
    f.runtime.dispatchCommand("dsh:browser", "quit", { type: "slash.execute", name: "quit", args: "" });
    await vi.waitFor(() => expect(f.runtime.ownsRuntime("dsh:browser")).toBe(false));
    expect(f.request).toHaveBeenCalledWith("session/cancel", { request: { sessionId: "browser" } });
    // runtime.offline 会让 APP 把这个 runtime 上未完成的命令记成 cancelled，
    // 所以成功回执必须排在 detach 之前。
    expect(order).toEqual(["result", "offline"]);
    // 重开时沿用发现流里最后一次原生 running，而不是因为本地会话已 detach 就报「空闲」。
    await f.runtime.activate({ type: "resume", sessionId: "dsh:browser" });
    expect(f.runtime.directoryEntries()[0]?.status).toBe("running");
  });

  it("keeps a running Agent attached and visible when native cancellation fails", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/cancel"
      ? Promise.reject(new Error("cancel refused"))
      : base(method, args));
    f.runtime.dispatchCommand("dsh:browser", "quit", { type: "slash.execute", name: "quit", args: "" });
    await vi.waitFor(() => expect(f.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
      type: "command.result", commandId: "quit", ok: false,
    }) })));
    expect(f.runtime.ownsRuntime("dsh:browser")).toBe(true);
    expect(f.offline).not.toHaveBeenCalled();
  });

  it("reuses the browser-discovered subscription when an APP activation races its creation event", async () => {
    const f = discoveryFixture(); await f.runtime.start();
    f.list([f.live("browser")]);
    const request = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "session/create") f.emit("api-session/added", f.live("browser"));
      return request(method, args);
    });
    await f.runtime.activate({ type: "resume", sessionId: "dsh:browser" });
    expect(f.follows()).toHaveLength(1);
    expect(f.subscriptions.filter(item => item.method === "session/follow")).toHaveLength(1);
  });

  it("ignores late discovery results and notifications after stop", async () => {
    const f = discoveryFixture();
    const pending = deferred<unknown>();
    f.request.mockImplementationOnce(() => pending.promise);
    const start = f.runtime.start();
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith("session/list", expect.anything()));
    await f.runtime.stop();
    pending.resolve({ items: [f.live("late")] }); await start;
    f.emit("api-session/added", f.live("later"));
    expect(f.runtime.directoryEntries()).toEqual([]);
    expect(f.follows()).toEqual([]);
    expect(f.subscriptions.every(item => item.closed)).toBe(true);
  });

  it("updates one live card per tool call before completion, including interleaved calls and empty name updates", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: -1, records: [] });
    follow.frame({ type: "assistant-stream", frame: { type: "start", attemptId: "attempt", time: 1001 } });
    const send = (id: string, argumentsDelta: string, name?: string) => follow.frame({ type: "assistant-stream",
      frame: { type: "chunk", attemptId: "attempt", chunk: { type: "tool-call-delta", id, argumentsDelta, ...(name ? { name } : {}) } } });
    const content = () => {
      const event = f.events.filter(({ event }) => event.type === "session.tools.produced").at(-1)?.event;
      if (event?.type !== "session.tools.produced") throw new Error("missing inventory page");
      return event.page.tools;
    };
    send("pwsh-1", '{"command":', "pwsh");
    send("pwsh-1", '"Get-');
    expect(content()).toMatchObject([{ tool: { toolCallId: "pwsh-1" }, toolName: "pwsh" }]);
    send("pwsh-2", '{"command":"pwd"}', "pwsh");
    send("pwsh-1", 'Location"}');
    send("pwsh-2", "", "functions.pwsh");
    expect(content()).toMatchObject([
      { tool: { toolCallId: "pwsh-1" }, toolName: "pwsh" },
      { tool: { toolCallId: "pwsh-2" } },
    ]);
    expect(JSON.stringify(f.events)).not.toContain("Get-Location");
    expect(JSON.stringify(f.events)).not.toContain('"arguments":');
  });

  it("combines live text and reasoning fragments while preserving whitespace and block boundaries", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: -1, records: [] });
    follow.frame({ type: "assistant-stream", frame: { type: "start", attemptId: "attempt", time: 1001 } });
    const chunks = [
      { type: "reasoning-delta", text: "先" },
      { type: "reasoning-delta", text: "检查。\n" },
      { type: "text-delta", text: "Hello" },
      { type: "text-delta", text: " " },
      { type: "text-delta", text: "world\n\n" },
      { type: "text-delta", text: "下一段。" },
      { type: "reasoning-delta", text: "再确认" },
      { type: "text-delta", text: "完成。" },
    ];
    chunks.forEach((chunk, index) => {
      follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", index, chunk } });
    });
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)?.event).toMatchObject({
      live: { messages: [expect.objectContaining({ message: expect.objectContaining({ content: [
        { type: "thinking", text: "先检查。\n" },
        { type: "text", text: "Hello world\n\n下一段。" },
        { type: "thinking", text: "再确认" },
        { type: "text", text: "完成。" },
      ] }) })] },
    });
  });

  it("restores an in-progress browser reply and replays it when the APP opens the discovered session", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 0,
      records: [{ type: "event", event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } }],
      assistantStream: { revision: 2, activeAttempt: { attemptId: "attempt-1", turn: 1, step: 1, nextIndex: 1, startedAfterSeq: 0,
        stream: [{ time: 1001, chunk: { type: "text-delta", text: "already sent " } }] } } });
    follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt-1", index: 1, chunk: { type: "text-delta", text: "and still streaming" } } });
    f.events.length = 0;
    f.runtime.dispatchCommand("dsh:browser", "sync", { type: "session.sync", sessionId: "dsh:browser", syncId: "sync", range: "preview" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot")).toBe(true));
    const restored = f.events.find(({ event }) => event.type === "session.snapshot")?.event;
    expect(restored).toMatchObject({ live: { messages: [expect.objectContaining({ message: expect.objectContaining({ messageId: "attempt-1", content: [{ type: "text", text: "already sent and still streaming" }] }) })] } });
    follow.frame({ type: "assistant-stream", frame: { type: "end", attemptId: "attempt-1", outcome: { kind: "committed", seq: 1 } } });
    // An ended but uncommitted attempt stays recoverable until its canonical record arrives.
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)?.event).toMatchObject({ live: { messages: [expect.objectContaining({ finished: true })] } });
    follow.frame({ type: "event", event: { seq: 1, time: 1090, type: "assistant/message", data: { message: { id: "native-1", content: [{ type: "text", text: "already sent and still streaming" }] } } } });
    const commit = f.events.filter(({ event }) => event.type === "session.patch").at(-1)?.event;
    expect(commit).toMatchObject({ entries: [expect.objectContaining({ entryId: "dsh:browser:web:1" })], live: { messages: [] } });
    follow.frame({ type: "event", event: { seq: 2, time: 1100, type: "turn/end", data: { turn: 1 } } });
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)?.event).toMatchObject({ live: { turn: expect.objectContaining({ durationMs: expect.any(Number) }), messages: [] } });
  });

  // MSG-RENDER-01: prefix replay, live completion and durable history all retain the same media order.
  it("restores DSH media at its block boundary without exposing attachment data", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    const image = { type: "image", attachment: { id: "private-image" } };
    const file = { type: "file", attachment: { id: "private-file", name: "private-path" } };
    const before = { type: "text", text: "before" }, after = { type: "text", text: "after" };
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 0,
      records: [{ type: "event", event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } }],
      assistantStream: { revision: 2, activeAttempt: { attemptId: "media", turn: 1, step: 1, nextIndex: 2, startedAfterSeq: 0,
        stream: [{ time: 1001, chunk: { type: "text-delta", text: "before" } },
          { time: 1002, chunk: { type: "block-end", block: image } }] } } });
    for (const [index, chunk] of [[2, { type: "block-end", block: file }], [3, { type: "text-delta", text: "after" }]] as const) {
      follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "media", index, chunk } });
    }
    const expected = [before, { type: "render", renderKind: "image", text: "图片内容暂不可显示" },
      { type: "render", renderKind: "document", text: "附件内容暂不可显示" }, after];
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)?.event).toMatchObject({
      live: { messages: [{ message: { messageId: "media", content: expected } }] },
    });
    follow.frame({ type: "assistant-stream", frame: { type: "end", attemptId: "media", outcome: { kind: "committed", seq: 1 } } });
    follow.frame({ type: "event", event: { seq: 1, time: 1090, type: "assistant/message", data: { message: { id: "native", content: [before, image, file, after] } } } });
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)?.event).toMatchObject({
      display: { entries: [{ message: { content: expected } }] }, live: { messages: [] },
    });
    expect(JSON.stringify(f.events)).not.toMatch(/private-image|private-file|private-path/);
  });

  it("repairs silently missed native completion on a periodic check and rejects the replaced follow's late frames", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const opening = f.follows()[0]!;
    const record = (seq: number, type: string, data: unknown) => ({ event: { seq, time: 1000 + seq, type, data } });
    opening.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 0, records: [record(0, "turn/start", { turn: 1 })],
      assistantStream: { activeAttempt: { attemptId: "attempt", stream: [{ time: 1001, chunk: { type: "text-delta", text: "partial" } }] } } });
    const original = f.events.filter(({ event }) => event.type === "session.patch").at(-1)!.event;
    if (original.type !== "session.patch") throw new Error("missing baseline");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      f.runtime.dispatchCommand("dsh:browser", "check", { type: "session.sync", sessionId: "dsh:browser", syncId: "check", range: "preview",
        knownState: { epoch: original.source.epoch, seq: original.seq, head: original.head } });
      const fresh = f.follows()[0]!;
      expect(fresh).not.toBe(opening);
      // The native source contains completion, but its previous notifications never reached adapter.
      fresh.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 2, records: [record(0, "turn/start", { turn: 1 }),
        record(1, "assistant/message", { message: { id: "native", content: [{ type: "text", text: "complete" }] } }),
        record(2, "turn/end", { turn: 1 })], assistantStream: { revision: 3 } });
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "check")).toBe(true));
      const repaired = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "check")!.event;
      expect(repaired).toMatchObject({ source: { ready: true }, live: { complete: true, turn: null, messages: [] } });
      if (repaired.type !== "session.snapshot") throw new Error("missing repair");
      expect(repaired.entries.some(entry => entry.entryId === "dsh:browser:web:1")).toBe(true);
      const count = f.events.length;
      opening.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", chunk: { type: "text-delta", text: "late" } } });
      expect(f.events).toHaveLength(count);
      clock.mockReturnValue(Date.now() + 16_000);
      f.runtime.dispatchCommand("dsh:browser", "same", { type: "session.sync", sessionId: "dsh:browser", syncId: "same", range: "preview",
        knownState: { epoch: repaired.source!.epoch, seq: repaired.source!.seq, head: repaired.checkpoint!.head } });
      f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 2, records: [record(0, "turn/start", { turn: 1 }),
        record(1, "assistant/message", { message: { id: "native", content: [{ type: "text", text: "complete" }] } }),
        record(2, "turn/end", { turn: 1 })], assistantStream: { revision: 3 } });
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "same" && event.selection === "unchanged")).toBe(true));
    } finally { clock.mockRestore(); }
  });

  // DSH-LIVE-01: a running turn's missing native accumulator is unknown, not deletion.
  // Keep its verified prefix and indices until a complete replay or terminal history arrives.
  it.each(["prefix", "completed", "next-turn"])("retains text through a missing-prefix check and accepts %s recovery", async recovery => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const record = (seq: number, type: string, data: unknown) => ({ event: { seq, time: 1000 + seq, type, data } });
    const records = [record(0, "turn/start", { turn: 1 })];
    const active = { revision: 2, activeAttempt: { attemptId: "attempt", stream: [{ time: 1001, chunk: { type: "text-delta", text: "prefix" } }] } };
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records, assistantStream: active });
    const baseline = f.events.filter(({ event }) => event.type === "session.patch").at(-1)!.event;
    if (baseline.type !== "session.patch") throw new Error("missing baseline");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      f.runtime.dispatchCommand("dsh:browser", "check", { type: "session.sync", sessionId: "dsh:browser", syncId: "check", range: "preview",
        knownState: { epoch: baseline.source.epoch, seq: baseline.seq, head: baseline.head } });
      const fresh = f.follows()[0]!;
      const before = f.events.length;
      fresh.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records, assistantStream: { revision: 4 } });
      const latest = f.events.filter(({ event }) => event.type === "session.patch").at(-1)!.event;
      expect(latest).toMatchObject({ live: { messages: [expect.objectContaining({
        message: expect.objectContaining({ content: [{ type: "text", text: "prefix" }] }),
      })] } });
      expect(f.events.slice(before).some(({ event }) => event.type === "session.snapshot" && event.syncId === "check")).toBe(false);
      // New contiguous chunks still append to the retained native identity.
      fresh.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", index: 1, chunk: { type: "text-delta", text: " suffix" } } });
      expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)!.event).toMatchObject({
        live: { messages: [expect.objectContaining({ message: expect.objectContaining({ content: [{ type: "text", text: "prefix suffix" }] }) })] },
      });
      const finalRecords = recovery === "prefix" ? records : [...records,
        record(1, "assistant/message", { message: { id: "native", content: [{ type: "text", text: "prefix suffix" }] } }),
        record(2, "turn/end", { turn: 1 }), ...(recovery === "next-turn" ? [record(3, "turn/start", { turn: 2 })] : [])];
      const assistantStream = recovery === "prefix" ? { revision: 5, activeAttempt: { attemptId: "attempt",
        stream: [{ time: 1001, chunk: { type: "text-delta", text: "prefix suffix" } }] } } : { revision: 5 };
      fresh.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: finalRecords.length - 1, records: finalRecords, assistantStream });
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "check")).toBe(true));
      const checkpoint = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "check")!.event;
      expect(checkpoint).toMatchObject({ source: { ready: true }, live: { complete: true } });
      if (checkpoint.type !== "session.snapshot") throw new Error("missing recovery");
      expect(checkpoint.live?.messages.length).toBe(recovery === "prefix" ? 1 : 0);
      if (recovery !== "prefix") expect(checkpoint.entries.some(entry => entry.entryId === "dsh:browser:web:1")).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it("retries an unresolved stream-prefix check after its recovery deadline", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const records = [{ event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } }];
    const opening = { type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records,
      assistantStream: { revision: 2, activeAttempt: { attemptId: "attempt", stream: [{ time: 1001, chunk: { type: "text-delta", text: "prefix" } }] } } };
    f.follows()[0]!.frame(opening);
    vi.useFakeTimers({ now: Date.now() + 16_000 });
    try {
      const sync = (id: string) => f.runtime.dispatchCommand("dsh:browser", id, { type: "session.sync", sessionId: "dsh:browser", syncId: id, range: "preview" });
      sync("missing");
      const first = f.follows()[0]!;
      first.frame({ ...opening, assistantStream: { revision: 4 } });
      await vi.advanceTimersByTimeAsync(15_001);
      expect(f.events.some(({ event }) => event.type === "command.result" && event.commandId === "missing" && !event.ok)).toBe(true);
      sync("retry");
      const retry = f.follows()[0]!;
      expect(retry).not.toBe(first);
      retry.frame(opening);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "retry")).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  // DSH-HISTORY-01: a healthy subscription is not a pending recovery snapshot. Native
  // event/chunk gaps must actually reopen follow, then accept later history and streaming.
  it.each(["durable", "assistant"])("reopens follow after a %s sequence gap and resumes new replies", async gap => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const record = (seq: number, type: string, data: unknown) => ({ event: { seq, time: 1000 + seq, type, data } });
    const original = f.follows()[0]!;
    original.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records: [record(0, "turn/start", { turn: 1 })],
      assistantStream: { revision: 2, activeAttempt: { attemptId: "attempt", stream: [{ time: 1001, chunk: { type: "text-delta", text: "prefix" } }] } } });
    if (gap === "durable") original.frame({ type: "event", ...record(2, "custom", {}) });
    else original.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", index: 2,
      chunk: { type: "text-delta", text: "late" } } });
    const fresh = f.follows()[0]!;
    expect(fresh).not.toBe(original);
    const before = f.events.length;
    original.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", index: 1,
      chunk: { type: "text-delta", text: " stale" } } });
    expect(f.events).toHaveLength(before);
    fresh.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 2, records: [record(0, "turn/start", { turn: 1 }),
      record(1, "custom", {}), record(2, "custom", {})], assistantStream: { revision: 4, activeAttempt: { attemptId: "attempt",
        stream: [{ time: 1001, chunk: { type: "text-delta", text: "prefix" } },
          { time: 1002, chunk: { type: "text-delta", text: " recovered" } }] } } });
    fresh.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", index: 2,
      chunk: { type: "text-delta", text: " next" } } });
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)!.event).toMatchObject({
      source: { ready: true }, live: { complete: true, messages: [expect.objectContaining({
        message: expect.objectContaining({ content: [{ type: "text", text: "prefix recovered next" }] }),
      })] },
    });
    fresh.frame({ type: "event", ...record(3, "assistant/message", { message: { id: "native", content: [{ type: "text", text: "prefix recovered next" }] } }) });
    fresh.frame({ type: "event", ...record(4, "turn/end", { turn: 1 }) });
    f.runtime.dispatchCommand("dsh:browser", "resumed", { type: "session.sync", sessionId: "dsh:browser", syncId: "resumed", range: "preview" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "resumed")).toBe(true));
    const snapshot = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "resumed")!.event;
    expect(snapshot).toMatchObject({ source: { ready: true }, cursor: { leafId: "dsh:browser:web:4" } });
    if (snapshot.type !== "session.snapshot") throw new Error("missing recovered preview");
    expect(snapshot.entries.some(entry => entry.entryId === "dsh:browser:web:3")).toBe(true);
    expect(f.request.mock.calls.some(([method]) => method === "session/prompt")).toBe(false);
  });

  it("retries source recovery when a replacement follow never supplies its opening snapshot", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const snapshot = { type: "snapshot", header: { createdAt: 1000 }, cursor: -1, records: [], assistantStream: { revision: 0 } };
    f.follows()[0]!.frame(snapshot);
    vi.useFakeTimers({ now: Date.now() + 16_000 });
    try {
      const sync = (id: string) => f.runtime.dispatchCommand("dsh:browser", id, { type: "session.sync", sessionId: "dsh:browser", syncId: id, range: "preview" });
      sync("timeout");
      const pending = f.follows()[0]!;
      await vi.advanceTimersByTimeAsync(15_001);
      expect(f.events.some(({ event }) => event.type === "command.result" && event.commandId === "timeout" && !event.ok)).toBe(true);
      sync("retry");
      const retry = f.follows()[0]!;
      expect(retry).not.toBe(pending);
      retry.frame(snapshot);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "retry")).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  // FT-G12-DETAIL-01: DSH keeps the native reply for explicit detail reads after a bounded preview.
  it("reads a full DSH reply after publishing its truncated history preview", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const text = "DSH reply🙂".repeat(12_000);
    const records = [{ event: { seq: 0, time: 1000, type: "assistant/message",
      data: { message: { id: "native", content: [{ type: "text", text }] } } } }];
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records, assistantStream: { revision: 0 } });
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/events" ? Promise.resolve({ records }) : base(method, args));
    f.runtime.dispatchCommand("dsh:browser", "detail-preview", { type: "session.sync", sessionId: "dsh:browser", syncId: "detail-preview", range: "preview" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "detail-preview")).toBe(true));
    const page = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "detail-preview")!.event;
    if (page.type !== "session.snapshot") throw new Error("missing preview");
    expect(page.display?.entries[0]?.message?.content[0]).toMatchObject({ truncated: true });
    expect((await f.runtime.readSessionEntry("dsh:browser", "dsh:browser", "dsh:browser:web:0"))?.data.message)
      .toMatchObject({ content: [{ type: "text", text }] });
    expect(await f.runtime.readSessionEntry("dsh:browser", "wrong", "dsh:browser:web:0")).toBeUndefined();
  });

  // DSH-HISTORY-02: a bounded reconnect tail can open a hole in a previously complete
  // native cache. Catchup must load that hole instead of trusting the old complete flag.
  it("fills an internal history gap after a bounded follow replaces a previously complete view", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const record = (seq: number) => ({ event: { seq, time: 1000 + seq, type: "assistant/message",
      data: { message: { id: `native-${seq}`, content: [{ type: "text", text: `reply ${seq}` }] } } } });
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records: [record(0)], assistantStream: { revision: 0 } });
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => method === "session/events" ? Promise.resolve({ records: [record(0)] }) : base(method, args));
    f.runtime.dispatchCommand("dsh:browser", "initial", { type: "session.sync", sessionId: "dsh:browser", syncId: "initial", range: "preview" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "initial")).toBe(true));
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 4, records: [record(3), record(4)], assistantStream: { revision: 0 } });
    f.request.mockImplementation((method, args) => method === "session/events" ? Promise.resolve({ records: [record(1), record(2)] }) : base(method, args));
    f.runtime.dispatchCommand("dsh:browser", "gap", { type: "session.sync", sessionId: "dsh:browser", syncId: "gap", range: "catchup", knownLeafId: "dsh:browser:web:0" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "gap")).toBe(true));
    const recovered = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "gap")!.event;
    expect(recovered).toMatchObject({ mode: "append", rangeStatus: "complete", complete: true });
    if (recovered.type !== "session.snapshot") throw new Error("missing catchup");
    expect(recovered.entries.map(entry => entry.entryId)).toEqual([1, 2, 3, 4].map(seq => `dsh:browser:web:${seq}`));
    expect(f.request).toHaveBeenCalledWith("session/events", { request: { address: { kind: "session", sessionId: "browser" }, throughSeq: 4, beforeSeq: 3, maxMessages: 2000 } });
  });

  it.each([1, 0])("advances catchup page boundaries and stops a non-progressing native page (page size %s)", async pageSize => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const record = (seq: number) => ({ event: { seq, time: 1000 + seq, type: "custom", data: {} } });
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0, records: [record(0)], assistantStream: { revision: 0 } });
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 4, records: [record(3), record(4)], assistantStream: { revision: 0 } });
    const boundaries: number[] = [];
    const base = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, args) => {
      if (method !== "session/events") return base(method, args);
      const boundary = (args as { request: { beforeSeq: number } }).request.beforeSeq;
      boundaries.push(boundary);
      return Promise.resolve({ records: pageSize ? [record(boundary - 1)] : [] });
    });
    f.runtime.dispatchCommand("dsh:browser", "paged", { type: "session.sync", sessionId: "dsh:browser", syncId: "paged", range: "catchup", knownLeafId: "dsh:browser:web:0" });
    if (pageSize) {
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "paged")).toBe(true));
      expect(boundaries).toEqual([3, 2]);
      expect(f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "paged")?.event)
        .toMatchObject({ rangeStatus: "complete", complete: true, entries: [1, 2, 3, 4].map(seq => expect.objectContaining({ entryId: `dsh:browser:web:${seq}` })) });
    } else {
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "command.result" && event.commandId === "paged" && !event.ok)).toBe(true));
      expect(boundaries).toEqual([3]);
      expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "paged")).toBe(false);
    }
  });

  // DSH-HISTORY-03: prefix compaction changes decoded record counts, while live frame
  // indices continue from the native cursor. Replay must not create a false sequence gap.
  it("continues from the native chunk cursor after a compacted assistant-prefix replay", async () => {
    const f = discoveryFixture(() => [{ time: 1001, chunk: { type: "text-delta", text: "merged prefix" } }]);
    f.list([f.live("browser", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    follow.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 0,
      records: [{ event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } }],
      assistantStream: { revision: 8, activeAttempt: { attemptId: "attempt", nextIndex: 7, stream: [{ compacted: true }] } } });
    follow.frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "attempt", index: 7,
      chunk: { type: "text-delta", text: " next" } } });
    expect(f.follows()[0]).toBe(follow);
    expect(f.events.filter(({ event }) => event.type === "session.patch").at(-1)!.event).toMatchObject({
      live: { complete: true, messages: [expect.objectContaining({ message: expect.objectContaining({
        content: [{ type: "text", text: "merged prefix next" }],
      }) })] },
    });
  });

  it("returns a verified bounded native tail without claiming its missing ancestors are cached", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const record = (seq: number, type = "custom") => ({ event: { seq, time: 1000 + seq, type, data: {} } });
    f.follows()[0]!.frame({ type: "snapshot", header: { createdAt: 1000 }, cursor: 12,
      records: [record(10), record(11), record(12, "turn/end")], assistantStream: { revision: 0 } });
    f.runtime.dispatchCommand("dsh:browser", "tail", { type: "session.sync", sessionId: "dsh:browser", syncId: "tail", range: "preview" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "tail")).toBe(true));
    const tail = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "tail")!.event;
    expect(tail).toMatchObject({ entries: [expect.objectContaining({ entryId: "dsh:browser:web:10", parentId: "dsh:browser:web:9" }), expect.anything(), expect.anything()], hasOlder: true, complete: false, live: { complete: true } });
    f.request.mockImplementation(async method => method === "session/events" ? { records: Array.from({ length: 10 }, (_, seq) => record(seq)) } : {});
    f.runtime.dispatchCommand("dsh:browser", "history", { type: "session.sync", sessionId: "dsh:browser", syncId: "history", range: "history", beforeEntryId: "dsh:browser:web:10" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "history")).toBe(true));
    const history = f.events.find(({ event }) => event.type === "session.snapshot" && event.syncId === "history")!.event;
    expect(history).toMatchObject({ complete: true, hasOlder: false });
    if (history.type !== "session.snapshot") throw new Error("missing history");
    expect(history.live).toBeUndefined();
    expect(history.checkpoint).toBeUndefined();
    expect(history.entries).toHaveLength(10);
  });

  it("reads the native archive set and blocks switching during browser-only work", async () => {
    const request = vi.fn(async (method: string) => method === "session/list" ? { items: [
      { sessionId: "saved", cwd: "D:/work", updatedAt: 10, running: false },
      { sessionId: "browser", cwd: "D:/work", updatedAt: 20, running: true },
    ] } : {});
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: request as unknown as DshWebConnection["request"],
      subscribe: (_method, _args, onFrame) => { queueMicrotask(() => onFrame({ type: "baseline", value: { archivedSessionIds: ["saved"] } })); return () => {}; },
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    expect((await runtime.catalog()).map(item => item.sessionId)).toEqual(["dsh:browser"]);
    expect((await runtime.catalog(true)).map(item => item.sessionId)).toEqual(["dsh:saved"]);
    await expect(runtime.assertProviderSwitchReady()).rejects.toThrow("浏览器会话正在工作");
  });

  it("reloads an edited provider live while a browser session is working, and still guards switches", async () => {
    const home = await mkdtemp(join(tmpdir(), "orbis-dsh-live-")); roots.push(home);
    const request = vi.fn(async (method: string) => method === "session/list" ? { items: [
      { sessionId: "browser", cwd: "D:/work", updatedAt: 20, running: true },
    ] } : {});
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: request as unknown as DshWebConnection["request"],
      subscribe: vi.fn(() => () => {}), respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const env = { DSH_HOME: home };
    // 切换供应商（live 缺省）仍然要求空闲。
    await expect(runtime.reloadProviderConfiguration(env)).rejects.toThrow("浏览器会话正在工作");
    const calls = request.mock.calls.length;
    // 编辑当前在用的供应商必须能穿过准入检查，把新配置真正应用并校验。
    await expect(runtime.reloadProviderConfiguration(env, true)).resolves.toBeUndefined();
    expect(request.mock.calls.slice(calls).map(call => call[0])).not.toContain("session/list");
  });

  it("puts app-created sessions in the matching Web workspace and keeps quit separate from archive", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-workspace-")); roots.push(cwd);
    let follow: ((frame: unknown) => void) | undefined;
    const request = vi.fn(async (method: string) => {
      if (method === "workspace/create") return { workspace: { workspaceId: "workspace-app", path: cwd } };
      if (method === "session/create") return { sessionId: "web-workspace" };
      return {};
    });
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: request as unknown as DshWebConnection["request"],
      subscribe: vi.fn((_method, _args, onFrame) => { follow = onFrame; return () => { follow = undefined; }; }),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink(event => { RuntimeEventSchema.parse(event); events.push(event); });
    await runtime.activate({ type: "new", cwd });
    expect(request).toHaveBeenCalledWith("workspace/create", { request: { path: cwd } });
    expect(request).toHaveBeenCalledWith("session/create", { request: { workspaceId: "workspace-app" } });
    follow!({ type: "snapshot", header: { createdAt: 1000, cwd }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 } });

    runtime.dispatchCommand("dsh:web-workspace", "quit", { type: "slash.execute", name: "quit", args: "" });
    await vi.waitFor(() => expect(events.some(event => event.type === "command.result" && event.commandId === "quit" && event.ok)).toBe(true));
    expect(request.mock.calls.some(([method]) => method === "workspace/archiveSession")).toBe(false);
    expect(runtime.ownsRuntime("dsh:web-workspace")).toBe(false);
  });

  it("archives an active Web runtime only through the sidebar archive operation", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-archive-")); roots.push(cwd);
    const request = vi.fn(async (method: string) => method === "workspace/create"
      ? { workspace: { workspaceId: "workspace-archive", path: cwd } }
      : method === "session/create" ? { sessionId: "web-archive" } : {});
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: request as unknown as DshWebConnection["request"],
      subscribe: vi.fn(() => () => {}), respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    await runtime.activate({ type: "new", cwd });
    await runtime.setArchived("dsh:web-archive", true);
    expect(request).toHaveBeenCalledWith("workspace/archiveSession", { request: { sessionId: "web-archive" } });
    expect(runtime.ownsRuntime("dsh:web-archive")).toBe(false);
  });
  it("maps the shared Web session stream to Pi-shaped turns, tools, queue delivery, and IDs", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-runtime-")); roots.push(cwd);
    let follow: ((frame: unknown) => void) | undefined;
    const requestMock = vi.fn(async (method: string) => method === "workspace/create" ? { workspace: { workspaceId: "workspace-1" } } : method === "session/create" ? { sessionId: "web-1" } : method === "skills/list" ? { skills: [] } : {});
    const request = requestMock as unknown as DshWebConnection["request"];
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request,
      subscribe: vi.fn((_method, _args, onFrame) => { follow = onFrame; return () => { follow = undefined; }; }),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink((event) => { RuntimeEventSchema.parse(event); events.push(event); });
    await runtime.activate({ type: "new", cwd });
    follow!({ type: "snapshot", header: { createdAt: 1000, cwd }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 } });
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("skills/list", expect.anything()));
    expect(runtime.dispatchCommand("dsh:web-1", "send", { type: "user_message", messageId: "mobile-1", text: "hello", delivery: "followUp" })).toBe("handled");
    await vi.waitFor(() => expect(events.some(event => event.type === "message.queued" && event.state === "accepted")).toBe(true));
    const event = (seq: number, type: string, data: unknown, time = 1100) => follow!({ type: "event", event: { seq, type, time, data } });
    event(0, "turn/start", { turn: 1 });
    event(1, "user/message", { id: "u1", role: "user", source: { kind: "user", rpcId: "mobile-1" }, content: [{ type: "text", text: "hello" }] });
    event(2, "tool/call", { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: '{"command":"echo ok"}' });
    event(3, "tool/result", { turn: 1, step: 1, message: { id: "tool-1", role: "tool", source: { kind: "tool", callId: "call-1" }, toolCallId: "call-1", content: [{ type: "text", text: "ok" }] } });
    event(4, "assistant/message", { turn: 1, step: 1, message: { id: "a1", role: "assistant", source: { kind: "model", provider: "p", model: "m" }, content: [{ type: "text", text: "done" }] }, stream: [] });
    event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }, 1200);
    const final = events.filter(item => item.type === "session.patch").at(-1);
    expect(final).toMatchObject({ live: { turn: expect.objectContaining({ durationMs: 100, outcome: "completed" }), messages: [], tools: [] }, head: { leafId: "dsh:web-1:web:5" } });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "session.tools.produced", page: expect.objectContaining({ tools: [expect.objectContaining({ tool: expect.objectContaining({ toolCallId: "call-1" }), toolName: "bash", phase: "started" })] }) }),
      expect.objectContaining({ type: "message.queued", queueId: "mobile-1", state: "delivered" }),
    ]));
    const committed = events.flatMap(item => item.type === "session.patch" ? item.entries ?? [] : []);
    expect(committed.find(entry => entry.entryId === "dsh:web-1:web:3")?.data.message).toMatchObject({ toolCallId: "call-1", isError: false });
    expect(request).toHaveBeenCalledWith("session/prompt", expect.objectContaining({ request: expect.objectContaining({ requestId: "mobile-1", mode: "queue" }) }));
  });

  it("pins an App message id on a skill so its user message is declared like a send", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-runtime-")); roots.push(cwd);
    let follow: ((frame: unknown) => void) | undefined;
    const requestMock = vi.fn(async (method: string) => method === "workspace/create" ? { workspace: { workspaceId: "workspace-skill" } }
      : method === "session/create" ? { sessionId: "web-skill" } : method === "skills/list" ? { skills: [{ name: "review", description: "Review changes" }] } : {});
    const request = requestMock as unknown as DshWebConnection["request"];
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request,
      subscribe: vi.fn((_method, _args, onFrame) => { follow = onFrame; return () => { follow = undefined; }; }),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink((event) => { RuntimeEventSchema.parse(event); events.push(event); });
    await runtime.activate({ type: "new", cwd });
    follow!({ type: "snapshot", header: { createdAt: 1000, cwd }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 } });
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith("skills/list", expect.anything()));
    expect(runtime.dispatchCommand("dsh:web-skill", "skill", { type: "slash.execute", name: "review", args: "src", messageId: "app-skill-1" })).toBe("handled");
    await vi.waitFor(() => expect(events.some(event => event.type === "command.result" && event.commandId === "skill" && event.ok)).toBe(true));
    expect(request).toHaveBeenCalledWith("session/prompt", { request: expect.objectContaining({ requestId: "app-skill-1", content: [{ type: "text", text: "/review src" }] }) });
    const event = (seq: number, type: string, data: unknown, time = 1100) => follow!({ type: "event", event: { seq, type, time, data } });
    event(0, "turn/start", { turn: 1 });
    event(1, "user/message", { id: "u1", role: "user", source: { kind: "user", rpcId: "app-skill-1" }, content: [{ type: "text", text: "Review the changes in src" }] });
    event(2, "turn/end", { turn: 1, reason: { kind: "completed" } }, 1200);
    // 展开后的用户消息以原生正文落地，并声明 App 身份；App 据此替换本地气泡，不按 `/review` 正文匹配。
    const committed = events.flatMap(item => item.type === "session.patch" ? item.entries ?? [] : []);
    expect(committed.find(entry => entry.entryId === "dsh:web-skill:web:1")?.data.message)
      .toMatchObject({ role: "user", clientMessageId: "app-skill-1", content: [{ type: "text", text: "Review the changes in src" }] });
  });

  it("rejects a reused message ID whose payload changed", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-runtime-")); roots.push(cwd);
    let follow: ((frame: unknown) => void) | undefined;
    const requestMock = vi.fn(async (method: string) => method === "workspace/create" ? { workspace: { workspaceId: "workspace-2" } } : method === "session/create" ? { sessionId: "web-2" } : {});
    const request = requestMock as unknown as DshWebConnection["request"];
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request,
      subscribe: vi.fn((_method, _args, onFrame) => { follow = onFrame; return () => {}; }),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink(event => events.push(event));
    await runtime.activate({ type: "new", cwd });
    follow!({ type: "snapshot", header: { createdAt: 1000, cwd }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 } });
    runtime.dispatchCommand("dsh:web-2", "first", { type: "user_message", messageId: "same", text: "one" });
    await vi.waitFor(() => expect(events.some(event => event.type === "command.result" && event.commandId === "first" && event.status === "success")).toBe(true));
    runtime.dispatchCommand("dsh:web-2", "second", { type: "user_message", messageId: "same", text: "two" });
    await vi.waitFor(() => expect(events.some(event => event.type === "command.result" && event.commandId === "second" && event.status === "message_id_conflict")).toBe(true));
    expect(requestMock.mock.calls.filter(call => call[0] === "session/prompt")).toHaveLength(1);
  });

  it("retains the durable prefix when follow reopens after a reconnect", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-runtime-")); roots.push(cwd);
    let follow: ((frame: unknown) => void) | undefined;
    const requestMock = vi.fn(async (method: string) => method === "workspace/create" ? { workspace: { workspaceId: "workspace-reconnect" } } : method === "session/create"
      ? { sessionId: "web-reconnect" }
      : method === "session/events" ? { records: [] } : {});
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: requestMock as unknown as DshWebConnection["request"],
      subscribe: vi.fn((_method, _args, onFrame) => { follow = onFrame; return () => {}; }),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink(event => events.push(event));
    await runtime.activate({ type: "new", cwd });
    const record = (seq: number, type: string, data: unknown) => ({ type: "event", event: { seq, time: 1_000 + seq, type, data } });
    follow!({ type: "snapshot", header: { createdAt: 1_000, cwd }, cursor: 0, records: [record(0, "turn/start", { turn: 1 })], hasMore: false, projections: { asOfSeq: 0, values: {} }, assistantStream: { revision: 0 } });
    follow!(record(1, "user/message", { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "hello" }] }));
    // A reconnect opening is only a bounded tail. The old seq 0 must survive it.
    follow!({ type: "snapshot", header: { createdAt: 1_000, cwd }, cursor: 2, records: [record(1, "user/message", { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "hello" }] }), record(2, "turn/end", { turn: 1, reason: { kind: "completed" } })], hasMore: false, projections: { asOfSeq: 2, values: {} }, assistantStream: { revision: 0 } });
    runtime.dispatchCommand("dsh:web-reconnect", "sync", { type: "session.sync", sessionId: "dsh:web-reconnect", syncId: "sync", range: "preview" });
    await vi.waitFor(() => expect(events.some(event => event.type === "session.snapshot" && event.syncId === "sync")).toBe(true));
    const snapshot = [...events].reverse().find(event => event.type === "session.snapshot");
    expect(snapshot?.type === "session.snapshot" ? snapshot.entries.map(entry => entry.entryId) : []).toEqual([
      "dsh:web-reconnect:web:0", "dsh:web-reconnect:web:1", "dsh:web-reconnect:web:2",
    ]);
  });

  it("uses the empty-session cursor when syncing a new session", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-runtime-")); roots.push(cwd);
    let follow: ((frame: unknown) => void) | undefined;
    const requestMock = vi.fn(async (method: string) => method === "workspace/create" ? { workspace: { workspaceId: "workspace-empty" } } : method === "session/create"
      ? { sessionId: "web-empty" }
      : method === "session/events" ? { records: [] } : {});
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: requestMock as unknown as DshWebConnection["request"],
      subscribe: vi.fn((_method, _args, onFrame) => { follow = onFrame; return () => {}; }),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink(event => events.push(event));
    await runtime.activate({ type: "new", cwd });
    follow!({ type: "snapshot", header: { createdAt: 1_000, cwd }, cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} }, assistantStream: { revision: 0 } });
    runtime.dispatchCommand("dsh:web-empty", "sync", { type: "session.sync", sessionId: "dsh:web-empty", syncId: "sync", range: "preview" });
    await vi.waitFor(() => expect(events.some(event => event.type === "session.snapshot" && event.syncId === "sync")).toBe(true));
    expect(requestMock).toHaveBeenCalledWith("session/events", { request: expect.objectContaining({ throughSeq: -1 }) });
  });

  it("presents DSH questions, replays once, and retains failed submissions for retry", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    const waterfall = { type: "waterfall" as const, event: "user-questions/request", eventId: "questions-1", agentId: "browser",
      request: { questions: [{ id: "mode", question: "选择模式", options: [{ label: "开发" }, { label: "发布" }] }, { id: "detail", question: "补充内容" }] } };
    f.client.onEvent?.(waterfall); f.client.onEvent?.(waterfall);
    expect(f.events.filter(({ event }) => event.type === "interaction.requested")).toHaveLength(1);
    f.runtime.announce();
    expect(f.events.filter(({ event }) => event.type === "interaction.snapshot").at(-1)?.event).toMatchObject({ requests: [expect.objectContaining({ kind: "questionnaire", requestId: "questions-1" })] });
    const response = { kind: "questionnaire" as const, answers: [{ id: "mode", values: ["0"] }, { id: "detail", values: [], other: "本地验证" }] };
    const respond = (commandId: string) => f.runtime.dispatchCommand("dsh:browser", commandId, { type: "interaction.respond", requestId: "questions-1", extensionId: "dsh", response });
    vi.mocked(f.client.respondEvent).mockRejectedValueOnce(new Error("transport unavailable"));
    respond("failed");
    await vi.waitFor(() => expect(f.events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "command.result", commandId: "failed", ok: false }) })));
    expect(f.events.some(({ event }) => event.type === "interaction.resolved")).toBe(false);
    respond("retry");
    await vi.waitFor(() => expect(f.events).toContainEqual(expect.objectContaining({ event: { type: "interaction.resolved", requestId: "questions-1", source: "remote" } })));
    expect(f.client.respondEvent).toHaveBeenLastCalledWith("questions-1", { kind: "result", value: { answers: [{ id: "mode", selected: ["开发"] }, { id: "detail", selected: [], custom: "本地验证" }] } });
  });

  it("claims timed questions before presenting them and releases claims on replay and timeout", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    vi.useFakeTimers();
    try {
      const waterfall = { type: "waterfall" as const, event: "user-questions/request", eventId: "timed-1", agentId: "browser",
        request: { questions: [{ id: "q", question: "继续？", options: [{ label: "继续" }] }], wait: { callId: "call-1", timed: true } } };
      f.client.onEvent?.(waterfall);
      const first = f.subscriptions.find(item => item.method === "userQuestions/attachWait")!;
      expect(first.args).toEqual({ agentId: "browser", callId: "call-1" });
      expect(f.events.some(({ event }) => event.type === "interaction.requested")).toBe(false);
      first.frame({ remainingMs: 1000 });
      expect(f.events.filter(({ event }) => event.type === "interaction.requested")).toHaveLength(1);
      f.client.onEvent?.(waterfall);
      expect(first.closed).toBe(true);
      const second = f.subscriptions.filter(item => item.method === "userQuestions/attachWait").at(-1)!;
      first.frame({ remainingMs: 1 }); second.frame({ remainingMs: 2000 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.client.respondEvent).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(second.closed).toBe(true);
      expect(f.client.respondEvent).toHaveBeenCalledWith("timed-1", {
        kind: "rejected",
        error: { name: "UserQuestionError", message: "ask_user_question timed out before the user answered", code: "ASK_TIMED_OUT" },
      });
    } finally { vi.useRealTimers(); }
  });

  it("cancels question UI with ASK_CANCELLED, syncs native cancel, and delegates unsupported requests", async () => {
    const f = discoveryFixture(); f.list([f.live("browser", true)]); await f.runtime.start();
    f.client.onEvent?.({ type: "waterfall", event: "user-questions/request", eventId: "q-user", agentId: "browser", request: { questions: [{ id: "q", question: "输入" }] } });
    f.runtime.dispatchCommand("dsh:browser", "cancel-q", { type: "interaction.respond", requestId: "q-user", extensionId: "dsh", response: { kind: "cancel" } });
    await vi.waitFor(() => expect(f.client.respondEvent).toHaveBeenCalledWith("q-user", {
      kind: "rejected",
      error: { name: "UserQuestionError", message: "the user cancelled ask_user_question", code: "ASK_CANCELLED" },
    }));
    f.client.onEvent?.({ type: "waterfall", event: "approval/request", eventId: "approval-cancel", agentId: "browser", request: {} });
    f.runtime.dispatchCommand("dsh:browser", "cancel-a", { type: "interaction.respond", requestId: "approval-cancel", extensionId: "dsh", response: { kind: "cancel" } });
    await vi.waitFor(() => expect(f.client.respondEvent).toHaveBeenCalledWith("approval-cancel", {
      kind: "rejected",
      error: { name: "AbortError", message: "cancelled" },
    }));
    f.client.onEvent?.({ type: "waterfall", event: "user-questions/request", eventId: "q", agentId: "browser", request: { questions: [{ id: "q", question: "输入" }] } });
    f.client.onEvent?.({ type: "cancel", eventId: "q" });
    expect(f.events).toContainEqual(expect.objectContaining({ event: { type: "interaction.cancelled", requestId: "q", reason: "cancelled" } }));
    f.client.onEvent?.({ type: "waterfall", event: "user-questions/request", eventId: "bad", agentId: "browser", request: { questions: [] } });
    expect(f.client.respondEvent).toHaveBeenCalledWith("bad", { kind: "next" });
  });

  it("publishes the durable log as a history tree and forks a branch from a chosen record", async () => {
    const f = discoveryFixture(); f.list([f.live("busy", true)]); await f.runtime.start();
    const follow = f.follows()[0]!;
    const record = (seq: number, type: string, data: unknown) => ({ type: "event", event: { seq, type, time: seq + 1000, data } });
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 3, records: [
      record(0, "turn/start", { turn: 1 }),
      record(1, "user/message", { id: "u1", content: [{ type: "text", text: "第一个问题" }] }),
      record(2, "assistant/message", { message: { id: "a1", content: [{ type: "text", text: "回答一" }] } }),
      record(3, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ] });
    const capabilities = () => f.events.flatMap(({ event }) => event.type === "runtime.capabilities" ? [event.capabilities] : []).at(-1)!;
    const tree = () => capabilities().commands.find(command => command.name === "tree");
    expect(tree()?.argument?.kind).toBe("tree");
    expect(tree()?.argument?.options?.map(option => option.value)).toEqual([
      "dsh:busy:web:0", "dsh:busy:web:1", "dsh:busy:web:2", "dsh:busy:web:3",
    ]);
    expect(tree()?.argument?.options?.find(option => option.tree?.role === "user")).toMatchObject({ label: "第一个问题" });
    expect(tree()?.argument?.options?.at(-1)?.tree).toMatchObject({ isCurrent: true, isOnActivePath: true, entryType: "turn/end", defaultHidden: true });

    // The tree rides on capabilities: an unchanged baseline must not re-send the whole thing.
    const count = () => f.events.filter(({ event }) => event.type === "runtime.capabilities").length;
    const unchanged = count();
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 3, records: [
      record(0, "turn/start", { turn: 1 }), record(1, "user/message", { id: "u1", content: [] }),
      record(2, "assistant/message", { message: { id: "a1", content: [] } }), record(3, "turn/end", { turn: 1 }),
    ] });
    f.runtime.dispatchCommand("dsh:busy", "sync-1", { type: "session.sync", sessionId: "dsh:busy", syncId: "sync-1", range: "catchup" });
    await vi.waitFor(() => expect(f.events.some(({ event }) => event.type === "command.result" && event.commandId === "sync-1")).toBe(true));
    expect(count()).toBe(unchanged);
    // A durable record that changes the log changes the tree.
    follow.frame({ type: "snapshot", header: { createdAt: 1000, cwd: "D:/work" }, cursor: 4, records: [
      record(0, "turn/start", { turn: 1 }), record(1, "user/message", { id: "u1", content: [] }),
      record(2, "assistant/message", { message: { id: "a1", content: [] } }), record(3, "turn/end", { turn: 1 }),
      record(4, "user/message", { id: "u2", content: [{ type: "text", text: "第二个问题" }] }),
    ] });
    await vi.waitFor(() => expect(count()).toBeGreaterThan(unchanged));

    const base = f.request.getMockImplementation()!;
    const forkAt = (child: string) => f.request.mockImplementation((method, args) => method === "session/fork"
      ? Promise.resolve({ sessionId: child }) : base(method, args));
    const result = (commandId: string) => f.events.find(({ event }) => event.type === "command.result" && event.commandId === commandId)?.event;

    // A user message is edited before it: the branch inherits the prefix and the text goes back to the phone.
    forkAt("child-user");
    f.runtime.dispatchCommand("dsh:busy", "tree-user", { type: "slash.execute", name: "tree", args: "dsh:busy:web:1" });
    await vi.waitFor(() => expect(result("tree-user")).toMatchObject({ ok: true }));
    expect(result("tree-user")).toMatchObject({ result: { sessionId: "dsh:child-user", editorText: "第一个问题" } });
    expect(f.request).toHaveBeenCalledWith("session/fork", { request: { sessionId: "busy", atSeq: 0 } });
    // The branch is attached here so the phone's resume cannot race the native session directory.
    await vi.waitFor(() => expect(f.follows().some(item => (item.args.request as { address: { sessionId: string } }).address.sessionId === "child-user")).toBe(true));

    // Any other record continues from itself.
    forkAt("child-assistant");
    f.runtime.dispatchCommand("dsh:busy", "tree-assistant", { type: "slash.execute", name: "tree", args: "dsh:busy:web:2" });
    await vi.waitFor(() => expect(result("tree-assistant")).toMatchObject({ ok: true }));
    expect(result("tree-assistant")).toMatchObject({ result: { sessionId: "dsh:child-assistant" } });
    expect((result("tree-assistant") as { result: Record<string, unknown> }).result).not.toHaveProperty("editorText");
    expect(f.request).toHaveBeenCalledWith("session/fork", { request: { sessionId: "busy", atSeq: 2 } });

    f.runtime.dispatchCommand("dsh:busy", "tree-missing", { type: "slash.execute", name: "tree", args: "dsh:busy:web:99" });
    await vi.waitFor(() => expect(result("tree-missing")).toMatchObject({ ok: false, error: "找不到这条记录，请刷新会话后重试" }));
  });

  it("deduplicates a replayed approval after the Web carrier reconnects", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-web-runtime-")); roots.push(cwd);
    const requestMock = vi.fn(async (method: string) => method === "workspace/create" ? { workspace: { workspaceId: "workspace-approval" } } : method === "session/create" ? { sessionId: "web-approval" } : {});
    const client: DshWebConnection = {
      onEvent: undefined, onExit: undefined, onReconnect: undefined,
      request: requestMock as unknown as DshWebConnection["request"],
      subscribe: vi.fn(() => () => {}),
      respondEvent: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    };
    const runtime = new DshWebRuntime(client); runtimes.push(runtime);
    const events: RuntimeEvent[] = [];
    runtime.setEventSink(event => events.push(event));
    await runtime.activate({ type: "new", cwd });
    const waterfall = { type: "waterfall" as const, event: "approval/request", eventId: "approval-1", agentId: "web-approval", request: {} };
    client.onEvent?.(waterfall);
    client.onEvent?.(waterfall);
    expect(events.filter(event => event.type === "interaction.requested")).toHaveLength(1);
    runtime.dispatchCommand("dsh:web-approval", "answer", {
      type: "interaction.respond", requestId: "approval-1", extensionId: "dsh", response: { kind: "select", value: "allowed-once" },
    });
    await vi.waitFor(() => expect(client.respondEvent).toHaveBeenCalledOnce());
  });
});

// ADR-0076 DSH-DESKTOP-03 / 05: the Desktop entry shares the Remote adapter but owns its kind and
// public namespace, and never initializes or writes provider configuration in Desktop's profile.
describe("DeepSeek Desktop flavor", () => {
  it("publishes Desktop sessions under their own kind and namespace and ignores Web ids", async () => {
    const f = discoveryFixture(undefined, { flavor: DSH_DESKTOP_FLAVOR });
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-desktop-")); roots.push(cwd);
    f.list([{ ...f.live("shared", true), cwd }]);
    await f.runtime.start();
    expect(f.runtime.kind).toBe("dshDesktop");
    const catalog = await f.runtime.catalog();
    expect(catalog).toEqual([expect.objectContaining({ sessionId: "dsh-desktop:shared", agentKind: "dshDesktop" })]);
    await vi.waitFor(() => expect(f.runtime.directoryEntries()).toEqual([expect.objectContaining({ runtimeId: "dsh-desktop:shared", name: "DeepSeek Harness Desktop" })]));
    // The same native id on the Web entry is a different session for routing purposes.
    await expect(f.runtime.activate({ type: "resume", sessionId: "dsh:shared" })).rejects.toMatchObject({ code: "session_not_found" });
    await expect(f.runtime.setArchived("dsh:shared", true)).rejects.toThrow();
  });

  it("reads Desktop's model catalog without initializing defaults or applying Web provider configuration", async () => {
    const f = discoveryFixture(undefined, { flavor: DSH_DESKTOP_FLAVOR });
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-desktop-")); roots.push(cwd);
    const inherited = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") return { default: { provider: "deepseek-official", model: "deepseek-flash" }, groups: [{ id: "deepseek-account", models: [{ id: "m" }] }] };
      if (method === "session/create") return { sessionId: "created" };
      return inherited(method, args);
    });
    await f.runtime.start();
    expect(await f.runtime.activate({ type: "new", cwd })).toMatchObject({ sessionId: "dsh-desktop:created" });
    expect(f.request.mock.calls.some(([method]) => method === "models/initializeDefaultModel" || method === "session/initializeDefaultModel" || method === "credentials/set" || method === "settings/describe")).toBe(false);
    expect(await f.runtime.currentProvider()).toBeUndefined();
    await expect(f.runtime.reloadProviderConfiguration({})).rejects.toThrow("原生供应商设置");
  });

  it("supports legacy 0.2.2-rc.2 session/modelCatalog fallback on HTTP 404 across Desktop and Web runtime", async () => {
    const f = discoveryFixture(undefined, { flavor: DSH_DESKTOP_FLAVOR });
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-legacy-")); roots.push(cwd);
    const inherited = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") throw new DshWebUnconfirmedError("DSH Web models/catalog: HTTP 404");
      if (method === "session/modelCatalog") return { default: { provider: "deepseek-official", model: "deepseek-flash" }, groups: [{ id: "deepseek-official", models: [{ id: "deepseek-flash" }] }] };
      if (method === "session/create") return { sessionId: "created" };
      return inherited(method, args);
    });
    await f.runtime.start();
    const config = await f.runtime.sessionConfiguration(cwd);
    expect(config.defaults).toMatchObject({ model: JSON.stringify({ provider: "deepseek-official", model: "deepseek-flash" }) });
    expect(f.request).toHaveBeenCalledWith("session/modelCatalog", {});
  });

  it("discovers standard and user-developed agentPresets, passes agentPreset to session/create, switches live before turn 1, refreshes skills, and locks after turn/start", async () => {
    const f = discoveryFixture();
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-presets-")); roots.push(cwd);
    const inherited = f.request.getMockImplementation()!;
    let currentPreset: string | null = "standard";
    let selectable = true;
    let projectionSeq = 1;
    const skillsByPreset: Record<string, { name: string; description: string }[]> = {
      standard: [{ name: "review", description: "Code review" }],
      data: [{ name: "sql-explore", description: "Explore database tables" }],
      "desktop-control": [{ name: "win-click", description: "Control Windows desktop" }],
    };
    const presetsPayload = {
      presets: [
        { id: "standard", order: 1, isDefault: true },
        { id: "chat", order: 2, isDefault: false },
        { id: "ptc", order: 3, isDefault: false },
        { id: "data", order: 4, isDefault: false, name: "数据模式", description: "连接数据库，用自然语言完成数据探索、SQL编写与业务分析。" },
        { id: "cordis", order: 5, isDefault: false },
        { id: "desktop-control", order: 6, isDefault: false, name: "电脑操控", description: "Windows 桌面操控子智能体" },
        { id: "broken-mode", order: 7, isDefault: false, name: "损坏模式", broken: "missing dependency" },
      ],
    };
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") {
        return { default: { provider: "deepseek-official", model: "deepseek-chat" },
          groups: [{ id: "deepseek-official", name: "DeepSeek", models: [{ id: "deepseek-chat", name: "DeepSeek V4" }] }] };
      }
      if (method === "permissionPresets/catalog") {
        return { options: [{ value: "workspace-write", name: "Workspace" }, { value: "danger-full-access", name: "Full" }] };
      }
      if (method === "agentPresets/list") return presetsPayload;
      if (method === "session/create") {
        const req = (args as { request?: { agentPreset?: string } })?.request;
        currentPreset = req?.agentPreset ?? "standard";
        return { sessionId: "preset-session", agentPreset: currentPreset };
      }
      if (method === "agentPresets/select") {
        if (!selectable) throw new DshWebRemoteError("agent-preset/locked", "Agent preset can no longer be changed for this session.");
        const target = (args as { agentPreset: string }).agentPreset;
        currentPreset = target;
        projectionSeq += 1;
        return target;
      }
      if (method === "session/projections") {
        return {
          asOfSeq: projectionSeq,
          values: {
            permissions: { currentValue: "workspace-write" },
            agentPreset: currentPreset,
            agentPresetSelectable: selectable,
            inbox: { "next-turn": [], "next-step": [] },
          },
        };
      }
      if (method === "skills/list") {
        return { skills: skillsByPreset[currentPreset ?? "standard"] ?? [] };
      }
      return inherited(method, args);
    });

    await f.runtime.start();
    const config = await f.runtime.sessionConfiguration(cwd);
    expect(config.defaults.permissions).toEqual({ "agent-preset": "standard" });
    const presetCatalog = config.permissions.find(item => item.id === "agent-preset")!;
    expect(presetCatalog.options.map(option => [option.value, option.label])).toEqual([
      ["standard", "标准模式"],
      ["chat", "聊天模式"],
      ["ptc", "PTC 模式"],
      ["data", "数据模式"],
      ["cordis", "创造模式"],
      ["desktop-control", "电脑操控"],
    ]);

    // Launch a new session directly in a user-developed custom preset ("desktop-control").
    const activated = await f.runtime.activate({ type: "new", cwd }, {
      configuration: { permissions: { "agent-preset": "desktop-control" } },
    });
    expect(activated).toEqual({ sessionId: "dsh:preset-session", spawnMode: "headless" });
    expect(f.request).toHaveBeenCalledWith("session/create", {
      request: { workspaceId: "workspace", agentPreset: "desktop-control" },
    });

    await vi.waitFor(() => {
      const entry = f.runtime.directoryEntries()[0];
      expect(entry?.permissionManagement?.settings.find(s => s.id === "agent-preset")).toMatchObject({
        currentValue: "desktop-control",
      });
    });

    // Switch live before first turn via /mode -> calls agentPresets/select and refreshes skills/list.
    expect(f.runtime.dispatchCommand("dsh:preset-session", "cmd-mode-1", {
      type: "slash.execute", name: "mode", args: "data",
    })).toBe("handled");
    await vi.waitFor(() => {
      expect(f.events).toContainEqual(expect.objectContaining({
        runtimeId: "dsh:preset-session",
        event: expect.objectContaining({ type: "command.result", commandId: "cmd-mode-1", ok: true, status: "success" }),
      }));
    });
    expect(f.request).toHaveBeenCalledWith("agentPresets/select", { agentId: "preset-session", agentPreset: "data" });
    await vi.waitFor(() => {
      const caps = [...f.events].reverse().find(item => item.event.type === "runtime.capabilities")?.event;
      expect(caps?.type === "runtime.capabilities" && caps.capabilities.commands.some(c => c.name === "sql-explore")).toBe(true);
    });

    // Also switch via permissions.update(settingId: "agent-preset").
    expect(f.runtime.dispatchCommand("dsh:preset-session", "cmd-mode-2", {
      type: "permissions.update", settingId: "agent-preset", value: "cordis",
    })).toBe("handled");
    await vi.waitFor(() => {
      expect(f.events).toContainEqual(expect.objectContaining({
        runtimeId: "dsh:preset-session",
        event: expect.objectContaining({ type: "command.result", commandId: "cmd-mode-2", ok: true, status: "success" }),
      }));
    });
    expect(f.runtime.directoryEntries()[0]?.permissionManagement?.summary).toContain("创造模式 · ");

    // Simulate newer DSH multi-change session/control projection locking the preset when turn 1 starts & finishes.
    selectable = false;
    projectionSeq += 1;
    const control = f.subscriptions.find(item => item.method === "session/control" && !item.closed)!;
    control.frame({
      type: "projection",
      sessionId: "preset-session",
      seq: projectionSeq,
      changes: [
        { key: "agentPreset", val: "cordis" },
        { key: "agentPresetSelectable", val: false },
      ],
    });
    const lockedSetting = f.runtime.directoryEntries()[0]?.permissionManagement?.settings.find(s => s.id === "agent-preset");
    expect(lockedSetting?.currentValue).toBe("cordis");
    expect(lockedSetting?.disabledReason).toContain("会话模式已固定");
    const latestCaps = [...f.events].reverse().find(item => item.event.type === "runtime.capabilities")?.event;
    expect(latestCaps?.type === "runtime.capabilities" && latestCaps.capabilities.commands.some(c => c.name === "mode")).toBe(false);
  });

  it("degrades cleanly when connected to an older DSH deployment without agentPresets", async () => {
    const f = discoveryFixture();
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-no-presets-")); roots.push(cwd);
    const inherited = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") {
        return { default: { provider: "deepseek-official", model: "deepseek-chat" },
          groups: [{ id: "deepseek-official", models: [{ id: "deepseek-chat" }] }] };
      }
      if (method === "permissionPresets/catalog") return { options: [{ value: "workspace-write", name: "Workspace" }] };
      if (method === "agentPresets/list") throw new DshWebRemoteError("gateway/invocation-unavailable", "Service not registered");
      return inherited(method, args);
    });
    await f.runtime.start();
    const config = await f.runtime.sessionConfiguration(cwd);
    expect(config.permissions.map(item => item.id)).toEqual(["permission-preset"]);
    expect(config.defaults.permissions).toBeUndefined();
  });

  it("handles cold unrecorded sessions (gateway/lookup-not-found) and idempotent resume without errors", async () => {
    const f = discoveryFixture();
    const cwd = await mkdtemp(join(tmpdir(), "orbis-dsh-cold-presets-")); roots.push(cwd);
    let agentWoken = false;
    let currentPreset: string | null = null;
    let selectable = true;
    const inherited = f.request.getMockImplementation()!;
    f.list([{ ...f.live("cold-session", true), cwd }]);
    f.request.mockImplementation(async (method, args) => {
      if (method === "models/catalog") {
        return { default: { provider: "deepseek-official", model: "deepseek-chat" },
          groups: [{ id: "deepseek-official", models: [{ id: "deepseek-chat" }] }] };
      }
      if (method === "workspace/create") return { workspace: { workspaceId: "workspace", path: cwd } };
      if (method === "agentPresets/list") {
        return {
          presets: [
            { id: "standard", order: 1, isDefault: true },
            { id: "computer-use", name: "电脑操控", description: "Windows 桌面操控子智能体", order: 7, isDefault: false },
          ],
        };
      }
      if (method === "permissionPresets/catalog") return { options: [{ value: "workspace-write", name: "Workspace" }] };
      if (method === "session/projections") {
        return { asOfSeq: 1, values: { agentPreset: currentPreset, agentPresetSelectable: selectable, permissions: { currentValue: "workspace-write" } } };
      }
      if (method === "agentPresets/composed") {
        if (!agentWoken) throw new DshWebRemoteError("gateway/lookup-not-found", "Agent not loaded");
        return "standard";
      }
      if (method === "session/create") {
        agentWoken = true;
        return { sessionId: "cold-session", workspaceId: "workspace" };
      }
      if (method === "agentPresets/select") {
        if (!agentWoken) throw new DshWebRemoteError("gateway/lookup-not-found", "Agent not loaded");
        if (!selectable) throw new DshWebRemoteError("agent-preset/locked", "This session has already started");
        currentPreset = String((args as { agentPreset: string }).agentPreset);
        return currentPreset;
      }
      return inherited(method, args);
    });

    await f.runtime.start();
    await vi.waitFor(() => expect(f.runtime.ownsRuntime("dsh:cold-session")).toBe(true));
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith("agentPresets/composed", { agentId: "cold-session" }));
    // Cold lookup-not-found must NOT emit any dsh.agent-presets error notification!
    expect(f.events.some(item =>
      item.event.type === "notification.source" &&
      item.event.notifications.some(note => note.code === "dsh.agent-presets"),
    )).toBe(false);

    // While running, switching /mode is cleanly blocked:
    expect(f.runtime.dispatchCommand("dsh:cold-session", "cmd-cold-switch", {
      type: "slash.execute", name: "mode", args: "computer-use",
    })).toBe("handled");
    await vi.waitFor(() => {
      expect(f.events).toContainEqual(expect.objectContaining({
        runtimeId: "dsh:cold-session",
        event: expect.objectContaining({ type: "command.result", commandId: "cmd-cold-switch", ok: false }),
      }));
    });

    // Transition to idle via follow snapshot + turn/end, then switching /mode on a cold session automatically wakes via session/create and retries agentPresets/select:
    f.follows()[0]!.frame({
      type: "snapshot",
      header: { createdAt: 1000 },
      cursor: 1,
      records: [
        { event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } },
        { event: { seq: 1, time: 1001, type: "turn/end", data: { turn: 1, reason: "completed" } } },
      ],
      projections: { asOfSeq: 1, values: { agentPreset: null, agentPresetSelectable: true } },
    });
    f.follows()[0]!.frame({
      type: "event",
      event: { seq: 2, time: 1002, type: "turn/end", data: { turn: 1, reason: "completed" } },
    });
    await vi.waitFor(() => {
      expect(f.runtime.directoryEntries()[0]?.status).toBe("idle");
    });
    expect(f.runtime.dispatchCommand("dsh:cold-session", "cmd-cold-switch-2", {
      type: "slash.execute", name: "mode", args: "computer-use",
    })).toBe("handled");
    await vi.waitFor(() => {
      expect(f.events).toContainEqual(expect.objectContaining({
        runtimeId: "dsh:cold-session",
        event: expect.objectContaining({ type: "command.result", commandId: "cmd-cold-switch-2", ok: true, status: "success" }),
      }));
    });
    expect(agentWoken).toBe(true);
    expect(currentPreset).toBe("computer-use");

    // Once locked after turn 1, resuming with a different saved draft configuration does not fail with agent-preset/locked,
    // and launch recovery with matching preset succeeds idempotently.
    selectable = false;
    await expect(f.runtime.activate({ type: "resume", sessionId: "dsh:cold-session" }, {
      configuration: { permissions: { "agent-preset": "standard" } },
    })).resolves.toEqual({ sessionId: "dsh:cold-session", spawnMode: "headless" });
    await expect(f.runtime.activate({ type: "resume", sessionId: "dsh:cold-session" }, {
      launchId: "recover-1",
      configuration: { permissions: { "agent-preset": "computer-use" } },
    })).resolves.toEqual({ sessionId: "dsh:cold-session", spawnMode: "headless" });
  });

  it("adapts to DSH v0.4.0-rc.1 contracts while keeping backward-compatible session/page fallback", async () => {
    const f = discoveryFixture(undefined, { flavor: DSH_DESKTOP_FLAVOR });
    let legacyServer = true;
    let activeArchiveCalls = 0;
    const base = f.request.getMockImplementation()!;
    f.list([
      {
        sessionId: "multi-dir-session",
        cwd: "/deleted/original-folder",
        projections: {
          kind: "cached",
          asOfSeq: 2,
          values: {
            title: "Multi-folder Session",
            workingDirectory: "/active/second-folder",
          },
        },
        updatedAt: 2000,
        agentAvailable: false,
        running: false,
      },
    ]);
    f.request.mockImplementation(async (method, args) => {
      if (method === "workspace/create" || method === "session/create") {
        throw new Error(`unexpected ${method} during v0.4 resume`);
      }
      if (method === "session/events") {
        if (legacyServer) {
          throw new DshWebRemoteError("gateway/invocation-unavailable", "session/events unavailable");
        }
        return {
          records: [
            { event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } },
            {
              event: {
                seq: 1,
                time: 1001,
                type: "user/message",
                surfaceOp: "append",
                data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "hi" }] },
              },
            },
          ],
        };
      }
      if (method === "session/page") {
        return {
          records: [
            { event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } },
          ],
        };
      }
      if (method === "workspace/archiveSession") {
        activeArchiveCalls += 1;
        const req = (args as { request: { sessionId: string; stopActivity?: boolean } }).request;
        if (req.stopActivity !== true) {
          throw new DshWebRemoteError("workspace/session-active", "session has active turn");
        }
        return {};
      }
      return base(method, args);
    });

    await f.runtime.start();

    // 1. Catalog uses effective workingDirectory projection and tolerates workspace/follow `replace` frames:
    const workspaceSub = f.subscriptions.find(item => item.method === "workspace/follow")!;
    workspaceSub.frame({ type: "replace", value: { archivedSessionIds: [] } });
    const rows = await f.runtime.catalog();
    expect(rows).toEqual([
      expect.objectContaining({
        sessionId: "dsh-desktop:multi-dir-session",
        cwd: "/active/second-folder",
      }),
    ]);

    // 2. Resuming a non-blank cold session wakes via session/follow(activate: true) without session/create or workspace/create:
    await expect(
      f.runtime.activate({ type: "resume", sessionId: "dsh-desktop:multi-dir-session" }),
    ).resolves.toEqual({
      sessionId: "dsh-desktop:multi-dir-session",
      spawnMode: "headless",
    });
    const follow = f.follows()[0]!;
    expect(follow.args).toEqual({
      request: {
        address: { kind: "session", sessionId: "multi-dir-session" },
        activate: true,
        maxMessages: 2000,
        assistantStream: true,
      },
    });
    follow.frame({
      type: "snapshot",
      header: { createdAt: 1000, cwd: "/deleted/original-folder" },
      cursor: 2,
      projections: { asOfSeq: 2, values: { workingDirectory: "/active/second-folder" } },
      records: [
        { event: { seq: 0, time: 1000, type: "turn/start", data: { turn: 1 } } },
        {
          event: {
            seq: 1,
            time: 1001,
            type: "tool/call",
            data: { turn: 1, step: 1, callId: "c1", name: "bash", arguments: "{}" },
          },
        },
        {
          event: {
            seq: 2,
            time: 1002,
            type: "tool/result",
            surfaceOp: "append",
            data: {
              turn: 1,
              step: 1,
              message: { id: "r1", toolCallId: "c1", content: [{ type: "text", text: "full output" }] },
            },
          },
        },
      ],
      assistantStream: { revision: 0 },
    });
    expect(f.runtime.directoryEntries()[0]?.cwd).toBe("/active/second-folder");

    // 3. Live workspace-root/change updates runtime metadata cwd, and compaction/prune surfaceOp replace does not emit tool.finished:
    const toolFinishedBefore = f.events.filter(({ event }) => event.type === "tool.finished").length;
    follow.frame({
      type: "event",
      event: { seq: 3, time: 1003, type: "workspace-root/change", data: { cwd: "/active/third-folder" } },
    });
    follow.frame({
      type: "event",
      event: {
        seq: 4,
        time: 1004,
        type: "tool/result",
        surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
        data: {
          turn: 1,
          step: 1,
          message: { id: "r1-pruned", toolCallId: "c1", content: [{ type: "text", text: "[pruned]" }] },
        },
      },
    });
    expect(f.runtime.directoryEntries()[0]?.cwd).toBe("/active/third-folder");
    expect(f.events.filter(({ event }) => event.type === "tool.finished")).toHaveLength(toolFinishedBefore);

    // 4. Legacy fallback to session/page works when session/events is unavailable, and resets after reconnect:
    f.runtime.dispatchCommand("dsh-desktop:multi-dir-session", "sync-legacy", {
      type: "session.sync",
      sessionId: "dsh-desktop:multi-dir-session",
      syncId: "sync-legacy",
      range: "preview",
    });
    await vi.waitFor(() =>
      expect(f.events.some(({ event }) => event.type === "session.snapshot" && event.syncId === "sync-legacy")).toBe(true),
    );
    expect(f.request).toHaveBeenCalledWith("session/page", expect.anything());
    legacyServer = false;
    f.client.onReconnect?.();
    f.subscriptions
      .filter(item => item.method === "workspace/follow")
      .at(-1)!
      .frame({ type: "replace", value: { archivedSessionIds: [] } });

    // 5. Blocking user-questions/request with timeout.id subscribes to userQuestions/watchTimeout and tracks held deadlines:
    f.client.onEvent?.({
      type: "waterfall",
      event: "user-questions/request",
      eventId: "blocking-timeout-1",
      agentId: "multi-dir-session",
      request: {
        timeout: { id: "timeout-handle-1" },
        questions: [
          {
            id: "approve-cua",
            question: "Allow click?",
            options: [{ label: "Allow" }, { label: "Reject" }],
            intent: { kind: "approval", approve: "Allow", reject: "Reject" },
          },
        ],
      },
    });
    const watchSub = f.subscriptions.find(item => item.method === "userQuestions/watchTimeout")!;
    expect(watchSub.args).toEqual({ agentId: "multi-dir-session", id: "timeout-handle-1" });
    watchSub.frame({ remainingMs: 45_000 });
    const timedSnapshot = f.events.filter(({ event }) => event.type === "interaction.snapshot").at(-1)?.event;
    expect(timedSnapshot).toMatchObject({
      type: "interaction.snapshot",
      requests: [
        expect.objectContaining({
          requestId: "blocking-timeout-1",
          expiresAt: expect.any(Number),
        }),
      ],
    });
    if (timedSnapshot?.type === "interaction.snapshot") {
      expect(timedSnapshot.requests[0]!.expiresAt).toBeLessThan(Number.MAX_SAFE_INTEGER);
    }
    watchSub.frame({ held: true });
    const heldSnapshot = f.events.filter(({ event }) => event.type === "interaction.snapshot").at(-1)?.event;
    expect(heldSnapshot).toMatchObject({
      type: "interaction.snapshot",
      requests: [
        expect.objectContaining({
          requestId: "blocking-timeout-1",
          expiresAt: Number.MAX_SAFE_INTEGER,
        }),
      ],
    });

    // 6. Archiving an active session retries workspace/archiveSession with stopActivity: true on workspace/session-active:
    await f.runtime.setArchived("dsh-desktop:multi-dir-session", true);
    expect(activeArchiveCalls).toBe(2);
    expect(f.request).toHaveBeenLastCalledWith("workspace/archiveSession", {
      request: { sessionId: "multi-dir-session", stopActivity: true },
    });
    expect(f.runtime.ownsRuntime("dsh-desktop:multi-dir-session")).toBe(false);
  });
});
