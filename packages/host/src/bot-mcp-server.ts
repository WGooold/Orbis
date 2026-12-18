import { BOT_DECISION_RULE, BOT_DISPATCH_RULE } from "./bot-preamble.js";
import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";

export interface BotMcpTarget {
  botId: string;
  token: string;
  getTools: () => AgentTool[];
  buildSystemPrompt: () => Promise<string>;
  getInstructions?: () => string;
}

export const BOT_MCP_SERVER_INSTRUCTIONS = [
  "Orbis Bot 平台编排服务器：为当前总管提供直连用户手机端工作台的派工、监控、审批、等待与记忆原语。",
  BOT_DISPATCH_RULE,
  "完工后由 Host 自动唤醒核验；严禁使用底座自带的内置子代理（如 Agent/Task/subagent）替代 dispatch_worker。",
  BOT_DECISION_RULE,
  "需要定时复查、跨天周期/单次定时任务、等待命令结果、纳管电脑已有会话、跨 Bot 协作、异步决策卡或整理工作台时，主动调用 wait_condition / schedule_create / schedule_list / schedule_update / schedule_delete / schedule_run_now / watch_session / ask_bot / propose_decision / manage_workbench / cleanup_worktree，禁止 sleep 轮询。",
].join("\n");

const DEFAULT_MCP_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripSchemaQuirks(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripSchemaQuirks);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "$id" || key.startsWith("~")) continue;
      out[key] = stripSchemaQuirks(entry);
    }
    return out;
  }
  return value;
}

/**
 * Converts a TypeBox / JSON Schema definition into a clean MCP-compatible JSON Schema object,
 * stripping `$id` and TypeBox internal `~*` markers and guaranteeing `{ type: "object", properties }`.
 */
export function sanitizeToolJsonSchema(schema: unknown): Record<string, unknown> {
  let cloned: unknown;
  try {
    const serialized = JSON.stringify(schema);
    cloned = serialized !== undefined ? (JSON.parse(serialized) as unknown) : null;
  } catch {
    cloned = null;
  }

  const cleaned = stripSchemaQuirks(cloned);
  if (!isPlainObject(cleaned)) {
    return { type: "object", properties: {} };
  }

  const properties = isPlainObject(cleaned.properties) ? cleaned.properties : {};
  const out: Record<string, unknown> = {
    ...cleaned,
    type: "object",
    properties,
  };
  if ("required" in out && (!Array.isArray(out.required) || out.required.length === 0)) {
    delete out.required;
  }
  return out;
}

function extractJsonRpcId(body: unknown): string | number | null {
  if (!isPlainObject(body)) return null;
  const id = body.id;
  if (typeof id === "string" || typeof id === "number" || id === null) return id;
  return null;
}

function jsonRpcError(
  status: number,
  id: string | number | null,
  code: number,
  message: string,
): { status: number; body: unknown } {
  return {
    status,
    body: {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    },
  };
}

function normalizeMcpContent(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const items: Array<Record<string, unknown>> = [];
  for (const block of raw) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      items.push({ type: "text", text: block.text });
    } else if (
      isPlainObject(block) &&
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      items.push({ type: "image", data: block.data, mimeType: block.mimeType });
    } else if (block !== undefined) {
      items.push({ type: "text", text: typeof block === "string" ? block : JSON.stringify(block) });
    }
  }
  return items;
}

/**
 * Pure JSON-RPC 2.0 MCP handler wrapping a Bot's live `AgentTool[]` registry and dynamic system prompt builder.
 */
export async function handleBotMcpJsonRpc(
  target: BotMcpTarget,
  body: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; body?: unknown }> {
  if (!isPlainObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method.trim()) {
    return jsonRpcError(400, extractJsonRpcId(body), -32600, "Invalid Request");
  }

  const method = body.method;
  const hasId = Object.prototype.hasOwnProperty.call(body, "id") && body.id !== undefined;
  const id = extractJsonRpcId(body);
  const params = body.params;

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    if (!hasId) {
      return { status: 202 };
    }
    return {
      status: 200,
      body: { jsonrpc: "2.0", id, result: {} },
    };
  }

  if (method === "initialize") {
    const requestedVersion =
      isPlainObject(params) && typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : undefined;
    const protocolVersion =
      requestedVersion && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION;
    const instructions = target.getInstructions?.().trim() || BOT_MCP_SERVER_INSTRUCTIONS;
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "orbis-bot",
            version: "1.0.0",
          },
          instructions,
        },
      },
    };
  }

  if (method === "ping") {
    return {
      status: 200,
      body: { jsonrpc: "2.0", id, result: {} },
    };
  }

  if (method === "tools/list") {
    const tools = target.getTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: sanitizeToolJsonSchema(tool.parameters),
    }));
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: { tools },
      },
    };
  }

  if (method === "tools/call") {
    if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
      return jsonRpcError(200, id, -32602, "Invalid params: missing tool name");
    }
    const toolName = params.name;
    const tool = target.getTools().find((candidate) => candidate.name === toolName);
    if (!tool) {
      return jsonRpcError(200, id, -32602, `Unknown tool: ${toolName}`);
    }

    const rawArgs = params.arguments;
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      return jsonRpcError(200, id, -32602, "Invalid params: arguments must be an object");
    }
    const toolArgs: Record<string, unknown> = rawArgs ?? {};
    const callId = `mcp-${randomUUID()}`;

    try {
      const result = await tool.execute(callId, toolArgs, signal);
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            content: normalizeMcpContent(result?.content),
            isError: Boolean(result?.isError),
          },
        },
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: errorMessage }],
            isError: true,
          },
        },
      };
    }
  }

  if (method === "orbis/system_prompt") {
    try {
      const systemPrompt = await target.buildSystemPrompt();
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { systemPrompt },
        },
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return jsonRpcError(200, id, -32603, errorMessage || "Failed to build system prompt");
    }
  }

  if (!hasId) {
    return { status: 202 };
  }
  return jsonRpcError(200, id, -32601, `Method not found: ${method}`);
}

/**
 * Renders a self-contained zero-dependency CommonJS stdio-to-HTTP MCP bridge script
 * placed at `<botHome>/bin/orbis-bot-mcp.cjs`.
 */
export function renderBotMcpBridgeScript(input: {
  botId: string;
  mcpToken: string;
  stateDir: string;
}): string {
  return [
    "#!/usr/bin/env node",
    "'use strict';",
    "const { readFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    "",
    `const BOT_ID = ${JSON.stringify(input.botId)};`,
    `const MCP_TOKEN = ${JSON.stringify(input.mcpToken)};`,
    `const STATE_DIR = ${JSON.stringify(input.stateDir)};`,
    "const REQUEST_TIMEOUT_MS = 120000;",
    "const STDIN_CLOSE_GRACE_MS = 5000;",
    "",
    "let buffer = '';",
    "let inFlight = 0;",
    "let stdinEnded = false;",
    "let shuttingDown = false;",
    "let shutdownTimer = null;",
    "const activeControllers = new Set();",
    "",
    "function abortAllInFlight() {",
    "  shuttingDown = true;",
    "  for (const controller of activeControllers) {",
    "    try {",
    "      controller.abort();",
    "    } catch {}",
    "  }",
    "  activeControllers.clear();",
    "}",
    "",
    "process.stdout.on('error', () => { abortAllInFlight(); });",
    "process.stdout.on('close', () => { abortAllInFlight(); });",
    "process.stdin.on('error', () => {});",
    "process.on('SIGTERM', () => { abortAllInFlight(); });",
    "process.on('SIGINT', () => { abortAllInFlight(); });",
    "",
    "function writeJsonLine(payload) {",
    "  try {",
    "    process.stdout.write(JSON.stringify(payload) + '\\n');",
    "  } catch {}",
    "}",
    "",
    "function maybeExit() {",
    "  if (stdinEnded && inFlight === 0) {",
    "    if (shutdownTimer !== null) {",
    "      clearTimeout(shutdownTimer);",
    "      shutdownTimer = null;",
    "    }",
    "    process.exitCode = 0;",
    "  }",
    "}",
    "",
    "function readLoopbackDescriptor() {",
    "  const filePath = process.env.ORBIS_LOOPBACK_FILE || join(STATE_DIR, 'loopback.json');",
    "  const raw = readFileSync(filePath, 'utf8').replace(/^\\uFEFF/u, '');",
    "  const desc = JSON.parse(raw);",
    "  if (!desc || typeof desc.url !== 'string' || typeof desc.token !== 'string') {",
    "    throw new Error('Invalid Orbis Host loopback descriptor');",
    "  }",
    "  const httpOrigin = desc.url.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\\/+$/, '');",
    "  return { httpOrigin, token: desc.token };",
    "}",
    "",
    "async function handleLine(line) {",
    "  let message;",
    "  try {",
    "    message = JSON.parse(line);",
    "  } catch (err) {",
    "    writeJsonLine({",
    "      jsonrpc: '2.0',",
    "      id: null,",
    "      error: { code: -32700, message: err instanceof Error ? err.message : String(err) },",
    "    });",
    "    return;",
    "  }",
    "  const hasId =",
    "    message !== null &&",
    "    typeof message === 'object' &&",
    "    !Array.isArray(message) &&",
    "    Object.prototype.hasOwnProperty.call(message, 'id') &&",
    "    message.id !== undefined;",
    "",
    "  if (shuttingDown) return;",
    "  const controller = new AbortController();",
    "  activeControllers.add(controller);",
    "  const timeout = setTimeout(() => {",
    "    try {",
    "      controller.abort();",
    "    } catch {}",
    "  }, REQUEST_TIMEOUT_MS);",
    "  if (typeof timeout.unref === 'function') timeout.unref();",
    "",
    "  try {",
    "    const { httpOrigin, token } = readLoopbackDescriptor();",
    "    const res = await fetch(`${httpOrigin}/v1/bot/mcp`, {",
    "      method: 'POST',",
    "      headers: {",
    "        'content-type': 'application/json',",
    "        authorization: `Bearer ${token}`,",
    "        'x-orbis-bot-id': BOT_ID,",
    "        'x-orbis-bot-mcp-token': MCP_TOKEN,",
    "      },",
    "      body: JSON.stringify(message),",
    "      signal: controller.signal,",
    "    });",
    "    if (res.status === 202) return;",
    "    const text = await res.text();",
    "    if (!text.trim()) return;",
    "    let parsed;",
    "    try {",
    "      parsed = JSON.parse(text);",
    "    } catch {",
    "      if (hasId) {",
    "        writeJsonLine({",
    "          jsonrpc: '2.0',",
    "          id: message.id,",
    "          error: { code: -32000, message: `Invalid response from Orbis Host (HTTP ${res.status})` },",
    "        });",
    "      }",
    "      return;",
    "    }",
    "    if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0') {",
    "      writeJsonLine(parsed);",
    "    } else if (hasId) {",
    "      const errMsg =",
    "        parsed && typeof parsed === 'object' && typeof parsed.error === 'string'",
    "          ? parsed.error",
    "          : `Orbis Host MCP error (HTTP ${res.status})`;",
    "      writeJsonLine({",
    "        jsonrpc: '2.0',",
    "        id: message.id,",
    "        error: { code: -32000, message: errMsg },",
    "      });",
    "    }",
    "  } catch (err) {",
    "    if (hasId && !shuttingDown) {",
    "      writeJsonLine({",
    "        jsonrpc: '2.0',",
    "        id: message.id,",
    "        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },",
    "      });",
    "    }",
    "  } finally {",
    "    clearTimeout(timeout);",
    "    activeControllers.delete(controller);",
    "  }",
    "}",
    "",
    "function dispatchLine(line) {",
    "  inFlight += 1;",
    "  Promise.resolve()",
    "    .then(() => handleLine(line))",
    "    .finally(() => {",
    "      inFlight -= 1;",
    "      maybeExit();",
    "    });",
    "}",
    "",
    "function drainBuffer(flush) {",
    "  while (true) {",
    "    const newlineIndex = buffer.indexOf('\\n');",
    "    if (newlineIndex < 0) break;",
    "    let rawLine = buffer.slice(0, newlineIndex);",
    "    buffer = buffer.slice(newlineIndex + 1);",
    "    if (rawLine.endsWith('\\r')) rawLine = rawLine.slice(0, -1);",
    "    if (rawLine.trim()) dispatchLine(rawLine);",
    "  }",
    "  if (flush && buffer.trim()) {",
    "    let tail = buffer;",
    "    buffer = '';",
    "    if (tail.endsWith('\\r')) tail = tail.slice(0, -1);",
    "    if (tail.trim()) dispatchLine(tail);",
    "  }",
    "}",
    "",
    "function onStdinClosed() {",
    "  if (stdinEnded) return;",
    "  drainBuffer(true);",
    "  stdinEnded = true;",
    "  if (inFlight > 0 && shutdownTimer === null) {",
    "    shutdownTimer = setTimeout(() => {",
    "      shutdownTimer = null;",
    "      abortAllInFlight();",
    "    }, STDIN_CLOSE_GRACE_MS);",
    "    if (typeof shutdownTimer.unref === 'function') shutdownTimer.unref();",
    "  }",
    "  maybeExit();",
    "}",
    "",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  drainBuffer(false);",
    "});",
    "process.stdin.on('end', onStdinClosed);",
    "process.stdin.on('close', onStdinClosed);",
    "process.stdin.resume();",
    "",
  ].join("\n");
}
