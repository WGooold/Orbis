import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionConfigurationCatalog } from "@orbis/protocol";
import type { AgentCommand } from "./agent-command.js";
import type { BotEngineEvent } from "./bot-engine.js";
import { PiBotEngineAdapter } from "./bot-engine-pi.js";

interface MockSpawnRecord {
  command: string;
  args: string[];
  options: SpawnOptions;
  proc: MockPiProcess;
}

class MockPiProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly received: Record<string, unknown>[] = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  autoExitOnStdinEnd = true;
  autoExitOnKill = true;
  private stdinBuf = "";
  private handler: ((msg: Record<string, unknown>, proc: MockPiProcess) => void) | undefined;

  constructor(handler?: (msg: Record<string, unknown>, proc: MockPiProcess) => void) {
    super();
    this.handler = handler;
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.stdinBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl: number;
      while ((nl = this.stdinBuf.indexOf("\n")) >= 0) {
        const line = this.stdinBuf.slice(0, nl).replace(/\r$/, "");
        this.stdinBuf = this.stdinBuf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        this.received.push(parsed);
        this.handler?.(parsed, this);
      }
    });
    this.stdin.on("end", () => {
      if (this.autoExitOnStdinEnd && this.exitCode === null && this.signalCode === null) {
        this.exitCode = 0;
        queueMicrotask(() => {
          this.emit("exit", 0, null);
        });
      }
    });
  }

  setHandler(handler: (msg: Record<string, unknown>, proc: MockPiProcess) => void): void {
    this.handler = handler;
  }

  sendJson(payload: Record<string, unknown>, lineEnding: "\n" | "\r\n" = "\n"): void {
    this.stdout.write(`${JSON.stringify(payload)}${lineEnding}`);
  }

  crash(code = 1, stderrText?: string): void {
    if (stderrText) {
      this.stderr.write(stderrText);
    }
    queueMicrotask(() => {
      this.exitCode = code;
      this.emit("exit", code, null);
    });
  }

  kill = vi.fn((signal?: NodeJS.Signals | number): boolean => {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.autoExitOnKill && this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      queueMicrotask(() => {
        this.emit("exit", null, this.signalCode);
      });
    }
    return true;
  });

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

const DEFAULT_MODELS = [
  {
    provider: "anthropic",
    id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    reasoning: true,
    thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
  },
  {
    provider: "openai",
    id: "gpt-5/mini",
    name: "GPT-5 Mini",
    reasoning: true,
  },
];

function respondHandshake(
  msg: Record<string, unknown>,
  proc: MockPiProcess,
  overrides?: {
    sessionId?: string;
    model?: Record<string, unknown>;
    thinkingLevel?: string;
    models?: Record<string, unknown>[];
  },
): boolean {
  if (msg.type === "get_state") {
    proc.sendJson({
      id: msg.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: overrides?.sessionId ?? "pi-sess-1",
        model: overrides?.model ?? DEFAULT_MODELS[0],
        thinkingLevel: overrides?.thinkingLevel ?? "medium",
        isStreaming: false,
      },
    });
    return true;
  }
  if (msg.type === "get_available_models") {
    proc.sendJson({
      id: msg.id,
      type: "response",
      command: "get_available_models",
      success: true,
      data: {
        models: overrides?.models ?? DEFAULT_MODELS,
      },
    });
    return true;
  }
  return false;
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("PiBotEngineAdapter", () => {
  it("lazy-boots without spawning on construct, readPersistedTranscript, or pre-spawn getCapabilities", async () => {
    const root = await makeTempDir("orbis-pi-lazy-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    const spawnProcess = vi.fn((): ChildProcess => {
      throw new Error("unexpected spawn during lazy boot");
    });
    const resolveCli = vi.fn(async (): Promise<AgentCommand> => ({ command: "/usr/local/bin/pi", prefixArgs: [] }));
    const catalog: SessionConfigurationCatalog = {
      binding: "hash-1",
      defaults: { model: "anthropic/claude-sonnet-4", thinking: "medium" },
      models: [
        {
          value: "anthropic/claude-sonnet-4",
          label: "Claude Sonnet 4 (anthropic)",
          thinking: [
            { value: "low", label: "low" },
            { value: "medium", label: "medium" },
            { value: "high", label: "high" },
          ],
        },
      ],
      permissions: [],
    };
    const probeCatalog = vi.fn(async () => catalog);

    const adapter = new PiBotEngineAdapter({
      botId: "bot-1",
      botHome,
      stateDir,
      mcpToken: "tok-1",
      resolveCwd: () => root,
      resolveCli,
      spawnProcess,
      probeCatalog,
    });

    expect(adapter.kind).toBe("pi");
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(spawnProcess).not.toHaveBeenCalled();

    expect(await adapter.readPersistedTranscript()).toEqual([]);
    expect(spawnProcess).not.toHaveBeenCalled();

    const cap1 = await adapter.getCapabilities();
    expect(cap1.ready).toBe(true);
    expect(cap1.currentModel).toBe("anthropic/claude-sonnet-4");
    expect(cap1.currentThinking).toBe("medium");
    expect(cap1.models).toEqual([
      { value: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4 (anthropic)" },
    ]);
    expect(cap1.thinkingLevels?.map((t) => t.value)).toEqual(["low", "medium", "high"]);
    expect(probeCatalog).toHaveBeenCalledTimes(1);
    expect(spawnProcess).not.toHaveBeenCalled();

    // Cached briefly without re-probing.
    const cap2 = await adapter.getCapabilities();
    expect(cap2.ready).toBe(true);
    expect(probeCatalog).toHaveBeenCalledTimes(1);
    expect(spawnProcess).not.toHaveBeenCalled();

    await adapter.close();

    // Missing Pi CLI degrades gracefully without throwing.
    const missingAdapter = new PiBotEngineAdapter({
      botId: "bot-missing",
      botHome,
      stateDir,
      mcpToken: "tok-2",
      resolveCwd: () => root,
      resolveCli: async () => {
        throw new Error("未找到 Pi 启动入口");
      },
      spawnProcess,
    });
    const unavailable = await missingAdapter.getCapabilities();
    expect(unavailable.ready).toBe(false);
    expect(unavailable.unavailableReason).toContain("未找到 Pi 启动入口");
    expect(spawnProcess).not.toHaveBeenCalled();
    await missingAdapter.close();
  });

  it("writes the foreman extension script, isolates session-dir, passes exact RPC flags & env, and filters unsafe session IDs", async () => {
    const root = await makeTempDir("orbis-pi-spawn-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    const spawns: MockSpawnRecord[] = [];

    const spawnProcess = vi.fn((command: string, args: string[], options: SpawnOptions): ChildProcess => {
      const proc = new MockPiProcess((msg, p) => {
        if (respondHandshake(msg, p, { sessionId: "pi-sess-resume.1" })) return;
        if (msg.type === "prompt") {
          p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
          p.sendJson({ type: "agent_start" });
          p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
          p.sendJson({ type: "agent_settled", aborted: false });
        }
      });
      spawns.push({ command, args, options, proc });
      return proc.asChildProcess();
    });

    const adapter = new PiBotEngineAdapter({
      botId: "bot-main",
      botHome,
      stateDir,
      mcpToken: "secret-mcp-token",
      resolveCwd: () => root,
      initialSessionId: "pi-sess-resume.1",
      initialModel: "openrouter/anthropic/claude-sonnet-4",
      initialThinking: "high",
      env: { PATH: "/usr/bin", USER_PI_OAUTH: "preserved-value" },
      resolveCli: async () => ({ command: "/usr/local/bin/node", prefixArgs: ["/opt/pi/cli.js"] }),
      spawnProcess,
    });

    const reply = await adapter.prompt("status?");
    expect(reply).toBe("ok");
    expect(spawns).toHaveLength(1);

    const record = spawns[0]!;
    const extPath = join(botHome, "bin", "orbis-bot-pi-ext.mjs");
    const sessionsDir = join(botHome, "engine-sessions", "pi");

    expect(record.command).toBe("/usr/local/bin/node");
    // prefixArgs must appear exactly once, not duplicated by agentInvocation.
    expect(record.args.filter((arg) => arg === "/opt/pi/cli.js")).toHaveLength(1);
    expect(record.args).toEqual([
      "/opt/pi/cli.js",
      "--mode",
      "rpc",
      "--session-dir",
      sessionsDir,
      "--approve",
      "-e",
      extPath,
      "--session-id",
      "pi-sess-resume.1",
      "--model",
      "openrouter/anthropic/claude-sonnet-4",
      "--thinking",
      "high",
    ]);

    expect(record.options.cwd).toBe(root);
    expect(record.options.windowsHide).toBe(true);
    expect(record.options.detached).toBe(process.platform !== "win32");
    expect(record.options.env).toMatchObject({
      USER_PI_OAUTH: "preserved-value",
      PI_SKIP_VERSION_CHECK: "1",
      ORBIS_BOT_FOREMAN: "1",
      ORBIS_LOOPBACK_FILE: join(stateDir, "loopback.json"),
    });

    const extContent = await readFile(extPath, "utf8");
    expect(extContent).toContain('"bot-main"');
    expect(extContent).toContain('"secret-mcp-token"');
    expect(extContent).toContain(JSON.stringify(stateDir));
    if (process.platform !== "win32") {
      const extStat = await stat(extPath);
      expect(extStat.mode & 0o777).toBe(0o600);
    }
    const sessionsStat = await stat(sessionsDir);
    expect(sessionsStat.isDirectory()).toBe(true);

    await adapter.close();

    // Unsafe initialSessionId must never be passed as --session-id.
    const unsafeSpawns: MockSpawnRecord[] = [];
    const unsafeAdapter = new PiBotEngineAdapter({
      botId: "bot-unsafe",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      initialSessionId: "../escape",
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: (command, args, options) => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "clean-id" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            p.sendJson({ type: "agent_settled", aborted: false });
          }
        });
        unsafeSpawns.push({ command, args, options, proc });
        return proc.asChildProcess();
      },
    });
    expect(unsafeAdapter.getEngineSessionId()).toBeNull();
    await unsafeAdapter.prompt("hi");
    expect(unsafeSpawns[0]!.args).not.toContain("--session-id");
    await unsafeAdapter.close();
  });

  it("streams text/thinking deltas, tools, multi-turn boundaries, strict LF JSONL framing, and settles on agent_settled", async () => {
    const root = await makeTempDir("orbis-pi-stream-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    let runningMidTurn = false;

    const adapter = new PiBotEngineAdapter({
      botId: "bot-stream",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-stream" })) return;
          if (msg.type === "prompt") {
            runningMidTurn = adapter.isRunning();
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            // Emit non-JSON noise line to confirm graceful skipping.
            p.stdout.write("Pi RPC ready\n");
            p.sendJson({ type: "agent_start" });
            p.sendJson({ type: "turn_start" });
            // U+2028 inside JSON string must NOT split the record.
            p.sendJson({
              type: "message_update",
              assistantMessageEvent: { type: "thinking_delta", delta: "line1\u2028line2" },
            });
            p.sendJson({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "Checking workers..." },
            });
            p.sendJson({
              type: "tool_execution_start",
              toolCallId: "tc-1",
              toolName: "look_around",
              args: { includeIdle: true },
            });
            p.sendJson({
              type: "tool_execution_end",
              toolCallId: "tc-1",
              toolName: "look_around",
              isError: false,
              result: { content: [{ type: "text", text: "1 worker active" }] },
            });
            p.sendJson({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });

            // Second LLM turn inside the same prompt run, split mid-UTF-8 char across chunks with CRLF.
            p.sendJson({ type: "turn_start" });
            const chunkedLine =
              JSON.stringify({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "全部完成 ✅" },
              }) + "\r\n";
            const bytes = Buffer.from(chunkedLine, "utf8");
            const splitAt = bytes.indexOf(Buffer.from("全", "utf8")) + 1;
            p.stdout.write(bytes.subarray(0, splitAt));
            p.stdout.write(bytes.subarray(splitAt));

            p.sendJson({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });
            p.sendJson({ type: "agent_end", messages: [], willRetry: false });
            p.sendJson({ type: "agent_settled", aborted: false });
          }
        });
        return proc.asChildProcess();
      },
    });

    const events: BotEngineEvent[] = [];
    adapter.subscribe((ev) => events.push(ev));

    const result = await adapter.prompt("检查一下工人状态");
    expect(runningMidTurn).toBe(true);
    expect(adapter.isRunning()).toBe(false);
    expect(result).toBe("Checking workers...\n\n全部完成 ✅");
    expect(adapter.getEngineSessionId()).toBe("pi-sess-stream");

    expect(events.some((e) => e.type === "session_bound" && e.engineSessionId === "pi-sess-stream")).toBe(true);
    expect(events.some((e) => e.type === "capabilities_changed" && e.capabilities.ready === true)).toBe(true);
    expect(events.filter((e) => e.type.startsWith("turn_")).map((e) => e.type)).toEqual([
      "turn_start",
      "turn_boundary",
      "turn_end",
    ]);
    expect(events).toContainEqual({ type: "thinking_delta", delta: "line1\u2028line2" });
    expect(events).toContainEqual({
      type: "tool_start",
      toolName: "look_around",
      toolCallId: "tc-1",
      args: { includeIdle: true },
    });
    expect(events).toContainEqual({
      type: "tool_end",
      toolName: "look_around",
      toolCallId: "tc-1",
      isError: false,
      resultText: "1 worker active",
    });
    expect(events).toContainEqual({
      type: "turn_end",
      text: "Checking workers...\n\n全部完成 ✅",
      outcome: "completed",
    });

    await adapter.close();
  });

  it("persists clean displayUserText transcript and restores without spawning, while skipping background prompts", async () => {
    const root = await makeTempDir("orbis-pi-transcript-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");

    const adapter = new PiBotEngineAdapter({
      botId: "bot-tx",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-tx" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            const isBg = typeof msg.message === "string" && msg.message.includes("bg-check");
            if (!isBg) {
              p.sendJson({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "reasoning" } });
            }
            p.sendJson({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: isBg ? "bg-done" : "Clean reply" },
            });
            p.sendJson({ type: "agent_settled", aborted: false });
          }
        });
        return proc.asChildProcess();
      },
    });

    await adapter.prompt("<memory_delta>x</memory_delta>\n帮我总结一下", {
      displayUserText: "帮我总结一下",
    });
    await adapter.prompt("bg-check", { isBackground: true });
    await adapter.close();

    const spawnSpy = vi.fn((): ChildProcess => {
      throw new Error("unexpected spawn on readPersistedTranscript");
    });
    const restarted = new PiBotEngineAdapter({
      botId: "bot-tx",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      spawnProcess: spawnSpy,
    });

    const transcript = await restarted.readPersistedTranscript();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(transcript).toHaveLength(2);
    expect(transcript[0]).toMatchObject({ role: "user", text: "帮我总结一下" });
    expect(transcript[1]).toMatchObject({ role: "assistant", text: "Clean reply", thinking: "reasoning" });

    await restarted.close();
  });

  it("supports setModel and setThinkingLevel both before spawn and live over RPC", async () => {
    const root = await makeTempDir("orbis-pi-config-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    const spawns: MockSpawnRecord[] = [];
    let liveModel: Record<string, unknown> = DEFAULT_MODELS[0]!;
    let liveThinking = "low";

    const adapter = new PiBotEngineAdapter({
      botId: "bot-cfg",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: (command, args, options) => {
        const proc = new MockPiProcess((msg, p) => {
          if (msg.type === "get_state") {
            p.sendJson({
              id: msg.id,
              type: "response",
              command: "get_state",
              success: true,
              data: {
                sessionId: "pi-sess-cfg",
                model: liveModel,
                thinkingLevel: liveThinking,
                isStreaming: false,
              },
            });
            return;
          }
          if (msg.type === "get_available_models") {
            p.sendJson({
              id: msg.id,
              type: "response",
              command: "get_available_models",
              success: true,
              data: { models: DEFAULT_MODELS },
            });
            return;
          }
          if (msg.type === "set_model") {
            expect(msg.provider).toBe("openai");
            expect(msg.modelId).toBe("gpt-5/mini");
            liveModel = DEFAULT_MODELS[1]!;
            liveThinking = "medium";
            p.sendJson({ id: msg.id, type: "response", command: "set_model", success: true, data: liveModel });
            return;
          }
          if (msg.type === "get_available_thinking_levels") {
            p.sendJson({
              id: msg.id,
              type: "response",
              command: "get_available_thinking_levels",
              success: true,
              data: { levels: ["off", "low", "medium", "high", "xhigh"] },
            });
            return;
          }
          if (msg.type === "set_thinking_level") {
            liveThinking = String(msg.level);
            p.sendJson({ id: msg.id, type: "response", command: "set_thinking_level", success: true });
            return;
          }
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
            p.sendJson({ type: "agent_settled", aborted: false });
          }
        });
        spawns.push({ command, args, options, proc });
        return proc.asChildProcess();
      },
    });

    const capEvents: BotEngineEvent[] = [];
    adapter.subscribe((ev) => {
      if (ev.type === "capabilities_changed") capEvents.push(ev);
    });

    // Pre-spawn preference storage must not spawn Pi.
    await adapter.setModel("anthropic/claude-sonnet-4");
    await adapter.setThinkingLevel("low");
    expect(spawns).toHaveLength(0);
    expect(adapter.getCachedCapabilities().currentModel).toBe("anthropic/claude-sonnet-4");
    expect(adapter.getCachedCapabilities().currentThinking).toBe("low");

    await expect(adapter.setModel("invalid-no-slash")).rejects.toThrow(/provider\/modelId/);

    // First prompt boots Pi with stored preferences.
    await adapter.prompt("boot");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.args).toContain("--model");
    expect(spawns[0]!.args).toContain("anthropic/claude-sonnet-4");
    expect(spawns[0]!.args).toContain("--thinking");
    expect(spawns[0]!.args).toContain("low");

    // Live setModel splits on first slash and refreshes get_state + get_available_thinking_levels.
    await adapter.setModel("openai/gpt-5/mini");
    const capsAfterModel = adapter.getCachedCapabilities();
    expect(capsAfterModel.currentModel).toBe("openai/gpt-5/mini");
    expect(capsAfterModel.currentModelInfo).toEqual({
      provider: "openai",
      id: "gpt-5/mini",
      name: "GPT-5 Mini",
    });
    expect(capsAfterModel.thinkingLevels?.map((t) => t.value)).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);

    // Live setThinkingLevel sends RPC and emits capabilities_changed.
    await adapter.setThinkingLevel("xhigh");
    expect(adapter.getCachedCapabilities().currentThinking).toBe("xhigh");
    expect(
      spawns[0]!.proc.received.some(
        (m) => m.type === "set_thinking_level" && m.level === "xhigh",
      ),
    ).toBe(true);
    expect(capEvents.length).toBeGreaterThanOrEqual(4);

    await adapter.close();
  });

  it("bridges confirm/select/input extension_ui_request via respondInteraction and ignores non-blocking UI hints", async () => {
    const root = await makeTempDir("orbis-pi-ui-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    let currentProc: MockPiProcess | undefined;

    const adapter = new PiBotEngineAdapter({
      botId: "bot-ui",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-ui" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            // Non-blocking hints must be ignored safely without hanging or emitting interaction_request.
            p.sendJson({ type: "extension_ui_request", id: "hint-1", method: "notify", message: "Starting", notifyType: "info" });
            p.sendJson({ type: "extension_ui_request", id: "hint-2", method: "setStatus", statusKey: "k", statusText: "busy" });
            // Blocking interactive dialogs.
            p.sendJson({
              type: "extension_ui_request",
              id: "req-confirm",
              method: "confirm",
              title: "Approve deploy?",
              message: "Will push to staging.",
            });
          } else if (msg.type === "extension_ui_response") {
            if (msg.id === "req-confirm") {
              p.sendJson({
                type: "extension_ui_request",
                id: "req-select",
                method: "select",
                title: "Choose target",
                options: ["staging", "canary"],
              });
            } else if (msg.id === "req-select") {
              p.sendJson({
                type: "extension_ui_request",
                id: "req-input",
                method: "input",
                title: "Optional note",
                placeholder: "Leave blank to cancel",
              });
            } else if (msg.id === "req-input") {
              p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "deployed" } });
              p.sendJson({ type: "agent_settled", aborted: false });
            }
          }
        });
        currentProc = proc;
        return proc.asChildProcess();
      },
    });

    const interactions: BotEngineEvent[] = [];
    adapter.subscribe((ev) => {
      if (ev.type === "interaction_request" || ev.type === "interaction_resolved") {
        interactions.push(ev);
      }
      if (ev.type === "interaction_request") {
        const reqId = ev.request.requestId;
        queueMicrotask(() => {
          if (reqId === "req-confirm") {
            void adapter.respondInteraction("req-confirm", { decision: "confirm", confirmed: true });
          } else if (reqId === "req-select") {
            void adapter.respondInteraction("req-select", { decision: "select", value: "canary" });
          } else if (reqId === "req-input") {
            void adapter.respondInteraction("req-input", { decision: "cancel" });
          }
        });
      }
    });

    const out = await adapter.prompt("deploy");
    expect(out).toBe("deployed");

    const requests = interactions.filter((e) => e.type === "interaction_request");
    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual({
      type: "interaction_request",
      request: {
        requestId: "req-confirm",
        extensionId: "pi",
        kind: "confirm",
        title: "Approve deploy?",
        description: "Will push to staging.",
      },
    });
    expect(requests[1]).toEqual({
      type: "interaction_request",
      request: {
        requestId: "req-select",
        extensionId: "pi",
        kind: "select",
        title: "Choose target",
        options: [
          { value: "staging", label: "staging" },
          { value: "canary", label: "canary" },
        ],
      },
    });
    expect(requests[2]).toEqual({
      type: "interaction_request",
      request: {
        requestId: "req-input",
        extensionId: "pi",
        kind: "input",
        title: "Optional note",
        description: "Leave blank to cancel",
      },
    });

    const uiResponses = currentProc!.received.filter((m) => m.type === "extension_ui_response");
    expect(uiResponses).toEqual([
      { type: "extension_ui_response", id: "req-confirm", confirmed: true },
      { type: "extension_ui_response", id: "req-select", value: "canary" },
      { type: "extension_ui_response", id: "req-input", cancelled: true },
    ]);

    const resolvedIds = interactions
      .filter((e): e is Extract<BotEngineEvent, { type: "interaction_resolved" }> => e.type === "interaction_resolved")
      .map((e) => e.requestId);
    expect(resolvedIds).toEqual(["req-confirm", "req-select", "req-input"]);

    expect(await adapter.respondInteraction("unknown-id", { decision: "cancel" })).toBe(false);
    await adapter.close();
  });

  it("sends abort RPC cleanly and falls back to killing a stuck process after 5s", async () => {
    const root = await makeTempDir("orbis-pi-abort-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");

    // Case 1: graceful abort via RPC + agent_settled { aborted: true }.
    let proc1: MockPiProcess | undefined;
    let promptAccepted!: () => void;
    const promptAcceptedPromise = new Promise<void>((r) => {
      promptAccepted = r;
    });

    const adapter1 = new PiBotEngineAdapter({
      botId: "bot-abort-1",
      botHome: join(botHome, "a1"),
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-abort-1" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
            promptAccepted();
          } else if (msg.type === "abort") {
            p.sendJson({ id: msg.id, type: "response", command: "abort", success: true });
            p.sendJson({ type: "agent_settled", aborted: true });
          }
        });
        proc1 = proc;
        return proc.asChildProcess();
      },
    });

    const events1: BotEngineEvent[] = [];
    adapter1.subscribe((ev) => events1.push(ev));

    const promptPromise1 = adapter1.prompt("long task");
    const p1Expect = expect(promptPromise1).rejects.toMatchObject({ name: "AbortError" });
    await promptAcceptedPromise;
    await adapter1.abort();
    await p1Expect;
    expect(proc1!.received.some((m) => m.type === "abort")).toBe(true);
    expect(events1).toContainEqual({ type: "turn_end", text: "partial", outcome: "aborted" });
    await adapter1.close();

    // Case 2: stuck process that never responds to abort gets force-killed after 5s fallback.
    let proc2: MockPiProcess | undefined;
    let prompt2Accepted!: () => void;
    const prompt2AcceptedPromise = new Promise<void>((r) => {
      prompt2Accepted = r;
    });

    const adapter2 = new PiBotEngineAdapter({
      botId: "bot-abort-2",
      botHome: join(botHome, "a2"),
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-abort-2" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            prompt2Accepted();
          }
          // Intentionally ignore "abort" so fallback kill must trigger.
        });
        proc.autoExitOnStdinEnd = false;
        proc2 = proc;
        return proc.asChildProcess();
      },
    });

    const events2: BotEngineEvent[] = [];
    adapter2.subscribe((ev) => events2.push(ev));

    const promptPromise2 = adapter2.prompt("stuck task");
    const p2Expect = expect(promptPromise2).rejects.toMatchObject({ name: "AbortError" });
    await prompt2AcceptedPromise;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const abortPromise = adapter2.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      await abortPromise;
      await p2Expect;
      expect(proc2!.kill).toHaveBeenCalled();
      expect(events2).toContainEqual({ type: "turn_end", text: "", outcome: "aborted" });
    } finally {
      vi.useRealTimers();
    }
    await adapter2.close();
  });

  it("resets session cleanly by closing child, clearing sessionId & transcript, and booting fresh on next prompt", async () => {
    const root = await makeTempDir("orbis-pi-reset-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    const spawns: MockSpawnRecord[] = [];
    let spawnCount = 0;

    const adapter = new PiBotEngineAdapter({
      botId: "bot-reset",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: (command, args, options) => {
        spawnCount += 1;
        const sid = `pi-sess-${spawnCount}`;
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: sid })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `reply-${sid}` } });
            p.sendJson({ type: "agent_settled", aborted: false });
          }
        });
        spawns.push({ command, args, options, proc });
        return proc.asChildProcess();
      },
    });

    expect(await adapter.prompt("first")).toBe("reply-pi-sess-1");
    expect(adapter.getEngineSessionId()).toBe("pi-sess-1");
    expect(await adapter.readPersistedTranscript()).toHaveLength(2);

    await adapter.resetSession();
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(await adapter.readPersistedTranscript()).toEqual([]);
    expect(spawns[0]!.proc.exitCode).toBe(0);

    expect(await adapter.prompt("second")).toBe("reply-pi-sess-2");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.args).not.toContain("--session-id");
    expect(adapter.getEngineSessionId()).toBe("pi-sess-2");

    await adapter.close();
  });

  it("handles unexpected mid-turn crash, resolves pending interactions, and automatically recovers on next prompt", async () => {
    const root = await makeTempDir("orbis-pi-crash-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    const spawns: MockSpawnRecord[] = [];
    let spawnCount = 0;

    const adapter = new PiBotEngineAdapter({
      botId: "bot-crash",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: (command, args, options) => {
        spawnCount += 1;
        const attempt = spawnCount;
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-crash" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            if (attempt === 1) {
              p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "halfway" } });
              p.sendJson({
                type: "extension_ui_request",
                id: "req-dangling",
                method: "confirm",
                title: "Confirm before crash",
                message: "Proceed?",
              });
              queueMicrotask(() => {
                p.crash(137, "fatal boom");
              });
            } else {
              p.sendJson({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "recovered" } });
              p.sendJson({ type: "agent_settled", aborted: false });
            }
          }
        });
        spawns.push({ command, args, options, proc });
        return proc.asChildProcess();
      },
    });

    const events: BotEngineEvent[] = [];
    adapter.subscribe((ev) => events.push(ev));

    await expect(adapter.prompt("trigger crash")).rejects.toThrow(/fatal boom/);
    expect(adapter.isRunning()).toBe(false);
    expect(events).toContainEqual({ type: "interaction_resolved", requestId: "req-dangling" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_end",
        text: "halfway",
        outcome: "error",
        errorMessage: expect.stringContaining("fatal boom"),
      }),
    );

    // Next prompt respawns a clean Pi child and resumes the previously bound session.
    const recovered = await adapter.prompt("try again");
    expect(recovered).toBe("recovered");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.args).toContain("--session-id");
    expect(spawns[1]!.args).toContain("pi-sess-crash");

    await adapter.close();
  });

  it("handles setModel('auto') cleanly without throwing and emits capabilities_changed", async () => {
    const root = await makeTempDir("orbis-pi-auto-model-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    const capEvents: BotEngineEvent[] = [];

    const adapter = new PiBotEngineAdapter({
      botId: "bot-auto",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
    });
    adapter.subscribe((ev) => {
      if (ev.type === "capabilities_changed") capEvents.push(ev);
    });

    await adapter.setModel("anthropic/claude-sonnet-4");
    expect(adapter.getCachedCapabilities().currentModel).toBe("anthropic/claude-sonnet-4");

    const beforeCount = capEvents.length;
    await adapter.setModel("auto");
    expect(adapter.getCachedCapabilities().currentModel).toBeNull();
    expect(capEvents.length).toBe(beforeCount + 1);

    await adapter.setModel("__auto__");
    expect(adapter.getCachedCapabilities().currentModel).toBeNull();
    expect(capEvents.length).toBe(beforeCount + 2);

    await adapter.close();
  });

  it("synthesizes tool_end for un-ended tool calls on abort and mid-turn crash", async () => {
    const root = await makeTempDir("orbis-pi-tool-synth-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    let attempt = 0;

    const adapter = new PiBotEngineAdapter({
      botId: "bot-tool-synth",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        attempt += 1;
        const currentAttempt = attempt;
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-tool-synth" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            if (currentAttempt === 1) {
              p.sendJson({ type: "tool_execution_start", toolCallId: "tc-done", toolName: "read" });
              p.sendJson({ type: "tool_execution_end", toolCallId: "tc-done", toolName: "read", isError: false });
              p.sendJson({ type: "tool_execution_start", toolCallId: "tc-open-abort", toolName: "bash" });
            } else {
              p.sendJson({ type: "tool_execution_start", toolCallId: "tc-open-crash", toolName: "edit" });
              p.crash(1, "oom");
            }
          } else if (msg.type === "abort") {
            p.sendJson({ id: msg.id, type: "response", command: "abort", success: true });
            p.sendJson({ type: "agent_settled", aborted: true });
          }
        });
        return proc.asChildProcess();
      },
    });

    const events: BotEngineEvent[] = [];
    adapter.subscribe((ev) => events.push(ev));

    // 1) Abort synthesizes tool_end only for tc-open-abort before turn_end
    const p1 = adapter.prompt("abort tool");
    const p1Expect = expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "tool_start" && e.toolCallId === "tc-open-abort")).toBe(true);
    });
    await adapter.abort();
    await p1Expect;

    const synthAbortIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "tc-open-abort");
    const turnEndAbortIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "aborted");
    expect(synthAbortIdx).toBeGreaterThan(-1);
    expect(turnEndAbortIdx).toBeGreaterThan(synthAbortIdx);
    expect(events[synthAbortIdx]).toEqual({
      type: "tool_end",
      toolName: "bash",
      toolCallId: "tc-open-abort",
      isError: true,
      resultText: "已中止",
    });
    expect(events.filter((e) => e.type === "tool_end" && e.toolCallId === "tc-done")).toHaveLength(1);

    // 2) Crash synthesizes tool_end for tc-open-crash before error turn_end
    await adapter.resetSession();
    events.length = 0;
    await expect(adapter.prompt("crash tool")).rejects.toThrow(/oom/);
    const synthCrashIdx = events.findIndex((e) => e.type === "tool_end" && e.toolCallId === "tc-open-crash");
    const turnEndCrashIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "error");
    expect(synthCrashIdx).toBeGreaterThan(-1);
    expect(turnEndCrashIdx).toBeGreaterThan(synthCrashIdx);
    expect(events[synthCrashIdx]).toEqual({
      type: "tool_end",
      toolName: "edit",
      toolCallId: "tc-open-crash",
      isError: true,
      resultText: "已中止",
    });

    await adapter.close();
  });

  it("returns false without emitting interaction_resolved when respondInteraction writes to a dead child", async () => {
    const root = await makeTempDir("orbis-pi-dead-int-");
    const botHome = join(root, "bot-home");
    const stateDir = join(root, "state");
    let activeProc: MockPiProcess | undefined;

    const adapter = new PiBotEngineAdapter({
      botId: "bot-dead-int",
      botHome,
      stateDir,
      mcpToken: "tok",
      resolveCwd: () => root,
      resolveCli: async () => ({ command: "/usr/local/bin/pi", prefixArgs: [] }),
      spawnProcess: () => {
        const proc = new MockPiProcess((msg, p) => {
          if (respondHandshake(msg, p, { sessionId: "pi-sess-dead" })) return;
          if (msg.type === "prompt") {
            p.sendJson({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
            p.sendJson({
              type: "extension_ui_request",
              id: "req-dead-child",
              method: "confirm",
              title: "Confirm?",
              message: "Proceed?",
            });
          }
        });
        activeProc = proc;
        return proc.asChildProcess();
      },
    });

    const events: BotEngineEvent[] = [];
    adapter.subscribe((ev) => events.push(ev));

    const promptPromise = adapter.prompt("wait for interaction");
    const promptExpect = expect(promptPromise).rejects.toThrow(/broken/);
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === "interaction_request" && e.request.requestId === "req-dead-child"),
      ).toBe(true);
    });

    // Destroy stdin to simulate broken pipe / dead child before exit fires
    activeProc!.stdin.destroy();
    const ok = await adapter.respondInteraction("req-dead-child", {
      decision: "confirm",
      confirmed: true,
    });
    expect(ok).toBe(false);
    expect(
      events.some((e) => e.type === "interaction_resolved" && e.requestId === "req-dead-child"),
    ).toBe(false);

    // Child exit cleans up pending interaction and emits interaction_resolved
    activeProc!.crash(1, "broken");
    await promptExpect;
    expect(
      events.some((e) => e.type === "interaction_resolved" && e.requestId === "req-dead-child"),
    ).toBe(true);

    await adapter.close();
  });
});
