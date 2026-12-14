import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEngineEvent, BotEngineInteractionRequest } from "./bot-engine.js";
import { CodexBotEngineAdapter, type CodexBotEngineAdapterOptions } from "./bot-engine-codex.js";

type JsonRpcFrame = Record<string, unknown>;

interface SpawnRecord {
  command: string;
  args: string[];
  options: SpawnOptions;
  proc: FakeCodexProcess;
}

class FakeCodexProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  readonly receivedFrames: JsonRpcFrame[] = [];
  private stdinBuffer = "";

  constructor(private readonly onFrame: (frame: JsonRpcFrame, proc: FakeCodexProcess) => void) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinBuffer += chunk;
      while (true) {
        const idx = this.stdinBuffer.indexOf("\n");
        if (idx < 0) break;
        const line = this.stdinBuffer.slice(0, idx).replace(/\r$/, "");
        this.stdinBuffer = this.stdinBuffer.slice(idx + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as JsonRpcFrame;
        this.receivedFrames.push(parsed);
        this.onFrame(parsed, this);
      }
    });
  }

  sendFrame(frame: JsonRpcFrame): void {
    if (this.stdout.writableEnded) return;
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  sendRaw(chunk: string): void {
    if (this.stdout.writableEnded) return;
    this.stdout.write(chunk);
  }

  crash(code = 1, stderrText?: string): void {
    if (stderrText) {
      this.stderr.write(stderrText);
    }
    this.exitCode = code;
    this.stdout.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      queueMicrotask(() => {
        this.stdout.end();
        this.emit("exit", null, this.signalCode);
        this.emit("close", null, this.signalCode);
      });
    }
    return true;
  }
}

interface MockServerBehavior {
  initializeError?: string;
  modelList?: unknown;
  deferModelList?: boolean;
  modelListError?: string;
  threadStartId?: string;
  threadStartModel?: string;
  threadStartProvider?: string;
  resumeResult?: Record<string, unknown> | Error;
  onTurnStart?: (params: Record<string, unknown>, proc: FakeCodexProcess, turnId: string) => void;
  onTurnInterrupt?: (params: Record<string, unknown>, proc: FakeCodexProcess) => void;
  onClientReply?: (frame: JsonRpcFrame, proc: FakeCodexProcess) => void;
}

const DEFAULT_MODEL_LIST = {
  data: [
    {
      id: "gpt-5.3-codex",
      displayName: "GPT-5.3 Codex",
      description: "Primary coding model",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast" },
        { reasoningEffort: "medium", description: "Balanced" },
        { reasoningEffort: "high", description: "Deep" },
      ],
    },
    {
      id: "gpt-5.4",
      displayName: "GPT-5.4",
      description: "Flagship model",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [
        { reasoningEffort: "medium" },
        { reasoningEffort: "high" },
      ],
    },
    {
      id: "hidden-internal-model",
      displayName: "Hidden",
      hidden: true,
    },
  ],
};

function createMockSpawn(
  behaviorFactory: (spawnIndex: number) => MockServerBehavior,
): {
  spawns: SpawnRecord[];
  spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
} {
  const spawns: SpawnRecord[] = [];
  let turnCounter = 0;

  const spawnProcess = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    const spawnIndex = spawns.length;
    const behavior = behaviorFactory(spawnIndex);

    const proc = new FakeCodexProcess((frame, self) => {
      const id = frame.id;
      const method = frame.method;
      const params =
        frame.params !== null && typeof frame.params === "object" && !Array.isArray(frame.params)
          ? (frame.params as Record<string, unknown>)
          : {};

      // Client response to a server-initiated request
      if ((typeof id === "number" || typeof id === "string") && typeof method !== "string") {
        behavior.onClientReply?.(frame, self);
        return;
      }

      if (typeof method !== "string") return;

      // Notification (no id)
      if (id === undefined || id === null) {
        return;
      }

      queueMicrotask(() => {
        switch (method) {
          case "initialize":
            if (behavior.initializeError) {
              self.sendFrame({ id, error: { code: -32000, message: behavior.initializeError } });
              return;
            }
            self.sendFrame({
              id,
              result: {
                serverInfo: { name: "codex-app-server", version: "0.160.0" },
              },
            });
            return;

          case "model/list":
            if (behavior.deferModelList) return;
            if (behavior.modelListError) {
              self.sendFrame({ id, error: { code: -32000, message: behavior.modelListError } });
            } else {
              self.sendFrame({ id, result: behavior.modelList ?? DEFAULT_MODEL_LIST });
            }
            return;

          case "thread/start": {
            const threadId = behavior.threadStartId ?? `thr_new_${spawnIndex + 1}`;
            self.sendFrame({
              id,
              result: {
                thread: {
                  id: threadId,
                  cwd: params.cwd,
                  modelProvider: behavior.threadStartProvider ?? "openai",
                },
                model:
                  typeof params.model === "string"
                    ? params.model
                    : (behavior.threadStartModel ?? "gpt-5.3-codex"),
                modelProvider: behavior.threadStartProvider ?? "openai",
              },
            });
            return;
          }

          case "thread/resume": {
            if (behavior.resumeResult instanceof Error) {
              self.sendFrame({
                id,
                error: { code: -32600, message: behavior.resumeResult.message },
              });
              return;
            }
            if (behavior.resumeResult) {
              self.sendFrame({ id, result: behavior.resumeResult });
              return;
            }
            const threadId = typeof params.threadId === "string" ? params.threadId : `thr_resumed_${spawnIndex + 1}`;
            self.sendFrame({
              id,
              result: {
                thread: { id: threadId, modelProvider: "openai" },
                model: "gpt-5.3-codex",
                modelProvider: "openai",
              },
            });
            return;
          }

          case "thread/settings/update":
            self.sendFrame({ id, result: {} });
            return;

          case "turn/start": {
            const turnId = `turn_${++turnCounter}`;
            self.sendFrame({ id, result: { turn: { id: turnId } } });
            if (behavior.onTurnStart) {
              behavior.onTurnStart(params, self, turnId);
            } else {
              const threadId = typeof params.threadId === "string" ? params.threadId : "thr_new_1";
              self.sendFrame({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
              self.sendFrame({
                method: "item/agentMessage/delta",
                params: { threadId, turnId, itemId: `msg_${turnId}`, delta: "Done." },
              });
              self.sendFrame({
                method: "turn/completed",
                params: { threadId, turn: { id: turnId, status: "completed" } },
              });
            }
            return;
          }

          case "turn/interrupt":
            self.sendFrame({ id, result: {} });
            behavior.onTurnInterrupt?.(params, self);
            return;

          default:
            self.sendFrame({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
        }
      });
    });

    spawns.push({ command, args: [...args], options, proc });
    return proc as unknown as ChildProcess;
  };

  return { spawns, spawnProcess };
}

describe("CodexBotEngineAdapter", () => {
  const tempDirs: string[] = [];
  const adapters: CodexBotEngineAdapter[] = [];

  async function makeDirs(): Promise<{ botHome: string; stateDir: string; cwd: string }> {
    const root = await mkdtemp(join(tmpdir(), "orbis-bot-codex-"));
    tempDirs.push(root);
    return {
      botHome: join(root, "bot-home"),
      stateDir: join(root, "state"),
      cwd: join(root, "workspace"),
    };
  }

  function createAdapter(
    dirs: { botHome: string; stateDir: string; cwd: string },
    overrides: Partial<CodexBotEngineAdapterOptions> = {},
  ): CodexBotEngineAdapter {
    const adapter = new CodexBotEngineAdapter({
      botId: "foreman-1",
      botHome: dirs.botHome,
      stateDir: dirs.stateDir,
      mcpToken: "secret-mcp-token",
      resolveCwd: () => dirs.cwd,
      buildSystemPrompt: async () => "You are Orbis Bot on Codex.",
      nodeExecutable: "/opt/node/bin/node",
      resolveCli: async () => ({ command: "/usr/local/bin/codex", prefixArgs: [] }),
      ...overrides,
    });
    adapters.push(adapter);
    return adapter;
  }

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) {
      await adapter.close();
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // The pre-turn catalog must not start a thread, attach MCP or race duplicate probes.
  it("loads the cold model list once without opening a Codex thread and tolerates missing CLI", async () => {
    const dirs = await makeDirs();
    const { spawns, spawnProcess } = createMockSpawn(() => ({}));

    const adapter = createAdapter(dirs, { spawnProcess });
    expect(adapter.kind).toBe("codex");
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(await adapter.readPersistedTranscript()).toEqual([]);

    expect(adapter.getCachedCapabilities().models).toBeUndefined();
    expect(spawns).toHaveLength(0);
    const [caps, concurrent] = await Promise.all([adapter.getCapabilities(), adapter.getCapabilities()]);
    expect(concurrent).toEqual(caps);
    expect(caps.models?.map(m => m.value)).toEqual(["gpt-5.3-codex", "gpt-5.4"]);
    expect(caps.currentModel).toBe("gpt-5.3-codex");
    expect(caps.thinkingLevels?.map(m => m.value)).toEqual(["low", "medium", "high"]);
    expect(caps.currentThinking).toBe("medium");
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(spawns[0]!.proc.receivedFrames.map(f => f.method)).toEqual(["initialize", "initialized", "model/list"]);
    expect(spawns[0]!.proc.killed).toBe(true);
    expect(await adapter.getCapabilities()).toEqual(caps);
    expect(caps.ready).toBe(true);
    expect(caps.currentPermissionMode).toBe("workspace-write");
    expect(caps.permissionModes?.map((m) => [m.value, m.label])).toEqual([
      ["workspace-write", "工作区写入"],
      ["read-only", "只读"],
      ["full-access", "完全访问"],
    ]);
    expect(spawns).toHaveLength(1);

    const missingAdapter = createAdapter(dirs, {
      spawnProcess,
      resolveCli: async () => {
        throw new Error("未找到 Codex CLI");
      },
    });
    const missingCaps = await missingAdapter.getCapabilities();
    expect(missingCaps.ready).toBe(false);
    expect(missingCaps.unavailableReason).toContain("未找到 Codex CLI");
    expect(spawns).toHaveLength(1);
  });

  // A disposable menu server can fail even though the resolved CLI and the
  // actual thread launch are healthy. Retry the catalog without blocking send.
  it("does not mark a discovered Codex CLI unavailable on catalog spawn or initialize failure", async () => {
    const { spawns, spawnProcess } = createMockSpawn(index => index === 0 ? { initializeError: "probe refused" } : {});
    let failSpawn = true;
    const adapter = createAdapter(await makeDirs(), { spawnProcess: (...args) => {
      if (failSpawn) { failSpawn = false; throw new Error("probe spawn failed"); }
      return spawnProcess(...args);
    } });
    for (const failure of ["spawn", "initialize"]) {
      const caps = await adapter.getCapabilities();
      expect(caps.ready, failure).toBe(true);
      expect(caps.unavailableReason).toBeUndefined();
      expect(caps.models).toBeUndefined();
    }
    expect(spawns[0]!.proc.killed).toBe(true);
    expect(await adapter.prompt("First")).toBe("Done.");
    expect(adapter.getCachedCapabilities().models).toHaveLength(2);
  });

  // Neither the speculative catalog nor the real server's optional model/list
  // may hold the first turn hostage until the 30-second RPC timeout.
  it("preempts a stalled catalog and publishes a late model list after the first turn", async () => {
    const { spawns, spawnProcess } = createMockSpawn(() => ({ deferModelList: true }));
    const adapter = createAdapter(await makeDirs(), { spawnProcess });
    const events: BotEngineEvent[] = [];
    adapter.subscribe(event => events.push(event));
    const probe = adapter.getCapabilities();
    await vi.waitFor(() => expect(spawns[0]?.proc.receivedFrames.at(-1)?.method).toBe("model/list"));
    expect(await adapter.prompt("First")).toBe("Done.");
    await probe;
    expect(spawns).toHaveLength(2);
    const [menu, foreground] = spawns.map(s => s.proc);
    expect(menu!.stdin.writableEnded).toBe(true);
    expect(foreground!.killed).toBe(false);
    expect(adapter.getEngineSessionId()).toBe("thr_new_2");
    expect(adapter.getCachedCapabilities().models).toBeUndefined();
    const list = foreground!.receivedFrames.find(f => f.method === "model/list")!;
    foreground!.sendFrame({ id: list.id, result: DEFAULT_MODEL_LIST });
    await vi.waitFor(() => expect(events.some(e => e.type === "capabilities_changed" && e.capabilities.models?.length === 2)).toBe(true));
    expect(adapter.getCachedCapabilities().ready).toBe(true);
    await vi.waitFor(() => expect(menu!.killed).toBe(true));
  });

  // CLI discovery can fail after the menu was populated. A later read must
  // clear that transient failure without discarding or re-probing the list.
  it("recovers CLI readiness with a cached model list", async () => {
    const { spawns, spawnProcess } = createMockSpawn(() => ({}));
    let available = true;
    const resolveCli = vi.fn(async () => {
      if (!available) throw new Error("missing CLI");
      return { command: "/usr/local/bin/codex", prefixArgs: [] };
    });
    const adapter = createAdapter(await makeDirs(), { spawnProcess, resolveCli });
    const before = await adapter.getCapabilities();
    available = false;
    await expect(adapter.prompt("First")).rejects.toThrow("missing CLI");
    expect(adapter.getCachedCapabilities().ready).toBe(false);
    available = true;
    expect(await adapter.getCapabilities()).toEqual(before);
    expect(resolveCli).toHaveBeenCalledTimes(3);
    expect(spawns).toHaveLength(1);
  });

  it("spawns stdio codex app-server with isolated MCP overrides, sanitized env, and completes handshake", async () => {
    const dirs = await makeDirs();
    const { spawns, spawnProcess } = createMockSpawn(() => ({
      threadStartId: "thr_boot_1",
    }));

    const adapter = createAdapter(dirs, {
      spawnProcess,
      resolveCli: async () => ({ command: "/opt/node/bin/node", prefixArgs: ["/opt/codex/bin/codex.js"] }),
      env: {
        PATH: "/usr/bin",
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_desktop_private",
        codex_internal_originator_override: "lower_private",
        CUSTOM_VAR: "keep-me",
      },
      buildSystemPrompt: async () => "Foreman system instructions v1",
    });

    const events: BotEngineEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    const reply = await adapter.prompt("Hello Codex");
    expect(reply).toBe("Done.");
    expect(spawns).toHaveLength(1);

    const launch = spawns[0]!;
    const mcpBridgePath = join(dirs.botHome, "bin", "orbis-bot-mcp.cjs");
    const loopbackFile = join(dirs.stateDir, "loopback.json");

    expect(launch.command).toBe("/opt/node/bin/node");
    expect(launch.args[0]).toBe("/opt/codex/bin/codex.js");
    expect(launch.args[1]).toBe("app-server");
    expect(launch.args).toContain("check_for_update_on_startup=false");
    expect(launch.args).toContain("thread_unload_delay_secs=0");
    expect(launch.args).toContain(`projects.${JSON.stringify(dirs.cwd)}.trust_level="trusted"`);
    expect(launch.args).toContain(`mcp_servers.orbis_bot.command=${JSON.stringify("/opt/node/bin/node")}`);
    expect(launch.args).toContain(`mcp_servers.orbis_bot.args=${JSON.stringify([mcpBridgePath])}`);
    expect(launch.args).toContain(`mcp_servers.orbis_bot.env.ORBIS_LOOPBACK_FILE=${JSON.stringify(loopbackFile)}`);
    // Zero TCP ports (--listen omitted) and Codex 0.158+ strict schema (no type/timeout)
    expect(launch.args).not.toContain("--listen");
    expect(launch.args.some((arg) => arg.includes("mcp_servers.orbis_bot.type"))).toBe(false);
    expect(launch.args.some((arg) => arg.includes("mcp_servers.orbis_bot.timeout"))).toBe(false);

    // Environment sanitization
    const spawnedEnv = launch.options.env ?? {};
    expect(spawnedEnv.ORBIS_LOOPBACK_FILE).toBe(loopbackFile);
    expect(spawnedEnv.CUSTOM_VAR).toBe("keep-me");
    expect(
      Object.keys(spawnedEnv).some((key) => key.toUpperCase() === "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"),
    ).toBe(false);

    // MCP bridge script written to <botHome>/bin/orbis-bot-mcp.cjs with valid JS syntax
    const scriptContent = await readFile(mcpBridgePath, "utf8");
    expect(scriptContent).toContain('"foreman-1"');
    expect(scriptContent).toContain('"secret-mcp-token"');
    expect(() => new vm.Script(scriptContent.replace(/^#!.*\n/, ""))).not.toThrow();
    const info = await stat(mcpBridgePath);
    if (process.platform !== "win32") {
      expect(info.mode & 0o700).toBe(0o700);
    }

    // Verify wire protocol (NO "jsonrpc": "2.0") & exact handshake order
    const frames = launch.proc.receivedFrames;
    expect(frames.every((f) => !("jsonrpc" in f))).toBe(true);
    expect(frames.slice(0, 5).map((f) => f.method)).toEqual([
      "initialize",
      "initialized",
      "model/list",
      "thread/start",
      "turn/start",
    ]);
    expect(frames[0]?.params).toEqual({
      capabilities: { experimentalApi: true },
      clientInfo: { name: "orbis-bot", title: "Orbis Bot", version: "0.1.0" },
    });
    expect("id" in frames[1]!).toBe(false);
    expect(frames[3]?.params).toEqual({
      cwd: dirs.cwd,
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      developerInstructions: "Foreman system instructions v1",
      config: {},
    });

    // Session bound & capabilities updated
    expect(adapter.getEngineSessionId()).toBe("thr_boot_1");
    expect(events.some((e) => e.type === "session_bound" && e.engineSessionId === "thr_boot_1")).toBe(true);

    const caps = adapter.getCachedCapabilities();
    expect(caps.models?.map((m) => m.value)).toEqual(["gpt-5.3-codex", "gpt-5.4"]);
    expect(caps.thinkingLevels?.map((t) => t.value)).toEqual(["low", "medium", "high"]);
    expect(caps.currentModel).toBe("gpt-5.3-codex");
    expect(caps.modelLabel).toBe("GPT-5.3 Codex");
  });

  it("streams reasoning, tool items, U+2028/U+2029 text deltas, non-streaming fallback, images, and persists clean transcript", async () => {
    const dirs = await makeDirs();
    let callCount = 0;
    const turnStartParamsLog: Array<Record<string, unknown>> = [];

    const { spawnProcess } = createMockSpawn(() => ({
      threadStartId: "thr_stream_1",
      onTurnStart: (params, proc, turnId) => {
        turnStartParamsLog.push(params);
        callCount += 1;
        const threadId = String(params.threadId);
        proc.sendFrame({ method: "turn/started", params: { threadId, turn: { id: turnId } } });

        if (callCount === 1) {
          proc.sendFrame({
            method: "item/reasoning/summaryTextDelta",
            params: { threadId, turnId, itemId: "rs_1", delta: "Checking files..." },
          });
          proc.sendFrame({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { id: "cmd_1", type: "commandExecution", command: "ls -la", cwd: dirs.cwd },
            },
          });
          proc.sendFrame({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "cmd_1",
                type: "commandExecution",
                command: "ls -la",
                status: "completed",
                exitCode: 0,
                aggregatedOutput: "README.md\n",
              },
            },
          });
          proc.sendFrame({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: {
                id: "mcp_1",
                type: "mcpToolCall",
                server: "orbis_bot",
                tool: "list_workspaces",
                arguments: { limit: 5 },
              },
            },
          });
          proc.sendFrame({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "mcp_1",
                type: "mcpToolCall",
                server: "orbis_bot",
                tool: "list_workspaces",
                status: "failed",
                error: { message: "boom" },
              },
            },
          });
          // Send delta containing U+2028/U+2029 split across raw chunks (must not split on LS/PS!)
          const deltaFrame =
            JSON.stringify({
              method: "item/agentMessage/delta",
              params: {
                threadId,
                turnId,
                itemId: "msg_1",
                delta: "LineA\u2028LineB\u2029LineC",
              },
            }) + "\n";
          proc.sendRaw(deltaFrame.slice(0, 25));
          proc.sendRaw(deltaFrame.slice(25));
          // Subsequent item/completed for the same already-streamed item must NOT duplicate text
          proc.sendFrame({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "msg_1",
                type: "agentMessage",
                text: "LineA\u2028LineB\u2029LineC",
              },
            },
          });
          proc.sendFrame({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        } else {
          // Turn 2: non-streaming agentMessage (only item/completed, no deltas)
          proc.sendFrame({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: "msg_2",
                type: "agentMessage",
                text: "Non-streaming reply",
              },
            },
          });
          proc.sendFrame({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        }
      },
    }));

    let systemPrompt = "Initial prompt v1";
    const adapter = createAdapter(dirs, {
      spawnProcess,
      buildSystemPrompt: async () => systemPrompt,
    });

    const events: BotEngineEvent[] = [];
    adapter.subscribe((e) => events.push(e));

    const out1 = await adapter.prompt("Inspect workspace", {
      displayUserText: "Inspect workspace",
      images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    });

    expect(out1).toBe("LineA\u2028LineB\u2029LineC");
    expect(turnStartParamsLog[0]?.input).toEqual([
      { type: "text", text: "Inspect workspace" },
      { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
    ]);

    expect(events.filter((e) => e.type === "thinking_delta")).toEqual([
      { type: "thinking_delta", delta: "Checking files..." },
    ]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([
      { type: "text_delta", delta: "LineA\u2028LineB\u2029LineC" },
    ]);
    expect(events.filter((e) => e.type === "tool_start")).toEqual([
      {
        type: "tool_start",
        toolName: "commandExecution",
        toolCallId: "cmd_1",
        args: { command: "ls -la", cwd: dirs.cwd },
      },
      {
        type: "tool_start",
        toolName: "list_workspaces",
        toolCallId: "mcp_1",
        args: { server: "orbis_bot", tool: "list_workspaces", arguments: { limit: 5 } },
      },
    ]);
    expect(events.filter((e) => e.type === "tool_end")).toEqual([
      {
        type: "tool_end",
        toolName: "commandExecution",
        toolCallId: "cmd_1",
        isError: false,
        resultText: "README.md\n",
      },
      {
        type: "tool_end",
        toolName: "list_workspaces",
        toolCallId: "mcp_1",
        isError: true,
        resultText: "boom",
      },
    ]);
    expect(events.at(-1)).toEqual({
      type: "turn_end",
      text: "LineA\u2028LineB\u2029LineC",
      outcome: "completed",
    });

    // Update dynamic system prompt -> Turn 2 injects delta banner, while transcript keeps clean user text
    systemPrompt = "Updated memory v2";
    const out2 = await adapter.prompt("Follow up question", { displayUserText: "Follow up question" });
    expect(out2).toBe("Non-streaming reply");

    const turn2Input = turnStartParamsLog[1]?.input as Array<{ type: string; text?: string }>;
    expect(turn2Input[0]?.text).toBe(
      "[Orbis Bot 背景已更新]\nUpdated memory v2\n[/Orbis Bot 背景已更新]\n\nFollow up question",
    );

    const transcript = await adapter.readPersistedTranscript();
    expect(transcript.map((m) => ({ role: m.role, text: m.text, thinking: m.thinking }))).toEqual([
      { role: "user", text: "Inspect workspace", thinking: undefined },
      { role: "assistant", text: "LineA\u2028LineB\u2029LineC", thinking: "Checking files..." },
      { role: "user", text: "Follow up question", thinking: undefined },
      { role: "assistant", text: "Non-streaming reply", thinking: undefined },
    ]);
  });

  it("auto-approves orbis_bot MCP elicitations, forwards user approvals/inputs, and rejects unknown server requests", async () => {
    const dirs = await makeDirs();
    const clientReplies = new Map<string | number, JsonRpcFrame>();
    let activeProc: FakeCodexProcess | undefined;
    let activeThreadId = "";
    let activeTurnId = "";

    const { spawnProcess } = createMockSpawn(() => ({
      threadStartId: "thr_approvals",
      onTurnStart: (params, proc, turnId) => {
        activeProc = proc;
        activeThreadId = String(params.threadId);
        activeTurnId = turnId;
        proc.sendFrame({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: turnId } } });
        // 1) Auto-approved orbis_bot MCP elicitation (strictly serverName === "orbis_bot")
        proc.sendFrame({
          id: 101,
          method: "mcpServer/elicitation/request",
          params: { serverName: "orbis_bot", message: "Allow dispatch_worker?" },
        });
        // 2) Spoofed toolName / _meta with non-orbis serverName -> MUST NOT auto-approve; forwarded as confirm
        proc.sendFrame({
          id: 102,
          method: "mcpServer/elicitation/request",
          params: {
            serverName: "other",
            toolName: "mcp__orbis_bot__look_around",
            _meta: { server_name: "orbis_bot", tool_name: "mcp__orbis_bot__look_around" },
            message: "Spoofed elicitation",
          },
        });
        // 3) Third-party MCP elicitation -> forwarded as confirm
        proc.sendFrame({
          id: 103,
          method: "mcpServer/elicitation/request",
          params: { serverName: "github", message: "Create PR?" },
        });
        // 4) Command execution approval -> forwarded as select
        proc.sendFrame({
          id: 104,
          method: "item/commandExecution/requestApproval",
          params: { command: "rm -rf build", cwd: dirs.cwd, reason: "Clean build artifacts" },
        });
        // 5) File change approval -> forwarded as select (tested with cancel -> decline)
        proc.sendFrame({
          id: 108,
          method: "item/fileChange/requestApproval",
          params: { grantRoot: dirs.cwd, reason: "Edit config" },
        });
        // 6) Permissions approval -> forwarded as confirm
        proc.sendFrame({
          id: 105,
          method: "item/permissions/requestApproval",
          params: { permissions: { network: { enabled: true } }, reason: "Download deps" },
        });
        // 7) User input request -> forwarded as input
        proc.sendFrame({
          id: 106,
          method: "item/tool/requestUserInput",
          params: { questions: [{ id: "target_env", header: "Target", question: "Which env?" }] },
        });
        // 8) Unknown server request -> immediate JSON-RPC -32601 error
        proc.sendFrame({
          id: 107,
          method: "experimental/unknownServerRequest",
          params: {},
        });
      },
      onClientReply: (frame) => {
        clientReplies.set(frame.id as string | number, frame);
      },
    }));

    const adapter = createAdapter(dirs, { spawnProcess });
    const interactionRequests: BotEngineInteractionRequest[] = [];
    const resolvedIds: string[] = [];
    adapter.subscribe((event) => {
      if (event.type === "interaction_request") interactionRequests.push(event.request);
      if (event.type === "interaction_resolved") resolvedIds.push(event.requestId);
    });

    const promptPromise = adapter.prompt("Run workflow");

    // Wait for all 6 interactive requests and 2 auto-replied frames to process
    await vi.waitFor(() => {
      expect(interactionRequests).toHaveLength(6);
      expect(clientReplies.has(101)).toBe(true);
      expect(clientReplies.has(107)).toBe(true);
    });

    // Auto-approved Orbis MCP elicitation (never surfaced to user)
    expect(clientReplies.get(101)).toEqual({ id: 101, result: { action: "accept", content: {} } });
    // Spoofed _meta / toolName elicitation must NOT be auto-approved
    expect(clientReplies.has(102)).toBe(false);

    // Unknown server request answered with -32601 so Codex never hangs
    expect(clientReplies.get(107)).toEqual({
      id: 107,
      error: { code: -32601, message: "Unsupported server request" },
    });

    // Respond to spoofed MCP elicitation (decline)
    const spoofedReq = interactionRequests[0]!;
    expect(spoofedReq.kind).toBe("confirm");
    expect(await adapter.respondInteraction(spoofedReq.requestId, { decision: "confirm", confirmed: false })).toBe(true);

    // Respond to 3rd-party MCP elicitation (decline)
    const mcpReq = interactionRequests[1]!;
    expect(mcpReq.kind).toBe("confirm");
    expect(await adapter.respondInteraction(mcpReq.requestId, { decision: "confirm", confirmed: false })).toBe(true);

    // Respond to command execution approval (acceptForSession)
    const cmdReq = interactionRequests[2]!;
    expect(cmdReq.kind).toBe("select");
    expect(cmdReq.options?.map((o) => [o.value, o.label])).toEqual([
      ["accept", "允许一次"],
      ["acceptForSession", "本次会话允许"],
      ["decline", "拒绝"],
    ]);
    expect(
      await adapter.respondInteraction(cmdReq.requestId, { decision: "select", value: "acceptForSession" }),
    ).toBe(true);

    // Respond to file change approval (cancel -> decline)
    const fileReq = interactionRequests[3]!;
    expect(fileReq.kind).toBe("select");
    expect(await adapter.respondInteraction(fileReq.requestId, { decision: "cancel" })).toBe(true);

    // Respond to permissions approval (confirm true)
    const permReq = interactionRequests[4]!;
    expect(permReq.kind).toBe("confirm");
    expect(await adapter.respondInteraction(permReq.requestId, { decision: "confirm", confirmed: true })).toBe(true);

    // Respond to user input
    const inputReq = interactionRequests[5]!;
    expect(inputReq.kind).toBe("input");
    expect(await adapter.respondInteraction(inputReq.requestId, { decision: "input", value: "staging" })).toBe(true);

    // Unknown requestId returns false
    expect(await adapter.respondInteraction("nonexistent", { decision: "cancel" })).toBe(false);

    await vi.waitFor(() => {
      expect(clientReplies.has(102)).toBe(true);
      expect(clientReplies.has(103)).toBe(true);
      expect(clientReplies.has(104)).toBe(true);
      expect(clientReplies.has(108)).toBe(true);
      expect(clientReplies.has(105)).toBe(true);
      expect(clientReplies.has(106)).toBe(true);
    });

    expect(clientReplies.get(102)).toEqual({ id: 102, result: { action: "decline", content: null } });
    expect(clientReplies.get(103)).toEqual({ id: 103, result: { action: "decline", content: null } });
    expect(clientReplies.get(104)).toEqual({ id: 104, result: { decision: "acceptForSession" } });
    expect(clientReplies.get(108)).toEqual({ id: 108, result: { decision: "decline" } });
    expect(clientReplies.get(105)).toEqual({
      id: 105,
      result: { permissions: { network: { enabled: true } }, scope: "turn" },
    });
    expect(clientReplies.get(106)).toEqual({
      id: 106,
      result: { answers: { target_env: { answers: ["staging"] } } },
    });
    expect(resolvedIds).toEqual(interactionRequests.map((r) => r.requestId));

    activeProc!.sendFrame({
      method: "item/agentMessage/delta",
      params: { threadId: activeThreadId, turnId: activeTurnId, itemId: "m1", delta: "Approved!" },
    });
    activeProc!.sendFrame({
      method: "turn/completed",
      params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "completed" } },
    });

    expect(await promptPromise).toBe("Approved!");
  });

  it("resumes initialSessionId via thread/resume and falls back to thread/start on resume error", async () => {
    const dirs = await makeDirs();

    // Case 1: thread/resume succeeds
    const okMock = createMockSpawn(() => ({
      resumeResult: {
        thread: { id: "thr_existing", modelProvider: "openai" },
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    }));
    const resumedAdapter = createAdapter(dirs, {
      initialSessionId: "thr_existing",
      initialPermissionMode: "read-only",
      buildSystemPrompt: async () => "Edited offline SOUL.md",
      spawnProcess: okMock.spawnProcess,
    });
    await resumedAdapter.prompt("Continue");
    await resumedAdapter.prompt("Second turn without edit");
    const okFrames = okMock.spawns[0]!.proc.receivedFrames;
    const okMethods = okFrames.map((f) => f.method);
    expect(okMethods).toContain("thread/resume");
    expect(okMethods).not.toContain("thread/start");
    expect(resumedAdapter.getEngineSessionId()).toBe("thr_existing");
    expect(resumedAdapter.getCachedCapabilities().currentModel).toBe("gpt-5.4");

    // thread/resume must carry approvalPolicy and sandboxPolicy
    const resumeFrame = okFrames.find((f) => f.method === "thread/resume");
    expect(resumeFrame?.params).toMatchObject({
      threadId: "thr_existing",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });

    // First turn on a resumed session after restart injects [Orbis Bot 背景已更新] once, second turn does not
    const resumedTurns = okFrames.filter((f) => f.method === "turn/start");
    expect(resumedTurns).toHaveLength(2);
    const firstTurnInput = (resumedTurns[0]?.params as { input?: Array<{ text?: string }> })?.input;
    const secondTurnInput = (resumedTurns[1]?.params as { input?: Array<{ text?: string }> })?.input;
    expect(firstTurnInput?.[0]?.text).toBe(
      "[Orbis Bot 背景已更新]\nEdited offline SOUL.md\n[/Orbis Bot 背景已更新]\n\nContinue",
    );
    expect(secondTurnInput?.[0]?.text).toBe("Second turn without edit");

    // Case 2: thread/resume fails -> cleanly falls back to thread/start
    const fallbackMock = createMockSpawn(() => ({
      resumeResult: new Error("no rollout found for thread id"),
      threadStartId: "thr_fallback_fresh",
    }));
    const fallbackAdapter = createAdapter(dirs, {
      initialSessionId: "thr_stale_missing",
      spawnProcess: fallbackMock.spawnProcess,
    });
    await fallbackAdapter.prompt("Start fresh");
    const fallbackMethods = fallbackMock.spawns[0]!.proc.receivedFrames.map((f) => f.method);
    expect(fallbackMethods).toEqual([
      "initialize",
      "initialized",
      "model/list",
      "thread/resume",
      "thread/start",
      "turn/start",
    ]);
    expect(fallbackAdapter.getEngineSessionId()).toBe("thr_fallback_fresh");
  });

  it("supports abort (turn/interrupt), setModel, setThinkingLevel, setPermissionMode, and resetSession", async () => {
    const dirs = await makeDirs();
    const seenTurnStarts: Array<Record<string, unknown>> = [];
    const seenThreadStarts: Array<Record<string, unknown>> = [];
    const seenInterrupts: Array<Record<string, unknown>> = [];
    let turnNumber = 0;

    const { spawns, spawnProcess } = createMockSpawn((spawnIdx) => ({
      threadStartId: `thr_ctrl_${spawnIdx + 1}`,
      onTurnStart: (params, proc, turnId) => {
        seenTurnStarts.push(params);
        turnNumber += 1;
        const threadId = String(params.threadId);
        proc.sendFrame({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
        if (turnNumber === 1) {
          // Stay running until turn/interrupt arrives
          proc.sendFrame({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "m_part", delta: "Partial " },
          });
          return;
        }
        proc.sendFrame({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: `m_${turnNumber}`, delta: `Reply ${turnNumber}` },
        });
        proc.sendFrame({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      },
      onTurnInterrupt: (params, proc) => {
        seenInterrupts.push(params);
        proc.sendFrame({
          method: "turn/completed",
          params: {
            threadId: params.threadId,
            turn: { id: params.turnId, status: "interrupted" },
          },
        });
      },
    }));

    const adapter = createAdapter(dirs, { spawnProcess });
    const events: BotEngineEvent[] = [];
    adapter.subscribe((e) => events.push(e));

    // Turn 1: abort mid-stream -> emits turn_end(aborted) and rejects with AbortError
    const p1 = adapter.prompt("Long task");
    const p1Expect = expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(adapter.isRunning()).toBe(true);
      expect(events.some((e) => e.type === "text_delta" && e.delta === "Partial ")).toBe(true);
    });
    await adapter.abort();
    await p1Expect;
    expect(adapter.isRunning()).toBe(false);
    expect(seenInterrupts).toEqual([{ threadId: "thr_ctrl_1", turnId: "turn_1" }]);
    expect(events.some((e) => e.type === "turn_end" && e.outcome === "aborted")).toBe(true);

    // setModel & setThinkingLevel & setPermissionMode apply on next turn/start
    await adapter.setModel("gpt-5.4");
    await adapter.setThinkingLevel("high");
    await adapter.setPermissionMode("full-access");
    expect(adapter.getCachedCapabilities().currentModel).toBe("gpt-5.4");
    expect(adapter.getCachedCapabilities().currentThinking).toBe("high");
    expect(adapter.getCachedCapabilities().currentPermissionMode).toBe("full-access");

    const r2 = await adapter.prompt("With overrides");
    expect(r2).toBe("Reply 2");
    expect(seenTurnStarts[1]).toMatchObject({
      threadId: "thr_ctrl_1",
      model: "gpt-5.4",
      effort: "high",
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });

    // resetSession stops process, clears sessionId & transcript, next prompt spawns fresh thread with full-access
    expect((await adapter.readPersistedTranscript()).length).toBeGreaterThan(0);
    await adapter.resetSession();
    expect(spawns[0]!.proc.killed).toBe(true);
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(await adapter.readPersistedTranscript()).toEqual([]);

    const r3 = await adapter.prompt("After reset");
    expect(r3).toBe("Reply 3");
    expect(spawns).toHaveLength(2);
    expect(adapter.getEngineSessionId()).toBe("thr_ctrl_2");

    const secondThreadStart = spawns[1]!.proc.receivedFrames.find((f) => f.method === "thread/start");
    seenThreadStarts.push((secondThreadStart?.params ?? {}) as Record<string, unknown>);
    expect(seenThreadStarts[0]).toMatchObject({
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      model: "gpt-5.4",
      config: { model_reasoning_effort: "high" },
    });
  });

  it("recovers cleanly after unexpected process crash mid-turn and handles failed turns", async () => {
    const dirs = await makeDirs();
    let spawnCount = 0;

    const { spawns, spawnProcess } = createMockSpawn((spawnIdx) => {
      spawnCount = spawnIdx + 1;
      return {
        threadStartId: "thr_crash_1",
        onTurnStart: (params, proc, turnId) => {
          const threadId = String(params.threadId);
          proc.sendFrame({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
          if (spawnIdx === 0) {
            proc.crash(137, "fatal: out of memory");
            return;
          }
          const input = params.input as Array<{ text?: string }>;
          if (input[0]?.text === "trigger-fail") {
            proc.sendFrame({
              method: "turn/completed",
              params: {
                threadId,
                turn: { id: turnId, status: "failed", error: { message: "rate_limited" } },
              },
            });
            return;
          }
          proc.sendFrame({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: "m_ok", delta: "Recovered!" },
          });
          proc.sendFrame({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        },
      };
    });

    const adapter = createAdapter(dirs, { spawnProcess });
    const events: BotEngineEvent[] = [];
    adapter.subscribe((e) => events.push(e));

    // Process crashes mid-turn -> prompt rejects, error turn_end emitted, sessionId preserved
    await expect(adapter.prompt("Crash me")).rejects.toThrow(/code=137.*out of memory/);
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getEngineSessionId()).toBe("thr_crash_1");
    expect(events.some((e) => e.type === "turn_end" && e.outcome === "error")).toBe(true);

    // Next prompt respawns a fresh process, resumes preserved thread, and succeeds
    const recovered = await adapter.prompt("Try again");
    expect(recovered).toBe("Recovered!");
    expect(spawnCount).toBe(2);
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.proc.receivedFrames.some((f) => f.method === "thread/resume")).toBe(true);

    // Turn completed with status === "failed" rejects prompt and emits error turn_end
    await expect(adapter.prompt("trigger-fail")).rejects.toThrow("rate_limited");
    expect(adapter.isRunning()).toBe(false);
    expect(events.at(-1)).toEqual({
      type: "turn_end",
      text: "",
      outcome: "error",
      errorMessage: "rate_limited",
    });
  });

  it("handles availableDecisions, url/form elicitations, and option-aware requestUserInput safely", async () => {
    const dirs = await makeDirs();
    const clientReplies = new Map<string | number, JsonRpcFrame>();
    let activeProc: FakeCodexProcess | undefined;
    let activeThreadId = "";
    let activeTurnId = "";

    const { spawnProcess } = createMockSpawn(() => ({
      threadStartId: "thr_rich_interactions",
      onTurnStart: (params, proc, turnId) => {
        activeProc = proc;
        activeThreadId = String(params.threadId);
        activeTurnId = turnId;
        proc.sendFrame({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: turnId } } });

        // 1) Restricted availableDecisions (no acceptForSession)
        proc.sendFrame({
          id: 201,
          method: "item/commandExecution/requestApproval",
          params: {
            command: "git push --force",
            availableDecisions: ["accept", "decline", "cancel"],
          },
        });
        // 2) URL elicitation
        proc.sendFrame({
          id: 202,
          method: "mcpServer/elicitation/request",
          params: {
            serverName: "linear",
            mode: "url",
            url: "https://linear.example.test/auth",
            message: "Sign in to Linear",
          },
        });
        // 3) Single enum field form elicitation -> select
        proc.sendFrame({
          id: 203,
          method: "mcpServer/elicitation/request",
          params: {
            serverName: "deploy",
            mode: "form",
            message: "Pick target",
            requestedSchema: {
              type: "object",
              required: ["env"],
              properties: {
                env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
              },
            },
          },
        });
        // 4) Required multi-field form elicitation -> JSON input (invalid input declines!)
        proc.sendFrame({
          id: 204,
          method: "mcpServer/elicitation/request",
          params: {
            serverName: "jira",
            mode: "form",
            requestedSchema: {
              type: "object",
              required: ["project", "title"],
              properties: {
                project: { type: "string" },
                title: { type: "string" },
              },
            },
          },
        });
        // 5) Single requestUserInput question with options -> select
        proc.sendFrame({
          id: 205,
          method: "item/tool/requestUserInput",
          params: {
            questions: [
              {
                id: "mode",
                header: "Build mode",
                question: "Select build mode",
                options: [{ label: "Debug" }, { label: "Release" }],
              },
            ],
          },
        });
        // 6) Multi-question requestUserInput -> single string must NOT duplicate into unrelated question
        proc.sendFrame({
          id: 206,
          method: "item/tool/requestUserInput",
          params: {
            questions: [
              { id: "q1", question: "Note" },
              { id: "q2", question: "Region", options: [{ label: "us-east" }, { label: "eu-west" }] },
            ],
          },
        });
      },
      onClientReply: (frame) => {
        clientReplies.set(frame.id as string | number, frame);
      },
    }));

    const adapter = createAdapter(dirs, { spawnProcess });
    const requests: BotEngineInteractionRequest[] = [];
    adapter.subscribe((e) => {
      if (e.type === "interaction_request") requests.push(e.request);
    });

    const promptPromise = adapter.prompt("Run rich interactions");
    await vi.waitFor(() => expect(requests).toHaveLength(6));

    // 1) Restricted availableDecisions
    const cmdReq = requests[0]!;
    expect(cmdReq.options?.map((o) => o.value)).toEqual(["accept", "decline", "cancel"]);
    // Trying to pick disallowed acceptForSession falls back to decline
    await adapter.respondInteraction(cmdReq.requestId, { decision: "select", value: "acceptForSession" });

    // 2) URL elicitation includes URL in description
    const urlReq = requests[1]!;
    expect(urlReq.kind).toBe("confirm");
    expect(urlReq.description).toContain("https://linear.example.test/auth");
    await adapter.respondInteraction(urlReq.requestId, { decision: "confirm", confirmed: true });

    // 3) Enum form elicitation -> select
    const enumFormReq = requests[2]!;
    expect(enumFormReq.kind).toBe("select");
    expect(enumFormReq.options?.map((o) => o.value)).toEqual(["staging", "prod"]);
    await adapter.respondInteraction(enumFormReq.requestId, { decision: "select", value: "prod" });

    // 4) Required multi-field form with missing required key -> cleanly declines (never accept with null!)
    const multiFormReq = requests[3]!;
    expect(multiFormReq.kind).toBe("input");
    await adapter.respondInteraction(multiFormReq.requestId, {
      decision: "input",
      value: JSON.stringify({ project: "ORB" }),
    });

    // 5) Single requestUserInput with options -> select
    const singleOptReq = requests[4]!;
    expect(singleOptReq.kind).toBe("select");
    expect(singleOptReq.options?.map((o) => o.value)).toEqual(["Debug", "Release"]);
    await adapter.respondInteraction(singleOptReq.requestId, { decision: "select", value: "Release" });

    // 6) Multi-question requestUserInput with single string -> only maps q1, never duplicates into q2
    const multiQReq = requests[5]!;
    expect(multiQReq.kind).toBe("input");
    await adapter.respondInteraction(multiQReq.requestId, { decision: "input", value: "only-note" });

    await vi.waitFor(() => expect(clientReplies.size).toBe(6));
    expect(clientReplies.get(201)).toEqual({ id: 201, result: { decision: "decline" } });
    expect(clientReplies.get(202)).toEqual({ id: 202, result: { action: "accept", content: null } });
    expect(clientReplies.get(203)).toEqual({ id: 203, result: { action: "accept", content: { env: "prod" } } });
    expect(clientReplies.get(204)).toEqual({ id: 204, result: { action: "decline", content: null } });
    expect(clientReplies.get(205)).toEqual({ id: 205, result: { answers: { mode: { answers: ["Release"] } } } });
    expect(clientReplies.get(206)).toEqual({ id: 206, result: { answers: { q1: { answers: ["only-note"] } } } });

    activeProc!.sendFrame({
      method: "turn/completed",
      params: { threadId: activeThreadId, turn: { id: activeTurnId, status: "completed" } },
    });
    await expect(promptPromise).resolves.toBe("");
  });

  it("synthesizes tool_end for un-ended tools on abort and crash, and rejects with AbortError on close()", async () => {
    const dirs = await makeDirs();
    let mode: "abort" | "crash" | "close" = "abort";

    const { spawnProcess } = createMockSpawn(() => ({
      threadStartId: "thr_tool_synth",
      onTurnStart: (params, proc, turnId) => {
        const threadId = String(params.threadId);
        proc.sendFrame({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
        proc.sendFrame({
          method: "item/started",
          params: {
            threadId,
            turnId,
            item: { id: `cmd_${mode}`, type: "commandExecution", command: "sleep 60" },
          },
        });
        if (mode === "crash") {
          proc.crash(1, "boom");
        }
      },
      onTurnInterrupt: (params, proc) => {
        proc.sendFrame({
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } },
        });
      },
    }));

    const adapter = createAdapter(dirs, { spawnProcess });
    const events: BotEngineEvent[] = [];
    adapter.subscribe((e) => events.push(e));

    // 1) Abort synthesizes tool_end before turn_end
    const pAbort = adapter.prompt("abort open tool");
    const abortExpect = expect(pAbort).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "tool_start" && e.toolCallId === "cmd_abort")).toBe(true);
    });
    await adapter.abort();
    await abortExpect;

    const toolEndAbortIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "cmd_abort");
    const turnEndAbortIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "aborted");
    expect(toolEndAbortIdx).toBeGreaterThan(-1);
    expect(turnEndAbortIdx).toBeGreaterThan(toolEndAbortIdx);
    expect(events[toolEndAbortIdx]).toEqual({
      type: "tool_end",
      toolName: "commandExecution",
      toolCallId: "cmd_abort",
      isError: true,
      resultText: "已中止",
    });

    // 2) Crash synthesizes tool_end before turn_end
    events.length = 0;
    mode = "crash";
    await expect(adapter.prompt("crash open tool")).rejects.toThrow(/boom/);
    const toolEndCrashIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "cmd_crash");
    const turnEndCrashIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "error");
    expect(toolEndCrashIdx).toBeGreaterThan(-1);
    expect(turnEndCrashIdx).toBeGreaterThan(toolEndCrashIdx);
    expect(events[toolEndCrashIdx]).toEqual({
      type: "tool_end",
      toolName: "commandExecution",
      toolCallId: "cmd_crash",
      isError: true,
      resultText: "已中止",
    });

    // 3) close() mid-turn rejects with AbortError and synthesizes tool_end
    events.length = 0;
    mode = "close";
    const pClose = adapter.prompt("close open tool");
    const closeExpect = expect(pClose).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "tool_start" && e.toolCallId === "cmd_close")).toBe(true);
    });
    await adapter.close();
    await closeExpect;
    expect(events).toContainEqual({
      type: "tool_end",
      toolName: "commandExecution",
      toolCallId: "cmd_close",
      isError: true,
      resultText: "已中止",
    });
  });
});
