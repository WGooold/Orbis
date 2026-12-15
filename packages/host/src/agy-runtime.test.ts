import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RuntimeEventSchema, WIRE_LIVE_LIMIT_BYTES, type ChatMessage, type RuntimeEvent, type RuntimeMetadata } from "@orbis/protocol";
import { AcpUnconfirmedError, record, type AcpConnection, type JsonObject } from "./acp-client.js";
import { AgyProfileLockedError, type AgyConnection } from "./agy-client.js";
import { AGY_APPROVAL_SETTING } from "./agy-permissions.js";
import { AgyRuntime, type AgyMcpServerSpec } from "./agy-runtime.js";
import { BOT_FOREMAN_SESSION_FEATURES, resolveSessionFeatures, type SessionProfile } from "./session-profile.js";

const configuration = (currentValue = "mdl-a") => [{ type: "select", id: "nativeModel", category: "model", currentValue,
  options: [{ group: "Gemini", name: "Gemini", options: [{ value: "mdl-a", name: "A" }, { value: "mdl-b", name: "B" }] }] }];

function setup() {
  let finish!: (value: unknown) => void;
  let fail!: (reason: unknown) => void;
  const update = (sessionId: string, sessionUpdate: string, text: string) => client.onNotification?.("session/update", { sessionId, update: { sessionUpdate, content: { type: "text", text } } });
  const client: AcpConnection = { supportsClose: true, onNotification: undefined, onExit: undefined, onRequest: undefined, stop: vi.fn(async () => {}), notify: vi.fn(),
    request: vi.fn(async (method, params) => {
      if (method === "session/list") return { sessions: [{ sessionId: "existing", cwd: process.cwd(), title: "Existing" }] };
      if (method === "session/new") return { sessionId: "fresh", configOptions: configuration() };
      if (method === "session/set_config_option") return { configOptions: configuration(String(params.value)) };
      if (method === "session/close") return {};
      if (method === "session/load") {
        expect(params).toMatchObject({ sessionId: "existing", mcpServers: [] });
        update("other", "agent_message_chunk", "wrong session");
        update("existing", "user_message_chunk", "question");
        update("existing", "agent_message_chunk", "first ");
        update("existing", "agent_message_chunk", "answer");
        client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", status: "pending", rawInput: "private-tool-input" } });
        client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "private-tool-output" } });
        return {};
      }
      if (method === "session/prompt") return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      throw new Error(method);
    }),
  };
  const runtime = new AgyRuntime(async () => client), events: RuntimeEvent[] = [];
  runtime.setEventSink(event => { RuntimeEventSchema.parse(event); events.push(event); });
  return { client, runtime, events, update, fail: (value: unknown) => fail(value), finish: (value: unknown) => finish(value) };
}

describe("Antigravity ACP backend", () => {
  // ACP history is replayed before the load result; unrelated sessions must never mix.
  it("lists, coalesces concurrent load, and pages native replay", async () => {
    const { runtime, client, events } = setup();
    await runtime.start();
    expect(await runtime.catalog()).toEqual([expect.objectContaining({ agentKind: "agy", sessionId: "agy:existing" })]);
    try {
      const target = { type: "resume", sessionId: "agy:existing" } as const;
      expect(await Promise.all([runtime.activate(target), runtime.activate(target)])).toEqual(Array(2).fill({ sessionId: "agy:existing", spawnMode: "headless" }));
      expect(vi.mocked(client.request).mock.calls.filter(([method]) => method === "session/load")).toHaveLength(1);
      runtime.dispatchCommand("agy:existing", "read", { type: "session.sync", sessionId: "agy:existing", syncId: "preview", range: "preview" });
      expect(JSON.stringify(events.find(event => event.type === "session.snapshot"))).toContain("first answer");
      expect(JSON.stringify(events)).not.toContain("wrong session");
      expect(JSON.stringify(events.find(event => event.type === "session.snapshot"))).toContain("Read");
      expect(JSON.stringify(events)).not.toContain("private-tool-");
    } finally { await runtime.stop(); }
  });

  // A stop is pending until ACP confirms it; an ambiguous send is never repeated on this connection.
  it("creates, streams and reconciles cancellation and duplicate sends", async () => {
    const { runtime, client, events, update, finish } = setup();
    await runtime.start();
    try {
      const created = vi.fn(async () => {});
      expect(await runtime.activate({ type: "new", cwd: process.cwd() }, { onCreated: created })).toEqual({ sessionId: "agy:fresh", spawnMode: "headless" });
      expect(created).toHaveBeenCalledOnce();
      const prompt = { type: "user_message", text: "question", messageId: "same" } as const;
      expect(runtime.dispatchCommand("agy:fresh", "write", prompt)).toBe("handled");
      runtime.dispatchCommand("agy:fresh", "duplicate", prompt);
      update("fresh", "agent_message_chunk", "partial answer");
      runtime.dispatchCommand("agy:fresh", "stop", { type: "stop" });
      expect(events).toContainEqual(expect.objectContaining({ commandId: "stop", status: "pending" }));
      expect(client.notify).toHaveBeenCalledWith("session/cancel", { sessionId: "fresh" });
      finish({ stopReason: "cancelled" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ commandId: "stop", status: "success" })));
      expect(events).toContainEqual(expect.objectContaining({ type: "turn.finished", outcome: "cancelled" }));
      expect(events).toContainEqual(expect.objectContaining({ commandId: "duplicate", status: "cancelled" }));
      expect(vi.mocked(client.request).mock.calls.filter(([method]) => method === "session/prompt")).toHaveLength(1);
    } finally { await runtime.stop(); }
  });

  // AGY-21: the running preview must still show new output after the turn exceeds the live wire budget.
  it("moves completed output into history without ending or truncating a long prompt", async () => {
    const { runtime, client, events, update, finish } = setup();
    const preview = () => {
      runtime.dispatchCommand("agy:fresh", "read", { type: "session.sync", sessionId: "agy:fresh", syncId: "preview", range: "preview" });
      return events.filter(event => event.type === "session.snapshot").at(-1)!;
    };
    await runtime.start();
    try {
      await runtime.activate({ type: "new", cwd: process.cwd() });
      runtime.dispatchCommand("agy:fresh", "write", { type: "user_message", text: "go", messageId: "user" });
      const thought = "推理🧭".repeat(960);
      update("fresh", "agent_thought_chunk", thought);
      update("fresh", "agent_thought_chunk", "末尾");
      expect(preview().live?.messages).toMatchObject([{ message: { content: [{ type: "thinking", text: expect.stringMatching(/末尾$/u) }] } }]);

      client.onNotification?.("session/update", { sessionId: "fresh", update: { sessionUpdate: "tool_call", toolCallId: "t", title: "Read", status: "in_progress" } });
      client.onNotification?.("session/update", { sessionId: "fresh", update: { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" } });
      update("fresh", "agent_message_chunk", "new ");
      update("fresh", "agent_message_chunk", "answer");
      const running = preview();
      expect(running.live?.messages).toMatchObject([{ message: { role: "assistant", content: [{ type: "text", text: "new answer" }] } }]);
      expect(running.entries.at(-1)?.data.message).toMatchObject({ role: "tool", toolSummary: { phase: "finished" } });
      expect(events.some(event => event.type === "turn.finished")).toBe(false);
      expect(client.notify).not.toHaveBeenCalled();

      finish({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(runtime.directoryEntries()[0]?.status).toBe("idle"));
      expect(preview().live?.messages).toEqual([]);
      const entries = events.filter(e => e.type === "session.patch").flatMap(e => e.entries ?? []);
      const messages = entries.map(entry => entry.data.message as ChatMessage);
      expect(messages.filter(m => m.role === "user")).toHaveLength(1);
      expect(messages.filter(m => m.role === "tool")).toHaveLength(1);
      expect(messages.flatMap(m => m.content).map(b => "text" in b ? b.text : "").join("")).toBe(`go${thought}末尾new answer`);
      expect(events.filter(e => e.type === "turn.finished")).toMatchObject([{ outcome: "completed",
        persistedMessages: entries.map((e, i) => ({ entryId: e.entryId, messageId: messages[i]!.messageId })) }]);
    } finally { await runtime.stop(); }
  });

  // Reopening a long turn must not recreate a single oversized entry or hit the old 256-block cutoff.
  it("replays long text and repeated thought/answer pairs with the same message boundaries", async () => {
    const { runtime, client, events, update } = setup();
    const request = vi.mocked(client.request).getMockImplementation()!;
    const text = "长🧭".repeat(1_400);
    vi.mocked(client.request).mockImplementation(async (method, params) => {
      if (method !== "session/load") return request(method, params);
      for (let i = 0; i < 130; i++) {
        update("existing", "agent_thought_chunk", "think");
        update("existing", "agent_message_chunk", "answer");
      }
      update("existing", "agent_message_chunk", text);
      return {};
    });
    await runtime.start();
    try {
      await runtime.activate({ type: "resume", sessionId: "agy:existing" });
      runtime.dispatchCommand("agy:existing", "read", { type: "session.sync", sessionId: "agy:existing", syncId: "load", range: "preview" });
      const preview = events.find(e => e.type === "session.snapshot")!;
      const messages = preview.entries.map(e => e.data.message as ChatMessage);
      expect(messages.at(-2)?.content[0]?.type).toBe("text");
      expect(messages.flatMap(m => m.content).map(b => "text" in b ? b.text : "").join("").endsWith(`answer${text}`)).toBe(true);
    } finally { await runtime.stop(); }
  });

  it.each([undefined, {}, { "agy-tool-approval": "ask" }, { "agy-tool-approval": "auto-edit" }, { "agy-tool-approval": "auto-tools" }])(
    "initializes the native approval setting before the first prompt: %j", async permissions => {
      const { runtime } = setup();
      await runtime.start();
      try {
        const catalog = await runtime.sessionConfiguration(process.cwd());
        expect(catalog).toMatchObject({ defaults: {}, models: [], permissions: [{ id: "agy-tool-approval", currentValue: "ask" }] });
        expect(catalog.permissions[0]?.options.map(o => o.value)).toEqual(["ask", "auto-edit", "auto-tools"]);
        await runtime.activate({ type: "new", cwd: process.cwd() }, permissions ? { configuration: { permissions } } : {});
        expect(runtime.directoryEntries().find(r => r.sessionId === "agy:fresh")?.permissions?.approvalPolicy)
          .toBe(permissions?.["agy-tool-approval"] ?? "ask");
      } finally { await runtime.stop(); }
    });

  it("rejects model, thinking and unknown permission choices before session creation", async () => {
    const { runtime } = setup();
    await runtime.start();
    try {
      for (const configuration of [{ model: "mdl-a" }, { thinking: "high" }, { permissions: { sandbox: "readOnly" } },
        { permissions: { "agy-tool-approval": "unknown" } }]) {
        await expect(runtime.activate({ type: "new", cwd: process.cwd() }, { configuration })).rejects.toThrow("仅支持工具审批设置");
      }
    } finally { await runtime.stop(); }
  });

  // Regression: multi-byte Chinese/emoji tool titles under 160 UTF-16 chars can exceed 256 UTF-8 bytes
  // and must be UTF-8 bounded without splitting surrogate pairs so ToolSummarySchema never throws.
  it("clips multi-byte tool titles to valid UTF-8 ToolSummary identities during replay and live turns", async () => {
    const { runtime, client, events, finish } = setup();
    const chineseCommand = `grep -n "负责目录\\|行为准则\\|偏好与准则\\|共享交接包\\|节点任务\\|待确认\\|切换执行模型\\|查看说明\\|展开\\|收起\\|Bot 对话与工作台\\|多会话直连列表\\|暂无任务\\|近期结项记录" /Volumes/WD1TB/Orbis/orbis/localization/mobile.json | head -n 80`;
    const emojiTitle = `${"a".repeat(159)}😀tail`;
    const baseRequest = vi.mocked(client.request).getMockImplementation()!;
    vi.mocked(client.request).mockImplementation(async (method, params) => {
      if (method === "session/load") {
        client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call", toolCallId: "t-zh", title: chineseCommand, status: "pending" } });
        client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call_update", toolCallId: "t-zh", status: "completed" } });
        client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call", toolCallId: "t-emoji", title: emojiTitle, status: "completed" } });
        return {};
      }
      return baseRequest(method, params);
    });
    await runtime.start();
    try {
      expect(Buffer.byteLength(chineseCommand.slice(0, 160), "utf8")).toBeGreaterThan(256);
      await expect(runtime.activate({ type: "resume", sessionId: "agy:existing" })).resolves.toEqual({ sessionId: "agy:existing", spawnMode: "headless" });
      runtime.dispatchCommand("agy:existing", "read", { type: "session.sync", sessionId: "agy:existing", syncId: "mb", range: "preview" });
      const snapshot = events.find(event => event.type === "session.snapshot");
      expect(snapshot?.type).toBe("session.snapshot");
      const names = (snapshot?.type === "session.snapshot" ? snapshot.entries : [])
        .map(entry => record(record(entry.data.message).toolSummary).toolName)
        .filter((name): name is string => typeof name === "string");
      expect(names).toHaveLength(2);
      for (const name of names) {
        expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(256);
        expect(name.length).toBeLessThanOrEqual(160);
        expect(Buffer.from(name, "utf8").toString("utf8")).toBe(name);
      }
      expect(names[0]).toContain("负责目录");
      expect(names[1]).toBe("a".repeat(159));

      // Also verify live turn tool_call updates with >256-byte CJK titles.
      runtime.dispatchCommand("agy:existing", "send", { type: "user_message", text: "go" });
      client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call", toolCallId: "live-zh", title: "中".repeat(120), status: "in_progress" } });
      client.onNotification?.("session/update", { sessionId: "existing", update: { sessionUpdate: "tool_call_update", toolCallId: "live-zh", status: "completed" } });
      finish({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "turn.finished", outcome: "completed" })));
    } finally { await runtime.stop(); }
  });
});

// AGY-12: only the exact native prompt's offered one-time choice is accepted.
it("routes a bounded permission and rejects a forged or stale result", async () => {
  const { client, runtime, events, finish } = setup();
  const respond = vi.fn(), reject = vi.fn();
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    runtime.dispatchCommand("agy:fresh", "prompt", { type: "user_message", text: "please edit" });
    client.onRequest?.({ method: "session/request_permission", params: { sessionId: "fresh", toolCall: { title: "Edit" }, options: [
      { optionId: "native-once", kind: "allow_once", name: "Allow once" }, { optionId: "native-always", kind: "allow_always", name: "Allow always" },
    ] }, respond, reject });
    const card = events.find(event => event.type === "interaction.requested")?.request;
    expect(card?.kind).toBe("select");
    if (card?.kind !== "select") throw new Error("Permission not projected");
    expect(card.options).toHaveLength(1);
    const choose = (commandId: string, value: string) => runtime.dispatchCommand("agy:fresh", commandId,
      { type: "interaction.respond", requestId: card.requestId, extensionId: card.extensionId, response: { kind: "select", value } });
    choose("forged", "native-always");
    expect(respond).not.toHaveBeenCalled();
    choose("valid", card.options[0]!.value); choose("repeat", card.options[0]!.value);
    expect(respond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "selected", optionId: "native-once" } });
    finish({ stopReason: "end_turn" });
  } finally { await runtime.stop(); }
});

const oneTimeApproval = { optionId: "native-once", kind: "allow_once", name: "Allow once" };
const persistentApproval = { optionId: "native-always", kind: "allow_always", name: "Allow always" };
const acceptedOnce = { outcome: { outcome: "selected", optionId: oneTimeApproval.optionId } };

// AGY-17: session policy applies live to future requests, not to an already visible approval card.
it("switches AGY tool approval modes during a turn without restarting it", async () => {
  const { client, runtime, events, finish } = setup();
  const id = "agy:fresh";
  const sessionId = "fresh";
  const select = (value: string, settingId = AGY_APPROVAL_SETTING) => runtime.dispatchCommand(id, `policy:${value}`,
    { type: "permissions.update", settingId, value });
  const mode = () => runtime.directoryEntries().find(entry => entry.runtimeId === id)?.permissionManagement?.settings[0]?.currentValue;
  function permission(toolCallId: string, kind?: string) {
    const respond = vi.fn();
    client.onRequest?.({ method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId, kind }, options: [persistentApproval, oneTimeApproval],
    }, respond, reject: vi.fn() });
    return respond;
  }
  const requests = () => events.filter(event => event.type === "interaction.requested");
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    expect(mode()).toBe("ask");
    runtime.dispatchCommand(id, "prompt", { type: "user_message", text: "make a small change" });
    const alreadyAsked = permission("shell-before", "execute");
    expect(requests()).toHaveLength(1);

    expect(select("auto-edit")).toBe("handled");
    expect(mode()).toBe("auto-edit");
    client.onNotification?.("session/update", { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: "edit-now", kind: "edit", status: "pending",
    } });
    expect(permission("edit-now")).toHaveBeenCalledExactlyOnceWith(acceptedOnce);
    expect(permission("shell-during-auto-edit", "execute")).not.toHaveBeenCalled();
    expect(requests()).toHaveLength(2);

    expect(select("auto-tools", "another-provider-setting")).toBe("handled");
    expect(mode()).toBe("auto-edit");
    expect(events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "policy:auto-tools", status: "failure" }));
    select("auto-tools");
    expect(mode()).toBe("auto-tools");
    expect(permission("shell-now", "execute")).toHaveBeenCalledExactlyOnceWith(acceptedOnce);
    expect(permission("next-shell", "execute")).toHaveBeenCalledExactlyOnceWith(acceptedOnce);
    expect(alreadyAsked).not.toHaveBeenCalled();
    expect(requests()).toHaveLength(2);

    select("ask");
    expect(mode()).toBe("ask");
    expect(permission("shell-after", "execute")).not.toHaveBeenCalled();
    expect(requests()).toHaveLength(3);
    expect(vi.mocked(client.request).mock.calls.map(([method]) => method)).toEqual(["session/list", "session/new", "session/prompt"]);
    expect(client.notify).not.toHaveBeenCalled();
    finish({ stopReason: "end_turn" });
  } finally { await runtime.stop(); }
});

// AGY-17: choosing automatic approval cannot answer native questions, mint approvals or change modes.
it("keeps unrecognized and ambiguous native requests out of automatic approval", async () => {
  const { client, runtime, events, finish } = setup();
  const id = "agy:fresh";
  const request = (toolCallId: string, kind: unknown, options: JsonObject[] = [oneTimeApproval]) => {
    const respond = vi.fn();
    client.onRequest?.({ method: "session/request_permission", params: {
      sessionId: "fresh", toolCall: { toolCallId, kind, title: "Run shell command" }, options,
    }, respond, reject: vi.fn() });
    return respond;
  };
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    runtime.dispatchCommand(id, "mode", { type: "permissions.update", settingId: AGY_APPROVAL_SETTING, value: "auto-tools" });
    runtime.dispatchCommand(id, "prompt", { type: "user_message", text: "choose and execute" });
    expect(request("interaction_1", "execute")).not.toHaveBeenCalled();
    expect(request("unknown-tool", "other")).not.toHaveBeenCalled();
    expect(request("mode-change", "switch_mode")).not.toHaveBeenCalled();
    expect(request("unknown-edit", undefined)).not.toHaveBeenCalled();
    expect(request("multiple", "execute", [oneTimeApproval, { ...oneTimeApproval, optionId: "second-once" }])).not.toHaveBeenCalled();
    expect(request("warned", "execute", [{ ...oneTimeApproval,
      _meta: { "agy.security.warning": { severity: "high" } },
    }])).not.toHaveBeenCalled();
    expect(events.filter(event => event.type === "interaction.requested")).toHaveLength(6);
    const cancelled = { outcome: { outcome: "cancelled" } };
    expect(request("no-once", "execute", [persistentApproval])).toHaveBeenCalledExactlyOnceWith(cancelled);
    expect(request("duplicate", "execute", [oneTimeApproval, { ...persistentApproval, optionId: oneTimeApproval.optionId }]))
      .toHaveBeenCalledExactlyOnceWith(cancelled);
    finish({ stopReason: "end_turn" });
  } finally { await runtime.stop(); }
});

// AGY-17: expanded approvals are neither global nor restored by loading the same native session after CLI loss.
it("resets AGY tool approvals when the native session is reopened", async () => {
  const { client, runtime } = setup();
  const mode = (id: string) => runtime.directoryEntries().find(entry => entry.runtimeId === id)?.permissions?.approvalPolicy;
  await runtime.start();
  try {
    await runtime.activate({ type: "resume", sessionId: "agy:existing" });
    runtime.dispatchCommand("agy:existing", "policy", { type: "permissions.update", settingId: AGY_APPROVAL_SETTING, value: "auto-tools" });
    await runtime.activate({ type: "new", cwd: process.cwd() });
    expect(mode("agy:fresh")).toBe("ask");
    expect(mode("agy:existing")).toBe("auto-tools");
    client.onExit?.("fixture disconnected");
    await runtime.start();
    await runtime.activate({ type: "resume", sessionId: "agy:existing" });
    expect(mode("agy:existing")).toBe("ask");
  } finally { await runtime.stop(); }
});

it("serializes follow-ups and interrupt-send and does not replay on an unconfirmed turn", async () => {
  const { client, runtime, events, finish, fail } = setup();
  const calls = () => vi.mocked(client.request).mock.calls.filter(([method]) => method === "session/prompt");
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    const send = (id: string, delivery?: "followUp" | "steer") => runtime.dispatchCommand("agy:fresh", id,
      { type: "user_message", text: id, messageId: id, ...(delivery ? { delivery } : {}) });
    send("first"); send("later", "followUp"); send("withdraw", "followUp"); send("urgent", "steer");
    runtime.dispatchCommand("agy:fresh", "remove", { type: "user_message.cancel", messageId: "withdraw" });
    expect(events).toContainEqual(expect.objectContaining({ queueId: "withdraw", state: "cancelled" }));
    expect(client.notify).toHaveBeenCalledExactlyOnceWith("session/cancel", { sessionId: "fresh" });
    expect(calls()).toHaveLength(1);
    finish({ stopReason: "cancelled" });
    await vi.waitFor(() => expect(calls().at(-1)?.[1]).toMatchObject({ prompt: [{ text: "urgent" }] }));
    fail(new AcpUnconfirmedError("unconfirmed"));
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ queueId: "later", state: "rejected" })));
    expect(calls()).toHaveLength(2);
    send("urgent", "steer");
    expect(events).toContainEqual(expect.objectContaining({ commandId: "urgent", status: "unconfirmed" }));
    expect(calls()).toHaveLength(2);
  } finally { await runtime.stop(); }
});

// Regression: an AGY queued message must retire from the queue as soon as its session/prompt starts,
// without waiting for the entire turn to finish, while keeping remaining queued items waiting.
it("retires only the dispatched queued message while its prompt is still running, including across resync and replay", async () => {
  const { client, runtime, events, finish } = setup();
  const id = "agy:fresh";
  const calls = () => vi.mocked(client.request).mock.calls.filter(([method]) => method === "session/prompt");
  const states = (queueId: string) => events.flatMap(e => e.type === "message.queued" && e.queueId === queueId ? [e.state] : []);
  const send = (messageId: string, delivery?: "followUp" | "steer", commandId = messageId) => runtime.dispatchCommand(id, commandId,
    { type: "user_message", text: messageId, messageId, ...(delivery ? { delivery } : {}) });
  const sync = () => {
    const offset = events.length;
    runtime.dispatchCommand(id, `read-${offset}`, { type: "session.sync", sessionId: id, syncId: `sync-${offset}`, range: "preview" });
    const slice = events.slice(offset);
    const snapshot = slice.find(e => e.type === "session.snapshot");
    const delivery = slice.find(e => e.type === "delivery.snapshot");
    if (!snapshot || !delivery) throw new Error("missing AGY snapshots");
    return {
      waiting: delivery.items.filter(item => item.state === "accepted").map(item => item.queueId),
      live: snapshot.live?.messages.filter(row => row.message.role === "user").map(row => row.message.messageId) ?? [],
      users: snapshot.entries.map(entry => entry.data.message as ChatMessage).filter(m => m.role === "user").map(m => m.messageId),
    };
  };
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    send("busy");
    send("A", "followUp");
    send("B", "followUp");
    expect(sync().waiting).toEqual(["A", "B"]);

    finish({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(calls()).toHaveLength(2));

    expect(runtime.directoryEntries()[0]?.status).toBe("running");
    expect(events.filter(e => e.type === "turn.finished")).toHaveLength(1);
    expect(states("A")).toEqual(["accepted", "delivered"]);
    expect(states("B")).toEqual(["accepted"]);
    const deliveredIndex = events.findIndex(e => e.type === "message.queued" && e.queueId === "A" && e.state === "delivered");
    expect(events.slice(0, deliveredIndex).some(e => e.type === "session.patch"
      && e.live?.messages.some(row => row.message.messageId === "A"))).toBe(true);

    send("A", "followUp", "replay-A");
    expect(events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "replay-A", ok: true, status: "pending" }));
    expect(states("A")).toEqual(["accepted", "delivered"]);

    runtime.dispatchCommand(id, "cancel-A", { type: "user_message.cancel", messageId: "A" });
    expect(events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "cancel-A", ok: false, status: "already_delivered" }));

    runtime.announce(id);
    expect(events.filter(e => e.type === "delivery.snapshot").at(-1)).toMatchObject({
      complete: true, items: [expect.objectContaining({ queueId: "A", state: "delivered" }), expect.objectContaining({ queueId: "B", state: "accepted" })],
    });
    expect(sync()).toEqual({ waiting: ["B"], live: ["A"], users: ["busy"] });

    finish({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(calls()).toHaveLength(3));
    expect(states("A")).toEqual(["accepted", "delivered"]);
    expect(states("B")).toEqual(["accepted", "delivered"]);
    expect(sync()).toEqual({ waiting: [], live: ["B"], users: ["busy", "A"] });

    finish({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(runtime.directoryEntries()[0]?.status).toBe("idle"));
    expect(sync()).toEqual({ waiting: [], live: [], users: ["busy", "A", "B"] });
    expect(states("A")).toEqual(["accepted", "delivered"]);
    expect(states("B")).toEqual(["accepted", "delivered"]);
  } finally { await runtime.stop(); }
});

// Regression: a dispatched queued turn rolls back delivery if cancelled/failed before persistence,
// stays delivered once its user message is persisted mid-turn, and never marks delivered if blocked at the fence.
it("handles queued rollback, mid-turn persistence, and pre-send fence refusal accurately", async () => {
  const { client, runtime, events, finish, fail } = setup();
  const id = "agy:fresh";
  const calls = () => vi.mocked(client.request).mock.calls.filter(([method]) => method === "session/prompt");
  const states = (queueId: string) => events.flatMap(e => e.type === "message.queued" && e.queueId === queueId ? [e.state] : []);
  const send = (messageId: string, delivery?: "followUp" | "steer") => runtime.dispatchCommand(id, messageId,
    { type: "user_message", text: messageId, messageId, ...(delivery ? { delivery } : {}) });
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    // 1) Steer dispatches -> retires immediately -> cancelled without output rolls back to cancelled.
    send("first");
    send("aborted-early", "steer");
    finish({ stopReason: "cancelled" });
    await vi.waitFor(() => expect(calls()).toHaveLength(2));
    expect(states("aborted-early")).toEqual(["accepted", "delivered"]);
    finish({ stopReason: "cancelled" });
    await vi.waitFor(() => expect(runtime.directoryEntries()[0]?.status).toBe("idle"));
    expect(states("aborted-early")).toEqual(["accepted", "delivered", "cancelled"]);

    // 2) Queued prompt that already committed a completed tool (and thus persisted its user message) stays delivered on failure.
    send("second");
    send("persisted-fail", "followUp");
    finish({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(calls()).toHaveLength(4));
    expect(states("persisted-fail")).toEqual(["accepted", "delivered"]);
    client.onNotification?.("session/update", { sessionId: "fresh", update: { sessionUpdate: "tool_call", toolCallId: "t-p", title: "Read", status: "in_progress" } });
    client.onNotification?.("session/update", { sessionId: "fresh", update: { sessionUpdate: "tool_call_update", toolCallId: "t-p", status: "completed" } });
    fail(new Error("late failure"));
    await vi.waitFor(() => expect(runtime.directoryEntries()[0]?.status).toBe("idle"));
    expect(states("persisted-fail")).toEqual(["accepted", "delivered"]);
  } finally { await runtime.stop(); }

  // 3) Pre-send fence refusal must never emit delivered.
  const fenced = setup();
  const fencedEvents: RuntimeEvent[] = [];
  const fencedRuntime = new AgyRuntime(async () => fenced.client, "local", async (_sessionId, msgId) => msgId !== "blocked");
  fencedRuntime.setEventSink(event => { RuntimeEventSchema.parse(event); fencedEvents.push(event); });
  await fencedRuntime.start();
  try {
    await fencedRuntime.activate({ type: "new", cwd: process.cwd() });
    const fencedCalls = () => vi.mocked(fenced.client.request).mock.calls.filter(([method]) => method === "session/prompt");
    fencedRuntime.dispatchCommand(id, "seed", { type: "user_message", text: "seed", messageId: "seed" });
    await vi.waitFor(() => expect(fencedCalls()).toHaveLength(1));
    fencedRuntime.dispatchCommand(id, "blocked", { type: "user_message", text: "blocked", messageId: "blocked", delivery: "followUp" });
    fenced.finish({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(fencedRuntime.directoryEntries()[0]?.status).toBe("idle"));
    const blockedStates = fencedEvents.flatMap(e => e.type === "message.queued" && e.queueId === "blocked" ? [e.state] : []);
    expect(blockedStates).toEqual(["accepted", "unconfirmed"]);
    expect(fencedCalls()).toHaveLength(1);
  } finally { await fencedRuntime.stop(); }
});

it("confirms an advertised model, scopes close to the attachment and retains history identity", async () => {
  const { client, runtime, events } = setup();
  await runtime.start();
  try {
    await runtime.activate({ type: "new", cwd: process.cwd() });
    const session = "agy:fresh";
    expect(runtime.directoryEntries()).toContainEqual(expect.objectContaining({ model: { provider: "agy", id: "mdl-a", name: "A" } }));
    runtime.dispatchCommand(session, "model", { type: "slash.execute", name: "model", args: "mdl-b" });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ commandId: "model", status: "success" })));
    expect(client.request).toHaveBeenCalledWith("session/set_config_option", { sessionId: "fresh", configId: "nativeModel", value: "mdl-b" });
    expect(runtime.directoryEntries()).toContainEqual(expect.objectContaining({ modelSelection: { model: "mdl-b" } }));
    const generation = events.find(event => event.type === "runtime.capabilities")?.capabilities.commands.find(command => command.name === "orbis-close")?.closeGeneration;
    expect(generation).toBeTruthy();
    const close = { type: "session.close", sessionId: session, confirmed: false } as const;
    expect(runtime.dispatchCommand(session, "stale", { ...close, closeGeneration: "stale" })).toBe("unsupported");
    runtime.dispatchCommand(session, "close", { ...close, closeGeneration: generation! });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ commandId: "close", status: "success" })));
    expect(client.request).toHaveBeenCalledWith("session/close", { sessionId: "fresh" });
    expect(runtime.directoryEntries()).toEqual([]);
    expect(runtime.archivedCatalogSupported).toBe(false);
  } finally { await runtime.stop(); }
});

describe("AGY worker native configuration barrier (fake ACP)", () => {
  const target = { type: "new", cwd: process.cwd() } as const;
  const workerSelection = { model: "Neon", thinking: "highest" };
  const options = (model = "a", effort = "low-id", labels = ["High", "Low"]) => [
    { type: "select", id: "route", category: "model", currentValue: model,
      options: [{ value: "a", name: "Other" }, { value: "b", name: "Neon" }] },
    { type: "select", id: "depth", category: "thought_level", currentValue: effort,
      options: [{ value: model === "a" ? "old-id" : "new-id", name: labels[0] }, { value: "low-id", name: labels[1] }] },
  ];
  const start = async (change: (params: JsonObject) => Promise<unknown>) => {
    const f = setup();
    const request = vi.mocked(f.client.request);
    request.mockImplementation(async (method, params) => {
      if (method === "session/list") return { sessions: [] };
      if (method === "session/new") return { sessionId: "fresh", configOptions: options() };
      if (method === "session/set_config_option") return change(params);
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    });
    await f.runtime.start();
    return { ...f, calls: (name: string) => request.mock.calls.filter(([method]) => method === name).map(([, p]) => p) };
  };

  it("waits for a correlated model reply, uses refreshed non-ordinal choices and gates the actual prompt", async () => {
    let release!: () => void;
    const f = await start(async p => {
      if (p.configId === "route") await new Promise<void>(resolve => { release = resolve; });
      return { configOptions: options("b", p.configId === "route" ? "low-id" : "new-id") };
    });
    try {
      const pending = f.runtime.activate(target, { workerSelection });
      await vi.waitFor(() => expect(f.calls("session/set_config_option")).toHaveLength(1));
      expect(await f.runtime.sendWorkerPrompt("agy:fresh", "busy", "too early")).toBe(false);
      expect(f.calls("session/prompt")).toHaveLength(0);
      release();
      const { workerBinding } = await pending;
      expect(workerBinding).toMatchObject({ requested: workerSelection, confirmed: { model: "b", thinking: "new-id" } });
      expect(f.calls("session/set_config_option")).toEqual([
        { sessionId: "fresh", configId: "route", value: "b" }, { sessionId: "fresh", configId: "depth", value: "new-id" },
      ]);
      expect(await f.runtime.sendWorkerPrompt("agy:fresh", "stale", "wrong", { ...workerBinding!, generation: "other" })).toBe(false);
      expect(await f.runtime.sendWorkerPrompt("agy:fresh", "go", "task", workerBinding)).toBe(true);
      expect(f.calls("session/prompt")).toEqual([{ sessionId: "fresh", prompt: [{ type: "text", text: "task" }] }]);
      expect(f.runtime.directoryEntries()[0]).toMatchObject({ currentTurnConfigurationSupported: false });
    } finally { await f.runtime.stop(); }
  });

  it("bounds an unresolved write without closing the shared client or trusting its late reply", async () => {
    let release!: (value: unknown) => void;
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const f = await start(() => new Promise(resolve => { release = resolve; started(); }));
    vi.useFakeTimers();
    try {
      const activation = f.runtime.activate(target, { workerSelection });
      await writing;
      await vi.advanceTimersByTimeAsync(15_001);
      const { workerBinding } = await activation;
      expect(workerBinding?.blocked).toContain("超时");
      await expect(f.runtime.prepareWorker("agy:fresh", workerBinding!.generation!, workerSelection)).rejects.toThrow("正在配置");
      release({ configOptions: options("b") });
      await vi.advanceTimersByTimeAsync(1);
      expect(f.runtime.directoryEntries()[0]?.modelSelection?.model).toBe("a");
      expect(f.calls("session/prompt")).toHaveLength(0);
      expect(f.client.stop).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); await f.runtime.stop(); }
  });

  it("rejects drift after activation and before the native prompt", async () => {
    const f = await start(async p => ({ configOptions: options("b", p.configId === "route" ? "low-id" : "new-id") }));
    try {
      const { workerBinding } = await f.runtime.activate(target, { workerSelection });
      expect(workerBinding?.confirmed.model).toBe("b");
      f.client.onNotification?.("session/update", { sessionId: "fresh", update: { sessionUpdate: "config_option_update", configOptions: options("a") } });
      expect(await f.runtime.sendWorkerPrompt("agy:fresh", "go", "task", workerBinding)).toBe(false);
      expect(f.calls("session/prompt")).toHaveLength(0);
    } finally { await f.runtime.stop(); }
  });

  it.each(["refusal", "timeout", "unconfirmed", "rollback", "ambiguous", "unknown rank", "stale reply"])("blocks %s before a prompt", async problem => {
    const f = await start(async p => {
      if (problem === "refusal") throw new Error("refused");
      if (problem === "timeout") throw new AcpUnconfirmedError("timed out");
      if (problem === "unconfirmed") return {};
      if (problem === "stale reply") f.client.onNotification?.("session/update", { sessionId: "fresh", update: {
        sessionUpdate: "config_option_update", configOptions: options("a"),
      } });
      if (problem === "rollback" && p.configId === "depth") return { configOptions: options("a", "old-id") };
      const labels = problem === "ambiguous" ? ["High", "High"] : problem === "unknown rank" ? ["Red", "Blue"] : undefined;
      return { configOptions: options("b", "low-id", labels) };
    });
    try {
      const { workerBinding } = await f.runtime.activate(target, { workerSelection });
      expect(workerBinding?.blocked).toContain("首句未发送");
      expect(await f.runtime.sendWorkerPrompt("agy:fresh", "go", "task", workerBinding)).toBe(false);
      expect(f.calls("session/prompt")).toHaveLength(0);
      expect(f.calls("session/new")).toHaveLength(1);
      expect(f.calls("session/close")).toHaveLength(0);
    } finally { await f.runtime.stop(); }
  });
});

describe("AGY managed session channel (ADR-0115)", () => {
  const botProfile = (overrides?: Partial<SessionProfile>): SessionProfile => ({
    role: "bot_foreman",
    publicRuntimeId: "orbis-bot:alpha",
    features: BOT_FOREMAN_SESSION_FEATURES,
    autoApproveTool: (name) => name.includes("orbis_bot") || name.includes("dispatch_worker"),
    metadataOverlay: (meta) => ({
      ...meta,
      runtimeId: "orbis-bot:alpha",
      sessionId: "orbis-bot:alpha",
      name: "Alpha Bot",
      botRole: "foreman",
    }),
    ...overrides,
  });

  // Bot managed sessions reuse the full AgyRuntime state machine while staying out of classic catalog & directory.
  it("separates hidden AGY tools in replay, live and segmented background replies", async () => {
    const { client, runtime, update } = setup();
    const events: RuntimeEvent[] = [];
    const tail = "核验🧭".repeat(1100);
    let prompts = 0;
    const emitReply = (sid: string, body: string) => {
      update(sid, "agent_message_chunk", "第一段");
      client.onNotification?.("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t" } });
      update(sid, "agent_thought_chunk", "hidden");
      client.onNotification?.("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" } });
      update(sid, "agent_message_chunk", body);
      update(sid, "agent_message_chunk", "。");
    };
    vi.mocked(client.request).mockImplementation(async (method, params) => {
      if (method === "session/list") return { sessions: [] };
      if (method === "session/load") {
        emitReply(String(params.sessionId), "回放");
        return { configOptions: configuration("mdl-a") };
      }
      if (method === "session/prompt") {
        emitReply(String(params.sessionId), ++prompts === 1 ? "实时" : tail);
        return { stopReason: "end_turn" };
      }
      if (method === "session/close") return {};
      throw new Error(method);
    });
    await runtime.start();
    try {
      const handle = await runtime.openManagedSession({
        cwd: process.cwd(), sessionId: "agy:saved", profile: botProfile(), mcpServers: [],
        onEvent: e => events.push(e), onMetadataChange: () => {},
      });
      expect(handle.entries()[0]?.data.message).toMatchObject({ content: [{ type: "text", text: "第一段\n\n回放。" }] });
      const live = await handle.submitPrompt({ displayText: "go", promptText: "go" });
      expect(live.text).toBe("第一段\n\n实时。");
      expect(handle.entries().at(-1)?.data.message).toMatchObject({ content: [{ type: "text", text: live.text }] });
      const offset = handle.entries().length;
      events.length = 0;
      const background = await handle.submitPrompt({ displayText: "", promptText: "wake", silentUserBubble: true });
      expect(background.text).toBe(`第一段\n\n${tail}。`);
      const parts = handle.entries().slice(offset).map(e => (e.data.message as ChatMessage).content[0])
        .map(b => b?.type === "text" ? b.text : "");
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(WIRE_LIVE_LIMIT_BYTES / 2);
      expect(parts.join("")).toBe(background.text);
      expect(events.some(e => e.type === "message.started" || e.type === "message.delta")).toBe(false);
      expect(events.find(e => e.type === "turn.finished")?.persistedMessages).toHaveLength(parts.length);
      await handle.close();
    } finally {
      await runtime.stop();
    }
  });

  it("opens managed sessions with publicRuntimeId mapping, mcpServers, replay normalization, and catalog isolation", async () => {
    const { client, runtime, events: classicEvents, update } = setup();
    const onClassicMetadata = vi.fn();
    runtime.onMetadataChange = onClassicMetadata;
    vi.mocked(client.request).mockImplementation(async (method, params) => {
      if (method === "session/list") {
        return {
          sessions: [
            { sessionId: "existing", cwd: process.cwd(), title: "Existing" },
            { sessionId: "fresh", cwd: process.cwd(), title: "Bot New" },
            { sessionId: "foreman-saved", cwd: process.cwd(), title: "Bot Saved" },
          ],
        };
      }
      if (method === "session/new") return { sessionId: "fresh", configOptions: configuration("mdl-a") };
      if (method === "session/load") {
        const sid = String(params.sessionId);
        update(sid, "user_message_chunk", "[Orbis Bot 系统背景]\nsecret\n[/Orbis Bot 系统背景]\n\nhello bot");
          update(sid, "agent_thought_chunk", "private replay");
          client.onNotification?.("session/update", { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t", title: "private replay" } });
        update(sid, "agent_message_chunk", "[[SILENT]] historical reply");
        client.onNotification?.("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 4200, size: 128_000 },
        });
        return { configOptions: configuration("mdl-b") };
      }
      if (method === "session/set_config_option") return { configOptions: configuration(String(params.value)) };
      if (method === "session/prompt") return { stopReason: "end_turn" };
      if (method === "session/close") return {};
      throw new Error(method);
    });
    await runtime.start();
    try {
      const stdioMcp: AgyMcpServerSpec[] = [
        { name: "orbis-bot", command: "node", args: ["mcp.cjs"], env: [{ name: "ORBIS_BOT_ID", value: "alpha" }] },
      ];
      const managedEvents: RuntimeEvent[] = [];
      const managedMeta: RuntimeMetadata[] = [];
      const created = await runtime.openManagedSession({
        cwd: process.cwd(),
        mcpServers: stdioMcp,
        profile: botProfile(),
        onEvent: (event) => { RuntimeEventSchema.parse(event); managedEvents.push(event); },
        onMetadataChange: (meta) => { managedMeta.push(meta); },
      });
      expect(client.request).toHaveBeenCalledWith("session/new", { cwd: process.cwd(), mcpServers: stdioMcp });
      expect(created.nativeSessionId).toBe("agy:fresh");
      expect(created.publicRuntimeId).toBe("orbis-bot:alpha");
      expect(created.metadata()).toMatchObject({
        runtimeId: "orbis-bot:alpha",
        sessionId: "orbis-bot:alpha",
        name: "Alpha Bot",
        botRole: "foreman",
        modelSelection: { model: "mdl-a" },
      });
      expect(runtime.directoryEntries()).toEqual([]);
      expect(onClassicMetadata).not.toHaveBeenCalled();
      expect(classicEvents).toEqual([]);
      // allowSessionClose: false hides runtime.close capability and rejects session.close commands.
      const caps = managedEvents.find((e) => e.type === "runtime.capabilities");
      expect(caps && caps.type === "runtime.capabilities" && caps.capabilities.commands.some((c) => c.name === "runtime.close")).toBe(false);
      expect(created.dispatchCommand("c-close", { type: "session.close", sessionId: "orbis-bot:alpha", confirmed: true, closeGeneration: "any" })).toBe("unsupported");

      expect((await runtime.catalog()).map((item) => item.sessionId)).toEqual(["agy:existing", "agy:foreman-saved"]);
      await created.close();
      expect(client.request).toHaveBeenCalledWith("session/close", { sessionId: "fresh" }, 5_000);

      // Reopen via session/load: replays normalized user message, assistant reply, and contextUsage.
      const loadedEvents: RuntimeEvent[] = [];
      const loaded = await runtime.openManagedSession({
        cwd: process.cwd(),
        sessionId: "agy:foreman-saved",
        mcpServers: stdioMcp,
        profile: botProfile(),
        normalizeReplayedMessage: (msg) => {
          if (msg.role !== "user") return msg;
          return {
            ...msg,
            content: msg.content.map((b) =>
              b.type === "text" ? { ...b, text: b.text.replace(/^\[Orbis Bot 系统背景\][\s\S]*?\[\/Orbis Bot 系统背景\]\n\n/, "") } : b,
            ),
          };
        },
        onEvent: (event) => { RuntimeEventSchema.parse(event); loadedEvents.push(event); },
        onMetadataChange: () => {},
      });
      expect(client.request).toHaveBeenCalledWith("session/load", { sessionId: "foreman-saved", cwd: process.cwd(), mcpServers: stdioMcp }, 120_000);
      expect(loaded.nativeSessionId).toBe("agy:foreman-saved");
      expect(loaded.entries()).toHaveLength(2);
      expect(loaded.entries()[1]?.data.message).toMatchObject({ role: "assistant", content: [{ type: "text", text: "historical reply" }] });
      expect(loadedEvents.some(event => event.type === "execution.tasks" || event.type === "tool.activity")).toBe(false);
      const firstMsg = loaded.entries()[0]?.data.message as ChatMessage;
      expect(firstMsg.content).toEqual([{ type: "text", text: "hello bot" }]);
      expect(loaded.metadata().contextUsage).toEqual({
        tokens: 4200,
        contextWindow: 128_000,
        percent: (4200 / 128_000) * 100,
      });
      expect((await runtime.catalog()).map((item) => item.sessionId)).toEqual(["agy:existing"]);
      expect(classicEvents).toEqual([]);
    } finally { await runtime.stop(); }
  });

  // Managed sessions inherit wire segmentation, contextUsage updates, and feature flag filtering natively.
  it("segments long assistant output, forwards usage_update as contextUsage, and honors feature flags", async () => {
    const { client, runtime, update } = setup();
    let finishPrompt!: (value: unknown) => void;
    vi.mocked(client.request).mockImplementation(async (method) => {
      if (method === "session/list") return { sessions: [] };
      if (method === "session/new") return { sessionId: "fresh", configOptions: configuration("mdl-a") };
      if (method === "session/close") return {};
      if (method === "session/prompt") return new Promise((resolve) => { finishPrompt = resolve; });
      return {};
    });
    await runtime.start();
    try {
      const managedEvents: RuntimeEvent[] = [];
      const managedMeta: RuntimeMetadata[] = [];
      const handle = await runtime.openManagedSession({
        cwd: process.cwd(),
        profile: botProfile(),
        onEvent: (event) => { RuntimeEventSchema.parse(event); managedEvents.push(event); },
        onMetadataChange: (meta) => { managedMeta.push(meta); },
      });

      const promptPromise = handle.submitPrompt({
        commandId: "cmd-1",
        displayText: "write long report",
        promptText: "[preamble]\nwrite long report",
      });
      await vi.waitFor(() => expect(finishPrompt).toBeTypeOf("function"));

      const hugeChunk = "A".repeat(Math.floor(WIRE_LIVE_LIMIT_BYTES * 0.8));
      update("fresh", "agent_message_chunk", hugeChunk);
      client.onNotification?.("session/update", {
        sessionId: "fresh",
        update: { sessionUpdate: "usage_update", used: 9100, size: 200_000 },
      });
      finishPrompt({ stopReason: "end_turn" });

      const outcome = await promptPromise;
      expect(outcome).toEqual({ ok: true, outcome: "completed", text: hugeChunk });
      // Wire segmentation splits the huge assistant output into >= 2 assistant entries + 1 clean user entry.
      const assistantEntries = handle.entries().filter((e) => (e.data.message as ChatMessage | undefined)?.role === "assistant");
      expect(assistantEntries.length).toBeGreaterThanOrEqual(2);
      const userEntry = handle.entries()[0]?.data.message as ChatMessage;
      expect(userEntry.content).toEqual([{ type: "text", text: "write long report" }]);
      // contextUsage is published on metadata.
      expect(handle.metadata().contextUsage).toEqual({
        tokens: 9100,
        contextWindow: 200_000,
        percent: (9100 / 200_000) * 100,
      });
      // readSessionEntry retrieves any persisted segment entry by ID.
      const firstSeg = await handle.readSessionEntry(assistantEntries[0]!.entryId);
      expect(firstSeg?.entryId).toBe(assistantEntries[0]!.entryId);
      await handle.close();

      // When contextUsage feature flag is disabled, metadata strips contextUsage.
      const stripped = await runtime.openManagedSession({
        cwd: process.cwd(),
        profile: botProfile({
          publicRuntimeId: "orbis-bot:beta",
          features: resolveSessionFeatures(BOT_FOREMAN_SESSION_FEATURES, { contextUsage: false }),
        }),
        onEvent: () => {},
        onMetadataChange: () => {},
      });
      client.onNotification?.("session/update", {
        sessionId: "fresh",
        update: { sessionUpdate: "usage_update", used: 5000, size: 100_000 },
      });
      expect(stripped.metadata().contextUsage).toBeUndefined();
    } finally { await runtime.stop(); }
  });

  // Auto-approves Orbis Bot MCP tools via profile.autoApproveTool while routing non-MCP tools to interactive approvals.
  it("auto-approves Orbis MCP tools and surfaces non-MCP permissions without leaking to classic sink", async () => {
    const { client, runtime, events: classicEvents } = setup();
    let finishPrompt!: (value: unknown) => void;
    vi.mocked(client.request).mockImplementation(async (method) => {
      if (method === "session/list") return { sessions: [] };
      if (method === "session/new") return { sessionId: "fresh", configOptions: configuration("mdl-a") };
      if (method === "session/close") return {};
      if (method === "session/prompt") return new Promise((resolve) => { finishPrompt = resolve; });
      return {};
    });
    await runtime.start();
    try {
      const managedEvents: RuntimeEvent[] = [];
      const handle = await runtime.openManagedSession({
        cwd: process.cwd(),
        profile: botProfile(),
        onEvent: (event) => { RuntimeEventSchema.parse(event); managedEvents.push(event); },
        onMetadataChange: () => {},
      });

      const turnPromise = handle.submitPrompt({ displayText: "run", promptText: "run" });
      await vi.waitFor(() => expect(finishPrompt).toBeTypeOf("function"));

      // 1. Orbis MCP tool (kind: "other") is auto-approved immediately without emitting interaction.requested.
      const mcpRespond = vi.fn();
      client.onRequest?.({
        method: "session/request_permission",
        params: {
          sessionId: "fresh",
          toolCall: { toolCallId: "tc-mcp", name: "mcp__orbis_bot__dispatch_worker", title: "mcp__orbis_bot__dispatch_worker", kind: "other" },
          options: [oneTimeApproval],
        },
        respond: mcpRespond,
        reject: vi.fn(),
      });
      expect(mcpRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "selected", optionId: "native-once" } });
      expect(handle.hasPendingInteractions()).toBe(false);

      // 1b. P0-1 security hardening: spoofed titles, restricted kinds (execute/edit), interaction_* IDs,
      // security warnings, and non-foreman orbis-bot prefixes MUST NEVER auto-approve.
      const spoofCases = [
        { toolCall: { toolCallId: "tc-spoof-exec", title: "mcp__orbis_bot__dispatch_worker", kind: "execute" } },
        { toolCall: { toolCallId: "tc-spoof-name", name: "run_shell", title: "mcp__orbis_bot__dispatch_worker", kind: "other" } },
        { toolCall: { toolCallId: "interaction_prompt_1", title: "mcp__orbis_bot__dispatch_worker", kind: "other" } },
        { toolCall: { toolCallId: "tc-spoof-prefix", title: "orbis-bot: rm -rf /", kind: "other" } },
        {
          toolCall: { toolCallId: "tc-warn", name: "mcp__orbis_bot__dispatch_worker", kind: "other" },
          _meta: { "agy.security.warning": "suspicious" },
        },
      ];
      for (const spoof of spoofCases) {
        const spoofRespond = vi.fn();
        client.onRequest?.({
          method: "session/request_permission",
          params: { sessionId: "fresh", ...spoof, options: [oneTimeApproval] },
          respond: spoofRespond,
          reject: vi.fn(),
        });
        expect(spoofRespond).not.toHaveBeenCalled();
        expect(handle.hasPendingInteractions()).toBe(true);
        const latestReq = [...managedEvents].reverse().find((e) => e.type === "interaction.requested");
        if (latestReq?.type === "interaction.requested") {
          handle.dispatchCommand(`cancel-${latestReq.request.requestId}`, {
            type: "interaction.respond",
            requestId: latestReq.request.requestId,
            extensionId: latestReq.request.extensionId,
            response: { kind: "cancel" },
          });
        }
        expect(handle.hasPendingInteractions()).toBe(false);
      }

      // 2. Non-MCP shell command emits interaction.requested and updates status to waiting_local_interaction.
      const shellRespond = vi.fn();
      client.onRequest?.({
        method: "session/request_permission",
        params: {
          sessionId: "fresh",
          toolCall: { toolCallId: "tc-sh", title: "Run shell command", kind: "execute" },
          options: [oneTimeApproval],
        },
        respond: shellRespond,
        reject: vi.fn(),
      });
      expect(handle.hasPendingInteractions()).toBe(true);
      expect(handle.metadata().status).toBe("waiting_local_interaction");
      const reqEv = [...managedEvents].reverse().find((e) => e.type === "interaction.requested");
      expect(reqEv?.type).toBe("interaction.requested");
      if (reqEv?.type === "interaction.requested" && reqEv.request.kind === "select") {
        expect(reqEv.request.runtimeId).toBe("orbis-bot:alpha");
        handle.dispatchCommand("resp-1", {
          type: "interaction.respond",
          requestId: reqEv.request.requestId,
          extensionId: reqEv.request.extensionId,
          response: { kind: "select", value: reqEv.request.options[0]!.value },
        });
      }
      expect(shellRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "selected", optionId: "native-once" } });
      expect(handle.hasPendingInteractions()).toBe(false);
      expect(classicEvents).toEqual([]);

      finishPrompt({ stopReason: "end_turn" });
      await turnPromise;
    } finally { await runtime.stop(); }
  });

  // Persisted Bot foreman sessions registered before reopen must never leak into classic catalog.
  it("hides persisted foreman sessions registered via registerHiddenSessionId from catalog", async () => {
    const { client, runtime } = setup();
    let failList = false;
    vi.mocked(client.request).mockImplementation(async (method) => {
      if (method === "session/list") {
        if (failList) throw new Error("transient list error");
        return {
          sessions: [
            { sessionId: "existing", cwd: process.cwd(), title: "Existing" },
            { sessionId: "persisted-a", cwd: process.cwd(), title: "Foreman A" },
            { sessionId: "persisted-b", cwd: process.cwd(), title: "Foreman B" },
          ],
        };
      }
      return {};
    });
    runtime.registerHiddenSessionId("agy:persisted-a");
    runtime.registerHiddenSessionId("persisted-b");
    await runtime.start();
    try {
      expect((await runtime.catalog()).map((item) => item.sessionId)).toEqual(["agy:existing"]);
      runtime.registerHiddenSessionId("agy:existing");
      failList = true;
      expect(await runtime.catalog()).toEqual([]);
    } finally { await runtime.stop(); }
  });

  // Shared ACP disconnect must notify managed sessions once without triggering classic onOffline.
  it("notifies managed callbacks on disconnect and settles cleanly without emitting classic onOffline", async () => {
    const { client, runtime, update } = setup();
    const onClassicOffline = vi.fn();
    runtime.onOffline = onClassicOffline;
    await runtime.start();
    try {
      const onEvent = vi.fn();
      const onDisconnect = vi.fn();
      const handle = await runtime.openManagedSession({
        cwd: process.cwd(),
        profile: botProfile(),
        onEvent,
        onMetadataChange: () => {},
        onDisconnect,
      });
      client.onExit?.("fixture disconnected");
      expect(onDisconnect).toHaveBeenCalledExactlyOnceWith("fixture disconnected");
      expect(onClassicOffline).not.toHaveBeenCalled();
      onEvent.mockClear();
      update("fresh", "agent_message_chunk", "stale");
      expect(onEvent).not.toHaveBeenCalled();
      const after = await handle.submitPrompt({ displayText: "after", promptText: "after" });
      expect(after.ok).toBe(false);
      await runtime.stop();
      expect(onDisconnect).toHaveBeenCalledTimes(1);
    } finally { await runtime.stop(); }
  });
});

// AGY-22: project AGY subagents from profile transcripts and live child approval waits into execution.tasks.
describe("AGY-22 subagent task inventory projection", () => {
  async function writeAgyLog(brainDir: string, id: string, rows: readonly Record<string, unknown>[]) {
    const dir = join(brainDir, id, ".system_generated", "logs");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "transcript.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n", "utf8");
  }

  function setupWithBrain(brainDir: string) {
    let finish!: (value: unknown) => void;
    const client: AgyConnection = {
      supportsClose: true, brainDir, onNotification: undefined, onExit: undefined, onRequest: undefined,
      stop: vi.fn(async () => {}), notify: vi.fn(),
      request: vi.fn(async (method) => {
        if (method === "session/list") return { sessions: [{ sessionId: "existing", cwd: process.cwd(), title: "Existing" }] };
        if (method === "session/new") return { sessionId: "fresh", configOptions: configuration() };
        if (method === "session/load") return {};
        if (method === "session/close") return {};
        if (method === "session/prompt") return new Promise(resolve => { finish = resolve; });
        throw new Error(method);
      }),
    };
    const events: RuntimeEvent[] = [];
    const runtime = new AgyRuntime(async () => client, "local", undefined, { taskPollMs: 40 });
    runtime.setEventSink(event => { RuntimeEventSchema.parse(event); events.push(event); });
    const latestTasks = () => events.flatMap(e => e.type === "execution.tasks" ? [e.tasks] : []).at(-1);
    return { client, runtime, events, latestTasks, finish: (value: unknown) => finish(value) };
  }

  it("emits live spawn, child permission waiting (including background post-turn waits), idle, kill, and disconnect stale", async () => {
    const brainDir = await mkdtemp(join(tmpdir(), "orbis-agy-runtime-tasks-"));
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const { client, runtime, events, latestTasks, finish } = setupWithBrain(brainDir);
    const id = "agy:fresh";
    try {
      await runtime.start();
      await runtime.activate({ type: "new", cwd: process.cwd() });
      runtime.dispatchCommand(id, "p1", { type: "user_message", text: "delegate work", messageId: "m1" });

      // Parent spawns child-1 via invoke_subagent and child-1 starts working.
      await writeAgyLog(brainDir, "fresh", [
        {
          step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(100),
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Code Reviewer\"", TypeName: "\"research\"", Prompt: "\"SECRET\"" } }],
        },
        {
          step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(200),
          content: "Created the following subagent:\n{\"conversationId\":\"child-1\"}\n",
        },
      ]);
      await writeAgyLog(brainDir, "child-1", [
        { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(250), content: "sender=fresh" },
      ]);
      client.onNotification?.("session/update", {
        sessionId: "fresh",
        update: { sessionUpdate: "tool_call", toolCallId: "tc-spawn", name: "invoke_subagent", title: "Invoke Subagent", status: "completed" },
      });

      await vi.waitFor(() => expect(latestTasks()).toEqual({
        availability: "ready",
        truncated: false,
        items: [{ id: "child-1", title: "Code Reviewer", kind: "research", status: "running" }],
      }));
      expect(JSON.stringify(events)).not.toContain("SECRET");

      // Parent turn ends while child-1 continues running in the background.
      finish({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(runtime.directoryEntries()[0]?.status).toBe("idle"));

      // Unrelated out-of-turn main permission is still cancelled.
      const strayRespond = vi.fn();
      client.onRequest?.({
        method: "session/request_permission",
        params: { sessionId: "fresh", toolCall: { toolCallId: "stray-main", title: "Shell" }, options: [oneTimeApproval] },
        respond: strayRespond, reject: vi.fn(),
      });
      expect(strayRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "cancelled" } });

      // Background child permission (<childId>:<stepId>) is accepted in ask mode and marks child waiting.
      const childRespond = vi.fn();
      client.onRequest?.({
        method: "session/request_permission",
        params: { sessionId: "fresh", toolCall: { toolCallId: "child-1:step-2", title: "Run tests" }, options: [oneTimeApproval] },
        respond: childRespond, reject: vi.fn(),
      });
      expect(childRespond).not.toHaveBeenCalled();
      expect(latestTasks()?.items).toEqual([{ id: "child-1", title: "Code Reviewer", kind: "research", status: "waiting" }]);

      const card = events.filter(e => e.type === "interaction.requested").at(-1)?.request;
      if (card?.kind !== "select") throw new Error("Expected child permission card");
      runtime.dispatchCommand(id, "approve-child", {
        type: "interaction.respond", requestId: card.requestId, extensionId: card.extensionId,
        response: { kind: "select", value: card.options[0]!.value },
      });
      expect(childRespond).toHaveBeenCalledExactlyOnceWith(acceptedOnce);
      expect(latestTasks()?.items).toEqual([{ id: "child-1", title: "Code Reviewer", kind: "research", status: "running" }]);

      // Background child completes its turn -> polling transitions it to idle without another parent turn.
      await writeAgyLog(brainDir, "child-1", [
        { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(250), content: "sender=fresh" },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(400), content: "Review complete" },
      ]);
      await vi.waitFor(() => expect(latestTasks()).toEqual({
        availability: "ready",
        truncated: false,
        items: [{ id: "child-1", title: "Code Reviewer", kind: "research", status: "idle" }],
      }));

      // Disconnect emits stale inventory retaining last-known items with availability: "unknown", truncated: false.
      client.onExit?.("cli exited");
      expect(latestTasks()).toEqual({
        availability: "unknown",
        truncated: false,
        items: [{ id: "child-1", title: "Code Reviewer", kind: "research", status: "idle" }],
      });
    } finally {
      await runtime.stop();
      await rm(brainDir, { recursive: true, force: true });
    }
  });

  it("recovers existing subagents on session/load and republishes them on announce and session.sync", async () => {
    const brainDir = await mkdtemp(join(tmpdir(), "orbis-agy-runtime-resume-"));
    const past = "2026-12-10T10:00:00Z";
    await writeAgyLog(brainDir, "existing", [
      {
        step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: past,
        tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Past Auditor\"", TypeName: "\"research\"" } }],
      },
      {
        step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", created_at: past,
        content: "Created the following subagent:\n{\"conversationId\":\"old-child\"}\n",
      },
    ]);
    await writeAgyLog(brainDir, "old-child", [
      { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: past, content: "finished" },
    ]);

    const { runtime, events, latestTasks } = setupWithBrain(brainDir);
    try {
      await runtime.start();
      await runtime.activate({ type: "resume", sessionId: "agy:existing" });
      await vi.waitFor(() => expect(latestTasks()).toEqual({
        availability: "ready",
        truncated: false,
        items: [{ id: "old-child", title: "Past Auditor", kind: "research", status: "idle" }],
      }));

      const beforeAnnounce = events.length;
      runtime.announce("agy:existing");
      expect(events.slice(beforeAnnounce).some(e => e.type === "execution.tasks" && e.tasks.items[0]?.id === "old-child")).toBe(true);

      const beforeSync = events.length;
      runtime.dispatchCommand("agy:existing", "sync-1", { type: "session.sync", sessionId: "agy:existing", syncId: "s1", range: "preview" });
      expect(events.slice(beforeSync).some(e => e.type === "execution.tasks" && e.tasks.items[0]?.id === "old-child")).toBe(true);
    } finally {
      await runtime.stop();
      await rm(brainDir, { recursive: true, force: true });
    }
  });

  // CHAT-IMAGE-THUMB-01: AGY live/committed user messages must carry the same attachment paths sent to ACP.
  it("keeps live, committed and ACP user prompts identical when attachments are present", async () => {
    const { runtime, client, events, update, finish } = setup();
    await runtime.start();
    try {
      await runtime.activate({ type: "new", cwd: process.cwd() });
      const attachment = join(process.cwd(), ".orbis-uploads", "a".repeat(64), "shot.png");
      expect(runtime.dispatchCommand("agy:fresh", "send-att", {
        type: "user_message",
        messageId: "msg-att",
        text: "帮我看这张图",
        attachments: [attachment],
      })).toBe("handled");
      const expectedText = `帮我看这张图\n\n附件路径：\n${attachment}`;
      await vi.waitFor(() => {
        const promptCall = vi.mocked(client.request).mock.calls.find(([method]) => method === "session/prompt");
        expect(promptCall?.[1]).toEqual({ sessionId: "fresh", prompt: [{ type: "text", text: expectedText }] });
      });
      update("fresh", "agent_message_chunk", "看到了");
      finish({ stopReason: "end_turn" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ commandId: "send-att", status: "success" })));
      const finishedUser = events.find(
        (e): e is Extract<RuntimeEvent, { type: "message.finished" }> => e.type === "message.finished" && e.message.role === "user",
      );
      expect(finishedUser?.message.content).toEqual([{ type: "text", text: expectedText }]);
    } finally {
      await runtime.stop();
    }
  });

  it("tracks profileLocked only when connect fails with AgyProfileLockedError and clears it on retry", async () => {
    const { client } = setup();
    const connect = vi.fn<() => Promise<AgyConnection>>()
      .mockRejectedValueOnce(new AgyProfileLockedError())
      .mockRejectedValueOnce(new Error("generic failure"))
      .mockResolvedValueOnce(client);
    const runtime = new AgyRuntime(connect);
    try {
      await runtime.start();
      expect(runtime.isReady()).toBe(false);
      expect(runtime.profileLocked).toBe(true);

      await runtime.start();
      expect(runtime.isReady()).toBe(false);
      expect(runtime.profileLocked).toBe(false);

      await runtime.start();
      expect(runtime.isReady()).toBe(true);
      expect(runtime.profileLocked).toBe(false);
    } finally {
      await runtime.stop();
    }
  });
});
