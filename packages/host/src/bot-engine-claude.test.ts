import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import type { SessionConfigurationCatalog } from "@orbis/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEngineEvent } from "./bot-engine.js";
import {
  ClaudeBotEngineAdapter,
  fromCliPermissionMode,
  toCliPermissionMode,
  type ClaudeBotEngineAdapterOptions,
} from "./bot-engine-claude.js";

type JsonObject = Record<string, unknown>;

interface SpawnRecord {
  command: string;
  args: string[];
  options: SpawnOptions;
  fake: FakeClaudeProcess;
}

class FakeClaudeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: JsonObject[] = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stdinEnded = false;

  private stdinBuf = "";
  private readonly waiters: Array<{
    predicate: (msg: JsonObject) => boolean;
    resolve: (msg: JsonObject) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private readonly onMessage: ((msg: JsonObject, proc: FakeClaudeProcess) => void) | undefined;
  private readonly exitOnStdinEnd: boolean;

  constructor(options?: {
    onMessage?: (msg: JsonObject, proc: FakeClaudeProcess) => void;
    exitOnStdinEnd?: boolean;
  }) {
    super();
    this.onMessage = options?.onMessage;
    this.exitOnStdinEnd = options?.exitOnStdinEnd ?? true;

    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinBuf += chunk;
      while (true) {
        const idx = this.stdinBuf.indexOf("\n");
        if (idx < 0) break;
        const line = this.stdinBuf.slice(0, idx).replace(/\r$/u, "");
        this.stdinBuf = this.stdinBuf.slice(idx + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as JsonObject;
        this.received.push(parsed);
        this.resolveWaiters(parsed);
        this.onMessage?.(parsed, this);
      }
    });

    this.stdin.on("end", () => {
      this.stdinEnded = true;
      if (this.exitOnStdinEnd && this.exitCode === null && this.signalCode === null) {
        queueMicrotask(() => this.emitExit(0, null));
      }
    });
  }

  private resolveWaiters(msg: JsonObject): void {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.waiters[i];
      if (!waiter) continue;
      if (waiter.predicate(msg)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(i, 1);
        waiter.resolve(msg);
      }
    }
  }

  waitForMessage(predicate: (msg: JsonObject) => boolean, timeoutMs = 3_000): Promise<JsonObject> {
    const existing = this.received.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for message written to fake Claude stdin"));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  sendFrame(frame: JsonObject): void {
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  sendRaw(chunk: Buffer | string): void {
    this.stdout.write(chunk);
  }

  sendControlSuccess(requestId: string, response: JsonObject = {}): void {
    this.sendFrame({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response,
      },
    });
  }

  sendControlError(requestId: string, error: string): void {
    this.sendFrame({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error,
      },
    });
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    const sig: NodeJS.Signals = typeof signal === "string" ? signal : "SIGTERM";
    queueMicrotask(() => this.emitExit(null, sig));
    return true;
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

const DEFAULT_INIT_RESPONSE: JsonObject = {
  models: [
    {
      value: "default",
      displayName: "Default",
      resolvedModel: "claude-sonnet-4-6",
      supportedEffortLevels: ["low", "medium", "high"],
    },
    {
      value: "opus",
      displayName: "Opus",
      resolvedModel: "claude-opus-4-6",
      supportedEffortLevels: ["low", "medium", "high", "max"],
    },
    {
      value: "haiku",
      displayName: "Haiku",
      resolvedModel: "claude-haiku-4-5",
      supportedEffortLevels: [],
    },
  ],
  current_permission_mode: "manual",
};

function makeProbeCatalog(): SessionConfigurationCatalog {
  return {
    binding: "test-binding",
    defaults: {
      permissions: { mode: "default" },
    },
    models: [
      {
        value: "default",
        label: "Default (claude-sonnet-4-6)",
        thinking: [
          { value: "low", label: "low" },
          { value: "medium", label: "medium" },
          { value: "high", label: "high" },
        ],
      },
      {
        value: "opus",
        label: "Opus (claude-opus-4-6)",
        thinking: [
          { value: "low", label: "low" },
          { value: "medium", label: "medium" },
          { value: "high", label: "high" },
          { value: "max", label: "max" },
        ],
      },
    ],
    permissions: [
      {
        id: "mode",
        label: "权限模式",
        currentValue: "manual",
        options: [
          { value: "default", label: "手动审批" },
          { value: "acceptEdits", label: "允许编辑" },
          { value: "plan", label: "计划模式" },
          { value: "auto", label: "自动审查" },
          { value: "dontAsk", label: "不询问" },
          { value: "bypassPermissions", label: "跳过权限检查" },
        ],
      },
    ],
  };
}

describe("bot-engine-claude", () => {
  let tempRoot: string | undefined;
  const adaptersToClose: ClaudeBotEngineAdapter[] = [];

  afterEach(async () => {
    while (adaptersToClose.length > 0) {
      const adapter = adaptersToClose.pop();
      if (adapter) {
        await adapter.close();
      }
    }
    if (tempRoot !== undefined) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  interface HarnessOverrides {
    buildSystemPrompt?: () => Promise<string>;
    extraDirsForCwd?: (cwd: string) => readonly string[];
    initialSessionId?: string | null;
    initialModel?: string | null;
    initialThinking?: string | null;
    initialPermissionMode?: string | null;
    probeCatalog?: (cwd: string, env: NodeJS.ProcessEnv) => Promise<SessionConfigurationCatalog>;
    onSpawn?: (
      spawnIndex: number,
      command: string,
      args: string[],
      options: SpawnOptions,
    ) => FakeClaudeProcess;
  }

  async function createHarness(overrides?: HarnessOverrides) {
    tempRoot = await mkdtemp(join(tmpdir(), "orbis-bot-claude-test-"));
    const botHome = join(tempRoot, "bot-home");
    const stateDir = join(tempRoot, "state");
    const configDir = join(tempRoot, "claude-config");
    const cwd = join(tempRoot, "workspace");
    const spawns: SpawnRecord[] = [];
    const events: BotEngineEvent[] = [];

    const defaultFactory = (): FakeClaudeProcess =>
      new FakeClaudeProcess({
        onMessage: (msg, proc) => {
          if (msg.type === "control_request") {
            const req = msg.request as JsonObject;
            const reqId = String(msg.request_id ?? "");
            if (req.subtype === "initialize") {
              proc.sendControlSuccess(reqId, DEFAULT_INIT_RESPONSE);
            } else if (
              req.subtype === "set_model" ||
              req.subtype === "set_permission_mode" ||
              req.subtype === "interrupt"
            ) {
              proc.sendControlSuccess(reqId, {});
            }
          }
        },
      });

    const adapterOptions: ClaudeBotEngineAdapterOptions = {
      botId: "bot-alpha",
      botHome,
      stateDir,
      configDir,
      mcpToken: "secret-mcp-token-123",
      resolveCwd: () => cwd,
      ...(overrides?.extraDirsForCwd !== undefined
        ? { resolveExtraDirs: () => overrides.extraDirsForCwd!(cwd) }
        : {}),
      buildSystemPrompt: overrides?.buildSystemPrompt ?? (async () => "Initial Foreman System Prompt"),
      ...(overrides?.initialSessionId !== undefined
        ? { initialSessionId: overrides.initialSessionId }
        : {}),
      ...(overrides?.initialModel !== undefined ? { initialModel: overrides.initialModel } : {}),
      ...(overrides?.initialThinking !== undefined
        ? { initialThinking: overrides.initialThinking }
        : {}),
      ...(overrides?.initialPermissionMode !== undefined
        ? { initialPermissionMode: overrides.initialPermissionMode }
        : {}),
      env: {
        PATH: "/usr/bin:/bin",
        ANTHROPIC_BASE_URL: "https://relay.example.test",
        ANTHROPIC_API_KEY: "sk-ant-test-key",
      },
      nodeExecutable: "/custom/node",
      resolveCli: async () => ({ command: "/usr/local/bin/claude", prefixArgs: ["--wrapper-flag"] }),
      spawnProcess: (command, args, options) => {
        const fake = (overrides?.onSpawn ?? defaultFactory)(spawns.length, command, args, options);
        spawns.push({ command, args, options, fake });
        return fake.asChildProcess();
      },
      probeCatalog: overrides?.probeCatalog ?? (async () => makeProbeCatalog()),
    };

    const adapter = new ClaudeBotEngineAdapter(adapterOptions);
    adaptersToClose.push(adapter);
    adapter.subscribe((ev) => events.push(ev));

    return { adapter, spawns, events, botHome, stateDir, configDir, cwd, tempRoot };
  }

  it("maps permission modes between Orbis canonical 'default' and Claude CLI 'manual'", () => {
    expect(toCliPermissionMode("default")).toBe("manual");
    expect(toCliPermissionMode("acceptEdits")).toBe("acceptEdits");
    expect(toCliPermissionMode("bypassPermissions")).toBe("bypassPermissions");
    expect(fromCliPermissionMode("manual")).toBe("default");
    expect(fromCliPermissionMode("plan")).toBe("plan");
    expect(fromCliPermissionMode("auto")).toBe("auto");
  });

  it("lazy-boots on first prompt: getCapabilities probes without spawning a persistent process", async () => {
    const probeSpy = vi.fn<(cwd: string, env: NodeJS.ProcessEnv) => Promise<SessionConfigurationCatalog>>(
      async () => makeProbeCatalog(),
    );
    const { adapter, spawns, configDir, stateDir } = await createHarness({
      probeCatalog: probeSpy,
    });

    const caps = await adapter.getCapabilities();
    expect(spawns).toHaveLength(0);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(caps.ready).toBe(true);
    expect(caps.models?.map((m) => m.value)).toEqual(["default", "opus"]);
    expect(caps.thinkingLevels?.map((t) => t.value)).toEqual(["low", "medium", "high"]);
    expect(caps.permissionModes?.map((p) => p.value)).toEqual([
      "default",
      "acceptEdits",
      "plan",
      "auto",
      "dontAsk",
      "bypassPermissions",
    ]);
    expect(caps.currentPermissionMode).toBe("default");

    const probedEnv = probeSpy.mock.calls[0]?.[1];
    expect(probedEnv?.DISABLE_AUTOUPDATER).toBe("1");
    expect(probedEnv?.ORBIS_LOOPBACK_FILE).toBe(join(stateDir, "loopback.json"));
    expect(probedEnv?.CLAUDE_CONFIG_DIR).toBe(resolve(configDir));
    expect(probedEnv?.ANTHROPIC_BASE_URL).toBe("https://relay.example.test");
    expect(probedEnv?.ANTHROPIC_API_KEY).toBe("sk-ant-test-key");
  });

  it("reports unavailableReason when CLI probe fails without throwing", async () => {
    const { adapter, spawns } = await createHarness({
      probeCatalog: async () => {
        throw new Error("Claude CLI not installed");
      },
    });

    const caps = await adapter.getCapabilities();
    expect(spawns).toHaveLength(0);
    expect(caps.ready).toBe(false);
    expect(caps.unavailableReason).toContain("Claude CLI not installed");
  });

  it("spawns headless stream-json args, isolates classic hook plugin via --settings, and writes MCP config", async () => {
    const extraDir1 = join(tmpdir(), "orbis-extra-repo-a");
    const extraDir2 = join(tmpdir(), "orbis-extra-repo-b");
    const { adapter, spawns, botHome, stateDir, cwd } = await createHarness({
      extraDirsForCwd: (resolvedCwd) => [resolvedCwd, extraDir1, extraDir2, extraDir1],
      initialModel: "opus",
      initialThinking: "high",
      initialPermissionMode: "default",
      onSpawn: () =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              proc.sendFrame({
                type: "system",
                subtype: "init",
                session_id: "sess-launch-1",
                model: "claude-opus-4-6",
              });
              proc.sendFrame({
                type: "assistant",
                session_id: "sess-launch-1",
                message: { role: "assistant", content: [{ type: "text", text: "Ready." }] },
              });
              proc.sendFrame({
                type: "result",
                session_id: "sess-launch-1",
                is_error: false,
                result: "Ready.",
              });
            }
          },
        }),
    });

    const reply = await adapter.prompt("hello");
    expect(reply).toBe("Ready.");
    expect(spawns).toHaveLength(1);

    const record = spawns[0]!;
    expect(record.command).toBe("/usr/local/bin/claude");
    expect(record.options.cwd).toBe(cwd);
    expect(record.options.windowsHide).toBe(true);
    expect(record.options.env?.DISABLE_AUTOUPDATER).toBe("1");
    expect(record.options.env?.ORBIS_LOOPBACK_FILE).toBe(join(stateDir, "loopback.json"));
    expect(record.options.env?.ANTHROPIC_BASE_URL).toBe("https://relay.example.test");

    const settingsPath = join(botHome, "bin", "claude-foreman-settings.json");
    const systemPromptPath = join(botHome, "bin", "claude-system-prompt.txt");
    const mcpConfigPath = join(botHome, "bin", "claude-mcp-config.json");
    const mcpBridgePath = join(botHome, "bin", "orbis-bot-mcp.cjs");

    expect(record.args).toEqual([
      "--wrapper-flag",
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--mcp-config",
      mcpConfigPath,
      "--settings",
      settingsPath,
      "--append-system-prompt-file",
      systemPromptPath,
      "--add-dir",
      extraDir1,
      "--add-dir",
      extraDir2,
      "--model",
      "opus",
      "--effort",
      "high",
      "--permission-mode",
      "manual",
    ]);

    expect(await readFile(systemPromptPath, "utf8")).toBe("Initial Foreman System Prompt");

    const settingsJson = JSON.parse(await readFile(settingsPath, "utf8")) as JsonObject;
    expect(settingsJson).toEqual({
      enabledPlugins: {
        "orbis-host-session-link@orbis-host": false,
      },
      skipDangerousModePermissionPrompt: true,
    });

    const mcpConfigJson = JSON.parse(await readFile(mcpConfigPath, "utf8")) as JsonObject;
    expect(mcpConfigJson).toEqual({
      mcpServers: {
        orbis_bot: {
          command: "/custom/node",
          args: [mcpBridgePath],
          env: {
            ORBIS_LOOPBACK_FILE: join(stateDir, "loopback.json"),
          },
        },
      },
    });

    const bridgeContent = await readFile(mcpBridgePath, "utf8");
    expect(bridgeContent).toContain('"bot-alpha"');
    expect(bridgeContent).toContain('"secret-mcp-token-123"');

    if (process.platform !== "win32") {
      expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
      expect((await stat(systemPromptPath)).mode & 0o777).toBe(0o600);
      expect((await stat(mcpConfigPath)).mode & 0o777).toBe(0o600);
      expect((await stat(mcpBridgePath)).mode & 0o777).toBe(0o700);
    }
  });

  it("streams thinking, text, tool_start/tool_end, parses split UTF-8 + U+2028 strictly on LF, and persists clean transcript", async () => {
    let promptVersion = 1;
    const { adapter, spawns, events } = await createHarness({
      buildSystemPrompt: async () => `Foreman Prompt v${promptVersion}`,
      onSpawn: () =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
              return;
            }
            if (msg.type !== "user") return;

            const userCount = proc.received.filter((m) => m.type === "user").length;
            if (userCount === 1) {
              proc.sendFrame({
                type: "system",
                subtype: "init",
                session_id: "sess-stream-1",
                model: "claude-sonnet-4-6",
              });
              proc.sendFrame({
                type: "stream_event",
                event: { type: "message_start", message: { id: "msg-1" } },
              });
              proc.sendFrame({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "先检查工作区" },
                },
              });
              proc.sendFrame({
                type: "stream_event",
                event: {
                  type: "content_block_start",
                  index: 1,
                  content_block: {
                    type: "tool_use",
                    id: "toolu_1",
                    name: "mcp__orbis_bot__look_around",
                  },
                },
              });
              // Duplicate tool_use in assistant summary should not double-emit tool_start,
              // while unstreamed toolu_2 should emit tool_start with args.
              proc.sendFrame({
                type: "assistant",
                session_id: "sess-stream-1",
                message: {
                  role: "assistant",
                  content: [
                    { type: "thinking", thinking: "先检查工作区" },
                    {
                      type: "tool_use",
                      id: "toolu_1",
                      name: "mcp__orbis_bot__look_around",
                      input: { scope: "all" },
                    },
                    {
                      type: "tool_use",
                      id: "toolu_2",
                      name: "Read",
                      input: { file_path: "/tmp/a.ts" },
                    },
                  ],
                },
              });
              // Duplicate tool_result for toolu_1 must be deduplicated
              proc.sendFrame({
                type: "user",
                message: {
                  role: "user",
                  content: [
                    { type: "tool_result", tool_use_id: "toolu_1", content: "ok-1", is_error: false },
                    { type: "tool_result", tool_use_id: "toolu_1", content: "dup", is_error: false },
                    {
                      type: "tool_result",
                      tool_use_id: "toolu_2",
                      content: [{ type: "text", text: "file-err" }],
                      is_error: true,
                    },
                  ],
                },
              });
              // Split multi-byte UTF-8 + U+2028 line separator inside JSON string
              const textFrameBuf = Buffer.from(
                `${JSON.stringify({
                  type: "stream_event",
                  event: {
                    type: "content_block_delta",
                    index: 2,
                    delta: { type: "text_delta", text: "你好\u2028世界" },
                  },
                })}\n`,
                "utf8",
              );
              const splitPoint = textFrameBuf.indexOf(Buffer.from("你", "utf8")) + 1;
              proc.sendRaw(textFrameBuf.subarray(0, splitPoint));
              proc.sendRaw(textFrameBuf.subarray(splitPoint));

              // Assistant frame repeating already-streamed text must not double-emit text_delta
              proc.sendFrame({
                type: "assistant",
                session_id: "sess-stream-1",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "你好\u2028世界" }],
                },
              });
              proc.sendFrame({
                type: "result",
                session_id: "sess-stream-1",
                is_error: false,
                result: "你好\u2028世界",
              });
            } else {
              // Turn 2: non-streamed assistant text fallback + image message verification
              proc.sendFrame({
                type: "assistant",
                session_id: "sess-stream-1",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "收到图片与新背景" }],
                },
              });
              proc.sendFrame({
                type: "result",
                session_id: "sess-stream-1",
                is_error: false,
                result: "收到图片与新背景",
              });
            }
          },
        }),
    });

    const out1 = await adapter.prompt("检查一下进度", { displayUserText: "检查一下进度" });
    expect(out1).toBe("你好\u2028世界");
    expect(adapter.getEngineSessionId()).toBe("sess-stream-1");
    expect(adapter.isRunning()).toBe(false);

    expect(events.some((e) => e.type === "session_bound" && e.engineSessionId === "sess-stream-1")).toBe(
      true,
    );
    expect(events.filter((e) => e.type === "thinking_delta")).toEqual([
      { type: "thinking_delta", delta: "先检查工作区" },
    ]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([
      { type: "text_delta", delta: "你好\u2028世界" },
    ]);
    expect(events.filter((e) => e.type === "tool_start")).toEqual([
      { type: "tool_start", toolName: "mcp__orbis_bot__look_around", toolCallId: "toolu_1" },
      {
        type: "tool_start",
        toolName: "Read",
        toolCallId: "toolu_2",
        args: { file_path: "/tmp/a.ts" },
      },
    ]);
    expect(events.filter((e) => e.type === "tool_end")).toEqual([
      {
        type: "tool_end",
        toolName: "mcp__orbis_bot__look_around",
        toolCallId: "toolu_1",
        isError: false,
        resultText: "ok-1",
      },
      {
        type: "tool_end",
        toolName: "Read",
        toolCallId: "toolu_2",
        isError: true,
        resultText: "file-err",
      },
    ]);
    expect(events.find((e) => e.type === "turn_end")).toEqual({
      type: "turn_end",
      text: "你好\u2028世界",
      outcome: "completed",
    });

    // Turn 2: system prompt digest changes + images attached -> process reused, delta prepended, transcript stays clean
    promptVersion = 2;
    const out2 = await adapter.prompt("看看截图", {
      displayUserText: "看看截图",
      images: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
    });
    expect(out2).toBe("收到图片与新背景");
    expect(spawns).toHaveLength(1);

    const userFrames = spawns[0]!.fake.received.filter((m) => m.type === "user");
    expect(userFrames).toHaveLength(2);
    expect((userFrames[0]!.message as JsonObject).content).toBe("检查一下进度");
    expect((userFrames[1]!.message as JsonObject).content).toEqual([
      {
        type: "text",
        text: "[Orbis Bot 背景已更新]\nForeman Prompt v2\n[/Orbis Bot 背景已更新]\n\n看看截图",
      },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: "aGVsbG8=",
        },
      },
    ]);

    const transcript = await adapter.readPersistedTranscript();
    expect(transcript.map(({ role, text, thinking }) => ({ role, text, thinking }))).toEqual([
      { role: "user", text: "检查一下进度", thinking: undefined },
      { role: "assistant", text: "你好\u2028世界", thinking: "先检查工作区" },
      { role: "user", text: "看看截图", thinking: undefined },
      { role: "assistant", text: "收到图片与新背景", thinking: undefined },
    ]);
  });

  it("auto-approves Orbis MCP tools, forwards Bash can_use_tool to interaction_request, and rejects unknown control requests", async () => {
    let activeProc: FakeClaudeProcess | undefined;
    const { adapter, events } = await createHarness({
      onSpawn: () => {
        activeProc = new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
              return;
            }
            if (msg.type === "user") {
              // 1. Orbis MCP tool -> must auto-approve without interaction_request
              proc.sendFrame({
                type: "control_request",
                request_id: "perm-orbis-1",
                request: {
                  subtype: "can_use_tool",
                  tool_name: "mcp__orbis_bot__dispatch_worker",
                  input: { task: "run tests" },
                },
              });
              // 2. Unknown incoming control_request -> must get error response immediately
              proc.sendFrame({
                type: "control_request",
                request_id: "ctrl-unknown-1",
                request: { subtype: "unsupported_future_rpc" },
              });
              // 3. Bash tool -> must forward to interaction_request
              proc.sendFrame({
                type: "control_request",
                request_id: "perm-bash-1",
                request: {
                  subtype: "can_use_tool",
                  tool_name: "Bash",
                  input: { command: "rm -rf ./dist", description: "Clean dist" },
                },
              });
              // 4. Second Bash tool -> will be denied by user
              proc.sendFrame({
                type: "control_request",
                request_id: "perm-bash-2",
                request: {
                  subtype: "can_use_tool",
                  tool_name: "Bash",
                  input: { command: "sudo reboot" },
                },
              });
            }
          },
        });
        return activeProc;
      },
    });

    const promptPromise = adapter.prompt("run build and clean");

    const orbisResp = await vi.waitFor(() => {
      const found = activeProc?.received.find(
        (m) =>
          m.type === "control_response" &&
          (m.response as JsonObject)?.request_id === "perm-orbis-1",
      );
      expect(found).toBeDefined();
      return found!;
    });
    expect(orbisResp).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm-orbis-1",
        response: {
          behavior: "allow",
          updatedInput: { task: "run tests" },
        },
      },
    });

    const unknownResp = await vi.waitFor(() => {
      const found = activeProc?.received.find(
        (m) =>
          m.type === "control_response" &&
          (m.response as JsonObject)?.request_id === "ctrl-unknown-1",
      );
      expect(found).toBeDefined();
      return found!;
    });
    expect((unknownResp.response as JsonObject).subtype).toBe("error");

    // Verify Orbis MCP tool never triggered interaction_request, while both Bash calls did
    await vi.waitFor(() => {
      const reqs = events.filter((e) => e.type === "interaction_request");
      expect(reqs).toHaveLength(2);
    });
    const interactionEvents = events.filter(
      (e): e is Extract<BotEngineEvent, { type: "interaction_request" }> =>
        e.type === "interaction_request",
    );
    expect(interactionEvents[0]!.request).toEqual({
      requestId: "perm-bash-1",
      extensionId: "claude",
      kind: "confirm",
      title: "允许 Claude 使用 Bash",
      description: "Clean dist\n$ rm -rf ./dist",
    });
    expect(interactionEvents[1]!.request).toEqual({
      requestId: "perm-bash-2",
      extensionId: "claude",
      kind: "confirm",
      title: "允许 Claude 使用 Bash",
      description: "sudo reboot",
    });

    expect(
      await adapter.respondInteraction("perm-bash-1", { decision: "confirm", confirmed: true }),
    ).toBe(true);
    expect(
      await adapter.respondInteraction("perm-bash-2", { decision: "confirm", confirmed: false }),
    ).toBe(true);
    expect(
      await adapter.respondInteraction("perm-nonexistent", { decision: "cancel" }),
    ).toBe(false);

    const allowBash = await activeProc!.waitForMessage(
      (m) =>
        m.type === "control_response" && (m.response as JsonObject)?.request_id === "perm-bash-1",
    );
    expect(allowBash).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm-bash-1",
        response: {
          behavior: "allow",
          updatedInput: { command: "rm -rf ./dist", description: "Clean dist" },
        },
      },
    });

    const denyBash = await activeProc!.waitForMessage(
      (m) =>
        m.type === "control_response" && (m.response as JsonObject)?.request_id === "perm-bash-2",
    );
    expect(denyBash).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm-bash-2",
        response: {
          behavior: "deny",
          message: "用户拒绝了本次工具调用",
        },
      },
    });

    expect(
      events
        .filter((e) => e.type === "interaction_resolved")
        .map((e) => (e as Extract<BotEngineEvent, { type: "interaction_resolved" }>).requestId),
    ).toEqual(["perm-bash-1", "perm-bash-2"]);

    activeProc!.sendFrame({
      type: "result",
      is_error: false,
      result: "Done after approvals",
    });
    expect(await promptPromise).toBe("Done after approvals");
  });

  it("handles setModel, setPermissionMode ('default' -> 'manual'), and lazy restart on setThinkingLevel", async () => {
    const { adapter, spawns, events } = await createHarness({
      onSpawn: () =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              const reqId = String(msg.request_id);
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(reqId, DEFAULT_INIT_RESPONSE);
              } else if (req.subtype === "set_model" || req.subtype === "set_permission_mode") {
                proc.sendControlSuccess(reqId, {});
              }
              return;
            }
            if (msg.type === "user") {
              proc.sendFrame({
                type: "system",
                subtype: "init",
                session_id: "sess-config-1",
                model: "claude-sonnet-4-6",
              });
              proc.sendFrame({
                type: "result",
                session_id: "sess-config-1",
                is_error: false,
                result: "ok",
              });
            }
          },
        }),
    });

    await adapter.prompt("boot");
    expect(spawns).toHaveLength(1);

    await adapter.setModel("opus");
    const setModelMsg = spawns[0]!.fake.received.find(
      (m) => m.type === "control_request" && (m.request as JsonObject).subtype === "set_model",
    );
    expect(setModelMsg?.request).toEqual({ subtype: "set_model", model: "opus" });
    expect(adapter.getCachedCapabilities().currentModel).toBe("opus");
    expect(adapter.getCachedCapabilities().thinkingLevels?.map((t) => t.value)).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);

    await adapter.setPermissionMode("acceptEdits");
    await adapter.setPermissionMode("default");
    const permReqs = spawns[0]!.fake.received
      .filter(
        (m) =>
          m.type === "control_request" &&
          (m.request as JsonObject).subtype === "set_permission_mode",
      )
      .map((m) => m.request);
    expect(permReqs).toEqual([
      { subtype: "set_permission_mode", mode: "acceptEdits" },
      { subtype: "set_permission_mode", mode: "manual" },
    ]);
    expect(adapter.getCachedCapabilities().currentPermissionMode).toBe("default");

    // setThinkingLevel updates capability immediately and lazily restarts on the next prompt
    await adapter.setThinkingLevel("max");
    expect(adapter.getCachedCapabilities().currentThinking).toBe("max");
    expect(spawns).toHaveLength(1);
    expect(events.filter((e) => e.type === "capabilities_changed").length).toBeGreaterThanOrEqual(4);

    await adapter.prompt("after effort change");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.args).toContain("--effort");
    expect(spawns[1]!.args[spawns[1]!.args.indexOf("--effort") + 1]).toBe("max");
    expect(spawns[1]!.args).toContain("--resume");
    expect(spawns[1]!.args[spawns[1]!.args.indexOf("--resume") + 1]).toBe("sess-config-1");
  });

  it("sends interrupt control request on abort and rejects active turn with AbortError", async () => {
    let activeProc: FakeClaudeProcess | undefined;
    const { adapter, events } = await createHarness({
      onSpawn: () => {
        activeProc = new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              const reqId = String(msg.request_id);
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(reqId, DEFAULT_INIT_RESPONSE);
              } else if (req.subtype === "interrupt") {
                proc.sendControlSuccess(reqId, {});
                proc.sendFrame({
                  type: "result",
                  is_error: false,
                  result: "",
                });
              }
            } else if (msg.type === "user") {
              proc.sendFrame({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "partial output" },
                },
              });
            }
          },
        });
        return activeProc;
      },
    });

    const promptPromise = adapter.prompt("long task");
    const abortExpectation = expect(promptPromise).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "text_delta")).toBe(true);
    });
    expect(adapter.isRunning()).toBe(true);

    await adapter.abort();
    await abortExpectation;
    expect(adapter.isRunning()).toBe(false);

    const interruptMsg = activeProc!.received.find(
      (m) => m.type === "control_request" && (m.request as JsonObject).subtype === "interrupt",
    );
    expect(interruptMsg).toBeDefined();
    expect(events.find((e) => e.type === "turn_end")).toEqual({
      type: "turn_end",
      text: "partial output",
      outcome: "aborted",
    });
  });

  it("resetSession closes the process, clears engineSessionId and transcript store", async () => {
    const { adapter, spawns } = await createHarness({
      onSpawn: (idx) =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              const id = `sess-${idx + 1}`;
              proc.sendFrame({
                type: "system",
                subtype: "init",
                session_id: id,
              });
              proc.sendFrame({
                type: "assistant",
                session_id: id,
                message: { role: "assistant", content: [{ type: "text", text: `reply-${id}` }] },
              });
              proc.sendFrame({
                type: "result",
                session_id: id,
                is_error: false,
                result: `reply-${id}`,
              });
            }
          },
        }),
    });

    expect(await adapter.prompt("first")).toBe("reply-sess-1");
    expect(adapter.getEngineSessionId()).toBe("sess-1");
    expect(await adapter.readPersistedTranscript()).toHaveLength(2);

    await adapter.resetSession();
    expect(spawns[0]!.fake.stdinEnded).toBe(true);
    expect(adapter.getEngineSessionId()).toBeNull();
    expect(await adapter.readPersistedTranscript()).toEqual([]);

    expect(await adapter.prompt("second")).toBe("reply-sess-2");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.args).not.toContain("--resume");
    expect(adapter.getEngineSessionId()).toBe("sess-2");
  });

  it("retries once without --resume when stale --resume fails immediately on startup", async () => {
    const { adapter, spawns, events } = await createHarness({
      initialSessionId: "stale-boot-sess",
      onSpawn: (idx) =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                if (idx === 0) {
                  proc.stderr.write("No conversation found with session ID: stale-boot-sess\n");
                  proc.emitExit(1, null);
                } else {
                  proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
                }
              }
            } else if (msg.type === "user") {
              proc.sendFrame({
                type: "system",
                subtype: "init",
                session_id: "fresh-sess-after-boot-retry",
              });
              proc.sendFrame({
                type: "assistant",
                session_id: "fresh-sess-after-boot-retry",
                message: { role: "assistant", content: [{ type: "text", text: "recovered" }] },
              });
              proc.sendFrame({
                type: "result",
                session_id: "fresh-sess-after-boot-retry",
                is_error: false,
                result: "recovered",
              });
            }
          },
        }),
    });

    const out = await adapter.prompt("hello after stale session");
    expect(out).toBe("recovered");
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.args).toContain("--resume");
    expect(spawns[0]!.args[spawns[0]!.args.indexOf("--resume") + 1]).toBe("stale-boot-sess");
    expect(spawns[1]!.args).not.toContain("--resume");
    expect(adapter.getEngineSessionId()).toBe("fresh-sess-after-boot-retry");
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "turn_end")).toEqual([
      { type: "turn_end", text: "recovered", outcome: "completed" },
    ]);
  });

  it("retries once without --resume when stale --resume fails with resume error on first turn", async () => {
    const { adapter, spawns, events } = await createHarness({
      initialSessionId: "stale-turn-sess",
      onSpawn: (idx) =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              if (idx === 0) {
                proc.sendFrame({
                  type: "result",
                  is_error: true,
                  result: "No conversation found with session ID: stale-turn-sess",
                });
              } else {
                proc.sendFrame({
                  type: "system",
                  subtype: "init",
                  session_id: "fresh-sess-turn-2",
                });
                proc.sendFrame({
                  type: "assistant",
                  session_id: "fresh-sess-turn-2",
                  message: { role: "assistant", content: [{ type: "text", text: "clean start" }] },
                });
                proc.sendFrame({
                  type: "result",
                  session_id: "fresh-sess-turn-2",
                  is_error: false,
                  result: "clean start",
                });
              }
            }
          },
        }),
    });

    const out = await adapter.prompt("first prompt");
    expect(out).toBe("clean start");
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.args).toContain("--resume");
    expect(spawns[1]!.args).not.toContain("--resume");
    expect(adapter.getEngineSessionId()).toBe("fresh-sess-turn-2");
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "turn_end")).toEqual([
      { type: "turn_end", text: "clean start", outcome: "completed" },
    ]);
  });

  it("recovers cleanly after an unexpected mid-turn process crash and cancels pending interactions on close", async () => {
    const { adapter, spawns, events } = await createHarness({
      onSpawn: (idx) =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              if (idx === 0) {
                proc.sendFrame({
                  type: "system",
                  subtype: "init",
                  session_id: "sess-crash-1",
                });
                proc.sendFrame({
                  type: "stream_event",
                  event: {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "about to crash" },
                  },
                });
                proc.stderr.write("fatal: unexpected crash\n");
                proc.emitExit(137, null);
              } else if (idx === 1) {
                const turnCount = proc.received.filter((m) => m.type === "user").length;
                if (turnCount === 1) {
                  proc.sendFrame({
                    type: "assistant",
                    session_id: "sess-crash-1",
                    message: { role: "assistant", content: [{ type: "text", text: "back online" }] },
                  });
                  proc.sendFrame({
                    type: "result",
                    session_id: "sess-crash-1",
                    is_error: false,
                    result: "back online",
                  });
                } else {
                  // Leave a pending interaction open to verify close() dismisses it
                  proc.sendFrame({
                    type: "control_request",
                    request_id: "perm-open-on-close",
                    request: {
                      subtype: "can_use_tool",
                      tool_name: "Bash",
                      input: { command: "echo hi" },
                    },
                  });
                }
              }
            }
          },
        }),
    });

    await expect(adapter.prompt("trigger crash")).rejects.toThrow(/code=137.*fatal: unexpected crash/);
    expect(adapter.isRunning()).toBe(false);
    expect(events.some((e) => e.type === "turn_end" && e.outcome === "error")).toBe(true);

    // Subsequent prompt lazily spawns a fresh process and resumes the session
    const recovered = await adapter.prompt("after crash");
    expect(recovered).toBe("back online");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.args).toContain("--resume");
    expect(spawns[1]!.args[spawns[1]!.args.indexOf("--resume") + 1]).toBe("sess-crash-1");

    // Start a third turn that blocks on an interaction, then close()
    const blockedPrompt = adapter.prompt("will close while waiting");
    const closeExpectation = expect(blockedPrompt).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(
        events.some(
          (e) => e.type === "interaction_request" && e.request.requestId === "perm-open-on-close",
        ),
      ).toBe(true);
    });

    await adapter.close();
    await closeExpectation;
    expect(spawns[1]!.fake.stdinEnded).toBe(true);
    expect(
      events.some(
        (e) => e.type === "interaction_resolved" && e.requestId === "perm-open-on-close",
      ),
    ).toBe(true);
  });

  it("writes multiline system prompts to --append-system-prompt-file without newlines in argv and handles setModel('auto')", async () => {
    const multilinePrompt = "Line 1: Identity\nLine 2: Rules\r\nLine 3: Memory";
    const { adapter, spawns, botHome } = await createHarness({
      buildSystemPrompt: async () => multilinePrompt,
      initialModel: "opus",
      onSpawn: () =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              proc.sendFrame({
                type: "assistant",
                session_id: "sess-multi-1",
                message: { id: "m-1", role: "assistant", content: [{ type: "text", text: "ok" }] },
              });
              proc.sendFrame({
                type: "result",
                session_id: "sess-multi-1",
                is_error: false,
                result: "ok",
              });
            }
          },
        }),
    });

    await expect(adapter.prompt("hello")).resolves.toBe("ok");
    const spawnRec = spawns[0]!;
    expect(spawnRec.args).not.toContain("--append-system-prompt");
    expect(spawnRec.args.every((arg) => !/[\r\n]/u.test(arg))).toBe(true);
    const fileIdx = spawnRec.args.indexOf("--append-system-prompt-file");
    expect(fileIdx).toBeGreaterThan(-1);
    const promptPath = spawnRec.args[fileIdx + 1]!;
    expect(promptPath).toBe(join(botHome, "bin", "claude-system-prompt.txt"));
    expect(await readFile(promptPath, "utf8")).toBe(multilinePrompt);

    // setModel("auto") / "__auto__" clears preferredModel cleanly without sending invalid set_model RPC
    await adapter.setModel("auto");
    await adapter.setModel("__auto__");
    const setModelCalls = spawnRec.fake.received.filter(
      (m) => m.type === "control_request" && (m.request as JsonObject).subtype === "set_model",
    );
    expect(setModelCalls).toHaveLength(0);
    expect(adapter.getCachedCapabilities().currentModel).toBeNull();
  });

  it("deduplicates consecutive cumulative assistant snapshots for the same message.id", async () => {
    const { adapter, events } = await createHarness({
      onSpawn: () =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              proc.sendFrame({
                type: "stream_event",
                event: { type: "message_start", message: { id: "msg-cum-1" } },
              });
              proc.sendFrame({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "Step 1 " },
                },
              });
              // Intermediate assistant snapshot with already-streamed thinking
              proc.sendFrame({
                type: "assistant",
                message: {
                  id: "msg-cum-1",
                  role: "assistant",
                  content: [{ type: "thinking", thinking: "Step 1 " }],
                },
              });
              proc.sendFrame({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "text_delta", text: "Hello " },
                },
              });
              // Cumulative assistant snapshot repeating both thinking and text, plus un-streamed suffixes
              proc.sendFrame({
                type: "assistant",
                message: {
                  id: "msg-cum-1",
                  role: "assistant",
                  content: [
                    { type: "thinking", thinking: "Step 1 done." },
                    { type: "text", text: "Hello world!" },
                  ],
                },
              });
              // Duplicate final assistant snapshot with the exact same message.id must emit nothing
              proc.sendFrame({
                type: "assistant",
                message: {
                  id: "msg-cum-1",
                  role: "assistant",
                  content: [
                    { type: "thinking", thinking: "Step 1 done." },
                    { type: "text", text: "Hello world!" },
                  ],
                },
              });
              proc.sendFrame({
                type: "result",
                is_error: false,
                result: "Hello world!",
              });
            }
          },
        }),
    });

    const out = await adapter.prompt("hi");
    expect(out).toBe("Hello world!");
    expect(
      events
        .filter((e): e is Extract<BotEngineEvent, { type: "thinking_delta" }> => e.type === "thinking_delta")
        .map((e) => e.delta),
    ).toEqual(["Step 1 ", "done."]);
    expect(
      events
        .filter((e): e is Extract<BotEngineEvent, { type: "text_delta" }> => e.type === "text_delta")
        .map((e) => e.delta),
    ).toEqual(["Hello ", "world!"]);
  });

  it("synthesizes error tool_end for un-ended tool calls on abort and mid-turn crash", async () => {
    const { adapter, events } = await createHarness({
      onSpawn: (idx) =>
        new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              const reqId = String(msg.request_id);
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(reqId, DEFAULT_INIT_RESPONSE);
              } else if (req.subtype === "interrupt") {
                proc.sendControlSuccess(reqId, {});
                proc.sendFrame({ type: "result", is_error: false, result: "" });
              }
            } else if (msg.type === "user") {
              if (idx === 0) {
                proc.sendFrame({
                  type: "stream_event",
                  event: {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "tool_use", id: "toolu_done", name: "Read" },
                  },
                });
                proc.sendFrame({
                  type: "user",
                  message: {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "toolu_done", content: "ok", is_error: false }],
                  },
                });
                proc.sendFrame({
                  type: "stream_event",
                  event: {
                    type: "content_block_start",
                    index: 1,
                    content_block: { type: "tool_use", id: "toolu_abort", name: "Bash" },
                  },
                });
              } else {
                proc.sendFrame({
                  type: "stream_event",
                  event: {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "tool_use", id: "toolu_crash", name: "Bash" },
                  },
                });
                proc.emitExit(1, null);
              }
            }
          },
        }),
    });

    // 1) Abort synthesizes tool_end only for toolu_abort before turn_end
    const p1 = adapter.prompt("abort with open tool");
    const p1Expect = expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "tool_start" && e.toolCallId === "toolu_abort")).toBe(true);
    });
    await adapter.abort();
    await p1Expect;

    const synthAbortIdx = events.findIndex(
      (e) => e.type === "tool_end" && e.toolCallId === "toolu_abort",
    );
    const turnEndAbortIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "aborted");
    expect(synthAbortIdx).toBeGreaterThan(-1);
    expect(turnEndAbortIdx).toBeGreaterThan(synthAbortIdx);
    expect(events[synthAbortIdx]).toEqual({
      type: "tool_end",
      toolName: "Bash",
      toolCallId: "toolu_abort",
      isError: true,
      resultText: "已中止",
    });

    // 2) Crash synthesizes tool_end for toolu_crash before turn_end
    await adapter.resetSession();
    events.length = 0;
    await expect(adapter.prompt("crash with open tool")).rejects.toThrow(/code=1/);
    const synthCrashIdx = events.findIndex(
      (e) => e.type === "tool_end" && e.toolCallId === "toolu_crash",
    );
    const turnEndCrashIdx = events.findIndex((e) => e.type === "turn_end" && e.outcome === "error");
    expect(synthCrashIdx).toBeGreaterThan(-1);
    expect(turnEndCrashIdx).toBeGreaterThan(synthCrashIdx);
    expect(events[synthCrashIdx]).toEqual({
      type: "tool_end",
      toolName: "Bash",
      toolCallId: "toolu_crash",
      isError: true,
      resultText: "已中止",
    });
  });

  it("returns false without emitting interaction_resolved when respondInteraction writes to a dead process", async () => {
    let activeProc: FakeClaudeProcess | undefined;
    const { adapter, events } = await createHarness({
      onSpawn: () => {
        activeProc = new FakeClaudeProcess({
          onMessage: (msg, proc) => {
            if (msg.type === "control_request") {
              const req = msg.request as JsonObject;
              if (req.subtype === "initialize") {
                proc.sendControlSuccess(String(msg.request_id), DEFAULT_INIT_RESPONSE);
              }
            } else if (msg.type === "user") {
              proc.sendFrame({
                type: "control_request",
                request_id: "perm-dead-stdin",
                request: {
                  subtype: "can_use_tool",
                  tool_name: "Bash",
                  input: { command: "echo test" },
                },
              });
            }
          },
        });
        return activeProc;
      },
    });

    const promptPromise = adapter.prompt("dead proc interaction");
    const promptExpect = expect(promptPromise).rejects.toThrow(/code=1/);
    await vi.waitFor(() => {
      expect(
        events.some(
          (e) => e.type === "interaction_request" && e.request.requestId === "perm-dead-stdin",
        ),
      ).toBe(true);
    });

    // Close/destroy stdin before exit fires -> writeJsonLine throws
    activeProc!.stdin.destroy();
    const responded = await adapter.respondInteraction("perm-dead-stdin", {
      decision: "confirm",
      confirmed: true,
    });
    expect(responded).toBe(false);
    expect(
      events.some((e) => e.type === "interaction_resolved" && e.requestId === "perm-dead-stdin"),
    ).toBe(false);

    // Process exit cleans up pending interactions and emits interaction_resolved
    activeProc!.emitExit(1, null);
    await promptExpect;
    expect(
      events.some((e) => e.type === "interaction_resolved" && e.requestId === "perm-dead-stdin"),
    ).toBe(true);
  });
});
