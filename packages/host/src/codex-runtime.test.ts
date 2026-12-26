import { testDirectorySync } from "../../../scripts/test-fixtures/temp-directory.js";
// Orbis 测试用途（场景与判定见本文件断言）：
// - OPT-09 prompt / skill Slash（V10）（V10）
/**
 * CodexRuntime 的映射测试：不跑真 app-server，用一个可脚本的假客户端，
 * 验证 thread 列表 → 目录条目、turn/item 事件流 → runtime 事件、审批闭环。
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { SESSION_SYNC_PAGE_BYTES, SESSION_SYNC_WRAPPER_BYTES, RuntimeEventSchema, type AgentExecutionState, type AgentSessionSummary, type RuntimeEvent, type SessionSyncRequest, type ToolContentReadRequest } from "@orbis/protocol";
import { ToolContentStore } from "@orbis/runtime-bridge";

import { BOT_FOREMAN_SESSION_FEATURES } from "./session-profile.js";
import { AgentStateFacts } from "./agent-state-facts.js";
import { AgentStateRegistry } from "./agent-state-registry.js";
import { CODEX_RUNTIME_ID, CodexAppServer, CodexRequestError, type CodexServerRequest } from "./codex-daemon.js";
import { CODEX_TREE_MAX_ENTRIES, CODEX_WRITER_BUSY, CodexRuntime, codexHeadWindowLaunch, codexTreeOptions, type CodexRuntimeOptions } from "./codex-runtime.js";
import type { CodexTerminalConnectionInput } from "./codex-terminal-connection.js";

function makeHarness(options?: {
  /** 覆盖 `model/list` 的回复（capabilities 的 select 选项数据源）。 */
  modelList?: unknown;
  /** 让 `model/list` 直接失败（验证降级路径）。 */
  modelListFails?: boolean;
  skillsList?: unknown;
  mcpServerStatusList?: unknown;
  profile?: CodexRuntimeOptions["profile"];
  initialTurns?: unknown[];
  threadRead?: unknown;
  initialHistoryError?: Error;
  holdInitialHistory?: boolean;
  sourceCoalesceMs?: number;
  desktop?: boolean;
  headless?: boolean;
  endpoint?: string;
  openHeadWindow?: CodexRuntimeOptions["openHeadWindow"];
  taskRegistry?: unknown[];
  resolveWriterConflict?: CodexRuntimeOptions["resolveWriterConflict"];
}): {
  runtime: CodexRuntime;
  server: CodexAppServer;
  rolloutRoot: string;
  events: RuntimeEvent[];
  requests: ReturnType<typeof vi.fn>;
  historyReads: ReturnType<typeof vi.fn>;
  resolveNext: (result: unknown) => void;
  rejectNext: (error: unknown) => void;
  serverRequest: (frame: { id: string; method: string; params: unknown }) => { result: unknown };
  notify: (method: string, params: unknown) => void;
} {
  const events: RuntimeEvent[] = [];
  const queue: Array<{ method: string; resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  const initialHistory = new Map<string, unknown[]>();
  // Keep subsequent reconciliation reads separate from the initial native hydration.
  // Existing race tests explicitly resolve those reads; initial hydration uses the fixture.
  const historyReads = vi.fn();
  const request = vi.fn((method: string, params?: { threadId?: string; parentThreadId?: string; ancestorThreadId?: string; archived?: boolean; includeTurns?: boolean }) => {
    if (method === "thread/list" && params?.parentThreadId && params.ancestorThreadId) {
      return options?.taskRegistry ? Promise.reject(new Error("parentThreadId and ancestorThreadId are mutually exclusive")) : Promise.resolve({ data: [] });
    }
    if (method === "thread/list" && params?.ancestorThreadId && options?.taskRegistry) return Promise.resolve({ data: params.archived ? [] : options.taskRegistry });
    // markStarted 会探一次 model/list 来缓存默认模型名（用于 runtime.metadata 的 model
    // 字段）。它不属于被测的请求序列，直接就地回一个固定的模型表，不占用 queue——
    // 否则每个用例的 resolveNext 都会错位。
    if (method === "model/list") {
      if (options?.modelListFails === true) return Promise.reject(new Error("app-server 未就绪"));
      return Promise.resolve(
        options?.modelList ?? { data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] },
      );
    }
    if (method === "skills/list" || method === "mcpServerStatus/list") {
      return Promise.resolve({
        data: method === "skills/list"
          ? options?.skillsList ?? []
          : options?.mcpServerStatusList ?? [],
      });
    }
    if (method === "thread/unsubscribe") return Promise.resolve({});
    if (method === "thread/read" && options?.desktop && params?.includeTurns === false)
      return Promise.resolve(options?.threadRead ?? { thread: { id: params?.threadId, cwd: "D:/repo" } });
    if (method === "thread/turns/list" && initialHistory.has(params?.threadId ?? "")) {
      const data = initialHistory.get(params!.threadId!);
      initialHistory.delete(params!.threadId!);
      if (options?.initialHistoryError) return Promise.reject(options.initialHistoryError);
      if (!options?.holdInitialHistory) return Promise.resolve({ data });
    }
    if (method === "thread/turns/list") historyReads(method, params);
    return new Promise<unknown>((resolve, reject) => {
      queue.push({ method, resolve, reject });
    });
  });
  const server = {
    mode: options?.desktop ? "desktop" : "owned",
    stop: vi.fn(async () => {}),
    request,
    notify: vi.fn(),
    ...(options?.endpoint === undefined ? {} : { endpoint: options.endpoint }),
  } as unknown as CodexAppServer;
  // 磁盘 rollout 扫描指向空临时目录：既不让测试读到本机真实的 ~/.codex/sessions，
  // 又给磁盘目录用例一个可写入的根。
  const rolloutRoot = testDirectorySync(join(tmpdir(), "orbis-codex-rollout-"));
  const runtime = new CodexRuntime({
    server,
    ...(options?.profile && { profile: options.profile }),
    ...(options?.headless === undefined ? {} : { headless: options.headless }),
    onEvent: (event) => events.push(event),
    rolloutRoot,
    sourceCoalesceMs: options?.sourceCoalesceMs ?? 0,
    ...(options?.openHeadWindow === undefined ? {} : { openHeadWindow: options.openHeadWindow }),
    ...(options?.resolveWriterConflict === undefined ? {} : { resolveWriterConflict: options.resolveWriterConflict }),
  });
  return {
    runtime,
    server,
    rolloutRoot,
    events,
    requests: request,
    historyReads,
    resolveNext: (result) => {
      const next = queue.shift();
      if (next === undefined) throw new Error("没有在途请求");
      if (["thread/resume", "thread/start", "thread/fork"].includes(next.method)) {
        const thread = (result as { thread?: { id?: string; turns?: unknown[] } })?.thread;
        if (thread?.id) initialHistory.set(thread.id, options?.initialTurns ?? thread.turns ?? []);
      }
      next.resolve(result);
    },
    rejectNext: (error: unknown) => {
      const next = queue.shift();
      if (next === undefined) throw new Error("没有在途请求");
      next.reject(error);
    },
    serverRequest: (frame) => {
      // 构造时 CodexRuntime 已把自己的处理器赋到 server.onServerRequest 上。
      // 用 getter 返回：respond 在 handleCommand 时才被调用，不能按值快照。
      const captured: { result?: unknown } = {};
      const handled: CodexServerRequest = {
        id: frame.id,
        method: frame.method,
        params: frame.params,
        respond: (value) => {
          captured.result = value;
        },
        fail: () => {},
      };
      (server.onServerRequest as (r: CodexServerRequest) => void)(handled);
      return {
        get result() {
          return captured.result;
        },
      };
    },
    notify: (method, params) => {
      (server.onNotification as (m: string, p: unknown) => void)(method, params);
    },
  };
}

async function activate(
  h: ReturnType<typeof makeHarness>,
  threadId = "th-1",
  threadSettings: { model?: string; modelProvider?: string } = {},
): Promise<void> {
  const desktop = h.server.mode === "desktop";
  if (desktop) h.runtime.seedDesktopThreads([threadId]);
  const activating = h.runtime.activate({ type: "resume", sessionId: desktop ? `codex-desktop:${threadId}` : threadId });
  h.resolveNext({
    model: threadSettings.model,
    modelProvider: threadSettings.modelProvider,
    thread: { id: threadId, cwd: "D:/repo", turns: [] },
  });
  await activating;
}

function syncHistory(h: ReturnType<typeof makeHarness>, options: Partial<SessionSyncRequest> = {}) {
  const start = h.events.length;
  const command: SessionSyncRequest = {
    type: "session.sync", sessionId: "th-1", syncId: "sync", range: "preview", ...options,
  };
  h.runtime.dispatchCommand(command.sessionId.startsWith("codex-desktop:") ? command.sessionId : `codex:${command.sessionId}`, "sync-command", command);
  return h.events.slice(start).find((event) => event.type === "session.snapshot");
}

it("omits Bot tool, checklist and reasoning rows during streaming and native history reconciliation", async () => {
  const profile = { role: "bot_foreman", features: BOT_FOREMAN_SESSION_FEATURES } as const;
  const route = { threadId: "th-1", turnId: "foreman" };
  const items = [
    { type: "reasoning", id: "thinking", summary: ["private"] },
    { type: "commandExecution", id: "cmd", command: "private" },
    { type: "fileChange", id: "edit", changes: [] },
    { type: "mcpToolCall", id: "mcp", tool: "private" },
    { type: "webSearch", id: "search", query: "private" },
    { type: "enteredReviewMode", id: "review-in", review: "private" },
    { type: "exitedReviewMode", id: "review-out", review: "private" },
    { type: "agentMessage", id: "answer", text: "done" },
  ];
  const h = makeHarness({ profile });
  await activate(h);
  h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId } });
  h.notify("turn/plan/updated", { ...route, plan: [{ step: "private", status: "pending" }] });
  for (const item of items) {
    h.notify("item/started", { ...route, item });
    h.notify("item/completed", { ...route, item });
  }
  h.notify("turn/completed", { threadId: route.threadId, turn: { id: route.turnId, status: "completed" } });
  expect(h.events.filter(e => e.type === "message.finished").map(e => e.message.messageId)).toEqual(["answer"]);
  expect(h.events.some(e => e.type === "execution.tasks" || e.type === "tool.activity")).toBe(false);
  expect(JSON.stringify(h.events)).not.toContain("private");
  const replay = makeHarness({ profile, initialTurns: [{ id: route.turnId, status: "completed", items: [
    ...items, { type: "agentMessage", id: "silent", text: " [[SILENT]] " },
  ] }] });
  await activate(replay);
  for (const harness of [h, replay]) {
    expect(syncHistory(harness)?.entries.map(e => e.entryId)).toEqual(["answer"]);
  }
});

it("joins Codex background replies without blank lines from silent or empty items", async () => {
  const h = makeHarness({ profile: { role: "bot_foreman", features: BOT_FOREMAN_SESSION_FEATURES } });
  h.runtime.markStarted();
  try {
    const opening = h.runtime.openManagedSession({ cwd: h.rolloutRoot });
    await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/start", expect.anything()));
    h.resolveNext({ thread: { id: "th-1", cwd: h.rolloutRoot, turns: [] } });
    const session = await opening;
    const pending = session.submitPrompt({ displayText: "", promptText: "wake", silentUserBubble: true });
    await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("turn/start", expect.anything()));
    const route = { threadId: "th-1", turnId: "wake-1" };
    h.resolveNext({ turn: { id: route.turnId } });
    h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId } });
    for (const [i, text] of [" 第一段 ", "[[SILENT]]", "  ", "第二段"].entries()) {
      h.notify("item/completed", { ...route, item: { id: `reply-${i}`, type: "agentMessage", text } });
    }
    expect(session.entries()).toHaveLength(0);
    h.notify("turn/completed", { threadId: route.threadId, turn: { id: route.turnId, status: "completed" } });
    expect((await pending).text).toBe("第一段\n\n第二段");
    expect(session.entries().map(e => e.data.message)).toMatchObject([
      { role: "assistant", content: [{ type: "text", text: "第一段\n\n第二段" }] },
    ]);
  } finally {
    await h.runtime.stop();
  }
});

// MSG-RENDER-01: final plan text replaces deltas; review entry is a control event.
it("keeps Codex plans and final reviews in the live and persisted conversation", async () => {
  const h = makeHarness();
  await activate(h);
  const route = { threadId: "th-1", turnId: "render-turn" };
  h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId } });
  h.notify("turn/plan/updated", { ...route, explanation: "internal checklist", plan: [{ step: "work", status: "pending" }] });
  h.notify("item/started", { ...route, item: { id: "plan", type: "plan", text: "" } });
  h.notify("item/plan/delta", { ...route, itemId: "plan", delta: "First draft" });
  expect(h.events).toContainEqual({ type: "message.delta", messageId: "plan", contentType: "text", delta: "First draft" });
  const plan = { id: "plan", type: "plan", text: "## Final plan\n- Verify the result" };
  const review = { id: "review", type: "exitedReviewMode", review: "**Reviewed**: the test passed." };
  h.notify("item/completed", { ...route, item: plan });
  h.notify("item/completed", { ...route, item: { id: "review", type: "enteredReviewMode", review: "local review target" } });
  h.notify("item/completed", { ...route, item: review });
  h.notify("item/completed", { ...route, item: { id: "internal", type: "unexpectedControl", text: "hidden" } });
  h.notify("turn/completed", { threadId: route.threadId, turn: { id: route.turnId, status: "completed" } });
  const live = h.events.filter(e => e.type === "message.finished").map(e => e.message);
  expect(live).toMatchObject([
    { messageId: "plan", content: [{ type: "text", text: plan.text }] },
    { messageId: "review", content: [{ type: "text", text: review.review }] },
  ]);
  const history = syncHistory(h)!;
  expect(history.display?.entries.map(e => e.message?.content)).toEqual(live.map(message => message.content));
  expect(history.entries.map(e => e.entryId)).toEqual(["plan", "review"]);
  const replay = makeHarness({ initialTurns: [{ id: route.turnId, status: "completed", items: [plan, review] }] });
  await activate(replay);
  expect(syncHistory(replay)?.display?.entries.map(e => e.message?.content)).toEqual(live.map(message => message.content));
});

it("replaces one live checklist per Codex turn and clears it at turn completion", async () => {
  const h = makeHarness(); await activate(h);
  const route = { threadId: "th-1", turnId: "plan-checklist" };
  h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId } });
  const update = (status: string) => h.notify("turn/plan/updated", { ...route, plan: [{ step: "Check results", status }] });
  update("pending"); update("completed");
  expect(syncHistory(h)?.live?.messages).toMatchObject([{ message: { messageId: "codex-checklist:plan-checklist",
    content: [{ type: "text", text: "**计划进度**\n\n- ✓ Check results" }] } }]);
  h.notify("turn/completed", { threadId: route.threadId, turn: { id: route.turnId, status: "completed" } });
  expect(syncHistory(h)?.live?.messages).toEqual([]);
});

it("shows the same-turn Codex review reply exactly once in live and replay", async () => {
  const h = makeHarness(); await activate(h);
  const route = { threadId: "th-1", turnId: "review-turn" };
  const items = [{ id: "marker", type: "exitedReviewMode", review: "Reviewed." }, { id: "review-reply", type: "agentMessage", text: "Reviewed." }];
  h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId } });
  for (const item of items) h.notify("item/completed", { ...route, item });
  h.notify("turn/completed", { threadId: route.threadId, turn: { id: route.turnId, status: "completed" } });
  expect(h.events.filter(e => e.type === "message.finished").map(e => e.message.messageId)).toEqual(["review-reply"]);
  const replay = makeHarness({ initialTurns: [{ id: route.turnId, status: "completed", items }] });
  await activate(replay);
  expect(syncHistory(h)?.entries.map(e => e.entryId)).toEqual(["review-reply"]);
  expect(syncHistory(replay)?.entries.map(e => e.entryId)).toEqual(["review-reply"]);
});

// MSG-RENDER-01: native media stays in source order without sending data or native paths.
it("preserves Codex user media, generated images, and public reasoning summaries", async () => {
  const h = makeHarness(); await activate(h);
  const route = { threadId: "th-1", turnId: "media-turn" };
  const path = join(h.rolloutRoot, "result.png");
  const items = [
    { id: "user-media", type: "userMessage", content: [{ type: "text", text: "Before" },
      { type: "localImage", path: "private.png" }, { type: "text", text: "After" }, { type: "audio", data: "private-base64" }] },
    { id: "generated", type: "imageGeneration", status: "completed", savedPath: path, result: "private-result" },
    { id: "failed-image", type: "imageGeneration", status: "failed", savedPath: path },
    { id: "summary", type: "reasoning", summary: ["Public summary"], content: ["private reasoning"] },
  ];
  for (const item of items) h.notify("item/completed", { ...route, item });
  const live = h.events.filter(e => e.type === "message.finished").map(e => e.message.content);
  expect(live).toEqual([
    [{ type: "text", text: "Before" }, { type: "render", renderKind: "image", text: "图片内容暂不可显示" },
      { type: "text", text: "After" }, { type: "render", renderKind: "audio", text: "音频内容暂不可显示" }],
    [{ type: "render", renderKind: "codex_generated_image", text: "生成图片暂不可显示" }],
    [{ type: "render", renderKind: "codex_generated_image", text: "图片生成失败" }],
    [{ type: "thinking", text: "Public summary" }],
  ]);
  const runtimeId = h.runtime.runtimeIdFor(route.threadId);
  expect(h.runtime.generatedImagePath(runtimeId, "generated")).toBe(path);
  expect(h.runtime.generatedImagePath(runtimeId, "failed-image")).toBeUndefined();
  const replay = makeHarness({ initialTurns: [{ id: route.turnId, status: "completed", items }] });
  await activate(replay);
  expect(syncHistory(replay)?.display?.entries.map(e => e.message?.content)).toEqual(live);
  expect(replay.runtime.generatedImagePath(runtimeId, "generated")).toBe(path);
  expect(JSON.stringify(syncHistory(replay))).not.toMatch(/private|result\.png/);
});

// Child lifecycles belong to execution.tasks for both native transports; main input stays independent.
describe("Codex CLI/Desktop child task integration", () => {
  const tasks = (h: ReturnType<typeof makeHarness>) => h.events.filter(event => event.type === "execution.tasks").at(-1)?.tasks;
  const collab = (status: string) => ({ type: "collabAgentToolCall", id: "spawn-call", tool: "spawnAgent", status: "completed",
    senderThreadId: "th-1", receiverThreadIds: ["child"], agentsStates: { child: { status, message: "private output" } }, prompt: "private prompt" });

  it.each([false, true])("reconciles registry on refresh after native history (desktop=%s)", async desktop => {
    const h = makeHarness({ desktop, taskRegistry: [{ id: "child", parentThreadId: "th-1", status: { type: "idle" } }],
      initialTurns: [{ id: "t", status: "completed", items: [collab("completed")] }] });
    await activate(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [collab("completed")] }] });
    await vi.waitFor(() => expect(tasks(h)).toMatchObject({ availability: "ready", truncated: false, items: [{ id: "child", status: "completed" }] }));
    h.server.onExit?.(0);
    expect(tasks(h)?.availability).toBe("unknown");
  });

  // SC110: both transports must publish an interrupted child's confirmed idle
  // state after full native history and the complete unloaded descendant registry.
  it.each([false, true])("confirms unloaded interrupted children on refresh (desktop=%s)", async desktop => {
    const turns = [{ id: "t", status: "completed", items: [
      { id: "interrupt", type: "subAgentActivity", agentThreadId: "child", kind: "interrupted" },
    ] }];
    const h = makeHarness({ desktop, taskRegistry: [{ id: "child", parentThreadId: "th-1", status: { type: "notLoaded" } }], initialTurns: turns });
    try {
      await activate(h);
      h.runtime.announce("th-1");
      await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
      h.resolveNext({ data: turns });
      await vi.waitFor(() => expect(tasks(h)).toMatchObject({ availability: "ready", truncated: false, items: [{ id: "child", status: "idle" }] }));
      h.notify("thread/status/changed", { threadId: "child", status: { type: "active", activeFlags: [] } });
      expect(tasks(h)?.items[0]?.status).toBe("running");
      h.notify("thread/status/changed", { threadId: "child", status: { type: "notLoaded" } });
      expect(tasks(h)?.items[0]?.status).toBe("unknown");
    } finally { h.server.onExit?.(0); }
  });

  it.each([false, true])("projects native items and child source/status without creating sessions (desktop=%s)", async desktop => {
    const h = makeHarness({ desktop }); await activate(h);
    h.notify("item/completed", { threadId: "th-1", turnId: "main", item: collab("running") });
    expect(tasks(h)).toMatchObject({ availability: "unknown", truncated: true, items: [{ id: "child", status: "running" }] });
    expect(h.events.filter(event => event.type === "runtime.metadata").at(-1)?.metadata.status).toBe("idle");
    h.notify("turn/started", { threadId: "th-1", turn: { id: "main", startedAt: 1 } });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "main", status: "completed" } });
    expect(tasks(h)?.items[0]?.status).toBe("running");
    expect(h.events.filter(event => event.type === "runtime.metadata").at(-1)?.metadata.status).toBe("idle");
    h.notify("thread/started", { thread: { id: "nested", parentThreadId: "child", agentNickname: "Ada", agentRole: "worker", status: { type: "active", activeFlags: [] } } });
    h.notify("thread/status/changed", { threadId: "nested", status: { type: "idle" } });
    expect(tasks(h)?.items).toContainEqual({ id: "nested", parentId: "child", title: "Ada", kind: "worker", status: "idle" });
    expect(h.runtime.activeThreadIds()).toEqual(["th-1"]);
    h.runtime.announce("th-1");
    expect(tasks(h)?.items).toHaveLength(2);
    h.server.onExit?.(0);
    expect(tasks(h)).toMatchObject({ availability: "unknown", truncated: false, items: [{ id: "child", status: "running" }, { id: "nested", status: "idle" }] });
  });

  it.each([false, true])("does not regress live completion from a lagging active native snapshot (desktop=%s)", async desktop => {
    const h = makeHarness({ desktop }); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "main", startedAt: 1 } });
    h.notify("item/completed", { threadId: "th-1", turnId: "main", item: collab("completed") });
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads.mock.calls).toHaveLength(1));
    h.events.length = 0;
    h.resolveNext({ data: [{ id: "main", status: "inProgress", items: [collab("running")] }] });
    await vi.waitFor(() => expect(h.events.some(event => event.type === "runtime.metadata")).toBe(true));
    h.runtime.announce("th-1");
    expect(tasks(h)?.items[0]?.status).toBe("completed");
    h.server.onExit?.(0);
  });

  it.each([false, true])("restores task lifecycle from full native history (desktop=%s)", async desktop => {
    const h = makeHarness({ desktop, initialTurns: [{ id: "t", status: "completed", items: [collab("completed")] }] });
    await activate(h);
    expect(tasks(h)).toMatchObject({ availability: "unknown", truncated: true, items: [{ id: "child", status: "completed" }] });
    expect(JSON.stringify(tasks(h))).not.toMatch(/private|prompt|message/);
    h.server.onExit?.(0);
  });
});

describe("Codex recoverable source checkpoints", () => {
  const compaction = (h: ReturnType<typeof makeHarness>) => h.events.filter(event => event.type === "execution.activity").at(-1)?.compaction;
  const startCompaction = (h: ReturnType<typeof makeHarness>, turnId = "t", itemId = "compact") => {
    h.notify("turn/started", { threadId: "th-1", turn: { id: turnId, startedAt: 1 } });
    h.notify("item/started", { threadId: "th-1", turnId, item: { id: itemId, type: "contextCompaction" } });
  };

  it.each(["completed", "interrupted", "failed"])("settles compaction on %s turn even when item completion is lost", async status => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "t", status, error: { message: "stopped" } } });
    expect(compaction(h)).toEqual({ phase: status === "failed" ? "failed" : "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  it("does not let late compaction completion settle a newer item in the same turn", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "compact-2", type: "contextCompaction" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact-2", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  it("clears the previous turn's compaction and ignores its delayed start after a new turn begins", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "next", startedAt: 2 } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "late", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  it.each([false, true])("settles only a terminal native error (willRetry=%s)", async willRetry => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.notify("error", { threadId: "th-1", turnId: "t", willRetry, error: { message: "provider failed" } });
    expect(compaction(h)).toEqual({ phase: willRetry ? "running" : "failed", turnId: "t" });
    h.server.onExit?.(0);
  });

  it("preserves standalone compaction on ordinary idle until native completion", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("item/started", { threadId: "th-1", turnId: "manual", item: { id: "compact", type: "contextCompaction" } });
    h.notify("thread/status/changed", { threadId: "th-1", status: { type: "idle" } });
    expect(compaction(h)).toEqual({ phase: "running", turnId: "manual" });
    h.notify("item/completed", { threadId: "th-1", turnId: "manual", item: { id: "compact", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "manual" });
    h.server.onExit?.(0);
  });

  it.each(["completed", "interrupted", "failed", "removed", "progressed"])("repairs compaction from verified %s history", async status => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: status === "removed" ? [] : [{ id: "t", status: status === "progressed" ? "inProgress" : status,
      items: [{ id: "compact", type: "contextCompaction" }, ...(status === "progressed" ? [{ id: "answer", type: "agentMessage", text: "continued" }] : [])] }] });
    await vi.waitFor(() => expect(compaction(h)).toEqual({ phase: status === "failed" ? "failed" : "idle", turnId: "t" }));
    h.server.onExit?.(0);
  });

  it("marks compaction unavailable on native read failure and recovers from a later baseline", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.rejectNext(new Error("native unavailable"));
    await vi.waitFor(() => expect(compaction(h)).toEqual("unavailable"));
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(2));
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [{ id: "compact", type: "contextCompaction" }] }] });
    await vi.waitFor(() => expect(compaction(h)).not.toEqual({ phase: "running", turnId: "t" }));
    h.server.onExit?.(0);
  });

  it("does not let a failed earlier native read invalidate a newer buffered compaction start", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "new-compact", type: "contextCompaction" } });
    h.rejectNext(new Error("old read failed"));
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "execution.activity").slice(-2).map(event => event.compaction))
      .toEqual(["unavailable", { phase: "running", turnId: "t" }]));
    h.server.onExit?.(0);
  });

  it.each(["thread/archived", "thread/closed", "quit", "exit"])("invalidates compaction on %s and ignores detached callbacks", async method => {
    const h = makeHarness({ desktop: method !== "exit" }); await activate(h); startCompaction(h);
    if (method === "exit") h.server.onExit?.(1);
    else if (method === "quit") h.runtime.handleCommand({ type: "slash.execute", name: "quit", args: "" }, "close", "th-1");
    else h.notify(method, { threadId: "th-1" });
    expect(compaction(h)).toEqual("unavailable");
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "late", type: "contextCompaction" } });
    expect(compaction(h)).toEqual("unavailable");
    h.server.onExit?.(0);
  });

  it("does not resurrect a settled compaction from duplicate starts or an old turn", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "t", status: "interrupted" } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "late", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  it("keeps an observed running compaction across a verified active snapshot", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: [{ id: "t", status: "inProgress", items: [{ id: "compact", type: "contextCompaction" }] }] });
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1)?.live.turn?.turnId).toBe("t"));
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    await vi.waitFor(() => expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" }));
    h.server.onExit?.(0);
  });

  // CODEX-COMPACTION-01: Codex 0.167.0 emits the live start before turns/list includes
  // the compaction item. A reconnect/native check must preserve both the Host fact and
  // item identity, including completion received while that stale read is in flight.
  it.each([false, true].flatMap(desktop => ["notification", "buffered", "completed", "interrupted", "failed", "revert"].map(completion => ({ desktop, completion }))))(
    "keeps compaction when active native history omits its item (desktop=$desktop, completion=$completion)", async ({ desktop, completion }) => {
    const h = makeHarness({ desktop });
    const registry = new AgentStateRegistry({ modelEpoch: "epoch" });
    const facts = new AgentStateFacts({ registry, hostId: "host", kindOf: () => desktop ? "codexDesktop" : "codex" });
    h.runtime.setEventSink((event, id) => {
      h.events.push(event);
      if (id) facts.observe(h.runtime.runtimeIdFor(id), event);
    });
    await activate(h); startCompaction(h);
    const scope = { kind: "agent" as const, key: { hostId: "host", agentKind: desktop ? "codexDesktop" as const : "codex" as const,
      sessionId: desktop ? "codex-desktop:th-1" : "th-1" } };
    const execution = () => registry.read<AgentExecutionState>(scope, "execution")?.value;
    const complete = () => h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    if (completion === "buffered") complete();
    h.resolveNext({ data: [{ id: "t", status: "inProgress", items: [] }] });
    await vi.waitFor(() => expect(execution()?.compaction).toEqual({ phase: completion === "buffered" ? "idle" : "running", turnId: "t" }));
    // Flush the native-read continuation; the pre-read running fact alone cannot satisfy this regression.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(execution()).toMatchObject({ phase: "running", compaction: { phase: completion === "buffered" ? "idle" : "running", turnId: "t" } });
    if (completion === "notification") complete();
    if (!["notification", "buffered"].includes(completion)) {
      if (completion === "revert") h.notify("thread/reverted", { threadId: "th-1" });
      else h.runtime.announce("th-1");
      await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(2));
      h.resolveNext({ data: completion === "revert" ? [] : [{ id: "t", status: completion, items: [] }] });
    }
    await vi.waitFor(() => expect(execution()?.compaction).toEqual({ phase: completion === "failed" ? "failed" : "idle", turnId: "t" }));
    h.server.onExit?.(0);
  });

  it.each([false, true])("retains compaction when resuming its active turn before the item is persisted (desktop=%s)", async desktop => {
    const h = makeHarness({ desktop }); await activate(h); startCompaction(h);
    const resuming = h.runtime.activate({ type: "resume", sessionId: desktop ? "codex-desktop:th-1" : "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [{ id: "t", status: "inProgress", items: [] }] } });
    await resuming;
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  // CODEX-COMPACTION-02: drop all item/turn completion notifications. The production
  // 15-second watcher must retain genuinely unfinished snapshots, then use native facts
  // to exit compaction without a refresh, reconnect, next turn, or arbitrary timeout.
  it.each(["completed", "interrupted", "failed", "progressed", "timestamp", "read-failure"])(
    "automatically repairs lost compaction completion after repeated lagging reads (%s)", async recovery => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = makeHarness();
    try {
      h.runtime.markStarted(); await activate(h); startCompaction(h);
      const poll = async (readNumber: number, result?: unknown) => {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(h.historyReads).toHaveBeenCalledTimes(readNumber);
        if (result === undefined) h.rejectNext(new Error("native unavailable"));
        else h.resolveNext({ data: result });
        await new Promise<void>(resolve => setImmediate(resolve));
      };
      const active = (items: unknown[]) => [{ id: "t", status: "inProgress", items }];
      await poll(1, active([]));
      expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
      await poll(2, active([]));
      expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
      // A stored item with no completion evidence must still remain running.
      const unfinished = { id: "compact", type: "contextCompaction", startedAtMs: 1000, completedAtMs: null };
      await poll(3, active([unfinished]));
      expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
      if (recovery === "read-failure") await poll(4);
      else if (recovery === "timestamp") await poll(4, active([{ ...unfinished, completedAtMs: 2000 }]));
      else if (recovery === "progressed") await poll(4, active([unfinished, { id: "answer", type: "agentMessage", text: "continued" }]));
      else await poll(4, [{ id: "t", status: recovery, items: [unfinished] }]);
      expect(compaction(h)).toEqual(recovery === "read-failure" ? "unavailable" : { phase: recovery === "failed" ? "failed" : "idle", turnId: "t" });
      expect(h.historyReads).toHaveBeenCalledTimes(4);
    } finally {
      h.server.onExit?.(0);
      await h.runtime.stop();
      vi.clearAllTimers(); vi.useRealTimers();
    }
  });

  it.each([undefined, null, -1, "2000", Number.NaN, Number.POSITIVE_INFINITY])(
    "does not treat an invalid compaction completion timestamp as completion (%s)", async completedAtMs => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: [{ id: "t", status: "inProgress", items: [{ id: "compact", type: "contextCompaction", completedAtMs }] }] });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.server.onExit?.(0);
  });

  it("does not infer a running compaction from stored items on initial attachment", async () => {
    const h = makeHarness({ initialTurns: [{ id: "t", status: "inProgress", items: [{ id: "compact", type: "contextCompaction" }] }] });
    await activate(h); h.runtime.announce("th-1");
    expect(compaction(h)).toBe("unavailable");
    h.server.onExit?.(0);
  });

  it.each(["item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta"])("uses same-turn model progress to repair a lost compaction completion (%s)", async method => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.notify(method, { threadId: "th-1", turnId: "other", itemId: "answer", delta: "late" });
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.notify("item/commandExecution/outputDelta", { threadId: "th-1", turnId: "t", itemId: "tool", delta: "parallel output" });
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.notify(method, { threadId: "th-1", turnId: "t", itemId: "answer", delta: "continued" });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  // CODEX-COMPACTION-01: an unchanged active snapshot predates this newly observed
  // compaction. Its older answer cannot prove that the new compaction has finished.
  it("preserves a newly observed compaction when the active native history signature is unchanged", async () => {
    const turns = [{ id: "t", status: "inProgress", items: [{ id: "compact", type: "contextCompaction" }, { id: "answer", type: "agentMessage", text: "continued" }] }];
    const h = makeHarness({ initialTurns: turns }); await activate(h);
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "unobserved", type: "contextCompaction" } });
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: turns });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(compaction(h)).toEqual({ phase: "running", turnId: "t" });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "unobserved", type: "contextCompaction" } });
    expect(compaction(h)).toEqual({ phase: "idle", turnId: "t" });
    h.server.onExit?.(0);
  });

  it("clears three settled sessions in the shared Host model while preserving another session's live compaction", async () => {
    const h = makeHarness();
    const registry = new AgentStateRegistry({ modelEpoch: "epoch" });
    const facts = new AgentStateFacts({ registry, hostId: "host", kindOf: () => "codex" });
    h.runtime.setEventSink((event, id) => {
      h.events.push(event);
      if (id) facts.observe(h.runtime.runtimeIdFor(id), event);
    });
    h.runtime.onOffline = (reason, runtimes) => {
      for (const runtime of runtimes) facts.runtimeOffline(runtime.runtimeId, reason);
    };
    const read = (sessionId: string) => registry.read<AgentExecutionState>({ kind: "agent", key: { hostId: "host", agentKind: "codex", sessionId } }, "execution");
    for (const id of ["one", "two", "three", "live"]) {
      await activate(h, id);
      h.notify("turn/started", { threadId: id, turn: { id: `turn-${id}`, startedAt: 1 } });
      h.notify("item/started", { threadId: id, turnId: `turn-${id}`, item: { id: `compact-${id}`, type: "contextCompaction" } });
    }
    for (const [id, status] of [["one", "completed"], ["two", "interrupted"], ["three", "failed"]] as const) {
      h.notify("turn/completed", { threadId: id, turn: { id: `turn-${id}`, status } });
      expect(read(id)?.value).toMatchObject({ phase: "idle", compaction: { phase: status === "failed" ? "failed" : "idle" } });
    }
    expect(read("live")?.value).toMatchObject({ phase: "running", compaction: { phase: "running", turnId: "turn-live" } });
    h.notify("thread/archived", { threadId: "three" });
    expect(read("three")?.availability).toBe("unknown");
    expect(read("live")?.availability).toBe("ready");
    h.server.onExit?.(0);
    expect(read("live")?.availability).toBe("unknown");
  });

  it("does not apply a pending history read to the replacement of a closed session", async () => {
    const h = makeHarness(); await activate(h); startCompaction(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.notify("thread/archived", { threadId: "th-1" });
    const replacement = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ data: [{ id: "t", status: "inProgress", items: [{ id: "compact", type: "contextCompaction" }] }] });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [] } });
    await replacement;
    h.runtime.announce("th-1");
    expect(compaction(h)).toBe("unavailable");
    h.server.onExit?.(0);
  });

  it("reports all offline bindings on intentional stop even after the backend is marked stopped", async () => {
    const h = makeHarness(); h.runtime.markStarted(); await activate(h); startCompaction(h);
    const offline = vi.fn(); h.runtime.onOffline = offline;
    await h.runtime.stop();
    expect(compaction(h)).toBe("unavailable");
    expect(offline).toHaveBeenCalledWith(expect.any(String), [expect.objectContaining({ runtimeId: "codex:th-1", sessionId: "th-1" })]);
    h.server.onExit?.(1);
    expect(offline).toHaveBeenCalledTimes(1);
    h.notify("thread/started", { thread: { id: "late", cwd: "D:/repo" } });
    expect(h.runtime.activeThreadIds()).toEqual([]);
  });

  // read_session may span a published text patch. A commit in that same patch or a
  // rollback must still invalidate the old RPC snapshot, even if a delta comes last.
  it.each(["delta", "commit", "revert"])("guards Bot history during a live reply (%s)", async change => {
    vi.useFakeTimers();
    const h = makeHarness({ sourceCoalesceMs: 100 });
    const threadId = "th-1", turnId = "t";
    const target = { sessionId: threadId, cwd: "D:/repo" };
    try {
      await activate(h);
      h.notify("turn/started", { threadId, turn: { id: turnId, startedAt: 1 } });
      h.notify("item/started", { threadId, turnId, item: agent("answer", "") });
      await vi.advanceTimersByTimeAsync(100);
      h.events.length = 0;
      const pending = h.runtime.readTranscript(target, 10);
      h.resolveNext({ thread: { id: threadId, cwd: target.cwd } });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.historyReads).toHaveBeenCalledTimes(1);
      if (change === "commit") h.notify("item/completed", { threadId, turnId, item: agent("answer", "done") });
      h.notify("item/agentMessage/delta", { threadId, turnId, itemId: change === "commit" ? "next" : "answer", delta: "x" });
      await vi.advanceTimersByTimeAsync(100);
      expect(h.events.filter(e => e.type === "session.patch")).toHaveLength(1);
      if (change === "revert") h.notify("thread/reverted", { threadId });
      h.resolveNext({ data: [
        { id: turnId, status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "current" }] }] },
        { id: "prev", status: "completed", items: [agent("prev-answer", "previous")] },
      ] });
      expect(await pending).toMatchObject(change === "delta" ? {
        availability: "verified", messages: [{ role: "assistant", text: "previous" }, { role: "user", text: "current" }],
      } : { availability: "unavailable", messages: [] });
    } finally {
      h.server.onExit?.(0);
      vi.useRealTimers();
    }
  });

  it("coalesces burst live updates and flushes the exact source version before sync", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ sourceCoalesceMs: 100 });
    try {
      await activate(h);
      await vi.advanceTimersByTimeAsync(100);
      h.events.length = 0;
      h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
      for (let index = 0; index < 300; index++) h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "answer", delta: "x" });
      expect(h.events.filter(event => event.type === "session.patch")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      const patches = () => h.events.filter(event => event.type === "session.patch");
      expect(patches()).toHaveLength(1);
      expect(patches()[0]?.live.messages[0]?.message.content).toEqual([{ type: "text", text: "x".repeat(300) }]);
      const seq = patches()[0]!.seq;
      h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "answer", delta: "tail" });
      const snapshot = syncHistory(h);
      expect(patches()).toHaveLength(2);
      expect(snapshot).toMatchObject({ source: { seq: seq + 1 }, live: { messages: [expect.objectContaining({ message: expect.objectContaining({ content: [{ type: "text", text: "x".repeat(300) + "tail" }] }) })] } });
      expect(patches()[1]).toMatchObject({ baseSeq: seq, seq: seq + 1 });
      await vi.advanceTimersByTimeAsync(100);
      expect(patches()).toHaveLength(2);
    } finally {
      h.server.onExit?.(0);
      vi.useRealTimers();
    }
  });

  // FT-G12-PAYLOAD-02/04: Codex uses the same live and entry projection for patches and recovery,
  // budgets the display copy too, and retains the original for explicit detail reads.
  it("keeps long live and committed replies bounded without changing their source epoch", async () => {
    const h = makeHarness();
    try {
      await activate(h);
      h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
      const text = "答案🙂".repeat(15_000);
      h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "answer", delta: text });
      const livePatch = h.events.filter(event => event.type === "session.patch").at(-1)!;
      expect(syncHistory(h)!.live).toEqual(livePatch.live);
      h.notify("item/completed", { threadId: "th-1", turnId: "t", item: agent("answer", text) });
      const patch = h.events.filter(event => event.type === "session.patch").at(-1)!;
      const snapshot = syncHistory(h)!;
      expect(patch.source.epoch).toBe(livePatch.source.epoch);
      expect(patch.entries).toEqual(snapshot.entries);
      expect(patch.display).toEqual(snapshot.display);
      for (const event of [livePatch, patch, snapshot]) {
        expect(RuntimeEventSchema.safeParse(event).success).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(event)) + SESSION_SYNC_WRAPPER_BYTES).toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
      }
      const original = await h.runtime.readSessionEntry("codex:th-1", snapshot.sessionId, "answer");
      expect(original?.data.message).toMatchObject({ content: [{ type: "text", text }] });
      expect(await h.runtime.readSessionEntry("codex:th-1", "wrong-session", "answer")).toBeUndefined();
    } finally { h.server.onExit?.(0); }
  });

  // FT-G12-LIVE-01: a phone sync re-reads an active turn while finished rows wait behind a
  // running command. Rows the Host already saw finish keep their observed content, and activity
  // rows that never become Entries do not hold order; otherwise the rest of the turn piles up in
  // live and short replies are cut to the live text target.
  it.each(["listed", "unpersisted"])("keeps queued rows committable across an active native re-read (%s command)", async variant => {
    const h = makeHarness();
    try {
      await activate(h);
      h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
      const command = { id: "cmd", type: "commandExecution", command: "xcodebuild test", cwd: "D:/repo", status: "inProgress" };
      const short = "审查".repeat(45);
      const queued = [{ id: "r1", type: "reasoning", summary: ["**检查**"] }, { id: "a1", type: "agentMessage", text: short },
        { id: "sub", type: "subAgentActivity", kind: "interacted", agentThreadId: "child", agentPath: "/root/review" }];
      h.notify("item/started", { threadId: "th-1", turnId: "t", item: command });
      for (const item of queued) h.notify("item/completed", { threadId: "th-1", turnId: "t", item });
      h.runtime.announce("th-1");
      await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
      const before = h.events.length;
      // The read lags the observed completion: the reply is shorter and carries no completion time.
      const read = queued.map(item => item.id === "a1" ? { ...item, text: short.slice(0, 6) } : item);
      h.resolveNext({ data: [{ id: "t", status: "inProgress", items: variant === "listed" ? [command, ...read] : read }] });
      await vi.waitFor(() => expect(h.events.slice(before).some(event => event.type === "session.patch" && event.source.ready)).toBe(true));
      const completed = { ...command, status: "completed", exitCode: 0 };
      h.notify("item/completed", { threadId: "th-1", turnId: "t", item: completed });
      const later = Array.from({ length: 20 }, (_, index) => [
        { id: `r${index + 2}`, type: "reasoning", summary: ["**检查布局**"] }, { id: `a${index + 2}`, type: "agentMessage", text: short }]).flat();
      for (const item of later) h.notify("item/completed", { threadId: "th-1", turnId: "t", item });
      const live = h.events.filter(event => event.type === "session.patch").at(-1)!.live;
      expect(live.messages).toEqual([]);
      const reasoningIds = h.events.flatMap(event => event.type === "message.finished" && event.message.content[0]?.type === "thinking"
        ? [event.message.messageId] : []);
      expect(reasoningIds).toHaveLength(21);
      const ids = ["a1", ...later.filter(item => item.type === "agentMessage").map(item => item.id), ...reasoningIds];
      for (const id of ids) expect(await h.runtime.readSessionEntry("codex:th-1", "th-1", id)).toBeDefined();
      expect((await h.runtime.readSessionEntry("codex:th-1", "th-1", "a1"))?.data.message).toMatchObject({ content: [{ type: "text", text: short }] });
      if (variant === "unpersisted") return;
      const entries = async (target: ReturnType<typeof makeHarness>) =>
        Promise.all(["cmd", "cmd:result", ...ids].map(id => target.runtime.readSessionEntry("codex:th-1", "th-1", id)));
      const replay = makeHarness({ initialTurns: [{ id: "t", status: "completed", items: [completed, ...queued, ...later] }] });
      try {
        await activate(replay);
        expect(await entries(h)).toEqual(await entries(replay));
      } finally { replay.server.onExit?.(0); }
    } finally { h.server.onExit?.(0); }
  });

  // FT-G12-LIVE-01: first attachment to a turn already running (Host restart, desktop reload).
  // Recorded native completion times commit finished rows; an unrecorded reply stays live-owned.
  it("commits recorded native completions when first attaching to a running turn", async () => {
    const short = "审查".repeat(45);
    const done = (item: Record<string, unknown>, at: number) => ({ ...item, startedAtMs: at, completedAtMs: at });
    const items = [done({ id: "u", type: "userMessage", content: [{ type: "text", text: "go" }] }, 1),
      done({ id: "a1", type: "agentMessage", text: short }, 2), done({ id: "r1", type: "reasoning", summary: ["**检查**"] }, 3),
      done({ id: "cmd", type: "commandExecution", command: "ls", cwd: "D:/repo", status: "completed", exitCode: 0 }, 4),
      done({ id: "sub", type: "subAgentActivity", kind: "interacted", agentThreadId: "child", agentPath: "/root/review" }, 5),
      done({ id: "a2", type: "agentMessage", text: short }, 6), { id: "streaming", type: "agentMessage", text: "部分", startedAtMs: 7, completedAtMs: null }];
    const h = makeHarness({ initialTurns: [{ id: "t", status: "inProgress", items }] });
    try {
      await activate(h);
      const live = () => h.events.filter(event => event.type === "session.patch").at(-1)!.live;
      const snapshot = syncHistory(h)!;
      expect(snapshot.live!.messages.map(item => [item.message.messageId, item.finished])).toEqual([["streaming", false]]);
      expect(snapshot.display?.entries.map(entry => entry.message?.content)).toContainEqual([{ type: "thinking", text: "**检查**" }]);
      for (const id of ["a1", "cmd", "a2"]) expect(await h.runtime.readSessionEntry("codex:th-1", "th-1", id)).toBeDefined();
      h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "streaming", type: "agentMessage", text: short } });
      for (let index = 0; index < 20; index++) {
        h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: `r${index + 2}`, type: "reasoning", summary: ["**检查布局**"] } });
        h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: `a${index + 3}`, type: "agentMessage", text: short } });
      }
      expect(live().messages).toEqual([]);
      const lastReasoningId = h.events.flatMap(event => event.type === "message.finished" && event.message.content[0]?.type === "thinking"
        ? [event.message.messageId] : []).at(-1);
      expect(lastReasoningId).toBeDefined();
      for (const id of ["streaming", lastReasoningId!, "a22"]) expect(await h.runtime.readSessionEntry("codex:th-1", "th-1", id)).toBeDefined();
    } finally { h.server.onExit?.(0); }
  });

  it("ADR-0049: a coalesced user item reaches the phone as a canonical Entry that declares its client id", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ sourceCoalesceMs: 100 });
    try {
      await activate(h);
      await vi.advanceTimersByTimeAsync(100);
      h.events.length = 0;
      const user = { id: "item-user", type: "userMessage", clientId: "phone-1", content: [{ type: "text", text: "同一条消息" }] };
      h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
      h.notify("item/started", { threadId: "th-1", turnId: "t", item: user });
      h.notify("item/completed", { threadId: "th-1", turnId: "t", item: user });
      await vi.advanceTimersByTimeAsync(100);
      // started/completed share one window: the live row never reaches the phone, only the Entry does.
      const patches = h.events.filter(event => event.type === "session.patch");
      expect(patches).toHaveLength(1);
      expect(patches[0]?.live.messages).toEqual([]);
      expect(patches[0]?.entries).toMatchObject([{ entryId: "item-user", data: { message: { messageId: "item-user", clientMessageId: "phone-1" } } }]);
      expect(patches[0]?.display?.entries).toMatchObject([{ entryId: "item-user", message: { messageId: "item-user", clientMessageId: "phone-1" } }]);
      // A completion replayed for the committed item must not look like a rewrite of that Entry.
      h.notify("item/completed", { threadId: "th-1", turnId: "t", item: user });
      expect(nativeReads(h)).toHaveLength(0);
    } finally {
      h.server.onExit?.(0);
      vi.useRealTimers();
    }
  });

  it("ADR-0049: a replayed history keeps the declared client id from thread/read and rollout items", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t", status: "completed", items: [
      { id: "item-user", type: "userMessage", clientId: "phone-1", content: [{ type: "text", text: "同一条消息" }] },
      agent("answer"),
    ] }]);
    expect(syncHistory(h)).toMatchObject({ entries: [
      { entryId: "item-user", data: { message: { messageId: "item-user", clientMessageId: "phone-1" } } },
      { entryId: "answer", data: { message: expect.not.objectContaining({ clientMessageId: expect.anything() }) } },
    ] });

    // The legacy rollout fallback reads the same item as written to disk (`UserMessage` / `client_id`).
    const rollout = makeHarness({ initialTurns: [{ id: "t", items: [] }] });
    const path = join(rollout.rolloutRoot, "rollout-th-1.jsonl");
    writeFileSync(path, [
      JSON.stringify({ type: "session_meta", payload: { id: "th-1" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "t", item: {
        type: "UserMessage", id: "item-user", client_id: "phone-2", content: [{ type: "text", text: "落盘格式", text_elements: [] }],
      } } }),
    ].join("\n"));
    const activating = rollout.runtime.activate({ type: "resume", sessionId: "th-1" });
    rollout.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [], path } });
    await activating;
    expect(syncHistory(rollout)).toMatchObject({ entries: [{ entryId: "item-user", data: { message: { messageId: "item-user", clientMessageId: "phone-2" } } }] });
  });

  const agent = (id: string, text = id) => ({ id, type: "agentMessage", text });
  const tool = (id: string, status?: string) => ({ id, type: "commandExecution", command: "dir", ...(status === undefined ? {} : { status }) });
  const resume = async (h: ReturnType<typeof makeHarness>, turns: unknown[]) => {
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns } });
    await activating;
  };
  const nativeReads = (h: ReturnType<typeof makeHarness>) => h.historyReads.mock.calls;

  const notices = (h: ReturnType<typeof makeHarness>) => h.events.filter(e => e.type === "notification.source").at(-1)?.notifications ?? [];
  it("replays complete delivery and explicit retry/compaction facts during reconciliation", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
    h.runtime.handleCommand({ type: "user_message", text: "later", messageId: "queued", delivery: "followUp" }, "queued-command", "th-1");
    h.notify("error", { threadId: "th-1", turnId: "t", willRetry: true, error: { message: "network error" } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    // The native compaction item is progress for the same retrying turn, so the retry is confirmed recovered.
    expect(h.events.filter(event => event.type === "execution.activity").at(-1)).toMatchObject({
      retry: { phase: "idle" }, compaction: { phase: "running", turnId: "t" },
    });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { id: "compact", type: "contextCompaction" } });
    expect(h.events.filter(event => event.type === "execution.activity").at(-1)?.compaction).toEqual({ phase: "idle", turnId: "t" });
    expect(h.events.filter(event => event.type === "execution.activity").some(event => typeof event.retry === "object" && event.retry.phase === "running")).toBe(true);
    h.runtime.announce("th-1");
    expect(h.events.filter(event => event.type === "delivery.snapshot").at(-1)).toEqual({
      type: "delivery.snapshot", complete: true, items: [{ queueId: "queued", text: "later", delivery: "followUp", state: "accepted" }],
    });
    expect(h.events.filter(event => event.type === "execution.activity").at(-1)?.compaction).toEqual({ phase: "idle", turnId: "t" });
  });

  it("ordinary native idle does not clear an active retry fact", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
    h.notify("error", { threadId: "th-1", turnId: "t", willRetry: true, error: { message: "retry pending" } });
    h.notify("thread/status/changed", { threadId: "th-1", status: { type: "idle" } });
    expect(h.events.filter(event => event.type === "execution.activity").at(-1)?.retry).toEqual({ phase: "running", turnId: "t" });
  });
  it("keeps independent retry and sandbox conditions and resolves only their owners", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
    h.notify("error", { threadId: "th-1", turnId: "t", willRetry: true, error: { message: "Reconnecting... 1/5" } });
    h.notify("windowsSandbox/setupCompleted", { success: false, error: "sandbox unavailable" });
    expect(notices(h).map(n => n.code)).toEqual(["codex.turn.retry", "codex.sandbox"]);
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "old", itemId: "old", delta: "late" });
    expect(notices(h)).toHaveLength(2);
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "answer", delta: "recovered" });
    expect(notices(h).map(n => n.code)).toEqual(["codex.sandbox"]);
    h.notify("windowsSandbox/setupCompleted", { success: true });
    expect(notices(h)).toEqual([]);
  });
  it("atomically replaces retry with terminal failure even when the text is identical", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
    for (const willRetry of [true, false]) {
      h.notify("error", { threadId: "th-1", turnId: "t", willRetry, error: { message: "network error" } });
      expect(notices(h)).toMatchObject([{ code: willRetry ? "codex.turn.retry" : "codex.turn.failed", scope: { turnId: "t" }, lifecycle: willRetry ? "condition" : "outcome" }]);
      expect(notices(h)).toHaveLength(1);
    }
    h.notify("item/reasoning/summaryTextDelta", { threadId: "th-1", turnId: "t", itemId: "r", delta: "thinking" });
    expect(notices(h)[0]?.code).toBe("codex.turn.failed");
    h.notify("turn/started", { threadId: "th-1", turn: { id: "next", startedAt: 2 } });
    expect(notices(h)).toEqual([]);
  });
  it("recovers a missed turn settlement through native reconciliation", async () => {
    for (const status of ["completed", "failed"]) {
      const h = makeHarness(); await activate(h);
      h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1 } });
      h.notify("error", { threadId: "th-1", turnId: "t", willRetry: true, error: { message: "Reconnecting..." } });
      h.runtime.announce("th-1");
      await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
      h.resolveNext({ data: [{ id: "t", status, error: status === "failed" ? { message: "provider unavailable" } : null, items: [] }] });
      await vi.waitFor(() => expect(notices(h).map(n => n.code)).toEqual(status === "failed" ? ["codex.turn.failed"] : []));
    }
  });

  it("publishes tool commit and removal from live as one source version", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/started", { threadId: "th-1", item: tool("tool") });
    h.events.length = 0;
    h.notify("item/completed", { threadId: "th-1", item: tool("tool", "completed") });
    const patches = h.events.filter(event => event.type === "session.patch");
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      head: { leafId: "tool:result" }, live: { messages: [], tools: [] },
    });
    expect(patches[0]?.entries?.map(entry => entry.entryId)).toEqual(["tool", "tool:result"]);
    expect(patches[0]?.entries?.[1]?.parentId).toBe("tool");
    expect(syncHistory(h)?.entries.map(entry => entry.entryId)).toEqual(["tool", "tool:result"]);
  });

  it("removes every newly canonical live item when an earlier item unblocks ordered commit", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/started", { threadId: "th-1", item: agent("a", "partial") });
    h.notify("item/started", { threadId: "th-1", item: tool("b") });
    h.notify("item/completed", { threadId: "th-1", item: tool("b", "completed") });
    expect(syncHistory(h)).toMatchObject({
      entries: [], live: { messages: [expect.objectContaining({ message: expect.objectContaining({ messageId: "a" }) })],
        tools: [], toolInventory: { totalCount: 1 } },
    });
    expect(h.events.filter(event => event.type === "session.tools.produced").at(-1)).toMatchObject({ page: { tools: [
      { tool: { toolCallId: "b" }, phase: "finished" },
    ] } });
    h.events.length = 0;
    h.notify("item/completed", { threadId: "th-1", item: agent("a", "final") });
    const patches = h.events.filter(event => event.type === "session.patch");
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ head: { leafId: "b:result" }, live: { messages: [], tools: [] } });
    expect(patches[0]?.entries?.map(entry => entry.entryId)).toEqual(["a", "b", "b:result"]);
    expect(syncHistory(h)?.entries.map(entry => entry.entryId)).toEqual(["a", "b", "b:result"]);
  });

  it("sends each committed node once and keeps output updates free of canonical payloads", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/started", { threadId: "th-1", item: tool("a") });
    h.notify("item/completed", { threadId: "th-1", item: tool("a", "completed") });
    h.notify("item/started", { threadId: "th-1", item: tool("b") });
    h.events.length = 0;
    h.notify("item/commandExecution/outputDelta", { threadId: "th-1", itemId: "b", delta: "output" });
    expect(h.events.filter(event => event.type === "session.patch").at(-1)?.entries).toBeUndefined();
    h.notify("item/completed", { threadId: "th-1", item: tool("b", "completed") });
    const committed = h.events.filter(event => event.type === "session.patch").at(-1);
    expect(committed?.entries?.map(entry => entry.entryId)).toEqual(["b", "b:result"]);
    expect(committed?.entries?.[0]?.parentId).toBe("a:result");
  });

  // ADR-0045：原生输出不进入公共 canonical/display/线路载荷。
  it("projects oversized tool output into bounded canonical summaries", async () => {
    const h = makeHarness();
    await activate(h);
    const output = "x".repeat(SESSION_SYNC_PAGE_BYTES + 1024);
    h.notify("item/started", { threadId: "th-1", item: tool("large") });
    h.notify("item/completed", { threadId: "th-1", item: { ...tool("large", "completed"), output } });
    const committed = h.events.filter(event => event.type === "session.patch").at(-1);
    expect(committed).toMatchObject({ head: { leafId: "large:result" } });
    expect(committed?.entries).toHaveLength(2);
    const snapshot = syncHistory(h);
    const wire = JSON.stringify(snapshot?.entries);
    expect(wire).not.toContain(output);
    expect(wire).toContain("toolSummary");
    expect(wire.length).toBeLessThan(16 * 1024);
    expect(snapshot?.entries.map(entry => entry.entryId)).toContain("large:result");
  });

  it("preserves running items with unknown native completion and marks unknown turn time", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "running", status: "inProgress", items: [agent("a", "partial"), tool("b")] }]);
    expect(syncHistory(h)).toMatchObject({
      entries: [], source: { ready: true },
      checkpoint: { head: { leafId: null }, inventoryComplete: false },
      live: { complete: false, turn: null,
        messages: expect.arrayContaining([expect.objectContaining({ message: expect.objectContaining({ messageId: "a" }), finished: false, contentComplete: false })]),
        tools: [], toolInventory: { totalCount: 1 } },
    });
  });

  it("keeps finished items awaiting an active prefix recoverable after native replay", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "running", status: "inProgress", startedAt: 1_800_000_000,
      items: [agent("a", "partial"), tool("b", "completed")] }]);
    expect(syncHistory(h)).toMatchObject({
      entries: [], live: { complete: true,
        messages: [expect.objectContaining({ message: expect.objectContaining({ messageId: "a" }) })],
        tools: [], toolInventory: { totalCount: 1 } },
    });
  });

  it("keeps a finished tool recoverable when turn completion arrives before an earlier item commit", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1_800_000_000 } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: agent("a", "partial") });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: tool("b") });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: tool("b", "completed") });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "t" } });
    expect(syncHistory(h)).toMatchObject({ entries: [], live: { turn: { turnId: "t", outcome: "unknown" },
      tools: [], toolInventory: { totalCount: 1 } } });
  });

  it("skips repeated full reads of an unchanged rollout, then repairs a silent revert", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = makeHarness();
    try {
      h.runtime.markStarted();
      const path = join(h.rolloutRoot, "rollout.jsonl");
      writeFileSync(path, "original");
      const first = { id: "t1", status: "completed", items: [agent("a")] };
      const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
      h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", path, turns: [first, { id: "t2", status: "completed", items: [agent("b")] }] } });
      await activating;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(h.historyReads).not.toHaveBeenCalled();
      writeFileSync(path, "changed on disk");
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledOnce());
      h.resolveNext({ data: [first] });
      await vi.waitFor(() => expect(syncHistory(h)?.cursor.leafId).toBe("a"));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.historyReads).toHaveBeenCalledOnce();
    } finally { await h.runtime.stop(); vi.useRealTimers(); }
  });

  it.each([{ data: [{ id: "first" }] }, { data: null }])("recovers a missed first turn after an empty no-file probe: %j", async page => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const h = makeHarness();
      h.runtime.markStarted();
      await resume(h, []);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(nativeReads(h)[0]?.[1]).toMatchObject({ itemsView: "notLoaded", sortDirection: "desc", limit: 1 });
      h.rejectNext(new Error("thread th-1 is not materialized yet; thread/turns/list is unavailable before first user message（code=-32600）"));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(nativeReads(h)[1]?.[1]).toMatchObject({ itemsView: "notLoaded" });
      h.resolveNext(page);
      await vi.waitFor(() => expect(nativeReads(h)[2]?.[1]).toMatchObject({ itemsView: "full" }));
      h.resolveNext({ data: [{ id: "first", status: "completed", items: [agent("a")] }] });
      await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
        .toMatchObject({ head: { leafId: "a" }, source: { ready: true } }));
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("repairs a silent native revert without a local rollout through the 15 second native check", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const h = makeHarness();
      h.runtime.markStarted();
      const first = { id: "t1", status: "completed", items: [agent("a")] };
      await resume(h, [first, { id: "t2", status: "completed", items: [agent("b")] }]);
      const epoch = syncHistory(h)?.source?.epoch;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(nativeReads(h)).toHaveLength(1);
      expect(nativeReads(h)[0]?.[1]).toMatchObject({ itemsView: "notLoaded", sortDirection: "desc", limit: 1 });
      h.resolveNext({ data: [{ id: "t2" }] });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(nativeReads(h)).toHaveLength(2);
      h.resolveNext({ data: [{ id: "t1" }] });
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(3));
      expect(nativeReads(h)[2]?.[1]).toMatchObject({ itemsView: "full", sortDirection: "asc" });
      h.resolveNext({ data: [first] });
      await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
        .toMatchObject({ head: { leafId: "a" }, source: { ready: true } }));
      expect(syncHistory(h)?.source?.epoch).not.toBe(epoch);
      expect(syncHistory(h)?.entries.map(entry => entry.entryId)).toEqual(["a"]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("recovers missing final completion and idle even when no later notification arrives", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1_800_000_000 } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: agent("a", "") });
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: "prefix" });
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [agent("a", "prefix and final")] }] });
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
      .toMatchObject({ source: { ready: true }, head: { leafId: "a" }, live: { turn: null, messages: [], tools: [] } }));
    expect(syncHistory(h)).toMatchObject({ entries: [{ data: { message: { content: [{ type: "text", text: "prefix and final" }] } } }] });
    expect(h.events.filter(event => event.type === "runtime.status").at(-1)).toMatchObject({ status: "idle" });
  });

  it("detects a silent revert to the same native history that existed before later notifications", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: agent("a") });
    expect(syncHistory(h)?.cursor.leafId).toBe("a");
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [] });
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
      .toMatchObject({ source: { ready: true }, head: { leafId: null } }));
    expect(syncHistory(h)?.entries).toEqual([]);
  });

  it("repairs stale parents after a missed revert and retires the old source epoch", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t1", status: "completed", items: [agent("a")] },
      { id: "t2", status: "completed", items: [agent("b"), agent("r")] }]);
    const before = syncHistory(h);
    // Native edit removed B/R but its revert notification was not delivered to this adapter.
    h.notify("item/completed", { threadId: "th-1", turnId: "t3", item: agent("c") });
    expect(syncHistory(h)?.entries.at(-1)).toMatchObject({ entryId: "c", parentId: "r" });
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [{ id: "t1", status: "completed", items: [agent("a")] },
      { id: "t3", status: "completed", items: [agent("c"), agent("d")] }] });
    await vi.waitFor(() => expect(syncHistory(h)?.entries.map(entry => [entry.entryId, entry.parentId]))
      .toEqual([["a", null], ["c", "a"], ["d", "c"]]));
    const after = syncHistory(h);
    expect(after?.source?.epoch).not.toBe(before?.source?.epoch);
    expect(after?.source?.ready).toBe(true);
    h.notify("item/completed", { threadId: "th-1", turnId: "t2", item: agent("r") });
    expect(syncHistory(h)?.entries).toEqual(after?.entries);
  });

  it("keeps the source epoch during a verified native append", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t1", status: "completed", items: [agent("a")] }]);
    const before = syncHistory(h);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [{ id: "t1", status: "completed", items: [agent("a")] },
      { id: "t2", status: "completed", items: [agent("b")] }] });
    await vi.waitFor(() => expect(syncHistory(h)?.cursor.leafId).toBe("b"));
    expect(syncHistory(h)?.source?.epoch).toBe(before?.source?.epoch);
  });

  // CODEX-SOURCE-01: a busy Desktop turn can overflow the buffer during the periodic
  // native read. Rereading an append must not spend a history epoch on the lost hints.
  it("keeps the Desktop source epoch when an overflowing native read resolves to an append", async () => {
    const first = { id: "t1", status: "completed", items: [agent("a")] };
    const h = makeHarness({ desktop: true, initialTurns: [first] });
    await activate(h);
    const preview = () => {
      const start = h.events.length;
      h.runtime.handleCommand({ type: "session.sync", range: "preview", syncId: "probe", sessionId: "codex-desktop:th-1" }, undefined, "th-1");
      return h.events.slice(start).find(event => event.type === "session.snapshot");
    };
    try {
      const baseline = preview();
      expect(baseline).toMatchObject({ source: { ready: true }, cursor: { leafId: "a" } });
      h.runtime.announce("th-1");
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
      h.notify("item/commandExecution/outputDelta", { threadId: "th-1", turnId: "t2", itemId: "cmd", delta: "x".repeat(512 * 1024) });
      h.resolveNext({ data: [first] });
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
      h.resolveNext({ data: [first, { id: "t2", status: "completed", items: [agent("b")] }] });
      await vi.waitFor(() => expect(preview()).toMatchObject({ source: { epoch: baseline?.source?.epoch, ready: true }, cursor: { leafId: "b" } }));
      expect(h.events.filter(event => event.type === "session.patch").map(event => event.source.epoch))
        .toEqual([baseline?.source?.epoch]);
    } finally { h.server.onExit?.(0); }
  });

  // CODEX-SOURCE-03: a true native order correction may retire the capture, but losing
  // temporary output must not change either canonical tool row on an identical reread.
  it("does not rotate the Desktop epoch again when identical native turns reproject captured tool output", async () => {
    const h = makeHarness({ desktop: true });
    const store = await ToolContentStore.create({ directory: join(h.rolloutRoot, "tool-content"), producerId: "desktop-test" });
    const route = { threadId: "th-1", turnId: "t" };
    const sessionId = "codex-desktop:th-1";
    const started = tool("cmd", "inProgress"), finished = { ...started, status: "completed", exitCode: 0 };
    const turns = [{ id: "t", status: "completed", items: [agent("answer"), finished] }];
    const preview = () => syncHistory(h, { sessionId });
    const read: ToolContentReadRequest = { type: "session.tool.content.read", requestId: "captured-output", viewerId: "viewer",
      runtimeId: sessionId, locator: { projectionVersion: 1, tool: { agent: { hostId: "local", agentKind: "codexDesktop", sessionId },
        toolCallId: "cmd" }, part: "output" }, read: null, offset: 0, maxBytes: 16384 };
    try {
      h.runtime.setToolContentStore(store, "local");
      await activate(h);
      h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId, startedAt: 1 } });
      h.notify("item/started", { ...route, item: started });
      h.notify("item/commandExecution/outputDelta", { ...route, itemId: started.id, delta: "captured output" });
      h.notify("item/completed", { ...route, item: finished });
      h.notify("item/completed", { ...route, item: agent("answer") });
      h.notify("turn/completed", { threadId: route.threadId, turn: { id: route.turnId, status: "completed" } });
      const before = preview()!;
      expect(before.entries.map(entry => entry.entryId)).toEqual(["cmd", "cmd:result", "answer"]);
      expect(before.entries[1]?.data.message).toMatchObject({ toolSummary: { contents: expect.arrayContaining([
        expect.objectContaining({ part: "output", readCapability: "range" }),
      ]) } });
      const captured = await h.runtime.toolContents.read("device", read);
      expect(captured.text).toBe("captured output");

      h.runtime.announce(route.threadId);
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
      h.resolveNext({ data: turns });
      await vi.waitFor(() => expect(preview()?.cursor.leafId).toBe("cmd:result"));
      const corrected = preview()!;
      expect(corrected.source?.epoch).not.toBe(before.source?.epoch);
      expect(corrected.entries.map(entry => [entry.entryId, entry.parentId])).toEqual([
        ["answer", null], ["cmd", "answer"], ["cmd:result", "cmd"],
      ]);

      // The completion retransmission must force a fresh projection, even though
      // neither the native payload nor canonical content has changed.
      h.notify("item/completed", { ...route, item: agent("answer") });
      h.runtime.announce(route.threadId);
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
      const patchStart = h.events.length;
      h.resolveNext({ data: turns });
      await vi.waitFor(() => expect(h.events.slice(patchStart).some(event => event.type === "session.patch" && event.source.ready)).toBe(true));
      const replayed = preview()!;
      expect(replayed.entries).toEqual(corrected.entries);
      expect(replayed.source?.epoch).toBe(corrected.source?.epoch);
      expect(h.events.slice(patchStart).filter(event => event.type === "session.patch").every(event => event.source.ready)).toBe(true);

      // A read pinned to the retired capture cannot leak old output into the new epoch.
      await expect(h.runtime.toolContents.read("device", { ...read, requestId: "old-output", read: captured.read })).rejects
        .toMatchObject({ reason: "content_version_invalid" });
      const retained = await h.runtime.toolContents.read("device", { ...read, requestId: "retained-output" });
      expect(retained.text).toBe("captured output");
      expect(nativeReads(h)).toHaveLength(2);
    } finally {
      await h.runtime.stop();
      await store.dispose();
    }
  });

  // CODEX-SOURCE-05: an active native read omitting a completed tail is not a revert.
  it("keeps a completed tail when the same running turn has not persisted it yet", async () => {
    const h = makeHarness({ desktop: true });
    const sessionId = "codex-desktop:th-1", route = { threadId: "th-1", turnId: "t" };
    try {
      await activate(h);
      const user = { id: "user", type: "userMessage", content: [{ type: "text", text: "question" }] };
      h.notify("turn/started", { threadId: route.threadId, turn: { id: route.turnId, startedAt: 1 } });
      for (const item of [user, agent("answer")]) h.notify("item/completed", { ...route, item });
      const before = syncHistory(h, { sessionId })!;
      expect(before.cursor.leafId).toBe("answer");

      h.runtime.announce(route.threadId);
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
      h.notify("item/completed", { ...route, item: agent("next") });
      h.resolveNext({ data: [{ id: route.turnId, status: "inProgress", items: [user] }] });
      await vi.waitFor(() => expect(syncHistory(h, { sessionId })?.cursor.leafId).toBe("next"));
      const after = syncHistory(h, { sessionId })!;
      expect(after.source?.epoch).toBe(before.source?.epoch);
      expect(after.entries.map(({ entryId, parentId }) => [entryId, parentId])).toEqual([
        ["user", null], ["answer", "user"], ["next", "answer"],
      ]);
    } finally { await h.runtime.stop(); }
  });

  it("rereads a buffered completed item that differs from the overlapping native read", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t", status: "completed", items: [agent("a", "original")] }]);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: agent("a", "changed") });
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [agent("a", "original")] }] });
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [agent("a", "native")] }] });
    await vi.waitFor(() => expect(syncHistory(h)?.entries[0]?.data.message)
      .toMatchObject({ content: [{ text: "native" }] }));
    expect(syncHistory(h)?.source?.ready).toBe(true);
  });

  it("rejects duplicate IDs in a native batch instead of starting recursive recovery", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t", status: "completed", items: [agent("a")] }]);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [agent("a"), agent("a", "changed")] }] });
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
      .toMatchObject({ source: { ready: false } }));
    expect(syncHistory(h)).toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ error: "codex_native_history_invalid" });
    expect(nativeReads(h)).toHaveLength(1);
  });

  it("keeps legacy retained entries unknown when native full history cannot hydrate their items", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t", status: "completed", items: [agent("a")] }]);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [{ id: "t", status: "completed", items: [] }] });
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
      .toMatchObject({ source: { ready: false }, head: { leafId: null }, headCompleteness: "unknown" }));
    expect(syncHistory(h, { range: "history" })?.entries.map(entry => entry.entryId)).toEqual(["a"]);
  });

  it("retains the observed prefix through native checks and distinguishes a late delta", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1_800_000_000 } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: agent("a", "") });
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: "observed" });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: tool("tool") });
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [{ id: "t", status: "inProgress", items: [agent("a", ""), tool("tool")] }] });
    await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({
      entries: [], live: { complete: true, turn: { turnId: "t", startedAt: 1_800_000_000_000 },
        messages: expect.arrayContaining([expect.objectContaining({ contentComplete: true, message: expect.objectContaining({ content: [{ type: "text", text: "observed" }] }) })]) },
    }));
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: " suffix" });
    await vi.waitFor(() => expect(syncHistory(h)?.live?.messages.find(message => message.message.messageId === "a"))
      .toMatchObject({ contentComplete: true, message: { content: [{ type: "text", text: "observed suffix" }] } }));
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "late", delta: "suffix" });
    await vi.waitFor(() => expect(syncHistory(h)?.live?.messages.find(message => message.message.messageId === "late")?.contentComplete).toBe(false));
  });

  // CODEX-LIVE-01: a running native turn can omit the agent item until its text is persisted. Polling that
  // view must neither erase the visible prefix nor retire the id and discard later deltas.
  it.each([false, true].flatMap(started => ["notification", "native", "revert"].map(completion => ({ started, completion }))))(
    "keeps streaming when a same-turn native check omits the active agent item (started=$started, completion=$completion)", async ({ started, completion }) => {
    const h = makeHarness();
    await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1_800_000_000 } });
    if (started) h.notify("item/started", { threadId: "th-1", turnId: "t", item: agent("a", "") });
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: "observed" });
    const baseline = syncHistory(h)!;
    const before = h.events.length;
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    // A delta that arrives during the read must append to the retained prefix as well.
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: " buffered" });
    h.resolveNext({ data: [{ id: "t", status: "inProgress", startedAt: 1_800_000_000, items: [] }] });
    await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({
      source: { epoch: baseline.source!.epoch, ready: true },
      live: { complete: true, turn: { turnId: "t" }, messages: [expect.objectContaining({
        message: expect.objectContaining({ messageId: "a", content: [{ type: "text", text: "observed buffered" }] }),
      })] },
    }));
    expect(h.events.slice(before).filter(event => event.type === "session.patch").every(event =>
      event.source.ready && event.live.messages.some(item => item.message.messageId === "a"),
    )).toBe(true);
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: " suffix" });
    expect(syncHistory(h)?.live?.messages[0]?.message.content).toEqual([{ type: "text", text: "observed buffered suffix" }]);
    if (completion === "notification") {
      h.notify("item/completed", { threadId: "th-1", turnId: "t", item: agent("a", "observed buffered suffix") });
    } else {
      if (completion === "revert") h.notify("thread/reverted", { threadId: "th-1" });
      else h.runtime.announce("th-1");
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
      h.resolveNext({ data: completion === "revert" ? [] : [{
        id: "t", status: "completed", items: [agent("a", "observed buffered suffix")],
      }] });
      await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({
        source: { ready: true }, live: { turn: null, messages: [] },
      }));
    }
    const final = syncHistory(h)!;
    expect(final.entries.map(entry => entry.entryId)).toEqual(completion === "revert" ? [] : ["a"]);
    expect(final.live?.messages).toEqual([]);
    // Both a committed item and an explicitly removed turn reject delayed streaming bytes.
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: " stale" });
    expect(syncHistory(h)?.live?.messages).toEqual([]);
  });

  // Opening the same running session hydrates through a separate read path.
  it("retains the streaming prefix when resuming the same running turn from lagging native history", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t", startedAt: 1_800_000_000 } });
    h.notify("item/started", { threadId: "th-1", turnId: "t", item: agent("a", "") });
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: "prefix" });
    const baseline = syncHistory(h)!;
    const resuming = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [{ id: "t", status: "inProgress", items: [] }] } });
    await resuming;
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "t", itemId: "a", delta: " suffix" });
    expect(syncHistory(h)).toMatchObject({
      source: { epoch: baseline.source!.epoch, ready: true },
      live: { messages: [expect.objectContaining({
        message: expect.objectContaining({ messageId: "a", content: [{ type: "text", text: "prefix suffix" }] }),
      })] },
    });
  });

  it("merges overdue previews and reconnect reads while history pages remain cache reads", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t", status: "completed", items: [agent("a")] }]);
    const now = Date.now();
    const date = vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
    try {
      expect(syncHistory(h, { range: "history" })?.entries).toHaveLength(1);
      expect(syncHistory(h, { range: "catchup", knownLeafId: "a" })?.entries).toEqual([]);
      expect(nativeReads(h)).toHaveLength(0);
      expect(syncHistory(h, { syncId: "preview-1" })).toBeUndefined();
      expect(syncHistory(h, { syncId: "preview-2" })).toBeUndefined();
      h.runtime.announce("th-1");
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
      h.resolveNext({ data: [{ id: "t", status: "completed", items: [agent("a")] }] });
      await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.snapshot" && event.range === "preview"))
        .toHaveLength(2));
      expect(nativeReads(h)).toHaveLength(1);
    } finally { date.mockRestore(); }
  });

  it("checks native history before acknowledging an applied watermark and detects a missed revert", async () => {
    const h = makeHarness();
    const turns = [{ id: "t", status: "completed", items: [agent("a"), agent("b")] }];
    await resume(h, turns);
    const baseline = syncHistory(h)!;
    const knownState = { epoch: baseline.source!.epoch, seq: baseline.source!.seq, head: baseline.checkpoint!.head };
    const now = Date.now();
    const date = vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
    try {
      expect(syncHistory(h, { syncId: "probe", knownState })).toBeUndefined();
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
      h.resolveNext({ data: turns });
      await vi.waitFor(() => expect(h.events.find(event => event.type === "session.snapshot" && event.syncId === "probe"))
        .toMatchObject({ selection: "unchanged", entries: [], source: baseline.source }));
      date.mockReturnValue(now + 32_000);
      expect(syncHistory(h, { syncId: "after-missed-revert", knownState })).toBeUndefined();
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
      h.resolveNext({ data: [{ id: "t", status: "completed", items: [agent("a")] }] });
      await vi.waitFor(() => expect(h.events.find(event => event.type === "session.snapshot" && event.syncId === "after-missed-revert"))
        .toMatchObject({ selection: "snapshot", entries: [expect.objectContaining({ entryId: "a" })] }));
      const response = h.events.find(event => event.type === "session.snapshot" && event.syncId === "after-missed-revert");
      expect(response?.type === "session.snapshot" && response.source?.epoch).not.toBe(knownState.epoch);
    } finally { date.mockRestore(); }
  });

  it("publishes null unknown head while native reconciliation is not ready", async () => {
    const h = makeHarness();
    await resume(h, [{ id: "t", status: "completed", items: [agent("a")] }]);
    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    // Inspect the raw adapter checkpoint; the Host dispatch waits for a ready preview.
    h.runtime.handleCommand({ type: "session.sync", sessionId: "th-1", syncId: "raw-checkpoint", range: "preview" }, "raw", "th-1");
    expect(h.events.find(event => event.type === "session.snapshot" && event.syncId === "raw-checkpoint")).toMatchObject({
      source: { ready: false }, checkpoint: { head: { leafId: null }, headCompleteness: "unknown", inventoryComplete: false },
      live: { complete: false },
    });
    h.resolveNext({ data: [] });
    await vi.waitFor(() => expect(syncHistory(h)?.source?.ready).toBe(true));
  });

  it("rechecks a paged native history before publishing after a silent revert between pages", async () => {
    const h = makeHarness();
    const first = { id: "t1", status: "completed", items: [agent("a")] };
    const second = { id: "t2", status: "completed", items: [agent("b")] };
    await resume(h, [first, second]);
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
    h.resolveNext({ data: [first], nextCursor: "page-2" });
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
    expect(nativeReads(h)[1]?.[1]).toMatchObject({ cursor: "page-2" });
    h.resolveNext({ data: [second] });
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(3));
    h.resolveNext({ data: [first] });
    await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(4));
    expect(h.events.filter(event => event.type === "session.patch")).toEqual([]);
    h.resolveNext({ data: [first] });
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1))
      .toMatchObject({ source: { ready: true }, head: { leafId: "a" } }));
    expect(syncHistory(h)?.entries.map(entry => entry.entryId)).toEqual(["a"]);
  });

  // CODEX-HISTORY-01: an overdue preview re-reads a multi-page Codex history while its final
  // turn is still running. The tail grows between reads; retained turns must still match.
  /** Answers one complete paged pass; `served` counts native reads answered before it. */
  const pagedRead = async (h: ReturnType<typeof makeHarness>, pages: unknown[][], served: number) => {
    for (const [index, data] of pages.entries()) {
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(served + index + 1));
      h.resolveNext(index < pages.length - 1 ? { data, nextCursor: `page-${index + 2}` } : { data });
    }
    return served + pages.length;
  };
  const running = (...items: unknown[]) => ({ id: "t2", status: "inProgress", items });
  const syncResult = (h: ReturnType<typeof makeHarness>) =>
    h.events.find(event => event.type === "command.result" && event.commandId === "sync-command");

  it("publishes an overdue preview for a paged history whose final turn keeps running", async () => {
    const h = makeHarness();
    const first = { id: "t1", status: "completed", items: [agent("a")] };
    await resume(h, [first, running(agent("b", "par"))]);
    const date = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      expect(syncHistory(h, { syncId: "probe" })).toBeUndefined();
      const served = await pagedRead(h, [[first], [running(agent("b", "partial"))]], 0);
      await pagedRead(h, [[first], [running(agent("b", "partial longer"), tool("c"))]], served);
      await vi.waitFor(() => expect(syncResult(h)).toMatchObject({ ok: true }));
      expect(nativeReads(h)).toHaveLength(4);
      const response = h.events.find(event => event.type === "session.snapshot" && event.syncId === "probe");
      expect(response).toMatchObject({ source: { ready: true }, entries: [expect.objectContaining({ entryId: "a" })] });
      // Only the latest read contains tool "c": the published tail comes from that read.
      // Running message text stays owned by the live stream (CODEX-LIVE-01).
      expect(response).toMatchObject({ live: { toolInventory: { totalCount: 1 } } });
    } finally { date.mockRestore(); }
  });

  it("still refuses a paged history whose retained turns change on every read", async () => {
    const h = makeHarness();
    const first = (text: string) => ({ id: "t1", status: "completed", items: [agent("a", text)] });
    await resume(h, [first("a0"), running(agent("b", "par"))]);
    const date = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      expect(syncHistory(h, { syncId: "probe" })).toBeUndefined();
      let served = 0;
      for (const text of ["a1", "a2", "a3"]) served = await pagedRead(h, [[first(text)], [running(agent("b", "partial"))]], served);
      await vi.waitFor(() => expect(syncResult(h)).toMatchObject({ ok: false, error: "codex_native_history_unstable" }));
      expect(nativeReads(h)).toHaveLength(6);
      expect(h.events.find(event => event.type === "session.snapshot" && event.syncId === "probe")).toBeUndefined();
    } finally { date.mockRestore(); }
  });

  it("reports a repeated native page cursor with its own code and does not retry", async () => {
    const h = makeHarness();
    const first = { id: "t1", status: "completed", items: [agent("a")] };
    const second = { id: "t2", status: "completed", items: [agent("b")] };
    await resume(h, [first, second]);
    const date = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      expect(syncHistory(h, { syncId: "probe" })).toBeUndefined();
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(1));
      h.resolveNext({ data: [first], nextCursor: "page-2" });
      await vi.waitFor(() => expect(nativeReads(h)).toHaveLength(2));
      h.resolveNext({ data: [second], nextCursor: "page-2" });
      await vi.waitFor(() => expect(syncResult(h)).toMatchObject({ ok: false, error: "codex_native_history_cursor_loop" }));
      expect(nativeReads(h)).toHaveLength(2);
    } finally { date.mockRestore(); }
  });
});

describe("Codex bounded canonical history", () => {
  const item = (id: string, text = id) => ({ id, type: "agentMessage", text });

  it.each([false, true].flatMap(desktop => ["", "（code=-32600）"].map(suffix => ({ desktop, suffix }))))(
    "syncs a pre-created App thread before its first message (desktop=$desktop, error suffix=$suffix)", async ({ desktop, suffix }) => {
    const h = makeHarness({ desktop, initialHistoryError: new Error(
      `thread th-1 is not materialized yet; thread/turns/list is unavailable before first user message${suffix}`,
    ) });
    const activating = h.runtime.activate({ type: "new", cwd: "D:/repo" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", path: null, turns: [] } });
    const sessionId = desktop ? "codex-desktop:th-1" : "th-1";
    expect(await activating).toMatchObject({ sessionId });
    expect(syncHistory(h, { sessionId })).toMatchObject({ entries: [], complete: true, source: { ready: true } });
    expect(h.events.at(-1)).toMatchObject({ type: "command.result", commandId: "sync-command", ok: true });

    h.runtime.handleCommand({ type: "user_message", text: "Hello", messageId: "phone-1" }, "send-1", "th-1");
    expect(h.requests).toHaveBeenCalledWith("turn/start", expect.objectContaining({ threadId: "th-1" }));
    h.resolveNext({ turn: { id: "first" } });
    h.notify("turn/started", { threadId: "th-1", turn: { id: "first" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "first", item: {
      id: "user-1", type: "userMessage", clientId: "phone-1", content: [{ type: "text", text: "Hello" }],
    } });
    h.notify("item/completed", { threadId: "th-1", turnId: "first", item: item("reply-1", "Hi") });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "first" } });
    expect(syncHistory(h, { sessionId })).toMatchObject({ source: { ready: true }, cursor: { leafId: "reply-1" }, entries: [
      { entryId: "user-1", parentId: null }, { entryId: "reply-1", parentId: "user-1" },
    ] });
    h.server.onExit?.(0);
  });

  it.each([
    "app-server transport disconnected",
    "thread th-1 was not found（code=-32600）",
    "thread another-thread is not materialized yet; thread/turns/list is unavailable before first user message（code=-32600）",
    "thread th-1 is not materialized yet; thread/turns/list is unavailable before first user message（code=-32000）",
  ])("keeps other initial history failures visible: %s", async message => {
    const h = makeHarness({ initialHistoryError: new Error(message) });
    const activating = h.runtime.activate({ type: "new", cwd: "D:/repo" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", path: null, turns: [] } });
    await activating;
    expect(syncHistory(h)).toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ type: "command.result", ok: false, error: message });
    h.server.onExit?.(0);
  });

  it("does not replace existing history when a native check reports an unmaterialized thread", async () => {
    const h = makeHarness({ initialTurns: [{ id: "first", status: "completed", items: [item("a")] }] });
    h.runtime.markStarted();
    await activate(h);
    expect(syncHistory(h)?.entries.map(entry => entry.entryId)).toEqual(["a"]);
    h.events.length = 0;
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.rejectNext(new Error("thread th-1 is not materialized yet; thread/turns/list is unavailable before first user message（code=-32600）"));
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1)?.source.ready).toBe(false));
    expect(h.runtime.directoryEntries()[0]?.sessionLeafId).toBe("a");
    expect(h.events.filter(event => event.type === "session.patch" && event.source.ready && event.head.leafId === null)).toHaveLength(0);
    h.server.onExit?.(0);
  });

  it("does not accept a failed later history page as an empty thread", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: [{ id: "first", status: "completed", items: [item("a")] }], nextCursor: "page-2" });
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(2));
    h.rejectNext(new Error("thread th-1 is not materialized yet; thread/turns/list is unavailable before first user message（code=-32600）"));
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "session.patch").at(-1)?.source.ready).toBe(false));
    expect(h.events.filter(event => event.type === "session.patch" && event.source.ready)).toHaveLength(0);
    h.server.onExit?.(0);
  });

  it("syncs a new thread before its rollout exists and keeps syncing after the first message", async () => {
    const h = makeHarness();
    const activating = h.runtime.activate({ type: "new", cwd: "D:/repo" });
    h.resolveNext({ thread: {
      id: "th-1", cwd: "D:/repo", turns: [],
      path: join(h.rolloutRoot, "not-yet-created", "rollout-th-1.jsonl"),
    } });
    await activating;
    expect(syncHistory(h)).toMatchObject({
      sessionId: "th-1", syncId: "sync", cursor: { leafId: null },
      mode: "replace", entries: [], complete: true, hasOlder: false, rangeStatus: "complete",
    });
    expect(h.events.at(-1)).toMatchObject({ type: "command.result", commandId: "sync-command", ok: true });

    h.runtime.handleCommand({ type: "user_message", text: "Hello", messageId: "phone-1" }, "send-1", "th-1");
    expect(h.requests).toHaveBeenCalledWith("turn/start", {
      threadId: "th-1", input: [{ type: "text", text: "Hello" }], clientUserMessageId: "phone-1",
    });
    h.resolveNext({ turn: { id: "t" } });
    h.notify("turn/started", { threadId: "th-1", turn: { id: "t" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: {
      id: "user-1", type: "userMessage", clientId: "phone-1", content: [{ type: "text", text: "Hello" }],
    } });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: item("reply-1", "Hi") });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "t" } });
    expect(syncHistory(h)).toMatchObject({
      cursor: { leafId: "reply-1" }, complete: true, rangeStatus: "complete",
      entries: [{ entryId: "user-1", parentId: null }, { entryId: "reply-1", parentId: "user-1" }],
    });
    expect(h.events.at(-1)).toMatchObject({ type: "command.result", commandId: "sync-command", ok: true });
  });

  it("accepts authoritative empty history even when an existing rollout path is missing", async () => {
    const h = makeHarness();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: {
      id: "th-1", cwd: "D:/repo", turns: [], path: join(h.rolloutRoot, "missing-th-1.jsonl"),
    } });
    await activating;
    expect(syncHistory(h)).toMatchObject({ entries: [], source: { ready: true } });
  });

  it("does not consult rollout when full native history verifies an empty new thread", async () => {
    const h = makeHarness();
    const activating = h.runtime.activate({ type: "new", cwd: "D:/repo" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [], path: h.rolloutRoot } });
    await activating;
    expect(syncHistory(h)).toMatchObject({ entries: [], source: { ready: true } });
  });

  it("responds to all range parameters and never pushes an unsolicited full graph", async () => {
    const h = makeHarness();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [{ id: "t", status: "completed", items: Array.from({ length: 10 }, (_, i) => item(String(i + 1))) }] } });
    await activating;
    expect(h.events.some((event) => event.type === "session.snapshot")).toBe(false);
    expect(syncHistory(h, { maxEntries: 3 })?.entries.map((entry) => entry.entryId)).toEqual(["8", "9", "10"]);
    expect(syncHistory(h, { range: "history", maxEntries: 3, beforeEntryId: "8" })?.entries.map((entry) => entry.entryId)).toEqual(["5", "6", "7"]);
    expect(syncHistory(h, { range: "catchup", maxEntries: 3, knownLeafId: "3", targetLeafId: "8" }))
      .toMatchObject({ mode: "append", targetLeafId: "8", complete: false, entries: [{ entryId: "4" }, { entryId: "5" }, { entryId: "6" }] });
    expect(syncHistory(h, { targetLeafId: "missing" })).toMatchObject({ entries: [], rangeStatus: "leaf_not_found" });
  });

  it("keeps the same canonical Entries across notification duplicates, all ranges and a fresh replay", async () => {
    const h = makeHarness();
    await activate(h);
    const completed = [item("a"), { id: "tool", type: "mcpToolCall", server: "s", tool: "t", arguments: { z: 1, a: 2 }, result: { z: 1, a: 2 } }, item("b")];
    for (const entry of completed) h.notify("item/completed", { threadId: "th-1", turnId: "t", item: entry });
    const first = syncHistory(h)!;
    expect(first.entries.every((entry) => entry.timestamp === "1970-01-01T00:00:00.000Z")).toBe(true);
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: completed[0] });
    h.notify("item/completed", { threadId: "th-1", turnId: "t", item: { ...completed[1], arguments: { a: 2, z: 1 }, result: { a: 2, z: 1 } } });
    for (const range of ["preview", "history", "catchup"] as const) expect(syncHistory(h, { range })?.entries).toEqual(first.entries);
    const reloaded = makeHarness();
    const activating = reloaded.runtime.activate({ type: "resume", sessionId: "th-1" });
    reloaded.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [{ id: "t", status: "completed", items: completed }] } });
    await activating;
    expect(syncHistory(reloaded)?.entries).toEqual(first.entries);
  });

  it("waits for incomplete items and preserves source order when tools complete out of order", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/started", { threadId: "th-1", item: item("a", "partial") });
    h.notify("item/started", { threadId: "th-1", item: item("b", "partial") });
    h.notify("item/completed", { threadId: "th-1", item: item("b", "finished b") });
    expect(syncHistory(h)?.entries).toEqual([]);
    h.notify("item/completed", { threadId: "th-1", item: item("a", "finished a") });
    expect(syncHistory(h)?.entries.map((entry) => [entry.entryId, entry.parentId])).toEqual([["a", null], ["b", "a"]]);
    const replay = makeHarness();
    const activating = replay.runtime.activate({ type: "resume", sessionId: "th-1" });
    replay.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [{ id: "t", status: "inProgress", items: [item("a", "partial")] }] } });
    await activating;
    expect(syncHistory(replay)?.entries).toEqual([]);
    replay.notify("item/completed", { threadId: "th-1", item: item("a", "finished a") });
    expect(syncHistory(replay)?.entries).toHaveLength(1);
  });

  it("recovers differing duplicate notifications through native history", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/completed", { threadId: "th-1", item: item("a", "original") });
    expect(syncHistory(h)?.entries).toHaveLength(1);
    h.notify("item/completed", { threadId: "th-1", item: item("a", "changed") });
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalled());
    h.resolveNext({ data: [{ id: "turn", status: "completed", items: [item("a", "native")] }] });
    await vi.waitFor(() => expect(syncHistory(h)?.source?.ready).toBe(true));
    expect(syncHistory(h)?.entries[0]?.data.message).toMatchObject({ content: [{ text: "native" }] });
  });

  it("replays rollout started order when parallel items finish in the opposite order", async () => {
    const live = makeHarness();
    await activate(live);
    const a = item("a");
    const b = item("b");
    live.notify("item/started", { threadId: "th-1", turnId: "t", item: a });
    live.notify("item/started", { threadId: "th-1", turnId: "t", item: b });
    live.notify("item/completed", { threadId: "th-1", turnId: "t", item: b });
    live.notify("item/completed", { threadId: "th-1", turnId: "t", item: a });
    const replay = makeHarness({ initialTurns: [{ id: "t", items: [] }] });
    const path = join(replay.rolloutRoot, "rollout-th-1.jsonl");
    const event = (type: string, value: unknown) => JSON.stringify({ type: "event_msg", payload: { type, turn_id: "t", item: value } });
    writeFileSync(path, [
      JSON.stringify({ type: "session_meta", payload: { id: "th-1" } }),
      event("item_started", a), event("item_started", b),
      event("item_completed", b), event("item_completed", a),
    ].join("\n"));
    const activating = replay.runtime.activate({ type: "resume", sessionId: "th-1" });
    replay.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [], path } });
    await activating;
    expect(syncHistory(replay)?.entries).toEqual(syncHistory(live)?.entries);
  });

  it("truncates oversized data on the wire and still rejects an invalid Session identity", async () => {
    const h = makeHarness();
    await activate(h);
    h.notify("item/completed", { threadId: "th-1", item: item("big", "中".repeat(400_000)) });
    // ADR-0038：可截断的超长正文不再让整次同步失败。
    expect(JSON.stringify(syncHistory(h)?.entries)).toContain("已截断");
    h.runtime.handleCommand({ type: "session.sync", sessionId: "other", syncId: "bad", range: "preview" }, "bad-command", "th-1");
    expect(h.events.at(-1)).toMatchObject({ ok: false, commandId: "bad-command", error: "session_mismatch" });
  });

  it("validates rollout Session identity and requires an authoritative path for ambiguous copies", async () => {
    const h = makeHarness({ initialTurns: [{ id: "t", items: [] }] });
    const rollout = (text: string, id = "th-1") => [
      JSON.stringify({ type: "session_meta", payload: { id, cwd: "D:/repo" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "t", item: { type: "AgentMessage", id: "a", content: [{ type: "Text", text }] } } }),
    ].join("\n");
    writeFileSync(join(h.rolloutRoot, "wrong-th-1.jsonl"), rollout("wrong identity", "other"));
    writeFileSync(join(h.rolloutRoot, "old-th-1.jsonl"), rollout("much longer stale history"));
    const authoritative = join(h.rolloutRoot, "current-th-1.jsonl");
    writeFileSync(authoritative, rollout("current"));
    await activate(h);
    expect(syncHistory(h)).toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ ok: false, error: "rollout_ambiguous" });
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", path: authoritative, turns: [] } });
    await activating;
    expect(syncHistory(h)?.entries).toMatchObject([{ data: { message: { content: [{ type: "text", text: "current" }] } } }]);
    const wrong = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", path: join(h.rolloutRoot, "wrong-th-1.jsonl"), turns: [] } });
    await wrong;
    expect(syncHistory(h)).toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ ok: false, error: "rollout_session_mismatch" });
  });

  it("does not splice across corrupt rollout records and tolerates an unfinished final append", async () => {
    const h = makeHarness({ initialTurns: [{ id: "t", items: [] }] });
    const file = join(h.rolloutRoot, "th-1.jsonl");
    const meta = JSON.stringify({ type: "session_meta", payload: { id: "th-1" } });
    const completed = (id: string) => JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "t", item: item(id) } });
    writeFileSync(file, [meta, completed("a"), '{"type":"event_msg","payload":{"type":"item_completed"'].join("\n"));
    await activate(h);
    expect(syncHistory(h)?.entries.map((entry) => entry.entryId)).toEqual(["a"]);
    writeFileSync(file, [meta, completed("a"), '{"type":"event_msg",', completed("b")].join("\n"));
    await activate(h);
    expect(syncHistory(h)).toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ ok: false, error: "rollout_invalid" });
  });
});

describe("CodexRuntime", () => {
  // LINUX-AGENT-HEADLESS-02: an auto request on a Linux CLI Host stays in app-server and never opens a TUI.
  it("reports headless and skips TUI setup for a server-owned Linux profile", async () => {
    const openHeadWindow = vi.fn();
    const h = makeHarness({ headless: true, endpoint: "ws://127.0.0.1:12345", openHeadWindow });
    const onCreated = vi.fn();
    const activating = h.runtime.activate({ type: "new", cwd: "D:/repo" }, { spawnMode: "auto", onCreated });
    h.resolveNext({ thread: { id: "th-headless", cwd: "D:/repo", turns: [] } });

    await expect(activating).resolves.toEqual({ sessionId: "th-headless", spawnMode: "headless" });
    expect(onCreated).toHaveBeenCalledWith({ sessionId: "th-headless", spawnMode: "headless" });
    expect(openHeadWindow).not.toHaveBeenCalled();
    expect(h.requests).not.toHaveBeenCalledWith("config/read", expect.anything(), expect.anything());
    h.server.onExit?.(0);
  });

  // MOBILE-SPAWN-COMPAT-01: the released App puts `tui` on default creates and resumes.
  it.each([false, true])("allows a legacy TUI default without opening a configured-off window (resume=%s)", async resume => {
    vi.stubEnv("ORBIS_CODEX_HEAD", "0");
    try {
      const openHeadWindow = vi.fn();
      const h = makeHarness({ endpoint: "ws://127.0.0.1:12345", openHeadWindow });
      const thread = { id: "legacy-thread", cwd: h.rolloutRoot, turns: [] };
      const target = resume ? { type: "resume" as const, sessionId: thread.id } : { type: "new" as const, cwd: thread.cwd };
      const activating = h.runtime.activate(target, { spawnMode: "tui", legacyCodexSpawn: true });
      h.resolveNext({ thread });
      await expect(activating).resolves.toEqual({ sessionId: thread.id, spawnMode: "headless" });
      expect(h.requests).toHaveBeenCalledWith(resume ? "thread/resume" : "thread/start", expect.anything());
      expect(openHeadWindow).not.toHaveBeenCalled();
      await expect(h.runtime.activate(target, { spawnMode: "tui" })).rejects.toMatchObject({ code: "spawn_failed" });
      h.server.onExit?.(0);
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects an explicit TUI request before creating a thread on a headless Host", async () => {
    const h = makeHarness({ headless: true, endpoint: "ws://127.0.0.1:12345" });
    const activating = h.runtime.activate({ type: "new", cwd: "D:/repo" }, { spawnMode: "tui" });

    await expect(activating).rejects.toMatchObject({ code: "spawn_failed" });
    expect(h.requests).not.toHaveBeenCalledWith("thread/start", expect.anything(), expect.anything());
    h.server.onExit?.(0);
  });

  // BOT-SUGGEST-01: saved final exchanges only; never load or resume the thread to inspect it.
  it.each(["completed", "interrupted", "inProgress"])("reads just the latest saved turn (%s)", async status => {
    const h = makeHarness({ taskRegistry: [] });
    h.runtime.markStarted();
    const result = h.runtime.lastExchange("th-1", "/project", 1_700_000_000_000);
    await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/read", { threadId: "th-1" }));
    h.resolveNext({ thread: { id: "th-1", cwd: "/project", updatedAt: 1_700_000_000, status: { type: "notLoaded" } } });
    await vi.waitFor(() => expect(h.requests).toHaveBeenLastCalledWith("thread/turns/list", {
      threadId: "th-1", itemsView: "full", sortDirection: "desc", limit: 1,
    }, 5_000, { maxResponseBytes: 512 * 1024 }));
    h.resolveNext({ data: [{ status, items: [
      { type: "userMessage", content: [{ type: "text", text: "核对清单" }] },
      { type: "reasoning", text: "private" }, { type: "agentMessage", text: "核对结果" },
    ] }] });
    await expect(result).resolves.toEqual(status === "completed" ? { request: "核对清单", result: "核对结果" } : undefined);
    expect(h.requests.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
    h.server.onExit?.(0);
  });

  // BOT-ARCHIVE-01: only an exact, unloaded native thread with verified child tasks is eligible.
  it.each([[true, false], [false, false], [true, true], [false, true]] as const)(
    "checks native state and scope before bot archive (archived=%s, desktop=%s)", async (archived, desktop) => {
      const h = makeHarness({ desktop, taskRegistry: [] });
      if (desktop) h.runtime.seedDesktopThreads(["th-1"]);
      h.runtime.markStarted();
      if (desktop) {
        await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/loaded/list", {}));
        h.resolveNext({ data: [] });
      }
      const guard = vi.fn();
      const result = h.runtime.setArchived(desktop ? "codex-desktop:th-1" : "th-1", archived, guard);
      await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/read", { threadId: "th-1" }));
      const path = `/test/${archived ? "sessions" : "archived_sessions"}/rollout.jsonl`;
      h.resolveNext({ thread: { id: "th-1", path, cwd: "/project", updatedAt: 1_700_000_000, status: { type: "notLoaded" } } });
      await vi.waitFor(() => expect(h.requests).toHaveBeenLastCalledWith(archived ? "thread/archive" : "thread/unarchive", { threadId: "th-1" }));
      expect(guard).toHaveBeenCalledWith("/project", 1_700_000_000_000);
      h.resolveNext({});
      await result;
      expect(h.runtime.directoryEntries()).toEqual([]);
      expect(h.requests.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
      h.server.onExit?.(0);
    });

  it("vetoes loaded threads, outstanding tasks and unavailable child inventory for bot archive", async () => {
    for (const options of [{}, { taskRegistry: [{ id: "child", parentThreadId: "th-1", status: { type: "active" } }] }]) {
      const h = makeHarness(options);
      h.runtime.markStarted();
      await expect(h.runtime.setArchived("th-1", true, vi.fn())).rejects.toMatchObject({ code: "session_busy" });
      expect(h.requests.mock.calls.map(([method]) => method)).not.toContain("thread/archive");
    }
    const h = makeHarness({ taskRegistry: [] });
    h.runtime.markStarted();
    const result = h.runtime.setArchived("th-1", true, vi.fn());
    await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/read", { threadId: "th-1" }));
    h.resolveNext({ thread: { id: "th-1", path: "/test/sessions/a.jsonl", cwd: "/project", status: { type: "idle" } } });
    await expect(result).rejects.toMatchObject({ code: "session_busy" });
    expect(h.requests.mock.calls.map(([method]) => method)).not.toContain("thread/archive");
  });

  it("archive state follows native success; retries and external notifications preserve the same session", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h);
    const offline = vi.fn();
    const changed = vi.fn();
    h.runtime.onOffline = offline;
    h.runtime.onArchiveChange = changed;

    const failed = h.runtime.setArchived("th-1", true);
    h.resolveNext({ thread: { path: "C:\\codex\\sessions\\rollout.jsonl", status: { type: "idle" } } });
    await vi.waitFor(() => expect(h.requests).toHaveBeenLastCalledWith("thread/archive", { threadId: "th-1" }));
    const rejected = expect(failed).rejects.toThrow("disk failure");
    h.rejectNext(new Error("disk failure"));
    await rejected;
    expect(h.runtime.directoryEntries().some((entry) => entry.sessionId === "th-1")).toBe(true);
    expect(offline).not.toHaveBeenCalled();

    const archived = h.runtime.setArchived("th-1", true);
    h.resolveNext({ thread: { path: "C:\\codex\\sessions\\rollout.jsonl", status: { type: "idle" } } });
    await vi.waitFor(() => expect(h.requests).toHaveBeenLastCalledWith("thread/archive", { threadId: "th-1" }));
    h.resolveNext({});
    await archived;
    expect(h.runtime.directoryEntries()).toEqual([]);
    expect(offline).toHaveBeenCalledTimes(1);

    const count = h.requests.mock.calls.length;
    const retry = h.runtime.setArchived("th-1", true);
    h.resolveNext({ thread: { path: "C:\\codex\\archived_sessions\\rollout.jsonl", status: { type: "notLoaded" } } });
    await retry;
    expect(h.requests.mock.calls.length).toBe(count + 1);

    const restored = h.runtime.setArchived("th-1", false);
    h.resolveNext({ thread: { path: "C:\\codex\\archived_sessions\\rollout.jsonl", status: { type: "notLoaded" } } });
    await vi.waitFor(() => expect(h.requests).toHaveBeenLastCalledWith("thread/unarchive", { threadId: "th-1" }));
    h.resolveNext({ thread: { id: "th-1" } });
    await restored;
    expect(h.runtime.directoryEntries()).toEqual([]);
    h.notify("thread/archived", { threadId: "external" });
    h.notify("thread/unarchived", { threadId: "external" });
    expect(changed.mock.calls).toEqual([["external", true], ["external", false]]);

    const busy = h.runtime.setArchived("another", true);
    h.resolveNext({ thread: { path: "C:/codex/sessions/another.jsonl", status: { type: "active" } } });
    await expect(busy).rejects.toMatchObject({ code: "session_busy" });
  });

  it("catalog：归档参数透传到 thread/list，并保留 archived 标记", async () => {
    const h = makeHarness();
    const pending = h.runtime.catalog(true);
    expect(h.requests).toHaveBeenCalledWith("thread/list", { limit: 200, modelProviders: [], archived: true }, 8_000);
    h.resolveNext({
      data: [{ id: "archived-1", cwd: "D:/repo", createdAt: 100, updatedAt: 200, turns: [] }],
    });
    await expect(pending).resolves.toEqual([expect.objectContaining({
      sessionId: "archived-1", agentKind: "codex", archived: true,
    })]);
  });

  it("catalog：thread/list 的结果映射成 agentKind=codex 的目录条目（Unix 秒 → 毫秒）", async () => {
    const h = makeHarness();
    const pending = h.runtime.catalog();
    expect(h.requests).toHaveBeenCalledWith("thread/list", { limit: 200, modelProviders: [] }, 8_000);
    h.resolveNext({
      data: [
        {
          id: "019f-thread-1",
          modelProvider: "custom",
          cwd: "D:/repo",
          name: "统一会话名称",
          preview: "帮我看看这个设计",
          createdAt: 1_782_812_705,
          updatedAt: 1_782_812_800,
          turns: [{ id: "t1", items: [], status: "completed" }],
        },
        {
          id: "019f-subagent-1",
          cwd: "D:/repo",
          createdAt: 1_782_812_706,
          updatedAt: 1_782_812_801,
          source: { subAgent: { thread_spawn: { depth: 1, parent_thread_id: "019f-thread-1" } } },
          turns: [{ id: "t2", items: [], status: "completed" }],
        },
      ],
    });
    const sessions: AgentSessionSummary[] = await pending;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      sessionId: "019f-thread-1",
      modelProvider: "custom",
      cwd: "D:/repo",
      name: "统一会话名称",
      firstMessage: "帮我看看这个设计",
      createdAt: 1_782_812_705_000,
      modifiedAt: 1_782_812_800_000,
      messageCount: 1,
      agentKind: "codex",
    });
  });

  it("Codex 的已有标题和自动改名同步到 runtime，且不同 thread 的名称不串线", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", name: "已有标题", turns: [] } });
    await activating;
    await activate(h, "th-2");
    const metadata = () => h.runtime.directoryEntries().find((entry) => entry.sessionId === "th-1");
    expect(metadata()?.sessionName).toBe("已有标题");

    h.events.length = 0;
    h.notify("thread/name/updated", { threadId: "th-1", threadName: "Codex 自动生成的标题" });
    expect(metadata()?.sessionName).toBe("Codex 自动生成的标题");
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "runtime.metadata",
      metadata: expect.objectContaining({ sessionId: "th-1", sessionName: "Codex 自动生成的标题" }),
    }));
    expect(h.runtime.directoryEntries().find((entry) => entry.sessionId === "th-2")?.sessionName).toBeUndefined();

    h.notify("thread/name/updated", { threadId: "th-1", threadName: null });
    expect(metadata()?.sessionName).toBe("");
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "runtime.metadata", metadata: expect.objectContaining({ sessionId: "th-1", sessionName: "" }),
    }));
    h.notify("thread/name/updated", { threadId: "th-1" });
    expect(metadata()?.sessionName).toBe("");
  });

  it("resume 名称缺失时按 thread ID 补读，明确的空名称保留清除状态", async () => {
    const h = makeHarness({ desktop: true, threadRead: { thread: { id: "th-title", cwd: "D:/repo", name: "恢复补读标题" } } });
    h.runtime.markStarted();
    h.runtime.seedDesktopThreads(["th-title"]);
    const activating = h.runtime.activate({ type: "resume", sessionId: "codex-desktop:th-title" });
    h.resolveNext({ thread: { id: "th-title", cwd: "D:/repo", turns: [] } });
    await activating;
    expect(h.requests).toHaveBeenCalledWith("thread/read", { threadId: "th-title", includeTurns: false }, 5_000);
    expect(h.runtime.directoryEntries().find(entry => entry.sessionId === "codex-desktop:th-title")?.sessionName).toBe("恢复补读标题");

    h.notify("thread/name/updated", { threadId: "th-title", threadName: null });
    expect(h.runtime.directoryEntries().find(entry => entry.sessionId === "codex-desktop:th-title")?.sessionName).toBe("");
  });

  it("catalog：thread/list 没有的会话由磁盘 rollout 补齐（host 重启后历史不丢）", async () => {
    const h = makeHarness();
    mkdirSync(join(h.rolloutRoot, "2026", "09", "14"), { recursive: true });
    writeFileSync(
      join(h.rolloutRoot, "2026", "09", "14", "rollout-2026-09-14T15-37-07-019f-disk-1.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-09-14T07:37:23.454Z",
          type: "session_meta",
          payload: { id: "019f-disk-1", cwd: "D:/repo-b", timestamp: "2026-09-14T07:37:07.471Z", model_provider: "legacy" },
        }),
        JSON.stringify({
          timestamp: "2026-09-14T07:37:23.471Z",
          type: "event_msg",
          payload: { type: "user_message", message: "磁盘里的历史会话" },
        }),
      ].join("\n"),
      "utf8",
    );
    const pending = h.runtime.catalog();
    h.resolveNext({ data: [] }); // app-server 重启后内存为空
    const sessions: AgentSessionSummary[] = await pending;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      sessionId: "019f-disk-1",
      modelProvider: "legacy",
      cwd: "D:/repo-b",
      firstMessage: "磁盘里的历史会话",
      agentKind: "codex",
    });
    expect(sessions[0]?.createdAt).toBe(Date.parse("2026-09-14T07:37:07.471Z"));
  });

  it("catalog：thread/list 失败（app-server 未就绪）时目录只剩磁盘 rollout，且活跃 thread 优先", async () => {
    const h = makeHarness();
    writeFileSync(
      join(h.rolloutRoot, "rollout-x-019f-disk-2.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "019f-disk-2", cwd: "D:/repo-c", model_provider: "disk-provider" } })}\n`,
      "utf8",
    );
    // 活跃 thread 与磁盘条目同 id：thread/list 的（信息更全）赢。
    const pending = h.runtime.catalog();
    h.resolveNext({
      data: [{ id: "019f-disk-2", cwd: "D:/repo-c", createdAt: 100, updatedAt: 200, turns: [] }],
    });
    const sessions: AgentSessionSummary[] = await pending;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.messageCount).toBe(0); // 来自 thread/list（turns=[] → 0），不是磁盘的兜底条目
    expect(sessions[0]?.modifiedAt).toBe(200_000);
    expect(sessions[0]?.modelProvider).toBe("disk-provider");

    // thread/list 整个失败：磁盘条目顶上，不抛错。
    const pending2 = h.runtime.catalog();
    h.rejectNext(new Error("app-server 未就绪"));
    const fallback: AgentSessionSummary[] = await pending2;
    expect(fallback.map((entry) => entry.sessionId)).toEqual(["019f-disk-2"]);
    expect(fallback[0]?.modelProvider).toBe("disk-provider");
  });

  it("catalog：磁盘兜底忽略 Codex subagent fork，避免把空线程发布到会话目录", async () => {
    const h = makeHarness();
    const sessionMeta = (id: string, source: unknown) => JSON.stringify({
      type: "session_meta",
      payload: { id, cwd: "D:/repo", timestamp: "2026-09-25T00:00:00.000Z", source },
    });
    writeFileSync(
      join(h.rolloutRoot, "rollout-subagent.jsonl"),
      sessionMeta("subagent-thread", { subagent: { thread_spawn: { parent_thread_id: "th-parent" } } }),
      "utf8",
    );
    writeFileSync(
      join(h.rolloutRoot, "rollout-interactive.jsonl"),
      sessionMeta("interactive-thread", "vscode"),
      "utf8",
    );

    const pending = h.runtime.catalog();
    h.resolveNext({ data: [] });

    await expect(pending).resolves.toEqual([
      expect.objectContaining({ sessionId: "interactive-thread", agentKind: "codex" }),
    ]);
  });

  it("current provider comes from configuration without activating a thread and refreshes after changes", async () => {
    const h = makeHarness();
    for (const [config, expected] of [
      [{ model_provider: "custom" }, "custom"],
      [{ model_provider: "other" }, "other"],
      [{}, "openai"],
      [{ model_provider: "effective", profile: "work", profiles: { work: { model_provider: "overridden" } } }, "effective"],
      [{ model_provider: "" }, undefined],
    ] as const) {
      const pending = h.runtime.currentProvider();
      expect(h.requests).toHaveBeenLastCalledWith("config/read", { includeLayers: false }, 5_000);
      h.resolveNext({ config });
      expect(await pending).toBe(expected);
    }
    expect(h.runtime.directoryEntries()).toEqual([]);
    const failed = h.runtime.currentProvider();
    h.rejectNext(new Error("offline"));
    expect(await failed).toBeUndefined();
    const malformed = h.runtime.currentProvider();
    h.resolveNext({});
    expect(await malformed).toBeUndefined();
  });

  it("catalog keeps live provider ownership over disk and leaves missing ownership unknown", async () => {
    const h = makeHarness();
    writeFileSync(join(h.rolloutRoot, "rollout-ownership.jsonl"), JSON.stringify({
      type: "session_meta", payload: { id: "owned", cwd: "D:/repo", model_provider: "old" },
    }));
    const pending = h.runtime.catalog();
    h.resolveNext({ data: [
      { id: "owned", cwd: "D:/repo", createdAt: 100, updatedAt: 200, modelProvider: "actual" },
      { id: "unknown", cwd: "D:/repo", createdAt: 100, updatedAt: 200 },
    ] });
    const entries = await pending;
    expect(entries.find((entry) => entry.sessionId === "owned")?.modelProvider).toBe("actual");
    expect(entries.find((entry) => entry.sessionId === "unknown")?.modelProvider).toBeUndefined();
  });

  // ADR-0096: "thread … already has an active writer" reached the phone verbatim. An orphaned Desktop
  // backend is cleared once and the resume retried; a remaining writer gets an actionable reason.
  it("resumes after clearing another writer once, and names a writer that remains", async () => {
    const conflict = () => new CodexRequestError("thread th-1 already has an active writer（code=-32600）", "rejected");
    const resumes = (h: ReturnType<typeof makeHarness>) => h.requests.mock.calls.filter(call => call[0] === "thread/resume").length;
    const resolveWriterConflict = vi.fn(async () => true);
    const h = makeHarness({ resolveWriterConflict });
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    await vi.waitFor(() => expect(resumes(h)).toBe(1));
    h.rejectNext(conflict());
    await vi.waitFor(() => expect(resumes(h)).toBe(2));
    expect(resolveWriterConflict).toHaveBeenCalledOnce();
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: [] } });
    await expect(activating).resolves.toMatchObject({ sessionId: "th-1" });

    for (const cleared of [false, true]) {
      const busy = makeHarness({ resolveWriterConflict: async () => cleared });
      const failed = busy.runtime.activate({ type: "resume", sessionId: "th-1" }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(resumes(busy)).toBe(1));
      busy.rejectNext(conflict());
      if (cleared) { await vi.waitFor(() => expect(resumes(busy)).toBe(2)); busy.rejectNext(conflict()); }
      expect(await failed).toMatchObject({ code: "session_busy", message: CODEX_WRITER_BUSY });
    }
    // Any other native error keeps its own meaning.
    const other = makeHarness({ resolveWriterConflict });
    const unrelated = other.runtime.activate({ type: "resume", sessionId: "th-1" }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(resumes(other)).toBe(1));
    other.rejectNext(new CodexRequestError("no rollout found", "rejected"));
    expect(await unrelated).toMatchObject({ message: "no rollout found" });
    expect(resolveWriterConflict).toHaveBeenCalledOnce();
  });

  it("activate：thread/resume 后回放 turns 条目图并发布 replace 快照", async () => {
    const h = makeHarness();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({
      thread: {
        id: "th-1",
        cwd: "D:/repo",
        turns: [
          {
            id: "turn-1",
            status: "completed",
            items: [
              { id: "i-user", type: "userMessage", content: [{ type: "text", text: "你好" }] },
              { id: "i-agent", type: "agentMessage", text: "你好！我能帮你做什么？" },
            ],
          },
        ],
      },
    });
    await activating;
    h.runtime.handleCommand({ type: "session.sync", sessionId: "th-1", syncId: "test-preview", range: "preview" }, "test-command", "th-1");
    const snapshot = h.events.find((event) => event.type === "session.snapshot");
    expect(snapshot).toBeDefined();
    if (snapshot?.type !== "session.snapshot") return;
    expect(snapshot.mode).toBe("replace");
    expect(snapshot.entries).toHaveLength(2);
    expect(snapshot.entries[0]).toMatchObject({ entryId: "i-user", parentId: null, type: "message" });
    expect(snapshot.entries[1]).toMatchObject({ entryId: "i-agent", parentId: "i-user" });
  });

  it("user_message → turn/start；agentMessage/delta → message.started + message.delta；turn/completed 收尾", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    expect(h.runtime.handleCommand({ type: "user_message", text: "列出目录" })).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", {
        threadId: "th-1",
        input: [{ type: "text", text: "列出目录" }],
      });
    });
    // App 没带 messageId 时不钉 clientUserMessageId，item 以 entry id 正常上屏。
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-9", startedAt: 1_800_000_000 } });
    h.notify("item/agentMessage/delta", { threadId: "th-1", itemId: "msg-1", delta: "正在" });
    h.notify("item/agentMessage/delta", { threadId: "th-1", itemId: "msg-1", delta: "列目录…" });
    h.notify("item/completed", { threadId: "th-1", item: { id: "msg-1", type: "agentMessage", text: "正在列目录…" } });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-9", startedAt: 1_800_000_000, durationMs: 1_234 } });

    const started = h.events.filter((event) => event.type === "message.started");
    expect(started.length).toBeGreaterThanOrEqual(1);
    const deltas = h.events.filter((event) => event.type === "message.delta");
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toMatchObject({ messageId: "msg-1", contentType: "text", delta: "正在" });
    const finished = h.events.find((event) => event.type === "message.finished");
    expect(finished).toMatchObject({ message: { role: "assistant", content: [{ type: "text", text: "正在列目录…" }] } });
    expect(h.events.some((event) => event.type === "turn.started" && event.turnId === "turn-9")).toBe(true);
    expect(h.events.some((event) => event.type === "turn.finished" && event.turnId === "turn-9")).toBe(true);
    const statuses = h.events.filter((event) => event.type === "runtime.status");
    expect(statuses.at(-1)).toMatchObject({ status: "idle" });
  });

  it("user_message attachments are included in the Codex text input", async () => {
    const h = makeHarness();
    await activate(h);

    expect(h.runtime.handleCommand({
      type: "user_message",
      text: "请检查这些文件",
      messageId: "with-files",
      attachments: ["C:\\work\\report.txt", "C:\\work\\screenshot.png"],
    }, "send-files", "th-1")).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", {
        threadId: "th-1",
        input: [{
          type: "text",
          text: "请检查这些文件\n\n附件路径：\nC:\\work\\report.txt\nC:\\work\\screenshot.png",
        }],
        clientUserMessageId: "with-files",
      });
    });
  });

  it("clientUserMessageId：userMessage item 用 App 的 messageId 上屏，落盘后映射回 entry id", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    expect(h.runtime.handleCommand({
      type: "user_message",
      text: "同一条消息",
      messageId: "live-user",
    })).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", expect.objectContaining({
        threadId: "th-1",
        input: [{ type: "text", text: "同一条消息" }],
        clientUserMessageId: "live-user",
      }));
    });
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-user", startedAt: 1_800_000_000 } });
    // app-server 把 clientUserMessageId 放在 item.clientId 原样带回（started + completed）。
    h.notify("item/started", {
      threadId: "th-1",
      item: { id: "entry-user", type: "userMessage", clientId: "live-user", content: [{ type: "text", text: "同一条消息" }] },
    });
    // ADR-0049: the source checkpoint row is still keyed by the native item, but declares the phone send.
    h.runtime.handleCommand(
      { type: "session.sync", sessionId: "th-1", syncId: "client-id-live", range: "preview" },
      "client-id-live-command",
      "th-1",
    );
    const live = h.events.find((event) => event.type === "session.snapshot" && event.syncId === "client-id-live");
    expect(live).toMatchObject({ live: { messages: [{ message: { messageId: "entry-user", clientMessageId: "live-user" } }] } });
    h.notify("item/completed", {
      threadId: "th-1",
      item: { id: "entry-user", type: "userMessage", clientId: "live-user", content: [{ type: "text", text: "同一条消息" }] },
    });
    h.notify("turn/completed", {
      threadId: "th-1",
      turn: { id: "turn-user", startedAt: 1_800_000_000, durationMs: 10 },
    });

    // 唯一一条用户消息事件链：started / finished 各一次，都用 App 的 messageId。
    const started = h.events.filter((event) => event.type === "message.started" && event.message?.role === "user");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ message: { messageId: "live-user", clientMessageId: "live-user", role: "user", content: [{ text: "同一条消息" }] } });
    const finished = h.events.filter((event) => event.type === "message.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      message: { messageId: "live-user", clientMessageId: "live-user", role: "user", content: [{ text: "同一条消息" }] },
    });
    const turnFinished = h.events.find((event) => event.type === "turn.finished");
    expect(turnFinished).toMatchObject({
      persistedMessages: [{ messageId: "live-user", entryId: "entry-user" }],
    });

    // The started event used the native item id before completion supplied clientId. A
    // checkpoint must not retain that raw alias as a second live row after the canonical entry
    // has been committed.
    h.runtime.handleCommand(
      { type: "session.sync", sessionId: "th-1", syncId: "client-id-checkpoint", range: "preview" },
      "client-id-checkpoint-command",
      "th-1",
    );
    const checkpoint = h.events.find((event) => event.type === "session.snapshot" && event.syncId === "client-id-checkpoint");
    expect(checkpoint).toMatchObject({ live: { messages: [] } });
  });

  it("旧版 app-server 未带回 clientId 时，userMessage 仍以 entry id 单条上屏", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    expect(h.runtime.handleCommand({
      type: "user_message",
      text: "旧版回退",
      messageId: "live-user",
    })).toBe(true);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-old", startedAt: 1_800_000_000 } });
    h.notify("item/started", {
      threadId: "th-1",
      item: { id: "entry-old", type: "userMessage", content: [{ type: "text", text: "旧版回退" }] },
    });
    h.notify("item/completed", {
      threadId: "th-1",
      item: { id: "entry-old", type: "userMessage", content: [{ type: "text", text: "旧版回退" }] },
    });
    h.notify("turn/completed", {
      threadId: "th-1",
      turn: { id: "turn-old", startedAt: 1_800_000_000, durationMs: 10 },
    });

    const started = h.events.filter((event) => event.type === "message.started" && event.message?.role === "user");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ message: { messageId: "entry-old" } });
    const turnFinished = h.events.find((event) => event.type === "turn.finished");
    expect(turnFinished).not.toHaveProperty("persistedMessages");
  });

  it("Codex 工具 item 作为对话流中的 tool_call 渲染，而不是追加到底部", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.notify("item/started", {
      threadId: "th-1",
      item: { id: "tool-1", type: "commandExecution", command: "npm test", cwd: "D:/repo" },
    });
    h.notify("item/completed", {
      threadId: "th-1",
      item: {
        id: "tool-1",
        type: "commandExecution",
        command: "npm test",
        cwd: "D:/repo",
        status: "completed",
        exitCode: 0,
      },
    });

    const started = h.events.find((event) => event.type === "message.started");
    expect(started).toMatchObject({
      message: {
        messageId: "tool-1",
        role: "assistant",
        content: [{ type: "tool_call", toolCallId: "tool-1", toolName: "commandExecution" }],
      },
    });
    const finished = h.events.find((event) => event.type === "message.finished");
    expect(finished).toMatchObject({
      message: {
        messageId: "tool-1",
        role: "assistant",
        content: [{ type: "tool_call", toolCallId: "tool-1" }],
      },
    });
    expect(h.events).toContainEqual(expect.objectContaining({ type: "tool.activity", summary: expect.objectContaining({
      tool: expect.objectContaining({ toolCallId: "tool-1" }), phase: "started", inputSummary: { text: "npm test", omitted: false, originalBytes: 8 },
    }) }));
    expect(h.events).toContainEqual(expect.objectContaining({ type: "tool.activity", summary: expect.objectContaining({
      phase: "finished", isError: false, exitCode: 0,
    }) }));
    expect(JSON.stringify(h.events)).not.toContain('"arguments":');
  });

  it("Codex 工具输出与 MCP progress 不进入共享事件或增加聊天 seq", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.notify("item/started", {
      threadId: "th-1",
      item: { id: "cmd-1", type: "commandExecution", command: "dir" },
    });
    h.notify("item/commandExecution/outputDelta", {
      threadId: "th-1",
      itemId: "cmd-1",
      delta: "file.txt\n",
    });
    h.notify("item/started", {
      threadId: "th-1",
      item: { id: "mcp-1", type: "mcpToolCall", server: "local", tool: "search" },
    });
    h.notify("item/mcpToolCall/progress", {
      threadId: "th-1",
      itemId: "mcp-1",
      message: "still working",
    });

    expect(h.events.some(event => event.type === "tool.updated")).toBe(false);
    expect(JSON.stringify(h.events)).not.toContain("file.txt");
    expect(JSON.stringify(h.events)).not.toContain("still working");
    const count = h.events.length;
    h.notify("item/commandExecution/outputDelta", { threadId: "th-1", itemId: "cmd-1", delta: "another byte" });
    expect(h.events).toHaveLength(count);
  });

  it("Codex 历史工具 item 回放为相邻的 tool_call 和 tool result 消息", async () => {
    const h = makeHarness();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({
      thread: {
        id: "th-1",
        cwd: "D:/repo",
        turns: [{
          id: "turn-1",
          status: "completed",
          items: [{
            id: "tool-1",
            type: "commandExecution",
            command: "npm test",
            cwd: "D:/repo",
            status: "completed",
            exitCode: 0,
          }],
        }],
      },
    });
    await activating;

    h.runtime.handleCommand({ type: "session.sync", sessionId: "th-1", syncId: "test-preview", range: "preview" }, "test-command", "th-1");
    const snapshot = h.events.find((event) => event.type === "session.snapshot");
    expect(snapshot?.type).toBe("session.snapshot");
    if (snapshot?.type !== "session.snapshot") return;
    expect(snapshot.entries).toHaveLength(2);
    expect(snapshot.entries[0]).toMatchObject({
      entryId: "tool-1",
      data: {
        message: {
          messageId: "tool-1",
          role: "assistant",
          content: [{ type: "tool_call", toolCallId: "tool-1" }],
        },
      },
    });
    expect(snapshot.entries[1]).toMatchObject({
      entryId: "tool-1:result",
      parentId: "tool-1",
      data: {
        message: {
          messageId: "tool-1:result",
          role: "tool",
          toolCallId: "tool-1",
          isError: false,
        },
      },
    });
  });

  it("turn 时长取 app-server 的 durationMs（秒级 startedAt 转毫秒），不是本端时钟", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.notify("turn/started", { threadId: "th-1", turn: { id: "t-dur", startedAt: 1_800_000_000 } });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "t-dur", startedAt: 1_800_000_000, durationMs: 4_321 } });

    const started = h.events.find((event) => event.type === "turn.started");
    expect(started).toMatchObject({ turnId: "t-dur", startedAt: 1_800_000_000_000 });
    const finished = h.events.find((event) => event.type === "turn.finished");
    expect(finished).toMatchObject({ turnId: "t-dur", startedAt: 1_800_000_000_000, durationMs: 4_321 });
  });

  it("runtime.metadata 带 model（model/list 的 displayName）与 contextUsage（tokenUsage 通知）", async () => {
    const h = makeHarness({
      modelList: {
        data: [{
          id: "gpt-5.5",
          displayName: "GPT-5.5",
          isDefault: true,
          defaultReasoningEffort: "medium",
        }],
      },
    });
    h.runtime.markStarted();
    await activate(h);
    h.events.length = 0;

    // 上下文占用只经 thread/tokenUsage/updated 来（thread 快照/ turn 通知都没有）。
    h.notify("thread/tokenUsage/updated", {
      threadId: "th-1",
      turnId: "t1",
      tokenUsage: {
        // total 是线程累计量；last 才是当前上下文对应的本轮输入量。
        total: { totalTokens: 1_400_000, inputTokens: 1_399_900, outputTokens: 100 },
        last: { totalTokens: 36_010, inputTokens: 36_000, outputTokens: 10 },
        modelContextWindow: 258_400,
      },
    });

    await vi.waitFor(() => {
      const metadata = h.events.filter((event) => event.type === "runtime.metadata").at(-1);
      expect(metadata).toBeDefined();
      if (metadata?.type !== "runtime.metadata") return;
      expect(metadata.metadata.runtimeId).toBe(`${CODEX_RUNTIME_ID}:th-1`);
      expect(metadata.metadata.model).toMatchObject({ id: "gpt-5.5", name: "GPT-5.5" });
      expect(metadata.metadata.thinkingLevel).toBe("medium");
      expect(metadata.metadata.contextUsage).toMatchObject({
        tokens: 36_000,
        contextWindow: 258_400,
      });
      // percent 由 last.inputTokens/window 推出（36_000 / 258_400 ≈ 13.94%），
      // 不能使用线程累计的 total.inputTokens。
      expect(metadata.metadata.contextUsage?.percent).toBeCloseTo(13.931, 2);
    });
  });

  it("runtime.metadata 使用会话返回的模型，而不是 app-server 默认模型", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1", { model: "gpt-5.5-codex", modelProvider: "openai" });

    const metadata = h.events.find((event) => event.type === "runtime.metadata");
    expect(metadata).toMatchObject({
      type: "runtime.metadata",
      metadata: { model: { id: "gpt-5.5-codex" } },
    });
    if (metadata?.type === "runtime.metadata") expect(metadata.metadata.model?.name).toBeUndefined();
  });

  it("电脑端切换模型后通过 thread/settings/updated 更新 APP 元数据", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h);
    h.events.length = 0;

    h.notify("thread/settings/updated", {
      threadId: "th-1",
      model: "gpt-5.5-codex",
      modelProvider: "openai",
    });

    const metadata = h.events.find((event) => event.type === "runtime.metadata");
    expect(metadata).toMatchObject({ metadata: { model: { id: "gpt-5.5-codex" } } });
  });

  it("announce：重播 capabilities + metadata（手机重连后 slash 菜单仍在）", async () => {
    const h = makeHarness();
    await activate(h, "th-1");
    h.events.length = 0;

    h.runtime.announce("th-1");
    const capabilities = h.events.find((event) => event.type === "runtime.capabilities");
    expect(capabilities).toBeDefined();
    if (capabilities?.type !== "runtime.capabilities") return;
    expect(capabilities.capabilities.commands.map((command) => command.name)).toContain("model");
    expect(h.events.some((event) => event.type === "runtime.metadata")).toBe(true);
    expect(h.runtime.activeThreadIds()).toEqual(["th-1"]);
  });

  it("审批闭环：字符串命令 → 手机选择 → app-server 确认后关闭", async () => {
    const h = makeHarness();
    await activate(h);

    const approval = h.serverRequest({
      id: "srv-1",
      method: "item/commandExecution/requestApproval",
      params: { itemId: "cmd-1", threadId: "th-1", turnId: "t1", command: "Get-ChildItem D:/repo", cwd: "D:/repo" },
    });

    const requested = h.events.find((event) => event.type === "interaction.requested");
    expect(requested).toBeDefined();
    if (requested?.type !== "interaction.requested") return;
    expect(requested.request).toMatchObject({
      kind: "select",
      runtimeId: `${CODEX_RUNTIME_ID}:th-1`,
      extensionId: "codex",
      toolName: "commandExecution",
    });
    expect(requested.request.argumentSummary).toBe("Get-ChildItem D:/repo");

    // 手机批准 → decision=accept（respond 的结果经由 getter 读取）。
    h.runtime.handleCommand({
      type: "interaction.respond",
      requestId: requested.request.requestId,
      extensionId: "codex",
      response: { kind: "select", value: "0" },
    });
    expect(approval.result).toEqual({ decision: "accept" });
    expect(h.events.some((event) => event.type === "interaction.resolved")).toBe(false);
    h.notify("serverRequest/resolved", { threadId: "th-1", requestId: "srv-1" });
    expect(h.events.some((event) => event.type === "interaction.resolved" && event.requestId === requested.request.requestId)).toBe(true);
  });

  it("审批超时自动 decline 并广播 interaction.cancelled（防 turn 挂死）", async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness();
      await activate(h);
      h.runtime.markStarted();
      h.serverRequest({
        id: "srv-2",
        method: "item/fileChange/requestApproval",
        params: { itemId: "f-1", threadId: "th-1", turnId: "t1" },
      });
      expect(h.runtime.directoryEntries()[0]?.status).toBe("waiting_local_interaction");
      await vi.advanceTimersByTimeAsync(5 * 60 * 1_000 + 1);
      expect(h.events.some((event) => event.type === "interaction.cancelled")).toBe(true);
      expect(h.runtime.directoryEntries()[0]?.status).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("未支持的命令返回 false（host-service 据此回 unsupported_command）", () => {
    const h = makeHarness();
    expect(h.runtime.handleCommand({ type: "file.download", path: "C:/x", offset: 0 })).toBe(false);
  });

  // FT-G02-CODEX: status-only changes cannot retransmit the tree; real option
  // changes still publish and an explicit reconnect announce always replays.
  it("FT-G02 publishes changed menus and forces reconnect replay without status duplicates", async () => {
    const h = makeHarness({ modelList: { data: [
      { id: "one", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { id: "two", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ] } });
    h.runtime.markStarted();
    await activate(h);
    const menus = () => h.events.filter(event => event.type === "runtime.capabilities");
    const count = menus().length;
    h.notify("thread/status/changed", { threadId: "th-1", status: { type: "idle" } });
    h.notify("thread/status/changed", { threadId: "th-1", status: { type: "idle" } });
    expect(menus()).toHaveLength(count);
    h.runtime.handleCommand({ type: "slash.execute", name: "model", args: "two" }, "model-change", "th-1");
    expect(menus()).toHaveLength(count + 1);
    expect(menus().at(-1)!.capabilities.commands.find(command => command.name === "thinking")?.argument?.options?.map(option => option.value)).toEqual(["high"]);
    h.runtime.announce("th-1");
    expect(menus()).toHaveLength(count + 2);
    await h.runtime.stop();
  });

  it("capabilities：activate 时按 thread 粒度广播 runtime.capabilities（命令词表来自后端，APP 不认 agentKind）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    expect(h.events.filter((event) => event.type === "runtime.capabilities")).toHaveLength(0);
    await activate(h, "th-1");
    const caps = h.events.filter((event) => event.type === "runtime.capabilities");
    expect(caps.length).toBeGreaterThanOrEqual(1);
    const event = caps[0];
    if (event?.type !== "runtime.capabilities") throw new Error("unreachable");
    const names = event.capabilities.commands.map((command) => command.name);
    expect(names).toContain("model");
    expect(names).toContain("compact");
    // `/tree` 已接线：选项由当前 thread 的条目图投影，动作映射到 thread/revert。
    expect(names).toContain("tree");
    // 未接线/拿不出的命令不声明（声明即承诺）。
    expect(names).not.toContain("clone");
    // `/quit` 已接线：由 Host 结束本机 TUI 进程兑现。
    expect(names).toContain("quit");
  });

  it("capabilities：必须挂在 codex:<threadId> 上（APP 按该 runtimeId 对 runtime.online 清旧值）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    // 事件出口把 threadId 交给 host-service 拼 runtimeId；capabilities 事件必须带 threadId。
    const caps = h.events.filter((event) => event.type === "runtime.capabilities");
    expect(caps.length).toBeGreaterThanOrEqual(1);
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "model", args: "m" }, "c", "th-1")).toBe(true);
    expect(h.runtime.capabilities().commands.map((c) => c.name)).toContain("model");
  });

  it("capabilities：/model 与 /thinking 发布 select 选项（二级菜单数据源）", async () => {
    const h = makeHarness({
      modelList: {
        data: [
          {
            id: "gpt-5.5",
            displayName: "GPT-5.5",
            description: "Frontier model",
            isDefault: true,
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "Fast" },
              { reasoningEffort: "medium", description: "Balanced" },
              { reasoningEffort: "high", description: "Deep" },
            ],
          },
          { id: "secret-model", displayName: "Secret", hidden: true },
          { id: "gpt-5.4", displayName: "gpt-5.4", supportedReasoningEfforts: [] },
        ],
      },
    });
    h.runtime.markStarted();
    await vi.waitFor(() => {
      expect(h.runtime.capabilities().commands.find((c) => c.name === "model")?.argument?.kind).toBe("select");
    });
    await activate(h, "th-1");

    const model = h.runtime.capabilities().commands.find((c) => c.name === "model");
    expect(model?.argument?.kind).toBe("select");
    const modelOptions = model?.argument?.options ?? [];
    const values = modelOptions.map((o) => o.value);
    expect(values).toEqual(["gpt-5.5", "gpt-5.4"]);
    expect(values).not.toContain("secret-model"); // hidden 不上菜单
    expect(modelOptions[0]).toMatchObject({ label: "GPT-5.5", description: "Frontier model" });

    const thinking = h.runtime.capabilities().commands.find((c) => c.name === "thinking");
    expect(thinking?.argument?.kind).toBe("select");
    const thinkingOptions = thinking?.argument?.options ?? [];
    expect(thinkingOptions.map((o) => o.value)).toEqual(["low", "medium", "high"]);
    expect(thinkingOptions[1]).toMatchObject({ label: "medium", description: "Balanced" });
  });

  it("capabilities：/thinking 选项跟随会话当前模型", async () => {
    const h = makeHarness({
      modelList: {
        data: [
          {
            id: "gpt-5.5",
            displayName: "GPT-5.5",
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
          { id: "gpt-5.4", displayName: "gpt-5.4", supportedReasoningEfforts: [{ reasoningEffort: "minimal" }] },
        ],
      },
    });
    h.runtime.markStarted();
    await activate(h, "th-1");
    // 切到 gpt-5.4：/thinking 的选项应当换成该模型支持的 minimal。
    h.runtime.handleCommand({ type: "slash.execute", name: "model", args: "gpt-5.4" }, "c-model", "th-1");
    const caps = h.events.filter((event) => event.type === "runtime.capabilities").at(-1);
    const thinking = caps?.capabilities.commands.find((c) => c.name === "thinking");
    expect((thinking?.argument?.options ?? []).map((o) => o.value)).toEqual(["minimal"]);
  });

  it("capabilities：model/list 未就绪时 /model /thinking 退回纯文本（降级不报错）", async () => {
    const h = makeHarness({ modelListFails: true });
    h.runtime.markStarted();
    await activate(h, "th-1");
    const model = h.runtime.capabilities().commands.find((c) => c.name === "model");
    expect(model?.argument?.kind).toBe("text");
  });

  it("capabilities：动态发布 Codex skills 和 MCP tools，并在同一菜单中排除 builtin 冲突", async () => {
    const h = makeHarness({
      skillsList: [{
        cwd: "D:/repo",
        errors: [],
        skills: [
          { name: "review", path: "D:/skills/review/SKILL.md", description: "Review code", enabled: true },
          { name: "compact", path: "D:/skills/compact/SKILL.md", description: "Collision", enabled: true },
        ],
      }],
      mcpServerStatusList: [{
        name: "local",
        authStatus: "unsupported",
        resourceTemplates: [],
        resources: [],
        tools: {
          search: { name: "search", description: "Search files", inputSchema: {} },
        },
      }],
    });
    await activate(h);
    await vi.waitFor(() => {
      expect(h.runtime.capabilities().commands.some((command) => command.name === "review")).toBe(true);
    });

    const commands = h.runtime.capabilities().commands;
    expect(commands).toContainEqual(expect.objectContaining({
      name: "review",
      source: "skill",
      argument: { kind: "text", required: false, hint: "[arguments]" },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      name: "mcp:local:search",
      source: "mcp",
      description: "Search files",
    }));
    expect(commands.filter((command) => command.name === "compact")).toHaveLength(1);
  });

  it("slash.execute 动态 skill 使用 Codex skill input，MCP command 调用 mcpServer/tool/call", async () => {
    const h = makeHarness({
      skillsList: [{
        cwd: "D:/repo",
        errors: [],
        skills: [{ name: "review", path: "D:/skills/review/SKILL.md", description: "Review", enabled: true }],
      }],
      mcpServerStatusList: [{
        name: "local",
        authStatus: "unsupported",
        resourceTemplates: [],
        resources: [],
        tools: { search: { name: "search", inputSchema: {} } },
      }],
    });
    await activate(h);
    await vi.waitFor(() => {
      expect(h.runtime.capabilities().commands.some((command) => command.name === "review")).toBe(true);
    });

    expect(h.runtime.handleCommand({
      type: "slash.execute",
      name: "mcp:local:search",
      args: '{"query":"TODO"}',
    }, "c-mcp", "th-1")).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("mcpServer/tool/call", {
        threadId: "th-1",
        server: "local",
        tool: "search",
        arguments: { query: "TODO" },
      });
    });

    h.resolveNext({});
    await vi.waitFor(() => expect(h.events).toContainEqual({ type: "command.result", commandId: "c-mcp", ok: true, status: "success" }));

    // ADR-0049 §6.1：App 带来的身份钉到 turn/start 的 clientUserMessageId，由 app-server 以 clientId 带回。
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "review", args: "changed files", messageId: "app-skill-1" }, "c-skill", "th-1")).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", expect.objectContaining({ clientUserMessageId: "app-skill-1" }));
    });
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", expect.objectContaining({
        threadId: "th-1",
        input: [
          { type: "skill", name: "review", path: "D:/skills/review/SKILL.md" },
          { type: "text", text: "changed files" },
        ],
      }));
    });
  });

  it("slash.execute /model：写会话级覆盖，随后 turn/start 带 model", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "model", args: "gpt-5.5" }, "c-model", "th-1")).toBe(true);
    // /model 立刻回成功回执。
    expect(h.events).toContainEqual({ type: "command.result", commandId: "c-model", ok: true });
    h.runtime.dispatchCommand(`${CODEX_RUNTIME_ID}:th-1`, "c-msg", { type: "user_message", text: "hi" });
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", {
        threadId: "th-1",
        input: [{ type: "text", text: "hi" }],
        model: "gpt-5.5",
      });
    });
  });

  it("slash.execute /model：模型表已缓存时拒绝未知 id（手输路径的早报错）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "model", args: "no-such-model" }, "c-bad", "th-1")).toBe(true);
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: "command.result", commandId: "c-bad", ok: false, status: "failure" }),
    );
  });

  it("slash.execute /thinking：会话级 effort 随 turn/start 带上", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    h.runtime.handleCommand({ type: "slash.execute", name: "thinking", args: "high" }, "c-th", "th-1");
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "runtime.metadata",
      metadata: expect.objectContaining({ thinkingLevel: "high" }),
    }));
    h.runtime.dispatchCommand(`${CODEX_RUNTIME_ID}:th-1`, "c-msg", { type: "user_message", text: "hi" });
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", {
        threadId: "th-1",
        input: [{ type: "text", text: "hi" }],
        effort: "high",
      });
    });
  });

  it("slash.execute /name：走 thread/name/set；无参时不写库、直接回成功", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    // 无参查询：不产生 RPC，直接成功回执。
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "name", args: "" }, "c-name0", "th-1")).toBe(true);
    expect(h.requests).not.toHaveBeenCalledWith("thread/name/set", expect.anything() as unknown);
    // 有参：发 thread/name/set。
    h.runtime.handleCommand({ type: "slash.execute", name: "name", args: "改名" }, "c-name1", "th-1");
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("thread/name/set", { threadId: "th-1", name: "改名" });
    });
  });

  it("slash.execute /compact：走 thread/compact/start", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "compact", args: "" }, "c-cmp", "th-1")).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("thread/compact/start", { threadId: "th-1" });
    });
  });

  it("slash.execute /new：新起一条 thread 并进目录", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "new", args: "" }, "c-new", "th-1")).toBe(true);
    h.resolveNext({ thread: { id: "th-2", cwd: "D:/repo", turns: [] } });
    await vi.waitFor(() => {
      expect(h.runtime.directoryEntries().map((entry) => entry.sessionId)).toContain("th-2");
    });
  });

  it("slash.execute /fork：走 thread/fork 得到新 thread", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "fork", args: "" }, "c-fork", "th-1")).toBe(true);
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("thread/fork", { threadId: "th-1" });
    });
    h.resolveNext({ thread: { id: "th-fork", cwd: "D:/repo", turns: [] } });
    await vi.waitFor(() => {
      expect(h.runtime.directoryEntries().map((entry) => entry.sessionId)).toContain("th-fork");
    });
  });

  /** 带真实 turns 的激活：/tree 的数据源是条目图，空 turns 测不出东西。 */
  async function activateWithTurns(
    h: ReturnType<typeof makeHarness>,
    turns: unknown[],
  ): Promise<void> {
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns } });
    await activating;
  }

  const TREE_TURNS = [
    {
      id: "turn-1",
      items: [
        { type: "userMessage", id: "u1", content: [{ type: "text", text: "第一条问题" }] },
        { type: "commandExecution", id: "c1", command: "ls", status: "completed" },
        { type: "agentMessage", id: "a1", text: "第一条回答" },
      ],
    },
    {
      id: "turn-2",
      items: [
        { type: "userMessage", id: "u2", content: [{ type: "text", text: "第二条问题" }] },
        { type: "agentMessage", id: "a2", text: "第二条回答" },
      ],
    },
  ];

  it("capabilities：/tree 的选项来自当前 thread 的条目图（轮次链 + 当前位置 + 工具默认折叠）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    const tree = h.runtime.capabilities().commands.find((command) => command.name === "tree");
    expect(tree?.argument?.kind).toBe("tree");
    const options = tree?.argument?.options ?? [];
    // 预序的线性链：工具调用及其结果都各自成条目。
    expect(options.map((option) => option.value)).toEqual(["u1", "c1", "c1:result", "a1", "u2", "a2"]);
    expect(options[0]).toMatchObject({
      value: "u1",
      tree: { parentId: null, role: "user", defaultHidden: false, isCurrent: false, isOnActivePath: true },
    });
    // 工具条目用 Pi 的词表 role=toolResult，APP 才会归到「工具」并收进细节。
    expect(options.find((option) => option.value === "c1")).toMatchObject({
      tree: { parentId: "u1", role: "toolResult", defaultHidden: true },
    });
    // 线性链上每个节点的父节点就是前一条；当前位置只落在最后一条。
    expect(options.at(-1)).toMatchObject({
      value: "a2",
      tree: { parentId: "u2", role: "assistant", defaultHidden: false, isCurrent: true },
    });
  });

  it("capabilities：超长会话的 /tree 选项被截断为尾部窗口，保留窗口首条真实 parentId 供手机展示 olderUnread", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    const totalTurns = 600; // 600 turns * 3 entries (u + c + c:result + a = 4 entries) = 2400 entries > CODEX_TREE_MAX_ENTRIES
    const turns = Array.from({ length: totalTurns }, (_, idx) => ({
      id: `turn-${idx}`,
      status: "completed",
      items: [
        { type: "userMessage", id: `u-${idx}`, content: [{ type: "text", text: `问题 ${idx}` }] },
        { type: "commandExecution", id: `c-${idx}`, command: "echo ok", aggregatedOutput: "ok", exitCode: 0, status: "completed" },
        { type: "agentMessage", id: `a-${idx}`, text: `回答 ${idx}` },
      ],
    }));
    await activateWithTurns(h, turns);

    const tree = h.runtime.capabilities().commands.find((command) => command.name === "tree");
    const options = tree?.argument?.options ?? [];
    expect(options).toHaveLength(CODEX_TREE_MAX_ENTRIES);
    expect(options[0]?.tree?.parentId).not.toBeNull();
    expect(options.at(-1)).toMatchObject({
      value: `a-${totalTurns - 1}`,
      tree: { isCurrent: true, isOnActivePath: true },
    });
    expect(codexTreeOptions({ entries: [] })).toEqual([]);
    expect(codexTreeOptions({ entries: [{ entryId: "e-1", parentId: null, type: "message", timestamp: "2026-12-26T00:00:00Z", data: {} }] }, 0)).toEqual([]);
  });

  it("slash.execute /tree <用户消息>：原地 revert 到该轮之前，并回传原文（编辑这条消息并重新开始）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    expect(h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "u2" }, "c-tree", "th-1")).toBe(true);
    await vi.waitFor(() => {
      // 用户消息：丢掉这一轮及其之后；原地截断，不派生新会话。
      expect(h.requests).toHaveBeenCalledWith("thread/revert", { threadId: "th-1", beforeTurnId: "turn-2" });
    });
    // revert 的响应不带 turns，历史得自己重新拉一遍。
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo" } });
    await vi.waitFor(() => {
      expect(h.historyReads).toHaveBeenCalledWith("thread/turns/list", {
        threadId: "th-1",
        itemsView: "full",
        sortDirection: "asc",
        limit: 200,
      });
    });
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => {
      expect(h.events).toContainEqual({
        type: "command.result",
        commandId: "c-tree",
        ok: true,
        status: "success",
        result: { editorText: "第二条问题" },
      });
    });
  });

  it("slash.execute /tree <助手回复>：原地 revert 到它的下一轮，不带原文（从这条回复后继续）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    expect(h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "a1" }, "c-tree", "th-1")).toBe(true);
    await vi.waitFor(() => {
      // a1 属于 turn-1：保留到这一轮，就是从 turn-2 起丢掉。
      expect(h.requests).toHaveBeenCalledWith("thread/revert", { threadId: "th-1", beforeTurnId: "turn-2" });
    });
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo" } });
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledWith("thread/turns/list", expect.anything()));
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => {
      expect(h.events).toContainEqual({
        type: "command.result",
        commandId: "c-tree",
        ok: true,
        status: "success",
      });
    });
  });

  it("tree replay accepts the native order instead of vetoing corrected parents", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    const first = [
      { id: "turn-1", status: "completed", items: [
        { type: "agentMessage", id: "a", text: "a" },
        { type: "agentMessage", id: "b", text: "b" },
      ] },
      { id: "turn-2", status: "completed", items: [{ type: "agentMessage", id: "c", text: "c" }] },
    ];
    await activateWithTurns(h, first);
    const replayed = syncHistory(h);
    expect(replayed?.entries.map((entry) => [entry.entryId, entry.parentId])).toEqual([
      ["a", null], ["b", "a"], ["c", "b"],
    ]);

    expect(h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "a" }, "c-tree", "th-1")).toBe(true);
    await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/revert", {
      threadId: "th-1", beforeTurnId: "turn-2",
    }));
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo" } });
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledWith("thread/turns/list", expect.anything()));
    h.resolveNext({ data: [{ id: "turn-1", status: "completed", items: [
      { type: "agentMessage", id: "b", text: "b" },
      { type: "agentMessage", id: "a", text: "a" },
    ] }] });
    await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
      type: "command.result", commandId: "c-tree", ok: true, status: "success",
    })));
    const finalSnapshot = syncHistory(h);
    expect(finalSnapshot?.entries.map(entry => [entry.entryId, entry.parentId])).toEqual([["b", null], ["a", "b"]]);
    expect(finalSnapshot?.source?.epoch).not.toBe(replayed?.source?.epoch);
  });

  it("reconciles an external thread/reverted notification without issuing another revert", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);
    const revertCount = () => h.requests.mock.calls.filter(([method]) => method === "thread/revert").length;
    const turnsCount = () => h.historyReads.mock.calls.length;

    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(turnsCount()).toBe(1));
    expect(revertCount()).toBe(0);
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({
      cursor: { leafId: "a1" },
      entries: expect.arrayContaining([expect.objectContaining({ entryId: "u1" })]),
    }));
  });

  it("keeps live notifications received during an authoritative replay", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(h.historyReads.mock.calls).toHaveLength(1));
    // The item is delivered while turns/list is in flight. It must be buffered and
    // replayed after the new canonical graph replaces the old one.
    h.notify("item/agentMessage/delta", { threadId: "th-1", turnId: "turn-1", itemId: "live-1", delta: "仍在生成" });
    h.resolveNext({ data: [TREE_TURNS[0]] });

    await vi.waitFor(() => {
      const snapshot = syncHistory(h);
      expect(snapshot).toMatchObject({ cursor: { leafId: "a1" } });
      if (snapshot?.type !== "session.snapshot") return;
      expect(snapshot.live?.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({ messageId: "live-1" }),
          finished: false,
        }),
      ]));
    });
  });

  it("drops a stale external history read when a newer reconcile generation arrives", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(h.historyReads.mock.calls).toHaveLength(1));
    h.notify("thread/reverted", { threadId: "th-1" });
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => expect(h.historyReads.mock.calls).toHaveLength(2));
    h.resolveNext({ data: TREE_TURNS });
    await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({ cursor: { leafId: "a2" } }));
  });

  it("invalidates an in-flight history read when a new native turn starts", async () => {
    const h = makeHarness();
    await activateWithTurns(h, TREE_TURNS);
    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(h.historyReads.mock.calls).toHaveLength(1));
    h.notify("turn/started", { threadId: "th-1", turn: { id: "new-turn", startedAt: 1_800_000_000 } });
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => expect(h.historyReads.mock.calls).toHaveLength(2));
    expect(h.events.filter(event => event.type === "session.patch" && event.source.ready)).toHaveLength(0);
    h.resolveNext({ data: [TREE_TURNS[0], { id: "new-turn", status: "inProgress", startedAt: 1_800_000_000, items: [] }] });
    await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({
      cursor: { leafId: "a1" }, source: { ready: true }, live: { turn: { turnId: "new-turn" } },
    }));
  });

  it("rejects buffered and delayed items from a turn removed by revert", async () => {
    const h = makeHarness();
    await activateWithTurns(h, TREE_TURNS);
    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledWith("thread/turns/list", expect.anything()));
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-2", item: { id: "old-buffered", type: "agentMessage", text: "old" } });
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => expect(syncHistory(h)).toMatchObject({ cursor: { leafId: "a1" }, source: { ready: true } }));
    h.notify("turn/started", { threadId: "th-1", turn: { id: "new-turn", startedAt: 1_800_000_000 } });
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-2", item: { id: "old-delayed", type: "agentMessage", text: "old" } });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-2" } });
    expect(syncHistory(h)).toMatchObject({ cursor: { leafId: "a1" }, live: { turn: { turnId: "new-turn" } } });
  });

  it("keeps newer reconcile state when an older resume response arrives", async () => {
    const h = makeHarness();
    await activateWithTurns(h, TREE_TURNS);
    const resuming = h.runtime.activate({ type: "resume", sessionId: "th-1" });
    h.notify("thread/reverted", { threadId: "th-1" });
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledWith("thread/turns/list", expect.anything()));
    h.resolveNext({ thread: { id: "th-1", cwd: "D:/repo", turns: TREE_TURNS } });
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await resuming;
    expect(syncHistory(h)?.cursor.leafId).toBe("a1");
  });

  it("coalesces duplicate local revert and waits to start a new turn until hydrate completes", async () => {
    const h = makeHarness();
    await activateWithTurns(h, TREE_TURNS);
    h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "u2" }, "tree-1", "th-1");
    h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "u2" }, "tree-2", "th-1");
    await vi.waitFor(() => expect(h.requests.mock.calls.filter(([method]) => method === "thread/revert")).toHaveLength(1));
    h.runtime.handleCommand({ type: "user_message", text: "after revert" }, "send", "th-1");
    expect(h.requests.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(0);
    h.resolveNext({});
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledWith("thread/turns/list", expect.anything()));
    h.resolveNext({ data: [TREE_TURNS[0]] });
    await vi.waitFor(() => expect(h.requests.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1));
    expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "tree-1", ok: true }));
    expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "tree-2", ok: true }));
    h.resolveNext({ turn: { id: "new-turn" } });
  });

  it("slash.execute /tree <最后一条回复>：历史已经停在这一点，不发任何 RPC", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    // a2 属于最后一轮 turn-2：没有"下一轮"可丢，回执成功即可。
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "a2" }, "c-tree", "th-1")).toBe(true);
    expect(h.events).toContainEqual({ type: "command.result", commandId: "c-tree", ok: true, status: "success" });
    expect(h.requests.mock.calls.some(([method]) => method === "thread/revert")).toBe(false);
  });

  it("slash.execute /tree 未知节点：回失败且不发 revert（不猜轮次边界）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    expect(h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "nope" }, "c-tree", "th-1")).toBe(true);
    expect(h.events).toContainEqual({
      type: "command.result",
      commandId: "c-tree",
      ok: false,
      status: "failure",
      error: "未知的历史节点 nope",
    });
    expect(h.requests.mock.calls.some(([method]) => method === "thread/revert")).toBe(false);
  });

  it("slash.execute /tree 无参：只回成功（选项已经随 capabilities 发下去了）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activateWithTurns(h, TREE_TURNS);

    expect(h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "" }, "c-tree", "th-1")).toBe(true);
    expect(h.events).toContainEqual({ type: "command.result", commandId: "c-tree", ok: true, status: "success" });
    expect(h.requests.mock.calls.some(([method]) => method === "thread/revert")).toBe(false);
  });

  it("slash.execute /quit：结束本机 TUI 进程并让该 thread 下线", async () => {
    const endpoint = "ws://127.0.0.1:9996";
    const queue: Array<{ resolve: (v: unknown) => void }> = [];
    const server = {
      request: (method: string) => method === "config/read" ? Promise.resolve({ config: {} })
        : method === "config/batchWrite" ? Promise.resolve({ status: "ok" }) : method === "model/list"
        ? Promise.resolve({ data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] })
        : method === "thread/turns/list" ? Promise.resolve({ data: [] }) : new Promise((res) => queue.push({ resolve: res })),
      notify: vi.fn(),
      endpoint,
    } as unknown as CodexAppServer;
    const events: RuntimeEvent[] = [];
    const kills: Array<{ sessionId: string; endpoint: string }> = [];
    const removed: { reason: string; runtimes: unknown[] }[] = [];
    let terminalEndpoint = "";
    const runtime = new CodexRuntime({
      server,
      onEvent: (event) => events.push(event),
      rolloutRoot: testDirectorySync(join(tmpdir(), "orbis-codex-quit-")),
      openHeadWindow: ({ endpoint }) => { terminalEndpoint = endpoint; },
      killTuiProcesses: ({ sessionId, endpoint: target }) => {
        kills.push({ sessionId, endpoint: target });
        return Promise.resolve(true);
      },
    });
    runtime.markStarted();
    runtime.onOffline = (reason, runtimes) => { removed.push({ reason, runtimes }); };
    const activating = runtime.activate({ type: "resume", sessionId: "th-quit" });
    queue.shift()!.resolve({ thread: { id: "th-quit", cwd: "D:/repo", turns: [{ id: "t1", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] }] }] } });
    await activating;

    expect(runtime.handleCommand({ type: "slash.execute", name: "quit", args: "" }, "c-quit", "th-quit")).toBe(true);
    // SC74: close uses this window's private endpoint, never the shared app-server.
    await vi.waitFor(() => expect(kills).toEqual([{ sessionId: expect.stringMatching(/^terminal:/u), endpoint: terminalEndpoint }]));
    expect(terminalEndpoint).not.toBe(endpoint);
    await vi.waitFor(() => expect(removed).toHaveLength(1));
    expect(events).toContainEqual({ type: "command.result", commandId: "c-quit", ok: true, status: "success" });
    expect(removed[0]!.reason).toContain("/quit");
    expect(removed[0]!.runtimes[0]).toMatchObject({ runtimeId: "codex:th-quit" });
    expect(runtime.directoryEntries()).toEqual([]);
  });

  it("slash.execute 未声明的命令（如 clone）：返回 false → unsupported_command", () => {
    const h = makeHarness();
    h.runtime.markStarted();
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "clone", args: "" })).toBe(false);
  });

  it("slash.execute 缺会话（/model 无活跃 thread）：回 command.result 失败", () => {
    const h = makeHarness();
    expect(h.runtime.handleCommand({ type: "slash.execute", name: "model", args: "x" }, "c1")).toBe(true);
    expect(h.events).toContainEqual({ type: "command.result", commandId: "c1", ok: false, status: "failure", error: "没有活跃的 Codex 会话，请重新激活" });
  });

  it("实现 AgentBackend 端口：kind/isReady/ownsRuntime/directoryEntries 的空壳语义", () => {
    const h = makeHarness();
    expect(h.runtime.kind).toBe("codex");
    expect(h.runtime.isReady()).toBe(false);
    expect(h.runtime.ownsRuntime("codex")).toBe(true);
    expect(h.runtime.ownsRuntime("codex:th-1")).toBe(true);
    expect(h.runtime.ownsRuntime("pi-something")).toBe(false);
    // 没启动/没活跃 thread：空壳不进进程目录（§8.1）。
    expect(h.runtime.directoryEntries()).toEqual([]);
    h.runtime.markStarted();
    expect(h.runtime.isReady()).toBe(true);
    expect(h.runtime.directoryEntries()).toEqual([]);
  });

  it("多 thread 并发：每个活跃 thread 一条进程目录条目，runtimeId 为 codex:<threadId>", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    await activate(h, "th-2");
    const entries = h.runtime.directoryEntries();
    expect(entries.map((entry) => entry.runtimeId)).toEqual([
      `${CODEX_RUNTIME_ID}:th-1`,
      `${CODEX_RUNTIME_ID}:th-2`,
    ]);
    expect(entries.map((entry) => entry.sessionId)).toEqual(["th-1", "th-2"]);
    expect(entries.every((entry) => entry.cwd === "D:/repo")).toBe(true);
    // 命令按 per-thread runtimeId 路由到对应 thread。
    expect(h.runtime.dispatchCommand(`${CODEX_RUNTIME_ID}:th-2`, "c1", { type: "user_message", text: "给二号" })).toBe("handled");
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", {
        threadId: "th-2",
        input: [{ type: "text", text: "给二号" }],
      });
    });
  });

  it("session.sync 回显请求的 syncId（快照按 syncId 关联，自造 id 会被手机丢弃）", async () => {
    const h = makeHarness();
    h.runtime.markStarted();
    await activate(h, "th-1");
    h.events.length = 0;
    expect(h.runtime.handleCommand(
      { type: "session.sync", sessionId: "th-1", syncId: "phone-sync-42", range: "preview" },
      "cmd-1",
      "th-1",
    )).toBe(true);
    const snapshot = h.events.find((event) => event.type === "session.snapshot");
    expect(snapshot).toMatchObject({ sessionId: "th-1", syncId: "phone-sync-42", mode: "replace" });
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "command.result",
      commandId: "cmd-1",
      ok: true,
    }));
  });

  it("旧格式 thread：resume 只给空 turns 时读磁盘 rollout 重建条目图（PascalCase 归一化）", async () => {
    const h = makeHarness();
    mkdirSync(join(h.rolloutRoot, "2026", "07", "17"), { recursive: true });
    writeFileSync(
      join(h.rolloutRoot, "2026", "07", "17", "rollout-2026-07-17T21-58-40-th-old.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "th-old", cwd: "D:/repo" } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", thread_id: "th-old", turn_id: "t1", item: { type: "UserMessage", id: "item-1", content: [{ type: "text", text: "旧会话的提问" }] } },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", thread_id: "th-old", turn_id: "t1", item: { type: "AgentMessage", id: "item-2", content: [{ type: "Text", text: "旧会话的回答" }] } },
        }),
      ].join("\n"),
      "utf8",
    );
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-old" });
    // 旧格式：turns 存在但 items 全空（app-server 不为旧 rollout 注水）。
    h.resolveNext({ thread: { id: "th-old", cwd: "D:/repo", turns: [{ id: "t1", status: "completed", items: [] }] } });
    await activating;
    h.runtime.handleCommand({ type: "session.sync", sessionId: "th-old", syncId: "test-preview", range: "preview" }, "test-command", "th-old");
    const snapshot = h.events.find((event) => event.type === "session.snapshot");
    expect(snapshot?.type === "session.snapshot" ? snapshot.entries.map((entry) => entry.entryId) : []).toEqual(["item-1", "item-2"]);
    // 归一化后正常映射成消息；助手消息的文本从 content[].type="Text"（大写 T）里取回——
    // 旧实现只读 item.text，会得到空串（历史里只剩用户、没有助手）。
    const graph = h.events.find((event) => event.type === "session.snapshot");
    if (graph?.type !== "session.snapshot") return;
    expect(graph.entries[0]).toMatchObject({ data: { message: { role: "user", content: [{ type: "text", text: "旧会话的提问" }] } } });
    expect(graph.entries[1]).toMatchObject({ data: { message: { role: "assistant", content: [{ type: "text", text: "旧会话的回答" }] } } });
  });

  it("旧格式 thread 也开有头窗口（在线必须绑定 TUI 窗口在，否则「没 TUI 却在线」）", async () => {
    const rolloutRoot = testDirectorySync(join(tmpdir(), "orbis-codex-oldwin-"));
    mkdirSync(join(rolloutRoot, "2026", "07", "17"), { recursive: true });
    writeFileSync(
      join(rolloutRoot, "2026", "07", "17", "rollout-2026-07-17T21-58-40-th-old.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "th-old", cwd: "D:/repo" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", thread_id: "th-old", turn_id: "t1", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "q" }] } } }),
      ].join("\n"),
      "utf8",
    );
    const queue: Array<{ resolve: (v: unknown) => void }> = [];
    const server = { request: (method: string) => method === "config/read" ? Promise.resolve({ config: {} }) : method === "config/batchWrite" ? Promise.resolve({ status: "ok" }) : method === "model/list" ? Promise.resolve({ data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] }) : method === "thread/turns/list" ? Promise.resolve({ data: [] }) : new Promise((res) => queue.push({ resolve: res })), notify: vi.fn(), endpoint: "ws://127.0.0.1:9999" } as unknown as CodexAppServer;
    const opened: string[] = [];
    const runtime = new CodexRuntime({
      server,
      onEvent: () => {},
      rolloutRoot,
      openHeadWindow: ({ sessionId }) => { opened.push(sessionId); },
    });
    runtime.markStarted();
    const activating = runtime.activate({ type: "resume", sessionId: "th-old" });
    // 旧格式：turns 存在但 items 全空。
    queue.shift()!.resolve({ thread: { id: "th-old", cwd: "D:/repo", turns: [{ id: "t1", items: [] }] } });
    await activating;
    expect(opened).toEqual(["th-old"]); // 旧格式也开窗：在线⇔有 TUI
  });

  it("新格式 thread（turns 带 items）正常开有头窗口", async () => {
    const rolloutRoot = testDirectorySync(join(tmpdir(), "orbis-codex-openwin-"));
    const queue: Array<{ resolve: (v: unknown) => void }> = [];
    const server = { request: (method: string) => method === "config/read" ? Promise.resolve({ config: {} }) : method === "config/batchWrite" ? Promise.resolve({ status: "ok" }) : method === "model/list" ? Promise.resolve({ data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] }) : method === "thread/turns/list" ? Promise.resolve({ data: [] }) : new Promise((res) => queue.push({ resolve: res })), notify: vi.fn(), endpoint: "ws://127.0.0.1:9998" } as unknown as CodexAppServer;
    const opened: string[] = [];
    const runtime = new CodexRuntime({
      server,
      onEvent: () => {},
      rolloutRoot,
      openHeadWindow: ({ sessionId }) => { opened.push(sessionId); },
    });
    runtime.markStarted();
    const activating = runtime.activate({ type: "resume", sessionId: "th-new" });
    // 新格式：turn 带 item，#replayTurns 能填出条目 → 不是旧格式 → 开窗。
    queue.shift()!.resolve({ thread: { id: "th-new", cwd: "D:/repo", turns: [{ id: "t1", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] }] }] } });
    await activating;
    expect(opened).toEqual(["th-new"]);
  });

  it("TUI 窗口关闭 → 该 thread 下线（onOffline 广播 + 目录移除）", async () => {
    const rolloutRoot = testDirectorySync(join(tmpdir(), "orbis-codex-closewin-"));
    const queue: Array<{ resolve: (v: unknown) => void }> = [];
    const unsubscribe = vi.fn(async () => ({}));
    const server = { request: (method: string) => method === "config/read" ? Promise.resolve({ config: {} })
      : method === "config/batchWrite" ? Promise.resolve({ status: "ok" }) : method === "model/list"
      ? Promise.resolve({ data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] })
      : method === "thread/unsubscribe" ? unsubscribe() : method === "thread/turns/list" ? Promise.resolve({ data: [] }) : new Promise((res) => queue.push({ resolve: res })),
    notify: vi.fn(), endpoint: "ws://127.0.0.1:9997" } as unknown as CodexAppServer;
    // 看门狗：先回报「TUI 在线」（标 seen），再回报「空」（触发下线）。
    const pollResults: Set<string>[] = [new Set(["th-close"]), new Set()];
    let watcherTick: () => void = () => {};
    const origSetInterval = globalThis.setInterval;
    (globalThis as { setInterval: typeof setInterval }).setInterval = ((fn: () => void) => { watcherTick = fn; return 0 as unknown as NodeJS.Timeout; }) as typeof setInterval;
    const removed: { reason: string; runtimes: unknown[] }[] = [];
    let afterRemoveDirectory: unknown[] = [];
    const runtime = new CodexRuntime({
      server,
      onEvent: () => {},
      rolloutRoot,
      openHeadWindow: () => {},
      pollTuiProcesses: () => Promise.resolve(pollResults.shift() ?? new Set<string>()),
    });
    runtime.markStarted();
    runtime.onOffline = (reason, runtimes) => { removed.push({ reason, runtimes }); };
    runtime.onMetadataChange = () => { afterRemoveDirectory = runtime.directoryEntries(); };
    const activating = runtime.activate({ type: "resume", sessionId: "th-close" });
    queue.shift()!.resolve({ thread: { id: "th-close", cwd: "D:/repo", turns: [{ id: "t1", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] }] }] } });
    await activating;
    (globalThis as { setInterval: typeof setInterval }).setInterval = origSetInterval;
    const flush = () => new Promise((r) => setTimeout(r, 20));
    // 第一次 tick：TUI 在线 → 标 seen，不应下线。
    watcherTick();
    await flush();
    expect(removed).toEqual([]);
    // 第二次 tick：TUI 没了 → 下线广播 + 目录清空。
    watcherTick();
    await flush();
    expect(removed).toHaveLength(1);
    expect(removed[0]!.reason).toContain("已关闭");
    expect(removed[0]!.runtimes[0]).toMatchObject({ runtimeId: "codex:th-close" });
    expect(afterRemoveDirectory).toEqual([]);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("turn 进行中收到 followUp：入队（message.queued accepted），turn/completed 后补跑", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.runtime.handleCommand({ type: "user_message", text: "第一条" }, "c1");
    h.resolveNext({ turn: { id: "turn-1" } });
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000 } });

    h.runtime.handleCommand(
      { type: "user_message", text: "第二条", messageId: "q1", delivery: "followUp" },
      "c2",
    );
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "message.queued",
      queueId: "q1",
      delivery: "followUp",
      state: "accepted",
    }));

    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000, durationMs: 1_234 } });
    await vi.waitFor(() => {
      // 排队消息补跑时同样钉 clientUserMessageId，气泡仍以 App 的 messageId 上屏。
      expect(h.requests).toHaveBeenCalledWith("turn/start", expect.objectContaining({
        threadId: "th-1",
        input: [{ type: "text", text: "第二条" }],
        clientUserMessageId: "q1",
      }));
    });
    expect(h.events).not.toContainEqual(expect.objectContaining({ type: "message.queued", queueId: "q1", state: "delivered" }));
    h.resolveNext({ turn: { id: "turn-2" } });
    await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
      type: "message.queued", queueId: "q1", state: "delivered",
    })));
  });

  it("turn 进行中收到无 delivery 的消息：拒绝并回 command.result（runtime_busy）", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.runtime.handleCommand({ type: "user_message", text: "占用中" }, "c1");
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000 } });
    h.runtime.handleCommand({ type: "user_message", text: "插不进来" }, "c2");

    expect(h.events).toContainEqual(expect.objectContaining({
      type: "command.result",
      commandId: "c2",
      ok: false,
      error: "runtime_busy",
    }));
  });

  it("steer：打断当前 turn 并插队，turn/completed 后立即开跑插队的消息", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.runtime.handleCommand({ type: "user_message", text: "跑偏了" }, "c1");
    h.resolveNext({ turn: { id: "turn-1" } });
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000 } });

    h.runtime.handleCommand(
      { type: "user_message", text: "纠正方向", messageId: "s1", delivery: "steer" },
      "c2",
    );
    // steer 立即打断当前 turn。
    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/interrupt", { threadId: "th-1", turnId: "turn-1" });
    });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000, durationMs: 1_234 } });

    await vi.waitFor(() => {
      expect(h.requests).toHaveBeenCalledWith("turn/start", {
        threadId: "th-1",
        input: [{ type: "text", text: "纠正方向" }],
        clientUserMessageId: "s1",
      });
    });
  });

  it("user_message.cancel 撤回排队消息：message.queued cancelled + command.result", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.runtime.handleCommand({ type: "user_message", text: "占用中" }, "c1");
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000 } });
    h.runtime.handleCommand(
      { type: "user_message", text: "反悔了", messageId: "q9", delivery: "followUp" },
      "c2",
    );
    h.runtime.handleCommand({ type: "user_message.cancel", messageId: "q9" }, "c3");

    expect(h.events).toContainEqual(expect.objectContaining({
      type: "message.queued",
      queueId: "q9",
      state: "cancelled",
    }));
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "command.result",
      commandId: "c3",
      ok: true,
      status: "cancelled",
    }));

    // turn 结束后不再补跑被撤回的消息。
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-1", startedAt: 1_800_000_000, durationMs: 1_234 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.requests).not.toHaveBeenCalledWith("turn/start", expect.objectContaining({
      input: [{ type: "text", text: "反悔了" }],
    }));
  });

  it("turn/start 失败：回 command.result 失败 + isError 的 message.finished", async () => {
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;

    h.runtime.handleCommand({ type: "user_message", text: "会失败的" }, "c-err");
    // 在途请求就是刚才的 turn/start：让它失败。
    h.rejectNext(new Error("boom"));
    await vi.waitFor(() => {
      expect(h.events).toContainEqual(expect.objectContaining({
        type: "command.result",
        commandId: "c-err",
        ok: false,
      }));
    });
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "message.finished",
      message: expect.objectContaining({ role: "user", isError: true }),
    }));
  });

  it("app-server 退出：thread 清空、isReady 落回 false、onOffline 收到原因与退出前目录", async () => {
    const h = makeHarness();
    const offline: Array<{ reason: string; runtimes: string[] }> = [];
    h.runtime.onOffline = (reason, runtimes) => offline.push({ reason, runtimes: runtimes.map((r) => r.runtimeId) });
    await activate(h);
    h.runtime.markStarted();
    expect(h.runtime.hasActiveThread).toBe(true);

    (h.server.onExit as (code: number | null) => void)(1);
    expect(h.runtime.hasActiveThread).toBe(false);
    expect(h.runtime.isReady()).toBe(false);
    expect(offline).toHaveLength(1);
    expect(offline[0]?.reason).toContain("已退出");
    expect(offline[0]?.runtimes).toEqual([`${CODEX_RUNTIME_ID}:th-1`]);
  });
});

/**
 * 有头窗口的启动命令是纯拼接，不必真开窗：把 `-EncodedCommand` 解回来断言，
 * 这也正是窗口里 powershell 实际执行的内容。
 */
describe("codexHeadWindowLaunch", () => {
  const sessionId = "01a0a5f7-632e-7182-9269-42cf23932203";
  const launch = codexHeadWindowLaunch({ cwd: "D:/repo", sessionId, endpoint: "ws://127.0.0.1:58322" });
  const script = Buffer.from(launch.argumentLine.split(" ").at(-1) ?? "", "base64").toString("utf16le");

  // WIN-CONSOLE-01：由系统默认终端打开，不经 wt.exe；提权配置文件会让 wt 把整条命令当成一个程序名。
  it("在默认终端窗口里运行 powershell -EncodedCommand", () => {
    expect(launch).toMatchObject({ file: "powershell.exe", cwd: "D:/repo" });
    expect(launch.argumentLine).toMatch(/^-NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/u);
  });

  it("窗口壳不带 -NoExit：codex 退出后窗口必须跟着走，不留残壳窗", () => {
    expect(launch.argumentLine).not.toContain("-NoExit");
    // 必须 `exit 0`：默认终端是 Windows Terminal 时，closeOnExit 缺省只对退出码 0 关窗格。
    expect(script.trimEnd().endsWith("exit 0")).toBe(true);
  });

  it("先等 rollout 落盘再 attach 到本 app-server 的 thread", () => {
    expect(script).toContain("$env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE = $null");
    expect(script).toContain("Get-ChildItem");
    expect(script).toContain(`'*${sessionId}*'`);
    expect(script).toContain(`codex '-c' 'check_for_update_on_startup=false' resume '${sessionId}' --remote 'ws://127.0.0.1:58322'`);
  });

  it("使用 app-server 的精确 CLI 入口，避免 PATH 上的旧 Codex 被 TUI 选中", () => {
    const exact = codexHeadWindowLaunch({
      cwd: "D:/repo",
      sessionId,
      endpoint: "ws://127.0.0.1:58322",
      codexCommand: {
        command: "C:/nvm4w/nodejs/node.exe",
        prefixArgs: ["C:/nvm4w/nodejs/node_modules/@openai/codex/bin/codex.js"],
      },
    });
    const exactScript = Buffer.from(exact.argumentLine.split(" ").at(-1) ?? "", "base64").toString("utf16le");
    expect(exactScript).toContain(
      `& 'C:/nvm4w/nodejs/node.exe' 'C:/nvm4w/nodejs/node_modules/@openai/codex/bin/codex.js' '-c' 'check_for_update_on_startup=false' resume '${sessionId}'`,
    );
    expect(exactScript).not.toContain("Get-Command codex");
  });

  it("只有「找不到 codex」才留在原地报错（不闪退）", () => {
    expect(script).toContain("Get-Command codex");
    expect(script).toContain("Read-Host");
  });
});

/**
 * SC74: TUI selection replies identify the window that actually switched.
 * Global broadcasts cannot change cards. Watchdog and /quit retain that window's
 * private endpoint across /new and /resume.
 */
describe("CodexRuntime TUI 切换会话", () => {
  const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));

  /** 与 makeHarness 同思路，但带 endpoint + openHeadWindow 注入（切换检测的前提是有窗口）。 */
  function makeSwitchHarness() {
    const events: RuntimeEvent[] = [];
    const queue: Array<{ resolve: (v: unknown) => void }> = [];
    const opened: string[] = [];
    const offline: { reason: string; runtimeIds: string[] }[] = [];
    const pollResults: Set<string>[] = [];
    const nativeTurns = new Map<string, unknown[]>();
    const windows: Array<{ select: (thread: Record<string, unknown>) => void; endpoint: string; selectedThreadId: string | undefined; pending: boolean }> = [];
    const kills = vi.fn(async () => true);
    const server = {
      request: (method: string, params?: { threadId?: string }): Promise<unknown> => {
        if (method === "config/read") return Promise.resolve({ config: {} });
        if (method === "config/batchWrite") return Promise.resolve({ status: "ok" });
        if (method === "model/list") {
          return Promise.resolve({ data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] });
        }
        if (method === "skills/list" || method === "mcpServerStatus/list") return Promise.resolve({ data: [] });
        if (method === "thread/unsubscribe") return Promise.resolve({});
        if (method === "thread/turns/list") return Promise.resolve({ data: nativeTurns.get(params?.threadId ?? "") ?? [] });
        return new Promise((resolve) => queue.push({ resolve: value => {
          const thread = (value as { thread?: { id: string; turns?: unknown[] } }).thread;
          if (thread) nativeTurns.set(thread.id, thread.turns ?? []);
          resolve(value);
        } }));
      },
      notify: vi.fn(),
      endpoint: "ws://127.0.0.1:9931",
      codexCommand: { command: "node.exe", prefixArgs: ["codex.js"] },
    } as unknown as CodexAppServer;
    const rolloutRoot = testDirectorySync(join(tmpdir(), "orbis-codex-switch-"));
    // 捕获看门狗 tick：#startHeadWatcher 在 activate 内部调用，覆盖窗必须盖到那之后。
    let watcherTick: () => void = () => {};
    const origSetInterval = globalThis.setInterval;
    (globalThis as { setInterval: typeof setInterval }).setInterval = ((fn: () => void) => {
      watcherTick = fn;
      return 0 as unknown as NodeJS.Timeout;
    }) as typeof setInterval;
    const runtime = new CodexRuntime({
      server,
      onEvent: (event) => events.push(event),
      rolloutRoot,
      openHeadWindow: ({ sessionId }) => { opened.push(sessionId); },
      pollTuiProcesses: () => Promise.resolve(pollResults.shift() ?? new Set(["th-1"])),
      killTuiProcesses: kills,
      createTerminalConnection: async ({ onThread }: CodexTerminalConnectionInput) => {
        const window = {
          endpoint: `ws://127.0.0.1:19931/terminal-${windows.length}`,
          selectedThreadId: undefined as string | undefined,
          pending: false,
          select: (thread: Record<string, unknown>) => { window.selectedThreadId = String(thread.id); onThread(thread); },
        };
        windows.push(window);
        return { endpoint: window.endpoint, get selectedThreadId() { return window.selectedThreadId; },
          get selectionPending() { return window.pending; }, acquireClose: () => () => {}, close: async () => {} };
      },
    });
    runtime.markStarted();
    runtime.onOffline = (reason, runtimes) => {
      offline.push({ reason, runtimeIds: runtimes.map((r) => r.runtimeId) });
    };
    const notify = (method: string, params: unknown) => {
      (server.onNotification as unknown as (m: string, p: unknown) => void)(method, params);
    };
    const activateDefault = async () => {
      const activating = runtime.activate({ type: "resume", sessionId: "th-1" });
      queue.shift()!.resolve({
        thread: {
          id: "th-1",
          cwd: "D:/repo",
          turns: [{ id: "t1", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] }] }],
        },
      });
      await activating;
      (globalThis as { setInterval: typeof setInterval }).setInterval = origSetInterval;
    };
    return { runtime, events, queue, offline, opened, pollResults, notify, activateDefault, windows, kills, select: (thread: Record<string, unknown>, index = 0) => windows[index]!.select(thread), watcher: () => watcherTick() };
  }

  it("shim 终端由自身选择响应接入，不要求预先落盘 rollout", async () => {
    const h = makeSwitchHarness();
    const launch = await h.runtime.prepareTerminalLaunch("D:/terminal-repo");
    expect(launch).toEqual({ endpoint: h.windows[0]!.endpoint, command: "node.exe", prefixArgs: ["codex.js", "-C", "D:/terminal-repo"] });

    h.select({ id: "th-terminal", cwd: "D:/terminal-repo" });
    await vi.waitFor(() => expect(h.queue.length).toBeGreaterThan(0));
    h.queue.shift()!.resolve({ thread: { id: "th-terminal", cwd: "D:/terminal-repo", turns: [] } });
    await flush();

    expect(h.events).toContainEqual(expect.objectContaining({
      type: "runtime.metadata",
      metadata: expect.objectContaining({ runtimeId: "codex:th-terminal", cwd: "D:/terminal-repo" }),
    }));
    expect(h.offline).toEqual([]);
    h.pollResults.push(new Set(["__orbis_remote_tui__"]));
    h.watcher();
    await flush();
    expect(h.offline).toEqual([]);
    h.pollResults.push(new Set());
    h.watcher();
    await flush();
    expect(h.offline).toHaveLength(1);
  });

  it("TUI 切到已登记的桌面 thread 时终端后端不认领它", async () => {
    const h = makeSwitchHarness();
    await h.activateDefault();
    h.runtime.seedDesktopThreads(["desktop-thread"]);
    h.select({ id: "desktop-thread", cwd: "D:/repo" });
    await flush();
    expect(h.offline.map(item => item.runtimeIds)).toEqual([["codex:th-1"]]);
    expect(h.runtime.directoryEntries()).toEqual([]);
    expect(h.queue).toEqual([]);
  });

  it("TUI 子代理的广播和 item 通知不会替换或创建用户会话", async () => {
    const h = makeSwitchHarness();
    await h.activateDefault();
    h.events.length = 0;

    const source = { subAgent: { thread_spawn: { depth: 1, parent_thread_id: "th-1" } } };
    h.notify("thread/started", { thread: { id: "th-subagent", cwd: "D:/repo", source } });
    await flush();
    expect(h.offline).toEqual([]);
    await vi.waitFor(() => expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1"]));
    expect(h.queue).toEqual([]);

    h.notify("thread/status/changed", { threadId: "th-subagent", status: { type: "idle" } });
    await flush();
    // A known child updates its parent task list directly, never triggering TUI adoption.
    expect(h.queue).toEqual([]);
    expect(h.events.filter(event => event.type === "execution.tasks").at(-1)).toMatchObject({
      tasks: { availability: "unknown", truncated: true, items: [{ id: "th-subagent", status: "idle" }] },
    });
    expect(h.offline).toEqual([]);
    await vi.waitFor(() => expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1"]));

    h.notify("item/started", { threadId: "th-subagent", item: { id: "child-item", type: "agentMessage", text: "内部任务" } });
    expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1"]);
    expect(h.queue).toEqual([]);
  });
  it("TUI /new 的成功响应只替换该窗口的会话且不重开窗口", async () => {
    const h = makeSwitchHarness();
    await h.activateDefault();
    expect(h.opened).toEqual(["th-1"]);
    h.events.length = 0;

    // ephemeral 线程（标题生成、/side、review fork、临时子代理）不算切换：它 path=null、
    // 不收 thread/turns/list，收编过去会让手机连到一个拉不出历史的空会话、真会话被下线。
    h.notify("thread/started", { thread: { id: "th-title", cwd: "D:/repo", ephemeral: true, path: null } });
    await flush();
    expect(h.offline).toEqual([]);
    expect(h.queue).toEqual([]); // 连探询都不用发
    expect(h.events).toEqual([]);

    // The TUI selects /new on its own connection; the response includes cwd.
    h.select({ id: "th-tui-new", cwd: "D:/repo2" });
    // Host subscribes to that confirmed thread without inferring a source window.
    await vi.waitFor(() => {
      expect(h.queue.length).toBeGreaterThan(0);
    });
    h.queue.shift()!.resolve({
      thread: { id: "th-tui-new", cwd: "D:/repo2",
        turns: [{ id: "t9", items: [{ type: "userMessage", id: "u9", content: [{ type: "text", text: "TUI 里说的" }] }] }],
      },
    });
    await flush();

    expect(h.offline).toHaveLength(1);
    expect(h.offline[0]!.reason).toContain("已切换");
    expect(h.offline[0]!.runtimeIds).toEqual(["codex:th-1"]);
    expect(h.events).toContainEqual(expect.objectContaining({
      type: "runtime.metadata",
      metadata: expect.objectContaining({ runtimeId: "codex:th-tui-new", cwd: "D:/repo2" }),
    }));
    expect(h.events.some((event) => event.type === "session.snapshot")).toBe(false);
    // 不重开窗口：窗口就是原来那个。
    expect(h.opened).toEqual(["th-1"]);

    // The private endpoint stays unchanged across /new, including watchdog polls.
    h.watcher();
    await flush();
    expect(h.offline).toHaveLength(1);
    h.pollResults.push(new Set());
    h.watcher();
    await flush();
    expect(h.offline).toHaveLength(2);
    expect(h.offline[1]!.runtimeIds).toEqual(["codex:th-tui-new"]);
  });

  it("TUI /resume 由该连接的成功响应确定目标与目录", async () => {
    const h = makeSwitchHarness();
    await h.activateDefault();
    h.events.length = 0;
    h.select({ id: "th-other", cwd: "D:/repo3" });
    await vi.waitFor(() => expect(h.queue.length).toBeGreaterThan(0));
    h.queue.shift()!.resolve({ thread: { id: "th-other", cwd: "D:/repo3", turns: [] } });
    await flush();
    expect(h.offline).toHaveLength(1);
    expect(h.offline[0]!.runtimeIds).toEqual(["codex:th-1"]);
    expect(h.events).toContainEqual(expect.objectContaining({ type: "runtime.metadata",
      metadata: expect.objectContaining({ runtimeId: "codex:th-other", cwd: "D:/repo3" }) }));
  });

  it("Host 自己 activate 的全局广播不改变终端归属", async () => {
    const h = makeSwitchHarness();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-2" });
    // 广播先于 RPC 响应到达（此刻 th-2 还没进 #threads）。
    h.notify("thread/started", { thread: { id: "th-2", cwd: "D:/repo" } });
    h.queue.shift()!.resolve({ thread: { id: "th-2", cwd: "D:/repo", turns: [] } });
    await activating;
    await flush();
    expect(h.offline).toEqual([]);
    // 收编路径没有发起任何请求（queue 只被 activate 的 thread/resume 用过一次）。
    expect(h.queue).toHaveLength(0);
  });

  it("没有 TUI 窗口时未托管 thread 的通知直接忽略", async () => {
    // makeHarness 的假 server 没有 endpoint → #openHeadWindow 早退 → #headWindows 为空。
    const h = makeHarness();
    await activate(h);
    h.events.length = 0;
    h.notify("thread/started", { thread: { id: "th-stray", cwd: "D:/x" } });
    await flush();
    expect(h.events.some((event) =>
      event.type === "runtime.metadata"
      && (event as { metadata?: { runtimeId?: string } }).metadata?.runtimeId === "codex:th-stray",
    )).toBe(false);
    expect(h.historyReads).not.toHaveBeenCalledWith("thread/turns/list", expect.anything());
  });

  // SC74: Global app-server broadcasts do not identify a terminal window; adopting
  // one by recent activity must never remove a real card or redirect its close.
  it("多窗口收到无来源的全局广播时保留原卡片和关闭归属", async () => {
    const h = makeSwitchHarness();
    await h.activateDefault();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-2" });
    h.queue.shift()!.resolve({ thread: { id: "th-2", cwd: "D:/repo", turns: [] } });
    await activating;
    for (let repeat = 0; repeat < 3; repeat++) {
      h.notify("thread/started", { thread: { id: "closed-old", cwd: "D:/repo" } });
      h.notify("thread/status/changed", { threadId: "closed-old", status: { type: "idle" } });
    }
    await flush();
    expect(h.offline).toEqual([]);
    expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1", "th-2"]);
    expect(h.queue).toEqual([]);
    h.runtime.handleCommand({ type: "slash.execute", name: "quit", args: "" }, "close-2", "th-2");
    await vi.waitFor(() => expect(h.kills).toHaveBeenCalledExactlyOnceWith({
      sessionId: expect.stringMatching(/^terminal:/u), endpoint: h.windows[1]!.endpoint,
    }));
    await vi.waitFor(() => expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1"]));
  });

  // SC74: Selection evidence has to win before asynchronous history hydration.
  it("只把实际切换的窗口过户，过户未完成时拒绝关闭旧卡片", async () => {
    const h = makeSwitchHarness(); await h.activateDefault();
    const activating = h.runtime.activate({ type: "resume", sessionId: "th-2" });
    h.queue.shift()!.resolve({ thread: { id: "th-2", cwd: "D:/repo", turns: [] } });
    await activating;
    h.notify("thread/name/updated", { threadId: "th-1", threadName: "recently active" });
    h.select({ id: "actual-new", cwd: "D:/repo" }, 1);
    h.runtime.handleCommand({ type: "slash.execute", name: "quit", args: "" }, "stale-close", "th-2");
    await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
      type: "command.result", commandId: "stale-close", ok: false,
    })));
    expect(h.kills).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.queue).toHaveLength(1));
    h.queue.shift()!.resolve({ thread: { id: "actual-new", cwd: "D:/repo", turns: [] } });
    await flush();
    expect(h.offline.map(item => item.runtimeIds)).toEqual([["codex:th-2"]]);
    expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1", "actual-new"]);
    h.runtime.handleCommand({ type: "slash.execute", name: "quit", args: "" }, "close-new", "actual-new");
    await vi.waitFor(() => expect(h.kills).toHaveBeenCalledExactlyOnceWith({
      sessionId: expect.stringMatching(/^terminal:/u), endpoint: h.windows[1]!.endpoint,
    }));
    await vi.waitFor(() => expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["th-1"]));
  });

  // SC74: A slow subscribe must not resurrect a thread after its window has
  // selected another one. Each completion still belongs to its original view.
  it("连续切换时迟到的历史响应不会让旧卡片重新出现", async () => {
    const h = makeSwitchHarness(); await h.activateDefault();
    h.select({ id: "slow-old", cwd: "D:/repo" });
    await vi.waitFor(() => expect(h.queue).toHaveLength(1));
    const old = h.queue.shift()!;
    h.select({ id: "current", cwd: "D:/repo" });
    await vi.waitFor(() => expect(h.queue).toHaveLength(1));
    h.queue.shift()!.resolve({ thread: { id: "current", cwd: "D:/repo", turns: [] } });
    await flush();
    const beforeLate = h.events.length;
    old.resolve({ thread: { id: "slow-old", cwd: "D:/repo", turns: [] } });
    await flush();
    expect(h.runtime.directoryEntries().map(entry => entry.sessionId)).toEqual(["current"]);
    expect(h.events.slice(beforeLate).filter(event => event.type === "runtime.metadata" && event.metadata.runtimeId === "codex:slow-old")).toEqual([]);
  });
});


describe("Codex Host-owned turn capture boundary", () => {
  it("does not dispatch turn/start until capture completes, and captures queued work only when dispatched", async () => {
    const h = makeHarness(); await activate(h);
    let release!: () => void;
    const before = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    h.runtime.beforeFileChangeTurn = before;
    h.runtime.handleCommand({ type: "user_message", text: "first", messageId: "request-1" }, "send-1", "th-1");
    await vi.waitFor(() => expect(before).toHaveBeenCalledOnce());
    expect(h.requests.mock.calls.filter(call => call[0] === "turn/start")).toHaveLength(0);
    release();
    await vi.waitFor(() => expect(h.requests.mock.calls.filter(call => call[0] === "turn/start")).toHaveLength(1));
    h.resolveNext({ turn: { id: "turn-1" } });
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-1" } });
    h.runtime.handleCommand({ type: "user_message", text: "next", delivery: "followUp", messageId: "request-2" }, "send-2", "th-1");
    expect(before).toHaveBeenCalledOnce();
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-1", item: { type: "agentMessage", id: "canonical-answer", text: "done" } });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-1", status: "completed" } });
    expect([...h.events].reverse().find(event => event.type === "turn.finished")).toMatchObject({ persistedMessageId: "canonical-answer", outcome: "completed" });
    await vi.waitFor(() => expect(before).toHaveBeenCalledTimes(2));
    expect(h.requests.mock.calls.filter(call => call[0] === "turn/start")).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(h.requests.mock.calls.filter(call => call[0] === "turn/start")).toHaveLength(2));
    h.resolveNext({ turn: { id: "turn-2" } });
    h.server.onExit?.(0);
  });

  it("anchors the review card on the final agent message even while it waits behind an uncommitted item", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "turn-1" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-1", item: { type: "agentMessage", id: "commentary", text: "checking" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-1", item: { type: "reasoning", id: "rs-1", summary: ["plan"] } });
    // A started item that never reports completion keeps every later completion out of entries.
    h.notify("item/started", { threadId: "th-1", turnId: "turn-1", item: { type: "reasoning", id: "rs-stuck" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-1", item: { type: "agentMessage", id: "final-answer", text: "done" } });
    h.notify("item/completed", { threadId: "th-1", turnId: "turn-1", item: { type: "reasoning", id: "rs-2", summary: ["after"] } });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "turn-1", status: "completed" } });
    expect([...h.events].reverse().find(event => event.type === "turn.finished")).toMatchObject({ persistedMessageId: "final-answer" });
    h.server.onExit?.(0);
  });
});


describe("Codex all-state input lifecycle (AIN-04)", () => {
  const queued = (h: ReturnType<typeof makeHarness>, id: string) => h.events.filter((event): event is Extract<RuntimeEvent, { type: "message.queued" }> => event.type === "message.queued" && event.queueId === id);
  const startCalls = (h: ReturnType<typeof makeHarness>) => h.requests.mock.calls.filter(call => call[0] === "turn/start");
  const compact = (h: ReturnType<typeof makeHarness>, withTurn = false) => {
    if (withTurn) h.notify("turn/started", { threadId: "th-1", turn: { id: "compact-turn" } });
    h.notify("item/started", { threadId: "th-1", turnId: "compact-turn", item: { id: "compact-item", type: "contextCompaction" } });
  };
  const completeCompact = (h: ReturnType<typeof makeHarness>) => h.notify("item/completed", {
    threadId: "th-1", turnId: "compact-turn", item: { id: "compact-item", type: "contextCompaction" },
  });

  it.each([false, true])("defers standalone compaction input and preserves attachments (desktop=%s)", async desktop => {
    const h = makeHarness({ desktop }); await activate(h); compact(h);
    h.runtime.handleCommand({ type: "user_message", text: "with file", messageId: "phone", attachments: ["/tmp/input.png"] }, "send", "th-1");
    expect(startCalls(h)).toHaveLength(0);
    expect(queued(h, "phone").at(-1)).toMatchObject({ state: "accepted", delivery: "followUp" });
    completeCompact(h);
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    expect(startCalls(h)[0]?.[1]).toMatchObject({ clientUserMessageId: "phone", input: [{ type: "text", text: "with file\n\n附件路径：\n/tmp/input.png" }] });
    expect(queued(h, "phone").at(-1)?.state).toBe("accepted");
    h.resolveNext({ turn: { id: "next" } });
    await vi.waitFor(() => expect(queued(h, "phone").at(-1)?.state).toBe("delivered"));
    h.server.onExit?.(0);
  });

  it.each(["idle-first", "compaction-first"])("drains without turn/completed, respecting both native conditions (%s)", async order => {
    const h = makeHarness(); await activate(h); compact(h, true);
    h.runtime.handleCommand({ type: "user_message", text: "later", messageId: "phone", delivery: "followUp" }, "send", "th-1");
    const idle = () => h.notify("thread/status/changed", { threadId: "th-1", status: { type: "idle" } });
    if (order === "idle-first") idle(); else completeCompact(h);
    await Promise.resolve(); expect(startCalls(h)).toHaveLength(0);
    if (order === "idle-first") completeCompact(h); else idle();
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    h.resolveNext({ turn: { id: "next" } }); h.server.onExit?.(0);
  });

  it("reserves one start through async capture and continues after a queued admission failure", async () => {
    const h = makeHarness(); await activate(h);
    let release!: () => void;
    const before = vi.fn().mockRejectedValueOnce(new Error("capture failed")).mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    h.runtime.beforeFileChangeTurn = before;
    h.notify("turn/started", { threadId: "th-1", turn: { id: "active" } });
    for (const id of ["one", "two", "three"]) h.runtime.handleCommand({ type: "user_message", text: id, messageId: id, delivery: "followUp" }, id, "th-1");
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "active", status: "completed" } });
    await vi.waitFor(() => expect(before).toHaveBeenCalledTimes(2));
    expect(queued(h, "one").at(-1)).toMatchObject({ state: "rejected", error: "capture failed" });
    expect(startCalls(h)).toHaveLength(0);
    expect(queued(h, "three").at(-1)?.state).toBe("accepted");
    release(); await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    h.resolveNext({ turn: { id: "two-turn" } });
    await vi.waitFor(() => expect(queued(h, "two").at(-1)?.state).toBe("delivered"));
    expect(before).toHaveBeenCalledTimes(2);
    h.server.onExit?.(0);
  });

  it.each([false, true])("exposes native start failure/unknown and replays the queue outcome (unknown=%s)", async unknown => {
    const h = makeHarness(); await activate(h); compact(h);
    h.runtime.handleCommand({ type: "user_message", text: "later", messageId: "phone" }, "send", "th-1");
    completeCompact(h); await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    h.rejectNext(unknown ? new CodexRequestError("lost reply", "unconfirmed") : new Error("denied"));
    await vi.waitFor(() => expect(queued(h, "phone").at(-1)?.state).toBe(unknown ? "unconfirmed" : "rejected"));
    expect(queued(h, "phone").some(event => event.state === "delivered")).toBe(false);
    if (unknown) {
      await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalled());
      h.resolveNext({ data: [{ id: "accepted", status: "completed", items: [{ id: "native-user", type: "userMessage", clientId: "phone", content: [{ type: "text", text: "later" }] }] }] });
      await vi.waitFor(() => expect(queued(h, "phone").at(-1)?.state).toBe("delivered"));
    }
    h.runtime.handleCommand({ type: "session.sync", sessionId: "th-1", syncId: "recover", range: "preview" }, "sync", "th-1");
    expect(h.events.filter(event => event.type === "delivery.snapshot").at(-1)?.items).toContainEqual(expect.objectContaining({ queueId: "phone", state: unknown ? "delivered" : "rejected" }));
    expect(startCalls(h)).toHaveLength(1);
    h.server.onExit?.(0);
  });

  it("uses positive native message evidence even when its turn/start reply is lost", async () => {
    const h = makeHarness(); await activate(h);
    h.runtime.beforeFileChangeTurn = vi.fn(async () => {});
    const failed = vi.fn(async () => {}); h.runtime.fileChangeTurnFailed = failed;
    h.runtime.handleCommand({ type: "user_message", text: "observed", messageId: "phone" }, "send", "th-1");
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    h.notify("item/started", { threadId: "th-1", turnId: "native-turn", item: { type: "userMessage", id: "native-user", clientId: "phone", content: [{ type: "text", text: "observed" }] } });
    h.rejectNext(new CodexRequestError("lost reply", "unconfirmed"));
    await vi.waitFor(() => expect(h.events.filter(event => event.type === "command.result" && event.commandId === "send").at(-1)).toMatchObject({ ok: true, status: "success" }));
    expect(h.historyReads).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    h.runtime.handleCommand({ type: "user_message", text: "duplicate", messageId: "phone", delivery: "followUp" }, "duplicate", "th-1");
    expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "duplicate", status: "message_id_conflict" }));
    h.server.onExit?.(0);
  });

  it("keeps stop pending until the same native turn confirms interruption and rejects idle stops", async () => {
    const h = makeHarness(); await activate(h);
    h.runtime.handleCommand({ type: "stop" }, "idle-stop", "th-1");
    expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "idle-stop", status: "not_cancelable" }));
    h.notify("turn/started", { threadId: "th-1", turn: { id: "active" } });
    h.runtime.handleCommand({ type: "stop" }, "stop", "th-1");
    h.resolveNext({}); await Promise.resolve();
    expect(h.events.filter(event => event.type === "command.result" && event.commandId === "stop").at(-1)).toMatchObject({ status: "pending" });
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "active", status: "interrupted" } });
    expect(h.events.filter(event => event.type === "command.result" && event.commandId === "stop").at(-1)).toMatchObject({ ok: true, status: "success" });
    h.server.onExit?.(0);
  });

  it("recovers a missed interruption only for the live turn on reconnect", async () => {
    const h = makeHarness(); await activate(h);
    const turn = { id: "active", startedAt: 1_700_000_000 };
    h.notify("turn/started", { threadId: "th-1", turn });
    h.runtime.handleCommand({ type: "stop" }, "stop", "th-1");
    h.resolveNext({});
    h.runtime.announce("th-1");
    await vi.waitFor(() => expect(h.historyReads).toHaveBeenCalledTimes(1));
    h.resolveNext({ data: [{ ...turn, status: "interrupted", items: [] }] });
    await vi.waitFor(() => expect(h.events.filter(e => e.type === "session.patch").at(-1)?.live?.turn)
      .toMatchObject({ turnId: "active", outcome: "cancelled", startedAt: turn.startedAt * 1_000 }));
    h.runtime.handleCommand({ type: "user_message", text: "continue", messageId: "next" }, "continue", "th-1");
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    h.resolveNext({});
    h.server.onExit?.(0);
  });

  it("ignores a replayed start and finish for an interrupted turn with no committed items", async () => {
    const h = makeHarness(); await activate(h);
    const start = (id: string) => h.notify("turn/started", { threadId: "th-1", turn: { id } });
    const finish = (id: string, status: string) => h.notify("turn/completed", { threadId: "th-1", turn: { id, status } });
    start("empty");
    finish("empty", "interrupted");
    start("guided");
    start("empty");
    finish("empty", "interrupted");
    finish("guided", "completed");
    expect(h.events.filter(e => e.type === "turn.finished")).toMatchObject([
      { turnId: "empty", outcome: "cancelled" }, { turnId: "guided", outcome: "completed" },
    ]);
    h.server.onExit?.(0);
  });

  it("targets all startup steers at one turn without interrupting the queued successor", async () => {
    const h = makeHarness(); await activate(h);
    h.runtime.handleCommand({ type: "user_message", text: "first", messageId: "first" }, "first", "th-1");
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    for (const id of ["steer-a", "steer-b"]) h.runtime.handleCommand({ type: "user_message", text: id, messageId: id, delivery: "steer" }, id, "th-1");
    h.resolveNext({});
    h.notify("turn/started", { threadId: "th-1", turn: { id: "first-turn" } });
    await vi.waitFor(() => expect(h.requests.mock.calls.filter(call => call[0] === "turn/interrupt")).toHaveLength(1));
    h.resolveNext({});
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "first-turn", status: "interrupted" } });
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(2));
    h.resolveNext({});
    // Duplicate completion in the gap between the next turn/start and turn/started
    // must not release the third queued input.
    await Promise.resolve();
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "first-turn", status: "interrupted" } });
    await new Promise(resolve => setImmediate(resolve));
    expect(startCalls(h)).toHaveLength(2);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "next-turn" } });
    await Promise.resolve();
    expect(h.requests.mock.calls.filter(call => call[0] === "turn/interrupt")).toHaveLength(1);
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "first-turn", status: "interrupted" } });
    await Promise.resolve();
    expect(startCalls(h)).toHaveLength(2);
    h.server.onExit?.(0);
  });

  it("queues steer behind an already requested stop without interrupting the same turn twice", async () => {
    const h = makeHarness(); await activate(h);
    h.notify("turn/started", { threadId: "th-1", turn: { id: "active" } });
    h.runtime.handleCommand({ type: "stop" }, "stop", "th-1");
    h.runtime.handleCommand({ type: "user_message", text: "next", messageId: "next", delivery: "steer" }, "next", "th-1");
    expect(h.requests.mock.calls.filter(call => call[0] === "turn/interrupt")).toHaveLength(1);
    h.resolveNext({});
    h.notify("turn/completed", { threadId: "th-1", turn: { id: "active", status: "interrupted" } });
    await vi.waitFor(() => expect(startCalls(h)).toHaveLength(1));
    h.resolveNext({});
    h.server.onExit?.(0);
  });

  // SC73: compaction still blocks session mutations while subsequent-turn settings remain writable.
  it("accepts subsequent-turn settings during compaction, blocks session mutations, and allows cancellation", async () => {
    const h = makeHarness(); await activate(h); compact(h);
    for (const name of ["model", "thinking", "compact", "fork"]) h.runtime.handleCommand({ type: "slash.execute", name, args: "next" }, name, "th-1");
    for (const name of ["model", "thinking"]) expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: name, ok: true }));
    for (const name of ["compact", "fork"]) expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: name, ok: false, error: "runtime_busy" }));
    h.runtime.handleCommand({ type: "slash.execute", name: "tree", args: "" }, "query", "th-1");
    expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "query", ok: true }));
    h.runtime.handleCommand({ type: "user_message", text: "cancel me", messageId: "phone" }, "send", "th-1");
    h.runtime.handleCommand({ type: "user_message.cancel", messageId: "phone" }, "cancel", "th-1");
    completeCompact(h); await Promise.resolve();
    expect(startCalls(h)).toHaveLength(0);
    expect(queued(h, "phone").at(-1)?.state).toBe("cancelled");
    h.server.onExit?.(0);
  });

  it("does not declare a failed quit successful or detach the only route to the session", async () => {
    const h = makeHarness(); await activate(h);
    h.runtime.handleCommand({ type: "slash.execute", name: "quit", args: "" }, "quit", "th-1");
    await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "quit", ok: false, status: "failure" })));
    expect(h.runtime.activeThreadIds()).toEqual(["th-1"]);
    h.server.onExit?.(0);
  });

  // 无头子会话没有绑定本机 TUI 窗口，/quit 必须直接卸载会话（若仍在运行先发 turn/interrupt，再发 thread/unsubscribe），不能报终端缺失错误残留后台。
  it("closes a headless worker thread on /quit, interrupts an active turn first, and unsubscribes on app-server", async () => {
    const openHeadWindow = vi.fn();
    const h = makeHarness({ endpoint: "ws://127.0.0.1:9996", openHeadWindow });
    h.runtime.markStarted();
    const removed: Array<{ reason: string; runtimes: unknown[] }> = [];
    h.runtime.onOffline = (reason, runtimes) => { removed.push({ reason, runtimes }); };

    const activating = h.runtime.activate(
      { type: "new", cwd: "D:/repo" },
      { deviceId: "host:bot", spawnMode: "headless" },
    );
    h.resolveNext({ thread: { id: "th-headless-bot", cwd: "D:/repo", turns: [] } });
    await expect(activating).resolves.toMatchObject({ sessionId: "th-headless-bot", spawnMode: "headless" });
    expect(openHeadWindow).not.toHaveBeenCalled();

    h.notify("turn/started", { threadId: "th-headless-bot", turn: { id: "t-active" } });
    expect(h.runtime.directoryEntries()).toMatchObject([{ runtimeId: "codex:th-headless-bot", status: "running" }]);

    expect(h.runtime.dispatchCommand("codex:th-headless-bot", "bot:close:1", { type: "slash.execute", name: "quit", args: "" })).toBe("handled");
    expect(h.runtime.directoryEntries()).toEqual([]);
    expect(h.runtime.activeThreadIds()).toEqual([]);
    expect(removed).toHaveLength(1);
    expect(removed[0]!.runtimes[0]).toMatchObject({ runtimeId: "codex:th-headless-bot" });
    expect(h.events).toContainEqual({ type: "command.result", commandId: "bot:close:1", ok: true, status: "success" });

    expect(h.requests).toHaveBeenCalledWith("turn/interrupt", { threadId: "th-headless-bot", turnId: "t-active" });
    expect(h.requests).not.toHaveBeenCalledWith("thread/unsubscribe", { threadId: "th-headless-bot" });
    h.resolveNext({});
    await vi.waitFor(() => expect(h.requests).toHaveBeenCalledWith("thread/unsubscribe", { threadId: "th-headless-bot" }));
    h.server.onExit?.(0);
  });

  it("fires onCatalogChange only on persistent session changes rather than transient status or token updates", async () => {
    const h = makeHarness();
    const metadataChanges = vi.fn();
    const catalogChanges = vi.fn();
    h.runtime.onMetadataChange = metadataChanges;
    h.runtime.onCatalogChange = catalogChanges;
    await activate(h);
    catalogChanges.mockClear();
    metadataChanges.mockClear();

    h.notify("thread/status/changed", { threadId: "th-1", status: { type: "active" } });
    h.notify("thread/tokenUsage/updated", { threadId: "th-1", tokenUsage: { last: { inputTokens: 42 }, modelContextWindow: 200000 } });
    h.notify("thread/settings/updated", { threadId: "th-1", threadSettings: { approvalPolicy: "on-request" } });
    expect(metadataChanges).toHaveBeenCalledTimes(3);
    expect(catalogChanges).not.toHaveBeenCalled();

    h.notify("thread/name/updated", { threadId: "th-1", threadName: "Renamed session" });
    expect(catalogChanges).toHaveBeenCalledTimes(1);

    h.notify("item/completed", { threadId: "th-1", turnId: "t1", item: { type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] } });
    expect(catalogChanges).toHaveBeenCalledTimes(2);

    h.notify("turn/completed", { threadId: "th-1", turn: { id: "t1", status: "completed" } });
    expect(catalogChanges).toHaveBeenCalledTimes(3);

    h.notify("thread/settings/updated", { threadId: "th-1", threadSettings: { cwd: "/other/repo" } });
    expect(catalogChanges).toHaveBeenCalledTimes(4);
    h.server.onExit?.(0);
  });

  it("sessionConfiguration degrades gracefully and deduplicates model/list when an account pool fails /v1/models", async () => {
    let modelCalls = 0;
    const server = {
      mode: "owned",
      request: vi.fn(async (method: string, _params?: unknown, timeoutMs?: number) => {
        if (method === "model/list") {
          modelCalls += 1;
          expect(timeoutMs).toBe(8_000);
          throw new Error("HTTP 404 /v1/models unsupported by account pool");
        }
        if (method === "config/read") {
          expect(timeoutMs).toBe(8_000);
          return {
            config: {
              model: "gpt-5.4",
              model_reasoning_effort: "high",
              model_provider: "sub2api-pool",
              sandbox_mode: "workspace-write",
              approval_policy: "on-request",
              sandbox_workspace_write: { network_access: true },
            },
          };
        }
        return { data: [] };
      }),
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
    } as unknown as CodexAppServer;

    const runtime = new CodexRuntime({ server, onEvent: () => {} });
    try {
      const [first, second] = await Promise.all([
        runtime.sessionConfiguration("/repo/a"),
        runtime.sessionConfiguration("/repo/b"),
      ]);
      expect(modelCalls).toBe(1);
      expect(first.models).toEqual([]);
      expect(first.defaults).toEqual({
        model: "gpt-5.4",
        thinking: "high",
        permissions: {
          sandbox: "workspaceWrite",
          approvals: "on-request",
          network: "enabled",
        },
      });
      expect(second.binding).toBe(first.binding);

      // Sequential calls within the 30s failure negative-cache cooldown must skip re-stalling on model/list
      const third = await runtime.sessionConfiguration("/repo/c");
      expect(modelCalls).toBe(1);
      expect(third.models).toEqual([]);
    } finally {
      server.onExit?.(0);
    }
  });

  it("reloadProviderConfiguration suppresses mid-reload false offline state and notifies onUnexpectedServerExit if recreate fails", async () => {
    const server = {
      mode: "owned",
      request: vi.fn(async () => ({ data: [] })),
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
      onExit: undefined as ((code: number | null) => void) | undefined,
    };
    const onUnexpectedServerExit = vi.fn();
    const runtime = new CodexRuntime({
      server: server as unknown as CodexAppServer,
      onUnexpectedServerExit,
      onEvent: () => {},
    });
    let reloadingDuringOffline: boolean | undefined;
    runtime.onOffline = () => {
      reloadingDuringOffline = runtime.isReloading;
    };
    runtime.markStarted();

    const createSpy = vi.spyOn(CodexAppServer, "create").mockRejectedValueOnce(new Error("bad provider toml"));
    try {
      await expect(runtime.reloadProviderConfiguration()).rejects.toThrow("bad provider toml");
      expect(reloadingDuringOffline).toBe(true);
      expect(runtime.isReloading).toBe(false);
      expect(runtime.isReady()).toBe(false);
      expect(onUnexpectedServerExit).toHaveBeenCalledOnce();
    } finally {
      createSpy.mockRestore();
    }
  });

  it("serializes concurrent reloadProviderConfiguration calls and skips onUnexpectedServerExit on deliberate cancellation", async () => {
    const makeMockServer = (tag: string) => ({
      tag,
      mode: "owned" as const,
      request: vi.fn(async () => ({ data: [] })),
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
      onExit: undefined as ((code: number | null) => void) | undefined,
    });
    const initial = makeMockServer("s0");
    const s1 = makeMockServer("s1");
    const s2 = makeMockServer("s2");
    const onUnexpectedServerExit = vi.fn();
    const runtime = new CodexRuntime({
      server: initial as unknown as CodexAppServer,
      onUnexpectedServerExit,
      onEvent: () => {},
    });
    runtime.markStarted();

    const createSpy = vi
      .spyOn(CodexAppServer, "create")
      .mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return s1 as unknown as CodexAppServer;
      })
      .mockImplementationOnce(async () => s2 as unknown as CodexAppServer);

    try {
      await Promise.all([runtime.reloadProviderConfiguration(), runtime.reloadProviderConfiguration()]);
      expect(initial.stop).toHaveBeenCalledOnce();
      expect(s1.stop).toHaveBeenCalledOnce();
      expect(s2.stop).not.toHaveBeenCalled();
      expect(runtime.appServer).toBe(s2);
      expect(runtime.isReady()).toBe(true);
      expect(onUnexpectedServerExit).not.toHaveBeenCalled();

      // Deliberate cancellation (`current() === false`) stops cleanly without firing unexpected crash callback
      let active = true;
      s2.stop.mockImplementationOnce(async () => {
        active = false;
      });
      await runtime.reloadProviderConfiguration(() => active);
      expect(runtime.isReady()).toBe(false);
      expect(onUnexpectedServerExit).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
    }
  });
});
