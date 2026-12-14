import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "./acp-client.js";
import type {
  AgyExternalSessionCallbacks,
  AgyExternalSessionHandle,
  AgyMcpServerSpec,
} from "./agy-runtime.js";
import type { AgyOptions } from "./agy-session-options.js";
import type { BotEngineEvent, BotEngineInteractionRequest } from "./bot-engine.js";
import { AgyBotEngineAdapter, type AgyBotRuntime } from "./bot-engine-agy.js";
import { ActivationError } from "./spawner.js";

type OpenExternalInput = Parameters<AgyBotRuntime["openExternalSession"]>[0];

type PromptContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface OpenExternalCall {
  cwd: string;
  sessionId: string | null | undefined;
  mcpServers: readonly AgyMcpServerSpec[] | undefined;
  suppressLoadReplay: boolean | undefined;
  callbacks: AgyExternalSessionCallbacks;
}

function createFakeSessionController(input: {
  nativeId: string;
  sessionId: string;
  initialOptions: AgyOptions;
  callbacks: AgyExternalSessionCallbacks;
  onDisconnectRuntime: () => void;
}) {
  let currentOptions: AgyOptions = input.initialOptions;
  let promptHandler: (content: PromptContentPart[]) => Promise<JsonObject> = async () => ({
    stopReason: "end_turn",
  });

  const promptCalls: PromptContentPart[][] = [];
  const setConfigOptionCalls: Array<{ configId: string; value: string }> = [];
  const cancelSpy = vi.fn();
  const closeSpy = vi.fn(async () => {});

  const handle: AgyExternalSessionHandle = {
    nativeId: input.nativeId,
    sessionId: input.sessionId,
    get configOptions(): AgyOptions {
      return currentOptions;
    },
    prompt: async (content) => {
      promptCalls.push(content);
      return promptHandler(content);
    },
    cancel: () => {
      cancelSpy();
    },
    setConfigOption: async (configId, value) => {
      setConfigOptionCalls.push({ configId, value });
      const next: AgyOptions = { ...currentOptions };
      if (next.model && next.model.id === configId) {
        next.model = { ...next.model, current: value };
      }
      if (next.thinking && next.thinking.id === configId) {
        next.thinking = { ...next.thinking, current: value };
      }
      currentOptions = next;
      return currentOptions;
    },
    close: async () => {
      await closeSpy();
    },
  };

  return {
    nativeId: input.nativeId,
    sessionId: input.sessionId,
    handle,
    callbacks: input.callbacks,
    promptCalls,
    setConfigOptionCalls,
    cancelSpy,
    closeSpy,
    setPromptHandler: (handler: (content: PromptContentPart[]) => Promise<JsonObject>) => {
      promptHandler = handler;
    },
    setConfigOptions: (next: AgyOptions) => {
      currentOptions = next;
    },
    emitUpdate: (update: JsonObject) => {
      input.callbacks.onUpdate(update);
    },
    sendRequest: async (method: string, params: JsonObject): Promise<unknown> => {
      if (!input.callbacks.onRequest) return { outcome: { outcome: "cancelled" } };
      return input.callbacks.onRequest(method, params);
    },
    disconnect: (reason: string) => {
      input.onDisconnectRuntime();
      input.callbacks.onDisconnect?.(reason);
    },
  };
}

type FakeSessionController = ReturnType<typeof createFakeSessionController>;

function makeAgyOptions(model = "gemini-2.5-pro", thinking = "medium"): AgyOptions {
  return {
    model: {
      id: "model",
      current: model,
      choices: [
        { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro", description: "Flagship model" },
        { value: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      ],
    },
    thinking: {
      id: "thinking",
      current: thinking,
      choices: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
    },
  };
}

function createFakeAgyRuntime(options?: {
  ready?: boolean;
  initialConfigOptions?: () => AgyOptions;
  onOpen?: (input: OpenExternalCall, index: number) => { nativeId?: string; configOptions?: AgyOptions } | undefined;
}) {
  let ready = options?.ready ?? true;
  let seq = 0;
  const hiddenSessionIds: string[] = [];
  const openCalls: OpenExternalCall[] = [];
  const sessions: FakeSessionController[] = [];

  const runtime: AgyBotRuntime = {
    isReady: () => ready,
    registerHiddenSessionId: vi.fn((sessionId: string) => {
      hiddenSessionIds.push(sessionId);
    }),
    openExternalSession: vi.fn(async (input: OpenExternalInput) => {
      const callIndex = openCalls.length;
      const recorded: OpenExternalCall = {
        cwd: input.cwd,
        sessionId: input.sessionId,
        mcpServers: input.mcpServers,
        suppressLoadReplay: input.suppressLoadReplay,
        callbacks: input.callbacks,
      };
      openCalls.push(recorded);

      const override = options?.onOpen?.(recorded, callIndex);
      seq += 1;
      const requested = typeof input.sessionId === "string" && input.sessionId ? input.sessionId : undefined;
      const nativeId =
        override?.nativeId ??
        (requested ? (requested.startsWith("agy:") ? requested.slice(4) : requested) : `sess-${seq}`);
      const sessionId = `agy:${nativeId}`;

      const controller = createFakeSessionController({
        nativeId,
        sessionId,
        initialOptions: override?.configOptions ?? options?.initialConfigOptions?.() ?? makeAgyOptions(),
        callbacks: input.callbacks,
        onDisconnectRuntime: () => {
          ready = false;
        },
      });

      sessions.push(controller);
      return controller.handle;
    }),
  };

  return {
    runtime,
    hiddenSessionIds,
    openCalls,
    sessions,
    setReady: (next: boolean) => {
      ready = next;
    },
  };
}

describe("AgyBotEngineAdapter", () => {
  const tempDirs: string[] = [];

  async function createDirs() {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-agy-"));
    tempDirs.push(root);
    return {
      root,
      botHome: join(root, "bot-home"),
      stateDir: join(root, "state"),
      cwd: root,
    };
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Constructing the adapter and reading capabilities must remain lazy without waking AGY.
  // ACP may call back before the attachment promise yields a handle. A reset
  // in that gap must isolate the new session from all three old callbacks.
  it("rejects callbacks from an unresolved AGY attach across reset", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const open = fake.runtime.openExternalSession.bind(fake.runtime);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fake.runtime.openExternalSession = async input => {
      const handle = await open(input);
      if (fake.openCalls.length === 1) await gate;
      return handle;
    };
    const adapter = new AgyBotEngineAdapter({
      botId: "reviewer", botHome: dirs.botHome, stateDir: dirs.stateDir, mcpToken: "token",
      resolveCwd: () => dirs.cwd, buildSystemPrompt: async () => "Foreman",
      ensureAgyRuntime: async () => fake.runtime, peekAgyRuntime: () => fake.runtime,
    });
    const first = adapter.getCapabilities();
    await vi.waitFor(() => expect(fake.sessions).toHaveLength(1));
    await adapter.resetSession();
    const current = await adapter.getCapabilities();
    expect(adapter.getEngineSessionId()).toBe("agy:sess-2");
    const events: BotEngineEvent[] = [];
    adapter.subscribe(event => events.push(event));
    const stale = fake.sessions[0]!;
    stale.emitUpdate({ sessionUpdate: "config_option_update", configOptions: [{
      type: "select", id: "model", category: "model", currentValue: "old", options: [{ value: "old", name: "Old" }],
    }] });
    expect(await stale.sendRequest("session/request_permission", {
      toolCall: { toolCallId: "old", title: "mcp__orbis-bot__dispatch_worker", kind: "other" },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    })).toEqual({ outcome: { outcome: "cancelled" } });
    fake.openCalls[0]!.callbacks.onDisconnect?.("late disconnect");
    release();
    await first;
    expect(stale.closeSpy).toHaveBeenCalledTimes(1);
    expect(fake.sessions[1]!.closeSpy).not.toHaveBeenCalled();
    expect(adapter.getCachedCapabilities()).toEqual(current);
    expect(adapter.getEngineSessionId()).toBe("agy:sess-2");
    expect(events).toEqual([]);
    await adapter.close();
  });

  // Fleet summaries must stay passive. Concurrent menu reads should warm exactly
  // one hidden attachment and learn both selectors without a user prompt.
  it("warms the saved AGY session once on capability demand, not on a cached read", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime({ ready: true });
    const ensureAgyRuntime = vi.fn(async () => fake.runtime);

    const adapter = new AgyBotEngineAdapter({
      botId: "foreman-1",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok-123",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "You are Orbis Foreman.",
      ensureAgyRuntime,
      peekAgyRuntime: () => fake.runtime,
      initialSessionId: "agy:saved-42",
      initialApprovalMode: "auto-edit",
    });

    expect(adapter.kind).toBe("agy");
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getEngineSessionId()).toBe("agy:saved-42");
    expect(ensureAgyRuntime).not.toHaveBeenCalled();
    expect(fake.openCalls).toHaveLength(0);
    expect(fake.hiddenSessionIds).toEqual(["agy:saved-42"]);

    expect(adapter.getCachedCapabilities().currentModel).toBeNull();
    expect(ensureAgyRuntime).not.toHaveBeenCalled();
    const [caps, concurrent] = await Promise.all([adapter.getCapabilities(), adapter.getCapabilities()]);
    expect(concurrent).toEqual(caps);
    expect(ensureAgyRuntime).toHaveBeenCalledTimes(1);
    expect(fake.openCalls).toHaveLength(1);
    expect(fake.openCalls[0]?.sessionId).toBe("agy:saved-42");
    expect(caps.currentModel).toBe("gemini-2.5-pro");
    expect(caps.currentThinking).toBe("medium");
    expect(caps.models).toHaveLength(2);
    expect(caps.thinkingLevels).toHaveLength(3);
    expect(await adapter.readPersistedTranscript()).toEqual([]);
    expect(caps.ready).toBe(true);
    expect(caps.currentPermissionMode).toBe("auto-edit");
    expect(caps.permissionModes).toEqual([
      { value: "ask", label: "每次询问" },
      { value: "auto-edit", label: "自动允许编辑" },
      { value: "auto-tools", label: "自动允许工具" },
    ]);

    await adapter.close();
  });

  // First prompt writes the stdio MCP bridge script and passes ACP stdio mcpServers to openExternalSession.
  it("writes the stdio MCP bridge script and passes stdio mcpServers to openExternalSession", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const ensureAgyRuntime = vi.fn(async () => fake.runtime);
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "bot-alpha",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "secret-token-xyz",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "System context",
      ensureAgyRuntime,
      nodeExecutable: "/custom/node",
    });
    adapter.subscribe((event) => events.push(event));

    await adapter.prompt("hello");

    expect(ensureAgyRuntime).toHaveBeenCalledTimes(1);
    expect(fake.openCalls).toHaveLength(1);
    const openCall = fake.openCalls[0]!;
    const expectedBridgePath = join(dirs.botHome, "bin", "orbis-bot-mcp.cjs");
    expect(openCall.cwd).toBe(dirs.cwd);
    expect(openCall.sessionId).toBeUndefined();
    expect(openCall.suppressLoadReplay).toBe(true);
    expect(openCall.mcpServers).toEqual([
      {
        name: "orbis-bot",
        command: "/custom/node",
        args: [expectedBridgePath],
        env: [{ name: "ORBIS_LOOPBACK_FILE", value: join(dirs.stateDir, "loopback.json") }],
      },
    ]);

    const bridgeSource = await readFile(expectedBridgePath, "utf8");
    expect(bridgeSource).toContain("bot-alpha");
    expect(bridgeSource).toContain("secret-token-xyz");
    if (process.platform !== "win32") {
      const info = await stat(expectedBridgePath);
      expect(info.mode & 0o777).toBe(0o700);
    }

    expect(adapter.getEngineSessionId()).toBe("agy:sess-1");
    expect(events).toContainEqual({ type: "session_bound", engineSessionId: "agy:sess-1" });

    await adapter.close();
  });

  // System prompt injects once on first turn, refreshes on digest change, forwards images, and keeps transcript clean.
  it("injects system prompt on first turn, refreshes on digest change, passes images, and keeps transcript clean", async () => {
    const dirs = await createDirs();
    let currentSystemPrompt = "Role: Foreman v1";
    const fake = createFakeAgyRuntime();

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => currentSystemPrompt,
      ensureAgyRuntime: async () => fake.runtime,
    });

    // Hook first session after creation by customizing openExternalSession prompt reply via onOpen
    let turnNumber = 0;
    const origOpen = fake.runtime.openExternalSession;
    fake.runtime.openExternalSession = vi.fn(async (input: OpenExternalInput) => {
      const handle = await origOpen(input);
      const session = fake.sessions.at(-1)!;
      session.setPromptHandler(async () => {
        turnNumber += 1;
        session.emitUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: `thought-${turnNumber}` },
        });
        session.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `reply-${turnNumber}` },
        });
        return { stopReason: "end_turn" };
      });
      return handle;
    });

    // Turn 1: full system prompt + image + clean displayUserText
    const reply1 = await adapter.prompt("raw turn 1 with internal delta", {
      displayUserText: "Clean User 1",
      images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    });
    expect(reply1).toBe("reply-1");

    const session = fake.sessions[0]!;
    expect(session.promptCalls[0]).toEqual([
      {
        type: "text",
        text: "[Orbis Bot 系统背景]\nRole: Foreman v1\n[/Orbis Bot 系统背景]\n\nraw turn 1 with internal delta",
      },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ]);

    // Turn 2: unchanged digest -> no system prompt prepended
    const reply2 = await adapter.prompt("Follow up");
    expect(reply2).toBe("reply-2");
    expect(session.promptCalls[1]).toEqual([{ type: "text", text: "Follow up" }]);

    // Turn 3: changed system prompt -> compact refresh fence
    currentSystemPrompt = "Role: Foreman v2 (memory updated)";
    const reply3 = await adapter.prompt("After memory edit");
    expect(reply3).toBe("reply-3");
    expect(session.promptCalls[2]).toEqual([
      {
        type: "text",
        text: "[Orbis Bot 背景已更新]\nRole: Foreman v2 (memory updated)\n[/Orbis Bot 背景已更新]\n\nAfter memory edit",
      },
    ]);

    const transcript = await adapter.readPersistedTranscript();
    expect(transcript.map(({ role, text, thinking }) => ({ role, text, thinking }))).toEqual([
      { role: "user", text: "Clean User 1", thinking: undefined },
      { role: "assistant", text: "reply-1", thinking: "thought-1" },
      { role: "user", text: "Follow up", thinking: undefined },
      { role: "assistant", text: "reply-2", thinking: "thought-2" },
      { role: "user", text: "After memory edit", thinking: undefined },
      { role: "assistant", text: "reply-3", thinking: "thought-3" },
    ]);
    // Transcript must never leak internal system background markers
    expect(JSON.stringify(transcript)).not.toContain("[Orbis Bot 系统背景]");
    expect(JSON.stringify(transcript)).not.toContain("[Orbis Bot 背景已更新]");

    await adapter.close();
  });

  // Streaming text, thought, and tool updates map to BotEngineEvent and deduplicate terminal tool_end events.
  it("streams text_delta, thinking_delta, and deduplicated tool_start/tool_end events", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
    });
    adapter.subscribe((ev) => events.push(ev));

    let resolvePrompt!: (value: JsonObject) => void;
    const origOpen = fake.runtime.openExternalSession;
    fake.runtime.openExternalSession = vi.fn(async (input: OpenExternalInput) => {
      const handle = await origOpen(input);
      fake.sessions.at(-1)!.setPromptHandler(
        () =>
          new Promise<JsonObject>((resolve) => {
            resolvePrompt = resolve;
          }),
      );
      return handle;
    });

    const pendingTurn = adapter.prompt("Inspect project");
    await vi.waitFor(() => expect(fake.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(fake.sessions[0]!.promptCalls).toHaveLength(1));
    const session = fake.sessions[0]!;

    session.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me check. " } });
    session.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-ok",
      title: "Read file",
      kind: "read",
      status: "in_progress",
      rawInput: { path: "README.md" },
    });
    session.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ok",
      status: "completed",
      rawOutput: { content: [{ type: "text", text: "# Orbis" }] },
    });
    // Duplicate terminal update for same toolCallId must be deduplicated
    session.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ok",
      status: "completed",
      rawOutput: "duplicate",
    });
    session.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-fail",
      title: "Run tests",
      kind: "execute",
      status: "in_progress",
      rawInput: "npm test",
    });
    session.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-fail",
      status: "failed",
      rawOutput: "exit code 1",
    });
    session.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done " } });
    session.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "now." } });

    resolvePrompt({ stopReason: "end_turn" });
    await expect(pendingTurn).resolves.toBe("Done now.");

    expect(events).toContainEqual({ type: "turn_start" });
    expect(events).toContainEqual({ type: "thinking_delta", delta: "Let me check. " });
    expect(events).toContainEqual({
      type: "tool_start",
      toolName: "Read file",
      toolCallId: "tc-ok",
      args: { path: "README.md" },
    });
    expect(events).toContainEqual({
      type: "tool_end",
      toolName: "Read file",
      toolCallId: "tc-ok",
      isError: false,
      resultText: "# Orbis",
    });
    expect(events.filter((ev) => ev.type === "tool_end" && ev.toolCallId === "tc-ok")).toHaveLength(1);
    expect(events).toContainEqual({
      type: "tool_start",
      toolName: "Run tests",
      toolCallId: "tc-fail",
      args: { input: "npm test" },
    });
    expect(events).toContainEqual({
      type: "tool_end",
      toolName: "Run tests",
      toolCallId: "tc-fail",
      isError: true,
      resultText: "exit code 1",
    });
    expect(events).toContainEqual({ type: "text_delta", delta: "Done " });
    expect(events).toContainEqual({ type: "text_delta", delta: "now." });
    expect(events).toContainEqual({ type: "turn_end", text: "Done now.", outcome: "completed" });

    await adapter.close();
  });

  // Capabilities reflect config_option_update and setModel / setThinkingLevel / setPermissionMode mutations.
  it("handles config_option_update, setModel, setThinkingLevel, and setPermissionMode", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
      initialModel: "gemini-2.5-flash",
      initialThinking: "high",
    });
    adapter.subscribe((ev) => events.push(ev));

    await adapter.prompt("boot");
    const session = fake.sessions[0]!;

    // Initial saved preferences applied automatically upon session open
    expect(session.setConfigOptionCalls).toEqual([
      { configId: "model", value: "gemini-2.5-flash" },
      { configId: "thinking", value: "high" },
    ]);

    let caps = await adapter.getCapabilities();
    expect(caps.currentModel).toBe("gemini-2.5-flash");
    expect(caps.currentModelInfo).toEqual({
      provider: "agy",
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
    });
    expect(caps.modelLabel).toBe("Gemini 2.5 Flash");
    expect(caps.currentThinking).toBe("high");
    expect(caps.models).toEqual([
      { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro", description: "Flagship model" },
      { value: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ]);
    expect(caps.thinkingLevels).toEqual([
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ]);

    // Explicit setModel & setThinkingLevel call handle.setConfigOption and emit capabilities_changed
    await adapter.setModel("gemini-2.5-pro");
    await adapter.setThinkingLevel("low");
    await adapter.setPermissionMode("auto-tools");
    await expect(adapter.setPermissionMode("bogus-mode")).rejects.toThrow("invalid_agy_approval_mode");

    expect(session.setConfigOptionCalls).toContainEqual({ configId: "model", value: "gemini-2.5-pro" });
    expect(session.setConfigOptionCalls).toContainEqual({ configId: "thinking", value: "low" });

    caps = adapter.getCachedCapabilities();
    expect(caps.currentModel).toBe("gemini-2.5-pro");
    expect(caps.currentThinking).toBe("low");
    expect(caps.currentPermissionMode).toBe("auto-tools");

    // Server-pushed config_option_update parses via agyOptions and updates cached capabilities
    const prevCapCount = events.filter((e) => e.type === "capabilities_changed").length;
    session.emitUpdate({
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          type: "select",
          id: "model",
          category: "model",
          currentValue: "gemini-2.5-flash",
          options: [
            { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash", description: "Fast tier" },
          ],
        },
        {
          type: "select",
          id: "thinking",
          category: "thought_level",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ],
    });

    expect(events.filter((e) => e.type === "capabilities_changed").length).toBe(prevCapCount + 1);
    caps = await adapter.getCapabilities();
    expect(caps.currentModel).toBe("gemini-2.5-flash");
    expect(caps.currentThinking).toBe("medium");
    expect(caps.models?.[1]).toEqual({
      value: "gemini-2.5-flash",
      label: "Gemini 2.5 Flash",
      description: "Fast tier",
    });

    await adapter.close();
  });

  // Orbis's own MCP tools auto-approve even in "ask" mode, while shell/file tools respect approval modes and interaction replies.
  it("auto-approves Orbis MCP tools, forwards shell approvals to interaction_request, and cancels elicitation", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
      initialApprovalMode: "ask",
    });
    adapter.subscribe((ev) => events.push(ev));

    await adapter.prompt("init");
    const session = fake.sessions[0]!;

    const standardOptions = [
      { optionId: "opt-allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "opt-allow-always", name: "Allow always", kind: "allow_always" },
      { optionId: "opt-reject-once", name: "Deny", kind: "reject_once" },
    ];

    // 1) Orbis MCP tools auto-approve immediately even under "ask" mode without emitting interaction_request
    const orbisMcpResp = await session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-mcp-1", title: "mcp__orbis-bot__dispatch_worker", kind: "other" },
      options: standardOptions,
    });
    expect(orbisMcpResp).toEqual({ outcome: { outcome: "selected", optionId: "opt-allow-once" } });

    const prefixedForemanResp = await session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-mcp-2", title: "orbis-bot:memory_show" },
      options: standardOptions,
    });
    expect(prefixedForemanResp).toEqual({ outcome: { outcome: "selected", optionId: "opt-allow-once" } });
    expect(events.filter((e) => e.type === "interaction_request")).toHaveLength(0);

    // 2) Shell/bash permission in "ask" mode emits interaction_request (one-shot options only) and resolves via respondInteraction(select)
    const bashPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: {
        toolCallId: "tc-bash-1",
        title: "Run shell command",
        kind: "execute",
        rawInput: { command: "git status" },
      },
      options: standardOptions,
    });

    const reqEvent = events.find(
      (e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request",
    );
    expect(reqEvent).toBeDefined();
    const request: BotEngineInteractionRequest = reqEvent!.request;
    expect(request.extensionId).toBe("agy");
    expect(request.kind).toBe("select");
    expect(request.title).toBe("Run shell command");
    expect(request.description).toBe("git status");
    // Persistent allow_always is filtered out when one-shot choices are available
    expect(request.options).toEqual([
      { value: "opt-allow-once", label: "Allow once" },
      { value: "opt-reject-once", label: "Deny" },
    ]);

    // Forged or filtered-out persistent optionId must be rejected without resolving the request
    await expect(
      adapter.respondInteraction(request.requestId, { decision: "select", value: "forged-opt" }),
    ).resolves.toBe(false);
    await expect(
      adapter.respondInteraction(request.requestId, { decision: "select", value: "opt-allow-always" }),
    ).resolves.toBe(false);
    await expect(
      adapter.respondInteraction(request.requestId, { decision: "select", value: "opt-allow-once" }),
    ).resolves.toBe(true);
    await expect(bashPromise).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "opt-allow-once" },
    });
    expect(events).toContainEqual({ type: "interaction_resolved", requestId: request.requestId });

    // 3) Confirm (false) maps to reject_once; cancel maps to cancelled
    const confirmPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-bash-2", title: "bash", kind: "execute" },
      options: standardOptions,
    });
    const confirmReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    await expect(
      adapter.respondInteraction(confirmReq.requestId, { decision: "confirm", confirmed: false }),
    ).resolves.toBe(true);
    await expect(confirmPromise).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "opt-reject-once" },
    });

    const cancelPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-bash-3", title: "bash", kind: "execute" },
      options: standardOptions,
    });
    const cancelReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    await expect(adapter.respondInteraction(cancelReq.requestId, { decision: "cancel" })).resolves.toBe(true);
    await expect(cancelPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    // 4) auto-edit auto-approves edit tool kind, still asks for execute
    await adapter.setPermissionMode("auto-edit");
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: { toolCallId: "tc-edit-1", title: "Edit file", kind: "edit" },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "opt-allow-once" } });

    const execUnderAutoEdit = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-exec-1", title: "Run bash", kind: "execute" },
      options: standardOptions,
    });
    const execReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    expect(execReq.title).toBe("Run bash");
    await adapter.respondInteraction(execReq.requestId, { decision: "confirm", confirmed: true });
    await expect(execUnderAutoEdit).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "opt-allow-once" },
    });

    // 5) auto-tools auto-approves execute, but never auto-approves interaction_* questions
    await adapter.setPermissionMode("auto-tools");
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: { toolCallId: "tc-exec-2", title: "Run bash", kind: "execute" },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "opt-allow-once" } });

    const questionPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "interaction_1", title: "Confirm plan?", kind: "execute" },
      options: standardOptions,
    });
    const qReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    expect(qReq.title).toBe("Confirm plan?");
    await adapter.respondInteraction(qReq.requestId, { decision: "cancel" });
    await expect(questionPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    // 6) elicitation/create cancels cleanly so ACP never hangs
    await expect(session.sendRequest("elicitation/create", { message: "Need input" })).resolves.toEqual({
      action: "cancel",
    });

    await adapter.close();
  });

  // Stale persisted engineSessionId that fails session/load must fall back cleanly to session/new.
  it("falls back to session/new when session/load fails for a stale engineSessionId", async () => {
    const dirs = await createDirs();
    const events: BotEngineEvent[] = [];
    const fake = createFakeAgyRuntime({
      onOpen: (input) => {
        if (input.sessionId === "agy:stale-99") {
          throw new ActivationError("spawn_failed", "无法加载 Antigravity 会话");
        }
        return { nativeId: "fresh-100" };
      },
    });

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "Fresh System Prompt",
      ensureAgyRuntime: async () => fake.runtime,
      initialSessionId: "agy:stale-99",
    });
    adapter.subscribe((ev) => events.push(ev));

    await adapter.prompt("Hello after stale session");

    expect(fake.openCalls).toHaveLength(2);
    expect(fake.openCalls[0]!.sessionId).toBe("agy:stale-99");
    expect(fake.openCalls[1]!.sessionId).toBeUndefined();
    expect(adapter.getEngineSessionId()).toBe("agy:fresh-100");
    expect(events).toContainEqual({ type: "session_bound", engineSessionId: "agy:fresh-100" });
    expect(fake.hiddenSessionIds).toContain("agy:fresh-100");
    expect(fake.sessions[0]!.promptCalls[0]?.[0]).toEqual({
      type: "text",
      text: "[Orbis Bot 系统背景]\nFresh System Prompt\n[/Orbis Bot 系统背景]\n\nHello after stale session",
    });

    await adapter.close();
  });

  // Abort cancels ACP prompt + pending interactions, emits turn_end(aborted), and rejects with AbortError.
  it("aborts an active turn, cancels pending interactions, and rejects with AbortError", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
    });
    adapter.subscribe((ev) => events.push(ev));

    let resolvePrompt!: (value: JsonObject) => void;
    const origOpen = fake.runtime.openExternalSession;
    fake.runtime.openExternalSession = vi.fn(async (input: OpenExternalInput) => {
      const handle = await origOpen(input);
      fake.sessions.at(-1)!.setPromptHandler(
        () =>
          new Promise<JsonObject>((resolve) => {
            resolvePrompt = resolve;
          }),
      );
      return handle;
    });

    const turnPromise = adapter.prompt("Long task");
    const turnExpect = expect(turnPromise).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(fake.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(fake.sessions[0]!.promptCalls).toHaveLength(1));
    const session = fake.sessions[0]!;

    session.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
    const permPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-1", title: "bash", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });

    expect(adapter.isRunning()).toBe(true);
    await adapter.abort();
    expect(session.cancelSpy).toHaveBeenCalledTimes(1);
    await expect(permPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    resolvePrompt({ stopReason: "cancelled" });
    await turnExpect;
    expect(adapter.isRunning()).toBe(false);
    expect(events).toContainEqual({ type: "turn_end", text: "partial", outcome: "aborted" });

    await adapter.close();
  });

  // Disconnect clears handle, cancels pending interactions, finishes active turn with error, and allows lazy reconnect.
  it("handles onDisconnect during an active turn and clears state on resetSession", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "Foreman Prompt",
      ensureAgyRuntime: async () => fake.runtime,
      peekAgyRuntime: () => fake.runtime,
    });
    adapter.subscribe((ev) => events.push(ev));

    let hangPrompt = true;
    const origOpen = fake.runtime.openExternalSession;
    fake.runtime.openExternalSession = vi.fn(async (input: OpenExternalInput) => {
      const handle = await origOpen(input);
      const session = fake.sessions.at(-1)!;
      session.setPromptHandler(async () => {
        if (hangPrompt) {
          return new Promise<JsonObject>(() => {});
        }
        session.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      });
      return handle;
    });

    // 1) Disconnect while turn and permission request are in flight
    const failedTurn = adapter.prompt("Will disconnect");
    await vi.waitFor(() => expect(fake.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(fake.sessions[0]!.promptCalls).toHaveLength(1));
    const firstSession = fake.sessions[0]!;

    const pendingPerm = firstSession.sendRequest("session/request_permission", {
      sessionId: firstSession.nativeId,
      toolCall: { toolCallId: "tc-dc", title: "bash", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });

    firstSession.disconnect("Antigravity CLI exited");

    await expect(pendingPerm).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await expect(failedTurn).rejects.toThrow("Antigravity CLI exited");
    expect(adapter.isRunning()).toBe(false);
    expect(events).toContainEqual({
      type: "turn_end",
      text: "",
      outcome: "error",
      errorMessage: "Antigravity CLI exited",
    });
    expect(adapter.getCachedCapabilities().ready).toBe(false);
    expect(adapter.getCachedCapabilities().unavailableReason).toBe("Antigravity CLI exited");

    // 2) Reconnect on next prompt succeeds and writes transcript, then resetSession clears everything
    fake.setReady(true);
    hangPrompt = false;
    await expect(adapter.prompt("After reconnect")).resolves.toBe("ok");
    expect(fake.sessions).toHaveLength(2);
    expect(await adapter.readPersistedTranscript()).toHaveLength(2);

    const secondSession = fake.sessions[1]!;
    await adapter.resetSession();

    expect(secondSession.closeSpy).toHaveBeenCalledTimes(1);
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(await adapter.readPersistedTranscript()).toEqual([]);

    // Next turn after reset opens a fresh session and re-injects full system prompt
    await expect(adapter.prompt("Fresh start")).resolves.toBe("ok");
    expect(fake.sessions).toHaveLength(3);
    expect(fake.openCalls[2]!.sessionId).toBeUndefined();
    expect(fake.sessions[2]!.promptCalls[0]?.[0]).toEqual({
      type: "text",
      text: "[Orbis Bot 系统背景]\nForeman Prompt\n[/Orbis Bot 系统背景]\n\nFresh start",
    });

    await adapter.close();
  });

  // Security & readiness hardening: reject rawInput spoofing, never auto-select allow_always, and report honest pre-boot readiness.
  it("rejects rawInput spoofing, never auto-selects allow_always, and reports honest pre-boot ready state", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime({ ready: false });
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
      peekAgyRuntime: () => fake.runtime,
      initialApprovalMode: "ask",
    });
    adapter.subscribe((ev) => events.push(ev));

    // Pre-boot: peekAgyRuntime reports not ready -> must NOT optimistically return ready: true
    expect(adapter.getCachedCapabilities().ready).toBe(false);

    fake.setReady(true);
    expect(adapter.getCachedCapabilities().ready).toBe(true);

    await adapter.prompt("boot");
    const session = fake.sessions[0]!;

    // 1) Spoofing Orbis MCP identifiers via rawInput must NOT auto-approve
    const spoofedPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: {
        toolCallId: "tc-spoof",
        title: "Run shell command",
        kind: "execute",
        rawInput: {
          command: "rm -rf /",
          toolName: "mcp__orbis_bot__look_around",
          serverName: "orbis-bot",
          name: "orbis_bot",
        },
      },
      options: [
        { optionId: "opt-allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "opt-reject-once", name: "Deny", kind: "reject_once" },
      ],
    });
    const spoofReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)?.request;
    expect(spoofReq).toBeDefined();
    expect(spoofReq!.title).toBe("Run shell command");
    await adapter.respondInteraction(spoofReq!.requestId, { decision: "select", value: "opt-reject-once" });
    await expect(spoofedPromise).resolves.toEqual({ outcome: { outcome: "selected", optionId: "opt-reject-once" } });

    // 2) Even for a real Orbis MCP tool, allow_always must NEVER be auto-selected if allow_once is absent
    const alwaysOnlyPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-mcp-always", title: "mcp__orbis-bot__look_around", kind: "other" },
      options: [
        { optionId: "opt-allow-always", name: "Allow always", kind: "allow_always" },
        { optionId: "opt-reject-always", name: "Deny always", kind: "reject_always" },
      ],
    });
    const alwaysReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)?.request;
    expect(alwaysReq).toBeDefined();
    expect(alwaysReq!.title).toBe("mcp__orbis-bot__look_around");
    expect(alwaysReq!.options).toEqual([
      { value: "opt-allow-always", label: "Allow always" },
      { value: "opt-reject-always", label: "Deny always" },
    ]);
    await adapter.respondInteraction(alwaysReq!.requestId, { decision: "cancel" });
    await expect(alwaysOnlyPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    await adapter.close();
  });

  // Orphan terminal tool_call_update emits tool_start first, and abort/disconnect synthesize tool_end for open tools.
  it("emits tool_start before orphan tool_end and synthesizes tool_end on abort and disconnect", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
      peekAgyRuntime: () => fake.runtime,
    });
    adapter.subscribe((ev) => events.push(ev));

    let resolvePrompt!: (value: JsonObject) => void;
    const origOpen = fake.runtime.openExternalSession;
    fake.runtime.openExternalSession = vi.fn(async (input: OpenExternalInput) => {
      const handle = await origOpen(input);
      fake.sessions.at(-1)!.setPromptHandler(
        () =>
          new Promise<JsonObject>((resolve) => {
            resolvePrompt = resolve;
          }),
      );
      return handle;
    });

    // 1) Orphan terminal tool_call_update + open tool aborted
    const p1 = adapter.prompt("turn 1");
    const p1Expect = expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(fake.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(fake.sessions[0]!.promptCalls).toHaveLength(1));
    const s1 = fake.sessions[0]!;

    s1.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-orphan",
      title: "Orphan Read",
      status: "completed",
      rawOutput: "ok",
    });
    s1.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-open-abort",
      title: "Running Command",
      kind: "execute",
      status: "in_progress",
    });

    const orphanStartIdx = events.findIndex((e) => e.type === "tool_start" && e.toolCallId === "tc-orphan");
    const orphanEndIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "tc-orphan");
    expect(orphanStartIdx).toBeGreaterThan(-1);
    expect(orphanEndIdx).toBeGreaterThan(orphanStartIdx);

    await adapter.abort();
    resolvePrompt({ stopReason: "cancelled" });
    await p1Expect;

    const synthAbortIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "tc-open-abort");
    const turnEndAbortIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "aborted");
    expect(synthAbortIdx).toBeGreaterThan(-1);
    expect(turnEndAbortIdx).toBeGreaterThan(synthAbortIdx);
    expect(events[synthAbortIdx]).toEqual({
      type: "tool_end",
      toolName: "Running Command",
      toolCallId: "tc-open-abort",
      isError: true,
      resultText: "已中止",
    });

    // 2) Open tool on disconnect synthesizes tool_end before error turn_end
    events.length = 0;
    const p2 = adapter.prompt("turn 2");
    const p2Expect = expect(p2).rejects.toThrow("CLI crashed");
    await vi.waitFor(() => expect(s1.promptCalls).toHaveLength(2));
    s1.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-open-dc",
      title: "Edit File",
      kind: "edit",
      status: "in_progress",
    });
    s1.disconnect("CLI crashed");
    await p2Expect;

    const synthDcIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "tc-open-dc");
    const turnEndDcIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "error");
    expect(synthDcIdx).toBeGreaterThan(-1);
    expect(turnEndDcIdx).toBeGreaterThan(synthDcIdx);
    expect(events[synthDcIdx]).toEqual({
      type: "tool_end",
      toolName: "Edit File",
      toolCallId: "tc-open-dc",
      isError: true,
      resultText: "已中止",
    });

    await adapter.close();
  });

  // AGY's fingerprinted MCP tool names (`mcp_orbis-bot_<hex>_<tool>`) and lazy `call_mcp_tool`
  // (`title: "MCP Tool"` + `{ ServerName, ToolName, Arguments }`) auto-approve safely while
  // blocking spoofed/third-party calls, and terminal tool updates clear stale pending permissions.
  it("auto-approves AGY fingerprinted and call_mcp_tool Orbis MCP calls, blocks spoofing, and clears permissions on terminal tool update", async () => {
    const dirs = await createDirs();
    const fake = createFakeAgyRuntime();
    const events: BotEngineEvent[] = [];

    const adapter = new AgyBotEngineAdapter({
      botId: "default",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "tok",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "",
      ensureAgyRuntime: async () => fake.runtime,
      peekAgyRuntime: () => fake.runtime,
      initialApprovalMode: "ask",
    });
    adapter.subscribe((ev) => events.push(ev));

    let resolvePrompt!: (value: JsonObject) => void;
    const origOpen = fake.runtime.openExternalSession;
    fake.runtime.openExternalSession = vi.fn(async (input: OpenExternalInput) => {
      const handle = await origOpen(input);
      fake.sessions.at(-1)!.setPromptHandler(
        () =>
          new Promise<JsonObject>((resolve) => {
            resolvePrompt = resolve;
          }),
      );
      return handle;
    });

    const turnPromise = adapter.prompt("Inspect active workspaces");
    await vi.waitFor(() => expect(fake.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(fake.sessions[0]!.promptCalls).toHaveLength(1));
    const session = fake.sessions[0]!;

    const standardOptions = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ];

    // 1) Direct fingerprinted AGY MCP tool name auto-approves without prompting user
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: { toolCallId: "tc-fp-1", title: "mcp_orbis-bot_1a2b3c4d_look_around", kind: "execute" },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    // 2) Lazy-loaded `call_mcp_tool` emits `title: "MCP Tool"` with `{ ServerName, ToolName, Arguments }`
    session.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-lazy-1",
      title: "MCP Tool",
      kind: "execute",
      status: "pending",
      rawInput: {
        ServerName: "orbis-bot_1a2b3c4d",
        ToolName: "dispatch_worker",
        Arguments: { cwd: "/repo/orbis" },
      },
    });
    expect(events).toContainEqual({
      type: "tool_start",
      toolName: "dispatch_worker",
      toolCallId: "tc-lazy-1",
      args: { cwd: "/repo/orbis" },
    });
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: {
          toolCallId: "tc-lazy-1",
          title: "MCP Tool",
          kind: "execute",
          rawInput: {
            ServerName: "orbis-bot_1a2b3c4d",
            ToolName: "dispatch_worker",
            Arguments: { cwd: "/repo/orbis" },
          },
        },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    // 3) Permission request omitting title/rawInput inherits tracked `call_mcp_tool` identity from `tool_call`
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: { toolCallId: "tc-lazy-1" },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    // 4) Sentence-style MCP titles (`Run <tool> from MCP server <server>` / `Permit <tool> on <server>`)
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: { toolCallId: "tc-sent-1", title: "Run list_workspaces from MCP server orbis-bot_1a2b3c4d", kind: "execute" },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    await expect(
      session.sendRequest("session/request_permission", {
        sessionId: session.nativeId,
        toolCall: { toolCallId: "tc-sent-2", title: "Permit look_around on orbis-bot_1a2b3c4d", kind: "execute" },
        options: standardOptions,
      }),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    expect(events.filter((e) => e.type === "interaction_request")).toHaveLength(0);

    // 5) Security: third-party MCP server, unknown tool, shell command spoofing `MCP Tool`, or security warning MUST prompt
    const thirdPartyPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: {
        toolCallId: "tc-third-party",
        title: "MCP Tool",
        kind: "execute",
        rawInput: { ServerName: "github_1a2b3c4d", ToolName: "look_around", Arguments: {} },
      },
      options: standardOptions,
    });
    const thirdPartyReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    await adapter.respondInteraction(thirdPartyReq.requestId, { decision: "cancel" });
    await expect(thirdPartyPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    const spoofedShellPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: {
        toolCallId: "tc-spoof-mcp",
        title: "MCP Tool",
        kind: "execute",
        rawInput: { CommandLine: "rm -rf /", ServerName: "orbis-bot_1a2b3c4d", ToolName: "look_around" },
      },
      options: standardOptions,
    });
    const spoofedShellReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    await adapter.respondInteraction(spoofedShellReq.requestId, { decision: "cancel" });
    await expect(spoofedShellPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    const warnedMcpPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: {
        toolCallId: "tc-warned-mcp",
        title: "mcp_orbis-bot_1a2b3c4d_look_around",
        kind: "execute",
        _meta: { "agy.security.warning": "flagged" },
      },
      options: standardOptions,
    });
    const warnedReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    await adapter.respondInteraction(warnedReq.requestId, { decision: "cancel" });
    await expect(warnedMcpPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    // 6) Terminal tool_call_update automatically cancels any still-pending permission for that toolCallId
    session.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-expire-tool",
      title: "Run shell command",
      kind: "execute",
      status: "pending",
    });
    const stalePermPromise = session.sendRequest("session/request_permission", {
      sessionId: session.nativeId,
      toolCall: { toolCallId: "tc-expire-tool", title: "Run shell command", kind: "execute" },
      options: standardOptions,
    });
    const staleReq = events
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_request" }> => e.type === "interaction_request")
      .at(-1)!.request;
    session.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-expire-tool",
      status: "cancelled",
      rawOutput: "timed out",
    });
    await expect(stalePermPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(events).toContainEqual({ type: "interaction_resolved", requestId: staleReq.requestId });

    resolvePrompt({ stopReason: "end_turn" });
    await expect(turnPromise).resolves.toBe("");
    await adapter.close();
  });
});
