import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import { BotEngineTranscriptStore } from "./bot-engine.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManagedPiSession } from "./bot-managed-pi.js";
import { BotManager } from "./bot-manager.js";

interface FakePiChild {
  readonly child: ChildProcess;
  readonly received: Array<Record<string, unknown>>;
  emitFrame: (frame: Record<string, unknown>) => void;
}

function createFakePiProcess(
  onInput: (frame: Record<string, unknown>, proc: FakePiChild) => void,
) {
  const procs: FakePiChild[] = [];
  const spawnProcess = vi.fn(() => {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const received: Array<Record<string, unknown>> = [];
    let exitCode: number | null = null;
    const child = Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      pid: 43000 + procs.length,
      get exitCode() {
        return exitCode;
      },
      kill: vi.fn(() => {
        if (exitCode === null) {
          exitCode = 0;
          emitter.emit("exit", 0, null);
        }
        return true;
      }),
    }) as unknown as ChildProcess;

    const fake: FakePiChild = {
      child,
      received,
      emitFrame(frame) {
        stdout.write(`${JSON.stringify(frame)}\n`);
      },
    };
    procs.push(fake);

    let buf = "";
    stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        received.push(parsed);
        queueMicrotask(() => onInput(parsed, fake));
      }
    });
    return child;
  });
  return { spawnProcess, procs };
}

describe("BotManagedPiSession (ADR-0115 Phase 4)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeDirs() {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-managed-pi-"));
    dirs.push(root);
    return {
      botHome: join(root, "bot-home"),
      stateDir: join(root, "state"),
      cwd: root,
    };
  }

  // 0-Token standby hydrates persisted transcript without spawning Pi CLI.
  it("operates in 0-Token standby mode before first prompt", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const transcript = new BotEngineTranscriptStore(botHome, "pi");
    const text = `旧消息\n\n附件路径：\n${join(botHome, ".orbis-uploads", "b".repeat(64), "chart.png")}`;
    await transcript.appendMany([
      { role: "user", text, timestamp: 1000 },
      { role: "assistant", text: "old pi reply", timestamp: 1001 },
    ]);

    const spawnProcess = vi.fn();
    const managed = new BotManagedPiSession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "tok-pi",
      resolveCwd: () => cwd,
      resolveCli: async () => ({ command: "pi", prefixArgs: [] }),
      spawnProcess,
    });

    const events: RuntimeEvent[] = [];
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Pi Bot", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [],
    });

    managed.dispatchCommand("sync-1", {
      type: "session.sync",
      sessionId: "orbis-bot:alpha",
      syncId: "s1",
      range: "preview",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.snapshot")).toBe(true));
    const snap = events.find((e) => e.type === "session.snapshot");
    expect(snap?.type === "session.snapshot" && snap.entries.length).toBe(2);
    expect(snap?.entries[0]?.data.message).toMatchObject({ role: "user", content: [{ type: "text", text }] });
    expect(spawnProcess).not.toHaveBeenCalled();
    await managed.close();
  });

  // Full Pi RPC flow: segmentation, contextUsage, compaction + retry activity, hidden tool output, native steer, /compact, extension UI.
  it("delivers segmentation, contextUsage, compaction/retry activity, hidden tool calls, steer, and /compact", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const toolStore = await ToolContentStore.create({
      directory: join(stateDir, "tool-store"),
      producerId: "test-pi-bot",
    });
    let hugeReply = "P".repeat(Math.floor(WIRE_LIVE_LIMIT_BYTES * 0.75));
    const fullToolOutput = "PI_TOOL_RESULT_ROW\n".repeat(30);
    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];
    let finishTurnFn: (() => void) | undefined;

    const fake = createFakePiProcess((frame, proc) => {
      const id = frame.id;
      const type = frame.type;
      if (type === "get_state") {
        proc.emitFrame({
          type: "response",
          id,
          success: true,
          data: {
            sessionId: "pi-sess-1",
            thinkingLevel: "medium",
            model: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Sonnet 4.6", contextWindow: 200_000 },
          },
        });
        return;
      }
      if (type === "get_available_models") {
        proc.emitFrame({
          type: "response",
          id,
          success: true,
          data: {
            models: [
              { provider: "anthropic", id: "claude-sonnet-4-6", name: "Sonnet 4.6", contextWindow: 200_000 },
            ],
          },
        });
        return;
      }
      if (type === "compact") {
        proc.emitFrame({ type: "response", id, success: true, data: {} });
        return;
      }
      if (type === "steer") {
        proc.emitFrame({ type: "response", id, success: true, data: {} });
        finishTurnFn?.();
        return;
      }
      if (type === "prompt") {
        proc.emitFrame({ type: "response", id, success: true, data: {} });
        proc.emitFrame({ type: "auto_compaction_start" });
        proc.emitFrame({ type: "auto_compaction_end", aborted: false });
        proc.emitFrame({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "429" });
        proc.emitFrame({ type: "auto_retry_end", success: true });
        proc.emitFrame({ type: "tool_execution_start", toolName: "bash", toolCallId: "pt-1", args: { command: "ls -la" } });
        proc.emitFrame({ type: "tool_execution_end", toolName: "bash", toolCallId: "pt-1", isError: false, result: { content: [{ type: "text", text: fullToolOutput }] } });
        proc.emitFrame({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "private-noise" } });
        finishTurnFn = () => {
          proc.emitFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: hugeReply } });
          proc.emitFrame({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: hugeReply }], usage: { totalTokens: 16_000 } },
          });
          proc.emitFrame({ type: "agent_settled" });
        };
        if (hugeReply === "[[SILENT]]") finishTurnFn();
        else proc.emitFrame({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Approve action?" });
      }
    });

    const onBound = vi.fn();
    const managed = new BotManagedPiSession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "secret-pi-token",
      resolveCwd: () => cwd,
      resolveCli: async () => ({ command: "pi", prefixArgs: [] }),
      spawnProcess: fake.spawnProcess,
      onSessionBound: onBound,
    });
    managed.setToolContentStore(toolStore, "host-local");
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
        if (ev.type === "interaction.requested" && ev.request.kind === "confirm") {
          managed.dispatchCommand("ui-resp", {
            type: "interaction.respond",
            requestId: ev.request.requestId,
            extensionId: ev.request.extensionId,
            response: { kind: "confirm", value: true },
          });
          // Send native in-flight steer while turn is running!
          void managed.submitPrompt({
            commandId: "steer-1",
            messageId: "steer-msg-1",
            displayText: "重点看报错",
            promptText: "重点看报错",
            delivery: "steer",
          });
        }
      },
      onMetadataChange: (meta) => metas.push(meta),
      getBotIdentity: () => ({ botName: "Pi Foreman", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:check", description: "Check status", source: "skill" }],
    });

    try {
      const outcome = await managed.submitPrompt({
        commandId: "cmd-1",
        messageId: "m-1",
        displayText: "跑一下检查",
        promptText: "跑一下检查",
      });
      expect(outcome).toEqual({ ok: true, outcome: "completed", text: hugeReply });
      expect(onBound).toHaveBeenCalledWith("pi-sess-1");

      // Extension script written with token.
      const extScript = await readFile(join(botHome, "bin", "orbis-bot-pi-ext.mjs"), "utf8");
      expect(extScript).toContain("secret-pi-token");

      // Native steer RPC and extension_ui_response sent to Pi child.
      const proc = fake.procs[0]!;
      expect(proc.received).toContainEqual(expect.objectContaining({ type: "extension_ui_response", id: "ui-1", confirmed: true }));
      expect(proc.received).toContainEqual(expect.objectContaining({ type: "steer", message: "重点看报错" }));

      // Context usage reported accurately (16k / 200k = 8%).
      expect(managed.metadata().contextUsage).toEqual({ tokens: 16_000, contextWindow: 200_000, percent: 8 });

      // Compaction and retry execution.activity events emitted.
      expect(events.some((e) => e.type === "execution.activity" && e.compaction !== "unavailable" && e.compaction.phase === "running")).toBe(true);
      expect(events.some((e) => e.type === "execution.activity" && e.retry !== "unavailable" && e.retry.phase === "running")).toBe(true);

      // /compact slash command runs Pi RPC compact.
      expect(managed.dispatchCommand("compact-1", { type: "slash.execute", name: "compact", args: "" })).toBe("handled");
      await vi.waitFor(() => expect(proc.received.some((m) => m.type === "compact")).toBe(true));

      // Wire segmentation without tool or reasoning entries.
      expect(events.some(e => e.type === "tool.activity" || e.type === "execution.tasks")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("private-noise");
      events.length = 0;
      managed.dispatchCommand("sync-live", {
        type: "session.sync",
        sessionId: "orbis-bot:alpha",
        syncId: "s-live",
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
      await managed.resetSession();
      expect(managed.getEngineSessionId()).toBeNull();
    } finally {
      await managed.close();
      await toolStore.dispose();
    }
  });

  // Full BotForemanBackend + BotManager + BotManagedPiSession integration.
  it("integrates BotForemanBackend and BotManager directly with BotManagedPiSession", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const fake = createFakePiProcess((frame, proc) => {
      if (frame.type === "get_state") {
        proc.emitFrame({ type: "response", id: frame.id, success: true, data: { sessionId: "pi-int-1", thinkingLevel: "low" } });
      } else if (frame.type === "get_available_models") {
        proc.emitFrame({ type: "response", id: frame.id, success: true, data: { models: [] } });
      } else if (frame.type === "prompt") {
        proc.emitFrame({ type: "response", id: frame.id, success: true, data: {} });
        proc.emitFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Pi 工头完成" } });
        proc.emitFrame({ type: "agent_settled" });
      }
    });

    const manager = new BotManager(stateDir, { botId: "alpha", homeDir: botHome });
    manager.attachHost({
      availableAgents: () => ["pi"],
      availableEngines: () => [
        { kind: "orbis", label: "Orbis", ready: true },
        { kind: "pi", label: "Pi", ready: true },
      ],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("not used");
      },
      sendPrompt: async () => false,
      runtimeStatus: () => "offline",
      createEngineAdapter: (input) =>
        new BotManagedPiSession({
          botId: input.botId,
          botHome: input.botHome,
          stateDir: input.stateDir,
          mcpToken: input.mcpToken,
          resolveCwd: input.resolveCwd,
          resolveCli: async () => ({ command: "pi", prefixArgs: [] }),
          spawnProcess: fake.spawnProcess,
        }),
    });
    await manager.configure({ enabled: true, name: "Pi Boss", engineKind: "pi", projectDirs: [cwd] });

    const backend = new BotForemanBackend({
      hostId: "host-local",
      resolveBotManager: async (botId) => (botId === "alpha" ? manager : null),
      listBotManagers: async () => [manager],
    });
    const events: RuntimeEvent[] = [];
    backend.setEventSink((ev) => {
      RuntimeEventSchema.parse(ev);
      events.push(ev);
    });

    try {
      await backend.ensureBotOnline("alpha");
      const file = join(botHome, ".orbis-uploads", "a".repeat(64), "brief.pdf");
      const expected = `你好\n\n附件路径：\n${file}`;
      backend.dispatchCommand("orbis-bot:alpha", "c1", { type: "user_message", text: "你好", attachments: [file], messageId: "u1" });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "turn.finished" && e.outcome === "completed")).toBe(true),
      );
      expect(backend.runtimeStatus("orbis-bot:alpha")).toBe("idle");
      expect(events.find(e => e.type === "message.finished" && e.message.role === "user"))
        .toMatchObject({ message: { content: [{ type: "text", text: expected }] } });
      await vi.waitFor(async () => {
        const mirror = await manager.engineAdapter.readPersistedTranscript();
        expect(mirror[0]).toMatchObject({ role: "user", text: expected });
      });
    } finally {
      await backend.stop();
      await manager.dispose();
    }
  });

  // P0-4 + P1-2 + P1-6: No duplicate text on turn_end + agent_end + agent_settled, multi-step turnBoundary,
  // non-blocking extension_ui_request filtering & object select options, and stale child close isolation.
  it("prevents duplicate replies across turn_end/agent_end/agent_settled, filters non-blocking UI requests, and ignores stale child close", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const events: RuntimeEvent[] = [];
    let promptCount = 0;

    const fake = createFakePiProcess((frame, proc) => {
      if (frame.type === "get_state") {
        proc.emitFrame({
          type: "response",
          id: frame.id,
          success: true,
          data: { sessionId: `pi-sess-${fake.procs.length}`, thinkingLevel: "medium" },
        });
      } else if (frame.type === "get_available_models") {
        proc.emitFrame({ type: "response", id: frame.id, success: true, data: { models: [] } });
      } else if (frame.type === "prompt") {
        promptCount += 1;
        proc.emitFrame({ type: "response", id: frame.id, success: true, data: {} });
        if (promptCount === 1) {
          // Non-blocking notifications must produce ZERO interaction.requested cards or responses.
          proc.emitFrame({ type: "extension_ui_request", id: "n-1", method: "notify", title: "FYI", message: "hello" });
          proc.emitFrame({ type: "extension_ui_request", id: "n-2", method: "setStatus", message: "working" });
          // Unsupported `editor` must auto-cancel without emitting a confirm card.
          proc.emitFrame({ type: "extension_ui_request", id: "ed-1", method: "editor", title: "Edit" });
          // Object-formatted `select` options must produce a valid select interaction.
          proc.emitFrame({
            type: "extension_ui_request",
            id: "sel-1",
            method: "select",
            title: "Pick target",
            options: [
              { value: "v1", label: "Target A", description: "Fast" },
              { value: "v2", label: "Target B" },
            ],
          });
          // Sub-turn 1 + tool + turn_end -> Sub-turn 2 + turn_end + agent_end(messages) + agent_settled.
          proc.emitFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Checking..." } });
          proc.emitFrame({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
          proc.emitFrame({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: "ok", isError: false });
          proc.emitFrame({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "Checking..." }] } });
          proc.emitFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "All good." } });
          proc.emitFrame({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "All good." }] } });
          // Real Pi sends agent_end with the same final assistant message right after turn_end, followed by agent_settled.
          proc.emitFrame({
            type: "agent_end",
            messages: [{ role: "assistant", content: [{ type: "text", text: "All good." }] }],
          });
          setTimeout(() => proc.emitFrame({ type: "agent_settled" }), 10);
        } else {
          // On child #2, emit stale close on child #1 mid-turn to verify P1-6 isolation!
          fake.procs[0]!.child.emit("close", 0, null);
          proc.emitFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Child2 alive" } });
          proc.emitFrame({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Child2 alive" }] }] });
          proc.emitFrame({ type: "agent_settled" });
        }
      }
    });

    const managed = new BotManagedPiSession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => cwd,
      resolveCli: async () => ({ command: "pi", prefixArgs: [] }),
      spawnProcess: fake.spawnProcess,
    });
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
        if (ev.type === "interaction.requested" && ev.request.kind === "select") {
          managed.dispatchCommand("sel-resp", {
            type: "interaction.respond",
            requestId: ev.request.requestId,
            extensionId: ev.request.extensionId,
            response: { kind: "select", value: "v2" },
          });
        }
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Pi", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [],
    });

    try {
      const o1 = await managed.submitPrompt({ messageId: "p1", displayText: "check", promptText: "check" });
      // Must NOT duplicate "All good." when agent_end repeats the turn_end assistant message!
      expect(o1).toEqual({ ok: true, outcome: "completed", text: "Checking...All good." });

      // Only the `select` interaction was surfaced; notify/setStatus/editor never emitted interaction cards.
      const interactions = events.filter((e) => e.type === "interaction.requested");
      expect(interactions).toHaveLength(1);
      expect(interactions[0]!.type === "interaction.requested" && interactions[0]!.request.kind).toBe("select");
      expect(fake.procs[0]!.received).toContainEqual({ type: "extension_ui_response", id: "ed-1", cancelled: true });
      expect(fake.procs[0]!.received).toContainEqual({ type: "extension_ui_response", id: "sel-1", value: "v2" });
      expect(fake.procs[0]!.received.some((m) => m.id === "n-1" || m.id === "n-2")).toBe(false);

      // Multi-step turn_end emitted a turnBoundary between sub-turn 1 and sub-turn 2.
      expect(events.filter((e) => e.type === "turn.started").length).toBe(2);

      // Reset spawns child #2; stale close from child #1 mid-turn MUST NOT disturb child #2!
      await managed.resetSession();
      const o2 = await managed.submitPrompt({ messageId: "p2", displayText: "after reset", promptText: "after reset" });
      expect(o2).toEqual({ ok: true, outcome: "completed", text: "Child2 alive" });
    } finally {
      await managed.close();
    }
  });
});
