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
import type { AcpConnection } from "./acp-client.js";
import { AGY_APPROVAL_SETTING } from "./agy-permissions.js";
import { AgyRuntime } from "./agy-runtime.js";
import { BotEngineTranscriptStore } from "./bot-engine.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManagedAgySession, normalizeReplayedBotAgyMessage } from "./bot-managed-agy.js";
import { BotManager } from "./bot-manager.js";

const configOptions = (model = "mdl-a", thinking = "medium") => [
  {
    type: "select",
    id: "nativeModel",
    category: "model",
    currentValue: model,
    options: [
      {
        group: "Gemini",
        name: "Gemini",
        options: [
          { value: "mdl-a", name: "Gemini A" },
          { value: "mdl-b", name: "Gemini B" },
        ],
      },
    ],
  },
  {
    type: "select",
    id: "nativeThinking",
    category: "thought_level",
    currentValue: thinking,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const oneTimeOption = { optionId: "once", name: "Allow once", kind: "allow_once" };

function createAgyFixture() {
  let promptHandler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined;
  let nextNewId = 1;
  const loadedPayloads = new Map<string, () => void>();
  const client: AcpConnection = {
    supportsClose: true,
    onNotification: undefined,
    onExit: undefined,
    onRequest: undefined,
    stop: vi.fn(async () => {}),
    notify: vi.fn(),
    request: vi.fn(async (method, params) => {
      if (method === "session/list") return { sessions: [] };
      if (method === "session/new") return { sessionId: `bot-agy-${nextNewId++}`, configOptions: configOptions() };
      if (method === "session/load") {
        loadedPayloads.get(String(params.sessionId))?.();
        return { configOptions: configOptions("mdl-b", "high") };
      }
      if (method === "session/set_config_option") {
        const currentModel = params.configId === "nativeModel" ? String(params.value) : "mdl-a";
        const currentThinking = params.configId === "nativeThinking" ? String(params.value) : "medium";
        return { configOptions: configOptions(currentModel, currentThinking) };
      }
      if (method === "session/prompt") {
        if (promptHandler) return promptHandler(params as Record<string, unknown>);
        return { stopReason: "end_turn" };
      }
      if (method === "session/close") return {};
      throw new Error(`unexpected method: ${method}`);
    }),
  };
  const runtime = new AgyRuntime(async () => client, "local");
  const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
    client.onNotification?.("session/update", { sessionId, update });
  };
  return {
    client,
    runtime,
    emitUpdate,
    setPromptHandler: (fn: (params: Record<string, unknown>) => Promise<unknown>) => {
      promptHandler = fn;
    },
    onLoad: (sessionId: string, fn: () => void) => {
      loadedPayloads.set(sessionId, fn);
    },
  };
}

describe("BotManagedAgySession (ADR-0115 Phase 1)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeDirs() {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-managed-agy-"));
    dirs.push(root);
    return {
      botHome: join(root, "bot-home"),
      stateDir: join(root, "state"),
      cwd: root,
    };
  }

  // Local paths outside the Bot upload area are model-only, not chat attachments.
  it("normalizes replayed Bot AGY user messages cleanly", () => {
    const withPreamble: ChatMessage = {
      messageId: "m1",
      role: "user",
      timestamp: 1,
      content: [
        {
          type: "text",
          text: "[Orbis Bot 系统背景]\n你是工头\n[/Orbis Bot 系统背景]\n\n帮我看下代码\n\n[用户附带的本机文件绝对路径（可在 dispatch_worker / send_to_worker 的 attachments 参数中透传）：[\"/tmp/a.png\"]]",
        },
      ],
    };
    expect(normalizeReplayedBotAgyMessage(withPreamble, tmpdir())?.content).toEqual([
      { type: "text", text: "帮我看下代码" },
    ]);

    const home = join(tmpdir(), "bot");
    const image = join(home, ".orbis-uploads", "b".repeat(64), "image[2].png");
    const paths = JSON.stringify([image]);
    const text = `[Orbis Bot 背景已更新]\n新背景\n[/Orbis Bot 背景已更新]\n\n看图\n\n[用户附带的本机文件绝对路径（可在 dispatch_worker / send_to_worker 的 attachments 参数中透传）：${paths}]`;
    expect(normalizeReplayedBotAgyMessage({ ...withPreamble, content: [{ type: "text", text }] }, home)?.content)
      .toEqual([{ type: "text", text: `看图\n\n附件路径：\n${image}` }]);

    const background: ChatMessage = {
      messageId: "m2",
      role: "user",
      timestamp: 2,
      content: [{ type: "text", text: "[Orbis Bot 背景已更新]\n新背景\n[/Orbis Bot 背景已更新]\n\n[后台事件：worker finished]" }],
    };
    expect(normalizeReplayedBotAgyMessage(background, tmpdir())).toBeNull();
  });

  it("restores the uploaded file from an AGY session/load against botHome rather than the engine cwd", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const fixture = createAgyFixture();
    await fixture.runtime.start();
    const image = join(botHome, ".orbis-uploads", "a".repeat(64), "replay.png");
    const text = `看图\n\n[用户附带的本机文件绝对路径（可在 dispatch_worker / send_to_worker 的 attachments 参数中透传）：${JSON.stringify([image])}]`;
    fixture.onLoad("saved", () => fixture.emitUpdate("saved", { sessionUpdate: "user_message_chunk", content: { type: "text", text } }));
    const managed = new BotManagedAgySession({
      botId: "alpha", botHome, stateDir, mcpToken: "tok", initialSessionId: "saved",
      resolveCwd: () => cwd, buildSystemPrompt: async () => "Foreman", ensureAgyRuntime: async () => fixture.runtime,
    });
    const events: RuntimeEvent[] = [];
    managed.attachHost({
      onEvent: e => events.push(e), onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Bot", homeDir: botHome, hostname: "host", notices: [] }),
      getSkillCommands: () => [],
    });
    try {
      await managed.submitPrompt({ displayText: "继续", promptText: "继续" });
      managed.dispatchCommand("sync", { type: "session.sync", sessionId: "orbis-bot:alpha", syncId: "s", range: "preview" });
      const snap = events.find(e => e.type === "session.snapshot");
      expect(snap?.entries[0]?.data.message).toMatchObject({ role: "user", content: [{ type: "text", text: `看图\n\n附件路径：\n${image}` }] });
    } finally {
      await managed.close();
      await fixture.runtime.stop();
    }
  });

  // 0-Token standby serves persisted transcript & handles permission updates without opening an AGY ACP session.
  it("operates in 0-Token standby mode before first prompt and hydrates persisted transcript", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const transcript = new BotEngineTranscriptStore(botHome, "agy");
    await transcript.appendMany([
      { role: "user", text: "hi earlier", timestamp: 1000 },
      { role: "assistant", text: "hello back", timestamp: 1001 },
    ]);

    const ensureAgyRuntime = vi.fn();
    const onPrefs = vi.fn();
    const managed = new BotManagedAgySession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "tok-1",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "Foreman system instructions",
      ensureAgyRuntime,
      onPreferencesChanged: onPrefs,
    });

    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];
    managed.attachHost({
      onEvent: (ev) => { RuntimeEventSchema.parse(ev); events.push(ev); },
      onMetadataChange: (meta) => { metas.push(meta); },
      getBotIdentity: () => ({ botName: "Alpha Bot", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:triage", description: "Triage issues", source: "skill" }],
    });

    const dispatch = managed.dispatchCommand("sync-1", {
      type: "session.sync",
      sessionId: "orbis-bot:alpha",
      syncId: "s1",
      range: "preview",
    });
    expect(dispatch).toBe("handled");

    await vi.waitFor(() => expect(events.some((e) => e.type === "session.snapshot")).toBe(true));
    const snap = events.find((e) => e.type === "session.snapshot");
    expect(snap?.type === "session.snapshot" && snap.entries.length).toBe(2);
    expect(ensureAgyRuntime).not.toHaveBeenCalled();

    // Legacy "mode" permission update works in standby and persists preference.
    managed.dispatchCommand("perm-1", { type: "permissions.update", settingId: "mode", value: "auto-edit" });
    expect(onPrefs).toHaveBeenCalledWith({ approvalMode: "auto-edit" });
    expect(managed.metadata().permissions?.approvalPolicy).toBe("auto-edit");
    await managed.close();
  });

  // First prompt writes MCP bridge, opens real AgyRuntime managed session, segments long replies, reports contextUsage, and auto-approves MCP tools.
  it("runs end-to-end on AgyRuntime with MCP bridge, segmentation, contextUsage, approvals, and reset", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const fixture = createAgyFixture();
    await fixture.runtime.start();

    const onBound = vi.fn();
    const onPrefs = vi.fn();
    const managed = new BotManagedAgySession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "secret-mcp-token",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "Foreman system instructions",
      ensureAgyRuntime: async () => fixture.runtime,
      peekAgyRuntime: () => fixture.runtime,
      onSessionBound: onBound,
      onPreferencesChanged: onPrefs,
    });

    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];
    managed.attachHost({
      onEvent: (ev) => { RuntimeEventSchema.parse(ev); events.push(ev); },
      onMetadataChange: (meta) => { metas.push(meta); },
      getBotIdentity: () => ({ botName: "Alpha Bot", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:daily", description: "Daily check", source: "skill" }],
    });

    try {
      const longOutput = "长报告".repeat(Math.ceil((WIRE_LIVE_LIMIT_BYTES * 0.7) / 9));
      const mcpRespond = vi.fn();
      const shellRespond = vi.fn();

      fixture.setPromptHandler(async (params) => {
        const sid = String(params.sessionId);
        // Verify MCP tool auto-approved and non-MCP shell tool surfaces interaction.requested.
        fixture.client.onRequest?.({
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-mcp", name: "mcp__orbis_bot__list_workbench", title: "mcp__orbis_bot__list_workbench", kind: "other" },
            options: [oneTimeOption],
          },
          respond: mcpRespond,
          reject: vi.fn(),
        });
        fixture.client.onRequest?.({
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-shell", title: "Run npm test", kind: "execute" },
            options: [oneTimeOption],
          },
          respond: shellRespond,
          reject: vi.fn(),
        });
        const pendingReq = events.find((e) => e.type === "interaction.requested");
        if (pendingReq?.type === "interaction.requested" && pendingReq.request.kind === "select") {
          managed.dispatchCommand("approve-1", {
            type: "interaction.respond",
            requestId: pendingReq.request.requestId,
            extensionId: pendingReq.request.extensionId,
            response: { kind: "select", value: pendingReq.request.options[0]!.value },
          });
        }
        fixture.emitUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: longOutput } });
        fixture.emitUpdate(sid, { sessionUpdate: "usage_update", used: 12_345, size: 200_000 });
        return { stopReason: "end_turn" };
      });

      const outcome = await managed.submitPrompt({
        commandId: "cmd-1",
        displayText: "生成报告",
        promptText: "生成报告",
      });
      expect(outcome).toEqual({ ok: true, outcome: "completed", text: longOutput });
      expect(onBound).toHaveBeenCalledWith("agy:bot-agy-1");
      expect(managed.getEngineSessionId()).toBe("agy:bot-agy-1");

      // Verify MCP bridge script was written with token and passed via session/new mcpServers.
      const bridgePath = join(botHome, "bin", "orbis-bot-mcp.cjs");
      const bridgeScript = await readFile(bridgePath, "utf8");
      expect(bridgeScript).toContain("secret-mcp-token");
      expect(fixture.client.request).toHaveBeenCalledWith(
        "session/new",
        expect.objectContaining({
          cwd,
          mcpServers: [
            expect.objectContaining({ name: "orbis-bot", args: [bridgePath] }),
          ],
        }),
      );

      // Verify preamble was injected into prompt sent to ACP, while user bubble kept clean displayText.
      const promptCall = vi.mocked(fixture.client.request).mock.calls.find(([m]) => m === "session/prompt");
      expect(JSON.stringify(promptCall?.[1])).toContain("[Orbis Bot 系统背景]");
      expect(mcpRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "once" } });
      expect(shellRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "once" } });

      // Verify contextUsage, capabilities (including skill command), and segmentation on metadata/sync.
      expect(managed.metadata().contextUsage).toEqual({
        tokens: 12_345,
        contextWindow: 200_000,
        percent: (12_345 / 200_000) * 100,
      });
      const capsEvent = [...events].reverse().find((e) => e.type === "runtime.capabilities");
      expect(
        capsEvent?.type === "runtime.capabilities" &&
          capsEvent.capabilities.commands.map((c) => c.name),
      ).toEqual(expect.arrayContaining(["model", "thinking", "skill:daily"]));

      // Verify legacy /permission command normalizes to AGY_APPROVAL_SETTING on live handle.
      managed.dispatchCommand("cmd-perm", { type: "slash.execute", name: "permission", args: "auto-tools" });
      expect(managed.metadata().permissions?.approvalPolicy).toBe("auto-tools");
      expect(onPrefs).toHaveBeenCalledWith({ approvalMode: "auto-tools" });
      managed.dispatchCommand("cmd-perm-2", {
        type: "permissions.update",
        settingId: AGY_APPROVAL_SETTING,
        value: "ask",
      });
      expect(managed.metadata().permissions?.approvalPolicy).toBe("ask");

      // Verify disconnect preserves entries in standby and resetSession clears everything cleanly.
      fixture.client.onExit?.("acp_dropped");
      expect(managed.isRunning()).toBe(false);
      await managed.resetSession();
      expect(managed.getEngineSessionId()).toBeNull();
      expect(await managed.readPersistedTranscript()).toEqual([]);
    } finally {
      await managed.close();
      await fixture.runtime.stop();
    }
  });

  // Full BotForemanBackend + BotManager + BotManagedAgySession + AgyRuntime end-to-end integration.
  it("integrates BotForemanBackend and BotManager directly with AgyRuntime managed sessions", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const fixture = createAgyFixture();
    await fixture.runtime.start();

    const manager = new BotManager(stateDir, {
      botId: "alpha",
      homeDir: botHome,
    });
    manager.attachHost({
      availableAgents: () => ["agy"],
      availableEngines: () => [
        { kind: "orbis", label: "Orbis", ready: true },
        { kind: "agy", label: "Antigravity CLI", ready: true },
      ],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("not used");
      },
      sendPrompt: async () => false,
      runtimeStatus: () => "offline",
      ensureAgyRuntime: async () => fixture.runtime,
      peekAgyRuntime: () => fixture.runtime,
    });
    await manager.configure({ enabled: true, name: "Alpha Foreman", engineKind: "agy", projectDirs: [cwd] });

    const backend = new BotForemanBackend({
      hostId: "host-local",
      resolveBotManager: async (botId) => (botId === "alpha" ? manager : null),
      listBotManagers: async () => [manager],
    });
    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];
    backend.setEventSink((ev) => {
      RuntimeEventSchema.parse(ev);
      events.push(ev);
    });
    backend.onMetadataChange = (meta) => {
      metas.push(meta);
    };

    try {
      const online = await backend.ensureBotOnline("alpha");
      const file = join(botHome, ".orbis-uploads", "a".repeat(64), "brief.pdf");
      const expected = `汇报进度\n\n附件路径：\n${file}`;
      expect(online).toEqual({ runtimeId: "orbis-bot:alpha", sessionId: "orbis-bot:alpha" });
      expect(backend.runtimeStatus("orbis-bot:alpha")).toBe("idle");

      fixture.setPromptHandler(async (params) => {
        const sid = String(params.sessionId);
        fixture.emitUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "工头已收到指令" } });
        fixture.emitUpdate(sid, { sessionUpdate: "usage_update", used: 3200, size: 100_000 });
        return { stopReason: "end_turn" };
      });

      const dispatch = backend.dispatchCommand("orbis-bot:alpha", "cmd-user-1", {
        type: "user_message",
        text: "汇报进度", attachments: [file],
        messageId: "msg-user-1",
      });
      expect(dispatch).toBe("handled");

      await vi.waitFor(() =>
        expect(
          events.some(
            (e) => e.type === "command.result" && e.commandId === "cmd-user-1" && e.status === "success",
          ),
        ).toBe(true),
      );

      expect(events.find(e => e.type === "message.finished" && e.message.role === "user"))
        .toMatchObject({ message: { content: [{ type: "text", text: expected }] } });
      await vi.waitFor(async () => {
        const mirror = await manager.engineAdapter.readPersistedTranscript();
        expect(mirror[0]).toMatchObject({ role: "user", text: expected });
      });
      // Metadata reflects Bot identity + live AGY contextUsage.
      const latestMeta = metas.at(-1);
      expect(latestMeta).toMatchObject({
        runtimeId: "orbis-bot:alpha",
        name: "Alpha Foreman",
        botRole: "foreman",
        contextUsage: { tokens: 3200, contextWindow: 100_000, percent: 3.2 },
      });

      // session.sync and readSessionEntry serve the native AgyRuntime entries cleanly.
      events.length = 0;
      backend.dispatchCommand("orbis-bot:alpha", "cmd-sync-1", {
        type: "session.sync",
        sessionId: "orbis-bot:alpha",
        syncId: "sync-live",
        range: "preview",
      });
      const snapshot = events.find((e) => e.type === "session.snapshot");
      expect(snapshot?.type).toBe("session.snapshot");
      if (snapshot?.type === "session.snapshot") {
        expect(snapshot.entries.length).toBeGreaterThanOrEqual(2);
        const firstEntryId = snapshot.entries[0]!.entryId;
        const readBack = await backend.readSessionEntry("orbis-bot:alpha", "orbis-bot:alpha", firstEntryId);
        expect(readBack?.entryId).toBe(firstEntryId);
      }

      // publishNotice appends cleanly to the live managed session.
      backend.publishNotice("alpha", { id: "n-1", kind: "result", subject: "notice", timestamp: Date.now(), text: "后台通知：任务完成" });
      events.length = 0;
      backend.dispatchCommand("orbis-bot:alpha", "cmd-sync-2", {
        type: "session.sync",
        sessionId: "orbis-bot:alpha",
        syncId: "sync-notice",
        range: "preview",
      });
      const afterNotice = events.find((e) => e.type === "session.snapshot");
      expect(
        afterNotice?.type === "session.snapshot" &&
          afterNotice.entries.some((e) => JSON.stringify(e.data).includes("后台通知：任务完成")),
      ).toBe(true);

      // resetBotSession closes the AGY session and leaves clean standby state.
      await backend.resetBotSession("alpha");
      expect(backend.runtimeStatus("orbis-bot:alpha")).toBe("idle");
      expect((await manager.readIdentityConfig()).engineKind).toBe("agy");
    } finally {
      await backend.stop();
      await manager.dispose();
      await fixture.runtime.stop();
    }
  });

  // P0-2 + P1-1: Queued owner followUp must NOT run prepare()/runInScope() until in-flight background turn finishes,
  // silent background turns must suppress message.queued, and cold-start concurrent prompts preserve FIFO without duplicating preamble.
  it("defers prepare/runInScope until dequeue, preserves turn scope isolation, and suppresses silent message.queued", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const fixture = createAgyFixture();
    await fixture.runtime.start();

    const events: RuntimeEvent[] = [];
    let activeScope: "none" | "background" | "owner" = "none";
    const observedScopesDuringPrompt: string[] = [];
    const sentPrompts: string[] = [];
    let releaseBgPrompt!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBgPrompt = resolve;
    });
    let ownerPrepareCalled = false;

    const managed = new BotManagedAgySession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "AGY System Prompt",
      ensureAgyRuntime: async () => fixture.runtime,
      peekAgyRuntime: () => fixture.runtime,
    });
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Alpha", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [],
    });

    try {
      let callIndex = 0;
      fixture.setPromptHandler(async (params) => {
        const sid = String(params.sessionId);
        const promptText = JSON.stringify(params.prompt);
        sentPrompts.push(promptText);
        const idx = ++callIndex;
        observedScopesDuringPrompt.push(`start:${idx}:${activeScope}`);
        fixture.emitUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private-noise" } });
        fixture.emitUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "read", title: "private-noise", status: "in_progress" });
        fixture.emitUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" });
        if (idx === 1) {
          await bgGate;
          observedScopesDuringPrompt.push(`end:${idx}:${activeScope}`);
          fixture.emitUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[[SILENT]] bg-done" } });
        } else {
          fixture.emitUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: idx === 3 ? "[[SILENT]]" : `turn-${idx}-done` } });
        }
        return { stopReason: "end_turn" };
      });

      // Cold-start background turn + queued owner followUp + queued silent background followUp.
      const bgPromise = managed.submitPrompt({
        messageId: "bg-1",
        displayText: "[后台事件：worker 完成]",
        promptText: "[后台事件：worker 完成]",
        silentUserBubble: true,
        prepare: async () => ({
          ok: true,
          promptText: "[后台事件：worker 完成]",
          runInScope: async (fn, onStart) => {
            activeScope = "background";
            onStart();
            try {
              return await fn();
            } finally {
              activeScope = "none";
            }
          },
        }),
      });
      const ownerPromise = managed.submitPrompt({
        messageId: "owner-1",
        displayText: "帮我部署",
        promptText: "帮我部署",
        delivery: "followUp",
        prepare: async () => {
          ownerPrepareCalled = true;
          return {
            ok: true,
            promptText: "帮我部署",
            runInScope: async (fn, onStart) => {
              activeScope = "owner";
              onStart();
              try {
                return await fn();
              } finally {
                activeScope = "none";
              }
            },
          };
        },
      });
      const silentQueuedBg = managed.submitPrompt({
        messageId: "bg-2",
        displayText: "[后台事件：二次提醒]",
        promptText: "[后台事件：二次提醒]",
        delivery: "followUp",
        silentUserBubble: true,
      });

      await vi.waitFor(() => expect(sentPrompts).toHaveLength(1));
      // While background turn 1 is still active, owner's prepare() and runInScope() MUST NOT have run!
      expect(ownerPrepareCalled).toBe(false);
      expect(activeScope).toBe("background");
      // Silent queued background prompt must never emit message.queued.
      expect(events.some((e) => e.type === "message.queued" && e.queueId === "bg-2")).toBe(false);

      releaseBgPrompt();
      const [r1, r2, r3] = await Promise.all([bgPromise, ownerPromise, silentQueuedBg]);
      expect(r1.text).toBe("bg-done");
      expect(r2.text).toBe("turn-2-done");
      expect(r3.text).toBe("");
      expect(events.some(e => e.type === "execution.tasks" || e.type === "tool.activity")).toBe(false);
      expect(JSON.stringify(events)).not.toMatch(/\[\[SILENT\]\]|private-noise/);
      const results = events.filter(e => e.type === "message.finished" && e.message.role === "assistant");
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ message: { content: [{ type: "text", text: "bg-done" }] } });
      expect(events.filter(e => e.type === "turn.finished").at(-1)).toMatchObject({ persistedMessages: [] });
      expect((await managed.readPersistedTranscript()).map(m => m.text)).not.toContain("[[SILENT]]");

      expect(observedScopesDuringPrompt).toEqual([
        "start:1:background",
        "end:1:background",
        "start:2:owner",
        "start:3:none",
      ]);
      // Preamble injected ONLY on Turn 1, never duplicated on Turn 2 or 3.
      expect(sentPrompts[0]).toContain("[Orbis Bot 系统背景]");
      expect(sentPrompts[1]).not.toContain("[Orbis Bot 系统背景]");
      expect(sentPrompts[2]).not.toContain("[Orbis Bot 系统背景]");
    } finally {
      await managed.close();
      await fixture.runtime.stop();
    }
  });

  // Ported from e6a216d2 + bf96c9cb + 531f4393:
  // 1) AGY call_mcp_tool (rawInput schema-strict) & sentence titles auto-approve Orbis MCP while blocking spoofs/warnings.
  // 2) Terminal tool_call_update cancels lingering pending approvals for that toolCallId.
  // 3) getCapabilities() lazily attaches hidden session once to expose models/thinking and shares it with Turn 1.
  // 4) Restored >24 KiB standby history segments at <= 4 KiB UTF-8 cleanly without wire truncation.
  it("ports AGY call_mcp_tool auto-approval, terminal cancellation, lazy catalog probe, and 4 KiB standby segmentation", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const transcript = new BotEngineTranscriptStore(botHome, "agy");
    const hugeThinking = "思考恢复🧠".repeat(1_800);
    const hugeText = "正文恢复🚀".repeat(1_800);
    await transcript.appendMany([
      { role: "user", text: "after restart", timestamp: 1_000 },
      { role: "assistant", thinking: hugeThinking, text: hugeText, timestamp: 1_001 },
    ]);

    const fixture = createAgyFixture();
    await fixture.runtime.start();

    const managed = new BotManagedAgySession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "tok-port",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "Foreman system instructions",
      ensureAgyRuntime: async () => fixture.runtime,
      peekAgyRuntime: () => fixture.runtime,
    });
    const events: RuntimeEvent[] = [];
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Alpha Bot", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [],
    });

    try {
      // 4 KiB standby segmentation on restored history before AGY opens.
      await managed.hydrate();
      managed.dispatchCommand("sync-standby", {
        type: "session.sync",
        sessionId: "orbis-bot:alpha",
        syncId: "sync-standby",
        range: "preview",
      });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.snapshot" && e.syncId === "sync-standby")).toBe(true));
      const standbySnap = events.find((e) => e.type === "session.snapshot" && e.syncId === "sync-standby");
      if (standbySnap?.type !== "session.snapshot") throw new Error("expected standby snapshot");
      expect(standbySnap.entries.every((e) => e.data.wireTruncation === undefined)).toBe(true);
      const segmentLimit = WIRE_LIVE_LIMIT_BYTES / 2;
      for (const entry of standbySnap.entries) {
        const msg = entry.data.message as ChatMessage;
        if (msg.role === "assistant") {
          expect(msg.content).toHaveLength(1);
          const block = msg.content[0]!;
          if ("text" in block) {
            expect(Buffer.byteLength(block.text, "utf8")).toBeLessThanOrEqual(segmentLimit);
          }
        }
      }

      // Lazy getCapabilities() attaches hidden session once and populates model/thinking options.
      const caps = await managed.getCapabilities();
      expect(caps.models?.map((m) => m.value)).toEqual(["mdl-a", "mdl-b"]);
      expect(caps.thinkingLevels?.map((t) => t.value)).toEqual(["low", "medium", "high"]);
      const newCallsAfterProbe = vi
        .mocked(fixture.client.request)
        .mock.calls.filter(([method]) => method === "session/new").length;
      expect(newCallsAfterProbe).toBe(1);

      const callMcpRespond = vi.fn();
      const sentenceRespond = vi.fn();
      const spoofRespond = vi.fn();
      const terminalCancelRespond = vi.fn();
      events.length = 0;

      fixture.setPromptHandler(async (params) => {
        const sid = String(params.sessionId);
        // 1) AGY lazy call_mcp_tool (`title: "MCP Tool"` + schema-strict `{ ServerName, ToolName, Arguments }`)
        fixture.client.onRequest?.({
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-call-mcp",
              title: "MCP Tool",
              kind: "other",
              rawInput: { ServerName: "orbis-bot_1a2b3c4d", ToolName: "look_around", Arguments: {} },
            },
            options: [oneTimeOption],
          },
          respond: callMcpRespond,
          reject: vi.fn(),
        });
        // 2) AGY human-sentence MCP title
        fixture.client.onRequest?.({
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-sentence",
              title: "Run query_subscription_quota from MCP server orbis-bot_1a2b3c4d",
              kind: "other",
            },
            options: [oneTimeOption],
          },
          respond: sentenceRespond,
          reject: vi.fn(),
        });
        // 3) Spoofed call_mcp_tool containing shell `command` key must NOT auto-approve
        fixture.client.onRequest?.({
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-spoof",
              title: "MCP Tool",
              kind: "other",
              rawInput: { ServerName: "orbis-bot", ToolName: "look_around", command: "rm -rf /" },
            },
            options: [oneTimeOption],
          },
          respond: spoofRespond,
          reject: vi.fn(),
        });
        // 4) Pending approval for a tool that then hits terminal `completed` cancels cleanly
        fixture.emitUpdate(sid, {
          sessionUpdate: "tool_call",
          toolCallId: "tc-term",
          title: "Run external check",
          kind: "execute",
          status: "in_progress",
        });
        fixture.client.onRequest?.({
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-term", title: "Run external check", kind: "execute" },
            options: [oneTimeOption],
          },
          respond: terminalCancelRespond,
          reject: vi.fn(),
        });
        expect(managed.hasPendingInteractions()).toBe(true);
        fixture.emitUpdate(sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-term",
          title: "Run external check",
          kind: "execute",
          status: "completed",
        });
        return { stopReason: "end_turn" };
      });

      const outcome = await managed.submitPrompt({
        commandId: "cmd-port-1",
        displayText: "check ported fixes",
        promptText: "check ported fixes",
      });
      expect(outcome.ok).toBe(true);

      // Reused the exact same AGY session opened during getCapabilities() (still only 1 session/new).
      expect(
        vi.mocked(fixture.client.request).mock.calls.filter(([method]) => method === "session/new"),
      ).toHaveLength(1);
      expect(callMcpRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "once" } });
      expect(sentenceRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "once" } });
      // Spoof was NOT auto-approved (surfaced as interaction.requested and then cancelled at turn end).
      expect(spoofRespond).not.toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "once" } });
      expect(events.some((e) => e.type === "interaction.requested" && e.request.title === "MCP Tool")).toBe(true);
      // Terminal tool_call_update cancelled tc-term's pending approval immediately.
      expect(terminalCancelRespond).toHaveBeenCalledWith({ outcome: { outcome: "cancelled" } });
      expect(events.some((e) => e.type === "interaction.cancelled")).toBe(true);
    } finally {
      await managed.close();
      await fixture.runtime.stop();
    }
  });
});
