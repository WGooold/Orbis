import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RuntimeEventSchema,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import { BotEngineTranscriptStore } from "./bot-engine.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManagedCodexSession } from "./bot-managed-codex.js";
import { BotManager } from "./bot-manager.js";
import { CodexAppServer, type CodexAppServerOptions, type CodexTransport } from "./codex-daemon.js";

interface FakeCodexPeer {
  readonly sent: Array<Record<string, unknown>>;
  readonly serverOptionsLog: CodexAppServerOptions[];
  emit: (payload: Record<string, unknown>) => void;
  close: (code?: number | null) => void;
  createAppServer: (options: CodexAppServerOptions) => Promise<CodexAppServer>;
  onTurnStart?: (params: Record<string, unknown>, peer: FakeCodexPeer) => void;
}

function createFakeCodexPeer(cwd: string): FakeCodexPeer {
  const sent: Array<Record<string, unknown>> = [];
  const serverOptionsLog: CodexAppServerOptions[] = [];
  let onMessage: ((text: string) => void) | undefined;
  let onClose: ((code: number | null) => void) | undefined;
  let nextThreadNum = 1;
  let nextTurnNum = 1;

  const peer: FakeCodexPeer = {
    sent,
    serverOptionsLog,
    emit(payload) {
      onMessage?.(JSON.stringify(payload));
    },
    close(code = 1) {
      onClose?.(code);
    },
    async createAppServer(options) {
      serverOptionsLog.push(options);
      const transport: CodexTransport = {
        send(text) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          sent.push(msg);
          const id = msg.id;
          const method = msg.method;
          const params = (msg.params ?? {}) as Record<string, unknown>;
          if (id === undefined || typeof method !== "string") return;

          queueMicrotask(() => {
            if (method === "initialize") {
              peer.emit({ id, result: { userAgent: "codex-test/0.1" } });
              return;
            }
            if (method === "model/list") {
              peer.emit({
                id,
                result: {
                  data: [
                    {
                      id: "gpt-5.4",
                      displayName: "GPT-5.4",
                      isDefault: true,
                      defaultReasoningEffort: "medium",
                      supportedReasoningEfforts: [
                        { reasoningEffort: "low" },
                        { reasoningEffort: "medium" },
                        { reasoningEffort: "high" },
                      ],
                    },
                    {
                      id: "gpt-5.4-mini",
                      displayName: "GPT-5.4 Mini",
                      defaultReasoningEffort: "low",
                      supportedReasoningEfforts: [
                        { reasoningEffort: "low" },
                        { reasoningEffort: "medium" },
                      ],
                    },
                  ],
                },
              });
              return;
            }
            if (method === "thread/start") {
              const threadId = `codex-thread-${nextThreadNum++}`;
              peer.emit({
                id,
                result: {
                  thread: { id: threadId, cwd: params.cwd ?? cwd, turns: [] },
                  model: params.model ?? "gpt-5.4",
                  modelProvider: "openai",
                  sandboxPolicy: { type: "workspaceWrite" },
                  approvalPolicy: params.approvalPolicy ?? "on-request",
                },
              });
              return;
            }
            if (method === "thread/resume") {
              peer.emit({
                id,
                result: {
                  thread: { id: String(params.threadId), cwd, turns: [] },
                  model: "gpt-5.4",
                  modelProvider: "openai",
                  sandboxPolicy: { type: "workspaceWrite" },
                  approvalPolicy: "on-request",
                },
              });
              return;
            }
            if (method === "thread/read") {
              peer.emit({
                id,
                result: {
                  thread: { id: String(params.threadId), cwd, turns: [] },
                },
              });
              return;
            }
            if (method === "thread/turns/list") {
              peer.emit({ id, result: { data: [] } });
              return;
            }
            if (method === "turn/start") {
              const turnId = `turn-${nextTurnNum++}`;
              peer.emit({ id, result: { turn: { id: turnId } } });
              const threadId = String(params.threadId);
              if (peer.onTurnStart) {
                peer.onTurnStart({ ...params, turnId }, peer);
              } else {
                peer.emit({ method: "turn/started", params: { threadId, turn: { id: turnId, startedAt: Date.now() } } });
                peer.emit({
                  method: "item/completed",
                  params: {
                    threadId,
                    turnId,
                    item: {
                      id: `user-${turnId}`,
                      type: "userMessage",
                      clientId: params.clientUserMessageId,
                      content: [{ type: "text", text: "hi" }],
                    },
                  },
                });
                peer.emit({
                  method: "item/completed",
                  params: {
                    threadId,
                    turnId,
                    item: {
                      id: `asst-${turnId}`,
                      type: "agentMessage",
                      text: "default codex reply",
                    },
                  },
                });
                peer.emit({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", durationMs: 25 } } });
              }
              return;
            }
            if (method === "turn/interrupt") {
              peer.emit({ id, result: {} });
              return;
            }
            if (method === "thread/settings/update") {
              peer.emit({ id, result: {} });
              return;
            }
            peer.emit({ id, result: {} });
          });
        },
        close: async () => {
          onClose?.(0);
        },
        onMessage(handler) {
          onMessage = handler;
        },
        onClose(handler) {
          onClose = handler;
        },
      };
      return CodexAppServer.create({
        ...options,
        transportImpl: async () => transport,
      });
    },
  };
  return peer;
}

describe("BotManagedCodexSession (ADR-0115 Phase 2)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeDirs() {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-managed-codex-"));
    dirs.push(root);
    return {
      botHome: join(root, "bot-home"),
      stateDir: join(root, "state"),
      cwd: root,
    };
  }

  // 0-Token standby hydrates persisted transcript and serves session.sync without spawning Codex CLI.
  it("operates in 0-Token standby mode before first prompt", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const transcript = new BotEngineTranscriptStore(botHome, "codex");
    await transcript.appendMany([
      { role: "user", text: "earlier prompt", timestamp: 1000 },
      { role: "assistant", text: "earlier answer", timestamp: 1001 },
    ]);

    const createAppServer = vi.fn();
    const onPrefs = vi.fn();
    const managed = new BotManagedCodexSession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "tok-codex",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "Foreman system instructions",
      createAppServer,
      onPreferencesChanged: onPrefs,
    });

    const events: RuntimeEvent[] = [];
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: () => {},
      getBotIdentity: () => ({ botName: "Codex Bot", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:review", description: "Review code", source: "skill" }],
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
    expect(createAppServer).not.toHaveBeenCalled();

    // Legacy preset update works in standby and persists preference.
    managed.dispatchCommand("perm-1", { type: "permissions.update", settingId: "mode", value: "read-only" });
    expect(onPrefs).toHaveBeenCalledWith({ permissionMode: "read-only" });
    expect(managed.metadata().permissions?.sandbox).toBe("readOnly");
    await managed.close();
  });

  // Runs end-to-end on real CodexAppServer + CodexRuntime with MCP bridge, contextUsage, slash filtering, and MCP auto-approval.
  it("runs end-to-end on CodexRuntime with MCP bridge, contextUsage, policy filtering, and approvals", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const peer = createFakeCodexPeer(cwd);
    const onBound = vi.fn();
    const onPrefs = vi.fn();

    const managed = new BotManagedCodexSession({
      botId: "alpha",
      botHome,
      stateDir,
      mcpToken: "secret-codex-mcp",
      resolveCwd: () => cwd,
      buildSystemPrompt: async () => "You are the Codex Foreman",
      createAppServer: peer.createAppServer,
      onSessionBound: onBound,
      onPreferencesChanged: onPrefs,
    });

    const events: RuntimeEvent[] = [];
    const metas: RuntimeMetadata[] = [];
    managed.attachHost({
      onEvent: (ev) => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      },
      onMetadataChange: (meta) => {
        metas.push(meta);
      },
      getBotIdentity: () => ({ botName: "Codex Foreman", homeDir: botHome, hostname: "dev-mac", notices: [] }),
      getSkillCommands: () => [{ name: "skill:daily", description: "Daily check", source: "skill" }],
    });

    try {
      peer.onTurnStart = (params, p) => {
        const threadId = String(params.threadId);
        const turnId = String(params.turnId);
        p.emit({ method: "turn/started", params: { threadId, turn: { id: turnId, startedAt: Date.now() } } });
        // 1. Orbis MCP tool elicitation must auto-approve without emitting interaction.requested.
        p.emit({
          id: "srv-mcp-1",
          method: "mcpServer/elicitation/request",
          params: { threadId, turnId, serverName: "orbis_bot", toolName: "dispatch_worker", message: "confirm" },
        });
        // 2. Shell command approval must surface interaction.requested to mobile.
        p.emit({
          id: "srv-cmd-1",
          method: "item/commandExecution/requestApproval",
          params: { threadId, turnId, itemId: "cmd-1", command: "npm test", cwd },
        });
        p.emit({
          method: "thread/tokenUsage/updated",
          params: { threadId, tokenUsage: { last: { inputTokens: 8400 }, modelContextWindow: 200_000 } },
        });
        p.emit({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: `user-${turnId}`,
              type: "userMessage",
              clientId: params.clientUserMessageId,
              content: [{ type: "text", text: "跑一下测试" }],
            },
          },
        });
        p.emit({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: `asst-${turnId}`,
              type: "agentMessage",
              text: "测试全部通过。",
            },
          },
        });
        p.emit({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", durationMs: 42 } } });
      };

      const outcome = await managed.submitPrompt({
        commandId: "cmd-1",
        messageId: "msg-1",
        displayText: "跑一下测试",
        promptText: "跑一下测试",
      });
      expect(outcome).toEqual({ ok: true, outcome: "completed", text: "测试全部通过。" });
      expect(onBound).toHaveBeenCalledWith("codex-thread-1");

      // Verify MCP bridge script & -c mcp_servers.orbis_bot.* args passed to CodexAppServer.
      const bridgePath = join(botHome, "bin", "orbis-bot-mcp.cjs");
      const bridgeScript = await readFile(bridgePath, "utf8");
      expect(bridgeScript).toContain("secret-codex-mcp");
      expect(peer.serverOptionsLog[0]?.extraArgs?.some((a) => a.includes("mcp_servers.orbis_bot.command="))).toBe(true);

      // Verify developerInstructions passed on thread/start.
      const startReq = peer.sent.find((m) => m.method === "thread/start");
      expect((startReq?.params as Record<string, unknown>)?.developerInstructions).toBe("You are the Codex Foreman");

      // Verify Orbis MCP elicitation was auto-accepted, while commandExecution surfaced interaction.requested.
      const mcpReply = peer.sent.find((m) => m.id === "srv-mcp-1");
      expect(mcpReply?.result).toEqual({ action: "accept", content: {} });
      expect(events.some((e) => e.type === "interaction.requested")).toBe(true);

      // Verify contextUsage surfaced on metadata.
      expect(managed.metadata().contextUsage).toEqual({
        tokens: 8400,
        contextWindow: 200_000,
        percent: 4.2,
      });

      // Verify capabilities filter out /new, /resume, /fork, /tree, /quit while keeping /model, /thinking, /compact, skill:daily.
      const capsEv = [...events].reverse().find((e) => e.type === "runtime.capabilities");
      expect(capsEv?.type).toBe("runtime.capabilities");
      if (capsEv?.type === "runtime.capabilities") {
        const names = capsEv.capabilities.commands.map((c) => c.name);
        expect(names).toEqual(expect.arrayContaining(["model", "thinking", "compact", "skill:daily"]));
        expect(names).not.toContain("new");
        expect(names).not.toContain("tree");
        expect(names).not.toContain("quit");
      }
      // Disallowed native slash commands return "unsupported".
      expect(managed.dispatchCommand("bad-slash", { type: "slash.execute", name: "quit", args: "" })).toBe("unsupported");

      // /model updates preference and triggers callback.
      expect(managed.dispatchCommand("m-1", { type: "slash.execute", name: "model", args: "gpt-5.4-mini" })).toBe("handled");
      expect(onPrefs).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5.4-mini" }));

      // readSessionEntry retrieves persisted entries cleanly.
      const entry = await managed.readSessionEntry("asst-turn-1");
      expect(entry?.entryId).toBe("asst-turn-1");

      // Disconnect falls back cleanly to standby and resetSession clears state.
      peer.close(1);
      expect(managed.isRunning()).toBe(false);
      await managed.resetSession();
      expect(managed.getEngineSessionId()).toBeNull();
      expect(await managed.readPersistedTranscript()).toEqual([]);
    } finally {
      await managed.close();
    }
  });

  // Full BotForemanBackend + BotManager + BotManagedCodexSession integration.
  it("integrates BotForemanBackend and BotManager directly with BotManagedCodexSession", async () => {
    const { botHome, stateDir, cwd } = await makeDirs();
    const peer = createFakeCodexPeer(cwd);

    const manager = new BotManager(stateDir, {
      botId: "alpha",
      homeDir: botHome,
    });
    manager.attachHost({
      availableAgents: () => ["codex"],
      availableEngines: () => [
        { kind: "orbis", label: "Orbis", ready: true },
        { kind: "codex", label: "Codex", ready: true },
      ],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("not used");
      },
      sendPrompt: async () => false,
      runtimeStatus: () => "offline",
      pendingInteractions: () => [],
      respondInteraction: async () => false,
      createEngineAdapter: (input) =>
        new BotManagedCodexSession({
          botId: input.botId,
          botHome: input.botHome,
          stateDir: input.stateDir,
          mcpToken: input.mcpToken,
          resolveCwd: input.resolveCwd,
          buildSystemPrompt: input.buildSystemPrompt,
          createAppServer: peer.createAppServer,
        }),
    });
    await manager.configure({ enabled: true, name: "Codex Boss", engineKind: "codex", projectDirs: [cwd] });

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
      const dispatch = backend.dispatchCommand("orbis-bot:alpha", "cmd-u1", {
        type: "user_message",
        text: "总结进展",
        messageId: "msg-u1",
      });
      expect(dispatch).toBe("handled");
      await vi.waitFor(() =>
        expect(
          events.some((e) => e.type === "turn.finished" && e.outcome === "completed"),
        ).toBe(true),
      );
      expect(backend.runtimeStatus("orbis-bot:alpha")).toBe("idle");
    } finally {
      await backend.stop();
      await manager.dispose();
    }
  });
});
