import { testDirectory } from "../../../scripts/test-fixtures/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolContentStore } from "@orbis/runtime-bridge";
import { describe, expect, it, vi } from "vitest";
import {
  RuntimeEventSchema,
  RuntimeMetadataSchema,
  WIRE_LIVE_LIMIT_BYTES,
  type ChatMessage,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import { ManagedSessionCore, type ManagedSessionTurnDriver } from "./managed-session-core.js";
import { BOT_FOREMAN_SESSION_FEATURES, createStandardSessionProfile, type ManagedSessionTurnOutcome, type SessionProfile } from "./session-profile.js";

function createTestCore(overrides: {
  profile?: SessionProfile;
  readTranscript?: () => Promise<Array<{ role: "user" | "assistant"; text: string; timestamp: number }>>;
  appendTranscript?: (records: Array<{ role: "user" | "assistant"; text: string; timestamp: number }>) => Promise<void>;
  clearTranscript?: () => Promise<void>;
  executeTurn: (
    request: { promptText: string; displayText: string; silentUserBubble?: boolean | undefined },
    driver: ManagedSessionTurnDriver,
  ) => Promise<ManagedSessionTurnOutcome>;
  abortTurn?: () => Promise<void>;
  steerInFlight?: (request: { promptText: string; displayText: string }) => Promise<boolean>;
}) {
  const events: RuntimeEvent[] = [];
  const metas: RuntimeMetadata[] = [];
  const profile: SessionProfile = overrides.profile ?? {
    role: "bot_foreman",
    publicRuntimeId: "orbis-bot:test",
    features: BOT_FOREMAN_SESSION_FEATURES,
  };
  const core = new ManagedSessionCore({
    botId: "test",
    publicRuntimeId: "orbis-bot:test",
    agentKind: "claude",
    profile: () => profile,
    transcript: {
      read: overrides.readTranscript ?? (async () => []),
      ...(overrides.appendTranscript ? { appendMany: overrides.appendTranscript } : {}),
      ...(overrides.clearTranscript ? { clear: overrides.clearTranscript } : {}),
    },
    buildMetadata: ({ status, sessionLeafId, contextUsage }) => ({
      runtimeId: "orbis-bot:test",
      sessionId: "orbis-bot:test",
      name: "Test Bot",
      sessionName: "Test Bot",
      cwd: "/tmp/test-bot",
      hostname: "dev-host",
      status,
      sessionGraphSync: true,
      sessionLeafId,
      ...(contextUsage ? { contextUsage } : {}),
      steerSupported: true,
      botRole: "foreman",
    }),
    buildSlashCommands: () => [],
    executeTurn: overrides.executeTurn,
    abortTurn: overrides.abortTurn ?? (async () => {}),
    steerInFlight: overrides.steerInFlight,
  });

  core.attachHost({
    onEvent: (ev) => {
      RuntimeEventSchema.parse(ev);
      events.push(ev);
    },
    onMetadataChange: (meta) => {
      RuntimeMetadataSchema.parse(meta);
      metas.push(meta);
    },
    getBotIdentity: () => ({ botName: "Test Bot", homeDir: "/tmp/test-bot", hostname: "dev-host", notices: [] }),
    getSkillCommands: () => [],
  });

  return { core, events, metas };
}

describe("ManagedSessionCore concurrency, lifecycle, and schema invariants", () => {
  // P0-5: Concurrent cold-start submitPrompt calls during hydrate() must never launch two turns simultaneously.
  it("reserves active turn synchronously before hydrate() to prevent concurrent dual-turn races", async () => {
    let releaseHydrate!: () => void;
    const hydrateGate = new Promise<void>((resolve) => {
      releaseHydrate = resolve;
    });
    const startedPrompts: string[] = [];
    let concurrentCount = 0;
    let maxConcurrent = 0;

    const { core } = createTestCore({
      readTranscript: async () => {
        await hydrateGate;
        return [];
      },
      executeTurn: async (req, driver) => {
        concurrentCount += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrentCount);
        startedPrompts.push(req.promptText);
        await new Promise((r) => setTimeout(r, 15));
        driver.appendText(`reply:${req.promptText}`);
        concurrentCount -= 1;
        return { ok: true, outcome: "completed", text: `reply:${req.promptText}` };
      },
    });

    try {
      // Submit first turn while hydrate() is still blocked, then immediately submit a non-delivery turn and a followUp.
      const p1 = core.submitPrompt({ messageId: "m1", displayText: "first", promptText: "first" });
      const pReject = core.submitPrompt({ messageId: "m-busy", displayText: "busy", promptText: "busy" });
      const p2 = core.submitPrompt({ messageId: "m2", displayText: "second", promptText: "second", delivery: "followUp" });

      expect(core.isRunning()).toBe(true);
      expect(await pReject).toMatchObject({ ok: false, errorMessage: "runtime_busy" });

      releaseHydrate();
      const [o1, o2] = await Promise.all([p1, p2]);
      expect(o1).toEqual({ ok: true, outcome: "completed", text: "reply:first" });
      expect(o2).toEqual({ ok: true, outcome: "completed", text: "reply:second" });
      expect(maxConcurrent).toBe(1);
      expect(startedPrompts).toEqual(["first", "second"]);
    } finally {
      await core.close();
    }
  });

  // P1-4: reset() while a turn is active detaches it synchronously so stale writes never pollute cleared history.
  it("prevents a stale in-flight turn from mutating cleared entries or transcript after reset()", async () => {
    let capturedDriver!: ManagedSessionTurnDriver;
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const transcriptWrites: unknown[] = [];

    const { core, events } = createTestCore({
      appendTranscript: async (records) => {
        transcriptWrites.push(...records);
      },
      executeTurn: async (_req, driver) => {
        capturedDriver = driver;
        driver.appendText("before-reset");
        await turnGate;
        // Late writes after reset() must be ignored.
        driver.appendText("stale-after-reset");
        driver.beginTool("t-stale", "bash");
        driver.finishTool("t-stale", "bash", "stale-output", false);
        return { ok: true, outcome: "completed", text: "before-resetstale-after-reset" };
      },
    });

    try {
      await core.hydrate();
      const pending = core.submitPrompt({ messageId: "m1", displayText: "hello", promptText: "hello" });
      await vi.waitFor(() => expect(capturedDriver).toBeDefined());

      await core.reset();
      expect(core.isRunning()).toBe(false);
      expect(core.entries()).toEqual([]);
      expect(events.some((e) => e.type === "turn.finished" && e.outcome === "cancelled")).toBe(true);

      releaseTurn();
      const outcome = await pending;
      expect(outcome.outcome).toBe("aborted");
      expect(core.entries()).toEqual([]);
      expect(transcriptWrites).toEqual([]);
    } finally {
      await core.close();
    }
  });

  // P1-5: steerInFlight runs prepare(), commits receipt + user bubble on success, and falls back to starting a turn if active turn finished.
  it("runs prepare and handles both native steerInFlight success and idle fallback cleanly", async () => {
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    const executedPrompts: string[] = [];
    const steeredPrompts: string[] = [];
    let allowNativeSteer = true;
    const attachment = `/tmp/test-bot/.orbis-uploads/${"a".repeat(64)}/chart.png`;
    const displayText = `steer me\n\n附件路径：\n${attachment}`;
    const appendTranscript = vi.fn(async () => {});

    const { core, events } = createTestCore({
      appendTranscript,
      executeTurn: async (req, driver) => {
        executedPrompts.push(req.promptText);
        if (req.promptText === "turn-1") {
          await turn1Gate;
        }
        driver.appendText(`done:${req.promptText}`);
        return { ok: true, outcome: "completed", text: `done:${req.promptText}` };
      },
      steerInFlight: async (req) => {
        steeredPrompts.push(req.promptText);
        return allowNativeSteer;
      },
    });

    try {
      await core.hydrate();
      const p1 = core.submitPrompt({ messageId: "m1", displayText: "turn-1", promptText: "turn-1" });
      await vi.waitFor(() => expect(executedPrompts).toEqual(["turn-1"]));

      // Native steer runs prepare() and commits user bubble + receipt.
      const steerOk = await core.submitPrompt({
        commandId: "cmd-steer-1",
        messageId: "m-steer-1",
        displayText, attachments: [attachment],
        promptText: "steer me",
        delivery: "steer",
        prepare: async () => ({ ok: true, promptText: "PREPARED:steer me" }),
      });
      expect(steerOk).toEqual({ ok: true, outcome: "completed", text: "" });
      expect(steeredPrompts).toEqual(["PREPARED:steer me"]);
      expect(events.find(e => e.type === "message.finished" && e.message.clientMessageId === "m-steer-1"))
        .toMatchObject({ message: { content: [{ type: "text", text: displayText }] } });

      // Duplicate messageId after successful native steer is deduplicated as already_delivered.
      const dupSteer = await core.submitPrompt({
        commandId: "cmd-steer-dup",
        messageId: "m-steer-1",
        displayText, attachments: [attachment],
        promptText: "steer me",
        delivery: "steer",
      });
      expect(dupSteer.ok).toBe(true);
      expect(
        events.some((e) => e.type === "command.result" && e.commandId === "cmd-steer-dup" && e.status === "already_delivered"),
      ).toBe(true);

      // Fallback steer: turn 1 finishes while steerInFlight returns false -> must start turn immediately instead of stranding in queue.
      allowNativeSteer = false;
      const steerFallbackPromise = core.submitPrompt({
        commandId: "cmd-steer-2",
        messageId: "m-steer-2",
        displayText: "fallback steer",
        promptText: "fallback steer",
        delivery: "steer",
        prepare: async () => {
          releaseTurn1();
          await p1;
          return { ok: true, promptText: "PREPARED:fallback steer" };
        },
      });
      const fallbackOutcome = await steerFallbackPromise;
      expect(fallbackOutcome).toEqual({ ok: true, outcome: "completed", text: "done:PREPARED:fallback steer" });
      expect(executedPrompts).toEqual(["turn-1", "PREPARED:fallback steer"]);
      expect(appendTranscript).toHaveBeenNthCalledWith(1, [
        expect.objectContaining({ role: "user", text: "turn-1" }),
        expect.objectContaining({ role: "user", text: displayText }),
        expect.objectContaining({ role: "assistant", text: "done:turn-1" }),
      ]);
    } finally {
      await core.close();
    }
  });

  it("keeps one Bot reply across tools and commits background results only at settlement", async () => {
    const appendTranscript = vi.fn(async () => {});
    const { core, events } = createTestCore({
      appendTranscript,
      executeTurn: async ({ promptText }, driver) => {
        driver.appendThinking("private");
        driver.appendText(promptText === "chat" ? "第一段" : "[[SIL");
        driver.beginTool("tool", "read");
        driver.finishTool("tool", "read", "private", false);
        if (promptText !== "chat") driver.turnBoundary();
        driver.appendText(promptText === "chat" ? "第二段" : "ENT]]");
        return { ok: true, outcome: "completed", text: promptText === "chat" ? "第一段\n\n第二段" : "[[SILENT]]" };
      },
    });
    try {
      await core.submitPrompt({ displayText: "chat", promptText: "chat" });
      expect(core.entries().map(e => e.data.message)).toMatchObject([
        { role: "user" }, { role: "assistant", content: [{ type: "text", text: "第一段\n\n第二段" }] },
      ]);
      expect(JSON.stringify(events)).not.toContain("private");
      events.length = 0;
      appendTranscript.mockClear();
      const outcome = await core.submitPrompt({ displayText: "", promptText: "wake", silentUserBubble: true });
      expect(outcome.text).toBe("");
      expect(events.some(e => e.type.startsWith("message."))).toBe(false);
      expect(events.find(e => e.type === "turn.finished")).toMatchObject({ persistedMessages: [] });
      expect(core.entries()).toHaveLength(2);
      expect(appendTranscript).not.toHaveBeenCalled();
    } finally {
      await core.close();
    }
  });

  it.each([true, false])("preserves background tool paragraphs and respects wireSegmentation=%s", async wireSegmentation => {
    const tail = "核验🧭".repeat(1100);
    const expected = `第一段\n\n${tail}`;
    const appendTranscript = vi.fn(async () => {});
    const { core, events } = createTestCore({
      profile: { role: "bot_foreman", features: { ...BOT_FOREMAN_SESSION_FEATURES, wireSegmentation } },
      appendTranscript,
      executeTurn: async (_request, driver) => {
        driver.appendText("第一段");
        driver.beginTool("t", "read");
        driver.finishTool("t", "read", "ok", false);
        driver.turnBoundary();
        driver.appendText(tail);
        return { ok: true, outcome: "completed", text: `第一段${tail}` };
      },
    });
    try {
      const outcome = await core.submitPrompt({ displayText: "", promptText: "wake", silentUserBubble: true });
      expect(outcome.text).toBe(expected);
      const pieces = core.entries().map(entry => (entry.data.message as ChatMessage).content[0])
        .map(block => block?.type === "text" ? block.text : "");
      expect(pieces.join("")).toBe(expected);
      if (wireSegmentation) {
        expect(pieces.length).toBeGreaterThan(1);
        for (const part of pieces) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(WIRE_LIVE_LIMIT_BYTES / 2);
        expect(core.entries()[0]!.entryId).toContain(":bot-turn:");
        for (const later of core.entries().slice(1)) {
          expect(later.entryId).not.toContain(":bot-turn:");
        }
      } else {
        expect(pieces).toHaveLength(1);
        expect(core.entries()[0]!.entryId).toContain(":bot-turn:");
      }
      expect(events.some(e => e.type === "message.started" || e.type === "message.delta")).toBe(false);
      expect(events.filter(e => e.type === "message.finished")).toHaveLength(pieces.length);
      expect(events.find(e => e.type === "turn.finished")?.persistedMessages).toHaveLength(pieces.length);
      expect(appendTranscript).toHaveBeenCalledWith([expect.objectContaining({ role: "assistant", text: expected })]);
    } finally {
      await core.close();
    }
  });

  // P0-3 + P1-7 + P1-8 + UTF-8: contextUsage clamping, tool order preservation, finished non-regression, detachHost cleanup, multibyte segmentation.
  it("clamps contextUsage, preserves tool order without regressing finished tools, cleans interactions on detachHost, and segments multibyte UTF-8 cleanly", async () => {
    const hugeCjk = "中文测试😀".repeat(Math.ceil((WIRE_LIVE_LIMIT_BYTES * 0.7) / Buffer.byteLength("中文测试😀")));
    const { core, events } = createTestCore({
      profile: createStandardSessionProfile(),
      executeTurn: async (_req, driver) => {
        driver.appendThinking("ordinary reasoning");
        driver.beginTool("tc-1", "bash", { command: "echo 1" });
        driver.beginTool("tc-2", "read", { path: "a.ts" });
        // Re-entering beginTool on tc-1 preserves order=0; finishing tc-1 then re-calling beginTool must NOT regress it.
        driver.beginTool("tc-1", "bash", { command: "echo 1 --full" });
        driver.finishTool("tc-1", "bash", "ok", false);
        driver.beginTool("tc-1", "bash", { command: "stale" });
        driver.finishTool("tc-2", "read", "content", false);
        driver.appendText(hugeCjk);
        return { ok: true, outcome: "completed", text: hugeCjk };
      },
    });

    const directory = await testDirectory(join(tmpdir(), "orbis-standard-tool-"));
    const store = await ToolContentStore.create({ directory, producerId: "standard" });
    core.setToolContentStore(store, "host-local");
    try {
      await core.hydrate();
      // Context usage > 100% clamps cleanly to 100 and passes RuntimeMetadataSchema;
      // fractional positive window clamps to >= 1; non-positive window clears contextUsage.
      core.setContextUsage({ tokens: 350_000, contextWindow: 200_000 });
      expect(core.metadata().contextUsage).toEqual({ tokens: 350_000, contextWindow: 200_000, percent: 100 });
      core.setContextUsage({ tokens: 50, contextWindow: 0.4 });
      expect(core.metadata().contextUsage).toEqual({ tokens: 50, contextWindow: 1, percent: 100 });
      core.setContextUsage({ tokens: 50, contextWindow: 0 });
      expect(core.metadata().contextUsage).toBeUndefined();

      const outcome = await core.submitPrompt({ messageId: "m-cjk", displayText: "go", promptText: "go" });
      expect(outcome.ok).toBe(true);

      // Verify tool order preservation & finished phase remained finished.
      const toolEntries = core
        .entries()
        .map((e) => e.data.message as ChatMessage | undefined)
        .filter((m): m is ChatMessage => m?.role === "tool");
      expect(toolEntries).toHaveLength(2);
      expect(toolEntries[0]!.toolSummary?.order).toBe(0);
      expect(toolEntries[0]!.toolSummary?.phase).toBe("finished");
      expect(toolEntries[1]!.toolSummary?.order).toBe(1);
    expect(core.entries().some(e => (e.data.message as ChatMessage).content.some(b => b.type === "thinking"))).toBe(true);
    const page = await core.toolContents.read("dev-1", {
      type: "session.tool.content.read", requestId: "standard-read", viewerId: "viewer-1", offset: 0,
      runtimeId: "orbis-bot:test", locator: { projectionVersion: 1, tool: toolEntries[0]!.toolSummary!.tool, part: "output" },
      read: null, maxBytes: 4096,
    });
    expect(page.text).toBe("ok");
      // Verify multibyte UTF-8 wire segmentation emitted >= 2 segments with zero U+FFFD corruption.
      const assistantEntries = core
        .entries()
        .map((e) => e.data.message as ChatMessage | undefined)
        .filter((m): m is ChatMessage => m?.role === "assistant");
      expect(assistantEntries.length).toBeGreaterThanOrEqual(2);
      const joined = assistantEntries
        .flatMap((m) => m.content)
        .filter((b): b is Extract<ChatMessage["content"][number], { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("");
      expect(joined).toBe(hugeCjk);
      expect(joined).not.toContain("\uFFFD");

      // P1-8: detachHost cancels pending interactions and clears timers cleanly.
      const onResolve = vi.fn(() => true);
      core.addInteraction({ requestId: "int-1", extensionId: "test", kind: "confirm", title: "Confirm?" }, onResolve);
      expect(core.hasPendingInteractions()).toBe(true);
      core.detachHost();
      expect(core.hasPendingInteractions()).toBe(false);
      expect(onResolve).toHaveBeenCalledWith({ kind: "cancel" });
      expect(events.length).toBeGreaterThan(0);
    } finally {
      await core.close();
      await store.dispose();
    }
  });

  it("marks only the first segment of non-user-preceded standby Bot turns with bot-turn boundary", async () => {
    const { buildSegmentedStandbyEntries } = await import("./bot-engine.js");
    const longSilentReply = "巡检汇报📡".repeat(400);
    const restored = buildSegmentedStandbyEntries(
      "ops",
      [
        { role: "user", text: "早安", timestamp: 1_000 },
        { role: "assistant", text: "早安，今日任务正常。", timestamp: 2_000 },
        { role: "assistant", text: longSilentReply, timestamp: 3_600_000 },
      ],
      [],
    );
    expect(restored[0]!.entryId).not.toContain(":bot-turn:");
    expect(restored[1]!.entryId).not.toContain(":bot-turn:");
    expect(restored.length).toBeGreaterThan(3);
    expect(restored[2]!.entryId).toContain(":bot-turn:");
    for (const continuation of restored.slice(3)) {
      expect(continuation.entryId).not.toContain(":bot-turn:");
    }
  });
});
