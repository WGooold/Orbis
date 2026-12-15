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
import { BotManagedClaudeSession } from "./bot-managed-claude.js";
import { BotManager } from "./bot-manager.js";

interface FakeClaudeChild {
  readonly child: ChildProcess;
  readonly received: Array<Record<string, unknown>>;
  readonly spawnedArgs: string[];
  emitFrame: (frame: Record<string, unknown>) => void;
  exit: (code?: number) => void;
}

function createFakeClaudeProcess(
  onInput: (frame: Record<string, unknown>, proc: FakeClaudeChild) => void,
) {
  const procs: FakeClaudeChild[] = [];
  const spawnProcess = vi.fn((_command: string, args: string[]) => {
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
      pid: 42000 + procs.length,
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

    const fake: FakeClaudeChild = {
      child,
      received,
      spawnedArgs: [...args],
      emitFrame(frame) {
        stdout.write(`${JSON.stringify(frame)}\n`);
      },
      exit(code = 0) {
        if (exitCode !== null) return;
        exitCode = code;
        stdout.end();
        emitter.emit("exit", code, null);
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

describe("BotManagedClaudeSession (ADR-0115 Phase 3)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeDirs() {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-managed-claude-"));
    dirs.push(root);
    return {
      botHome: join(root, "bot-home"),
      stateDir: join(root, "state"),
      configDir: join(root, "claude-config"),
      cwd: root,
    };
  }

  // 0-Token standby hydrates persisted transcript without spawning Claude CLI.
  it("operates in 0-Token standby mode before first prompt", async () => {
    const { botHome, stateDir, configDir, cwd } = await makeDirs();
    const transcript = new BotEngineTranscriptStore(botHome, "claude");
    const text = `旧消息\n\n附件路径：\n${join(botHome, ".orbis-uploads", "b".repeat(64), "chart.png")}`;
    await transcript.appendMany([
      { role: "user", text, timestamp: 1000 },
      { role: "assistant", text: "prev reply", timestamp: 1001 },
    ]);

    const spawnProcess = vi.fn();
    const managed = new BotManagedClaudeSession({
      botId: "alpha",
      botHome,
      stateDir,
      configDir,
      mcpToken: "tok-c",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "Claude Foreman Prompt",
      resolveCli: async () => ({ command: "claude", prefixArgs: [] }),
      spawnProcess,
    });

    const events: RuntimeEvent[] = [];
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Claude Bot", homeDir: botHome, hostname: "dev-mac", notices: [] }),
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

  // Full Claude stream-json flow: segmentation, contextUsage, compaction activity, hidden tool output, MCP auto-approve, AskUserQuestion questionnaire.
  it("delivers segmentation, contextUsage, compaction activity, hidden tool calls, and AskUserQuestion questionnaires", async () => {
    const { botHome, stateDir, configDir, cwd } = await makeDirs();
    const toolStore = await ToolContentStore.create({
      directory: join(stateDir, "tool-store"),
      producerId: "test-claude-bot",
    });
    let hugeReply = "C".repeat(Math.floor(WIRE_LIVE_LIMIT_BYTES * 0.75));
    const fullToolOutput = "FULL_TOOL_OUTPUT_LINE\n".repeat(40);
    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];

    const fake = createFakeClaudeProcess((frame, proc) => {
      if (frame.type === "control_request") {
        const req = (frame.request ?? {}) as Record<string, unknown>;
        if (req.subtype === "initialize") {
          proc.emitFrame({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: frame.request_id,
              response: {
                models: [
                  { value: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", supportedEffortLevels: ["low", "medium", "high"] },
                ],
              },
            },
          });
          return;
        }
      }
      if (frame.type === "user") {
        proc.emitFrame({ type: "system", subtype: "init", session_id: "claude-sess-1", model: "claude-sonnet-4-6", permissionMode: "default" });
        // 1. Compaction status activity
        proc.emitFrame({ type: "stream_event", session_id: "claude-sess-1",
          event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private-noise" } } });
        if (hugeReply === "[[SILENT]]") {
          proc.emitFrame({ type: "stream_event", session_id: "claude-sess-1",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: hugeReply } } });
          proc.emitFrame({ type: "result", session_id: "claude-sess-1", is_error: false, result: hugeReply });
          return;
        }
        proc.emitFrame({ type: "system", subtype: "status", status: "compacting" });
        proc.emitFrame({ type: "system", subtype: "compact_boundary" });
        // 2. Auto-approve Orbis MCP tool
        proc.emitFrame({
          type: "control_request",
          request_id: "req-mcp",
          request: { subtype: "can_use_tool", tool_name: "mcp__orbis_bot__list_workbench", input: {} },
        });
        // 3. Rich AskUserQuestion questionnaire
        proc.emitFrame({
          type: "control_request",
          request_id: "req-ask",
          request: {
            subtype: "can_use_tool",
            tool_name: "AskUserQuestion",
            input: {
              questions: [
                {
                  header: "Target",
                  question: "Which environment should I deploy?",
                  options: [
                    { label: "Staging", description: "Pre-prod" },
                    { label: "Production", description: "Live" },
                  ],
                  multiSelect: false,
                },
              ],
            },
          },
        });
        return;
      }
      if (frame.type === "control_response") {
        const resp = (frame.response ?? {}) as Record<string, unknown>;
        if (resp.request_id === "req-ask") {
          // 4. Tool use + tool result + huge segmented assistant reply + usage
          proc.emitFrame({
            type: "assistant",
            session_id: "claude-sess-1",
            message: {
              id: "msg-a1",
              model: "claude-sonnet-4-6",
              usage: { input_tokens: 10_000, cache_read_input_tokens: 5_000 },
              content: [
                { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "echo full-output" } },
              ],
            },
          });
          proc.emitFrame({
            type: "user",
            session_id: "claude-sess-1",
            message: {
              content: [{ type: "tool_result", tool_use_id: "tu-1", content: fullToolOutput }],
            },
          });
          proc.emitFrame({
            type: "stream_event",
            session_id: "claude-sess-1",
            event: {
              type: "message_start",
              message: {
                id: "msg-a2",
                model: "claude-sonnet-4-6",
                usage: { input_tokens: 12_000, cache_read_input_tokens: 8_000 },
              },
            },
          });
          proc.emitFrame({
            type: "stream_event",
            session_id: "claude-sess-1",
            event: { type: "content_block_delta", delta: { type: "text_delta", text: hugeReply } },
          });
          proc.emitFrame({
            type: "result",
            session_id: "claude-sess-1",
            is_error: false,
            result: hugeReply,
            // P0-3: Cumulative result.usage across multi-step tool calls can exceed contextWindow;
            // it must NEVER overwrite the per-step contextUsage reported by message_start/assistant.
            usage: { input_tokens: 280_000, cache_read_input_tokens: 120_000 },
            modelUsage: { "claude-sonnet-4-6": { contextWindow: 200_000 } },
          });
        }
      }
    });

    const onBound = vi.fn();
    const managed = new BotManagedClaudeSession({
      botId: "alpha",
      botHome,
      stateDir,
      configDir,
      mcpToken: "secret-claude-mcp",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "You are Claude Foreman",
      resolveCli: async () => ({ command: "claude", prefixArgs: [] }),
      spawnProcess: fake.spawnProcess,
      onSessionBound: onBound,
    });
    managed.setToolContentStore(toolStore, "host-local");
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
        if (ev.type === "interaction.requested" && ev.request.kind === "questionnaire") {
          managed.dispatchCommand("ans-1", {
            type: "interaction.respond",
            requestId: ev.request.requestId,
            extensionId: ev.request.extensionId,
            response: {
              kind: "questionnaire",
              answers: [{ id: "Target", values: ["Staging"] }],
            },
          });
        }
      },
      onMetadataChange: (meta) => metas.push(meta),
      getBotIdentity: () => ({ botName: "Claude Boss", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:audit", description: "Audit repo", source: "skill" }],
    });

    try {
      const outcome = await managed.submitPrompt({
        commandId: "cmd-1",
        messageId: "m-1",
        displayText: "部署环境",
        promptText: "部署环境",
      });
      expect(outcome).toEqual({ ok: true, outcome: "completed", text: hugeReply });
      expect(onBound).toHaveBeenCalledWith("claude-sess-1");

      // MCP bridge script written + MCP tool auto-approved.
      const bridgeScript = await readFile(join(botHome, "bin", "orbis-bot-mcp.cjs"), "utf8");
      expect(bridgeScript).toContain("secret-claude-mcp");
      const proc = fake.procs[0]!;
      expect(proc.received).toContainEqual(
        expect.objectContaining({
          type: "control_response",
          response: expect.objectContaining({ request_id: "req-mcp", response: expect.objectContaining({ behavior: "allow" }) }),
        }),
      );
      // Questionnaire answer forwarded in updatedInput.answers.
      expect(proc.received).toContainEqual(
        expect.objectContaining({
          type: "control_response",
          response: expect.objectContaining({
            request_id: "req-ask",
            response: expect.objectContaining({
              behavior: "allow",
              updatedInput: expect.objectContaining({ answers: { "Which environment should I deploy?": "Staging" } }),
            }),
          }),
        }),
      );

      // Context usage reported accurately (12k + 8k = 20k / 200k = 10%).
      expect(managed.metadata().contextUsage).toEqual({ tokens: 20_000, contextWindow: 200_000, percent: 10 });

      // Compaction execution.activity emitted.
      expect(
        events.some((e) => e.type === "execution.activity" && e.compaction !== "unavailable" && e.compaction.phase === "running"),
      ).toBe(true);

      // Wire segmentation split huge reply into >= 2 assistant entries.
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
      expect(snap?.type).toBe("session.snapshot");
      if (snap?.type === "session.snapshot") {
        const assistantEntries = snap.entries.filter((e) => (e.data.message as ChatMessage | undefined)?.role === "assistant");
        expect(assistantEntries.length).toBeGreaterThanOrEqual(2);
        // Tool output is private even when a content store is attached.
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

  // Full BotForemanBackend + BotManager + BotManagedClaudeSession integration.
  it("integrates BotForemanBackend and BotManager directly with BotManagedClaudeSession", async () => {
    const { botHome, stateDir, configDir, cwd } = await makeDirs();
    const fake = createFakeClaudeProcess((frame, proc) => {
      if (frame.type === "control_request") {
        proc.emitFrame({
          type: "control_response",
          response: { subtype: "success", request_id: frame.request_id, response: { models: [] } },
        });
      } else if (frame.type === "user") {
        proc.emitFrame({
          type: "result",
          session_id: "claude-int-1",
          is_error: false,
          result: "Claude 工头就绪",
          usage: { input_tokens: 4000 },
        });
      }
    });

    const manager = new BotManager(stateDir, { botId: "alpha", homeDir: botHome });
    manager.attachHost({
      availableAgents: () => ["claude"],
      availableEngines: () => [
        { kind: "orbis", label: "Orbis", ready: true },
        { kind: "claude", label: "Claude", ready: true },
      ],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("not used");
      },
      sendPrompt: async () => false,
      runtimeStatus: () => "offline",
      createEngineAdapter: (input) =>
        new BotManagedClaudeSession({
          botId: input.botId,
          botHome: input.botHome,
          stateDir: input.stateDir,
          configDir,
          mcpToken: input.mcpToken,
          resolveCwd: input.resolveCwd,
          buildSystemPrompt: input.buildSystemPrompt,
          resolveCli: async () => ({ command: "claude", prefixArgs: [] }),
          spawnProcess: fake.spawnProcess,
        }),
    });
    await manager.configure({ enabled: true, name: "Claude Boss", engineKind: "claude", projectDirs: [cwd] });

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

  // P0-3 + P1-3 + P1-7 + P2: modelUsage contextWindow recalculation, AskUserQuestion bounds/dedup/key mapping/notes,
  // multi-step tool turnBoundary separation, and setPermissionMode RPC error propagation.
  it("recalculates contextWindow without cumulative inflation, hardens AskUserQuestion, emits tool turnBoundary, and propagates permission RPC errors", async () => {
    const { botHome, stateDir, configDir, cwd } = await makeDirs();
    const events: RuntimeEvent[] = [];
    const hugeOptionLabel = `Option-${"X".repeat(300)}`;

    const fake = createFakeClaudeProcess((frame, proc) => {
      if (frame.type === "control_request") {
        const req = (frame.request ?? {}) as Record<string, unknown>;
        if (req.subtype === "initialize") {
          proc.emitFrame({
            type: "control_response",
            response: { subtype: "success", request_id: frame.request_id, response: { models: [] } },
          });
          return;
        }
        if (req.subtype === "set_permission_mode") {
          proc.emitFrame({
            type: "control_response",
            response: { subtype: "error", request_id: frame.request_id, error: "permission_rejected_by_cli" },
          });
          return;
        }
      }
      if (frame.type === "user") {
        proc.emitFrame({ type: "system", subtype: "init", session_id: "claude-harden-1", model: "claude-opus-4-6", permissionMode: "default" });
        // AskUserQuestion with a skipped blank question, duplicate headers, >32 options, >256-char option label, and >16 questions.
        const manyOptions = [
          { label: hugeOptionLabel, description: "D".repeat(5000) },
          ...Array.from({ length: 40 }, (_, i) => ({ label: `Choice ${i + 1}` })),
        ];
        const questions = [
          { header: "Skipped", question: "   ", options: [] },
          { header: "Dup", question: "First valid question?", options: manyOptions },
          { header: "Dup", question: "Second valid question?", options: [{ label: "Yes" }, { label: "No" }] },
          ...Array.from({ length: 20 }, (_, i) => ({ header: `Extra ${i}`, question: `Extra Q${i}?`, options: [{ label: "A" }] })),
        ];
        proc.emitFrame({
          type: "control_request",
          request_id: "req-hard-ask",
          request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions } },
        });
        return;
      }
      if (frame.type === "control_response") {
        // Multi-step turn: pre-tool text -> tool_use -> tool_result -> post-tool text (must emit turnBoundary!)
        proc.emitFrame({
          type: "stream_event",
          session_id: "claude-harden-1",
          event: { type: "message_start", message: { id: "s1", model: "claude-opus-4-6", usage: { input_tokens: 50_000 } } },
        });
        proc.emitFrame({
          type: "stream_event",
          session_id: "claude-harden-1",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Step 1 prose." } },
        });
        proc.emitFrame({
          type: "assistant",
          session_id: "claude-harden-1",
          message: { id: "s1", content: [{ type: "tool_use", id: "tu-step", name: "Read", input: { path: "a.ts" } }] },
        });
        proc.emitFrame({
          type: "user",
          session_id: "claude-harden-1",
          message: { content: [{ type: "tool_result", tool_use_id: "tu-step", content: "file-body" }] },
        });
        proc.emitFrame({
          type: "stream_event",
          session_id: "claude-harden-1",
          event: { type: "message_start", message: { id: "s2", model: "claude-opus-4-6", usage: { input_tokens: 100_000 } } },
        });
        proc.emitFrame({
          type: "stream_event",
          session_id: "claude-harden-1",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Step 2 conclusion." } },
        });
        proc.emitFrame({
          type: "result",
          session_id: "claude-harden-1",
          is_error: false,
          result: "Step 1 prose.Step 2 conclusion.",
          usage: { input_tokens: 999_999 },
          modelUsage: { "claude-opus-4-6": { contextWindow: 1_000_000 } },
        });
      }
    });

    const managed = new BotManagedClaudeSession({
      botId: "alpha",
      botHome,
      stateDir,
      configDir,
      mcpToken: "tok",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "Claude Foreman",
      resolveCli: async () => ({ command: "claude", prefixArgs: [] }),
      spawnProcess: fake.spawnProcess,
    });
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
        if (ev.type === "interaction.requested" && ev.request.kind === "questionnaire") {
          const qs = ev.request.questions;
          expect(qs).toHaveLength(16);
          expect(new Set(qs.map((q) => q.id)).size).toBe(16);
          expect(qs[0]!.options).toHaveLength(32);
          expect(qs[0]!.options[0]!.value.length).toBeLessThanOrEqual(256);
          expect(qs[1]!.id).toBe("Dup_2");
          managed.dispatchCommand("ans-hard", {
            type: "interaction.respond",
            requestId: ev.request.requestId,
            extensionId: ev.request.extensionId,
            response: {
              kind: "questionnaire",
              answers: [
                { id: qs[0]!.id, values: [qs[0]!.options[0]!.value], notes: "extra note" },
                { id: qs[1]!.id, values: ["Yes"] },
              ],
            },
          });
        }
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Claude", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [],
    });

    try {
      const outcome = await managed.submitPrompt({ messageId: "m-h1", displayText: "go", promptText: "go" });
      expect(outcome.ok).toBe(true);

      // Verify AskUserQuestion mapped skipped-question answers to exact non-empty keys, restored full label, and preserved notes.
      const askReply = fake.procs[0]!.received.find(
        (m) => m.type === "control_response" && (m.response as Record<string, unknown>)?.request_id === "req-hard-ask",
      );
      const updatedInput = ((askReply?.response as Record<string, unknown>)?.response as Record<string, unknown>)?.updatedInput as Record<string, unknown>;
      expect(updatedInput.answers).toEqual({
        "First valid question?": `${hugeOptionLabel} (extra note)`,
        "Second valid question?": "Yes",
      });

      // Verify P0-3: contextWindow updated to 1M from modelUsage and percent recomputed from last step (100k / 1M = 10%), ignoring 999,999 cumulative usage.
      expect(managed.metadata().contextUsage).toEqual({ tokens: 100_000, contextWindow: 1_000_000, percent: 10 });

      // Verify P1-7: multi-step tool call emitted a turnBoundary (at least 2 turn.started and 2 turn.finished events).
      expect(events.filter((e) => e.type === "turn.started").length).toBeGreaterThanOrEqual(2);
      expect(events.filter((e) => e.type === "turn.finished").length).toBeGreaterThanOrEqual(2);

      // Verify P2: setPermissionMode propagates live CLI rejection instead of swallowing it.
      await expect(managed.setPermissionMode("plan")).rejects.toThrow(/permission_rejected_by_cli/);
    } finally {
      await managed.close();
    }
  });
});
