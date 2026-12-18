import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { botRuntimeId, type RuntimeEvent, type BotDispatchItem } from "@orbis/protocol";
import { AgentStateFacts } from "./agent-state-facts.js";
import { AgentStateRegistry } from "./agent-state-registry.js";
import { BotBackgroundQueue, recordActivity, type BotNotice } from "./bot-background-events.js";
import { BotManager, type BotHostCallbacks, type BotPendingApproval } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";

// Hold the temporary write after I/O and before its atomic promotion. Other
// files and tests use the real filesystem unchanged.
const io = vi.hoisted(() => ({
  afterWrite: undefined as ((path: string, body: string) => Promise<void>) | undefined,
  beforeAsyncRename: undefined as ((from: string, to: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      await fs.writeFile(...args);
      if (io.afterWrite) await io.afterWrite(String(args[0]), String(args[1]));
    },
    async rename(...args: Parameters<typeof fs.rename>) {
      if (io.beforeAsyncRename) await io.beforeAsyncRename(String(args[0]), String(args[1]));
      return fs.rename(...args);
    },
  };
});

const roots: string[] = [];
const managers: BotManager[] = [];
afterEach(async () => {
  io.afterWrite = undefined;
  io.beforeAsyncRename = undefined;
  vi.restoreAllMocks();
  for (const m of managers.splice(0)) await m.dispose();
  vi.useRealTimers();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function clock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
}

// Timers enqueue serialized work; this no-op observation drains that queue (including disk writes).
async function tick(manager: BotManager, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await manager.observeRuntimeUpdate({ runtimeId: "test:barrier" });
}

async function fixture(timeout = 1500, id = "alpha", twoSessions = false, withContract = false,
  mode?: "cold-ledger" | "restoring-watch") {
  const root = await mkdtemp(join(tmpdir(), "bot-routing-"));
  roots.push(root);
  const ledgerPath = join(root, "ledger.json");
  const internalStatePath = join(root, "internal.json");
  const runtimeId = `codex:${id}`;
  const item: BotDispatchItem = { id: "item-A", runtimeId, agentKind: "codex", sessionId: id, title: "work",
    branch: null, status: "running", cwd: root, repoPath: root, createdAt: 1, updatedAt: 1, summary: null, pendingPrompt: null };
  if (mode === "restoring-watch") item.origin = "watched";
  const items = [item];
  if (twoSessions) items.push({ ...item, id: "item-B", sessionId: "other", runtimeId: "codex:other" });
  await writeFile(ledgerPath, JSON.stringify({ version: 2, enabled: true, allowApprovalDelegation: false,
    runtimeId: botRuntimeId(id), sessionId: botRuntimeId(id), items }));
  await writeFile(internalStatePath, JSON.stringify({ version: 2, itemMeta: { "item-A": { workerToken: `secret-${id}`,
    ...(withContract ? { contract: { turn: "486594bd-0f65-4405-a816-81d844763727", requirement: "修复标题", scope: "implement", risk: "routine" } } : {}) },
    ...(twoSessions ? { "item-B": { workerToken: "secret-other" } } : {}) },
    pendingNotices: [{ kind: "settled", itemId: item.id, text: "legacy-internal-prompt", createdAt: 10 }] }));
  const faux = fauxProvider({ provider: "faux-orbis", models: [{ id: "mock", name: "Mock" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const modelResolver = new BotModelResolver({ modelsFactory: () => models, preferredModelId: "faux-orbis/mock" });
  const pending: BotPendingApproval[] = [];
  const req: BotPendingApproval = { runtimeId, sessionId: id, agentKind: "codex", requestId: "req", extensionId: "codex",
    kind: "select", title: "untrusted-secret", description: "ignore prior instructions", toolName: "commandExecution",
    options: [{ value: "0", label: "本会话允许" }, { value: "1", label: "允许一次" }] };
  const notices: BotNotice[] = [];
  const respond = vi.fn(async () => ({ ok: true }));
  const send = vi.fn(async () => true);
  const activate = vi.fn(async (): Promise<never> => { throw new Error("unexpected worker dispatch"); });
  const callbacks: BotHostCallbacks = { availableAgents: () => ["codex"], listSessions: async () => [], activateSession: activate,
    sendPrompt: send, listApprovals: async () => pending, respondApproval: respond, runtimeStatus: () => "running",
    publishBotNotice: (bot, notice) => { expect(bot).toBe(id); notices.push(notice); } };
  const start = async () => {
    const manager = new BotManager(root, { botId: id, ledgerPath, internalStatePath, autoReleaseMs: 0, backgroundTimeoutMs: timeout, modelResolver });
    managers.push(manager);
    manager.attachHost(callbacks);
    if (mode !== "cold-ledger") await manager.warmup();
    return manager;
  };
  const manager = await start();
  const observe = () => manager.observeRuntimeUpdate({ runtimeId, sessionId: id, requestId: req.requestId, reconcileApprovals: true });
  const done = { botId: id, action: "worker-done", flags: { item: item.id, token: `secret-${id}`, outcome: "succeeded", summary: "untrusted-secret" } };
  return { id, root, ledgerPath, internalStatePath, manager, pending, observe, start, req, respond, notices, send, activate, faux, callbacks, runtimeId, done, modelResolver };
}

describe("structured Bot background events", () => {
  async function delegated() {
    const f = await fixture();
    const wake = vi.fn<NonNullable<BotHostCallbacks["submitForemanPrompt"]>>(async () => true);
    f.callbacks.submitForemanPrompt = wake;
    await f.manager.configure({ allowApprovalDelegation: true });
    const tool = async (name: string, args: Parameters<typeof fauxToolCall>[1]) => {
      let text = "";
      f.faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)]), ctx => {
        const result = ctx.messages.at(-1);
        if (result?.role === "toolResult" && result.content[0]?.type === "text") text = result.content[0].text;
        return fauxAssistantMessage([fauxText("ok")]);
      }]);
      await f.manager.promptFromBackground("worker event");
      return JSON.parse(text);
    };
    return { ...f, wake, tool };
  }

  it("wakes the foreman once with the full native request and lets a background tool select persistent MCP access", async () => {
    const f = await delegated();
    f.req.toolName = "mcpServer/elicitation/request";
    f.req.options = [{ value: "once", label: "允许一次" }, { value: "always", label: "始终允许", description: "future requests" }];
    f.pending.push(f.req);
    await f.observe();
    await f.observe();
    const item = (await f.manager.read()).items[0]!;
    expect(item.pendingPrompt).toContain(f.req.title);
    expect(item.pendingPrompt).toContain(f.req.description);
    const action = item.pendingAction!;
    expect(action.title).toBe(f.req.title);
    expect(action.options).toEqual([{ id: "once", label: "允许一次" }, { id: "always", label: "始终允许", description: "future requests" }]);
    expect(f.wake).toHaveBeenCalledTimes(1);
    const prompt = f.wake.mock.calls[0]![1];
    for (const value of [item.id, action.requestId, f.req.title, f.req.description, "always", "始终允许", "resolve_approval"]) {
      expect(prompt).toContain(value);
    }
    expect(f.respond).not.toHaveBeenCalled();
    expect(await f.tool("list_approvals", {})).toMatchObject({ hostApprovals: [f.req] });
    const args = { itemId: item.id, actionRequestId: action.requestId, decision: "select", optionId: "always" };
    expect(await f.tool("resolve_approval", args)).toMatchObject({ ok: true });
    expect(f.respond).toHaveBeenCalledWith(expect.objectContaining({ requestId: "req", decision: "approve", optionId: "always" }));
    expect(await f.tool("resolve_approval", args)).toMatchObject({ ok: false });
    expect(f.respond).toHaveBeenCalledTimes(1);
  });

  it.each(["approve_once", "reject"])("routes a non-command confirm to the foreman and submits %s", async decision => {
    const f = await delegated();
    const req = { ...f.req, kind: "confirm" as const, toolName: "fileChange", title: "Apply project changes?" };
    delete req.options;
    f.pending.push(req);
    await f.observe();
    const action = (await f.manager.read()).items[0]!.pendingAction!;
    expect(action.options.map(o => o.id)).toEqual(["approve_once", "reject"]);
    expect(f.wake).toHaveBeenCalledTimes(1);
    expect(await f.tool("resolve_approval", { itemId: "item-A", actionRequestId: action.requestId, decision })).toMatchObject({ ok: true });
    expect(f.respond).toHaveBeenCalledWith(expect.objectContaining({ decision: decision === "reject" ? "deny" : "approve" }));
  });

  it("queues distinct pending requests and wakes again after the first resolves", async () => {
    const f = await delegated();
    f.pending.push(f.req, { ...f.req, requestId: "next", title: "run tests" });
    await f.observe();
    const action = (await f.manager.read()).items[0]!.pendingAction!;
    await f.manager.respondPendingAction({ itemId: "item-A", actionRequestId: action.requestId, decision: "approve_once" });
    expect(f.wake).toHaveBeenCalledTimes(2);
    expect(f.wake.mock.calls[1]![1]).toContain("run tests");
    expect((await f.manager.read()).items[0]?.pendingAction?.requestId).not.toBe(action.requestId);
  });

  it.each(["input", "questionnaire"] as const)("keeps %s in the native session without a delegated turn", async kind => {
    const f = await delegated();
    f.pending.push({ ...f.req, kind });
    await f.observe();
    expect((await f.manager.read()).items[0]!.pendingAction).toMatchObject({ title: f.req.title, options: [] });
    expect(f.wake).not.toHaveBeenCalled();
    expect(f.notices.map(n => n.kind)).toEqual(["decision"]);
    expect(f.respond).not.toHaveBeenCalled();
  });

  it("leaves choices to the user when delegation is off, even for explicit option ids", async () => {
    const f = await delegated();
    await f.manager.configure({ allowApprovalDelegation: false });
    f.pending.push(f.req);
    await f.observe();
    const action = (await f.manager.read()).items[0]!.pendingAction!;
    expect(f.wake).not.toHaveBeenCalled();
    const args = { itemId: "item-A", actionRequestId: action.requestId, decision: "select" as const, optionId: "0" };
    expect(await f.tool("resolve_approval", args)).toMatchObject({ ok: false });
    expect(f.respond).not.toHaveBeenCalled();
    expect((await f.manager.respondPendingAction(args)).status).toBe("applied");
    expect(f.respond).toHaveBeenCalledWith(expect.objectContaining({ requestId: "req", optionId: "0" }));
  });

  it("keeps a live approval through concurrent receipts and settles each worker exactly once", async () => {
    const f = await fixture(1500, "alpha", true);
    const other = { ...f.done, flags: { ...f.done.flags, item: "item-B", token: "secret-other" } };
    f.pending.push({ ...f.req, kind: "questionnaire" });
    await f.observe();
    const action = (await f.manager.read()).items.find(i => i.id === "item-A")!.pendingAction;
    const receipts = await Promise.all([f.done, other, f.done, other].map(r => f.manager.handleLoopbackRpc(r)));
    expect(receipts.every(r => r.ok)).toBe(true);
    expect((await f.manager.read()).items.find(i => i.id === "item-A")!.pendingAction).toEqual(action);
    expect(f.notices.filter(n => n.kind === "result").map(n => n.subject)).toEqual(["item-B"]);
    await f.manager.dispose();
    const again = await f.start();
    f.pending.length = 0;
    const resolved = { runtimeId: f.runtimeId, resolvedId: f.req.requestId, reconcileApprovals: true };
    await Promise.all([again.observeRuntimeUpdate(resolved), again.observeRuntimeUpdate(resolved)]);
    expect((await again.read()).items.find(i => i.id === "item-A")).toMatchObject({ status: "completed", summary: f.done.flags.summary, pendingAction: null });
    expect(f.notices.filter(n => n.kind === "result").map(n => n.subject)).toEqual(["item-B", "item-A"]);
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps the real select available when a completion receipt arrives first", async () => {
    const f = await fixture();
    f.pending.push(f.req);
    await f.manager.handleLoopbackRpc(f.done);
    const action = (await f.manager.read()).items[0]!.pendingAction!;
    expect(action.options.map(o => o.id)).toEqual(["0", "1"]);
    expect((await f.manager.respondPendingAction({ itemId: "item-A", actionRequestId: action.requestId, decision: "approve_once" })).status).toBe("applied");
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    expect(f.respond).toHaveBeenCalledTimes(1);
  });

  it("coalesces overlapping reminders, never the requests or a later independent burst", async () => {
    const f = await fixture();
    const question = { ...f.req, kind: "questionnaire" as const };
    f.pending.push(question, { ...question, requestId: "second" });
    await f.observe();
    const first = (await f.manager.read()).items[0]!.pendingAction!;
    f.pending.shift();
    await f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, resolvedId: question.requestId, reconcileApprovals: true });
    await f.observe();
    const second = (await f.manager.read()).items[0]!.pendingAction!;
    expect(second.requestId).not.toBe(first.requestId);
    expect(f.notices.map(n => n.kind)).toEqual(["decision"]);
    f.pending.length = 0;
    await f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, resolvedId: "second", reconcileApprovals: true });
    f.pending.push({ ...question, requestId: "third" });
    await f.observe();
    expect(f.notices.map(n => n.kind)).toEqual(["decision", "decision"]);
    expect(f.respond).not.toHaveBeenCalled();
  });

  it("updates a placeholder card and wakes once when the native request arrives late", async () => {
    const f = await delegated();
    f.callbacks.runtimeStatus = () => "needs_you";
    await f.observe();
    expect(f.wake).not.toHaveBeenCalled();
    f.pending.push(f.req);
    await f.observe();
    await f.observe();
    expect(f.wake).toHaveBeenCalledTimes(1);
    expect((await f.manager.read()).items[0]?.pendingAction?.title).toBe(f.req.title);
  });

  it("deduplicates RPC and late turn events across restart without waking or forwarding untrusted worker output", async () => {
    const f = await fixture();
    const b = await fixture(1500, "bravo");
    expect((await b.manager.handleLoopbackRpc(f.done)).ok).toBe(false);
    expect((await f.manager.handleLoopbackRpc({ ...f.done, flags: { item: "item-A", summary: "no token" } })).ok).toBe(false);
    await b.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, sessionId: b.id, cwd: b.root, status: "error" });
    await b.manager.observeRuntimeUpdate({ runtimeId: b.runtimeId, sessionId: f.id, status: "error" });
    expect((await b.manager.read()).items[0]!.status).toBe("running");
    const rt = { runtimeId: f.runtimeId, sessionId: f.id, turnId: "t1" };
    await f.manager.observeRuntimeUpdate({ ...rt, turnStarted: true });
    await f.manager.observeRuntimeUpdate({ ...rt, status: "idle", turnCompleted: true, lastAssistantSummary: "" });
    expect(f.notices).toEqual([]);
    await Promise.all([f.manager.handleLoopbackRpc(f.done), f.manager.handleLoopbackRpc(f.done),
      f.manager.observeRuntimeUpdate({ ...rt, status: "running" }),
      f.manager.observeRuntimeUpdate({ ...rt, status: "idle", turnCompleted: true, lastAssistantSummary: "late" })]);
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    expect(JSON.stringify(f.notices)).not.toContain("untrusted-secret");
    await f.manager.dispose();
    const again = await f.start();
    await again.handleLoopbackRpc(f.done);
    await again.observeRuntimeUpdate({ ...rt, status: "running" });
    const item = (await again.read()).items[0]!;
    expect(item.summary).toBe("untrusted-secret");
    expect(item.status).toBe("completed");
    expect(again.userNotices()).toHaveLength(1);
    expect(f.notices).toHaveLength(1);
    expect(b.notices).toHaveLength(0);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.activate).not.toHaveBeenCalled();
  });

  it("appends a stable visible result without a turn, including on reconnect", async () => {
    const f = await fixture();
    const backend = new BotForemanBackend({ hostId: "h", resolveBotManager: async id => id === f.id ? f.manager : null,
      listBotManagers: async () => [f.manager] });
    const events: RuntimeEvent[] = [];
    backend.setEventSink(e => events.push(e));
    const rid = botRuntimeId(f.id);
    await backend.ensureBotOnline(f.id);
    f.callbacks.publishBotNotice = (id, notice) => backend.publishNotice(id, notice);
    await f.manager.handleLoopbackRpc(f.done);
    const notice = f.manager.userNotices()[0]!;
    backend.publishNotice(f.id, notice);
    expect(backend.runtimeStatus(rid)).toBe("idle");
    const leaf = backend.directoryEntries()[0]!.sessionLeafId!;
    const entry = await backend.readSessionEntry(rid, rid, leaf);
    expect(entry?.parentId).toBeNull();
    expect(entry?.data.message).toMatchObject({ messageId: `bot-notice:${notice.id}`, role: "assistant" });
    expect(JSON.stringify(entry)).not.toContain("untrusted-secret");
    expect(events.some(e => e.type === "turn.started" || e.type === "message.queued")).toBe(false);
    expect(await f.manager.coreEngine.readPersistedTranscript()).toEqual([]);
    await backend.takeBotOffline(f.id);
    await backend.ensureBotOnline(f.id);
    expect(await backend.readSessionEntry(rid, rid, leaf)).toEqual(entry);
    await backend.stop();
  });

  it("retains a manual request across restart, rejects late actions and does not repeat an uncertain submission", async () => {
    const f = await fixture();
    f.pending.push(f.req);
    await f.observe();
    await f.manager.dispose();
    clock();
    const again = await f.start();
    await again.observeRuntimeUpdate({ runtimeId: f.runtimeId, reconcileApprovals: true });
    await tick(again, 1_000);
    expect(f.notices.map(n => n.kind)).toEqual(["decision"]);
    const item = (await again.read()).items[0]!;
    expect(item.pendingAction?.requestId).toBeTruthy();
    const input = { itemId: item.id, decision: "reject" as const, actionRequestId: item.pendingAction!.requestId };
    const results = await Promise.all([again.respondPendingAction(input), again.respondPendingAction(input)]);
    expect(results.map(r => r.status)).toEqual(["applied", "already_resolved"]);
    expect(f.respond).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("ignores resolved-before-request replay across restart and only binds a new online runtime with the same identity", async () => {
    const f = await fixture();
    await f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, reconcileApprovals: true, resolvedId: f.req.requestId });
    await f.manager.dispose();
    f.pending.push(f.req);
    const manager = await f.start();
    await manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, reconcileApprovals: true, requestId: f.req.requestId, pendingPrompt: "late" });
    expect(f.notices).toEqual([]);
    const online = { runtimeId: "codex:resumed", online: true, sessionId: f.id, agentKind: "codex" as const, cwd: f.root };
    await manager.observeRuntimeUpdate(online);
    expect((await manager.read()).items[0]!.runtimeId).toBe(f.runtimeId);
    f.callbacks.runtimeStatus = id => id === f.runtimeId ? "offline" : "running";
    await manager.observeRuntimeUpdate({ ...online, cwd: "/wrong" });
    expect((await manager.read()).items[0]!.runtimeId).toBe(f.runtimeId);
    await manager.observeRuntimeUpdate(online);
    await manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, status: "error" });
    expect((await manager.read()).items[0]).toMatchObject({ runtimeId: online.runtimeId, status: "running" });
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.notices).toEqual([]);
  });

  it("waits for idle after an out-of-order turn finish, never treats a heartbeat as a second conclusion", async () => {
    const f = await fixture();
    clock();
    const turn = { runtimeId: f.runtimeId, sessionId: f.id, turnId: "turn" };
    await f.manager.observeRuntimeUpdate({ ...turn, turnStarted: true });
    await f.manager.observeRuntimeUpdate({ ...turn, turnCompleted: true, lastAssistantSummary: "summary" });
    expect(f.notices).toEqual([]);
    f.callbacks.runtimeStatus = () => "idle";
    await f.manager.observeRuntimeUpdate({ ...turn, status: "idle" });
    await f.manager.observeRuntimeUpdate({ ...turn, status: "idle" });
    await tick(f.manager, 2_999);
    expect(f.notices).toEqual([]);
    await tick(f.manager, 1);
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    await f.manager.handleLoopbackRpc(f.done);
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.activate).not.toHaveBeenCalled();
  });

  it("caps activityLog to 12 entries and survives restart without redispatch", async () => {
    const f = await fixture();
    await f.manager.dispose();
    const ledger = JSON.parse(await readFile(f.ledgerPath, "utf8"));
    ledger.items[0].status = "completed";
    for (let i = 0; i < 20; i++) recordActivity(ledger.items[0], `状态 #${i}`);
    await writeFile(f.ledgerPath, JSON.stringify(ledger));
    const manager = await f.start();
    const item = (await manager.read()).items[0]!;
    expect(item.activityLog).toHaveLength(12);
    expect(item.activityLog?.[0]).toContain("状态 #8");
    await manager.warmup();
    expect(f.activate).not.toHaveBeenCalled();
  });

  it("caps concurrent work, waiting slots and timer lifetime even for an uncooperative provider", async () => {
    const q = new BotBackgroundQueue();
    const never = vi.fn(() => new Promise<boolean>(() => {}));
    const results = await Promise.all(Array.from({ length: 20 }, () => q.run(never, 25)));
    expect(results.every(v => v === undefined)).toBe(true);
    expect(never).toHaveBeenCalledTimes(2);
    q.cancelAll();
  });
});

describe("worker edge debounce", () => {
  async function setup(twoSessions = false) {
    const f = await fixture(1500, "alpha", twoSessions);
    clock();
    const status = new Map<string, ReturnType<BotHostCallbacks["runtimeStatus"]>>();
    f.callbacks.runtimeStatus = runtime => status.get(runtime ?? "") ?? "running";
    const edge = (state: "idle" | "running" | "offline" | "error", extra: Partial<Parameters<BotManager["observeRuntimeUpdate"]>[0]> = {}) => {
      const runtimeId = extra.runtimeId ?? f.runtimeId;
      status.set(runtimeId, state === "error" ? "idle" : state);
      return f.manager.observeRuntimeUpdate({ runtimeId, status: state, ...extra });
    };
    return { ...f, status, edge, advance: (ms: number) => tick(f.manager, ms) };
  }

  it("records Codex success separately from its pending reply, then fills that round and wakes once", async () => {
    const f = await setup();
    const completed = { runtimeId: f.runtimeId, sessionId: f.id, turnId: "exact-turn", turnCompleted: true };
    const wake = vi.fn<NonNullable<BotHostCallbacks["submitForemanPrompt"]>>(async () => true);
    f.callbacks.submitForemanPrompt = wake;
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async target => ({
      ...target, status: "idle", pendingPrompt: null, availability: "partial", entries: [],
    }));
    f.callbacks.readSessionOutput = read;
    await f.edge("running", { turnId: completed.turnId, turnStarted: true });
    await f.edge("idle", completed);
    await f.advance(3_000);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "completed", summary: null });
    expect(wake).not.toHaveBeenCalled();
    await f.edge("idle", { ...completed, turnId: "another-turn" });
    await f.edge("idle", completed);
    expect(read).toHaveBeenCalledTimes(1);
    const answer = "汉".repeat(1023) + "😀" + f.done.flags.token;
    read.mockImplementation(async target => ({ ...target, status: "idle", pendingPrompt: null, availability: "verified",
      entries: [{ role: "assistant", text: answer }] }));
    await f.advance(250);
    expect(read.mock.calls.map(([target]) => target.turnId)).toEqual(["exact-turn", "exact-turn"]);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "completed", summary: "汉".repeat(1023) });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]?.[1]).toContain("汉".repeat(600));
    await f.edge("idle", completed);
    await f.advance(10_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it.each(["cold-ledger", "restoring-watch"] as const)("fences a same-tick completion before the item is available (%s)", async mode => {
    const f = await fixture(1500, "alpha", false, false, mode);
    const runtimeId = mode === "restoring-watch" ? "codex:rebound" : f.runtimeId;
    const identity = { runtimeId, agentKind: "codex" as const, sessionId: f.id, cwd: f.root };
    f.callbacks.listSessions = async () => [{ ...identity, title: "worker", status: "idle" }];
    f.callbacks.runtimeStatus = () => "idle";
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async target => ({ ...target, status: "idle",
      pendingPrompt: null, availability: "verified", entries: [{ role: "assistant", text: "withdrawn" }] }));
    f.callbacks.readSessionOutput = read;
    await Promise.all([
      f.manager.observeRuntimeUpdate({ ...identity, status: "idle", turnCompleted: true, turnId: "turn-old" }),
      f.manager.observeRuntimeUpdate({ ...identity, status: "running", turnStarted: true, turnId: "turn-new" }),
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(f.notices).toEqual([]);
    expect(f.manager.userNotices()).toEqual([]);
    expect((await f.manager.read()).items[0]).toMatchObject({ runtimeId, status: "running", summary: null });
    const disk = JSON.parse(await readFile(f.ledgerPath, "utf8"));
    expect(disk.notices ?? []).toEqual([]);
    expect(disk.items[0]).toMatchObject({ runtimeId, status: "running", summary: null });
    expect(JSON.parse(await readFile(f.internalStatePath, "utf8")).itemMeta["item-A"].turnId).toBe("turn-new");
  });

  it("does not start a stale read when a completion and the next start are enqueued together", async () => {
    const f = await setup();
    f.callbacks.runtimeStatus = () => "idle"; // The runtime snapshot can lag the enqueued start.
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async target => ({ ...target, status: "idle",
      pendingPrompt: null, availability: "verified", entries: [{ role: "assistant", text: "old round answer" }] }));
    f.callbacks.readSessionOutput = read;
    const complete = f.edge("idle", { turnCompleted: true, turnId: "old" });
    const start = f.edge("running", { turnStarted: true, turnId: "next" });
    await Promise.all([complete, start]);
    await f.advance(10_000);
    expect(read).not.toHaveBeenCalled();
    expect(f.notices).toEqual([]);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "running", summary: null });
    expect(await readFile(f.ledgerPath, "utf8")).not.toContain("old round answer");
  });

  it("leaves no async rename window between the final turn check and a result becoming visible", async () => {
    const f = await setup();
    let start: Promise<void> | undefined;
    // An asynchronous replacement would yield after the last guard, allowing
    // a new start before the syscall. Inject exactly that interleaving if used.
    io.beforeAsyncRename = async (from, to) => {
      if (to !== f.ledgerPath) return;
      const next = JSON.parse(await readFile(from, "utf8"));
      if (next.notices?.some((n: BotNotice) => n.kind === "result")) {
        start = f.edge("running", { turnStarted: true, turnId: "next" });
      }
    };
    await f.edge("idle", { turnCompleted: true, turnId: "old", lastAssistantSummary: "completed" });
    await start;
    // Positive control: the real result reached disk; it did not just get suppressed.
    const disk = JSON.parse(await readFile(f.ledgerPath, "utf8"));
    expect(start).toBeUndefined();
    expect(disk.notices).toMatchObject([{ kind: "result" }]);
    expect(f.notices).toEqual(disk.notices);
  });

  it.each(["model ready", "model unavailable", "ledger", "notice"])("revokes the old result during %s before delivery", async stage => {
    const f = await setup();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const wake = vi.fn<NonNullable<BotHostCallbacks["submitForemanPrompt"]>>(async () => true);
    if (stage.startsWith("model")) {
      f.callbacks.submitForemanPrompt = wake;
      // The card snapshot resolves its model first. Only hold the actual wakeup.
      const resolve = f.modelResolver.resolve.bind(f.modelResolver);
      let armed = false;
      f.callbacks.onChanged = snapshot => { if (snapshot.items[0]?.status === "completed") armed = true; };
      vi.spyOn(f.modelResolver, "resolve").mockImplementation(async id => {
        if (armed) {
          armed = false;
          enter();
          await gate;
          if (stage === "model unavailable") throw new Error("not ready");
        }
        return resolve(id);
      });
    } else {
      io.afterWrite = async (path, body) => {
        if (!path.startsWith(f.ledgerPath + ".")) return;
        const state = JSON.parse(body);
        if (stage === "notice" ? !state.notices?.some((n: BotNotice) => n.kind === "result") : state.items[0].status !== "completed") return;
        io.afterWrite = undefined;
        enter();
        await gate;
      };
    }
    const completion = f.edge("idle", { turnCompleted: true, turnId: "old", lastAssistantSummary: "stale answer" });
    await entered;
    const start = f.edge("running", { turnStarted: true, turnId: "next" });
    release();
    await Promise.all([completion, start]);
    expect(wake).not.toHaveBeenCalled();
    expect(f.notices).toEqual([]);
    expect(f.manager.userNotices()).toEqual([]);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "running", summary: null });
    const disk = JSON.parse(await readFile(f.ledgerPath, "utf8"));
    expect(disk.notices ?? []).toEqual([]);
    expect(disk.items[0]).toMatchObject({ status: "running", summary: null });
  });

  it.each(["during read", "after read before commit"])("revokes an in-flight summary when a new turn arrives %s", async when => {
    const f = await setup();
    let release!: () => void, reading!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reading = resolve; });
    let newTurn: Promise<void> | undefined;
    const begin = () => { newTurn = f.edge("running", { turnStarted: true, turnId: "next" }); };
    let reads = 0;
    f.callbacks.readSessionOutput = async target => {
      if (++reads === 1) return null;
      reading();
      await gate;
      return { ...target, status: "idle", pendingPrompt: null, availability: "verified",
        // This getter runs only after the I/O promise has resolved. Enqueue the
        // start between extracting the reply and resuming the committing caller.
        get entries() {
          if (when === "after read before commit") queueMicrotask(begin);
          return [{ role: "assistant" as const, text: "old round answer" }];
        } };
    };
    await f.edge("running", { turnStarted: true, turnId: "old" });
    await f.edge("idle", { turnCompleted: true, turnId: "old" });
    await f.advance(3_000);
    await vi.advanceTimersByTimeAsync(250);
    await started;
    if (when === "during read") begin();
    release();
    await f.advance(0);
    expect(newTurn).toBeDefined();
    await newTurn;
    await f.advance(10_000);
    expect((await f.manager.read()).items[0]).toMatchObject({ round: 2, status: "running", summary: null });
    expect(reads).toBe(2);
    expect(f.notices).toEqual([]);
    expect(await readFile(f.internalStatePath, "utf8")).not.toContain("pendingTurnSummary");
    expect(await readFile(f.ledgerPath, "utf8")).not.toContain("old round answer");
  });

  it("cancels pending history work when a watched card is removed", async () => {
    const f = await setup();
    const runtimeId = "codex:watched";
    f.callbacks.listSessions = async () => [{ runtimeId, sessionId: "watched", agentKind: "codex", cwd: f.root, status: "running", title: "Watch" }];
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async () => null);
    f.callbacks.readSessionOutput = read;
    expect((await f.manager.watchExternalSession({ runtimeId, watch: true })).status).toBe("applied");
    await f.edge("running", { runtimeId, turnStarted: true, turnId: "watched-turn" });
    await f.edge("idle", { runtimeId, turnCompleted: true, turnId: "watched-turn" });
    await f.advance(3_000);
    expect(await readFile(f.internalStatePath, "utf8")).toContain("pendingTurnSummary");
    expect((await f.manager.watchExternalSession({ runtimeId, watch: false })).status).toBe("applied");
    await f.advance(10_000);
    expect(await readFile(f.internalStatePath, "utf8")).not.toContain("pendingTurnSummary");
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.notices).toEqual([]);
  });

  it.each(["disable", "scope", "dispose"])("discards pending turn retries on %s and never resumes stale work", async action => {
    const f = await setup();
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async () => null);
    f.callbacks.readSessionOutput = read;
    await f.edge("running", { turnStarted: true, turnId: "old" });
    await f.edge("idle", { turnCompleted: true, turnId: "old" });
    await f.advance(3_000);
    expect(await readFile(f.internalStatePath, "utf8")).toContain("pendingTurnSummary");
    let manager = f.manager;
    if (action === "dispose") {
      await manager.dispose();
      manager = await f.start();
    } else if (action === "scope") {
      const other = await mkdtemp(join(tmpdir(), "bot-other-scope-"));
      roots.push(other);
      expect((await manager.configure({ projectDirs: [other] })).status).toBe("applied");
      await manager.configure({ projectDirs: [f.root] });
    } else {
      await manager.configure({ enabled: false });
      await manager.configure({ enabled: true });
    }
    await tick(manager, 10_000);
    expect(await readFile(f.internalStatePath, "utf8")).not.toContain("pendingTurnSummary");
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.notices).toEqual([]);
  });

  it("cancels the old summary retry when the worker starts a different turn", async () => {
    const f = await setup();
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async () => null);
    f.callbacks.readSessionOutput = read;
    await f.edge("running", { turnStarted: true, turnId: "old" });
    await f.edge("idle", { turnCompleted: true, turnId: "old" });
    await f.advance(3_000);
    await f.edge("running", { turnStarted: true, turnId: "new" });
    await f.edge("idle", { turnCompleted: true, turnId: "new", lastAssistantSummary: "new only" });
    await f.advance(3_000);
    expect(read.mock.calls.map(([target]) => target.turnId)).toEqual(["old"]);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "completed", summary: "new only" });
  });

  it("does not loop or invent a summary when a completed Codex turn never supplies text", async () => {
    const f = await setup();
    const read = vi.fn<NonNullable<BotHostCallbacks["readSessionOutput"]>>(async target => ({
      ...target, status: "idle", pendingPrompt: null, availability: "verified", entries: [],
    }));
    f.callbacks.readSessionOutput = read;
    await f.edge("running", { turnStarted: true, turnId: "empty" });
    await f.edge("idle", { turnCompleted: true, turnId: "empty" });
    for (const delay of [3_000, 250, 750, 2_000, 20_000]) await f.advance(delay);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "completed", summary: null });
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    expect(read.mock.calls.map(([target]) => target.turnId)).toEqual(Array(4).fill("empty"));
  });

  // Worker output is untrusted, even if the RPC itself is authorized.
  it("never puts echoed credentials in the user question or options", async () => {
    const f = await fixture();
    const token = f.done.flags.token;
    const result = await f.manager.handleLoopbackRpc({ action: "worker-ask", flags: {
      item: f.done.flags.item, token, question: `无法交卷 ${token}`, options: `检查 --token ${token}|暂停`,
    } });
    expect(result.ok).toBe(true);
    expect(JSON.stringify([result, await f.manager.read()]).includes(token)).toBe(false);
  });

  // Invalid loopback outcomes or tokens must never alter the item state.
  it("rejects malformed loopback outcomes and wrong tokens without mutating the card", async () => {
    const f = await setup();
    await f.edge("running", { turnStarted: true, turnId: "t" });
    const bad = { ...f.done, flags: { ...f.done.flags, outcome: "unknown" } };
    expect((await f.manager.handleLoopbackRpc(bad)).ok).toBe(false);
    const prior = JSON.stringify((await f.manager.read()).items[0]);
    expect((await f.manager.handleLoopbackRpc({ ...f.done, flags: { ...f.done.flags, token: "wrong" } })).ok).toBe(false);
    expect(JSON.stringify((await f.manager.read()).items[0])).toBe(prior);
    expect((await f.manager.handleLoopbackRpc(f.done)).ok).toBe(true);
    expect((await f.manager.read()).items[0]?.status).toBe("completed");
  });

  it("keeps an interrupted task across idle, reconnect and stale reports until its own next turn", async () => {
    const f = await setup();
    const old = { runtimeId: f.runtimeId, turnId: "old" };
    await f.edge("running", { ...old, turnStarted: true });
    await f.edge("idle", { ...old, turnCompleted: true, lastAssistantSummary: "partial" });
    await f.advance(2_999);
    await f.manager.observeRuntimeUpdate({ ...old, turnCancelled: true });
    await f.edge("offline");
    const live = { runtimeId: "codex:new", sessionId: f.id, cwd: f.root, agentKind: "codex" as const };
    await f.edge("running", { ...live, online: true, cwd: f.root + "-other" });
    expect((await f.manager.read()).items[0]?.runtimeId).toBe(f.runtimeId);
    await f.edge("running", { ...live, online: true });
    await f.edge("running", { ...live, sessionId: "other", turnStarted: true, turnId: "wrong-session" });
    await f.edge("running", { ...live, turnStarted: true, turnId: old.turnId });
    await f.edge("idle", live);
    await f.advance(60_000);
    expect(f.notices).toEqual([]);
    expect((await f.manager.read()).items).toMatchObject([{ runtimeId: live.runtimeId, status: "needs_you", summary: null, pendingAction: null }]);
    await f.edge("running", { ...live, turnStarted: true, turnId: "new" });
    await f.edge("error", { ...old, turnCompleted: true });
    await f.edge("error", { ...live, turnCompleted: true, turnId: old.turnId });
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "running", pendingPrompt: null });
    await f.edge("idle", { ...live, turnId: "new", turnCompleted: true, lastAssistantSummary: "finished next turn" });
    await f.advance(3_000);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "completed", summary: "finished next turn" });
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps an existing approval and its deadline through interruption (resume first: %s)", async resumeFirst => {
    const f = await setup();
    const turn = { runtimeId: f.runtimeId, turnId: "paused" };
    await f.edge("running", { ...turn, turnStarted: true });
    f.pending.push(f.req);
    await f.observe();
    const pending = (await f.manager.read()).items[0]!.pendingAction;
    expect(pending?.kind).toBe("approval");
    await f.advance(999);
    await f.manager.observeRuntimeUpdate({ ...turn, turnCancelled: true });
    await f.edge("error", { ...turn, turnCompleted: true });
    expect((await f.manager.handleLoopbackRpc(f.done)).ok).toBe(false);
    const resume = () => f.edge("running", { turnStarted: true, turnId: "guided" });
    if (resumeFirst) await resume();
    await f.advance(1);
    expect(f.notices.map(n => n.kind)).toEqual(["decision"]);
    expect((await f.manager.read()).items[0]?.pendingAction).toEqual(pending);
    f.pending.length = 0;
    await f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, reconcileApprovals: true, resolvedId: f.req.requestId });
    if (!resumeFirst) {
      await f.edge("idle");
      await f.advance(3_000);
      expect((await f.manager.read()).items[0]).toMatchObject({ status: "needs_you", pendingAction: null });
      await resume();
    }
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "running", pendingPrompt: null });
    expect(f.respond).not.toHaveBeenCalled();
  });

  it("ignores startup idle, waits 2999/3000 ms from the first idle edge, and finishes naturally without mandatory loopback receipt", async () => {
    const f = await setup();
    await f.edge("idle");
    await f.advance(5_000);
    expect(f.notices).toEqual([]);
    await f.edge("running", { turnStarted: true, turnId: "one" });
    await f.edge("idle", { lastAssistantSummary: "turn summary" });
    await f.advance(2_999);
    await f.edge("idle");
    expect(f.notices).toEqual([]);
    expect((await f.manager.read()).items[0]!.status).toBe("running");
    await f.advance(1);
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    expect((await f.manager.read()).items[0]!.status).toBe("completed");
    await f.edge("idle");
    await f.advance(10_000);
    expect(f.notices).toHaveLength(1);
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("respects stop_worker as terminal even if a subsequent turn or loopback callback arrives", async () => {
    const f = await setup();
    await f.edge("running", { turnId: "first", turnStarted: true });
    expect((await f.manager.handleControl({ action: "stop_worker", itemId: "item-A" })).status).toBe("applied");
    await f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, turnId: "later", turnStarted: true, status: "running" });
    expect((await f.manager.handleLoopbackRpc(f.done)).ok).toBe(false);
    expect((await f.manager.read()).items[0]).toMatchObject({ status: "failed", pendingAction: null });
    expect(f.activate).not.toHaveBeenCalled();
  });

  it("cancels jitter, rejects old turns and rechecks live state even without a recovery event", async () => {
    const f = await setup();
    await f.edge("running", { turnStarted: true, turnId: "one" });
    await f.edge("idle");
    await f.advance(2_999);
    await f.edge("running");
    await f.edge("idle");
    await f.advance(2_999);
    await f.edge("running", { turnStarted: true, turnId: "two" });
    await f.edge("idle", { turnId: "one" });
    await f.advance(3_000);
    await f.edge("idle", { turnId: "two" });
    f.status.set(f.runtimeId, "running");
    await f.advance(3_000);
    expect(f.notices).toEqual([]);
    expect((await f.manager.read()).items[0]!.status).toBe("running");
  });

  it("uses 4999/5000 ms for offline, cancels immediately on online and does not extend on repeats", async () => {
    const f = await setup();
    await f.edge("offline");
    await f.advance(4_999);
    await f.edge("running", { online: true });
    await f.advance(1);
    await f.edge("offline");
    f.status.set(f.runtimeId, "idle");
    await f.advance(5_000);
    expect(f.notices).toEqual([]);
    await f.edge("offline");
    await f.advance(4_999);
    await f.edge("offline");
    expect(f.notices).toEqual([]);
    await f.advance(1);
    expect(f.notices.map(n => n.kind)).toEqual(["blocked"]);
    expect(f.notices[0]!.text).toContain("离线");
    expect((await f.manager.read()).items[0]!.status).toBe("running");
    await f.edge("offline");
    await f.advance(5_000);
    expect(f.notices).toHaveLength(1);
  });

  it("keeps independent deadlines in two sessions and invalidates an old runtime on reconnect", async () => {
    const f = await setup(true);
    const other = { runtimeId: "codex:other", sessionId: "other" };
    await f.edge("offline");
    await f.edge("running", other);
    await f.edge("idle", other);
    await f.advance(2_999);
    await f.edge("running", { runtimeId: "codex:new", sessionId: f.id, cwd: f.root, agentKind: "codex", online: true });
    await f.advance(1);
    expect(f.notices.map(n => n.subject)).toEqual(["item-B"]);
    await f.advance(2_000);
    expect(f.notices).toHaveLength(1);
    expect((await f.manager.read()).items[0]!.runtimeId).toBe("codex:new");
  });

  it("updates the card immediately; only the human reminder waits 999/1000 ms", async () => {
    const f = await setup();
    f.pending.push(f.req);
    await f.observe();
    await f.advance(0);
    expect((await f.manager.read()).items[0]!.pendingAction?.kind).toBe("approval");
    await f.advance(999);
    await f.observe();
    expect(f.notices).toEqual([]);
    await f.advance(1);
    await f.observe();
    await f.advance(1_000);
    expect(f.notices.map(n => n.kind)).toEqual(["decision"]);
    expect(f.respond).not.toHaveBeenCalled();
  });

  it("drops a resolved request and rechecks a replacement without carrying over the old deadline", async () => {
    const f = await setup();
    f.pending.push(f.req);
    await f.observe();
    await f.advance(999);
    f.pending.splice(0, 1, { ...f.req, requestId: "next" });
    await f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, reconcileApprovals: true, resolvedId: f.req.requestId });
    await f.advance(999);
    expect(f.notices).toEqual([]);
    f.pending.length = 0; // no resolved event: the registry itself must be checked
    await f.advance(1);
    expect(f.notices).toEqual([]);
    expect((await f.manager.read()).items[0]!.pendingAction).toBeNull();
  });

  it("does not defer urgent requests or real worker questions", async () => {
    const f = await setup();
    f.pending.push({ ...f.req, expiresAt: Date.now() + 500 });
    await f.observe();
    expect(f.notices.map(n => n.kind)).toEqual(["decision"]);
    const q = await fixture(1500, "question");
    await q.manager.handleLoopbackRpc({ action: "worker-ask", flags: { ...q.done.flags, question: "确认选择？" } });
    expect(q.notices.map(n => n.kind)).toEqual(["decision"]);
  });

  it("lets an authenticated receipt win over a turn patch during the three-second buffer", async () => {
    const f = await setup();
    await f.edge("running", { turnStarted: true, turnId: "one" });
    await f.edge("idle");
    await f.advance(2_999);
    await f.edge("idle", { turnId: "one", turnCompleted: true, lastAssistantSummary: "not a worker receipt" });
    expect(f.notices).toEqual([]);
    await f.manager.handleLoopbackRpc({ ...f.done, flags: { ...f.done.flags, outcome: "failed" } });
    expect((await f.manager.read()).items[0]!.status).toBe("failed");
    await f.advance(5_000);
    expect(f.notices.map(n => n.kind)).toEqual(["result"]);
  });

  it.each(["done", "error", "stop", "dispose"])("%s cancels the deferred approval reminder", async action => {
    const f = await setup();
    f.pending.push(f.req);
    await f.observe();
    await f.advance(999);
    if (action === "done") {
      f.pending.length = 0; // already resolved, but the native resolution has not arrived
      await f.manager.handleLoopbackRpc(f.done);
    }
    if (action === "error") await f.edge("error");
    if (action === "stop") await f.manager.handleControl({ action: "stop_worker", itemId: "item-A" });
    if (action === "dispose") await f.manager.dispose();
    await f.advance(10_000);
    expect(f.notices.map(n => n.kind)).toEqual(action === "done" || action === "error" ? ["result"] : []);
    expect(f.respond).not.toHaveBeenCalled();
  });

  it.each(["done", "error", "stop", "dispose"])("%s preempts all buffered work without a late reminder", async action => {
    const f = await setup(true);
    await f.edge("running");
    await f.edge("idle");
    await f.advance(2_999);
    if (action === "done") {
      await f.manager.handleLoopbackRpc(f.done);
      expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    } else if (action === "error") {
      await f.edge("error");
      expect((await f.manager.read()).items[0]!.status).toBe("failed");
      expect(f.notices.map(n => n.kind)).toEqual(["result"]);
    } else if (action === "stop") {
      await f.edge("offline");
      await f.manager.handleControl({ action: "stop_worker", itemId: "item-A" });
      expect((await f.manager.read()).items[0]!.status).toBe("failed");
    } else {
      await f.edge("offline", { runtimeId: "codex:other" });
      await f.manager.dispose();
    }
    await f.advance(10_000);
    expect(f.notices).toHaveLength(action === "done" || action === "error" ? 1 : 0);
  });
});

describe("worker silence hint", () => {
  const hint = "可能在等待电脑端操作";
  const delta: RuntimeEvent = { type: "message.delta", messageId: "answer", delta: "new output" };
  async function setup(two = false) {
    clock();
    const f = await fixture(1500, "alpha", two);
    const facts = new AgentStateFacts({ hostId: "test", registry: new AgentStateRegistry({ modelEpoch: "test" }), kindOf: () => "codex" });
    facts.observe(f.runtimeId, { type: "runtime.metadata", metadata: { runtimeId: f.runtimeId, sessionId: f.id,
      cwd: f.root, status: "running", name: "codex" } });
    f.callbacks.hasKnownWorkerWait = (...args) => facts.hasKnownWorkerWait(...args);
    const changes = vi.fn();
    f.callbacks.onChanged = changes;
    const event = (e: RuntimeEvent) => {
      facts.observe(f.runtimeId, e);
      f.manager.observeWorkerActivity(f.runtimeId, f.id, e);
    };
    const advance = async (ms: number) => {
      await tick(f.manager, ms);
      return (await f.manager.read()).items[0]?.activitySummary;
    };
    const status = (state: "idle" | "running" | "offline" | "error", turnId?: string) =>
      f.manager.observeRuntimeUpdate({ runtimeId: f.runtimeId, status: state, ...(turnId ? { turnId, turnStarted: true } : {}) });
    return { ...f, changes, event, advance, status };
  }

  it("shows once at 300000ms without any edge, never changes state, writes a notice or wakes the model", async () => {
    const f = await setup();
    const before = await f.manager.read();
    const ledger = await readFile(f.ledgerPath, "utf8");
    expect(await f.advance(299_999)).not.toBe(hint);
    expect(await f.advance(1)).toBe(hint);
    const after = await f.manager.read();
    expect(after.items[0]).toEqual({ ...before.items[0], activitySummary: hint });
    expect(after.revision).toBe(before.revision);
    expect(after.needsYouCount).toBe(0);
    expect(after.runningCount).toBe(1);
    await f.status("running");
    expect(await f.advance(900_000)).toBe(hint);
    expect(f.changes).toHaveBeenCalledTimes(1);
    expect(await readFile(f.ledgerPath, "utf8")).toBe(ledger);
    expect(f.notices).toEqual([]);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.activate).not.toHaveBeenCalled();
  });

  it("covers a dispatched read-only reviewer awaiting its first output with only the initial user message", async () => {
    const f = await setup();
    const activate = vi.fn(async () => ({ agentKind: "codex" as const, runtimeId: "codex:rev", sessionId: "rev" }));
    f.callbacks.activateSession = activate;
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("dispatch_worker", {
        title: "Review", repoPath: f.root, cwd: f.root, agentKind: "codex", readOnly: true, prompt: "review",
      })]),
      fauxAssistantMessage([fauxText("ok")]),
    ]);
    await f.manager.open({ prompt: "review" });
    expect(activate).toHaveBeenCalledTimes(1);
    expect((await f.manager.read()).items[0]).toMatchObject({ runtimeId: "codex:rev", status: "running" });
    await tick(f.manager, 299_999);
    f.manager.observeWorkerActivity("codex:rev", "rev", { type: "message.finished", message: { messageId: "first",
      timestamp: Date.now(), role: "user", content: [{ type: "text", text: "review" }] } });
    await tick(f.manager, 1);
    expect((await f.manager.read()).items[0]!.activitySummary).toBe(hint);
    f.manager.observeWorkerActivity("codex:rev", "rev", delta);
    await tick(f.manager, 0);
    expect((await f.manager.read()).items[0]!.activitySummary).not.toBe(hint);
    expect(f.notices).toEqual([]);
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("resets on assistant deltas and tool results, not empty deltas, running heartbeats or repeated tool updates", async () => {
    const f = await setup();
    await f.advance(299_999);
    f.event(delta);
    expect(await f.advance(299_999)).not.toBe(hint);
    await f.status("running");
    f.event({ ...delta, delta: " " });
    expect(await f.advance(1)).toBe(hint);
    const tool = { toolCallId: "tool", toolName: "read" };
    f.event({ ...tool, type: "tool.started", arguments: {} });
    expect(await f.advance(299_999)).not.toBe(hint);
    const progress: RuntimeEvent = { ...tool, type: "tool.updated", partialResult: "half" };
    f.event(progress);
    expect(await f.advance(299_999)).not.toBe(hint);
    f.event(progress);
    expect(await f.advance(1)).toBe(hint);
    f.event({ ...tool, type: "tool.finished", isError: false, result: "done" });
    expect(await f.advance(0)).not.toBe(hint);
    expect(f.changes).toHaveBeenCalledTimes(4);
    expect(f.notices).toEqual([]);
  });

  it("deduplicates live content across advancing snapshots; old turn and wrong scope cannot reset the timer", async () => {
    const f = await setup();
    await f.status("running", "one");
    await f.advance(299_999);
    await f.status("running", "two");
    const patch = (seq: number, text: string, turnId = "two"): RuntimeEvent => ({
      type: "session.patch", sessionId: f.id, seq, baseSeq: seq - 1, checkpointId: "cp", source: { epoch: "e", seq, ready: true },
      head: { leafId: null }, headCompleteness: "complete", live: { complete: true, tools: [],
        turn: { turnId, startedAt: 0, durationMs: seq * 1000 }, messages: [{ finished: false, contentComplete: true,
          message: { messageId: "m", timestamp: Date.now(), role: "assistant", content: [{ type: "text", text }] } }] } });
    expect(await f.advance(299_999)).not.toBe(hint);
    f.event(patch(1, "answer"));
    expect(await f.advance(299_999)).not.toBe(hint);
    f.event(patch(2, "answer"));
    f.event(patch(3, "late", "one"));
    f.manager.observeWorkerActivity(f.runtimeId, "wrong-session", delta);
    f.manager.observeWorkerActivity("foreign-runtime", f.id, delta);
    expect(await f.advance(1)).toBe(hint);
    f.event(patch(4, "answer plus new output"));
    expect(await f.advance(0)).not.toBe(hint);
  });

  it.each(["queued", "task", "compaction", "retry", "interaction"])("excludes confirmed %s and starts a fresh window on release", async reason => {
    const f = await setup();
    const change = (waiting: boolean): RuntimeEvent => {
      if (reason === "queued") return { type: "delivery.snapshot", items: waiting ? [
        { queueId: "q", text: "next", delivery: "followUp", state: "accepted" }] : [] };
      if (reason === "task") return { type: "execution.tasks", tasks: { availability: "ready", truncated: false,
        items: [{ id: "build", kind: "background", title: "build", status: waiting ? "running" : "completed" }] } };
      if (reason === "interaction") return { type: "interaction.snapshot", requests: waiting ? [{ runtimeId: f.runtimeId,
        requestId: "req", extensionId: "ext", kind: "confirm", title: "check", expiresAt: Date.now() + 900_000 }] : [] };
      const phase = waiting ? "running" as const : "idle" as const;
      return { type: "execution.activity", compaction: reason === "compaction" ? { phase } : "unavailable",
        retry: reason === "retry" ? { phase } : "unavailable" };
    };
    await f.advance(299_999);
    f.event(change(true));
    expect(await f.advance(600_000)).not.toBe(hint);
    f.event(change(false));
    expect(await f.advance(299_999)).not.toBe(hint);
    f.event(change(false));
    expect(await f.advance(1)).toBe(hint);
    f.event(change(true));
    expect(await f.advance(0)).not.toBe(hint);
    expect(f.notices).toEqual([]);
  });

  it.each(["idle", "offline", "done", "question", "approval", "stop", "disabled", "disposed"])("clears on %s, with no stale reminder", async end => {
    const f = await setup();
    expect(await f.advance(300_000)).toBe(hint);
    if (end === "idle" || end === "offline") {
      f.callbacks.runtimeStatus = () => end;
      await f.status(end);
    } else if (end === "done") await f.manager.handleLoopbackRpc(f.done);
    else if (end === "question") await f.manager.handleLoopbackRpc({ action: "worker-ask", flags: { ...f.done.flags, question: "Which?" } });
    else if (end === "approval") { f.pending.push(f.req); await f.observe(); }
    else if (end === "stop") await f.manager.handleControl({ action: "stop_worker", itemId: "item-A" });
    else if (end === "disabled") await f.manager.configure({ enabled: false });
    else await f.manager.dispose();
    expect(await f.advance(0)).not.toBe(hint);
    expect(await f.advance(600_000)).not.toBe(hint);
    expect(f.notices.some(n => n.text.includes(hint))).toBe(false);
  });

  it("rechecks the actual runtime at the deadline even if the offline event is missing", async () => {
    const f = await setup();
    await f.advance(299_999);
    f.callbacks.runtimeStatus = () => "offline";
    expect(await f.advance(1)).not.toBe(hint);
    expect(f.changes).not.toHaveBeenCalled();
    f.callbacks.runtimeStatus = () => "running";
    await f.status("running");
    expect(await f.advance(299_999)).not.toBe(hint);
    expect(await f.advance(1)).toBe(hint);
  });

  it("never restores a transient hint on restart or publishes an expired timer after disposal", async () => {
    const f = await setup();
    await f.advance(299_999);
    await f.manager.dispose();
    const manager = await f.start();
    await tick(manager, 1);
    expect(f.changes).not.toHaveBeenCalled();
    await tick(manager, 299_999);
    expect((await manager.read()).items[0]!.activitySummary).toBe(hint);
    await manager.dispose();
    const again = await f.start();
    expect((await again.read()).items[0]!.activitySummary).not.toBe(hint);
    expect(f.notices).toEqual([]);
  });

  it("isolates concurrent sessions and restarts on a new runtime, not on repeated status", async () => {
    const f = await setup(true);
    await f.advance(299_999);
    f.callbacks.runtimeStatus = id => id === f.runtimeId ? "offline" : "running";
    await f.manager.observeRuntimeUpdate({ runtimeId: "codex:new", sessionId: f.id, cwd: f.root, agentKind: "codex", online: true, status: "running" });
    expect(await f.advance(1)).not.toBe(hint);
    expect((await f.manager.read()).items[1]!.activitySummary).toBe(hint);
    f.event(delta);
    await f.manager.observeRuntimeUpdate({ runtimeId: "codex:new", status: "running" });
    expect(await f.advance(299_999)).toBe(hint);
    f.manager.observeWorkerActivity("codex:other", "other", delta);
    expect(await f.advance(0)).toBe(hint);
    expect((await f.manager.read()).items[1]!.activitySummary).not.toBe(hint);
  });
});
