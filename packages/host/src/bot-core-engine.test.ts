import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentText, createModels, getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BotCoreEngine } from "./bot-core-engine.js";
import { BotHistoryService, type BotHistorySessionRecord } from "./bot-history.js";
import { BotSessionStore } from "./bot-session-store.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { createBotForemanTools, type BotForemanToolCallbacks } from "./bot-tools.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createStubToolCallbacks(overrides: Partial<BotForemanToolCallbacks> = {}): BotForemanToolCallbacks {
  const ok = async (extra: Record<string, unknown> = {}) => ({ ok: true, ...extra });
  return {
    listWorkspaces: vi.fn(async () => [{ repoPath: "/tmp/orbis", name: "orbis", branch: "main", dirtyCount: 1 }]),
    searchHistory: vi.fn(async () => []),
    setSessionsArchived: vi.fn(async () => ({ results: [] })),
    readSession: vi.fn(async () => ({ session: null, messages: [], truncated: false })),
    lookAround: vi.fn(async () => ({ activeCount: 1 })),
    watchSession: vi.fn(async (a) => ok(a)),
    unwatchSession: vi.fn(async (a) => ok(a)),
    resumeSession: vi.fn(async (a) => ok(a)),
    dispatchWorker: vi.fn(async (a) => ok({ itemId: "item-1", ...a })),
    sendToWorker: vi.fn(async (a) => ok(a)),
    stopWorker: vi.fn(async (a) => ok(a)),
    cleanupWorktree: vi.fn(async (a) => ok(a)),
    listApprovals: vi.fn(async () => []),
    resolveApproval: vi.fn(async (a) => ok(a)),
    waitCondition: vi.fn(async (a) => ok({ waitId: "wait-1", ...a })),
    cancelWait: vi.fn(async (a) => ok(a)),
    memoryShow: vi.fn(async () => ({ soul: "", memory: "" })),
    memorySearch: vi.fn(async () => []),
    memoryUpdate: vi.fn(async (a) => ok(a)),
    memoryForget: vi.fn(async (a) => ok(a)),
    memoryDemote: vi.fn(async (a) => ok(a)),
    memoryRetire: vi.fn(async (a) => ok(a)),
    scheduleList: vi.fn(async () => ({ ok: true, count: 0, schedules: [] })),
    scheduleCreate: vi.fn(async (a) => ok({ schedule: { id: "sched-1", ...a } })),
    scheduleUpdate: vi.fn(async (a) => ok(a)),
    scheduleDelete: vi.fn(async (a) => ok(a)),
    scheduleRunNow: vi.fn(async (a) => ok(a)),
    ...overrides,
  };
}

describe("ADR-0107 Phase 1 core modules (BotModelResolver, BotHistoryService, BotCoreEngine)", () => {
  it("gracefully degrades when no model credentials are available (0-Token mode)", async () => {
    const emptyModels = createModels();
    const resolver = new BotModelResolver({ modelsFactory: () => emptyModels });
    const resolved = await resolver.resolve();
    expect(resolved.ready).toBe(false);
    expect(resolved.model).toBeNull();
    expect(resolved.modelLabel).toBeNull();

    const tmp = await makeTempDir("orbis-bot-nomodel-");
    const engine = new BotCoreEngine({
      sessionsRoot: path.join(tmp, "sessions"),
      cwd: tmp,
      modelResolver: resolver,
      tools: createBotForemanTools(createStubToolCallbacks()),
      buildSystemPrompt: () => "You are Orbis Bot.",
    });

    const res = await engine.prompt("帮我看下电脑状态");
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe("error");
    expect(engine.getModelState().modelReady).toBe(false);
    await engine.close();
  });

  it("synthesizes two-phase 0-Token deskDigest and bounded cross-agent offline history", async () => {
    const tmp = await makeTempDir("orbis-bot-history-");
    const transcriptFile = path.join(tmp, "claude-session.jsonl");
    await fs.writeFile(
      transcriptFile,
      [
        JSON.stringify({ role: "user", content: "排查 Windows QML 阴影重绘问题", timestamp: 100 }),
        JSON.stringify({ role: "assistant", content: "阴影模糊半径收敛到 12px 内即可避免离屏重绘。", timestamp: 101 }),
      ].join("\n"),
      "utf8",
    );

    const sessions: BotHistorySessionRecord[] = [
      {
        sessionId: "claude-s1",
        runtimeId: "claude:rt-1",
        agentKind: "claude",
        cwd: "/Volumes/WD1TB/Orbis/orbis",
        repoPath: "/Volumes/WD1TB/Orbis/orbis",
        title: "排查阴影重绘",
        firstMessage: "排查 Windows QML 阴影重绘问题",
        modifiedAt: 200,
        online: true,
        status: "running",
        transcriptPath: transcriptFile,
      },
      {
        sessionId: "codex-s2",
        runtimeId: null,
        agentKind: "codex",
        cwd: "/Volumes/WD1TB/Orbis/worktrees/orbis-bot-v2",
        repoPath: "/Volumes/WD1TB/Orbis/orbis",
        title: "实现 host.bot.v2",
        firstMessage: "落地协议层",
        modifiedAt: 150,
        online: false,
        status: "idle",
      },
    ];

    const history = new BotHistoryService({ listSessions: () => sessions });
    const digest = await history.buildDeskDigest(new Set(["claude:rt-1"]), { refreshGit: false });
    expect(digest.externalSessions).toHaveLength(1);
    expect(digest.externalSessions[0]!.watched).toBe(true);
    expect(digest.recentWorkspaces).toHaveLength(1);
    expect(digest.recentWorkspaces[0]!.agents).toEqual(["claude", "codex"]);

    const found = await history.searchHistory({ query: "阴影", agentKind: "claude" });
    expect(found).toHaveLength(1);
    expect(found[0]!.sessionId).toBe("claude-s1");

    const read = await history.readSession("claude-s1", { maxMessages: 10, maxBytes: 4096 });
    expect(read.session?.sessionId).toBe("claude-s1");
    expect(read.messages).toHaveLength(2);
    expect(read.messages[1]!.text).toContain("12px");
  });

  it.each(["\n", "", '\n{"kind":"entry",'])("continues a Pi 0.84 v4 log with tail %j, then resets cleanly", async (tail) => {
    const cwd = await makeTempDir("orbis-bot-pi-upgrade-");
    const sessionsRoot = path.join(cwd, "sessions");
    const directory = path.join(sessionsRoot, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, "old.jsonl");
    const prefix = [
      { kind: "header", version: 4, id: "old", createdAt: 1, cwd, metadata: { role: "orbis-bot-foreman" } },
      { kind: "entry", lane: "main", type: "message", id: "one", parentId: null, seq: 1, timestamp: 2,
        message: { role: "user", content: "旧消息", timestamp: 2 } },
    ].map((row) => JSON.stringify(row)).join("\n");
    await fs.writeFile(file, prefix + tail);
    const models = createModels();
    const faux = fauxProvider({ provider: "test", models: [{ id: "model" }] });
    models.setProvider(faux.provider);
    const makeEngine = () => new BotCoreEngine({
      sessionsRoot, cwd, modelResolver: new BotModelResolver({ modelsFactory: () => models }),
      tools: [], buildSystemPrompt: () => "current instructions",
    });
    const engine = makeEngine();
    expect(await engine.readPersistedTranscript()).toMatchObject([{ role: "user", text: "旧消息" }]);
    expect(await fs.readFile(file, "utf8")).toBe(prefix + tail);
    faux.setResponses([(ctx) => {
      expect(getCurrentSystemPrompt(ctx.messages)).toBe("current instructions");
      expect(ctx.messages[1]).toMatchObject({ role: "user", content: "旧消息" });
      return fauxAssistantMessage("continued");
    }, fauxAssistantMessage("new")]);
    expect((await engine.prompt("continue")).text).toBe("continued");
    expect(engine.getSessionId()).toBe("old");
    await engine.close();
    const saved = await fs.readFile(file, "utf8");
    expect(saved.startsWith(prefix + "\n")).toBe(true);
    expect(saved).not.toContain("current instructions");
    const rows = saved.trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows[2]).toMatchObject({ seq: 2, parentId: "one" });
    expect(rows[3]).toMatchObject({ seq: 3, parentId: rows[2].id });
    const resumed = makeEngine();
    expect((await resumed.readPersistedTranscript()).map((m) => m.text)).toEqual(["旧消息", "continue", "continued"]);
    await resumed.resetSession();
    expect(await resumed.readPersistedTranscript()).toEqual([]);
    expect((await resumed.prompt("start fresh")).text).toBe("new");
    expect(resumed.getSessionId()).not.toBe("old");
    expect(await fs.readFile(file, "utf8")).toBe(saved);
    await resumed.close();
  });

  it("runs in-process Pi Core Agent end-to-end with faux provider & typed foreman tools", async () => {
    const tmp = await makeTempDir("orbis-bot-core-");
    const faux = fauxProvider({
      provider: "faux-orbis",
      models: [{ id: "faux-foreman-1", name: "Faux Foreman 1" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("dispatch_worker", { stage: "implement",
          title: "修复底部安全区",
          repoPath: "/Volumes/WD1TB/Orbis/orbis",
          prompt: "修复 iOS 底部输入区安全边距",
          agentKind: "codex",
          attachments: ["/tmp/shot.png"],
        }),
      ]),
      fauxAssistantMessage([
        fauxText("已安排 Codex 在独立工作树修复底部安全区，进度会在顶部工作台实时更新。"),
      ]),
    ]);

    const callbacks = createStubToolCallbacks();
    const tools = createBotForemanTools(callbacks);
    // Security invariant: foreman has zero bash or raw code-edit tools.
    expect(tools.some((t) => t.name === "bash" || t.name === "edit" || t.name === "write")).toBe(false);

    const events: string[] = [];
    const engine = new BotCoreEngine({
      sessionsRoot: path.join(tmp, "sessions"),
      cwd: tmp,
      modelResolver: new BotModelResolver({ modelsFactory: () => models, preferredModelId: "faux-orbis/faux-foreman-1" }),
      tools,
      buildSystemPrompt: () => "你是 Orbis Bot 电脑总管，只用简短人话汇报结论。",
      onEvent: (ev) => events.push(ev.type),
    });

    const result = await engine.prompt("帮我把截图里的底部安全区修一下");
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("completed");
    expect(result.text).toContain("顶部工作台");
    expect(callbacks.dispatchWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "修复底部安全区",
        agentKind: "codex",
        attachments: ["/tmp/shot.png"],
      }),
    );
    expect(engine.getSessionId()).toBeTruthy();
    expect(engine.getModelState().modelReady).toBe(true);
    expect(engine.getModelState().modelLabel).toBe("Faux Foreman 1");
    expect(events.filter(e => e.startsWith("turn_"))).toEqual(["turn_start", "turn_boundary", "turn_end"]);

    await engine.close();
  });
});

describe("Bot Pi auto-compaction", () => {
  const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
  const recent = "recent:" + "r".repeat(80_000); // crosses Pi's 20k-token suffix budget
  const overflow = () => fauxAssistantMessage("", {
    stopReason: "error", errorMessage: "prompt is too long: 129000 tokens > 128000 maximum",
  });
  const inputs = (ctx: TranscriptContext) => ctx.messages.filter(m => m.role === "user").map(m => contentText(m.content));

  async function fixture(contextWindow = 128_000, toolOutput = "tool output") {
    const cwd = await makeTempDir("orbis-bot-compaction-");
    const sessionsRoot = path.join(cwd, "sessions");
    const session = await BotSessionStore.create(sessionsRoot, cwd);
    const faux = fauxProvider({ provider: "test", models: [{ id: "bot", contextWindow }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const lookAround = vi.fn(async () => toolOutput);
    const events: string[] = [];
    const open = () => new BotCoreEngine({
      cwd, sessionsRoot, modelResolver: new BotModelResolver({ modelsFactory: () => models }),
      tools: createBotForemanTools(createStubToolCallbacks({ lookAround })),
      buildSystemPrompt: () => `dynamic:${lookAround.mock.calls.length}`,
      onEvent: e => events.push(e.type),
    });
    return { session, faux, models, open, lookAround, events, latest: () => BotSessionStore.latest(sessionsRoot, cwd) };
  }

  it("leaves a short chat alone", async () => {
    const { open, faux, latest } = await fixture();
    const engine = open();
    faux.setResponses([fauxAssistantMessage("hello")]);
    expect((await engine.prompt("hi")).text).toBe("hello");
    expect(faux.state.callCount).toBe(1);
    expect((await latest())?.compaction).toBeUndefined();
    await engine.close();
  });

  it("uses the new provider's window on the next request in the same session", async () => {
    const { session, open, faux, models, latest } = await fixture(128_000);
    // Faux computes real prompt usage from the input (about 55k tokens here).
    await session.append([user("a".repeat(140_000)), fauxAssistantMessage("old"), user(recent), fauxAssistantMessage("ok")]);
    const engine = open();
    faux.setResponses([fauxAssistantMessage("fits")]);
    expect((await engine.prompt("first")).text).toBe("fits");
    expect((await latest())?.compaction).toBeUndefined();

    const narrow = fauxProvider({ provider: "narrow", models: [{ id: "bot", contextWindow: 64_000 }] });
    models.deleteProvider("test");
    models.setProvider(narrow.provider);
    narrow.setResponses([fauxAssistantMessage("narrow checkpoint"), fauxAssistantMessage("done")]);
    expect((await engine.prompt("next")).text).toBe("done");
    expect((await latest())?.compaction?.summary).toBe("narrow checkpoint");
    expect(faux.state.callCount).toBe(1);
    expect(narrow.state.callCount).toBe(2);
    await engine.close();
  });

  it.each([false, true])("uses the strict window minus 16384 threshold with trailing input (over: %s)", async over => {
    const { session, open, faux, latest } = await fixture(64_000);
    const last = fauxAssistantMessage("recent answer");
    // The next user message costs one estimated token. Include cached tokens when totalTokens is absent/zero.
    last.usage = { ...last.usage, input: 40_000, cacheRead: 64_000 - 16_384 - 40_000 - (over ? 0 : 1) };
    await session.append([user("archived"), fauxAssistantMessage("old answer"), user(recent), last]);
    const engine = open();
    const seen: TranscriptContext[] = [];
    faux.setResponses([...(over ? [fauxAssistantMessage("checkpoint")] : []), ctx => {
      seen.push(ctx);
      return fauxAssistantMessage("done");
    }]);
    expect((await engine.prompt("next")).text).toBe("done");
    expect(faux.state.callCount).toBe(over ? 2 : 1);
    const input = inputs(seen[0]!);
    expect(input[0]).toContain(over ? "<summary>\ncheckpoint" : "archived");
    expect(input.slice(1)).toEqual([recent, "next"]);
    expect((await latest())?.compaction?.summary).toBe(over ? "checkpoint" : undefined);
    await engine.close();
  });

  it("persists the reduced context but not summary chat bubbles, and updates a checkpoint across restarts", async () => {
    const { session, open, faux, latest } = await fixture(64_000);
    const old = "archived:" + "o".repeat(120_000);
    await session.append([user(old), fauxAssistantMessage("old answer"), user(recent), fauxAssistantMessage("recent answer")]);
    const requests: TranscriptContext[] = [];
    const responses = ["first checkpoint", "done", "resumed", "updated checkpoint", "done again", "after restart"];
    faux.setResponses(responses.map(text => ctx => {
      requests.push(ctx);
      return fauxAssistantMessage(text);
    }));
    const engine = open();
    expect((await engine.prompt("next")).text).toBe("done");
    expect(getCurrentTools(requests[0]!.messages)).toEqual([]);
    expect(inputs(requests[0]!)[0]).toContain("archived:");
    expect(inputs(requests[0]!)[0]).not.toContain("recent:");
    expect(inputs(requests[1]!)).toEqual([expect.stringContaining("first checkpoint"), recent, "next"]);
    const history = await engine.readPersistedTranscript();
    expect(history.map(m => m.text)).toEqual([old, "old answer", recent, "recent answer", "next", "done"]);
    await engine.close();
    const resumed = open();
    expect(await resumed.readPersistedTranscript()).toEqual(history);
    expect((await resumed.prompt("resume")).text).toBe("resumed");
    expect(inputs(requests[2]!)).toEqual([expect.stringContaining("first checkpoint"), recent, "next", "resume"]);
    expect(getCurrentSystemPrompt(requests[2]!.messages)).toBe("dynamic:0");
    const large = "l".repeat(120_000);
    expect((await resumed.prompt(large)).text).toBe("done again");
    expect(inputs(requests[3]!)[0]).toContain("<previous-summary>\nfirst checkpoint");
    expect(inputs(requests[3]!)[0]).not.toContain("archived:");
    await resumed.close();
    const again = open();
    expect((await again.prompt("last")).text).toBe("after restart");
    expect(inputs(requests[5]!)).toEqual([expect.stringContaining("updated checkpoint"), large, "last"]);
    expect((await again.readPersistedTranscript()).map(m => m.text)).toEqual([
      ...history.map(m => m.text), "resume", "resumed", large, "done again", "last", "after restart",
    ]);
    expect((await latest())?.messages).toHaveLength(4);
    await again.close();
  });

  it.each([false, true])("recovers an actual overflow only once without replaying the tool (repeat: %s)", async repeat => {
    const { session, open, faux, lookAround, events, latest } = await fixture();
    await session.append([user("archived"), fauxAssistantMessage("old"), user(recent), fauxAssistantMessage("ok")]);
    const engine = open();
    const retry: TranscriptContext[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("look_around", {}, { id: "one" })), overflow(),
      fauxAssistantMessage("checkpoint"), ctx => {
        retry.push(ctx);
        return repeat ? overflow() : fauxAssistantMessage("recovered");
      },
    ]);
    const result = await engine.prompt("check");
    expect(result.outcome).toBe(repeat ? "error" : "completed");
    expect(faux.state.callCount).toBe(4);
    expect(lookAround).toHaveBeenCalledOnce();
    // Only the tool continuation opens a new turn, not the compact-and-retry request.
    expect(events.filter(e => e.startsWith("turn_"))).toEqual(["turn_start", "turn_boundary", "turn_end"]);
    expect(inputs(retry[0]!)).toEqual([expect.stringContaining("checkpoint"), recent, "check"]);
    expect(getCurrentSystemPrompt(retry[0]!.messages)).toBe("dynamic:1");
    expect(retry[0]!.messages.slice(-2)).toMatchObject([
      { role: "assistant", content: [{ type: "toolCall", id: "one" }] }, { role: "toolResult", toolCallId: "one" },
    ]);
    const log = (await latest())!.messages;
    expect(log.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant", "toolResult", "assistant"]);
    expect(log.filter(m => m.role === "user" && contentText(m.content) === "check")).toHaveLength(1);
    await engine.close();
  });

  it("checks the window between tool steps and retains the call/result pair and dynamic tools", async () => {
    const { open, faux, lookAround, latest } = await fixture(64_000, "x".repeat(200_000));
    const engine = open();
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("look_around", {})),
      ctx => { requests.push(ctx); return fauxAssistantMessage("split request"); },
      ctx => { requests.push(ctx); return fauxAssistantMessage("finished"); },
      ctx => { requests.push(ctx); return fauxAssistantMessage("finished checkpoint"); },
    ]);
    expect((await engine.prompt("inspect")).text).toBe("finished");
    expect(lookAround).toHaveBeenCalledOnce();
    expect(inputs(requests[0]!)[0]).toContain("[User]: inspect");
    expect(getCurrentTools(requests[0]!.messages)).toEqual([]);
    expect(getCurrentSystemPrompt(requests[1]!.messages)).toBe("dynamic:1");
    expect(getCurrentTools(requests[1]!.messages).some(t => t.name === "look_around")).toBe(true);
    expect(inputs(requests[1]!)).toEqual([expect.stringContaining("split request")]);
    expect(requests[1]!.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
    // The final usage still includes the large result. Post-run compaction can now archive the pair.
    expect(inputs(requests[2]!)[0]).toContain("split request");
    expect(inputs(requests[2]!)[0]).toContain("[truncated]");
    const saved = (await latest())!;
    expect(saved.archived.map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(saved.messages.map(m => m.role)).toEqual(["assistant"]);
    expect(saved.compaction?.summary).toBe("finished checkpoint");
    expect((await engine.readPersistedTranscript()).map(m => m.text)).toEqual(["inspect", "finished"]);
    await engine.close();
  });

  it("handles a recoverable length stop on a single oversized input without appending it twice", async () => {
    const { open, faux, latest } = await fixture();
    const engine = open();
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "length" }),
      ctx => { requests.push(ctx); return fauxAssistantMessage("large request"); },
      ctx => { requests.push(ctx); return fauxAssistantMessage("success"); },
    ]);
    expect((await engine.prompt(recent)).text).toBe("success");
    expect(inputs(requests[0]!)[0]).toContain("recent:");
    expect(inputs(requests[1]!)).toEqual([expect.stringContaining("large request")]);
    expect((await latest())!.archived).toHaveLength(1);
    expect((await open().readPersistedTranscript()).map(m => m.text)).toEqual([recent, "success"]);
    await engine.close();
  });

  it("does not retry when there is nothing to compact", async () => {
    const { open, faux } = await fixture();
    const engine = open();
    faux.setResponses([overflow()]);
    expect((await engine.prompt("ask")).outcome).toBe("error");
    expect(faux.state.callCount).toBe(1);
    await engine.close();
  });

  it.each(["error", "abort"])("preserves history after summary %s", async mode => {
    const { session, open, faux, latest } = await fixture();
    await session.append([user("archived"), fauxAssistantMessage("old"), user(recent)]);
    const engine = open();
    let signal: AbortSignal | undefined;
    faux.setResponses([overflow(), async (_ctx, options) => {
      signal = options?.signal;
      if (mode === "abort") await engine.abort();
      return mode === "abort" ? fauxAssistantMessage("discard") : fauxAssistantMessage("partial", { stopReason: "length" });
    }]);
    expect((await engine.prompt("next")).outcome).toBe(mode === "abort" ? "aborted" : "error");
    expect(signal?.aborted).toBe(mode === "abort");
    expect(faux.state.callCount).toBe(2);
    expect((await latest())?.compaction).toBeUndefined();
    await engine.close();
    expect((await open().readPersistedTranscript()).map(m => m.text)).toEqual(["archived", "old", recent, "next"]);
  });
});
