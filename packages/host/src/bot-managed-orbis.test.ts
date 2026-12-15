import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RuntimeEventSchema,
  WIRE_LIVE_LIMIT_BYTES,
  type ChatMessage,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import { ToolContentStore } from "@orbis/runtime-bridge";
import type { BotCoreEngine, BotCoreStreamEvent } from "./bot-core-engine.js";
import { BotManagedOrbisSession } from "./bot-managed-orbis.js";
import type { BotModelResolver } from "./bot-model-resolver.js";

function createFakeOrbisCore(onPrompt: (emit: (ev: BotCoreStreamEvent) => void, text: string) => Promise<{ ok: boolean; text: string; outcome: "completed" | "aborted" | "error"; errorMessage?: string }>) {
  const listeners = new Set<(ev: BotCoreStreamEvent) => void>();
  const emit = (ev: BotCoreStreamEvent) => {
    for (const l of listeners) l(ev);
  };
  let running = false;
  const engine = {
    subscribe: (l: (ev: BotCoreStreamEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    isRunning: () => running,
    getSessionId: () => "orbis-core-sess-1",
    getModelState: () => ({
      thinkingLevel: "medium" as const,
      supportedThinkingLevels: ["off", "low", "medium", "high"] as const,
      modelLabel: "GPT-5.4",
      modelReady: true,
    }),
    getActiveModelInfo: () => ({ provider: "openai", id: "gpt-5.4", name: "GPT-5.4" }),
    probeModel: vi.fn(async () => ({ ready: true as const, modelLabel: "GPT-5.4" })),
    setThinkingLevel: vi.fn(async () => {}),
    readPersistedTranscript: vi.fn(async () => []),
    prompt: vi.fn(async (text: string) => {
      running = true;
      try {
        return await onPrompt(emit, text);
      } finally {
        running = false;
      }
    }),
    abort: vi.fn(async () => {}),
    resetSession: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as BotCoreEngine;

  const modelResolver = {
    listCandidates: vi.fn(async () => [
      { provider: "openai", id: "gpt-5.4", label: "GPT-5.4", providerLabel: "OpenAI" },
    ]),
  } as unknown as BotModelResolver;

  return { engine, modelResolver };
}

describe("BotManagedOrbisSession (ADR-0115 Phase 4)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("restores uploads from the built-in engine's native model transcript without replaying context", async () => {
    const botHome = join(tmpdir(), "bot-home");
    const file = join(botHome, ".orbis-uploads", "a".repeat(64), "plan.pdf");
    const { engine, modelResolver } = createFakeOrbisCore(async () => { throw new Error("unexpected prompt"); });
    const paths = JSON.stringify([file]);
    vi.mocked(engine.readPersistedTranscript).mockResolvedValue([{
      role: "user", timestamp: 1,
      text: `[Orbis Bot 上下文更新]\n记忆\n[上下文更新结束]\n\n看计划\n\n[用户附带的本机文件绝对路径（可在 dispatch_worker / send_to_worker 的 attachments 参数中透传）：${paths}；非图片文件：${paths}]`,
    }]);
    const managed = new BotManagedOrbisSession({ botId: "default", botHome, engine, modelResolver });
    const events: RuntimeEvent[] = [];
    managed.attachHost({
      onEvent: ev => events.push(ev), onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Bot", homeDir: botHome, hostname: "host", notices: [] }),
      getSkillCommands: () => [],
    });
    try {
      await managed.hydrate();
      managed.dispatchCommand("sync", { type: "session.sync", sessionId: "orbis-bot", syncId: "s", range: "preview" });
      const snap = events.find(e => e.type === "session.snapshot");
      expect(snap?.entries[0]?.data.message).toMatchObject({ content: [{ type: "text", text: `看计划\n\n附件路径：\n${file}` }] });
      expect(engine.prompt).not.toHaveBeenCalled();
    } finally {
      await managed.close();
    }
  });

  // Built-in OrbisCore engine delivers segmentation, contextUsage, compaction activity, and hidden tool output.
  it("delivers wire segmentation, contextUsage, compaction activity, and hidden tool calls", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-managed-orbis-"));
    dirs.push(root);
    const toolStore = await ToolContentStore.create({
      directory: join(root, "tool-store"),
      producerId: "test-orbis-bot",
    });

    let hugeReply = "O".repeat(Math.floor(WIRE_LIVE_LIMIT_BYTES * 0.75));
    const fullToolOutput = "ORBIS_CORE_TOOL_LINE\n".repeat(30);
    const { engine, modelResolver } = createFakeOrbisCore(async (emit) => {
      emit({ type: "compaction_status", phase: "running" });
      emit({ type: "compaction_status", phase: "idle" });
      emit({ type: "thinking_delta", delta: "private-noise" });
    emit({ type: "tool_start", toolName: "bash", toolCallId: "oc-1", args: { command: "git status" } });
      emit({ type: "tool_end", toolName: "bash", toolCallId: "oc-1", isError: false, resultText: fullToolOutput });
      emit({ type: "text_delta", delta: hugeReply });
      emit({ type: "context_usage", tokens: 32_000, contextWindow: 128_000 });
      return { ok: true, outcome: "completed", text: hugeReply };
    });

    const managed = new BotManagedOrbisSession({
      botId: "default",
      botHome: root,
      engine,
      modelResolver,
    });
    managed.setToolContentStore(toolStore, "host-local");

    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: (meta) => metas.push(meta),
      getBotIdentity: () => ({ botName: "Orbis Bot", homeDir: root, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:daily", description: "Daily", source: "skill" }],
    });

    try {
      const outcome = await managed.submitPrompt({
        commandId: "c1",
        messageId: "m1",
        displayText: "检查状态",
        promptText: "检查状态",
      });
      expect(outcome).toEqual({ ok: true, outcome: "completed", text: hugeReply });

      // Context usage published on metadata (32k / 128k = 25%).
      expect(managed.metadata().contextUsage).toEqual({ tokens: 32_000, contextWindow: 128_000, percent: 25 });

      // Compaction execution.activity emitted.
      expect(events.some((e) => e.type === "execution.activity" && e.compaction !== "unavailable" && e.compaction.phase === "running")).toBe(true);

      // Wire segmentation without tool or reasoning entries.
      expect(events.some(e => e.type === "tool.activity" || e.type === "execution.tasks")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("private-noise");
      events.length = 0;
      managed.dispatchCommand("sync-1", {
        type: "session.sync",
        sessionId: "orbis-bot",
        syncId: "s1",
        range: "preview",
      });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.snapshot")).toBe(true));
      const snap = events.find((e) => e.type === "session.snapshot");
      if (snap?.type === "session.snapshot") {
        const assistantEntries = snap.entries.filter((e) => (e.data.message as ChatMessage | undefined)?.role === "assistant");
        expect(assistantEntries.length).toBeGreaterThanOrEqual(2);
        const toolEntry = snap.entries.find((e) => (e.data.message as ChatMessage | undefined)?.role === "tool");
        expect(toolEntry).toBeUndefined();
        expect(assistantEntries.flatMap(e => (e.data.message as ChatMessage).content).some(b => b.type === "thinking")).toBe(false);
      }

      events.length = 0;
      hugeReply = "[[SILENT]]";
      const background = await managed.submitPrompt({ messageId: "bg-silent", displayText: "", promptText: "[后台事件：等待条件满足]", silentUserBubble: true });
      expect(background).toMatchObject({ ok: true, text: "" });
      expect(events.filter(e => e.type.startsWith("message.") || e.type === "execution.tasks")).toEqual([]);
      expect(events.filter(e => e.type === "turn.finished").at(-1)).toMatchObject({ persistedMessages: [] });
      expect(JSON.stringify(events)).not.toContain("[[SILENT]]");
    } finally {
      await managed.close();
      await toolStore.dispose();
    }
  });

  // P2: silentUserBubble skips NO_MODEL_REPLY fallback on missing credentials, and resetSession resets core before engine.
  it("skips NO_MODEL_REPLY on silent background turns and resets ManagedSessionCore before engine.resetSession", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-managed-orbis-p2-"));
    dirs.push(root);
    const callOrder: string[] = [];
    let holdPrompt = false;
    let releasePrompt!: () => void;
    const { engine, modelResolver } = createFakeOrbisCore(async () => {
      if (holdPrompt) {
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
        return { ok: false, outcome: "aborted", text: "" };
      }
      return {
        ok: false,
        outcome: "error",
        text: "",
        errorMessage: "no_configured_model_credentials",
      };
    });
    vi.mocked(engine.abort).mockImplementation(async () => {
      callOrder.push("core.abort");
      releasePrompt?.();
    });
    vi.mocked(engine.resetSession).mockImplementation(async () => {
      callOrder.push("engine.resetSession");
    });

    const managed = new BotManagedOrbisSession({
      botId: "default",
      botHome: root,
      engine,
      modelResolver,
    });
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Orbis Bot", homeDir: root, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [],
    });

    try {
      const bgOutcome = await managed.submitPrompt({
        messageId: "bg-nocred",
        displayText: "[后台事件：测试]",
        promptText: "[后台事件：测试]",
        silentUserBubble: true,
      });
      expect(bgOutcome).toEqual({
        ok: false,
        outcome: "error",
        text: "",
        errorMessage: "no_configured_model_credentials",
      });

      const userOutcome = await managed.submitPrompt({
        messageId: "u-nocred",
        displayText: "你好",
        promptText: "你好",
      });
      expect(userOutcome.ok).toBe(true);
      expect(userOutcome.text).toContain("尚未配置可用的模型供应商凭据");

      // Start an active turn, then resetSession() -> ManagedSessionCore.reset() must abort BEFORE engine.resetSession().
      holdPrompt = true;
      const inflight = managed.submitPrompt({ messageId: "u-active", displayText: "run", promptText: "run" });
      await vi.waitFor(() => expect(managed.isRunning()).toBe(true));
      await managed.resetSession();
      await inflight;
      expect(callOrder).toEqual(["core.abort", "engine.resetSession"]);
    } finally {
      await managed.close();
    }
  });
});
