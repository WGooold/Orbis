import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { ChatMessageSchema, WIRE_LIVE_LIMIT_BYTES, type ChatMessage, type RuntimeEvent } from "@orbis/protocol";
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
  const snapshot = (range: "preview" | "history" = "preview", beforeEntryId?: string) => {
    const offset = events.length;
    backend.dispatchCommand(runtimeId, `read-${offset}`, {
      type: "session.sync",
      sessionId: runtimeId,
      syncId: `sync-${offset}`,
      range,
      ...(beforeEntryId ? { beforeEntryId } : {}),
    });
    const results = events.slice(offset);
    const chat = results.find(e => e.type === "session.snapshot");
    const delivery = results.find(e => e.type === "delivery.snapshot");
    if (!chat || !delivery) throw new Error("missing Bot snapshots");
    return { chat, delivery };
  };
  const sync = () => {
    const { chat, delivery } = snapshot();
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
  return { backend, manager, runtimeId, botId: manager.botId, emit, prompt, finishBusy, nextReply, events, send, snapshot, sync, states };
}

it("segments a non-managed background delivery at settlement without streaming or truncating it", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbis-bot-background-"));
  const manager = new BotManager(root, { modelResolver: new BotModelResolver({ modelsFactory: () => createModels() }) });
  const backend = new BotForemanBackend({
    hostId: "host", resolveBotManager: async () => manager, listBotManagers: async () => [manager],
  });
  onTestFinished(async () => {
    await backend.stop();
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const adapter = await manager.ensureEngineAdapter();
  Object.defineProperty(adapter, "managedSession", { value: undefined });
  const text = "交付结果🧭".repeat(800);
  vi.spyOn(manager, "promptFromBackground").mockResolvedValue({ ...completed, text });
  const events: RuntimeEvent[] = [];
  backend.setEventSink(e => events.push(e));
  await backend.ensureBotOnline();
  await backend.submitPrompt(manager.botId, "[后台事件：工人回合结束]", { silentTrigger: true });
  await vi.waitFor(() => expect(events.some(e => e.type === "turn.finished")).toBe(true));
  const parts = events.filter(e => e.type === "message.finished").map(e => e.message.content[0])
    .map(b => b?.type === "text" ? b.text : "");
  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(WIRE_LIVE_LIMIT_BYTES / 2);
  expect(parts.join("")).toBe(text);
  expect(events.some(e => e.type === "message.started" || e.type === "message.delta")).toBe(false);
  expect(events.find(e => e.type === "turn.finished")?.persistedMessages).toHaveLength(parts.length);
});

it("keeps queued Bot uploads in the bubble and out of owner text and delivery previews", async () => {
  const { backend, manager, runtimeId, finishBusy, nextReply, events, snapshot, prompt } = await setup();
  const prepare = vi.spyOn(manager, "prepareManagedPrompt");
  const file = join(manager.homeDir, ".orbis-uploads", "a".repeat(64), "report.pdf");
  const sendFile = (id: string, path = file) => backend.dispatchCommand(runtimeId, id, {
    type: "user_message", messageId: "files", text: "看附件", attachments: [path], delivery: "followUp",
  });
  sendFile("first");
  sendFile("retry");
  sendFile("conflict", file + ".txt");
  expect(events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "conflict", status: "message_id_conflict" }));
  expect(snapshot().delivery.items.filter(item => item.queueId === "files")).toMatchObject([{ text: "看附件" }]);
  finishBusy(completed);
  (await nextReply())(completed); // A
  (await nextReply())(completed); // B
  const finish = await nextReply();
  expect(prepare.mock.calls.at(-1)?.[0].displayText).toBe("看附件");
  expect(prompt.mock.calls.at(-1)?.[0]).toContain(`透传）：${JSON.stringify([file])}`);
  const content = [{ type: "text", text: `看附件\n\n附件路径：\n${file}` }];
  expect(snapshot().chat.live?.messages.find(row => row.message.clientMessageId === "files")?.message.content).toEqual(content);
  finish(completed);
  await vi.waitFor(() => expect(events.filter(e => e.type === "message.finished" && e.message.clientMessageId === "files"))
    .toMatchObject([{ message: { content } }]));
});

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

it("keeps tool calls and thinking out of live and committed Bot history without draining the queue", async () => {
  const { backend, runtimeId, emit, events, prompt, finishBusy, nextReply, send, snapshot, sync } = await setup();
  const starts = () => events.filter(e => e.type === "turn.started");
  const ends = () => events.filter(e => e.type === "turn.finished");
  const live = () => events.filter(e => e.type === "session.patch").at(-1)?.live;
  const thinking = "核对任务进度。".repeat(160);
  for (let i = 0; i < 4; i++) {
    const turnId = starts()[i]!.turnId;
    emit({ type: "thinking_delta", delta: thinking });
    emit({ type: "text_delta", delta: `第 ${i + 1} 步。` });
    const visible = snapshot().chat.live?.messages;
    expect(visible?.at(-1)?.message).toMatchObject({ role: "assistant", content: [{ type: "text", text: `第 ${i + 1} 步。` }] });
    emit({ type: "tool_start", toolName: "look_around", toolCallId: "same-id" });
    expect(snapshot().chat.live?.messages).toEqual(visible);
    emit({ type: "tool_end", toolName: "look_around", toolCallId: "same-id", isError: false, resultText: "ok" });
    const afterTool = snapshot().chat;
    expect(afterTool.live?.messages).toEqual(visible);
    expect(afterTool.entries.some(e => (e.data.message as { role: string }).role === "tool")).toBe(false);
    emit({ type: "turn_boundary", endedAt: Date.now() });
    expect(ends()[i]).toMatchObject({ turnId, outcome: "unknown" });
    expect(ends()[i]?.persistedMessages).toHaveLength(i === 0 ? 2 : 1);
    expect(live()?.turn?.turnId).toBe(starts()[i + 1]?.turnId);
    expect(live()?.messages).toEqual([]);
    expect(backend.runtimeStatus(runtimeId)).toBe("running");
  }
  expect(new Set(starts().map(t => t.turnId)).size).toBe(5);
  const mappings = ends().flatMap(e => e.persistedMessages ?? []);
  expect(new Set(mappings.map(m => m.messageId)).size).toBe(5);
  // The preview may page out the first message. Check the canonical entries by mapping.
  const messages = await Promise.all(mappings.map(async ({ entryId }) =>
    ChatMessageSchema.parse((await backend.readSessionEntry(runtimeId, runtimeId, entryId))?.data.message)));
  expect(messages.map(m => m.messageId)).toEqual(mappings.map(m => m.messageId));
  expect(messages.filter(m => m.role === "user").map(m => m.clientMessageId)).toEqual(["busy"]);
  const thinkingMessages = messages.filter(m => m.role === "assistant" && m.content[0]?.type === "thinking");
  const textMessages = messages.filter(m => m.role === "assistant" && m.content[0]?.type === "text");
  expect(thinkingMessages).toEqual([]);
  expect(textMessages.map(m => m.content[0])).toEqual(
    Array.from({ length: 4 }, (_, i) => ({ type: "text", text: `第 ${i + 1} 步。` })));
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

// Long multibyte thinking/text and tool calls must segment into history mid-turn so live preview never truncates or drains queued turns early.
it("segments visible multibyte text without exposing thinking, tools or releasing queued messages", async () => {
  const { backend, runtimeId, emit, events, prompt, finishBusy, nextReply, snapshot, states } = await setup();
  const segmentLimit = WIRE_LIVE_LIMIT_BYTES / 2;
  const thought = "推理🧭".repeat(960);
  emit({ type: "thinking_delta", delta: thought });
  emit({ type: "thinking_delta", delta: "末尾" });

  const duringThought = snapshot().chat;
  expect(duringThought.live?.messages).toHaveLength(1);
  expect(duringThought.live?.messages[0]?.message.role).toBe("user");
  expect(duringThought.entries.every(entry => entry.data.wireTruncation === undefined)).toBe(true);
  expect(events.some(e => e.type === "turn.finished")).toBe(false);
  expect(states("A")).toEqual(["accepted"]);
  expect(states("B")).toEqual(["accepted"]);
  expect(prompt).toHaveBeenCalledTimes(1);

  const longBody = "正文🚀".repeat(600);
  emit({ type: "text_delta", delta: longBody });
  emit({ type: "text_delta", delta: "接续" });
  const duringBody = snapshot().chat;
  expect(duringBody.live?.messages).toHaveLength(1);
  expect(duringBody.live?.messages[0]?.message.content[0]).toMatchObject({
    type: "text",
    text: expect.stringMatching(/接续$/u),
  });

  emit({ type: "tool_start", toolName: "look_around", toolCallId: "tc-seg" });
  expect(snapshot().chat.live?.messages).toEqual(duringBody.live?.messages);
  emit({ type: "tool_end", toolName: "look_around", toolCallId: "tc-seg", isError: false, resultText: "done" });
  const afterTool = snapshot().chat;
  expect(afterTool.live?.messages).toEqual(duringBody.live?.messages);
  expect(afterTool.entries).toEqual(duringBody.entries);
  expect(events.some(e => e.type === "turn.finished")).toBe(false);
  expect(states("A")).toEqual(["accepted"]);

  emit({ type: "text_delta", delta: "最终结论" });
  expect(snapshot().chat.live?.messages).toMatchObject([
    { message: { role: "assistant", content: [{ type: "text", text: expect.stringMatching(/接续\n\n最终结论$/u) }] } },
  ]);

  const fullText = `${longBody}接续\n\n最终结论`;
  finishBusy({ ok: true, text: fullText, outcome: "completed" });
  const finishA = await nextReply();
  expect(states("A")).toEqual(["accepted", "delivered"]);

  const finished = events.find((e): e is Extract<RuntimeEvent, { type: "turn.finished" }> => e.type === "turn.finished")!;
  expect(finished.outcome).toBe("completed");
  const mappings = finished.persistedMessages ?? [];
  const messages = await Promise.all(mappings.map(async ({ entryId }) =>
    ChatMessageSchema.parse((await backend.readSessionEntry(runtimeId, runtimeId, entryId))?.data.message)));
  expect(messages.filter(m => m.role === "user")).toHaveLength(1);
  expect(messages.filter(m => m.role === "tool")).toHaveLength(0);
  const assistantBlocks = messages.filter(m => m.role === "assistant").flatMap(m => m.content);
  for (const block of assistantBlocks) {
    if (!("text" in block)) continue;
    expect(Buffer.byteLength(block.text, "utf8")).toBeLessThanOrEqual(segmentLimit);
    expect(Buffer.from(block.text, "utf8").toString("utf8")).toBe(block.text);
  }
  expect(assistantBlocks.some(b => b.type === "thinking")).toBe(false);
  expect(assistantBlocks.filter(b => b.type === "text").map(b => b.text).join("")).toBe(fullText);

  finishA(completed);
  const finishB = await nextReply();
  finishB(completed);
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));
});

// Once segments or tools have been committed mid-turn, completion/stop/failure must not duplicate res.text or turn.user or misclassify delivery.
it("avoids duplicating res.text or turn.user when a turn ends after mid-turn segmentation across completion, stop, and failure", async () => {
  const { backend, runtimeId, emit, events, finishBusy, nextReply, snapshot, states } = await setup();

  // 1) Normal completion right after tool_end: must not re-append res.text or duplicate user.
  emit({ type: "text_delta", delta: "已输出的正文" });
  emit({ type: "tool_start", toolName: "look_around", toolCallId: "t1" });
  emit({ type: "tool_end", toolName: "look_around", toolCallId: "t1", isError: false, resultText: "ok" });
  finishBusy({ ok: true, text: "已输出的正文", outcome: "completed" });
  const finishA = await nextReply();

  const firstFinish = events.filter((e): e is Extract<RuntimeEvent, { type: "turn.finished" }> => e.type === "turn.finished")[0]!;
  const firstMsgs = await Promise.all((firstFinish.persistedMessages ?? []).map(async ({ entryId }) =>
    ChatMessageSchema.parse((await backend.readSessionEntry(runtimeId, runtimeId, entryId))?.data.message)));
  expect(firstMsgs.filter(m => m.role === "user")).toHaveLength(1);
  expect(firstMsgs.filter(m => m.role === "assistant").map(m => m.content)).toEqual([
    [{ type: "text", text: "已输出的正文" }],
  ]);
  expect(firstMsgs.filter(m => m.role === "tool")).toHaveLength(0);

  // 2) Queued prompt A stopped after mid-turn segmentation + tool_start: stays delivered, keeps segments, drops unfinished tool.
  const partial = "分段正文🧭".repeat(600);
  emit({ type: "text_delta", delta: partial });
  emit({ type: "tool_start", toolName: "look_around", toolCallId: "t2-running" });
  backend.dispatchCommand(runtimeId, "stop-A", { type: "stop" });
  finishA({ ok: false, text: "", outcome: "aborted" });
  const finishB = await nextReply();

  expect(states("A")).toEqual(["accepted", "delivered"]);
  expect(events).toContainEqual(expect.objectContaining({ commandId: "stop-A", status: "success" }));
  const secondFinish = events.filter((e): e is Extract<RuntimeEvent, { type: "turn.finished" }> => e.type === "turn.finished")[1]!;
  expect(secondFinish.outcome).toBe("cancelled");
  const secondMsgs = await Promise.all((secondFinish.persistedMessages ?? []).map(async ({ entryId }) =>
    ChatMessageSchema.parse((await backend.readSessionEntry(runtimeId, runtimeId, entryId))?.data.message)));
  expect(secondMsgs.filter(m => m.role === "user").map(m => m.clientMessageId)).toEqual(["A"]);
  expect(secondMsgs.filter(m => m.role === "tool")).toHaveLength(0);
  expect(secondMsgs.filter(m => m.role === "assistant").flatMap(m => m.content).map(b => "text" in b ? b.text : "").join("")).toBe(partial);

  // 3) Queued prompt B fails after mid-turn segmentation + tool_end: stays delivered, no duplicate user or synthetic error reply.
  emit({ type: "text_delta", delta: "部分回答" });
  emit({ type: "tool_start", toolName: "look_around", toolCallId: "t3" });
  emit({ type: "tool_end", toolName: "look_around", toolCallId: "t3", isError: false });
  finishB({ ok: false, text: "", outcome: "error", errorMessage: "upstream_500" });
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));

  expect(states("B")).toEqual(["accepted", "delivered"]);
  const thirdFinish = events.filter((e): e is Extract<RuntimeEvent, { type: "turn.finished" }> => e.type === "turn.finished")[2]!;
  expect(thirdFinish.outcome).toBe("failed");
  const thirdMsgs = await Promise.all((thirdFinish.persistedMessages ?? []).map(async ({ entryId }) =>
    ChatMessageSchema.parse((await backend.readSessionEntry(runtimeId, runtimeId, entryId))?.data.message)));
  expect(thirdMsgs.filter(m => m.role === "user").map(m => m.clientMessageId)).toEqual(["B"]);
  expect(thirdMsgs.filter(m => m.role === "assistant").map(m => m.content)).toEqual([
    [{ type: "text", text: "部分回答" }],
  ]);
  expect(thirdMsgs.filter(m => m.role === "tool")).toHaveLength(0);
  expect(snapshot().chat.live?.messages).toEqual([]);
});

// Restoring oversized persisted transcripts must segment visible text into <= 4 KiB entries so session.sync never triggers wireTruncation.
it("segments oversized persisted transcripts on restore so session.sync never triggers wireTruncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbis-bot-restore-seg-"));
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

  const hugeThinking = "深度思考🧠".repeat(2_000); // ~32 KiB (> 24 KiB WIRE_ENTRY_LIMIT_BYTES)
  const hugeText = "长篇回答🚀".repeat(2_000); // ~32 KiB (> 24 KiB WIRE_ENTRY_LIMIT_BYTES)
  vi.spyOn(manager.coreEngine, "readPersistedTranscript").mockResolvedValue([
    { role: "user", text: "请详细分析", timestamp: 1_000 },
    { role: "assistant", thinking: hugeThinking, text: hugeText, timestamp: 2_000 },
  ]);

  const events: RuntimeEvent[] = [];
  backend.setEventSink(event => events.push(event));
  const runtimeId = "orbis-bot";
  await backend.ensureBotOnline();

  // Page through all restored entries via session.sync to simulate client recovery after Host restart.
  const allEntries: Extract<RuntimeEvent, { type: "session.snapshot" }>["entries"] = [];
  let beforeEntryId: string | undefined;
  for (let page = 0; page < 10; page++) {
    const offset = events.length;
    backend.dispatchCommand(runtimeId, `sync-${page}`, {
      type: "session.sync",
      sessionId: runtimeId,
      syncId: `sync-${page}`,
      range: beforeEntryId ? "history" : "preview",
      ...(beforeEntryId ? { beforeEntryId } : {}),
    });
    const snap = events.slice(offset).find(
      (e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> => e.type === "session.snapshot",
    )!;
    allEntries.unshift(...snap.entries);
    if (!snap.hasOlder || snap.entries.length === 0) break;
    beforeEntryId = snap.entries[0]!.entryId;
  }

  expect(allEntries.length).toBeGreaterThan(2);
  expect(allEntries.every(entry => entry.data.wireTruncation === undefined)).toBe(true);

  const segmentLimit = WIRE_LIVE_LIMIT_BYTES / 2;
  const messages = allEntries.map(entry => ChatMessageSchema.parse(entry.data.message) as ChatMessage);
  expect(messages.filter(m => m.role === "user")).toHaveLength(1);
  const assistantMessages = messages.filter(m => m.role === "assistant");
  for (const msg of assistantMessages) {
    expect(msg.content).toHaveLength(1);
    const block = msg.content[0]!;
    expect(block.type).toBe("text");
    if ("text" in block) {
      expect(Buffer.byteLength(block.text, "utf8")).toBeLessThanOrEqual(segmentLimit);
      expect(Buffer.from(block.text, "utf8").toString("utf8")).toBe(block.text);
    }
  }
  const restoredThinking = assistantMessages
    .flatMap(m => m.content)
    .filter(b => b.type === "thinking")
    .map(b => b.text)
    .join("");
  const restoredText = assistantMessages
    .flatMap(m => m.content)
    .filter(b => b.type === "text")
    .map(b => b.text)
    .join("");
  expect(restoredThinking).toBe("");
  expect(restoredText).toBe(hugeText);
});

// Pending Bot engine interactions must expire on schedule (and on wall-clock jumps), emit
// interaction.cancelled + empty interaction.snapshot, cancel the adapter RPC to unblock the turn,
// and allow subsequent user_message sends without runtime_busy deadlocks.
it("expires pending Bot interactions on timeout, clears cards, unblocks the turn, and accepts the next user message", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbis-bot-interaction-expiry-"));
  const listeners = new Set<(event: import("./bot-engine.js").BotEngineEvent) => void>();
  const replies: Array<{ requestId: string; reply: import("./bot-engine.js").BotEngineInteractionReply }> = [];
  let promptCalls = 0;
  let releaseFirstTurn!: () => void;

  const fakeAdapter: import("./bot-engine.js").BotEngineAdapter = {
    kind: "agy",
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isRunning: () => false,
    getEngineSessionId: () => "agy:sess-1",
    getCapabilities: async () => ({ ready: true }),
    getCachedCapabilities: () => ({ ready: true }),
    readPersistedTranscript: async () => [],
    async prompt(text) {
      promptCalls += 1;
      if (promptCalls === 1) {
        for (const l of listeners) {
          l({
            type: "interaction_request",
            request: {
              requestId: "req-timeout-1",
              extensionId: "agy",
              kind: "select",
              title: "Run shell command",
              options: [
                { value: "allow", label: "Allow" },
                { value: "deny", label: "Deny" },
              ],
            },
          });
        }
        await new Promise<void>((resolve) => {
          releaseFirstTurn = resolve;
        });
        for (const l of listeners) l({ type: "text_delta", delta: "已取消该工具调用" });
        return "已取消该工具调用";
      }
      for (const l of listeners) l({ type: "text_delta", delta: `收到：${text}` });
      return `收到：${text}`;
    },
    async abort() {
      releaseFirstTurn?.();
    },
    async respondInteraction(requestId, reply) {
      replies.push({ requestId, reply });
      for (const l of listeners) l({ type: "interaction_resolved", requestId });
      if (requestId === "req-timeout-1") {
        releaseFirstTurn?.();
      }
      return true;
    },
    async resetSession() {},
    async close() {},
  };

  const manager = new BotManager(root, {
    modelResolver: new BotModelResolver({ modelsFactory: () => createModels() }),
  });
  manager.attachHost({
    availableAgents: () => ["agy"],
    listSessions: async () => [],
    activateSession: async () => {
      throw new Error("unexpected activateSession");
    },
    sendPrompt: async () => true,
    runtimeStatus: () => "idle",
    createEngineAdapter: () => fakeAdapter,
  });
  vi.spyOn(manager, "drainPendingNotices").mockResolvedValue(undefined);
  await manager.configure({ engineKind: "agy" });

  const backend = new BotForemanBackend({
    hostId: "host",
    resolveBotManager: async () => manager,
    listBotManagers: async () => [manager],
    interactionTtlMs: 80,
  });
  const events: RuntimeEvent[] = [];
  const metadataUpdates: Array<{ status: string }> = [];
  backend.setEventSink((event) => events.push(event));
  backend.onMetadataChange = (meta) => metadataUpdates.push({ status: meta.status });

  onTestFinished(async () => {
    await backend.stop();
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const runtimeId = "orbis-bot";
  await backend.ensureBotOnline();

  backend.dispatchCommand(runtimeId, "cmd-1", {
    type: "user_message",
    messageId: "u-1",
    text: "帮我跑个命令",
  });

  await vi.waitFor(() =>
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "interaction.requested",
        request: expect.objectContaining({ requestId: "req-timeout-1" }),
      }),
    ),
  );
  expect(backend.runtimeStatus(runtimeId)).toBe("needs_you");
  expect(metadataUpdates.at(-1)?.status).toBe("waiting_local_interaction");

  // Wait for TTL expiry to fire automatically.
  await vi.waitFor(() =>
    expect(events).toContainEqual({
      type: "interaction.cancelled",
      requestId: "req-timeout-1",
      reason: "timeout",
    }),
  );
  expect(replies).toEqual([{ requestId: "req-timeout-1", reply: { decision: "cancel" } }]);
  expect(events.filter((e) => e.type === "interaction.snapshot").at(-1)).toEqual({
    type: "interaction.snapshot",
    requests: [],
  });
  // No duplicate interaction.resolved should be emitted after timeout cancellation.
  expect(events.some((e) => e.type === "interaction.resolved" && e.requestId === "req-timeout-1")).toBe(false);

  // Turn unblocks and returns to idle so a normal follow-up message (without delivery) succeeds.
  await vi.waitFor(() => expect(backend.runtimeStatus(runtimeId)).toBe("idle"));
  expect(metadataUpdates.at(-1)?.status).toBe("idle");

  backend.dispatchCommand(runtimeId, "cmd-2", {
    type: "user_message",
    messageId: "u-2",
    text: "继续聊",
  });
  await vi.waitFor(() =>
    expect(events).toContainEqual(
      expect.objectContaining({ type: "command.result", commandId: "cmd-2", status: "success", ok: true }),
    ),
  );
  expect(promptCalls).toBe(2);
  expect(events.some((e) => e.type === "command.result" && e.commandId === "cmd-2" && e.error === "runtime_busy")).toBe(false);
});

// Even when wall clock jumps past expiresAt before setTimeout fires (e.g. macOS sleep/wake),
// syncNotifications and late interaction.respond must prune and cancel expired interactions immediately.
it("prunes expired Bot interactions immediately on wall-clock jump before timer fires", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbis-bot-interaction-clock-"));
  const listeners = new Set<(event: import("./bot-engine.js").BotEngineEvent) => void>();
  const replies: Array<{ requestId: string; reply: import("./bot-engine.js").BotEngineInteractionReply }> = [];

  const fakeAdapter: import("./bot-engine.js").BotEngineAdapter = {
    kind: "agy",
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isRunning: () => false,
    getEngineSessionId: () => "agy:sess-clock",
    getCapabilities: async () => ({ ready: true }),
    getCachedCapabilities: () => ({ ready: true }),
    readPersistedTranscript: async () => [],
    async prompt() {
      return "ok";
    },
    async abort() {},
    async respondInteraction(requestId, reply) {
      replies.push({ requestId, reply });
      for (const l of listeners) l({ type: "interaction_resolved", requestId });
      return true;
    },
    async resetSession() {},
    async close() {},
  };

  const manager = new BotManager(root, {
    modelResolver: new BotModelResolver({ modelsFactory: () => createModels() }),
  });
  manager.attachHost({
    availableAgents: () => ["agy"],
    listSessions: async () => [],
    activateSession: async () => {
      throw new Error("unexpected activateSession");
    },
    sendPrompt: async () => true,
    runtimeStatus: () => "idle",
    createEngineAdapter: () => fakeAdapter,
  });
  vi.spyOn(manager, "drainPendingNotices").mockResolvedValue(undefined);
  await manager.configure({ engineKind: "agy" });

  const backend = new BotForemanBackend({
    hostId: "host",
    resolveBotManager: async () => manager,
    listBotManagers: async () => [manager],
    interactionTtlMs: 60_000,
  });
  const events: RuntimeEvent[] = [];
  backend.setEventSink((event) => events.push(event));

  const nowSpy = vi.spyOn(Date, "now");
  let currentNow = 1_700_000_000_000;
  nowSpy.mockImplementation(() => currentNow);

  onTestFinished(async () => {
    nowSpy.mockRestore();
    await backend.stop();
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const runtimeId = "orbis-bot";
  await backend.ensureBotOnline();

  for (const l of listeners) {
    l({
      type: "interaction_request",
      request: {
        requestId: "req-sleep-1",
        extensionId: "agy",
        kind: "confirm",
        title: "Continue?",
      },
    });
  }
  expect(backend.runtimeStatus(runtimeId)).toBe("needs_you");

  // Jump wall clock past expiresAt without advancing timers.
  currentNow += 60_001;
  backend.dispatchCommand(runtimeId, "late-answer", {
    type: "interaction.respond",
    requestId: "req-sleep-1",
    extensionId: "agy",
    response: { kind: "confirm", value: true },
  });

  expect(events).toContainEqual({
    type: "interaction.cancelled",
    requestId: "req-sleep-1",
    reason: "timeout",
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "command.result",
      commandId: "late-answer",
      status: "failure",
      error: "interaction_not_found",
    }),
  );
  expect(replies).toEqual([{ requestId: "req-sleep-1", reply: { decision: "cancel" } }]);
  expect(backend.runtimeStatus(runtimeId)).toBe("idle");
});
