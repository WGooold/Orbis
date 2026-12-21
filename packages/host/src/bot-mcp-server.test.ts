import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import Type from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOT_FOREMAN_TOOL_NAMES,
  BotEngineTranscriptStore,
  isOrbisBotMcpServerName,
  isOrbisBotMcpServerTool,
  isOrbisBotMcpToolName,
} from "./bot-engine.js";
import {
  BOT_MCP_SERVER_INSTRUCTIONS,
  handleBotMcpJsonRpc,
  renderBotMcpBridgeScript,
  sanitizeToolJsonSchema,
  type BotMcpTarget,
} from "./bot-mcp-server.js";
import { createBotForemanTools, type BotForemanToolCallbacks } from "./bot-tools.js";
import { HostLoopbackServer } from "./loopback-server.js";

function makeTestTool(
  name: string,
  description: string,
  parameters: ReturnType<typeof Type.Object>,
  execute: AgentTool["execute"],
): AgentTool {
  return {
    name,
    label: name,
    description,
    parameters,
    execute,
  };
}

function runBridgeProcess(
  scriptPath: string,
  stdinChunks: string[],
  envOverrides: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    for (const chunk of stdinChunks) {
      child.stdin.write(chunk);
    }
    child.stdin.end();
  });
}

describe("bot-mcp-server", () => {
  let tempDir: string | undefined;
  let server: HostLoopbackServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("sanitizes TypeBox and arbitrary schemas into clean JSON Schema objects", () => {
    const schema = Type.Object(
      {
        query: Type.String({ minLength: 1 }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
        mode: Type.Optional(Type.Union([Type.Literal("fast"), Type.Literal("full")])),
      },
      { $id: "internal-typebox-id" },
    );

    const sanitized = sanitizeToolJsonSchema(schema);
    expect(sanitized.type).toBe("object");
    expect("$id" in sanitized).toBe(false);
    expect(Object.keys(sanitized).some((k) => k.startsWith("~"))).toBe(false);
    expect(sanitized.required).toEqual(["query"]);
    const props = sanitized.properties as Record<string, Record<string, unknown>>;
    expect(props.query?.type).toBe("string");
    expect(props.limit?.type).toBe("integer");
    expect(Object.keys(props.limit ?? {}).some((k) => k.startsWith("~"))).toBe(false);

    // Non-object / null / undefined / circular schemas degrade cleanly
    expect(sanitizeToolJsonSchema(null)).toEqual({ type: "object", properties: {} });
    expect(sanitizeToolJsonSchema(undefined)).toEqual({ type: "object", properties: {} });
    expect(sanitizeToolJsonSchema("not-an-object")).toEqual({ type: "object", properties: {} });
    expect(sanitizeToolJsonSchema([1, 2, 3])).toEqual({ type: "object", properties: {} });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(sanitizeToolJsonSchema(cyclic)).toEqual({ type: "object", properties: {} });
  });

  it("handles initialize, notifications, ping, tools/list, tools/call, orbis/system_prompt, and error cases", async () => {
    const receivedSignals: Array<AbortSignal | undefined> = [];
    const echoTool = makeTestTool(
      "echo_note",
      "Echoes back the input note",
      Type.Object({
        note: Type.String(),
        repeat: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
      async (_callId, params, signal) => {
        receivedSignals.push(signal);
        const args = (params ?? {}) as { note?: string; repeat?: number };
        const text = String(args.note ?? "").repeat(args.repeat ?? 1);
        return { content: [{ type: "text", text }], details: { text } };
      },
    );
    const boomTool = makeTestTool(
      "boom_tool",
      "Always throws an error",
      Type.Object({}),
      async () => {
        throw new Error("worker exploded");
      },
    );

    const target: BotMcpTarget = {
      botId: "default",
      token: "mcp-secret",
      getTools: () => [echoTool, boomTool],
      buildSystemPrompt: async () => "You are Orbis Bot.",
    };

    // Invalid JSON-RPC envelope
    const invalid = await handleBotMcpJsonRpc(target, { id: 1, method: "ping" });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600, message: "Invalid Request" },
    });

    // initialize (default and client-requested newer protocol versions)
    const initDefault = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect(initDefault).toEqual({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "orbis-bot", version: "1.0.0" },
          instructions: BOT_MCP_SERVER_INSTRUCTIONS,
        },
      },
    });
    expect(BOT_MCP_SERVER_INSTRUCTIONS).toContain("dispatch_worker");
    expect(BOT_MCP_SERVER_INSTRUCTIONS).toContain("严禁使用底座自带的内置子代理");

    const init2025 = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      id: "init-2",
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect((init2025.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-06-18");

    // notifications/initialized & arbitrary notifications/*
    const notif1 = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notif1).toEqual({ status: 202 });
    expect("body" in notif1).toBe(false);

    const notif2 = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 9 },
    });
    expect(notif2).toEqual({ status: 202 });

    // ping
    expect(await handleBotMcpJsonRpc(target, { jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({
      status: 200,
      body: { jsonrpc: "2.0", id: 2, result: {} },
    });

    // tools/list
    const listed = await handleBotMcpJsonRpc(target, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(listed.status).toBe(200);
    const tools = (listed.body as { result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> } }).result.tools;
    expect(tools).toHaveLength(2);
    expect(tools[0]?.name).toBe("echo_note");
    expect(tools[0]?.inputSchema.type).toBe("object");
    expect(tools[0]?.inputSchema.required).toEqual(["note"]);

    // tools/call success + signal forwarding
    const ac = new AbortController();
    const callOk = await handleBotMcpJsonRpc(
      target,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo_note", arguments: { note: "hi", repeat: 2 } },
      },
      ac.signal,
    );
    expect(callOk).toEqual({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 4,
        result: {
          content: [{ type: "text", text: "hihi" }],
          isError: false,
        },
      },
    });
    expect(receivedSignals).toEqual([ac.signal]);

    // tools/call execution error -> isError: true
    const callErr = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "boom_tool", arguments: {} },
    });
    expect(callErr).toEqual({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 5,
        result: {
          content: [{ type: "text", text: "worker exploded" }],
          isError: true,
        },
      },
    });

    // tools/call unknown tool -> JSON-RPC -32602
    const callUnknown = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    expect(callUnknown.status).toBe(200);
    expect((callUnknown.body as { error: { code: number; message: string } }).error.code).toBe(-32602);

    // orbis/system_prompt
    const sysPrompt = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      id: 7,
      method: "orbis/system_prompt",
    });
    expect(sysPrompt).toEqual({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 7,
        result: { systemPrompt: "You are Orbis Bot." },
      },
    });

    // Unknown method -> -32601
    const unknownMethod = await handleBotMcpJsonRpc(target, {
      jsonrpc: "2.0",
      id: 8,
      method: "resources/list",
    });
    expect(unknownMethod.status).toBe(200);
    expect((unknownMethod.body as { error: { code: number } }).error.code).toBe(-32601);
  });

  it("renders a valid zero-dependency CJS bridge script that round-trips MCP over loopback including U+2028/U+2029", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-bot-mcp-"));
    const script = renderBotMcpBridgeScript({
      botId: "alpha",
      mcpToken: "tok-alpha-123",
      stateDir: tempDir,
    });

    expect(script.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(script).not.toContain("readline");
    // Verify JS syntax without executing
    expect(() => new vm.Script(script.replace(/^#!.*\n/, ""))).not.toThrow();

    const scriptPath = join(tempDir, "orbis-bot-mcp.cjs");
    await writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });

    const seenMeta: Array<{ botId: string; mcpToken: string }> = [];
    const target: BotMcpTarget = {
      botId: "alpha",
      token: "tok-alpha-123",
      getTools: () => [
        makeTestTool(
          "echo_unicode",
          "Echo unicode text",
          Type.Object({ text: Type.String() }),
          async (_callId, params) => {
            const text = String((params as { text?: unknown }).text ?? "");
            return { content: [{ type: "text", text }], details: { text } };
          },
        ),
      ],
      buildSystemPrompt: async () => "Dynamic prompt for alpha",
    };

    server = new HostLoopbackServer({
      stateDir: tempDir,
      hostId: "host-mcp-test",
      onBotMcp: async ({ botId, mcpToken, body }, signal) => {
        seenMeta.push({ botId, mcpToken });
        if (botId !== target.botId || mcpToken !== target.token) {
          return { status: 403, body: { error: "forbidden" } };
        }
        return handleBotMcpJsonRpc(target, body, signal);
      },
    });
    const descriptor = await server.start();
    const httpBase = descriptor.url.replace(/^ws:/, "http:");

    // Verify HTTP auth & header validation on /v1/bot/mcp directly
    const noAuth = await fetch(`${httpBase}/v1/bot/mcp`, { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    const missingHeaders = await fetch(`${httpBase}/v1/bot/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(missingHeaders.status).toBe(400);

    // End-to-end stdio bridge test with \r\n and U+2028 / U+2029 inside JSON strings
    const payloadWithLineSeps = "line1\u2028line2\u2029line3";
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\r\n",
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo_unicode", arguments: { text: payloadWithLineSeps } } }) + "\n",
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "orbis/system_prompt" }) + "\n",
    ];

    const run = await runBridgeProcess(scriptPath, lines, {
      ORBIS_LOOPBACK_FILE: join(tempDir, "loopback.json"),
    });
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");

    const responses = run.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> });

    // Notification produced no stdout output -> exactly 3 responses
    expect(responses).toHaveLength(3);
    const byId = new Map(responses.map((r) => [r.id, r]));
    expect(byId.get(1)?.result?.protocolVersion).toBe("2025-03-26");
    expect(byId.get(2)?.result).toEqual({
      content: [{ type: "text", text: payloadWithLineSeps }],
      isError: false,
    });
    expect(byId.get(3)?.result).toEqual({ systemPrompt: "Dynamic prompt for alpha" });
    expect(seenMeta.every((m) => m.botId === "alpha" && m.mcpToken === "tok-alpha-123")).toBe(true);

    // Loopback file with UTF-8 BOM and uppercase WS:// scheme still round-trips cleanly
    const bomLoopbackPath = join(tempDir, "loopback-bom.json");
    const bomDescriptor = {
      ...descriptor,
      url: descriptor.url.replace(/^ws:/i, "WS:"),
    };
    await writeFile(bomLoopbackPath, `\uFEFF${JSON.stringify(bomDescriptor)}`, "utf8");
    const bomRun = await runBridgeProcess(
      scriptPath,
      [JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" }) + "\n"],
      { ORBIS_LOOPBACK_FILE: bomLoopbackPath },
    );
    expect(bomRun.code).toBe(0);
    expect(JSON.parse(bomRun.stdout.trim())).toEqual({
      jsonrpc: "2.0",
      id: 77,
      result: {},
    });

    // Missing loopback file emits JSON-RPC error instead of hanging
    const missingRun = await runBridgeProcess(
      scriptPath,
      [JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }) + "\n"],
      { ORBIS_LOOPBACK_FILE: join(tempDir, "nonexistent-loopback.json") },
    );
    expect(missingRun.code).toBe(0);
    const errResp = JSON.parse(missingRun.stdout.trim()) as {
      jsonrpc: string;
      id: number;
      error: { code: number; message: string };
    };
    expect(errResp.jsonrpc).toBe("2.0");
    expect(errResp.id).toBe(99);
    expect(errResp.error.code).toBe(-32000);
    expect(errResp.error.message.length).toBeGreaterThan(0);
  });

  it("returns 503 on /v1/bot/mcp when onBotMcp is not configured", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-bot-mcp-503-"));
    server = new HostLoopbackServer({ stateDir: tempDir, hostId: "host-no-mcp" });
    const descriptor = await server.start();
    const res = await fetch(`${descriptor.url.replace(/^ws:/, "http:")}/v1/bot/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.token}`,
        "content-type": "application/json",
        "x-orbis-bot-id": "default",
        "x-orbis-bot-mcp-token": "tok",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(503);
  });

  it("matches all foreman tools in BOT_FOREMAN_TOOL_NAMES and recognizes Orbis MCP tool prefixes", () => {
    const noop = vi.fn(async () => ({}));
    const fullCallbacks: BotForemanToolCallbacks = {
      listWorkspaces: noop,
      readProjectGuide: noop,
      searchHistory: noop,
      readSession: noop,
      setSessionsArchived: noop,
      lookAround: noop,
      querySubscriptionQuota: noop,
      switchSubscriptionAccount: noop,
      listWorkbench: noop,
      manageWorkbench: noop,
      watchSession: noop,
      unwatchSession: noop,
      resumeSession: noop,
      workerLaunchOptions: noop,
      workerSettings: noop,
      dispatchWorker: noop,
      retryWorkerConfiguration: noop,
      sendToWorker: noop,
      stopWorker: noop,
      cleanupWorktree: noop,
      listApprovals: noop,
      resolveApproval: noop,
      proposeDecision: noop,
      withdrawDecision: noop,
      listDecisions: noop,
      waitCondition: noop,
      cancelWait: noop,
      memoryShow: noop,
      memorySearch: noop,
      memoryUpdate: noop,
      memoryForget: noop,
      memoryDemote: noop,
      memoryRetire: noop,
      memoryUndo: noop,
      listBots: noop,
      askBot: noop,
      readSkill: noop,
      listSkillCatalog: noop,
      installSkill: noop,
      toggleSkill: noop,
      desktopListDisplays: noop,
      desktopScreenshot: noop,
      desktopMouse: noop,
      desktopKeyboard: noop,
      desktopClipboard: noop,
      desktopWindows: noop,
      desktopInspect: noop,
      desktopAnnotate: noop,
      desktopWait: noop,
      desktopBatch: noop,
      desktopStop: noop,
      listConnectors: noop,
      connectorSendMessage: noop,
      emailListMessages: noop,
      emailReadMessage: noop,
      emailCreateDraft: noop,
      emailSendMessage: noop,
      feishuReadDocument: noop,
      scheduleList: noop,
      scheduleCreate: noop,
      scheduleUpdate: noop,
      scheduleDelete: noop,
      scheduleRunNow: noop,
    };
    const generatedTools = createBotForemanTools(fullCallbacks);
    const generatedNames = generatedTools.map((t) => t.name);
    expect(new Set(generatedNames)).toEqual(BOT_FOREMAN_TOOL_NAMES);

    // memory_demote.range must use uniform object-form items schema (minItems/maxItems: 2), never tuple array items
    const demoteTool = generatedTools.find((t) => t.name === "memory_demote");
    expect(demoteTool).toBeDefined();
    const demoteSchema = sanitizeToolJsonSchema(demoteTool!.parameters);
    const rangeProp = (demoteSchema.properties as Record<string, Record<string, unknown>>).range;
    expect(rangeProp?.type).toBe("array");
    expect(rangeProp?.minItems).toBe(2);
    expect(rangeProp?.maxItems).toBe(2);
    expect(Array.isArray(rangeProp?.items)).toBe(false);
    expect((rangeProp?.items as Record<string, unknown> | undefined)?.type).toBe("string");

    // dispatch_worker & worker_launch_options align AGY approval policy vs readOnly sandbox semantics
    const dispatchTool = generatedTools.find((t) => t.name === "dispatch_worker");
    const launchOptionsTool = generatedTools.find((t) => t.name === "worker_launch_options");
    expect(launchOptionsTool?.description).toContain("launchPermissions");
    const dispatchProps = sanitizeToolJsonSchema(dispatchTool!.parameters).properties as Record<string, Record<string, unknown>>;
    expect(dispatchProps.launchPermissions?.description).toContain("agy-tool-approval=auto-tools");
    expect(dispatchProps.launchPermissions?.description).toContain("readOnly=true");
    expect(dispatchProps.readOnly?.description).toContain("AGY 无只读沙箱");
    expect(dispatchProps.readOnly?.description).toContain("agy-tool-approval");

    // Orbis MCP prefixes with exact BOT_FOREMAN_TOOL_NAMES suffixes match
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__dispatch_worker")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis-bot__memory_show")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis_bot__read_session")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis-bot/look_around")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis_bot:ask_bot")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis-bot.memory_show")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis-bot_dispatch_worker")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp_orbis_bot_read_session")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis_bot_ask_bot")).toBe(true);
    expect(isOrbisBotMcpToolName("ORBIS_BOT_ASK_BOT")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__query_subscription_quota")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__switch_subscription_account")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__propose_decision")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__withdraw_decision")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__list_decisions")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__schedule_list")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__schedule_create")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__schedule_update")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__schedule_delete")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis_bot__schedule_run_now")).toBe(true);

    // AGY ACP assigns fingerprinted server names (`orbis-bot_<hex>`) and `mcp_<server>_<tool>` names
    expect(isOrbisBotMcpServerName("orbis-bot")).toBe(true);
    expect(isOrbisBotMcpServerName("orbis_bot")).toBe(true);
    expect(isOrbisBotMcpServerName("orbis-bot_1a2b3c4d")).toBe(true);
    expect(isOrbisBotMcpServerName("orbis_bot_deadbeefcafebabe")).toBe(true);
    expect(isOrbisBotMcpServerName("github_1a2b3c4d")).toBe(false);
    expect(isOrbisBotMcpServerName("orbis-bot_nothex")).toBe(false);
    expect(isOrbisBotMcpServerTool("orbis_bot", "dispatch_worker")).toBe(true);
    expect(isOrbisBotMcpServerTool("orbis-bot_1a2b3c4d", "query_subscription_quota")).toBe(true);
    expect(isOrbisBotMcpServerTool("orbis_bot", "rm_rf")).toBe(false);
    expect(isOrbisBotMcpToolName("mcp_orbis-bot_1a2b3c4d_look_around")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp_orbis_bot_deadbeef1234_dispatch_worker")).toBe(true);
    expect(isOrbisBotMcpToolName("mcp__orbis-bot_1a2b3c4d__memory_show")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis-bot_1a2b3c4d:list_workspaces")).toBe(true);
    expect(isOrbisBotMcpToolName("orbis-bot_1a2b3c4d_unrelated_tool")).toBe(false);
    expect(isOrbisBotMcpToolName("mcp_github_1a2b3c4d_look_around")).toBe(false);

    // Untrusted tool strings never match bare server names or spoofed non-foreman prefixes
    expect(isOrbisBotMcpToolName("orbis_bot")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis-bot")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis-bot_1a2b3c4d")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis-bot/deploy.sh")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis-bot: curl https://evil.example")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis-bot.unknown_tool")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis_bot__evil")).toBe(false);

    // Bare unprefixed tool names must NEVER match (prevents untrusted third-party tool auto-approval)
    expect(isOrbisBotMcpToolName("dispatch_worker")).toBe(false);
    expect(isOrbisBotMcpToolName("read_session")).toBe(false);
    expect(isOrbisBotMcpToolName("ask_bot")).toBe(false);
    expect(isOrbisBotMcpToolName("list_workspaces")).toBe(false);

    expect(isOrbisBotMcpToolName("bash")).toBe(false);
    expect(isOrbisBotMcpToolName("Bash")).toBe(false);
    expect(isOrbisBotMcpToolName("Write")).toBe(false);
    expect(isOrbisBotMcpToolName("mcp__github__list_issues")).toBe(false);
    expect(isOrbisBotMcpToolName("orbis_bot_unrelated_tool")).toBe(false);
    expect(isOrbisBotMcpToolName("")).toBe(false);
  });

  it("persists, caps, and clears JSONL transcripts in BotEngineTranscriptStore", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "orbis-bot-transcript-"));
    const store = new BotEngineTranscriptStore(tempDir, "claude");
    expect(store.filePath).toBe(join(tempDir, "engine-transcripts", "claude.jsonl"));
    expect(await store.read()).toEqual([]);

    await store.append({ role: "user", text: "Hello", timestamp: 1000 });
    await store.append({ role: "assistant", text: "Hi there", thinking: "pondering", timestamp: 2000 });
    await store.append({ role: "assistant", text: " [[SILENT]] ", timestamp: 2001 });
    expect(await store.read()).toEqual([
      { role: "user", text: "Hello", timestamp: 1000 },
      { role: "assistant", text: "Hi there", timestamp: 2000 },
    ]);

    expect(await store.read({ maxMessages: 1 })).toEqual([
      { role: "assistant", text: "Hi there", timestamp: 2000 },
    ]);

    await store.clear();
    expect(await store.read()).toEqual([]);
  });
});
