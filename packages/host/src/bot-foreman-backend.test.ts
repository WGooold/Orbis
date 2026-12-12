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
  return { backend, runtimeId, botId: manager.botId, prompt, finishBusy, nextReply, events, send, sync, states };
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
