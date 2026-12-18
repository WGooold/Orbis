import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectCodexRollout, readCodexRolloutTranscript } from "./codex-bot-transcript.js";
import type { CodexAppServer } from "./codex-daemon.js";
import { CodexRuntime } from "./codex-runtime.js";
import { readBotJsonl } from "./bot-transcript.js";
import { BotHistoryService, type BotHistorySessionRecord } from "./bot-history.js";
const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const event = (type: string, payload: Record<string, unknown>) => ({ type: "event_msg", payload: { type, ...payload } });
const turn = (turn_id: string, user: string, answer: string) => [
  event("task_started", { turn_id }),
  { type: "turn_context", payload: { turn_id } },
  { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "internal context" }] } },
  event("item_completed", { turn_id, item: { type: "UserMessage", id: `${turn_id}:u`, content: [{ type: "text", text: user, text_elements: [] }] } }),
  event("item_completed", { turn_id, item: { type: "Reasoning", id: `${turn_id}:r`, content: [{ type: "Text", text: "not a reply" }] } }),
  event("item_completed", { turn_id, item: { type: "AgentMessage", id: `${turn_id}:a`, content: [{ type: "Text", text: answer }], phase: "final_answer" } }),
  { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: answer }] } },
  event("task_complete", { turn_id, last_agent_message: answer }),
];

describe("Bot read-only native history", () => {
  it("projects paginated Codex rows, not duplicate response items or rolled-back turns", () => {
    const tail = jsonl([
      ...turn("one", "first request", "first answer"),
      ...turn("discarded", "discarded request", "discarded answer"),
      event("thread_rolled_back", { num_turns: 1 }),
      event("task_started", { turn_id: "pending" }),
      event("user_message", { message: "next request" }),
      event("agent_message", { message: "working on it" }),
    ]) + '{"type":';
    expect(projectCodexRollout(tail)).toEqual([
      { role: "user", text: "first request" }, { role: "assistant", text: "first answer" },
      { role: "user", text: "next request" }, { role: "assistant", text: "working on it" },
    ]);
    expect(projectCodexRollout(tail, "pending")).toEqual([]);
    expect(projectCodexRollout(tail, "discarded")).toEqual([]);
    expect(projectCodexRollout(tail, "one")).toEqual([{ role: "assistant", text: "first answer" }]);
    expect(projectCodexRollout(tail, undefined, new Set(["one"]))).toHaveLength(2);
  });

  it("reads an archived rollout only when session_meta proves its identity and cwd", async () => {
    const home = await mkdtemp(join(tmpdir(), "orbis-codex-bot-transcript-"));
    tempDirs.push(home);
    const root = join(home, "sessions"), archive = join(home, "archived_sessions");
    const target = { sessionId: "native-id", cwd: join(home, "project"), archived: true };
    await mkdir(archive, { recursive: true });
    const name = "rollout-2026-12-18-native-id.jsonl";
    const content = jsonl([{ type: "session_meta", payload: { id: target.sessionId, cwd: target.cwd } }, ...turn("t", "real request", "real answer")]);
    await writeFile(join(archive, name), content);
    expect(await readCodexRolloutTranscript(root, { ...target, cwd: join(home, "unrelated") })).toBeUndefined();
    expect(await readCodexRolloutTranscript(root, { ...target, archived: false })).toBeUndefined();
    expect(await readCodexRolloutTranscript(root, target)).toMatchObject({
      firstMessage: "real request", messages: [{ role: "user", text: "real request" }, { role: "assistant", text: "real answer" }],
    });
    await writeFile(join(archive, `rollout-copy-${target.sessionId}.jsonl`), content);
    expect(await readCodexRolloutTranscript(root, target)).toBeUndefined();
  });

  it("uses a final-answer item only for its completed, retained turn", () => {
    const beforeComplete = turn("one", "request", "verified final").slice(0, -1);
    const complete = event("task_complete", { turn_id: "one", last_agent_message: null });
    expect(projectCodexRollout(jsonl(beforeComplete), "one")).toEqual([]);
    expect(projectCodexRollout(jsonl([...beforeComplete, complete]), "one"))
      .toEqual([{ role: "assistant", text: "verified final" }]);
    expect(projectCodexRollout(jsonl([...beforeComplete, complete]), "one", new Set())).toEqual([]);
    expect(projectCodexRollout(jsonl([...beforeComplete, complete, event("thread_rolled_back", { num_turns: 1 })]), "one"))
      .toEqual([]);
  });

  it("seals exact turns before anonymous starts, closes and subsequent unlabelled items", () => {
    const start = event("task_started", { turn_id: "t0" });
    const end = event("task_complete", { turn_id: "t0", last_agent_message: null });
    const later = event("item_completed", { item: { type: "AgentMessage", phase: "final_answer", text: "later" } });
    for (const boundary of [[end], [end, event("task_started", {})], [event("task_started", {})], [event("task_complete", {})]]) {
      expect(projectCodexRollout(jsonl([start, ...boundary, later, event("task_complete", {})]), "t0")).toEqual([]);
    }
    const reply = (phase?: string, turn_id?: string) => ({ type: "response_item", payload: { type: "message", role: "assistant",
      content: [{ type: "output_text", text: "exact" }], phase, turn_id } });
    expect(projectCodexRollout(jsonl([start, reply("final_answer"), end, later]), "t0")).toEqual([{ role: "assistant", text: "exact" }]);
    for (const rows of [[start, reply("final_answer")], [start, end, reply("final_answer")], [start, reply("final_answer", "other"), end],
      [start, reply("commentary"), end], [start, reply(), end]]) expect(projectCodexRollout(jsonl(rows), "t0")).toEqual([]);
  });

  async function runtimeFixture() {
    const home = await mkdtemp(join(tmpdir(), "orbis-codex-bot-rpc-"));
    tempDirs.push(home);
    const root = join(home, "sessions"), path = join(root, "rollout-2026-12-18-native.jsonl");
    const target = { sessionId: "native", cwd: join(home, "repo"), archived: false };
    await mkdir(root);
    const save = (rows: unknown[]) => writeFile(path, jsonl([{ type: "session_meta", payload: { id: target.sessionId, cwd: target.cwd } }, ...rows]));
    const snapshot = { thread: { id: target.sessionId, cwd: target.cwd, path } };
    const request = vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>();
    const server = { mode: "owned", request, notify: vi.fn(), stop: vi.fn() } as unknown as CodexAppServer;
    const runtime = new CodexRuntime({ server, rolloutRoot: root, onEvent: () => {} });
    return { runtime, request, server, target, root, save, snapshot };
  }

  it.each(["single", "paged", "exact", "desktop", "unrelated"])("fences delayed reads by store/thread and ownership (%s)", async scenario => {
    const f = await runtimeFixture();
    const other = { ...f.target, sessionId: "other" };
    const row = { id: "old", status: "completed", items: [{ type: "agentMessage", phase: "final_answer", text: "old" }] };
    let release!: () => void, started!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const pending = new Promise<void>(resolve => { started = resolve; });
    let first = true;
    f.request.mockImplementation(async (method, params) => {
      if (method === "thread/read") return { thread: { ...f.snapshot.thread, id: params.threadId } };
      if (first) {
        if (scenario === "paged" && !params.cursor) return { data: [{ id: "head", items: row.items }], nextCursor: "next" };
        first = false;
        started();
        await blocked;
        return { data: [row] };
      }
      return { data: [] };
    });
    const a = f.runtime.readTranscript(f.target, 10, scenario === "exact" ? "old" : undefined);
    await pending;
    if (scenario === "desktop") f.runtime.seedDesktopThreads([f.target.sessionId]);
    else {
      const target = scenario === "unrelated" ? other : f.target;
      expect(await f.runtime.readTranscript(target, 10)).toMatchObject({ availability: "verified", messages: [] });
      if (scenario === "unrelated") f.server.onNotification?.("thread/reverted", { threadId: other.sessionId });
    }
    release();
    expect(await a).toMatchObject(scenario === "unrelated" ? { availability: "verified", messages: [{ text: "old" }] }
      : { availability: "unavailable", messages: [], firstMessage: null });
  });

  it("does not forget a verified empty history when the ordering LRU evicts its thread", async () => {
    const f = await runtimeFixture();
    await f.save(turn("old", "withdrawn request", "withdrawn reply"));
    f.request.mockImplementation(async (method, params) => method === "thread/read"
      ? { thread: { ...f.snapshot.thread, id: params.threadId } } : { data: [] });
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "verified", messages: [] });
    for (let i = 0; i < 2048; i++) await f.runtime.readTranscript({ ...f.target, sessionId: `other-${i}` }, 1);
    f.request.mockRejectedValue(new Error("disconnected"));
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "unavailable", messages: [], firstMessage: null });
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data: [] });
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "verified", messages: [] });
  });

  it.each(["commentary", "user", "anonymous start", "clean"])("only counts native turns when rolling back past %s", async kind => {
    const f = await runtimeFixture();
    const orphan = kind === "commentary" ? [event("agent_message", { message: "late" })]
      : kind === "user" ? [event("user_message", { message: "unowned request" })]
        : kind === "anonymous start" ? [event("task_started", {}), event("agent_message", { message: "unknown" })] : [];
    const rows = [...turn("keep", "keep request", "keep reply"), ...turn("discard", "old request", "old reply"),
      ...orphan, event("thread_rolled_back", { num_turns: 1 })];
    const kept = [{ role: "user", text: "keep request" }, { role: "assistant", text: "keep reply" }];
    expect(projectCodexRollout(jsonl(rows), "discard")).toEqual([]);
    expect(projectCodexRollout(jsonl(rows), "keep")).toEqual(kept.slice(1));
    expect(projectCodexRollout(jsonl(rows))).toEqual(kept);
    await f.save(rows);
    f.request.mockRejectedValue(new Error("offline"));
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ messages: kept,
      availability: kind === "clean" ? "verified" : "partial", firstMessage: kind === "clean" ? "keep request" : null });
  });

  it.each([1, 2])("drops the anonymous prefix at the retained edge of a %i-turn rollback", async num_turns => {
    const f = await runtimeFixture();
    const rows = [...turn("keep", "keep request", "keep reply"),
      event("agent_message", { message: "unowned-before-withdrawn-turn" }),
      ...turn("discard", "withdrawn request", "withdrawn reply"),
      ...(num_turns === 2 ? turn("last", "last request", "last reply") : []),
      event("thread_rolled_back", { num_turns })];
    const kept = [{ role: "user", text: "keep request" }, { role: "assistant", text: "keep reply" }];
    expect(projectCodexRollout(jsonl(rows))).toEqual(kept);
    expect(projectCodexRollout(jsonl(rows), "discard")).toEqual([]);
    expect(projectCodexRollout(jsonl(rows), "keep")).toEqual(kept.slice(1));
    await f.save(rows);
    expect(await readCodexRolloutTranscript(f.root, f.target)).toMatchObject({ partial: true, messages: kept });
    f.request.mockRejectedValue(new Error("disconnected"));
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "partial", messages: kept, firstMessage: null });
  });

  it("includes a completed response final alongside progress exactly once per named turn", () => {
    const one = (turn_id: string, progress: string, phase?: string) => [event("task_started", { turn_id }),
      event("agent_message", { message: progress }),
      { type: "response_item", payload: { type: "message", role: "assistant", phase, content: [{ type: "output_text", text: "done" }] } },
      event("task_complete", { turn_id, last_agent_message: null })];
    const history = projectCodexRollout(jsonl([...one("a", "progress", "final_answer"), ...one("b", "done", "final_answer"),
      ...one("c", "no phase"), ...one("d", "progress only", "commentary")]));
    expect(history.map(m => m.text)).toEqual(["progress", "done", "done", "no phase", "progress only"]);
    expect(projectCodexRollout(jsonl(one("e", "still working", "final_answer").slice(0, -1))).map(m => m.text)).toEqual(["still working"]);
  });

  it("does not resurrect a rolled-back history (or its reply) from disk, even across a subsequent RPC failure", async () => {
    const f = await runtimeFixture();
    await f.save(turn("old", "discarded request", "discarded reply"));
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data: [] });
    const empty = { availability: "verified", messages: [], firstMessage: null };
    expect(await f.runtime.readTranscript(f.target, 10)).toEqual(empty);
    expect(await f.runtime.readTranscript(f.target, 1, "old")).toEqual(empty);
    f.request.mockRejectedValue(new Error("disconnected"));
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "unavailable", messages: [] });
  });

  it("hydrates only authoritative skeletons and discards a disk reply if the native head changes during the read", async () => {
    const f = await runtimeFixture();
    await f.save([...turn("discarded", "old first", "old reply"), ...turn("keep", "retained first", "retained reply")]);
    const data = [{ id: "keep", status: "completed", itemsView: "summary", items: [] }];
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data });
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ firstMessage: "retained first", messages: [
      { role: "user", text: "retained first" }, { role: "assistant", text: "retained reply" },
    ] });
    let reads = 0;
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data: reads++ === 0 ? data : [] });
    expect(await f.runtime.readTranscript(f.target, 1, "keep")).toMatchObject({ availability: "unavailable", messages: [] });
    f.request.mockImplementation(async method => {
      if (method === "thread/read") return f.snapshot;
      f.server.onNotification?.("thread/reverted", { threadId: f.target.sessionId });
      return { data };
    });
    expect(await f.runtime.readTranscript(f.target, 1, "keep")).toMatchObject({ availability: "unavailable", messages: [] });
  });

  it("does not infer a final answer from phase-less RPC text; same-turn completion permits the saved final_answer", async () => {
    const f = await runtimeFixture();
    const data = [{ id: "t", status: "completed", items: [{ type: "agentMessage", text: "untyped progress" }] }];
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data });
    expect(await f.runtime.readTranscript(f.target, 1, "t")).toMatchObject({ availability: "partial", messages: [] });
    await f.save(turn("t", "request", "verified final").slice(0, -1)); // completion proven by RPC, not the disk
    expect(await f.runtime.readTranscript(f.target, 1, "t")).toMatchObject({ availability: "verified", messages: [
      { role: "assistant", text: "verified final" },
    ] });
  });

  it("propagates cursor bounds and reads the real first user message, even on a full last page", async () => {
    const f = await runtimeFixture();
    const row = (id: string, text: string) => ({ id, status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text }] }] });
    f.request.mockImplementation(async (method, params) => method === "thread/read" ? f.snapshot
      : params.sortDirection === "asc" ? { data: [row("first", "actual first")], nextCursor: "newer" }
        : params.cursor ? { data: [row("middle", "middle")], nextCursor: "repeat" }
          : { data: [row("last", "latest")], nextCursor: "repeat" });
    expect(await f.runtime.readTranscript(f.target, 1)).toMatchObject({ availability: "partial", truncated: true,
      firstMessage: "actual first", messages: [{ role: "user", text: "latest" }] });
    expect(f.request.mock.calls.some(([, params]) => params.cursor === "repeat")).toBe(true);
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data: [row("only", "only first")] });
    expect(await f.runtime.readTranscript(f.target, 1)).toMatchObject({ availability: "verified", firstMessage: "only first" });
  });

  it("keeps an authoritative first message before a gap but never guesses one after a gap", async () => {
    const f = await runtimeFixture();
    const full = { id: "full", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "known" }] }] };
    const gap = { id: "gap", status: "completed", itemsView: "summary", items: [] };
    const data = [gap, full]; // newest first
    f.request.mockImplementation(async method => method === "thread/read" ? f.snapshot : { data });
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "partial", firstMessage: "known", truncated: true });
    data.reverse();
    expect(await f.runtime.readTranscript(f.target, 10)).toMatchObject({ availability: "partial", firstMessage: null, truncated: true });
  });

  it("does not use a pre-rollback head for a bounded transcript tail", async () => {
    const f = await runtimeFixture();
    await f.save([...turn("old", "old first", "old reply"), { type: "response_item", payload: { content: "x".repeat(17 * 1024 * 1024) } },
      event("thread_rolled_back", { num_turns: 1 }), ...turn("current", "new request", "new reply")]);
    const verified = await readCodexRolloutTranscript(f.root, f.target);
    expect(verified).toMatchObject({ partial: true, messages: [{ role: "user", text: "new request" }, { role: "assistant", text: "new reply" }] });
    expect(verified?.firstMessage).toBeUndefined();
  });

  it("rejects a same-sized replacement between catalog discovery and the transcript read", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-replaced-"));
    tempDirs.push(root);
    const path = join(root, "session.jsonl");
    await writeFile(path, '{"text":"old"}\n');
    const catalog = await readBotJsonl(path, root);
    expect(catalog).toBeDefined();
    const replacement = join(root, "replacement.jsonl");
    await writeFile(replacement, '{"text":"new"}\n');
    await rename(replacement, path);
    expect(await readBotJsonl(path, root, catalog!.version)).toBeUndefined();
    expect((await readBotJsonl(path, root))?.tail).toContain("new");
  });

  it("prefers a verified first message and redacts before counting bytes or clipping preview", async () => {
    const row: BotHistorySessionRecord = { agentKind: "codex", sessionId: "x", runtimeId: null, cwd: "/repo", repoPath: null,
      title: "stale preview", firstMessage: "stale preview", modifiedAt: 1, online: false, status: "idle" };
    const token = "x".repeat(900);
    const h = new BotHistoryService({ listSessions: () => [row], readSessionTranscript: async () => ({
      firstMessage: "a".repeat(199) + "😀", truncated: true,
      messages: [{ role: "assistant", text: "a".repeat(900) + token + "finish" }],
    }) });
    const read = await h.readSession("x", { maxBytes: 1024, displayText: text => text.replaceAll(token, "[redacted]") });
    expect(read).toMatchObject({ session: { title: "a".repeat(199), firstMessage: "a".repeat(199) }, truncated: true,
      messages: [{ text: "a".repeat(900) + "[redacted]finish" }] });
  });

  it("prefers an exact runtime over a shared Pi session ID and rejects a session-only tie", async () => {
    const row: BotHistorySessionRecord = { agentKind: "pi", sessionId: "id", runtimeId: "id", cwd: "/repo", repoPath: null,
      online: true, status: "idle", title: "target", firstMessage: null, modifiedAt: 1 };
    const sessions = [row, { ...row, runtimeId: "other-runtime" }];
    const readSessionTranscript = vi.fn(async (session: BotHistorySessionRecord) => ({
      messages: [{ role: "assistant" as const, text: session.runtimeId! }],
    }));
    const history = new BotHistoryService({ listSessions: () => sessions, readSessionTranscript });
    for (const runtimeId of ["id", "other-runtime"]) {
      expect(await history.readSession(runtimeId, { agentKind: "pi" })).toMatchObject({ session: { runtimeId }, messages: [{ text: runtimeId }] });
    }
    row.runtimeId = "third-runtime";
    expect((await history.readSession("id", { agentKind: "pi" })).session).toBeNull();
    expect(readSessionTranscript).toHaveBeenCalledTimes(2);
  });

  it("applies agentKind to alias resolution and bounds a long UTF-8 reply by maxBytes", async () => {
    const base = { cwd: "/repo", repoPath: "/repo", modifiedAt: 1, status: "idle", title: "test", firstMessage: null } as const;
    const sessions: BotHistorySessionRecord[] = [
      { ...base, agentKind: "claude", sessionId: "old", runtimeId: "shared", online: false },
      { ...base, agentKind: "claude", sessionId: "new", runtimeId: "shared", online: true },
      { ...base, agentKind: "codex", sessionId: "new", runtimeId: null, online: false },
    ];
    const history = new BotHistoryService({ listSessions: () => sessions,
      readSessionTranscript: async () => ({ messages: [{ role: "assistant", text: "猫".repeat(1000) }] }) });
    expect((await history.readSession("shared", { agentKind: "claude" })).session?.sessionId).toBe("new");
    expect((await history.readSession("new")).session).toBeNull(); // ambiguous exact session IDs without a kind
    expect((await history.readSession("codex:new", { agentKind: "claude" })).session).toBeNull();
    const read = await history.readSession("codex:new", { agentKind: "codex", maxBytes: 1024 });
    expect(read.session?.agentKind).toBe("codex");
    expect(read.truncated).toBe(true);
    expect(read.messages[0]?.text).toBe("猫".repeat(341));
  });
});
