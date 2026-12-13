import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { ChatMessageSchema, type RuntimeEvent } from "@orbis/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";

type Reply = Awaited<ReturnType<BotManager["coreEngine"]["prompt"]>>;
const completed: Reply = { ok: true, text: "ok", outcome: "completed" };

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "orbis-bot-queue-"));
  const manager = new BotManager(root, { modelResolver: new BotModelResolver({ modelsFactory: () => createModels() }) });
  const subscribe = vi.spyOn(manager.coreEngine, "subscribe");
  const backend = new BotForemanBackend({
    hostId: "host",
    resolveBotManager: async () => manager,
    listBotManagers: async () => [manager],
  });
  onTestFinished(async () => {
    await backend.stop();
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  });
  vi.spyOn(manager, "drainPendingNotices").mockResolvedValue(undefined);
  const replies: ((reply: Reply) => void)[] = [];
  const prompt = vi.spyOn(manager.coreEngine, "prompt").mockImplementation(() => new Promise(resolve => replies.push(resolve)));
  const nextReply = async () => {
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    return replies.shift()!;
  };
  const events: RuntimeEvent[] = [];
  backend.setEventSink(event => events.push(event));
  const runtimeId = "orbis-bot";
  await backend.ensureBotOnline();
  const send = (messageId: string, commandId = messageId) => backend.dispatchCommand(runtimeId, commandId, {
    type: "user_message", messageId, text: "同一条文字", delivery: "followUp",
  });
  const sync = () => {
    const offset = events.length;
    backend.dispatchCommand(runtimeId, `read-${offset}`, {
      type: "session.sync", sessionId: runtimeId, syncId: `sync-${offset}`, range: "preview",
    });
    const results = events.slice(offset);
    const chat = results.find(e => e.type === "session.snapshot");
    const delivery = results.find(e => e.type === "delivery.snapshot");
    if (!chat || !delivery) throw new Error("missing Bot snapshots");
    const waiting = delivery.items.filter(item => item.state === "accepted").map(item => item.queueId);
    const live = chat.live?.messages.filter(row => row.message.role === "user").map(row => row.message.clientMessageId);
    const users = chat.entries.map(entry => ChatMessageSchema.parse(entry.data.message))
      .filter(message => message.role === "user").map(message => message.clientMessageId);
    return { waiting, live, users };
  };
  const states = (id: string) => events.flatMap(e => e.type === "message.queued" && e.queueId === id ? [e.state] : []);
  send("busy");
  const finishBusy = await nextReply();
  send("A");
  send("B");
  const emit = subscribe.mock.calls[0]![0];
  return { backend, runtimeId, botId: manager.botId, emit, prompt, finishBusy, nextReply, events, send, sync, states };
}

it("retires only the consumed Bot message while its reply is still blocked, including on resync and replay", async () => {
  const { backend, runtimeId, prompt, finishBusy, nextReply, events, send, sync, states } = await setup();
  expect(sync().waiting).toEqual(["A", "B"]);
  finishBusy(completed);
  const finishA = await nextReply();

  expect(backend.runtimeStatus(runtimeId)).toBe("running");
  expect(states("A")).toEqual(["accepted", "delivered"]);
  expect(states("B")).toEqual(["accepted"]);
  const delivered = events.findIndex(e => e.type === "message.queued" && e.queueId === "A" && e.state === "delivered");
  expect(events.slice(0, delivered).some(e => e.type === "session.patch" &&
    e.live?.messages.some(row => row.message.clientMessageId === "A"))).toBe(true);
  send("A", "replay-A");
  backend.announce(runtimeId);
  expect(events.filter(e => e.type === "delivery.snapshot").at(-1)).toMatchObject({
    complete: true, items: [{ queueId: "A", state: "delivered" }, { queueId: "B", state: "accepted" }],
  });
  expect(sync()).toEqual({ waiting: ["B"], live: ["A"], users: ["busy"] });
  expect(events.filter(e => e.type === "turn.finished")).toHaveLength(1);

  finishA(completed);
  const finishB = await nextReply();
  expect(sync()).toEqual({ waiting: [], live: ["B"], users: ["busy", "A"] });
  finishB(completed);
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));
  expect(sync()).toEqual({ waiting: [], live: [], users: ["busy", "A", "B"] });
  expect(states("A")).toEqual(["accepted", "delivered"]);
  expect(prompt).toHaveBeenCalledTimes(3);
});

it("retains the user message on a failed reply but rolls back a turn aborted without output", async () => {
  const { backend, runtimeId, finishBusy, nextReply, events, send, sync, states } = await setup();
  finishBusy(completed);
  const finishA = await nextReply();
  finishA({ ok: false, text: "", outcome: "error", errorMessage: "test failure" });
  const finishB = await nextReply();
  expect(events).toContainEqual(expect.objectContaining({ type: "turn.finished", outcome: "failed" }));
  expect(states("A")).toEqual(["accepted", "delivered"]);
  send("A", "retry-failed-A");
  expect(events).toContainEqual(expect.objectContaining({ commandId: "retry-failed-A", status: "failure" }));
  expect(sync()).toEqual({ waiting: [], live: ["B"], users: ["busy", "A"] });
  finishB({ ok: false, text: "", outcome: "aborted" });
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));
  expect(states("B").at(-1)).toBe("cancelled");
  expect(sync()).toEqual({ waiting: [], live: [], users: ["busy", "A"] });
});

it("rejects still-waiting messages without marking them delivered when the Bot goes offline", async () => {
  const { backend, botId, finishBusy, prompt, states } = await setup();
  await backend.takeBotOffline(botId);
  finishBusy({ ok: false, text: "", outcome: "aborted" });
  expect(states("A")).toEqual(["accepted", "rejected"]);
  expect(states("B")).toEqual(["accepted", "rejected"]);
  expect(prompt).toHaveBeenCalledTimes(1);
});

it("commits each tool turn before the next reply without completing the prompt or draining its queue", async () => {
  const { backend, runtimeId, emit, events, prompt, finishBusy, nextReply, send, sync } = await setup();
  const starts = () => events.filter(e => e.type === "turn.started");
  const ends = () => events.filter(e => e.type === "turn.finished");
  const live = () => events.filter(e => e.type === "session.patch").at(-1)?.live;
  const thinking = "核对任务进度。".repeat(160);
  for (let i = 0; i < 4; i++) {
    const turnId = starts()[i]!.turnId;
    emit({ type: "thinking_delta", delta: thinking });
    emit({ type: "text_delta", delta: `第 ${i + 1} 步。` });
    emit({ type: "tool_start", toolName: "look_around", toolCallId: "same-id" });
    emit({ type: "tool_end", toolName: "look_around", toolCallId: "same-id", isError: false, resultText: "ok" });
    sync();
    expect(live()?.messages.find(m => m.message.role === "assistant")?.message.content).toEqual([
      { type: "thinking", text: thinking }, { type: "text", text: `第 ${i + 1} 步。` },
    ]);
    expect(live()?.messages.find(m => m.message.role === "tool")?.message.toolSummary?.turnId).toBe(turnId);
    emit({ type: "turn_boundary", endedAt: Date.now() });
    expect(ends()[i]).toMatchObject({ turnId, outcome: "unknown" });
    expect(ends()[i]?.persistedMessages).toHaveLength(i === 0 ? 3 : 2);
    expect(live()?.turn?.turnId).toBe(starts()[i + 1]?.turnId);
    expect(live()?.messages).toEqual([]);
    expect(backend.runtimeStatus(runtimeId)).toBe("running");
  }
  expect(new Set(starts().map(t => t.turnId)).size).toBe(5);
  const mappings = ends().flatMap(e => e.persistedMessages ?? []);
  expect(new Set(mappings.map(m => m.messageId)).size).toBe(9);
  // The preview may page out the first message. Check the canonical entries by mapping.
  const messages = await Promise.all(mappings.map(async ({ entryId }) =>
    ChatMessageSchema.parse((await backend.readSessionEntry(runtimeId, runtimeId, entryId))?.data.message)));
  expect(messages.map(m => m.messageId)).toEqual(mappings.map(m => m.messageId));
  expect(messages.filter(m => m.role === "user").map(m => m.clientMessageId)).toEqual(["busy"]);
  expect(messages.filter(m => m.role === "assistant").map(m => m.content[0])).toEqual(
    Array.from({ length: 4 }, () => ({ type: "thinking", text: thinking })));
  expect(sync()).toMatchObject({ waiting: ["A", "B"], live: [] });
  send("busy", "replay");
  expect(events).toContainEqual(expect.objectContaining({ commandId: "replay", status: "pending" }));
  expect(prompt).toHaveBeenCalledTimes(1);
  emit({ type: "text_delta", delta: "好了。" });
  sync();
  expect(live()?.messages.map(m => m.message.content)).toEqual([[{ type: "text", text: "好了。" }]]);
  finishBusy({ ...completed, text: "好了。" });
  const finishA = await nextReply();
  expect(ends()[4]).toMatchObject({ turnId: starts()[4]!.turnId, outcome: "completed" });
  expect(ends()[4]?.persistedMessages).toHaveLength(1);
  expect(events).toContainEqual(expect.objectContaining({ commandId: "replay", status: "success" }));
  expect(sync()).toMatchObject({ waiting: ["B"], live: ["A"] });
  finishA(completed);
  const finishB = await nextReply();
  finishB(completed);
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));
});

it("keeps a queued prompt delivered when stopped after its first committed tool turn", async () => {
  const { backend, runtimeId, emit, events, finishBusy, nextReply, states, sync } = await setup();
  finishBusy(completed);
  const finishA = await nextReply();
  emit({ type: "tool_start", toolName: "look_around", toolCallId: "tool" });
  emit({ type: "tool_end", toolName: "look_around", toolCallId: "tool", isError: false });
  emit({ type: "turn_boundary", endedAt: Date.now() });
  backend.dispatchCommand(runtimeId, "stop-A", { type: "stop" });
  finishA({ ok: false, text: "", outcome: "aborted" });
  const finishB = await nextReply();
  expect(states("A")).toEqual(["accepted", "delivered"]);
  expect(events.filter(e => e.type === "turn.finished").map(e => e.outcome)).toEqual(["completed", "unknown", "cancelled"]);
  expect(events).toContainEqual(expect.objectContaining({ commandId: "stop-A", status: "success" }));
  expect(sync()).toEqual({ waiting: [], live: ["B"], users: ["busy", "A"] });
  finishB(completed);
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));
});
