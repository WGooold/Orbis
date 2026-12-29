import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolContentStore } from "@orbis/runtime-bridge";
import { RUNTIME_VIEW_CLOSE_CAPABILITY, type RuntimeEvent, type ToolContentReadRequest, type ToolContentLocator } from "@orbis/protocol";
import {
  clearGeminiWebBrowserCache,
  detectInstalledChromiumBrowsers,
  inspectRegisteredGeminiWebExtension,
  openChromiumBrowserUrl,
  parseGeminiWebBrowserKind,
  spawnDetachedGuiProcess,
} from "./gemini-web-browser.js";
import { GeminiWebBridge } from "./gemini-web-bridge.js";
import { GEMINI_WEB_EXTENSION_VERSION, materializeGeminiWebExtension } from "./gemini-web-extension.js";
import { GeminiWebRuntime } from "./gemini-web-runtime.js";
import { GeminiWebSessionStore } from "./gemini-web-store.js";
import {
  defaultComputerMcpHandle,
  GEMINI_WEB_INTERACTION_EXTENSION_ID,
  GEMINI_WEB_MCP_SETTING,
  GEMINI_WEB_MODE_SETTING,
  isGeminiWebExtensionOutdated,
  normalizeGeminiAccount,
} from "./gemini-web-types.js";
import { AgentConversationState } from "./agent-conversation-state.js";
import { AgentStateRegistry, type StateScope } from "./agent-state-registry.js";
import { AgentToolInventory } from "./agent-tool-inventory.js";
import { ToolInventoryIngestion } from "./tool-inventory-ingestion.js";

const directories: string[] = [];
const runtimes: GeminiWebRuntime[] = [];
const bridges: GeminiWebBridge[] = [];
const toolStores: ToolContentStore[] = [];
const EXTENSION_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const CHAT_URL = "https://gemini.google.com/app/thread_123";
const SESSION_UUID = "00000000-0000-4000-8000-000000000123";

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "orbis-gemini-web-test-"));
  directories.push(directory);
  return directory;
}
async function requestJson(baseUrl: string, token: string, path: string, method = "GET", body?: unknown): Promise<{ status: number; data: unknown; bytes?: Buffer }> {
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      "X-Bridge-Token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    return { status: response.status, data: await response.json() as unknown };
  }
  return { status: response.status, data: undefined, bytes: Buffer.from(await response.arrayBuffer()) };
}
function rawRequest(port: number, method: string, path: string, headers: IncomingHttpHeaders): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, method, path, headers });
    request.once("response", response => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    request.once("error", reject);
    request.end();
  });
}
async function pollUntilTask(baseUrl: string, token: string, maximumMs = 3000): Promise<Record<string, unknown>> {
  const until = Date.now() + maximumMs;
  while (Date.now() < until) {
    const result = await requestJson(baseUrl, token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
      blockedReason: "",
      account: "orbis-test@example.com",
      extensionVersion: "1.0.0",
    });
    expect(result.status).toBe(200);
    const data = result.data as { task?: unknown };
    if (data.task && typeof data.task === "object") return data.task as Record<string, unknown>;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for Gemini Web task");
}
function eventually<T>(read: () => T | undefined, maximumMs = 3000): Promise<T> {
  const until = Date.now() + maximumMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      const value = read();
      if (value !== undefined) { resolve(value); return; }
      if (Date.now() >= until) { reject(new Error("timed out waiting for expected value")); return; }
      setTimeout(check, 10);
    };
    check();
  });
}
async function postTaskProgress(baseUrl: string, token: string, taskId: string, responseText: string, thinkingText = ""): Promise<void> {
  const result = await requestJson(baseUrl, token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
    stage: "generating",
    responseText,
    thinkingText,
    chatUrl: CHAT_URL,
  });
  expect(result.status).toBe(200);
}
async function finishTask(baseUrl: string, token: string, taskId: string, text: string, chatUrl = CHAT_URL): Promise<void> {
  const result = await requestJson(baseUrl, token, `/api/ext/tasks/${encodeURIComponent(taskId)}/finish`, "POST", {
    status: "completed",
    text,
    thinkingText: "verified reasoning",
    chatUrl,
  });
  expect(result.status).toBe(200);
}
async function makeRuntime(
  stateDir: string,
  options: {
    autoLaunchChrome?: boolean;
    extensionWaitTimeoutMs?: number;
    hostName?: string;
    passiveWatchdogMs?: number;
    mcpPostToolGraceMs?: number;
  } = {},
) {
  const runtime = new GeminiWebRuntime({
    stateDir,
    hostId: "gemini-web-test-host",
    getHostName: () => options.hostName ?? "DEV-BOX",
    autoLaunchChrome: options.autoLaunchChrome ?? false,
    extensionWaitTimeoutMs: options.extensionWaitTimeoutMs ?? 0,
    ...(options.passiveWatchdogMs !== undefined ? { passiveWatchdogMs: options.passiveWatchdogMs } : {}),
    ...(options.mcpPostToolGraceMs !== undefined ? { mcpPostToolGraceMs: options.mcpPostToolGraceMs } : {}),
    launchChromeTab: async () => undefined,
  });
  runtimes.push(runtime);
  await runtime.start();
  const config = JSON.parse(await readFile(join(runtime.extensionDirectory(), "bridge-config.json"), "utf8")) as { serverUrl: string; token: string };
  return { runtime, config };
}
async function markExtensionOnline(baseUrl: string, token: string): Promise<void> {
  const response = await requestJson(baseUrl, token, "/api/ext/poll", "POST", {
    activeTabs: 1,
    hasGeminiTab: true,
    activeChatUrls: [CHAT_URL],
    blockedReason: "",
    account: "orbis-test@example.com",
    extensionVersion: "1.0.0",
  });
  expect(response.status).toBe(200);
}

async function withTimeout<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("test timed out")), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.stop().catch(() => undefined)));
  await Promise.all(bridges.splice(0).map(bridge => bridge.stop().catch(() => undefined)));
  await Promise.all(toolStores.splice(0).map(store => store.dispose().catch(() => undefined)));
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe("Gemini Web extension materialization", () => {
  it("creates a restrictive zero-config MV3 extension with task streaming, selectors, options, and fresh bridge configuration", async () => {
    const stateDir = await temporaryDirectory();
    const extensionDirectory = await materializeGeminiWebExtension(stateDir, {
      serverUrl: "http://127.0.0.1:47821/",
      token: "ab".repeat(32),
      updatedAt: 123456,
    });
    const manifest = JSON.parse(await readFile(join(extensionDirectory, "manifest.json"), "utf8")) as {
      manifest_version: number;
      permissions: string[];
      host_permissions: string[];
      background: { service_worker: string };
      content_scripts: Array<{ matches: string[]; js: string[] }>;
    };
    const config = JSON.parse(await readFile(join(extensionDirectory, "bridge-config.json"), "utf8")) as { serverUrl: string; token: string; updatedAt: number };
    const background = await readFile(join(extensionDirectory, "background.js"), "utf8");
    const content = await readFile(join(extensionDirectory, "content.js"), "utf8");
    const options = await readFile(join(extensionDirectory, "options.html"), "utf8");
    const backgroundInfo = await stat(join(extensionDirectory, "background.js"));
    const configInfo = await stat(join(extensionDirectory, "bridge-config.json"));
    const dirInfo = await stat(extensionDirectory);

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(expect.arrayContaining(["tabs", "storage", "alarms", "scripting"]));
    expect(manifest.host_permissions).toEqual(expect.arrayContaining([
      "https://gemini.google.com/*", "https://*.googleusercontent.com/*", "https://lh3.google.com/*", "http://127.0.0.1/*",
    ]));
    expect(manifest.background.service_worker).toBe("background.js");
    expect(manifest.content_scripts[0]).toMatchObject({ matches: ["https://gemini.google.com/*"], js: ["content.js"] });
    expect(config).toEqual({ serverUrl: "http://127.0.0.1:47821", token: "ab".repeat(32), updatedAt: 123456 });
    if (process.platform !== "win32") {
      expect((backgroundInfo.mode & 0o777)).toBe(0o600);
      expect((configInfo.mode & 0o777)).toBe(0o600);
      expect((dirInfo.mode & 0o777)).toBe(0o700);
    }
    expect(background).toContain("chrome.runtime.getURL(\"bridge-config.json\")");
    expect(background).toContain("/api/ext/poll");
    expect(background).toContain("/api/ext/passive-turn");
    expect(background).toContain("upgradeGoogleImageUrl");
    expect(content).toContain("model-thoughts");
    expect(content).toContain('data-test-id*="thought"');
    expect(content).toContain("DataTransfer");
    expect(content).toContain("document.execCommand(\"insertText\"");
    expect(content).toContain("beforeResponses");
    expect(content).toContain("await sleep(250)");
    expect(content).toContain("stable >= requiredStableTicks");
    expect(content).toContain("awaiting_mcp_confirmation");
    expect(content).toContain("PASSIVE_TURN");
    expect(content).toContain("isAgentRoute");
    expect(content).toContain("attachMcpMentions");
    expect(content).toContain("serializeTable");
    expect(content).toContain("data-math");
    expect(content).not.toContain("Control+a");
    expect(options).toContain("Test Connection");
    expect(options).toContain("保存并测试连接");
  });
});

describe("Gemini Web loopback bridge", () => {
  it("rejects invalid Host, Origin, token, and preflight without sending any HTTP status", async () => {
    const stateDir = await temporaryDirectory();
    const bridge = new GeminiWebBridge({ stateDir });
    bridges.push(bridge);
    await bridge.start();
    const validStatus = await requestJson(bridge.baseUrl, bridge.token, "/api/status");
    expect(validStatus).toMatchObject({ status: 200, data: { ok: true, service: "gemini-web-bridge" } });

    await expect(rawRequest(bridge.port, "GET", "/api/status", { host: `attacker.test:${bridge.port}`, "x-bridge-token": bridge.token })).rejects.toBeTruthy();
    await expect(rawRequest(bridge.port, "GET", "/api/status", { host: `127.0.0.1:${bridge.port}`, origin: "https://attacker.test", "x-bridge-token": bridge.token })).rejects.toBeTruthy();
    await expect(rawRequest(bridge.port, "GET", "/api/status", { host: `127.0.0.1:${bridge.port}`, "x-bridge-token": "wrong-token" })).rejects.toBeTruthy();
    await expect(rawRequest(bridge.port, "OPTIONS", "/api/status", {
      host: `127.0.0.1:${bridge.port}`,
      origin: "https://attacker.test",
      "access-control-request-method": "GET",
      "access-control-request-headers": "x-bridge-token",
    })).rejects.toBeTruthy();
    expect(await rawRequest(bridge.port, "OPTIONS", "/api/status", {
      host: `127.0.0.1:${bridge.port}`,
      origin: EXTENSION_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type,x-bridge-token",
    })).toBe(204);
  });

  it("polls, streams progress, serves only staged references, stores artifacts, and finalizes a task", async () => {
    const stateDir = await temporaryDirectory();
    const progress: string[] = [];
    const bridge = new GeminiWebBridge({ stateDir, onProgress: event => { progress.push(event.responseText); } });
    bridges.push(bridge);
    await bridge.start();
    const handle = bridge.createTask({
      sessionUuid: SESSION_UUID,
      prompt: "Analyze this image",
      chatUrl: CHAT_URL,
      refs: [{ idx: 0, name: "reference.png", mime: "image/png", bytes: new Uint8Array([1, 2, 3, 4]) }],
    });
    const polled = await requestJson(bridge.baseUrl, bridge.token, "/api/ext/poll", "POST", {
      activeTabs: 1, hasGeminiTab: true, activeChatUrls: [CHAT_URL], blockedReason: "", account: "test@example.com", extensionVersion: "1.0.0",
    });
    expect(polled.status).toBe(200);
    expect(polled.data).toMatchObject({ task: { id: handle.id, prompt: "Analyze this image", refs: [{ idx: 0, name: "reference.png" }] } });
    expect(bridge.extensionHeartbeat).toMatchObject({ hasGeminiTab: true, account: "test@example.com" });

    const reference = await requestJson(bridge.baseUrl, bridge.token, `/api/ext/tasks/${handle.id}/ref/0`);
    expect(reference.status).toBe(200);
    expect(reference.bytes).toEqual(Buffer.from([1, 2, 3, 4]));
    expect((await requestJson(bridge.baseUrl, bridge.token, `/api/ext/tasks/${handle.id}/ref/1`)).status).toBe(404);

    await postTaskProgress(bridge.baseUrl, bridge.token, handle.id, "partial response", "thinking");
    expect(progress).toEqual(["partial response"]);
    const artifactResponse = await fetch(`${bridge.baseUrl}/api/ext/tasks/${handle.id}/artifact?idx=0&kind=image&mime=image%2Fpng&name=generated.png`, {
      method: "POST",
      headers: { "X-Bridge-Token": bridge.token, "Content-Type": "application/octet-stream" },
      body: Buffer.from("generated-image-bytes"),
    });
    expect(artifactResponse.status).toBe(200);
    const artifactData = await artifactResponse.json() as { artifact: { path: string; sha256: string; size: number } };
    expect(artifactData.artifact).toMatchObject({ size: 21 });
    expect(await readFile(artifactData.artifact.path, "utf8")).toBe("generated-image-bytes");
    expect(artifactData.artifact.sha256).toMatch(/^[a-f0-9]{64}$/u);

    const finish = await requestJson(bridge.baseUrl, bridge.token, `/api/ext/tasks/${handle.id}/finish`, "POST", {
      status: "completed", text: "final answer", thinkingText: "final reasoning", chatUrl: CHAT_URL,
    });
    expect(finish.status).toBe(200);
    await expect(handle.result).resolves.toMatchObject({
      status: "completed", text: "final answer", thinkingText: "final reasoning", artifacts: [{ sha256: artifactData.artifact.sha256 }],
    });
  });

  it("simulates the MV3 service worker end-to-end against the actual loopback server", async () => {
    const stateDir = await temporaryDirectory();
    const bridge = new GeminiWebBridge({ stateDir });
    bridges.push(bridge);
    await bridge.start();
    const extensionDirectory = await materializeGeminiWebExtension(stateDir, { serverUrl: bridge.baseUrl, token: bridge.token });
    const handle = bridge.createTask({ sessionUuid: SESSION_UUID, prompt: "simulated prompt", chatUrl: CHAT_URL });
    const tabs = [{ id: 41, url: CHAT_URL, status: "complete", discarded: false }];
    const noopEvent = { addListener: (listener: (...args: unknown[]) => void) => { void listener; } };
    let suspendWorker: (() => void) | undefined;
    const chromeApi = {
      runtime: {
        getURL: (path: string) => `chrome-extension://${"a".repeat(32)}/${path}`,
        getManifest: () => ({ version: "1.0.0" }),
        onStartup: noopEvent,
        onInstalled: noopEvent,
        onSuspend: { addListener: (listener: () => void) => { suspendWorker = listener; } },
        onMessage: noopEvent,
      },
      storage: { local: { get: async () => ({}) } },
      alarms: { create: () => undefined, onAlarm: noopEvent },
      tabs: {
        query: async () => tabs,
        get: async (id: number) => tabs.find(tab => tab.id === id),
        update: async (id: number, values: { url?: string }) => {
          const tab = tabs.find(item => item.id === id);
          if (tab && values.url) tab.url = values.url;
          return tab;
        },
        create: async (values: { url: string }) => {
          const tab = { id: 41, url: values.url, status: "complete", discarded: false };
          tabs[0] = tab;
          return tab;
        },
        sendMessage: async (_tabId: number, message: { type: string }) => message.type === "RUN_TASK"
          ? { ok: true, responseText: "simulated Gemini answer", thinkingText: "simulated thought", chatUrl: CHAT_URL, artifacts: [] }
          : { ok: true },
      },
      scripting: { executeScript: async () => undefined },
    };
    const extensionFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target.startsWith("chrome-extension://")) {
        return new Response(JSON.stringify({ serverUrl: bridge.baseUrl, token: bridge.token }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return fetch(input, init);
    };
    const source = await readFile(join(extensionDirectory, "background.js"), "utf8");
    runInNewContext(source, {
      chrome: chromeApi,
      fetch: extensionFetch,
      URL,
      URLSearchParams,
      AbortController,
      Blob,
      setTimeout,
      clearTimeout,
      btoa,
    });

    await expect(withTimeout(handle.result)).resolves.toMatchObject({
      status: "completed", text: "simulated Gemini answer", thinkingText: "simulated thought", chatUrl: CHAT_URL,
    });
    suspendWorker?.();
    expect(bridge.extensionHeartbeat).toMatchObject({ hasGeminiTab: true, activeTabs: 1, extensionVersion: "1.0.0" });
  });
});

describe("Gemini Web persistent sessions and AgentBackend runtime", () => {
  it("persists session history atomically, projects a complete catalog, and prevents Gemini chat ownership collisions", async () => {
    const stateDir = await temporaryDirectory();
    const store = new GeminiWebSessionStore(stateDir);
    await store.initialize();
    const first = await store.create(join(stateDir, "workspace"), { model: "fast", thinking: "high" });
    const second = await store.create(join(stateDir, "other-workspace"));
    const firstChat = "https://gemini.google.com/u/1/app/shared-thread";
    await store.bindChat(first.sessionId, firstChat);
    await expect(store.bindChat(second.sessionId, "https://gemini.google.com/app/shared-thread")).rejects.toThrow("gemini_chat_already_bound");
    expect((await store.get(second.sessionId))?.chatUrl).toBeUndefined();

    const userMessage = {
      messageId: "gemini-user-message",
      clientMessageId: "optimistic-message-0049",
      role: "user" as const,
      content: [{ type: "text" as const, text: "inspect this project" }],
      timestamp: Date.now(),
    };
    await store.addMessage(first.sessionId, userMessage);
    expect(await store.findByChatUrl("https://gemini.google.com/app/shared-thread")).toMatchObject({ sessionId: first.sessionId });
    const transcript = await store.readTranscript(first.sessionId, first.cwd, 10);
    expect(transcript).toMatchObject({ availability: "verified", messages: [{ role: "user", text: "inspect this project" }] });
    expect(await store.catalog()).toHaveLength(2);
    await store.setArchived(first.sessionId, true);
    expect(await store.catalog(true)).toHaveLength(1);

    const file = join(store.directory, `${first.sessionId.slice("gemini-web:".length)}.json`);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      runtimeId: first.sessionId,
      chatUrl: firstChat,
      geminiChatId: "shared-thread",
      model: "helium",
      thinking: "high",
      entries: [{ data: { message: { clientMessageId: "optimistic-message-0049" } } }],
    });
  });

  it("is ready and resumes history while Chrome is offline, records ADR-0049 identity, and reports a useful failure", async () => {
    const stateDir = await temporaryDirectory();
    const { runtime } = await makeRuntime(stateDir, { autoLaunchChrome: false, extensionWaitTimeoutMs: 0 });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    expect(runtime.isReady()).toBe(true);
    expect(runtime.status()).toMatchObject({ state: "waitingExtension" });
    const activation = await runtime.activate({ type: "new", cwd: join(stateDir, "workspace") });
    const runtimeId = activation.sessionId!;

    expect(runtime.dispatchCommand(runtimeId, "offline-command", {
      type: "user_message", text: "read the workspace", messageId: "mobile-message-0049",
    })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "offline-command" && !item.event.ok));
    const entries = await runtime.catalog();
    const persisted = await runtime.readTranscript({ sessionId: runtimeId, cwd: join(stateDir, "workspace") }, 10);
    expect(entries).toHaveLength(1);
    expect(persisted?.messages).toEqual([
      { role: "user", text: "read the workspace" },
      { role: "assistant", text: expect.stringContaining("chrome://extensions") },
    ]);
    const sessionFile = join(stateDir, "gemini-web", "sessions", `${runtimeId.slice("gemini-web:".length)}.json`);
    const persistedSession = JSON.parse(await readFile(sessionFile, "utf8")) as { entries: Array<{ data: { message?: { clientMessageId?: string } } }> };
    expect(persistedSession.entries[0]?.data.message?.clientMessageId).toBe("mobile-message-0049");
    expect(events).toContainEqual(expect.objectContaining({
      runtimeId,
      event: expect.objectContaining({ type: "command.result", commandId: "offline-command", ok: false, error: "gemini_web_extension_offline" }),
    }));
    await expect(runtime.activate({ type: "resume", sessionId: runtimeId })).resolves.toMatchObject({ sessionId: runtimeId, spawnMode: "headless" });
  });

  it("streams bridge progress, persists final history and chat binding, correlates MCP tools, and exposes their full content", async () => {
    const stateDir = await temporaryDirectory();
    const { runtime, config } = await makeRuntime(stateDir);
    const contentStore = await ToolContentStore.create({ directory: join(stateDir, "tool-contents"), producerId: "gemini-web-test" });
    toolStores.push(contentStore);
    runtime.setToolContentStore(contentStore, "gemini-web-test-host");
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    const activation = await runtime.activate({ type: "new", cwd: join(stateDir, "workspace") });
    const runtimeId = activation.sessionId!;
    await markExtensionOnline(config.serverUrl, config.token);
    runtime.dispatchCommand(runtimeId, "live-command", { type: "user_message", text: "inspect a file", messageId: "mobile-message-live" });
    const task = await pollUntilTask(config.serverUrl, config.token);
    expect(task).toMatchObject({ prompt: "inspect a file", workspacePrefix: `[Orbis Workspace: ${join(stateDir, "workspace")}]\n\n` });
    const taskId = String(task.id);
    await postTaskProgress(config.serverUrl, config.token, taskId, "partial answer", "visible reasoning");
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "session.patch" && JSON.stringify(item.event).includes("partial answer")));

    const startedAt = Date.now();
    runtime.recordGeminiMcpToolCall({
      callId: "mcp-call-001",
      toolName: "read_file",
      args: { cwd: join(stateDir, "workspace"), path: join(stateDir, "workspace", "src.ts") },
      phase: "start",
      startedAt,
    });
    runtime.recordGeminiMcpToolCall({
      callId: "mcp-call-001",
      toolName: "read_file",
      args: { cwd: join(stateDir, "workspace"), path: join(stateDir, "workspace", "src.ts") },
      phase: "finish",
      startedAt,
      completedAt: startedAt + 7,
      ok: true,
      preview: "Read 1 file",
      fullText: "Exact MCP tool output: export const answer = 42;",
    });
    const toolEntry = await eventually(() => {
      const current = events.filter(item => item.runtimeId === runtimeId && item.event.type === "session.patch");
      return current.find(item => JSON.stringify(item.event).includes("mcp-call-001") && JSON.stringify(item.event).includes("finished"));
    });
    expect(toolEntry.event.type).toBe("session.patch");

    const locator = (part: "arguments" | "output"): ToolContentLocator => ({
      projectionVersion: 1,
      tool: { agent: { hostId: "gemini-web-test-host", agentKind: "geminiWeb", sessionId: runtimeId }, toolCallId: "mcp-call-001" },
      part,
    });
    const readPart = async (part: "arguments" | "output") => runtime.toolContents.read("mobile-viewer", {
      type: "session.tool.content.read",
      requestId: `read-${part}`,
      runtimeId,
      viewerId: "mobile-viewer",
      locator: locator(part),
      read: null,
      offset: 0,
      maxBytes: 16_384,
    } satisfies ToolContentReadRequest);
    await expect(readPart("arguments")).resolves.toMatchObject({ text: expect.stringContaining("src.ts") });
    await expect(readPart("output")).resolves.toMatchObject({ text: "Exact MCP tool output: export const answer = 42;", contentFinal: true });

    await finishTask(config.serverUrl, config.token, taskId, "final Gemini answer");
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "command.result" && item.event.commandId === "live-command" && item.event.status === "success"));
    const sessions = await runtime.catalog();
    expect(sessions[0]).toMatchObject({ sessionId: runtimeId, messageCount: 3 });
    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: join(stateDir, "workspace") }, 10);
    expect(transcript?.messages).toEqual([
      { role: "user", text: "inspect a file" },
      { role: "assistant", text: "final Gemini answer" },
    ]);
    const sessionFile = join(stateDir, "gemini-web", "sessions", `${runtimeId.slice("gemini-web:".length)}.json`);
    const persistedSession = JSON.parse(await readFile(sessionFile, "utf8")) as { entries: Array<{ entryId: string; data: { message?: { clientMessageId?: string; role?: string; toolSummary?: { phase?: string; tool?: { toolCallId?: string } } } } }>; chatUrl?: string };
    expect(persistedSession.entries[0]?.data.message?.clientMessageId).toBe("mobile-message-live");
    expect(persistedSession.entries).toEqual(expect.arrayContaining([expect.objectContaining({
      data: { message: expect.objectContaining({ role: "tool", toolSummary: expect.objectContaining({ phase: "finished", tool: expect.objectContaining({ toolCallId: "mcp-call-001" }) }) }) },
    })]));
    const firstEntry = await runtime.readSessionEntry(runtimeId, runtimeId, persistedSession.entries[0]!.entryId);
    expect(firstEntry?.data.message).toMatchObject({ clientMessageId: "mobile-message-live" });
    expect(persistedSession.chatUrl).toBe(CHAT_URL);
    expect(runtime.status()).toMatchObject({ state: "attached", activeTabs: 1 });

    const passive = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: CHAT_URL,
      userText: "你说 [Orbis Workspace: D:\\demo]\n\nquestion asked directly in Chrome",
      thinkingText: "passive thought",
      responseText: "passive browser answer",
    });
    expect(passive.status).toBe(200);
    const duplicateEcho = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: CHAT_URL,
      userText: "你说 question asked directly in Chrome",
      thinkingText: "passive thought",
      responseText: "passive browser answer",
    });
    expect(duplicateEcho.status).toBe(200);
    const afterPassive = await runtime.readTranscript({ sessionId: runtimeId, cwd: join(stateDir, "workspace") }, 10);
    expect(afterPassive?.messages.filter(item => item.text === "passive browser answer")).toHaveLength(1);
    expect(afterPassive?.messages.slice(-2)).toEqual([
      { role: "user", text: "question asked directly in Chrome" },
      { role: "assistant", text: "passive browser answer" },
    ]);
    runtime.dispatchCommand(runtimeId, "new-chat-command", { type: "slash.execute", name: "new", args: "" });
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "command.result" && item.event.commandId === "new-chat-command"));
    const afterNew = JSON.parse(await readFile(sessionFile, "utf8")) as { chatUrl?: string; geminiChatId?: string };
    expect(afterNew.chatUrl).toBeUndefined();
    expect(afterNew.geminiChatId).toBeUndefined();
  });

  it("cancels a live turn and keeps its streamed partial output without accepting late frames", async () => {
    const stateDir = await temporaryDirectory();
    const { runtime, config } = await makeRuntime(stateDir);
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    const activation = await runtime.activate({ type: "new", cwd: join(stateDir, "workspace") });
    const runtimeId = activation.sessionId!;
    await markExtensionOnline(config.serverUrl, config.token);
    runtime.dispatchCommand(runtimeId, "cancelled-command", { type: "user_message", text: "long request", messageId: "cancel-message" });
    const task = await pollUntilTask(config.serverUrl, config.token);
    const taskId = String(task.id);
    await postTaskProgress(config.serverUrl, config.token, taskId, "partial text before stop");
    expect(runtime.dispatchCommand(runtimeId, "stop-command", { type: "stop" })).toBe("handled");
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "command.result" && item.event.commandId === "cancelled-command"));
    await finishTask(config.serverUrl, config.token, taskId, "late completed answer");
    await new Promise(resolve => setTimeout(resolve, 20));
    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: join(stateDir, "workspace") }, 10);
    expect(transcript?.messages).toEqual([
      { role: "user", text: "long request" },
      { role: "assistant", text: "partial text before stop" },
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      runtimeId,
      event: expect.objectContaining({ type: "command.result", commandId: "cancelled-command", status: "cancelled" }),
    }));
  });

  it("defaults to Task mode and current computer MCP, supports live model/mode/MCP switching, and exposes directoryEntries", async () => {
    expect(defaultComputerMcpHandle("DEV-BOX")).toBe("Orbis DEV BOX");
    expect(defaultComputerMcpHandle("workstation")).toBe("Orbis Workstation");
    expect(defaultComputerMcpHandle("WIN-LAB01")).toBe("Orbis WIN LAB01");
    expect(defaultComputerMcpHandle("Orbis · Dev Box")).toBe("Orbis Dev Box");

    const stateDir = await temporaryDirectory();
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Dev Box" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));

    const workspace = join(stateDir, "workspace");
    const catalog = await runtime.sessionConfiguration(workspace);
    expect(catalog.defaults.permissions).toEqual({
      [GEMINI_WEB_MODE_SETTING]: "task",
      [GEMINI_WEB_MCP_SETTING]: "current",
    });
    expect(catalog.permissions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: GEMINI_WEB_MODE_SETTING, currentValue: "task" }),
      expect.objectContaining({
        id: GEMINI_WEB_MCP_SETTING,
        currentValue: "current",
        options: expect.arrayContaining([
          expect.objectContaining({ value: "current", label: "当前电脑 (@Orbis Dev Box)" }),
          expect.objectContaining({ value: "none", label: "不附带 MCP" }),
        ]),
      }),
    ]));

    const activation = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = activation.sessionId!;
    expect(runtime.directoryEntries()).toEqual([
      expect.objectContaining({
        runtimeId,
        sessionId: runtimeId,
        model: expect.objectContaining({ id: "auto", name: "Auto" }),
        permissionManagement: expect.objectContaining({
          summary: "任务模式 · @Orbis Dev Box",
        }),
      }),
    ]);

    await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
      availableMcps: ["Orbis Dev Box", "Orbis Studio"],
      blockedReason: "",
      account: "orbis-test@example.com",
      extensionVersion: "1.0.0",
    });

    // Turn 1: defaults -> mode="task", mcpHandles=["Orbis Dev Box"], model="auto"
    runtime.dispatchCommand(runtimeId, "cmd-default-turn", { type: "user_message", text: "check status" });
    const task1 = await pollUntilTask(config.serverUrl, config.token);
    expect(task1).toMatchObject({
      prompt: "check status",
      mode: "task",
      model: "auto",
      mcpHandles: ["Orbis Dev Box"],
    });
    await finishTask(config.serverUrl, config.token, String(task1.id), "turn 1 done");
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "command.result" && item.event.commandId === "cmd-default-turn" && item.event.status === "success"));

    // In task mode, /thinking is rejected because Gemini Web Agent/Task mode has no thinking effort control
    expect(runtime.dispatchCommand(runtimeId, "cmd-thinking-blocked", { type: "slash.execute", name: "thinking", args: "high" })).toBe("handled");
    await eventually(() => events.find(item =>
      item.event.type === "command.result" &&
      item.event.commandId === "cmd-thinking-blocked" &&
      item.event.status === "failure" &&
      item.event.error?.includes("任务模式本身不支持设置思考强度"),
    ));
    expect(runtime.directoryEntries()[0]?.thinkingLevel).toBeUndefined();

    // Switch model to legacy alias "pro" (-> "carbon" / "Carbon"), switch mode to "chat", then set thinking to "high" and custom MCPs
    expect(runtime.dispatchCommand(runtimeId, "cmd-model", { type: "slash.execute", name: "model", args: "pro" })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "cmd-model" && item.event.status === "success"));
    expect(runtime.dispatchCommand(runtimeId, "cmd-mode", { type: "permissions.update", settingId: GEMINI_WEB_MODE_SETTING, value: "chat" })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "cmd-mode" && item.event.status === "success"));
    expect(runtime.dispatchCommand(runtimeId, "cmd-thinking", { type: "slash.execute", name: "thinking", args: "high" })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "cmd-thinking" && item.event.status === "success"));
    expect(runtime.dispatchCommand(runtimeId, "cmd-mcp", { type: "slash.execute", name: "mcp", args: "@Orbis Studio, @Orbis Dev Box" })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "cmd-mcp" && item.event.status === "success"));

    expect(runtime.directoryEntries()[0]).toMatchObject({
      model: expect.objectContaining({ id: "carbon", name: "Carbon" }),
      thinkingLevel: "high",
      modelSelection: { model: "carbon", thinking: "high" },
      permissionManagement: expect.objectContaining({
        summary: "对话模式 · @Orbis Studio @Orbis Dev Box",
      }),
    });

    // Turn 2: user explicitly mentions @Orbis Dev Box in prompt -> deduplicates Orbis Dev Box and only injects Orbis Studio
    runtime.dispatchCommand(runtimeId, "cmd-custom-turn", { type: "user_message", text: "compare with @Orbis Dev Box logs" });
    const task2 = await pollUntilTask(config.serverUrl, config.token);
    expect(task2).toMatchObject({
      prompt: "compare with @Orbis Dev Box logs",
      mode: "chat",
      model: "carbon",
      thinking: "high",
      mcpHandles: ["Orbis Studio"],
      inlineMcpHandles: ["Orbis Dev Box"],
    });
    await finishTask(config.serverUrl, config.token, String(task2.id), "turn 2 done");
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "command.result" && item.event.commandId === "cmd-custom-turn" && item.event.status === "success"));

    // Turn 3: disable MCP attachment ("none") and restore Task mode via /mode task
    expect(runtime.dispatchCommand(runtimeId, "cmd-mcp-none", { type: "permissions.update", settingId: GEMINI_WEB_MCP_SETTING, value: "none" })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "cmd-mcp-none" && item.event.status === "success"));
    expect(runtime.dispatchCommand(runtimeId, "cmd-mode-task", { type: "slash.execute", name: "mode", args: "task" })).toBe("handled");
    await eventually(() => events.find(item => item.event.type === "command.result" && item.event.commandId === "cmd-mode-task" && item.event.status === "success"));

    runtime.dispatchCommand(runtimeId, "cmd-none-turn", { type: "user_message", text: "plain prompt" });
    const task3 = await pollUntilTask(config.serverUrl, config.token);
    expect(task3).toMatchObject({
      prompt: "plain prompt",
      mode: "task",
      mcpHandles: [],
    });
    await finishTask(config.serverUrl, config.token, String(task3.id), "turn 3 done");
    await eventually(() => events.find(item => item.runtimeId === runtimeId && item.event.type === "command.result" && item.event.commandId === "cmd-none-turn" && item.event.status === "success"));

    // Passive turn strips auto-injected @Orbis Dev Box prefix
    const passive = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: CHAT_URL,
      userText: "你说 @Orbis Dev Box 请检查端口",
      thinkingText: "",
      responseText: "端口正常",
    });
    expect(passive.status).toBe(200);
    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 20);
    expect(transcript?.messages.slice(-2)).toEqual([
      { role: "user", text: "请检查端口" },
      { role: "assistant", text: "端口正常" },
    ]);
  });

  it("emits onOffline on view exit, avoids passive or background resurrection, detaches on archive, and isolates unrelated MCP tool calls", async () => {
    const stateDir = await temporaryDirectory();
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Dev Box" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    const offlines: Array<{ runtimeId: string; reason: string }> = [];
    const metadataUpdates: string[] = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    runtime.onOffline = (metadata, reason) => offlines.push({ runtimeId: metadata.runtimeId, reason });
    runtime.onMetadataChange = metadata => metadataUpdates.push(`${metadata.runtimeId}:${metadata.status}`);

    const workspace = join(stateDir, "workspace");
    const externalWorkspace = join(stateDir, "external-repo");
    const activation = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = activation.sessionId!;
    await markExtensionOnline(config.serverUrl, config.token);

    // Extract closeGeneration from RUNTIME_VIEW_CLOSE_CAPABILITY and test session.close view exit
    const capEvent = events.find(item => item.runtimeId === runtimeId && item.event.type === "runtime.capabilities");
    expect(capEvent?.event.type).toBe("runtime.capabilities");
    const viewCloseCmd = capEvent?.event.type === "runtime.capabilities"
      ? capEvent.event.capabilities.commands.find(c => c.name === RUNTIME_VIEW_CLOSE_CAPABILITY)
      : undefined;
    const closeGeneration = viewCloseCmd?.closeGeneration ?? "";
    expect(closeGeneration).toBeTruthy();

    expect(runtime.dispatchCommand(runtimeId, "cmd-exit-1", {
      type: "session.close",
      sessionId: runtimeId,
      confirmed: true,
      closeGeneration,
    })).toBe("handled");
    expect(offlines).toEqual([{ runtimeId, reason: "session_closed" }]);
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);
    expect(runtime.directoryEntries()).toEqual([]);

    // Re-attach, bind chat via a turn, and verify cross-session MCP isolation
    events.length = 0;
    await runtime.activate({ type: "resume", sessionId: runtimeId });
    expect(runtime.ownsRuntime(runtimeId)).toBe(true);
    runtime.dispatchCommand(runtimeId, "cmd-run-1", { type: "user_message", text: "@Orbis Studio看看目录" });
    const task1 = await pollUntilTask(config.serverUrl, config.token);
    expect(task1).toMatchObject({
      mcpHandles: ["Orbis Dev Box"],
      inlineMcpHandles: ["Orbis Studio"],
    });
    await postTaskProgress(config.serverUrl, config.token, String(task1.id), "partial before close");

    // External MCP tool call outside workspace must NOT be hijacked into this session
    runtime.recordGeminiMcpToolCall({
      callId: "hijack-external-cwd",
      toolName: "list_directory",
      args: { path: externalWorkspace },
      phase: "start",
      startedAt: Date.now(),
    });
    runtime.recordGeminiMcpToolCall({
      callId: "hijack-external-cwd",
      toolName: "list_directory",
      args: { path: externalWorkspace },
      phase: "finish",
      startedAt: Date.now(),
      completedAt: Date.now() + 5,
      ok: true,
      preview: "External dir",
    });

    // Close view while turn is STILL running via slash quit fallback (/quit)
    metadataUpdates.length = 0;
    expect(runtime.dispatchCommand(runtimeId, "cmd-view-close", { type: "slash.execute", name: "quit", args: "" })).toBe("handled");
    expect(offlines.at(-1)).toEqual({ runtimeId, reason: "session_closed" });
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);

    // Progress accumulates while detached; re-opening mid-turn restores live streaming text immediately, then closing again re-detaches
    await postTaskProgress(config.serverUrl, config.token, String(task1.id), "streamed while detached", "detached thought");
    events.length = 0;
    await runtime.activate({ type: "resume", sessionId: runtimeId });
    expect(runtime.ownsRuntime(runtimeId)).toBe(true);
    expect(runtime.dispatchCommand(runtimeId, "cmd-sync-mid-turn", {
      type: "session.sync",
      sessionId: runtimeId,
      syncId: "sync-mid-turn",
    })).toBe("handled");
    expect(JSON.stringify(events)).toContain("streamed while detached");
    expect(runtime.dispatchCommand(runtimeId, "cmd-view-close-2", { type: "slash.execute", name: "quit", args: "" })).toBe("handled");
    metadataUpdates.length = 0;
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);

    // Finishing the background turn persists history without broadcasting metadata/runtime.online resurrection
    await finishTask(config.serverUrl, config.token, String(task1.id), "background completed answer");
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(metadataUpdates).toEqual([]);
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);

    // Passive turn while closed updates disk without attaching runtime
    const passiveClosed = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: CHAT_URL,
      userText: "You said follow-up while closed",
      thinkingText: "",
      responseText: "closed passive reply",
    });
    expect(passiveClosed.status).toBe(200);
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);
    expect(metadataUpdates).toEqual([]);

    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 20);
    expect(transcript?.messages).toEqual([
      { role: "user", text: "@Orbis Studio看看目录" },
      { role: "assistant", text: "background completed answer" },
      { role: "user", text: "follow-up while closed" },
      { role: "assistant", text: "closed passive reply" },
    ]);
    const sessionJson = JSON.parse(await readFile(join(stateDir, "gemini-web", "sessions", `${runtimeId.slice("gemini-web:".length)}.json`), "utf8")) as {
      entries: Array<{ data: { message?: { role?: string } } }>;
    };
    expect(sessionJson.entries.some(e => e.data.message?.role === "tool")).toBe(false);

    // Resume and archive detaches active view immediately
    await runtime.activate({ type: "resume", sessionId: runtimeId });
    expect(runtime.ownsRuntime(runtimeId)).toBe(true);
    await runtime.setArchived(runtimeId, true);
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);
    expect(offlines.at(-1)).toEqual({ runtimeId, reason: "session_archived" });
  });

  it("returns 200 cancelRequested on progress after bridge cancelTask and releases staged reference bytes", async () => {
    const stateDir = await temporaryDirectory();
    const bridge = new GeminiWebBridge({ stateDir });
    bridges.push(bridge);
    await bridge.start();
    const handle = bridge.createTask({
      sessionUuid: SESSION_UUID,
      prompt: "cancel me",
      chatUrl: CHAT_URL,
      refs: [{ idx: 0, name: "big.png", mime: "image/png", bytes: new Uint8Array([9, 8, 7]) }],
    });
    const polled = await pollUntilTask(bridge.baseUrl, bridge.token);
    expect(polled.id).toBe(handle.id);
    expect(bridge.cancelTask(handle.id)).toBe(true);
    await expect(handle.result).resolves.toMatchObject({ status: "cancelled" });

    // Staged reference bytes are immediately released
    expect((await requestJson(bridge.baseUrl, bridge.token, `/api/ext/tasks/${handle.id}/ref/0`)).status).toBe(404);

    // Progress returns 200 with cancelRequested: true so extension background.js does not swallow HTTP 409
    const progressAfterCancel = await requestJson(bridge.baseUrl, bridge.token, `/api/ext/tasks/${handle.id}/progress`, "POST", {
      stage: "generating",
      responseText: "still typing",
      thinkingText: "",
      chatUrl: CHAT_URL,
    });
    expect(progressAfterCancel).toMatchObject({
      status: 200,
      data: { ok: false, cancelRequested: true },
    });

    // Next poll also delivers cancelTaskIds
    const nextPoll = await requestJson(bridge.baseUrl, bridge.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
    });
    expect((nextPoll.data as { cancelTaskIds: string[] }).cancelTaskIds).toContain(handle.id);
  });

  it("prevents double-paste in Quill contenteditable, deduplicates multi-turn responses, and handles MCP confirmation cards", async () => {
    const stateDir = await temporaryDirectory();
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: "http://127.0.0.1:43210", token: "cd".repeat(32) });
    const contentSource = await readFile(join(extDir, "content.js"), "utf8");

    // Verify key behavioral fixes in materialized content.js
    expect(contentSource).toContain("inspectTurnConfirmationCard");
    expect(contentSource).toContain("insertPromptWithMentions");
    expect(contentSource).toContain("mountSingleMcpMention");
    expect(contentSource).toContain("compareDocumentPosition");
    expect(contentSource).not.toContain("focusClearSet(composer, prompt)");

    // Execute insertTextAtEnd behavior in a simulated Quill contenteditable where paste calls preventDefault() AND mutates textContent
    const simulatedComposer = {
      textContent: "",
      focus() {},
      appendChild(child: { nodeValue: string }) { this.textContent += child.nodeValue; },
      dispatchEvent(evt: { type: string; preventDefault?: () => void; clipboardData?: { getData: (t: string) => string } }) {
        if (evt.type === "paste" && evt.clipboardData) {
          this.textContent += evt.clipboardData.getData("text/plain");
          return false; // simulates Quill calling event.preventDefault()
        }
        return true;
      },
    };
    let execCommandCalls = 0;
    const simResult = runInNewContext(
      `(() => {
        const node = composer;
        const value = "@Orbis Dev Box 你好";
        const beforeText = node.textContent || "";
        let changed = false;
        try {
          execCommand("insertText", false, value);
          changed = (node.textContent || "") !== beforeText;
        } catch (_) {}
        if (!changed) {
          const transfer = { getData: () => value };
          node.dispatchEvent({ type: "paste", clipboardData: transfer });
          changed = (node.textContent || "") !== beforeText;
        }
        if (!changed) {
          node.appendChild({ nodeValue: value });
        }
        return node.textContent;
      })()`,
      {
        composer: simulatedComposer,
        execCommand: (_cmd: string, _ui: boolean, val: string) => {
          execCommandCalls++;
          // Simulate browser where execCommand is no-op so paste branch runs and returns false via preventDefault()
          void val;
          return false;
        },
      },
    );
    expect(execCommandCalls).toBe(1);
    expect(simResult).toBe("@Orbis Dev Box 你好");
    expect(contentSource).toContain("insertTextSingleShot");
    expect(contentSource).toContain("extractAgentTurns");
    expect(contentSource).toContain("scrapeConnectorsFromDom");
    expect(contentSource).toContain("orbis-gemini-web-bar-host");
  });

  it("supports shared /agent Task mode across multiple workspaces, all-MCP attachment, real Helium/Neon/Carbon models, and bidirectional webpage cwd control", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const wsA = join(stateDir, "repo-alpha");
    const wsB = join(stateDir, "repo-beta");
    await fsMkdir(wsA, { recursive: true });
    await fsMkdir(wsB, { recursive: true });

    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Alpha" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));

    const agentUrl = CHAT_URL.replace(/\/app\/.+$/u, "/agent");

    // Verify real model names Auto / Helium / Neon / Carbon + Low / Medium / High thinking
    const initialCatalog = await runtime.sessionConfiguration(wsA);
    expect(initialCatalog.models.map(m => ({ value: m.value, label: m.label }))).toEqual([
      { value: "auto", label: "Auto" },
      { value: "helium", label: "Helium" },
      { value: "neon", label: "Neon" },
      { value: "carbon", label: "Carbon" },
    ]);
    expect(initialCatalog.models[0]?.thinking.map(t => t.value)).toEqual(["auto", "low", "medium", "high"]);

    // Heartbeat discovers multiple custom MCPs from /customize/connectors
    await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [agentUrl],
      availableMcps: ["Orbis Alpha", "Orbis Beta", "Custom Dev MCP"],
      availableModels: [
        { value: "auto", label: "Auto", description: "Adapts to your needs" },
        { value: "helium", label: "Helium", description: "Everyday help" },
        { value: "neon", label: "Neon", description: "Deeper analysis" },
        { value: "carbon", label: "Carbon", description: "Code & complex work" },
      ],
      blockedReason: "",
      account: "orbis-test@example.com",
      extensionVersion: "1.2.0",
    });

    // Activate two different Task-mode workspaces and bind both to shared /agent URL without collision
    const actA = await runtime.activate(
      { type: "new", cwd: wsA },
      { configuration: { permissions: { [GEMINI_WEB_MODE_SETTING]: "task", [GEMINI_WEB_MCP_SETTING]: "all" } } },
    );
    const idA = actA.sessionId!;

    // Task mode omits thinking command from capabilities
    const capA = [...events].reverse().find(item => item.runtimeId === idA && item.event.type === "runtime.capabilities");
    expect(capA?.event.type).toBe("runtime.capabilities");
    if (capA?.event.type === "runtime.capabilities") {
      expect(capA.event.capabilities.commands.some(c => c.name === "thinking")).toBe(false);
    }

    runtime.dispatchCommand(idA, "turn-a1", { type: "user_message", text: "build alpha" });
    const taskA1 = await pollUntilTask(config.serverUrl, config.token);
    expect(taskA1).toMatchObject({
      mode: "task",
      thinking: "auto",
      mcpHandles: ["Orbis Alpha", "Orbis Beta", "Custom Dev MCP"],
      workspacePrefix: `[Orbis Workspace: ${wsA}]\n\n`,
    });
    await finishTask(config.serverUrl, config.token, String(taskA1.id), "alpha built", agentUrl);
    await eventually(() => events.find(item => item.runtimeId === idA && item.event.type === "command.result" && item.event.commandId === "turn-a1" && item.event.status === "success"));

    const actB = await runtime.activate({ type: "new", cwd: wsB });
    const idB = actB.sessionId!;
    runtime.dispatchCommand(idB, "turn-b1", { type: "user_message", text: "build beta" });
    const taskB1 = await pollUntilTask(config.serverUrl, config.token);
    expect(taskB1).toMatchObject({
      mode: "task",
      workspacePrefix: `[Orbis Workspace: ${wsB}]\n\n`,
    });
    await finishTask(config.serverUrl, config.token, String(taskB1.id), "beta built", agentUrl);
    await eventually(() => events.find(item => item.runtimeId === idB && item.event.type === "command.result" && item.event.commandId === "turn-b1" && item.event.status === "success"));

    // Switching back to Session A on shared /agent re-injects [Orbis Workspace: wsA]
    runtime.dispatchCommand(idA, "turn-a2", { type: "user_message", text: "verify alpha" });
    const taskA2 = await pollUntilTask(config.serverUrl, config.token);
    expect(taskA2).toMatchObject({
      chatUrl: agentUrl,
      workspacePrefix: `[Orbis Workspace: ${wsA}]\n\n`,
    });
    await finishTask(config.serverUrl, config.token, String(taskA2.id), "alpha verified", agentUrl);
    await eventually(() => events.find(item => item.runtimeId === idA && item.event.type === "command.result" && item.event.commandId === "turn-a2" && item.event.status === "success"));

    // Bidirectional Webpage Workspace Control: browse local dir, read context, and switch workspace from webpage
    const browseRes = await requestJson(config.serverUrl, config.token, `/api/ext/browse?path=${encodeURIComponent(stateDir)}`, "GET");
    expect(browseRes.status).toBe(200);
    const browseData = (browseRes.data as { browse: { path: string; directories: Array<{ name: string }> } }).browse;
    expect(browseData.directories.map(d => d.name)).toEqual(expect.arrayContaining(["repo-alpha", "repo-beta"]));

    const ctxBefore = await requestJson(config.serverUrl, config.token, `/api/ext/context?chatUrl=${encodeURIComponent(agentUrl)}`, "GET");
    expect(ctxBefore.status).toBe(200);
    expect((ctxBefore.data as { context: { cwd: string } }).context.cwd).toBe(wsA);

    // Switch bound workspace on /agent from webpage to wsB and select two MCPs
    const ctxUpdated = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      chatUrl: agentUrl,
      cwd: wsB,
      mode: "task",
      mcpAttachment: "Orbis Alpha, Custom Dev MCP",
    });
    expect(ctxUpdated.status).toBe(200);
    expect((ctxUpdated.data as { context: { boundSessionId: string; cwd: string; resolvedMcps: string[] } }).context).toMatchObject({
      boundSessionId: idB,
      cwd: wsB,
      resolvedMcps: ["Orbis Alpha", "Custom Dev MCP"],
    });

    // Reject relative cwd paths in /api/ext/context and /api/ext/browse
    const relativeCtxRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      chatUrl: agentUrl,
      cwd: "relative/subpath",
    });
    expect(relativeCtxRes.status).toBe(400);
    const relativeBrowseRes = await requestJson(config.serverUrl, config.token, "/api/ext/browse?path=relative%2Fsubpath", "GET");
    expect(relativeBrowseRes.status).toBe(400);

    // Passive turn on /agent routes directly into wsB's Orbis session!
    const passiveOnAgent = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: agentUrl,
      userText: `@Orbis Alpha [Orbis Workspace: ${wsB}] direct agent question`,
      thinkingText: "",
      responseText: "direct agent answer in beta",
    });
    expect(passiveOnAgent.status).toBe(200);
    const betaTranscript = await runtime.readTranscript({ sessionId: idB, cwd: wsB }, 20);
    expect(betaTranscript?.messages.slice(-2)).toEqual([
      { role: "user", text: "direct agent question" },
      { role: "assistant", text: "direct agent answer in beta" },
    ]);

    // Sidebar directory grouping: returns sidebarSessions, assigns native chatUrl + title to directory, moves session, and creates new in directory
    const nativeWebChatUrl = CHAT_URL.replace(/\/app\/.+$/u, "/app/sidebar999abc");
    const assignNativeRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      chatUrl: nativeWebChatUrl,
      cwd: wsA,
      mode: "chat",
      title: "原生网页历史对话归属测试",
    });
    expect(assignNativeRes.status).toBe(200);
    const assignedSnapshot = (assignNativeRes.data as {
      context: {
        boundSessionId: string;
        cwd: string;
        sidebarSessions: Array<{ sessionId: string; title: string; cwd: string; geminiChatId: string }>;
      };
    }).context;
    expect(assignedSnapshot.cwd).toBe(wsA);
    const assignedItem = assignedSnapshot.sidebarSessions.find(s => s.geminiChatId === "sidebar999abc");
    expect(assignedItem).toMatchObject({
      title: "原生网页历史对话归属测试",
      cwd: wsA,
      geminiChatId: "sidebar999abc",
    });

    // Move that session from wsA to wsB via sessionId
    const movedRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      sessionId: assignedItem!.sessionId,
      cwd: wsB,
    });
    expect(movedRes.status).toBe(200);
    const movedSnapshot = (movedRes.data as {
      context: { sidebarSessions: Array<{ sessionId: string; cwd: string }> };
    }).context;
    expect(movedSnapshot.sidebarSessions.find(s => s.sessionId === assignedItem!.sessionId)?.cwd).toBe(wsB);

    // Create brand-new unbound session directly inside wsA from sidebar '+' button
    const createNewRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      cwd: wsA,
      mode: "chat",
      createNewInCwd: true,
    });
    expect(createNewRes.status).toBe(200);
    const createdSnapshot = (createNewRes.data as {
      context: { boundSessionId: string; cwd: string; sidebarSessions: Array<{ sessionId: string; cwd: string; chatUrl: string }> };
    }).context;
    expect(createdSnapshot.cwd).toBe(wsA);
    expect(createdSnapshot.boundSessionId).toBeTruthy();
    expect(createdSnapshot.sidebarSessions.find(s => s.sessionId === createdSnapshot.boundSessionId)).toMatchObject({
      cwd: wsA,
      chatUrl: "",
    });
  });

  it("flushes session.patch before command.result on fast failures, filters dead failed stubs from sidebarSessions, and preserves /app Task-mode thread URLs", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const wsGood = join(stateDir, "good-project");
    const wsDead = join(stateDir, "dead-stub-dir");
    await fsMkdir(wsGood, { recursive: true });
    await fsMkdir(wsDead, { recursive: true });

    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Box" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));

    await markExtensionOnline(config.serverUrl, config.token);

    // 1. Create a session in wsDead that fails with composer_unavailable, then detach view -> must be excluded from sidebarSessions
    const deadAct = await runtime.activate({ type: "new", cwd: wsDead });
    const deadId = deadAct.sessionId!;
    events.length = 0;
    runtime.dispatchCommand(deadId, "dead-cmd-1", {
      type: "user_message",
      text: "你好",
      messageId: "mobile-first-msg-1",
    });
    const deadTask = await pollUntilTask(config.serverUrl, config.token);
    await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${String(deadTask.id)}/finish`, "POST", {
      status: "blocked",
      errorCode: "composer_unavailable",
      errorMessage: "Gemini composer not found",
      text: "",
      thinkingText: "",
      chatUrl: "",
    });
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "dead-cmd-1" && e.event.status === "failure"));

    // Verify session.patch materializing mobile-first-msg-1 and the localized error assistant reply fired BEFORE final command.result!
    const patchIndices = events
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => item.runtimeId === deadId && item.event.type === "session.patch");
    const pendingIdx = events.findIndex(item => item.event.type === "command.result" && item.event.commandId === "dead-cmd-1" && item.event.status === "pending");
    const finalResultIdx = events.findIndex(item => item.event.type === "command.result" && item.event.commandId === "dead-cmd-1" && item.event.status === "failure");
    expect(patchIndices.length).toBeGreaterThanOrEqual(2);
    expect(patchIndices[0]!.idx).toBeLessThan(pendingIdx);
    expect(patchIndices.at(-1)!.idx).toBeLessThan(finalResultIdx);

    const deadTranscript = await runtime.readTranscript({ sessionId: deadId, cwd: wsDead }, 10);
    expect(deadTranscript?.messages[1]?.text).toContain("未能定位 Gemini 网页输入框");

    // Close/detach the failed session view so it becomes an inactive dead stub on disk
    expect(runtime.dispatchCommand(deadId, "close-dead", { type: "slash.execute", name: "quit", args: "" })).toBe("handled");

    // 2. Create a real Task-mode session in wsGood that settles on /app/<id> (Gemini Web's native /app Chat|Task toggle)
    const goodAct = await runtime.activate({ type: "new", cwd: wsGood });
    const goodId = goodAct.sessionId!;
    const appTaskThreadUrl = CHAT_URL.replace(/\/app\/.+$/u, "/app/native_app_task_42");
    runtime.dispatchCommand(goodId, "good-turn-1", { type: "user_message", text: "implement cache" });
    const goodTask1 = await pollUntilTask(config.serverUrl, config.token);
    expect(goodTask1.mode).toBe("task");
    await finishTask(config.serverUrl, config.token, String(goodTask1.id), "cache implemented", appTaskThreadUrl);
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "good-turn-1" && e.event.status === "success"));

    // Turn 2 in Task mode MUST reuse appTaskThreadUrl because boundChatMode === "task"
    runtime.dispatchCommand(goodId, "good-turn-2", { type: "user_message", text: "add unit tests" });
    const goodTask2 = await pollUntilTask(config.serverUrl, config.token);
    expect(goodTask2).toMatchObject({
      mode: "task",
      chatUrl: appTaskThreadUrl,
      workspacePrefix: "",
    });
    await finishTask(config.serverUrl, config.token, String(goodTask2.id), "tests added", appTaskThreadUrl);
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "good-turn-2" && e.event.status === "success"));

    // Switching to Chat mode must NOT reuse the Task-mode thread URL
    expect(runtime.dispatchCommand(goodId, "switch-to-chat", { type: "slash.execute", name: "mode", args: "chat" })).toBe("handled");
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "switch-to-chat" && e.event.status === "success"));
    runtime.dispatchCommand(goodId, "good-turn-3", { type: "user_message", text: "quick chat question" });
    const goodTask3 = await pollUntilTask(config.serverUrl, config.token);
    expect(goodTask3.mode).toBe("chat");
    expect(goodTask3.chatUrl).toBe("");
    await finishTask(config.serverUrl, config.token, String(goodTask3.id), "quick answer", CHAT_URL);
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "good-turn-3" && e.event.status === "success"));

    // 3. Verify /api/ext/context filters out deadId and wsDead, returning only real usable sessions
    const ctxRes = await requestJson(config.serverUrl, config.token, `/api/ext/context?chatUrl=${encodeURIComponent(CHAT_URL)}`, "GET");
    expect(ctxRes.status).toBe(200);
    const ctx = (ctxRes.data as {
      context: {
        recentWorkspaces: string[];
        sidebarSessions: Array<{ sessionId: string; cwd: string }>;
      };
    }).context;
    expect(ctx.sidebarSessions.map(s => s.sessionId)).toContain(goodId);
    expect(ctx.sidebarSessions.map(s => s.sessionId)).not.toContain(deadId);
    expect(ctx.recentWorkspaces).toContain(wsGood);
    expect(ctx.recentWorkspaces).not.toContain(wsDead);

    // 4. Verify materialized extension contains native inline composer toolbar, M3 SVG icons, portal menu, modal picker, and zero emoji chrome
    const extDir = runtime.extensionDirectory();
    const manifestRaw = JSON.parse(await readFile(join(extDir, "manifest.json"), "utf8")) as { version: string };
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");
    expect(manifestRaw.version).toBe(GEMINI_WEB_EXTENSION_VERSION);
    expect(contentJs).toContain("tryDismissOnboardingGate");
    expect(contentJs).toContain("findNativeChatTaskButtons");
    expect(contentJs).toContain("ensureComposerForMode");
    expect(contentJs).toContain("findComposerToolbarMount");
    expect(contentJs).toContain("orbis-gemini-web-menu-host");
    expect(contentJs).toContain("orbis-gemini-web-modal-host");
    expect(contentJs).not.toContain("未归属目录");
    expect(contentJs).not.toContain("Orbis 目录会话");
    expect(contentJs).not.toContain("📁");
    expect(contentJs).not.toContain("⇄");
  });

  it("publishes sessionGraphSync + handshake session.patch on activate, preserves explicit unbound sidebar session context, and notifies catalog on /new", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const wsA = join(stateDir, "alpha-dir");
    const wsB = join(stateDir, "beta-dir");
    await fsMkdir(wsA, { recursive: true });
    await fsMkdir(wsB, { recursive: true });

    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Studio" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    const metadataNotifications: Array<{ runtimeId: string; sessionGraphSync?: boolean | undefined }> = [];
    let catalogChanges = 0;
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    runtime.onMetadataChange = meta => metadataNotifications.push({ runtimeId: meta.runtimeId, sessionGraphSync: meta.sessionGraphSync });
    runtime.onCatalogChange = () => { catalogChanges += 1; };

    await markExtensionOnline(config.serverUrl, config.token);

    // 1. activate() must notify metadata (with sessionGraphSync: true) BEFORE flushing the handshake session.patch (baseSeq: 0 -> seq: 1)
    const actA = await runtime.activate({ type: "new", cwd: wsA });
    const idA = actA.sessionId!;
    expect(runtime.directoryEntries().find(r => r.runtimeId === idA)?.sessionGraphSync).toBe(true);
    expect(metadataNotifications.some(m => m.runtimeId === idA && m.sessionGraphSync === true)).toBe(true);
    const handshakePatch = events.find(e => e.runtimeId === idA && e.event.type === "session.patch");
    expect(handshakePatch?.event).toMatchObject({
      type: "session.patch",
      baseSeq: 0,
      seq: 1,
      source: { ready: true, seq: 1 },
    });

    // Bind session A to CHAT_URL
    runtime.dispatchCommand(idA, "cmd-a", { type: "user_message", text: "hello alpha" });
    const taskA = await pollUntilTask(config.serverUrl, config.token);
    await finishTask(config.serverUrl, config.token, String(taskA.id), "alpha reply", CHAT_URL);
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-a" && e.event.status === "success"));

    // 2. Create an unbound session B in wsB, then select it explicitly via /api/ext/context even if chatUrl is CHAT_URL
    const createdBRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      cwd: wsB,
      mode: "chat",
      createNewInCwd: true,
    });
    const unboundIdB = (createdBRes.data as { context: { boundSessionId: string } }).context.boundSessionId;
    expect(unboundIdB).toBeTruthy();

    const selectBRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      sessionId: unboundIdB,
      chatUrl: CHAT_URL,
    });
    expect(selectBRes.status).toBe(200);
    expect((selectBRes.data as { context: { boundSessionId: string; cwd: string } }).context).toMatchObject({
      boundSessionId: unboundIdB,
      cwd: wsB,
    });

    // 3. Slash /new on session A unbinds chatUrl and fires onCatalogChange
    const beforeCatalogChanges = catalogChanges;
    expect(runtime.dispatchCommand(idA, "unbind-a", { type: "slash.execute", name: "new", args: "" })).toBe("handled");
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "unbind-a" && e.event.status === "success"));
    expect(catalogChanges).toBeGreaterThan(beforeCatalogChanges);
  });

  it("extracts 2026 production aria-live markdown, spark-thinking-steps, and data-at-mention-chip queries while giving running tasks watchdog grace", async () => {
    const stateDir = await temporaryDirectory();
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Studio" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));

    const contentJs = await readFile(join(runtime.extensionDirectory(), "content.js"), "utf8");

    // Minimal spec-faithful DOM tree matching production enable-lr26-response-chrome-updates structure
    type MockAttrMap = Record<string, string>;
    class MockNode {
      nodeType: number;
      nodeValue: string | null;
      tagName: string;
      attrs: MockAttrMap;
      style: Record<string, string>;
      parentElement: MockNode | null = null;
      childNodes: MockNode[] = [];
      isConnected = true;

      constructor(nodeType: number, tagName = "", attrs: MockAttrMap = {}, textValue: string | null = null) {
        this.nodeType = nodeType;
        this.tagName = tagName.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = textValue;
        this.style = {};
        const rawStyle = attrs.style ?? "";
        for (const decl of rawStyle.split(";")) {
          const [k, v] = decl.split(":").map(s => s?.trim() ?? "");
          if (k && v) this.style[k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
        }
      }

      get children(): MockNode[] {
        return this.childNodes.filter(c => c.nodeType === 1);
      }

      get className(): string {
        return this.attrs.class ?? "";
      }

      get id(): string {
        return this.attrs.id ?? "";
      }

      get classList() {
        const tokens = () => (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        return {
          contains: (cls: string) => tokens().includes(cls),
        };
      }

      get previousSibling(): MockNode | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.childNodes.indexOf(this);
        return idx > 0 ? (this.parentElement.childNodes[idx - 1] ?? null) : null;
      }

      get nextElementSibling(): MockNode | null {
        if (!this.parentElement) return null;
        const elems = this.parentElement.children;
        const idx = elems.indexOf(this);
        return idx >= 0 && idx + 1 < elems.length ? (elems[idx + 1] ?? null) : null;
      }

      get previousElementSibling(): MockNode | null {
        if (!this.parentElement) return null;
        const elems = this.parentElement.children;
        const idx = elems.indexOf(this);
        return idx > 0 ? (elems[idx - 1] ?? null) : null;
      }

      get textContent(): string {
        if (this.nodeType === 3) return this.nodeValue ?? "";
        return this.childNodes.map(c => c.textContent).join("");
      }

      set textContent(val: string) {
        if (this.nodeType === 3) {
          this.nodeValue = val;
          return;
        }
        this.childNodes = val ? [this.appendChild(new MockNode(3, "", {}, val))] : [];
      }

      get innerText(): string {
        if (this.nodeType === 3) return this.nodeValue ?? "";
        if (this.hasAttribute("hidden") || this.style.display === "none" || this.style.visibility === "hidden") return "";
        if (this.classList.contains("collapsed") && this.getAttribute("aria-hidden") === "true") return "";
        return this.childNodes.map(c => c.innerText).join("");
      }

      appendChild(child: MockNode): MockNode {
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
      }

      removeChild(child: MockNode): MockNode {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        child.parentElement = null;
        return child;
      }

      remove(): void {
        if (this.parentElement) this.parentElement.removeChild(this);
      }

      replaceWith(replacement: MockNode): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) {
          replacement.parentElement = this.parentElement;
          this.parentElement.childNodes[idx] = replacement;
          this.parentElement = null;
        }
      }

      setAttribute(name: string, value: string): void {
        this.attrs[name] = value;
      }

      getAttribute(name: string): string | null {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
      }

      hasAttribute(name: string): boolean {
        return Object.prototype.hasOwnProperty.call(this.attrs, name);
      }

      getBoundingClientRect() {
        const hidden = this.hasAttribute("hidden") || this.style.display === "none" || this.style.visibility === "hidden" ||
          (this.classList.contains("collapsed") && this.getAttribute("aria-hidden") === "true");
        return hidden
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 100, top: 100, right: 800, bottom: 130, width: 700, height: 30 };
      }

      cloneNode(deep = false): MockNode {
        const copy = new MockNode(this.nodeType, this.tagName, this.attrs, this.nodeValue);
        copy.style = { ...this.style };
        if (deep) {
          for (const ch of this.childNodes) copy.appendChild(ch.cloneNode(true));
        }
        return copy;
      }

      contains(other: MockNode | null): boolean {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }

      matchesSingle(simple: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = simple.trim();
        if (!rem) return false;
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let am: RegExpExecArray | null;
        while ((am = attrRe.exec(rem)) !== null) {
          const attrName = am[1]!;
          const op = am[2];
          const expected = am[3] ?? "";
          if (!this.hasAttribute(attrName)) return false;
          const actual = this.getAttribute(attrName) ?? "";
          if (op === "=" && actual.toLowerCase() !== expected.toLowerCase()) return false;
          if (op === "*=" && !actual.toLowerCase().includes(expected.toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idMatch = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idMatch && this.id !== idMatch[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const classes = Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(m => m[1]!);
        for (const cls of classes) {
          if (!this.classList.contains(cls)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        if (rem && rem !== "*" && this.tagName !== rem.toUpperCase()) return false;
        return true;
      }

      matches(selectorGroup: string): boolean {
        if (this.nodeType !== 1) return false;
        for (const rawSel of selectorGroup.split(",")) {
          const parts = rawSel.trim().split(/\s+/).filter(Boolean);
          if (parts.length === 0) continue;
          if (!this.matchesSingle(parts.at(-1)!)) continue;
          let anc: MockNode | null = this.parentElement;
          let ok = true;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) { ok = false; break; }
            anc = anc.parentElement;
          }
          if (ok) return true;
        }
        return false;
      }

      closest(selectorGroup: string): MockNode | null {
        if (this.nodeType === 1 && this.matches(selectorGroup)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(selectorGroup)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }

      querySelectorAll(selectorGroup: string): MockNode[] {
        const out: MockNode[] = [];
        const visit = (n: MockNode) => {
          for (const ch of n.children) {
            if (ch.matches(selectorGroup)) out.push(ch);
            visit(ch);
          }
        };
        visit(this);
        return out;
      }

      querySelector(selectorGroup: string): MockNode | null {
        return this.querySelectorAll(selectorGroup)[0] ?? null;
      }

      attachShadow() {
        return new MockNode(1, "shadow-root");
      }

      addEventListener() {}
      removeEventListener() {}
    }

    const el = (tag: string, attrs: MockAttrMap = {}, children: Array<MockNode | string> = []) => {
      const node = new MockNode(1, tag, attrs);
      for (const ch of children) {
        node.appendChild(typeof ch === "string" ? new MockNode(3, "", {}, ch) : ch);
      }
      return node;
    };

    // Build exact production <model-response class="enable-lr26-response-chrome-updates">
    const prodModelResponse = el("model-response", { class: "enable-lr26-response-chrome-updates ng-star-inserted" }, [
      el("div", {}, [
        el("response-container", { class: "reduced-bottom-padding enable-lr26-response-chrome-updates" }, [
          el("div", { class: "response-container" }, [
            el("div", { class: "presented-response-container" }, [
              el("div", { class: "response-container-content has-thoughts" }, [
                el("div", { class: "response-content" }, [
                  el("spark-thinking-steps", { class: "ng-star-inserted" }, [
                    el("div", { class: "spark-thinking-container" }, [
                      el("div", {
                        role: "button",
                        class: "thinking-header clickable done",
                        "aria-expanded": "false",
                        "aria-label": "Connected the Orbis workspace successfully.",
                      }, [
                        el("span", { "aria-hidden": "true", class: "gds-body-l" }, [" Connected the Orbis workspace successfully. "]),
                        el("gem-icon", { "aria-hidden": "true" }, [el("mat-icon", { "aria-hidden": "true" })]),
                      ]),
                      el("div", { class: "thinking-collapsible collapsed", "aria-hidden": "true", inert: "" }, [
                        el("div", { class: "steps-list" }, [
                          el("div", { class: "step-row is-history" }, [
                            el("div", { class: "step-text gds-body-l" }, ["回应您的问候"]),
                          ]),
                          el("div", { class: "step-row is-history" }, [
                            el("span", { class: "step-text gds-body-l" }, ["Complete"]),
                          ]),
                        ]),
                      ]),
                      el("div", { "aria-live": "polite", role: "status", class: "cdk-visually-hidden" }, [
                        "Connected the Orbis workspace successfully.",
                      ]),
                    ]),
                  ]),
                  el("div", { class: "model-response-label-announcer", "aria-busy": "false", "aria-live": "polite" }, [
                    el("h6", { class: "cdk-visually-hidden screen-reader-model-response-label" }, [" Gemini said "]),
                  ]),
                  el("model-response-content", {}, [
                    el("structured-content-container", { class: "model-response-text has-thoughts" }, [
                      el("message-content", { id: "message-content-id-r_prod" }, [
                        el("div", {
                          class: "markdown markdown-main-panel md-content tutor-markdown-rendering",
                          id: "model-response-message-contentr_prod",
                          "aria-busy": "false",
                          "aria-live": "polite",
                        }, [
                          el("p", { dir: "ltr" }, [
                            "你好！这边已经连上 Orbis Studio（工作区 ",
                            el("code", {}, ["D:\\demo"]),
                            "），有什么需要我帮忙处理的？",
                          ]),
                        ]),
                      ]),
                    ]),
                  ]),
                  el("div", { class: "response-footer gap has-thoughts complete" }, [
                    el("div", { class: "hotline-card-live-region", "aria-busy": "false", "aria-live": "polite" }),
                    el("election-info-disclaimer", { style: "display: none;" }, ["Hidden disclaimer text"]),
                  ]),
                ]),
              ]),
            ]),
            el("div", { class: "response-container-footer" }, [
              el("message-actions", { class: "hide-on-print" }, [
                el("div", { class: "actions-container-v2" }, [
                  el("span", { hidden: "", id: "message-actions-prompt-context-0" }, [
                    "@Orbis Studio [Orbis Workspace: D:\\demo]\n\n你好",
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]);

    // Build production <user-query> with data-at-mention-chip="true" (no '@' inside chip text) + multi-word query
    const prodUserQuery = el("user-query", {}, [
      el("div", { class: "query-text gds-body-l" }, [
        el("h5", { class: "cdk-visually-hidden screen-reader-user-query-label" }, [
          "You said @Orbis Studio [Orbis Workspace: D:\\demo]\n\ncheck build status",
        ]),
        el("p", { class: "query-text-line" }, [
          el("span", { "data-at-mention-chip": "true", class: "query-mention-chip" }, ["Orbis Studio"]),
          " [Orbis Workspace: D:\\demo]",
        ]),
        el("p", { class: "query-text-line" }, ["Please Fix Bug"]),
        el("p", { class: "query-text-line" }, ["Second line"]),
      ]),
    ]);

    const plainTextSameNameQuery = el("user-query", {}, [
      el("div", { class: "query-text gds-body-l" }, [
        el("h5", { class: "cdk-visually-hidden screen-reader-user-query-label" }, ["You said Orbis Studio 状态如何"]),
        el("p", { class: "query-text-line ng-star-inserted", "aria-hidden": "true" }, [
          el("span", { class: "ng-star-inserted" }, ["Orbis Studio 状态如何"]),
        ]),
      ]),
    ]);

    const earlyStreamingResponse = el("model-response", { class: "enable-lr26-response-chrome-updates" }, [
      el("response-container", {}, [
        el("spark-thinking-steps", {}, [
          el("div", { class: "thinking-header", "aria-label": "Reading workspace files" }),
        ]),
        el("div", { class: "unknown-loading-hint" }, ["Thinking..."]),
      ]),
    ]);

    const codeBlockResponse = el("model-response", {}, [
      el("message-content", {}, [
        el("div", { class: "markdown markdown-main-panel", "aria-live": "polite" }, [
          el("code-block", { "data-language": "ts" }, [
            el("div", { class: "code-block-decoration" }, [
              el("span", {}, ["TypeScript"]),
              el("button", {}, ["Copy code"]),
            ]),
            el("pre", {}, [
              el("code", {}, [
                el("span", { "aria-hidden": "true" }, ["1 "]),
                "const ok = true;",
              ]),
            ]),
          ]),
        ]),
      ]),
    ]);

    const docRoot = el("html", {}, [
      el("head"),
      el("body", {}, [el("main", {}, [prodUserQuery, prodModelResponse])]),
    ]);
    const mockDocument = {
      documentElement: docRoot,
      head: docRoot.children[0]!,
      body: docRoot.children[1]!,
      activeElement: docRoot.children[1]!,
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
      createElement: (tag: string) => new MockNode(1, tag),
      createElementNS: (_ns: string, tag: string) => new MockNode(1, tag),
      createTextNode: (txt: string) => new MockNode(3, "", {}, txt),
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    const mockWindow: Record<string, unknown> = {
      innerWidth: 1440,
      innerHeight: 900,
      getSelection: () => null,
    };
    const parsedChatUrl = new URL(CHAT_URL);
    runInNewContext(contentJs, {
      window: mockWindow,
      document: mockDocument,
      location: { href: CHAT_URL, origin: parsedChatUrl.origin, pathname: parsedChatUrl.pathname, hostname: parsedChatUrl.hostname },
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: (n: MockNode) => ({
        display: n.style.display || "block",
        visibility: n.style.visibility || "visible",
        opacity: n.style.opacity || "1",
        overflowY: "visible",
        fontFamily: "Google Sans, sans-serif",
        color: "rgb(68, 71, 70)",
        backgroundColor: "rgb(255, 255, 255)",
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      chrome: {
        runtime: {
          getManifest: () => ({ version: "1.4.0" }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async (msg: { type?: string }) => msg?.type === "GET_ORBIS_CONTEXT"
            ? { ok: true, context: { availableMcps: ["Orbis Studio"], resolvedMcps: ["Orbis Studio"], cwd: "D:\\demo" } }
            : { ok: true },
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
    });

    const bridgeApi = mockWindow.__orbisGeminiWebBridge as {
      extractMarkdown: (n: unknown) => string;
      extractThoughts: (n: unknown) => string;
      extractUserQuery: (n: unknown) => string;
      dispose: () => void;
    };
    expect(bridgeApi.extractMarkdown(prodModelResponse)).toBe("你好！这边已经连上 Orbis Studio（工作区 `D:\\demo`），有什么需要我帮忙处理的？");
    expect(bridgeApi.extractThoughts(prodModelResponse)).toBe("Connected the Orbis workspace successfully.\n回应您的问候");
    expect(bridgeApi.extractUserQuery(prodUserQuery)).toBe("Please Fix Bug\nSecond line");
    expect(bridgeApi.extractUserQuery(plainTextSameNameQuery)).toBe("Orbis Studio 状态如何");
    expect(bridgeApi.extractMarkdown(earlyStreamingResponse)).toBe("");
    expect(bridgeApi.extractThoughts(earlyStreamingResponse)).toBe("Reading workspace files");
    expect(bridgeApi.extractMarkdown(codeBlockResponse)).toBe("```ts\nconst ok = true;\n```");
    bridgeApi.dispose();

    // Verify running task receives grace window beyond timeoutMs, and task_timeout maps to localized Chinese timeout message
    await markExtensionOnline(config.serverUrl, config.token);
    const ws = join(stateDir, "timeout-ws");
    const act = await runtime.activate({ type: "new", cwd: ws });
    const rid = act.sessionId!;
    runtime.dispatchCommand(rid, "cmd-timeout-check", { type: "user_message", text: "ping" });
    const polledTask = await pollUntilTask(config.serverUrl, config.token);
    await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${String(polledTask.id)}/finish`, "POST", {
      status: "failed",
      errorCode: "task_timeout",
      errorMessage: "Gemini Web task timed out",
      text: "",
      thinkingText: "",
      chatUrl: CHAT_URL,
    });
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-timeout-check" && e.event.status === "failure"));
    const tr = await runtime.readTranscript({ sessionId: rid, cwd: ws }, 10);
    expect(tr?.messages[1]?.text).toContain("等待 Gemini 网页响应超时");
    expect(tr?.messages[1]?.text).not.toContain("Gemini Web task timed out");
  });

  it("supports interrupting a running turn to insert a new message, followUp queueing + cancel, 2-step webpage stop confirmation, and archived session isolation", async () => {
    const stateDir = await temporaryDirectory();
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Studio" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    const archiveEvents: Array<{ sessionId: string; archived: boolean }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    runtime.onArchiveChange = (sessionId, archived) => archiveEvents.push({ sessionId, archived });

    await markExtensionOnline(config.serverUrl, config.token);
    const workspace = join(stateDir, "interrupt-ws");
    const activation = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = activation.sessionId!;

    // 1. Start Turn 1 and stream partial progress
    expect(runtime.dispatchCommand(runtimeId, "cmd-turn-1", {
      type: "user_message",
      text: "第一条长任务",
      messageId: "msg-1",
    })).toBe("handled");
    const task1 = await pollUntilTask(config.serverUrl, config.token);
    await postTaskProgress(config.serverUrl, config.token, String(task1.id), "正在执行第一步…", "分析上下文");

    // 2. Send Turn 2 while Turn 1 is STILL running (steer / interrupt-and-insert)
    expect(runtime.dispatchCommand(runtimeId, "cmd-turn-2", {
      type: "user_message",
      text: "打断并改成第二条指令",
      messageId: "msg-2",
      delivery: "steer",
    })).toBe("handled");

    // Turn 1 must settle as cancelled while preserving its partial streamed output, and Turn 2 task must immediately enqueue
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-turn-1" && e.event.status === "cancelled"));
    const poll2 = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
    });
    expect((poll2.data as { cancelTaskIds: string[] }).cancelTaskIds).toContain(String(task1.id));
    const task2 = (poll2.data as { task?: { id: string; prompt: string } }).task ?? await pollUntilTask(config.serverUrl, config.token);
    expect(task2.prompt).toContain("打断并改成第二条指令");

    // 3. Enqueue two followUp messages while Turn 2 is running, cancel the first one, let the second drain automatically
    expect(runtime.dispatchCommand(runtimeId, "cmd-follow-cancel", {
      type: "user_message",
      text: "稍后撤回的跟进",
      messageId: "q-cancel",
      delivery: "followUp",
    })).toBe("handled");
    expect(runtime.dispatchCommand(runtimeId, "cmd-follow-keep", {
      type: "user_message",
      text: "自动续跑的跟进",
      messageId: "q-keep",
      delivery: "followUp",
    })).toBe("handled");
    expect(runtime.dispatchCommand(runtimeId, "cmd-withdraw", {
      type: "user_message.cancel",
      messageId: "q-cancel",
    })).toBe("handled");
    expect(events.some(e => e.event.type === "message.queued" && e.event.queueId === "q-cancel" && e.event.state === "cancelled")).toBe(true);

    // Finish Turn 2 -> q-keep drains automatically into Turn 3
    await finishTask(config.serverUrl, config.token, String(task2.id), "第二条已完成");
    const task3 = await pollUntilTask(config.serverUrl, config.token);
    expect(task3.prompt).toContain("自动续跑的跟进");
    await finishTask(config.serverUrl, config.token, String(task3.id), "跟进已完成");
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-follow-keep" && e.event.status === "success"));

    expect(runtime.dispatchCommand(runtimeId, "cmd-sync-deliveries", {
      type: "session.sync",
      sessionId: runtimeId,
      syncId: "sync-deliveries",
      range: "preview",
    })).toBe("handled");
    const lastDeliverySnap = [...events].reverse().find(e => e.runtimeId === runtimeId && e.event.type === "delivery.snapshot");
    expect(lastDeliverySnap?.event.type).toBe("delivery.snapshot");
    if (lastDeliverySnap?.event.type === "delivery.snapshot") {
      expect(lastDeliverySnap.event.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ queueId: "q-cancel", state: "cancelled" }),
        expect.objectContaining({ queueId: "q-keep", state: "delivered" }),
      ]));
    }

    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 20);
    expect(transcript?.messages).toEqual([
      { role: "user", text: "第一条长任务" },
      { role: "assistant", text: "正在执行第一步…" },
      { role: "user", text: "打断并改成第二条指令" },
      { role: "assistant", text: "第二条已完成" },
      { role: "user", text: "自动续跑的跟进" },
      { role: "assistant", text: "跟进已完成" },
    ]);

    // 4. Archive session via web context API -> detaches active view, clears boundSessionId, and ignores passive turns while archived
    const archivedCtx = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      sessionId: runtimeId,
      archived: true,
      chatUrl: CHAT_URL,
    });
    expect(archivedCtx.status).toBe(200);
    expect((archivedCtx.data as { context: { boundSessionId: string | null } }).context.boundSessionId).toBeNull();
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);
    expect(archiveEvents).toContainEqual({ sessionId: runtimeId, archived: true });

    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: CHAT_URL,
      userText: "归档后网页散聊",
      thinkingText: "",
      responseText: "不应写入已归档会话",
    });
    const archivedTranscript = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace, archived: true }, 20);
    expect(archivedTranscript?.messages).toHaveLength(6);

    // Resuming archived session unarchives and notifies onArchiveChange(id, false)
    await runtime.activate({ type: "resume", sessionId: runtimeId });
    expect(archiveEvents.at(-1)).toEqual({ sessionId: runtimeId, archived: false });

    // 4b. Synchronous steer -> stop cancels queued turnChain command before it starts
    expect(runtime.dispatchCommand(runtimeId, "cmd-race-1", {
      type: "user_message",
      text: "被立即停止的长任务",
      messageId: "msg-race-1",
    })).toBe("handled");
    const raceTask1 = await pollUntilTask(config.serverUrl, config.token);
    expect(raceTask1.prompt).toContain("被立即停止的长任务");

    // Dispatch steering message AND stop synchronously in the same tick while settlePrev is still in flight
    expect(runtime.dispatchCommand(runtimeId, "cmd-race-steer", {
      type: "user_message",
      text: "不应被发出的打断消息",
      messageId: "msg-race-steer",
      delivery: "steer",
    })).toBe("handled");
    expect(runtime.dispatchCommand(runtimeId, "cmd-race-stop", { type: "stop" })).toBe("handled");

    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-race-steer" && e.event.status === "cancelled"));
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-race-1" && e.event.status === "cancelled"));
    await new Promise(resolve => setTimeout(resolve, 60));
    const checkNoLeakedSteerPoll = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
    });
    expect((checkNoLeakedSteerPoll.data as { task?: unknown }).task).toBeFalsy();
    expect(runtime.directoryEntries().find(r => r.runtimeId === runtimeId)?.status).toBe("idle");

    // 5. Verify 2-step stopGenerationWithConfirmation clicks both primary Stop button and secondary confirmation dialog button
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: config.serverUrl, token: config.token });
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");
    const clicks: string[] = [];
    let stopClicked = false;
    let dialogOpen = false;
    let generating = true;

    class StopMockNode {
      nodeType = 1;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: StopMockNode[] = [];
      parentElement: StopMockNode | null = null;
      style: Record<string, string> = {};
      onClick?: (() => void) | undefined;
      constructor(type: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null, onClick?: () => void) {
        this.nodeType = type;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
        this.onClick = onClick;
      }
      get isConnected(): boolean { return true; }
      get id(): string { return this.attrs.id ?? ""; }
      get children(): StopMockNode[] { return this.childNodes.filter(c => c.nodeType === 1); }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      appendChild(c: StopMockNode): StopMockNode { c.parentElement = this; this.childNodes.push(c); return c; }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
      }
      getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
      hasAttribute(k: string): boolean { return k in this.attrs; }
      setAttribute(k: string, v: string): void { this.attrs[k] = v; }
      getBoundingClientRect() {
        return this.style.display === "none"
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 40, top: 40, right: 160, bottom: 80, width: 120, height: 40 };
      }
      dispatchEvent() { return true; }
      scrollIntoView() {}
      click() { this.onClick?.(); }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        for (const raw of group.split(",")) {
          const parts = raw.trim().split(/\s+/).filter(Boolean);
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) continue;
          let anc = this.parentElement;
          let ok = true;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) { ok = false; break; }
            anc = anc.parentElement;
          }
          if (ok) return true;
        }
        return false;
      }
      closest(g: string): StopMockNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): StopMockNode[] {
        const out: StopMockNode[] = [];
        const walk = (n: StopMockNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): StopMockNode | null { return this.querySelectorAll(g)[0] ?? null; }
      attachShadow() { return new StopMockNode(1, "shadow-root"); }
    }

    const overlayContainer = new StopMockNode(1, "div", { class: "cdk-overlay-container" });
    const stopBtn = new StopMockNode(1, "button", { "aria-label": "Stop response" }, null, () => {
      clicks.push("primary-stop");
      stopClicked = true;
      if (!dialogOpen) {
        dialogOpen = true;
        const dlg = new StopMockNode(1, "div", { role: "dialog" });
        const title = new StopMockNode(1, "div");
        title.appendChild(new StopMockNode(3, "", {}, "Stop task?"));
        const keepBtn = new StopMockNode(1, "button", {}, null, () => clicks.push("keep-running"));
        keepBtn.appendChild(new StopMockNode(3, "", {}, "Keep running"));
        const confirmStopBtn = new StopMockNode(1, "button", {}, null, () => {
          clicks.push("confirm-stop");
          generating = false;
          stopBtn.style.display = "none";
          dlg.remove();
        });
        confirmStopBtn.appendChild(new StopMockNode(3, "", {}, "Stop task"));
        dlg.appendChild(title);
        dlg.appendChild(keepBtn);
        dlg.appendChild(confirmStopBtn);
        overlayContainer.appendChild(dlg);
      }
    });
    const mainNode = new StopMockNode(1, "main");
    mainNode.appendChild(stopBtn);
    const bodyNode = new StopMockNode(1, "body");
    bodyNode.appendChild(mainNode);
    bodyNode.appendChild(overlayContainer);
    const htmlNode = new StopMockNode(1, "html");
    htmlNode.appendChild(new StopMockNode(1, "head"));
    htmlNode.appendChild(bodyNode);

    const stopWin: Record<string, unknown> = { innerWidth: 1280, innerHeight: 800, getSelection: () => null };
    const parsedUrl = new URL(CHAT_URL);
    runInNewContext(contentJs, {
      window: stopWin,
      document: {
        documentElement: htmlNode,
        head: htmlNode.children[0]!,
        body: bodyNode,
        activeElement: bodyNode,
        querySelector: (s: string) => htmlNode.querySelector(s),
        querySelectorAll: (s: string) => htmlNode.querySelectorAll(s),
        createElement: (t: string) => new StopMockNode(1, t),
        createElementNS: (_ns: string, t: string) => new StopMockNode(1, t),
        createTextNode: (t: string) => new StopMockNode(3, "", {}, t),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      location: { href: CHAT_URL, origin: parsedUrl.origin, pathname: parsedUrl.pathname, hostname: parsedUrl.hostname },
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      MouseEvent: class { constructor(public type: string, public init?: unknown) {} },
      PointerEvent: class { constructor(public type: string, public init?: unknown) {} },
      KeyboardEvent: class { constructor(public type: string, public init?: unknown) {} },
      getComputedStyle: (n: StopMockNode) => ({
        display: n.style.display || "block",
        visibility: "visible",
        opacity: "1",
        fontFamily: "sans-serif",
        color: "rgb(0,0,0)",
        backgroundColor: "rgb(255,255,255)",
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      chrome: {
        runtime: {
          getManifest: () => ({ version: "1.4.0" }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async () => ({ ok: true }),
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
    });

    const stopBridge = stopWin.__orbisGeminiWebBridge as { stopGeneration: (ms?: number) => Promise<boolean>; dispose: () => void };
    await expect(stopBridge.stopGeneration(1500)).resolves.toBe(true);
    expect(stopClicked).toBe(true);
    expect(generating).toBe(false);
    expect(clicks).toEqual(["primary-stop", "confirm-stop"]);
    stopBridge.dispose();
  });

  it("detects installed and default Chromium browsers across Windows, macOS, and Linux and routes URLs safely", async () => {
    clearGeminiWebBrowserCache();
    expect(parseGeminiWebBrowserKind(undefined, "Mozilla/5.0 Chrome/138.0.0.0 Safari/537.36 Edg/138.0.0.0")).toBe("edge");
    expect(parseGeminiWebBrowserKind("brave", "Mozilla/5.0 Chrome/138.0.0.0")).toBe("brave");
    expect(parseGeminiWebBrowserKind(undefined, "Mozilla/5.0 Chrome/138.0.0.0 Safari/537.36")).toBe("chrome");

    // 1. Clean Windows 11 PC with Microsoft Edge only (no Chrome installed)
    const edgeExe = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const winEdgeOnly = await detectInstalledChromiumBrowsers({
      platform: "win32",
      env: { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      homeDir: "C:\\Users\\demo",
      pathExists: async p => p.replace(/\//gu, "\\") === edgeExe,
      listDir: async () => [],
      runCommand: async () => "    ProgId    REG_SZ    MSEdgeHTM\r\n",
    });
    expect(winEdgeOnly.preferredBrowser).toBe("edge");
    expect(winEdgeOnly.browsers[0]).toMatchObject({ kind: "edge", label: "Microsoft Edge", extensionsUrl: "edge://extensions" });

    // 2. Windows 11 PC with BOTH Chrome and Edge where Edge is user's default browser
    const chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const winBothEdgeDefault = await detectInstalledChromiumBrowsers({
      platform: "win32",
      env: { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      homeDir: "C:\\Users\\demo",
      pathExists: async p => [edgeExe, chromeExe].includes(p.replace(/\//gu, "\\")),
      listDir: async () => [],
      runCommand: async () => "    ProgId    REG_SZ    MSEdgeHTM\r\n",
    });
    expect(winBothEdgeDefault.preferredBrowser).toBe("edge");
    expect(winBothEdgeDefault.browsers.map(b => b.kind)).toEqual(["edge", "chrome"]);

    // Launch setup URL in Edge on Windows without shell interpolation
    const launchedCalls: Array<{ file: string; args: readonly string[] }> = [];
    const launchedKind = await openChromiumBrowserUrl("http://127.0.0.1:19450/setup?browser=edge", {
      browserKind: "edge",
      allowLocalSetupUrl: true,
      deps: {
        platform: "win32",
        env: { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
        homeDir: "C:\\Users\\demo",
        pathExists: async p => [edgeExe, chromeExe].includes(p.replace(/\//gu, "\\")),
        listDir: async () => [],
        runCommand: async () => "    ProgId    REG_SZ    ChromeHTML\r\n",
        execLauncher: async (file, args) => { launchedCalls.push({ file, args }); },
      },
    });
    expect(launchedKind).toBe("edge");
    expect(launchedCalls).toHaveLength(1);
    expect(launchedCalls[0]?.file.replace(/\//gu, "\\")).toBe(edgeExe);
    expect(launchedCalls[0]?.args).toEqual(["http://127.0.0.1:19450/setup?browser=edge"]);

    // Reject local setup URL when allowLocalSetupUrl is omitted/false, and reject arbitrary external URLs
    await expect(openChromiumBrowserUrl("http://127.0.0.1:19450/setup")).rejects.toThrow("unsupported_gemini_url");
    await expect(openChromiumBrowserUrl("https://evil.example/app", { allowLocalSetupUrl: true })).rejects.toThrow("unsupported_gemini_url");

    // 3. macOS with Chrome and Arc where Arc is LaunchServices default HTTPS handler
    const macArcDefault = await detectInstalledChromiumBrowsers({
      platform: "darwin",
      homeDir: "/Users/demo",
      pathExists: async p => [
        "/Applications/Google Chrome.app",
        "/Applications/Arc.app",
        "/Users/demo/Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
      ].includes(p),
      runCommand: async () => JSON.stringify({
        LSHandlers: [{ LSHandlerURLScheme: "https", LSHandlerRoleAll: "company.thebrowser.browser" }],
      }),
    });
    expect(macArcDefault.preferredBrowser).toBe("arc");
    expect(macArcDefault.browsers.map(b => b.kind)).toEqual(["arc", "chrome"]);

    // 4. Linux discovers Snap Chromium (/snap/bin/chromium) even when env.PATH is minimal, and falls back when first launcher fails
    const linuxSnap = await detectInstalledChromiumBrowsers({
      platform: "linux",
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      homeDir: "/home/demo",
      pathExists: async p => p === "/snap/bin/chromium" || p === "/usr/bin/google-chrome",
      runCommand: async () => "chromium_chromium.desktop\n",
    });
    expect(linuxSnap.preferredBrowser).toBe("chromium");
    expect(linuxSnap.browsers.map(b => b.kind)).toEqual(["chromium", "chrome"]);

    const fallbackCalls: Array<{ file: string; args: readonly string[]; detached?: boolean; windowsHide?: boolean }> = [];
    const fallbackKind = await openChromiumBrowserUrl("http://127.0.0.1:19450/setup?browser=chromium", {
      browserKind: "chromium",
      allowLocalSetupUrl: true,
      deps: {
        platform: "linux",
        env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        homeDir: "/home/demo",
        pathExists: async p => p === "/snap/bin/chromium" || p === "/usr/bin/google-chrome",
        runCommand: async () => "chromium_chromium.desktop\n",
        execLauncher: async (file, args, opts) => {
          fallbackCalls.push({
            file,
            args,
            ...(opts.detached !== undefined ? { detached: opts.detached } : {}),
            ...(opts.windowsHide !== undefined ? { windowsHide: opts.windowsHide } : {}),
          });
          if (file === "/snap/bin/chromium") throw new Error("snap_sandbox_unavailable");
        },
      },
    });
    expect(fallbackKind).toBe("chrome");
    // Rewrites ?browser=chromium -> ?browser=chrome when falling back, and launches detached without windowsHide
    expect(fallbackCalls[1]).toEqual({
      file: "/usr/bin/google-chrome",
      args: ["http://127.0.0.1:19450/setup?browser=chrome"],
      detached: true,
      windowsHide: false,
    });

    // 5. Cold-start GUI browser process (never exits during launch call) resolves via detached spawn instead of timing out into Edge
    const coldStartAt = Date.now();
    await expect(
      spawnDetachedGuiProcess(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
        timeout: 3000,
        detached: true,
        windowsHide: false,
      }),
    ).resolves.toBeUndefined();
    expect(Date.now() - coldStartAt).toBeLessThan(1200);

    // Warm IPC handoff exiting 0 resolves immediately, while broken binary exiting non-zero rejects for fallback
    await expect(
      spawnDetachedGuiProcess(process.execPath, ["-e", "process.exit(0)"], {
        timeout: 3000,
        detached: true,
        windowsHide: false,
      }),
    ).resolves.toBeUndefined();
    await expect(
      spawnDetachedGuiProcess(process.execPath, ["-e", "process.exit(2)"], {
        timeout: 3000,
        detached: true,
        windowsHide: false,
      }),
    ).rejects.toThrow(/exited early/);
  });

  it("serves zero-secret loopback /setup guide, blocks cross-site probes, and routes openGeminiWebTab to connected browser", async () => {
    const stateDir = await temporaryDirectory();
    const launched: Array<{ url: string; browserKind?: string; allowLocalSetupUrl?: boolean }> = [];
    const runtime = new GeminiWebRuntime({
      stateDir,
      autoLaunchChrome: false,
      launchChromeTab: async (url, opts) => {
        launched.push({
          url,
          ...(opts?.browserKind ? { browserKind: opts.browserKind } : {}),
          ...(opts?.allowLocalSetupUrl ? { allowLocalSetupUrl: opts.allowLocalSetupUrl } : {}),
        });
      },
    });
    runtimes.push(runtime);
    await runtime.start();
    const status0 = runtime.status();
    expect(status0.state).toBe("waitingExtension");
    expect(status0.reason).not.toContain(stateDir);
    const port = status0.port!;
    const baseUrl = `http://127.0.0.1:${port}`;
    const cfgRaw = JSON.parse(await readFile(join(runtime.extensionDirectory(), "bridge-config.json"), "utf8")) as { token: string };

    // 1. Setup page renders Edge guidance with zero token or filesystem path leakage
    const setupRes = await fetch(`${baseUrl}/setup?browser=edge`);
    expect(setupRes.status).toBe(200);
    expect(setupRes.headers.get("x-frame-options")).toBe("DENY");
    expect(setupRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const setupHtml = await setupRes.text();
    expect(setupHtml).toContain("Gemini Web 接入指南");
    expect(setupHtml).toContain("前置条件");
    expect(setupHtml).toContain("Microsoft Edge");
    expect(setupHtml).toContain("edge://extensions");
    expect(setupHtml).toContain("开发人员模式");
    expect(setupHtml).not.toContain(cfgRaw.token);
    expect(setupHtml).not.toContain(stateDir);

    const chromeSetupHtml = await (await fetch(`${baseUrl}/setup?browser=chrome`)).text();
    expect(chromeSetupHtml).toContain("右上角 · 开发者模式");
    expect(chromeSetupHtml).toContain("扩展管理页右上角 → 打开「开发者模式」开关");

    const statusBefore = await (await fetch(`${baseUrl}/api/setup-status`)).json() as Record<string, unknown>;
    expect(statusBefore).toEqual({
      ok: true,
      connected: false,
      hasGeminiTab: false,
      browserKind: null,
      extensionVersion: null,
      expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      extensionOutdated: false,
    });

    // 2. Cross-site Origin or Sec-Fetch-Site probes to /api/setup-status must destroy socket without HTTP response
    await expect(new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${baseUrl}/api/setup-status`, {
        method: "GET",
        headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }, res => resolve(res.statusCode ?? 0));
      req.on("error", reject);
      req.end();
    })).rejects.toThrow();

    // 3. openExtensionSetup launches loopback /setup?browser=edge in requested browser
    await runtime.openExtensionSetup("edge");
    expect(launched).toContainEqual({
      url: `${baseUrl}/setup?browser=edge`,
      browserKind: "edge",
      allowLocalSetupUrl: true,
    });

    // 4. Edge MV3 worker connects -> status reflects Edge and openGeminiWebTab routes to Edge automatically
    await fetch(`${baseUrl}/api/ext/poll`, {
      method: "POST",
      headers: {
        "X-Bridge-Token": cfgRaw.token,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36 Edg/138.0.0.0",
      },
      body: JSON.stringify({
        activeTabs: 1,
        hasGeminiTab: true,
        activeChatUrls: [CHAT_URL],
        extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      }),
    });
    expect(runtime.connectedBrowserKind()).toBe("edge");
    expect(runtime.status()).toMatchObject({
      state: "attached",
      reason: "已连接 Edge Gemini 网页",
    });
    const statusAfter = await (await fetch(`${baseUrl}/api/setup-status`)).json() as Record<string, unknown>;
    expect(statusAfter).toEqual({
      ok: true,
      connected: true,
      hasGeminiTab: true,
      browserKind: "edge",
      extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      extensionOutdated: false,
    });

    launched.length = 0;
    await runtime.openGeminiWebTab("chrome");
    expect(launched).toEqual([{ url: "https://gemini.google.com/app", browserKind: "edge" }]);
  });

  it("silently hot-reloads idle unpacked MV3 worker on Host upgrade while preventing reload loops on stale copied folders", async () => {
    const stateDir = await temporaryDirectory();
    const bridge = new GeminiWebBridge({ stateDir });
    bridges.push(bridge);
    await bridge.start();
    const extensionDirectory = await materializeGeminiWebExtension(stateDir, {
      serverUrl: bridge.baseUrl,
      token: bridge.token,
    });
    const backgroundSource = await readFile(join(extensionDirectory, "background.js"), "utf8");

    async function runWorkerSimulation(options: {
      loadedVersion: string;
      diskManifestVersion: string;
      override?: boolean;
    }): Promise<{ reloads: number; polls: number; stored: Record<string, unknown> }> {
      let reloads = 0;
      let polls = 0;
      const stored: Record<string, unknown> = options.override
        ? { serverUrl: bridge.baseUrl, token: bridge.token }
        : {};
      let suspendWorker: (() => void) | undefined;
      const noopEvent = { addListener: () => undefined };
      const chromeApi = {
        runtime: {
          getURL: (path: string) => `chrome-extension://${"b".repeat(32)}/${path}`,
          getManifest: () => ({ version: options.loadedVersion }),
          reload: () => { reloads += 1; },
          onStartup: noopEvent,
          onInstalled: noopEvent,
          onSuspend: { addListener: (fn: () => void) => { suspendWorker = fn; } },
          onMessage: noopEvent,
        },
        storage: {
          local: {
            get: async (keys: string[]) => {
              const out: Record<string, unknown> = {};
              for (const k of keys) if (k in stored) out[k] = stored[k];
              return out;
            },
            set: async (items: Record<string, unknown>) => { Object.assign(stored, items); },
          },
          session: { get: async () => ({}), set: async () => undefined },
        },
        alarms: { create: () => undefined, onAlarm: noopEvent },
        tabs: { query: async () => [], sendMessage: async () => ({ ok: true }) },
        scripting: { executeScript: async () => undefined },
      };
      const extFetch = async (input: string, init?: RequestInit): Promise<Response> => {
        if (input.endsWith("/bridge-config.json")) {
          const text = await readFile(join(extensionDirectory, "bridge-config.json"), "utf8");
          return new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (input.endsWith("/manifest.json")) {
          return new Response(JSON.stringify({ version: options.diskManifestVersion }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const res = await fetch(input, init);
        if (input.endsWith("/api/ext/poll")) polls += 1;
        return res;
      };
      runInNewContext(backgroundSource, {
        chrome: chromeApi,
        navigator: { userAgent: "Mozilla/5.0 Chrome/138.0.0.0 Edg/138.0.0.0" },
        fetch: extFetch,
        AbortController,
        URL,
        Blob,
        Uint8Array,
        ArrayBuffer,
        btoa: (val: string) => Buffer.from(val, "binary").toString("base64"),
        setTimeout,
        clearTimeout,
      });
      await eventually(() => (polls >= 1 ? true : undefined));
      await new Promise(resolve => setTimeout(resolve, 60));
      suspendWorker?.();
      return { reloads, polls, stored };
    }

    // 1. Stale copied folder where disk manifest is still 1.4.0 must NOT reload (prevents infinite reload loop)
    const staleResult = await runWorkerSimulation({
      loadedVersion: "1.4.0",
      diskManifestVersion: "1.4.0",
    });
    expect(staleResult.polls).toBeGreaterThanOrEqual(1);
    expect(staleResult.reloads).toBe(0);

    // 2. Manual override configuration must NOT auto-reload
    const overrideResult = await runWorkerSimulation({
      loadedVersion: "1.4.0",
      diskManifestVersion: GEMINI_WEB_EXTENSION_VERSION,
      override: true,
    });
    expect(overrideResult.polls).toBeGreaterThanOrEqual(1);
    expect(overrideResult.reloads).toBe(0);

    // 3. In-place Host upgrade where loaded worker is 1.4.0 and disk manifest is 1.5.1 reloads cleanly once
    const upgradedResult = await runWorkerSimulation({
      loadedVersion: "1.4.0",
      diskManifestVersion: GEMINI_WEB_EXTENSION_VERSION,
    });
    expect(upgradedResult.polls).toBeGreaterThanOrEqual(1);
    expect(upgradedResult.reloads).toBe(1);
    expect(upgradedResult.stored.lastAutoReloadTarget).toBe(GEMINI_WEB_EXTENSION_VERSION);
    expect(bridge.extensionHeartbeat?.browserKind).toBe("edge");
  });

  it("warms up the persisted paired browser on session start without focus-stealing or duplicate tabs and falls back to windows.create when 0 windows exist", async () => {
    const stateDir = await temporaryDirectory();
    const workspaceDir = await temporaryDirectory();
    const launched: Array<{ url: string; browserKind?: string }> = [];

    // Phase 1: Brand-new unpaired environment -> activate() must NOT blindly pop open gemini.google.com/app
    const initialRt = new GeminiWebRuntime({
      stateDir,
      autoLaunchChrome: true,
      extensionWaitTimeoutMs: 500,
      launchChromeTab: async (url, opts) => {
        launched.push({ url, ...(opts?.browserKind ? { browserKind: opts.browserKind } : {}) });
      },
    });
    runtimes.push(initialRt);
    await initialRt.start();
    const firstSession = await initialRt.activate({ type: "new", cwd: workspaceDir });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(launched).toEqual([]);

    // Extension pairs once from Microsoft Edge -> persists last-browser.json
    const cfg0 = JSON.parse(await readFile(join(initialRt.extensionDirectory(), "bridge-config.json"), "utf8")) as {
      serverUrl: string;
      token: string;
    };
    await fetch(`${cfg0.serverUrl}/api/ext/poll`, {
      method: "POST",
      headers: {
        "X-Bridge-Token": cfg0.token,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/138.0.0.0 Edg/138.0.0.0",
      },
      body: JSON.stringify({
        activeTabs: 1,
        hasGeminiTab: true,
        activeChatUrls: [CHAT_URL],
        extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      }),
    });
    expect(initialRt.pairedBrowserKind()).toBe("edge");

    // State C (attached): creating another session while a Gemini tab is already open does NOT spawn tabs/windows
    await initialRt.activate({ type: "new", cwd: workspaceDir });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(launched).toEqual([]);
    await initialRt.stop();

    // Phase 2: Restart runtime with Edge completely closed -> remembers "edge" from last-browser.json
    // Also verify a transient launch failure on first activate() rolls back cooldown so the immediate next action retries!
    let failNextLaunch = true;
    const coldRt = new GeminiWebRuntime({
      stateDir,
      autoLaunchChrome: true,
      extensionWaitTimeoutMs: 1200,
      launchChromeTab: async (url, opts) => {
        if (failNextLaunch) {
          failNextLaunch = false;
          throw new Error("transient_spawn_busy");
        }
        launched.push({ url, ...(opts?.browserKind ? { browserKind: opts.browserKind } : {}) });
      },
    });
    runtimes.push(coldRt);
    await coldRt.start();
    expect(coldRt.pairedBrowserKind()).toBe("edge");

    // First activate() experiences transient launch failure -> #lastBrowserLaunchAt is NOT poisoned
    await coldRt.activate({ type: "resume", sessionId: firstSession.sessionId! });
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(launched).toHaveLength(0);

    // Immediate retry activate() succeeds and stamps cooldown
    const resumed = await coldRt.activate({ type: "resume", sessionId: firstSession.sessionId! });
    await eventually(() => (launched.length === 1 ? true : undefined));
    expect(launched).toEqual([{ url: "https://gemini.google.com/app", browserKind: "edge" }]);

    // Rapid second session activation within 15s cooldown must NOT spawn a duplicate browser tab
    await coldRt.activate({ type: "new", cwd: workspaceDir });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(launched).toHaveLength(1);

    // Sending a message right after activate() while Edge is still booting shares the recent launch (still 1 launch)
    const cfg1 = JSON.parse(await readFile(join(coldRt.extensionDirectory(), "bridge-config.json"), "utf8")) as {
      serverUrl: string;
      token: string;
    };
    const events: RuntimeEvent[] = [];
    coldRt.setEventSink(event => events.push(event));
    const fulfillColdTurn = (async () => {
      await new Promise(resolve => setTimeout(resolve, 120));
      const task = await pollUntilTask(cfg1.serverUrl, cfg1.token);
      await finishTask(cfg1.serverUrl, cfg1.token, String(task.id), "warmed reply", CHAT_URL);
    })();
    expect(coldRt.dispatchCommand(resumed.sessionId!, "cmd-warm-1", {
      type: "user_message",
      text: "hello after cold start",
      delivery: "steer",
    })).toBe("handled");
    await fulfillColdTurn;
    await eventually(() => (events.some(e => e.type === "command.result" && e.commandId === "cmd-warm-1" && e.status === "success") ? true : undefined));
    expect(launched).toHaveLength(1);

    // Phase 3: State B (noGeminiTab + 0 open windows in macOS Dock) -> activate() queues warmupUrl and MV3 worker falls back to chrome.windows.create({ focused: false })
    await fetch(`${cfg1.serverUrl}/api/ext/poll`, {
      method: "POST",
      headers: {
        "X-Bridge-Token": cfg1.token,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/138.0.0.0 Edg/138.0.0.0",
      },
      body: JSON.stringify({
        activeTabs: 0,
        hasGeminiTab: false,
        activeChatUrls: [],
        extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      }),
    });
    expect(coldRt.status().state).toBe("noGeminiTab");

    const backgroundSource = await readFile(join(coldRt.extensionDirectory(), "background.js"), "utf8");
    const createdWindows: Array<{ url: string; focused: boolean }> = [];
    let suspendWorker: (() => void) | undefined;
    const noopEvent = { addListener: () => undefined };
    const chromeApi = {
      runtime: {
        getURL: (path: string) => `chrome-extension://${"c".repeat(32)}/${path}`,
        getManifest: () => ({ version: GEMINI_WEB_EXTENSION_VERSION }),
        reload: () => undefined,
        onStartup: noopEvent,
        onInstalled: { addListener: (fn: () => void) => { setTimeout(fn, 0); } },
        onSuspend: { addListener: (fn: () => void) => { suspendWorker = fn; } },
        onMessage: noopEvent,
      },
      storage: {
        local: { get: async () => ({}), set: async () => undefined },
        session: { get: async () => ({}), set: async () => undefined },
      },
      alarms: { create: () => undefined, onAlarm: noopEvent },
      tabs: {
        query: async () => [],
        create: async () => { throw new Error("No current window"); },
        get: async (id: number) => ({ id, url: CHAT_URL, status: "complete", discarded: false }),
        sendMessage: async () => ({ ok: true, version: GEMINI_WEB_EXTENSION_VERSION }),
      },
      windows: {
        create: async (opts: { url: string; focused: boolean }) => {
          createdWindows.push(opts);
          return { id: 101, tabs: [{ id: 501, url: opts.url, status: "complete", discarded: false }] };
        },
      },
      scripting: { executeScript: async () => undefined },
    };

    // Resuming session bound to CHAT_URL queues warmupUrl = CHAT_URL (without OS focus-stealing launch)
    await coldRt.activate({ type: "resume", sessionId: resumed.sessionId! });
    expect(launched).toHaveLength(1);

    const extFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/bridge-config.json")) {
        const text = await readFile(join(coldRt.extensionDirectory(), "bridge-config.json"), "utf8");
        return new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return fetch(input, init);
    };
    runInNewContext(backgroundSource, {
      chrome: chromeApi,
      navigator: { userAgent: "Mozilla/5.0 Chrome/138.0.0.0 Edg/138.0.0.0" },
      fetch: extFetch,
      AbortController,
      URL,
      Blob,
      Uint8Array,
      ArrayBuffer,
      btoa: (val: string) => Buffer.from(val, "binary").toString("base64"),
      setTimeout,
      clearTimeout,
    });
    const openedWin = await eventually(() => createdWindows[0]);
    expect(openedWin).toEqual({ url: CHAT_URL, focused: false });
    suspendWorker?.();
  });

  it("synchronizes localized/tier/versioned model catalogs and bidirectional active model selection between Gemini Web and App", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const workspace = join(stateDir, "model-sync-ws");
    await fsMkdir(workspace, { recursive: true });
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · MCC" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));

    // 1. Extension reports Chinese localized model catalog ("自动 / 快速 / 思考 / Pro") and active Web model ("思考" -> neon)
    await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
      availableMcps: ["Orbis MCC"],
      availableModels: [
        { value: "auto", label: "自动", description: "根据需要自动调整" },
        { value: "helium", label: "快速", description: "日常协助" },
        { value: "neon", label: "思考", description: "深入分析" },
        { value: "carbon", label: "Pro", description: "编码与复杂任务" },
      ],
      activeModel: { value: "neon", label: "思考" },
      blockedReason: "",
      account: "orbis-test@example.com",
      extensionVersion: "1.5.0",
    });

    // SessionConfigurationCatalog mirrors the exact Web labels and defaults to the active Web model ("neon" / "思考")
    const catalog = await runtime.sessionConfiguration(workspace);
    expect(catalog.defaults.model).toBe("neon");
    expect(catalog.models.map(m => ({ value: m.value, label: m.label }))).toEqual([
      { value: "auto", label: "自动" },
      { value: "helium", label: "快速" },
      { value: "neon", label: "思考" },
      { value: "carbon", label: "Pro" },
    ]);

    const activation = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = activation.sessionId!;
    expect(runtime.directoryEntries()[0]).toMatchObject({
      runtimeId,
      model: { id: "neon", name: "思考" },
      modelSelection: { model: "neon" },
    });

    // 2. App switches model via /model 快速 -> queues immediate controlSync to switch Chrome's Gemini Web dropdown even while idle in Task mode
    expect(runtime.dispatchCommand(runtimeId, "cmd-switch-fast", {
      type: "slash.execute",
      name: "model",
      args: "快速",
    })).toBe("handled");
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-switch-fast" && e.event.status === "success"));
    expect(runtime.directoryEntries()[0]).toMatchObject({
      model: { id: "helium", name: "快速" },
      modelSelection: { model: "helium" },
    });

    const syncPoll = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
    });
    expect((syncPoll.data as { controlSync: unknown }).controlSync).toMatchObject({
      sessionUuid: runtimeId.slice("gemini-web:".length),
      model: "helium",
      mode: "task",
    });

    // 3. User changes model directly on Gemini Web to Pro -> updates Host session & pushes updated model metadata to App immediately
    const ctxRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      chatUrl: CHAT_URL,
      model: "carbon",
      modelLabel: "Pro",
      mode: "task",
    });
    expect(ctxRes.status).toBe(200);
    expect(runtime.directoryEntries()[0]).toMatchObject({
      model: { id: "carbon", name: "Pro" },
      modelSelection: { model: "carbon" },
    });

    // 4. Verify content.js parseModelChoiceFromText, detectCurrentPageModel, recordOverlayModels, and applyWebControls in Task mode
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: config.serverUrl, token: config.token });
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");
    let activePickerLabel = "Open mode picker, currently Neon";
    let menuOpen = false;
    const pickedChoices: string[] = [];

    class PickerNode {
      nodeType = 1;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: PickerNode[] = [];
      parentElement: PickerNode | null = null;
      style: Record<string, string> = {};
      onClick?: (() => void) | undefined;
      constructor(type: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null, onClick?: () => void) {
        this.nodeType = type;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
        this.onClick = onClick;
      }
      get isConnected(): boolean { return true; }
      get id(): string { return this.attrs.id ?? ""; }
      get children(): PickerNode[] { return this.childNodes.filter(c => c.nodeType === 1); }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      appendChild(c: PickerNode): PickerNode { c.parentElement = this; this.childNodes.push(c); return c; }
      replaceWith(c: PickerNode): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) { c.parentElement = this.parentElement; this.parentElement.childNodes[idx] = c; }
      }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
      }
      cloneNode(deep = false): PickerNode {
        const cp = new PickerNode(this.nodeType, this.tagName, this.attrs, this.nodeValue);
        cp.style = { ...this.style };
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      }
      removeChild(c: PickerNode): PickerNode {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) { this.childNodes.splice(idx, 1); c.parentElement = null; }
        return c;
      }
      getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
      hasAttribute(k: string): boolean { return k in this.attrs; }
      setAttribute(k: string, v: string): void { this.attrs[k] = v; }
      getBoundingClientRect() {
        return this.style.display === "none"
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 100, top: 800, right: 200, bottom: 840, width: 100, height: 40 };
      }
      dispatchEvent() { return true; }
      scrollIntoView() {}
      click() { this.onClick?.(); }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        for (const raw of group.split(",")) {
          const parts = raw.trim().split(/\s+/).filter(Boolean);
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) continue;
          let anc = this.parentElement;
          let ok = true;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) { ok = false; break; }
            anc = anc.parentElement;
          }
          if (ok) return true;
        }
        return false;
      }
      closest(g: string): PickerNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): PickerNode[] {
        const out: PickerNode[] = [];
        const walk = (n: PickerNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): PickerNode | null { return this.querySelectorAll(g)[0] ?? null; }
      attachShadow() { return new PickerNode(1, "shadow-root"); }
    }

    const overlay = new PickerNode(1, "div", { class: "cdk-overlay-container" });
    const modeBtn = new PickerNode(1, "button", { "aria-label": activePickerLabel }, null, () => {
      menuOpen = !menuOpen;
      overlay.childNodes = [];
      if (menuOpen) {
        for (const [title, desc] of [["自动", "根据需要自动调整"], ["快速", "日常协助"], ["思考", "深入分析"], ["Pro", "编码与复杂工作"]] as const) {
          const item = new PickerNode(1, "div", { role: "menuitemradio" }, null, () => {
            pickedChoices.push(title);
            activePickerLabel = `打开模式选择器，当前为${title}`;
            modeBtn.setAttribute("aria-label", activePickerLabel);
            overlay.childNodes = [];
            menuOpen = false;
          });
          const tDiv = new PickerNode(1, "div");
          tDiv.appendChild(new PickerNode(3, "", {}, title));
          const dDiv = new PickerNode(1, "div");
          dDiv.appendChild(new PickerNode(3, "", {}, desc));
          item.appendChild(tDiv);
          item.appendChild(dDiv);
          overlay.appendChild(item);
        }
      }
    });
    const switcher = new PickerNode(1, "bard-mode-switcher");
    switcher.appendChild(modeBtn);
    const main = new PickerNode(1, "main");
    main.appendChild(switcher);
    const body = new PickerNode(1, "body");
    body.appendChild(main);
    body.appendChild(overlay);
    const html = new PickerNode(1, "html");
    html.appendChild(new PickerNode(1, "head"));
    html.appendChild(body);

    const sentRuntimeMessages: Array<Record<string, unknown>> = [];
    const win: Record<string, unknown> = { innerWidth: 1440, innerHeight: 900, getSelection: () => null };
    const parsed = new URL(CHAT_URL);
    runInNewContext(contentJs, {
      window: win,
      document: {
        documentElement: html,
        head: html.children[0]!,
        body,
        activeElement: body,
        querySelector: (s: string) => html.querySelector(s),
        querySelectorAll: (s: string) => html.querySelectorAll(s),
        createElement: (t: string) => new PickerNode(1, t),
        createElementNS: (_ns: string, t: string) => new PickerNode(1, t),
        createTextNode: (t: string) => new PickerNode(3, "", {}, t),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      location: { href: CHAT_URL, origin: parsed.origin, pathname: parsed.pathname, hostname: parsed.hostname },
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      MouseEvent: class { constructor(public type: string, public init?: unknown) {} },
      PointerEvent: class { constructor(public type: string, public init?: unknown) {} },
      KeyboardEvent: class { constructor(public type: string, public init?: unknown) {} },
      getComputedStyle: (n: PickerNode) => ({
        display: n.style.display || "block",
        visibility: "visible",
        opacity: "1",
        overflowY: "visible",
        fontFamily: "sans-serif",
        color: "rgb(0,0,0)",
        backgroundColor: "rgb(255,255,255)",
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      chrome: {
        runtime: {
          getManifest: () => ({ version: "1.5.0" }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async (msg: Record<string, unknown>) => {
            sentRuntimeMessages.push(msg);
            if (msg.type === "GET_ORBIS_CONTEXT") {
              return { ok: true, context: { boundSessionId: runtimeId, cwd: workspace, mode: "task", model: "helium", resolvedMcps: [], availableMcps: [] } };
            }
            return { ok: true };
          },
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
    });

    const api = win.__orbisGeminiWebBridge as {
      detectCurrentPageModel: () => { value: string; label: string } | null;
      parseModelChoiceFromText: (raw: string) => { value: string; label: string } | null;
      applyWebControls: (controls: Record<string, unknown>) => Promise<{ ok: boolean }>;
      dispose: () => void;
    };
    expect(api.detectCurrentPageModel()).toEqual({ value: "neon", label: "Neon" });
    expect(api.parseModelChoiceFromText("2.5 Pro Experimental")).toEqual(expect.objectContaining({ value: "2.5-pro", label: "2.5 Pro" }));
    expect(api.parseModelChoiceFromText("2.0 Flash Thinking")).toEqual(expect.objectContaining({ value: "2.0-flash-thinking", label: "2.0 Flash Thinking" }));

    // Applying App -> Web controlSync in Task mode switches Gemini Web's dropdown to "快速" without bouncing SET_ORBIS_CONTEXT back
    sentRuntimeMessages.length = 0;
    await expect(api.applyWebControls({
      id: "sync-1",
      sessionUuid: runtimeId.slice("gemini-web:".length),
      chatUrl: CHAT_URL,
      model: "helium",
      thinking: "auto",
      mode: "task",
    })).resolves.toEqual({ ok: true });
    expect(pickedChoices).toEqual(["快速"]);
    expect(api.detectCurrentPageModel()).toEqual({ value: "helium", label: "快速" });
    expect(sentRuntimeMessages.some(m => m.type === "SET_ORBIS_CONTEXT")).toBe(false);
    expect(sentRuntimeMessages.find(m => m.type === "PAGE_STATUS")).toMatchObject({
      availableModels: [
        { value: "auto", label: "自动", description: "根据需要自动调整" },
        { value: "helium", label: "快速", description: "日常协助" },
        { value: "neon", label: "思考", description: "深入分析" },
        { value: "carbon", label: "Pro", description: "编码与复杂工作" },
      ],
      activeModel: { value: "helium", label: "快速" },
    });
    api.dispose();
  });

  it("streams Web-sent turns under Angular CDK DOM virtualization, auto-binds new /app Web chats, and reconciles missed tail turns", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const workspace = join(stateDir, "virtual-passive-ws");
    await fsMkdir(workspace, { recursive: true });
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · MCC" });
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));

    await markExtensionOnline(config.serverUrl, config.token);

    // 1. Open a brand-new unbound session in App, then user types directly on Gemini Web (/app -> /app/new_web_thread_1)
    const unboundAct = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = unboundAct.sessionId!;
    const newWebChatUrl = "https://gemini.google.com/app/new_web_thread_1";

    const progressRes = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: newWebChatUrl,
      userText: "You said @Orbis MCC [Orbis Workspace: " + workspace + "]\n\norbis怎么15G",
      thinkingText: "正在检查目录体积",
      responseText: "让我先看看各个子目录…",
      phase: "progress",
      turnKey: "web-turn-live-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
      model: "neon",
      modelLabel: "Neon",
    });
    expect(progressRes.status).toBe(200);
    expect(runtime.directoryEntries()[0]).toMatchObject({
      runtimeId,
      status: "running",
      model: { id: "neon", name: "Neon" },
    });

    // Correlate a live MCP tool call during the Web-initiated turn!
    runtime.recordGeminiMcpToolCall({
      callId: "web-mcp-001",
      toolName: "run_command",
      args: { cwd: workspace, command: "du -sh *" },
      phase: "start",
      startedAt: Date.now(),
    });
    runtime.recordGeminiMcpToolCall({
      callId: "web-mcp-001",
      toolName: "run_command",
      args: { cwd: workspace, command: "du -sh *" },
      phase: "finish",
      startedAt: Date.now() - 120,
      completedAt: Date.now(),
      ok: true,
      preview: "15G worktrees",
      fullText: "15G worktrees",
    });
    await new Promise(resolve => setTimeout(resolve, 60));

    // Settle the Web-initiated turn
    const completeRes = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: newWebChatUrl,
      userText: "You said @Orbis MCC orbis怎么15G",
      thinkingText: "正在检查目录体积",
      responseText: "主要是多个 worktree 的 node_modules 和编译缓存占用了 15GB。",
      phase: "completed",
      turnKey: "web-turn-live-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
      model: "neon",
      modelLabel: "Neon",
    });
    expect(completeRes.status).toBe(200);
    expect(runtime.directoryEntries()[0]).toMatchObject({ runtimeId, status: "idle" });

    const transcript1 = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 10);
    expect(transcript1?.messages).toEqual([
      { role: "user", text: "orbis怎么15G" },
      { role: "assistant", text: "主要是多个 worktree 的 node_modules 和编译缓存占用了 15GB。" },
    ]);
    const sessionJson = JSON.parse(await readFile(join(stateDir, "gemini-web", "sessions", `${runtimeId.slice("gemini-web:".length)}.json`), "utf8")) as {
      chatUrl?: string;
      entries: Array<{ data: { message?: { role?: string } } }>;
    };
    expect(sessionJson.chatUrl).toBe(newWebChatUrl);
    expect(sessionJson.entries.some(e => e.data.message?.role === "tool")).toBe(true);

    // 2. Brand-new completely unbound Web chat URL with no empty active session auto-creates a bound session in catalog
    const brandNewUrl = "https://gemini.google.com/app/spontaneous_web_chat_2";
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: brandNewUrl,
      userText: "网页直接新建的第二个话题",
      thinkingText: "",
      responseText: "已自动同步创建会话到 App 列表。",
      phase: "completed",
      turnKey: "web-turn-live-2",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
    });
    const allCatalog = await runtime.catalog(false);
    const createdSummary = allCatalog.find(s => s.sessionId !== runtimeId);
    expect(createdSummary).toBeDefined();
    const transcript2 = await runtime.readTranscript({ sessionId: createdSummary!.sessionId, cwd: workspace }, 10);
    expect(transcript2?.messages).toEqual([
      { role: "user", text: "网页直接新建的第二个话题" },
      { role: "assistant", text: "已自动同步创建会话到 App 列表。" },
    ]);

    // 3. Verify content.js observePassive handles Angular CDK virtual-scroll unmounting (userCount stays 2, responseCount drops 2 -> 1 -> 2)
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: config.serverUrl, token: config.token });
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");
    let generating = false;
    const passivePayloads: Array<Record<string, unknown>> = [];

    class VirtNode {
      nodeType = 1;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: VirtNode[] = [];
      parentElement: VirtNode | null = null;
      style: Record<string, string> = {};
      constructor(type: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null) {
        this.nodeType = type;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
      }
      get isConnected(): boolean { return true; }
      get id(): string { return this.attrs.id ?? ""; }
      get className(): string { return this.attrs.class ?? ""; }
      get classList() {
        return {
          contains: (c: string) => (this.attrs.class ?? "").split(/\s+/).filter(Boolean).includes(c),
        };
      }
      get children(): VirtNode[] { return this.childNodes.filter(c => c.nodeType === 1); }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      appendChild(c: VirtNode): VirtNode { c.parentElement = this; this.childNodes.push(c); return c; }
      replaceWith(c: VirtNode): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) { c.parentElement = this.parentElement; this.parentElement.childNodes[idx] = c; }
      }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
      }
      cloneNode(deep = false): VirtNode {
        const cp = new VirtNode(this.nodeType, this.tagName, this.attrs, this.nodeValue);
        cp.style = { ...this.style };
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      }
      contains(other: VirtNode | null): boolean {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      removeChild(c: VirtNode): VirtNode {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) { this.childNodes.splice(idx, 1); c.parentElement = null; }
        return c;
      }
      getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
      hasAttribute(k: string): boolean { return k in this.attrs; }
      setAttribute(k: string, v: string): void { this.attrs[k] = v; }
      getBoundingClientRect() {
        return this.style.display === "none"
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 40, top: 100, right: 840, bottom: 260, width: 800, height: 160 };
      }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        for (const raw of group.split(",")) {
          const parts = raw.trim().match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) ?? [];
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) continue;
          let anc = this.parentElement;
          let ok = true;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) { ok = false; break; }
            anc = anc.parentElement;
          }
          if (ok) return true;
        }
        return false;
      }
      closest(g: string): VirtNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): VirtNode[] {
        const out: VirtNode[] = [];
        const walk = (n: VirtNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): VirtNode | null { return this.querySelectorAll(g)[0] ?? null; }
      attachShadow() { return new VirtNode(1, "shadow-root"); }
    }

    const mkTurn = (uTxt: string, aTxt: string, thoughtTxt = "") => {
      const wrap = new VirtNode(1, "div", { class: "conversation-container" });
      const uq = new VirtNode(1, "user-query");
      const qt = new VirtNode(1, "div", { class: "query-text" });
      qt.appendChild(new VirtNode(3, "", {}, uTxt));
      uq.appendChild(qt);
      const mr = new VirtNode(1, "model-response");
      if (thoughtTxt) {
        const th = new VirtNode(1, "spark-thinking-steps");
        const hdr = new VirtNode(1, "div", { class: "thinking-header", "aria-label": thoughtTxt });
        th.appendChild(hdr);
        mr.appendChild(th);
      }
      if (aTxt) {
        const mc = new VirtNode(1, "message-content");
        const md = new VirtNode(1, "div", { class: "markdown markdown-main-panel" });
        const p = new VirtNode(1, "p");
        p.appendChild(new VirtNode(3, "", {}, aTxt));
        md.appendChild(p);
        mc.appendChild(md);
        mr.appendChild(mc);
      }
      wrap.appendChild(uq);
      wrap.appendChild(mr);
      return { wrap, uq, mr };
    };

    const t7 = mkTurn("第七轮问题", "第七轮回答");
    const t8 = mkTurn("再看看", "收到，已准备好");
    const stopBtn = new VirtNode(1, "button", { "aria-label": "Stop response" });
    stopBtn.style.display = "none";

    const main = new VirtNode(1, "main");
    // Unmounted virtualized placeholders 0..6
    for (let i = 0; i < 7; i++) main.appendChild(new VirtNode(1, "div", { class: "conversation-container" }));
    main.appendChild(t7.wrap);
    main.appendChild(t8.wrap);
    main.appendChild(stopBtn);
    const body = new VirtNode(1, "body");
    body.appendChild(main);
    const html = new VirtNode(1, "html");
    html.appendChild(new VirtNode(1, "head"));
    html.appendChild(body);

    const win: Record<string, unknown> = { innerWidth: 1440, innerHeight: 900, getSelection: () => null };
    const parsed = new URL(CHAT_URL);
    runInNewContext(contentJs, {
      window: win,
      document: {
        documentElement: html,
        head: html.children[0]!,
        body,
        activeElement: body,
        querySelector: (s: string) => html.querySelector(s),
        querySelectorAll: (s: string) => html.querySelectorAll(s),
        createElement: (t: string) => new VirtNode(1, t),
        createElementNS: (_ns: string, t: string) => new VirtNode(1, t),
        createTextNode: (t: string) => new VirtNode(3, "", {}, t),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      location: { href: CHAT_URL, origin: parsed.origin, pathname: parsed.pathname, hostname: parsed.hostname },
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: (n: VirtNode) => ({
        display: n.style.display || "block",
        visibility: "visible",
        opacity: "1",
        overflowY: "visible",
        fontFamily: "sans-serif",
        color: "rgb(0,0,0)",
        backgroundColor: "rgb(255,255,255)",
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      chrome: {
        runtime: {
          getManifest: () => ({ version: "1.5.0" }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === "PASSIVE_TURN") passivePayloads.push(msg.turn as Record<string, unknown>);
            if (msg.type === "GET_ORBIS_CONTEXT") {
              return {
                ok: true,
                context: {
                  boundSessionId: runtimeId,
                  cwd: workspace,
                  mode: "task",
                  model: "neon",
                  lastUserText: "再看看",
                  lastAssistantText: "收到，已准备好",
                  resolvedMcps: [],
                  availableMcps: [],
                },
              };
            }
            return { ok: true };
          },
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
    });

    const api = win.__orbisGeminiWebBridge as { observePassive: () => void; dispose: () => void };
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(passivePayloads).toHaveLength(0);

    // Simulate Angular CDK virtual scroll: t7 unmounts at top while t9 mounts at bottom with empty markdown + thinking!
    // Total mounted user-query stays 2 (t8 + t9) and mounted non-empty model-response drops from 2 -> 1!
    t7.wrap.childNodes = [];
    generating = true;
    stopBtn.style.display = "block";
    void generating;
    const t9 = mkTurn("orbis怎么15G", "", "分析磁盘占用");
    main.remove();
    const main2 = new VirtNode(1, "main");
    for (let i = 0; i < 8; i++) main2.appendChild(new VirtNode(1, "div", { class: "conversation-container" }));
    main2.appendChild(t8.wrap);
    main2.appendChild(t9.wrap);
    main2.appendChild(stopBtn);
    body.appendChild(main2);

    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(passivePayloads).toHaveLength(1);
    expect(passivePayloads[0]).toMatchObject({
      chatUrl: CHAT_URL,
      userText: "orbis怎么15G",
      thinkingText: "分析磁盘占用",
      responseText: "",
      phase: "progress",
      liveObserved: true,
    });

    // Now t9 finishes generating its markdown response and stopBtn hides
    const mc9 = new VirtNode(1, "message-content");
    const md9 = new VirtNode(1, "div", { class: "markdown markdown-main-panel" });
    const p9 = new VirtNode(1, "p");
    p9.appendChild(new VirtNode(3, "", {}, "worktrees 占了 15G。"));
    md9.appendChild(p9);
    mc9.appendChild(md9);
    t9.mr.appendChild(mc9);
    stopBtn.style.display = "none";

    // Two settled ticks -> emits completed passive turn!
    api.observePassive();
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(passivePayloads).toHaveLength(2);
    expect(passivePayloads[1]).toMatchObject({
      chatUrl: CHAT_URL,
      userText: "orbis怎么15G",
      thinkingText: "分析磁盘占用",
      responseText: "worktrees 占了 15G。",
      phase: "completed",
      liveObserved: true,
    });

    // Remounting a fresh DOM node with identical tail text (scroll up -> scroll down) must NOT re-emit
    const t9Remount = mkTurn("orbis怎么15G", "worktrees 占了 15G。", "分析磁盘占用");
    t9.wrap.remove();
    main2.appendChild(t9Remount.wrap);
    api.observePassive();
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(passivePayloads).toHaveLength(2);

    // Scrolling up so t9 unmounts into an empty 900px virtual-scroll placeholder below t8 must NOT treat t8 as a new turn
    t9Remount.wrap.childNodes = [];
    api.observePassive();
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(passivePayloads).toHaveLength(2);
    api.dispose();
  });

  it("syncs Web-deleted conversations to App, keeps App archive reversible with instant contextRevision wakeup, and avoids overlapping native sidebar '...' menus", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const wsA = join(stateDir, "ws-alpha");
    const wsB = join(stateDir, "ws-beta");
    await fsMkdir(wsA, { recursive: true });
    await fsMkdir(wsB, { recursive: true });
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis · Workstation" });

    const offlines: Array<{ runtimeId: string; reason: string }> = [];
    const archiveChanges: Array<{ sessionId: string; archived: boolean }> = [];
    let catalogChanges = 0;
    runtime.onOffline = (meta, reason) => offlines.push({ runtimeId: meta.runtimeId, reason });
    runtime.onArchiveChange = (sessionId, archived) => archiveChanges.push({ sessionId, archived });
    runtime.onCatalogChange = () => { catalogChanges += 1; };

    await markExtensionOnline(config.serverUrl, config.token);

    // 1. Create two active bound sessions: s1 (to be deleted on Web) and s2 (to be archived in App)
    const url1 = "https://gemini.google.com/app/webdel111aaa";
    const url2 = "https://gemini.google.com/app/apparch222bbb";
    const act1 = await runtime.activate({ type: "new", cwd: wsA });
    const s1 = act1.sessionId!;
    const p1 = (async () => {
      const task = await pollUntilTask(config.serverUrl, config.token);
      await finishTask(config.serverUrl, config.token, String(task.id), "reply 1", url1);
    })();
    runtime.dispatchCommand(s1, "c1", { type: "user_message", text: "first thread", delivery: "steer" });
    await p1;

    const act2 = await runtime.activate({ type: "new", cwd: wsA });
    const s2 = act2.sessionId!;
    const p2 = (async () => {
      const task = await pollUntilTask(config.serverUrl, config.token);
      await finishTask(config.serverUrl, config.token, String(task.id), "reply 2", url2);
    })();
    runtime.dispatchCommand(s2, "c2", { type: "user_message", text: "second thread", delivery: "steer" });
    await p2;
    await eventually(async () => ((await runtime.catalog(false)).length === 2 ? true : undefined));

    const pollBefore = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [url1],
    });
    const revBefore = (pollBefore.data as { contextRevision: number }).contextRevision;
    expect(typeof revBefore).toBe("number");

    // 2. App archives s2 -> bumps contextRevision for instant Web sidebar refresh, moves s2 to catalog(true) (reversible, not deleted), and includes both chatIds in knownChatIds
    await runtime.setArchived(s2, true);
    const pollAfterArchive = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [url1],
    });
    expect((pollAfterArchive.data as { contextRevision: number }).contextRevision).toBeGreaterThan(revBefore);
    expect((await runtime.catalog(false)).map(s => s.sessionId)).toEqual([s1]);
    expect((await runtime.catalog(true)).map(s => s.sessionId)).toEqual([s2]);

    const ctxAfterArchive = await requestJson(config.serverUrl, config.token, `/api/ext/context?chatUrl=${encodeURIComponent(url1)}`, "GET");
    const snap1 = (ctxAfterArchive.data as { context: { sidebarSessions: Array<{ sessionId: string }>; knownChatIds: string[] } }).context;
    expect(snap1.sidebarSessions.map(s => s.sessionId)).toEqual([s1]);
    expect(snap1.knownChatIds).toEqual(expect.arrayContaining(["webdel111aaa", "apparch222bbb"]));

    // Moving archived url2 into wsB from Web sidebar unarchives and reuses s2 instead of creating a duplicate session
    archiveChanges.length = 0;
    const moveArchivedRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      chatUrl: url2,
      cwd: wsB,
      mode: "task",
    });
    expect(moveArchivedRes.status).toBe(200);
    expect(archiveChanges).toEqual([{ sessionId: s2, archived: false }]);
    expect((await runtime.catalog(false)).map(s => s.sessionId).sort()).toEqual([s1, s2].sort());
    expect(await runtime.catalog(true)).toHaveLength(0);

    // Re-archive s2, then delete BOTH active url1 and archived url2 from Web -> s1 detaches with session_deleted + emits archiveChanged(true) to evict mobile cache, and both vanish from active & archived catalogs
    await runtime.setArchived(s2, true);
    archiveChanges.length = 0;
    offlines.length = 0;
    const catBeforeDel = catalogChanges;

    const delRes = await requestJson(config.serverUrl, config.token, "/api/ext/deleted-chats", "POST", {
      chatIds: ["webdel111aaa", url2],
      chatUrl: "https://gemini.google.com/app",
    });
    expect(delRes.status).toBe(200);
    expect(offlines).toContainEqual({ runtimeId: s1, reason: "session_deleted" });
    expect(archiveChanges).toEqual([{ sessionId: s1, archived: true }]);
    expect(catalogChanges).toBeGreaterThan(catBeforeDel);
    expect(await runtime.catalog(false)).toHaveLength(0);
    expect(await runtime.catalog(true)).toHaveLength(0);

    // 3. Verify content.js sidebar button placement (0px overlap with native '...' and pin buttons) + interactive & passive delete detection
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: config.serverUrl, token: config.token });
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");

    type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
    class SideNode {
      nodeType = 1;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: SideNode[] = [];
      parentElement: SideNode | null = null;
      box: Box = { left: 0, top: 0, right: 280, bottom: 36, width: 280, height: 36 };
      styleObj: Record<string, string> = {};
      listeners: Record<string, Array<(e: unknown) => void>> = {};
      onclick: ((e: unknown) => void) | null = null;
      type = "";
      title = "";
      constructor(nodeType: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null, box?: Box) {
        this.nodeType = nodeType;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
        if (box) this.box = box;
      }
      get style() {
        const applyRight = (rPx: number): void => {
          if (!this.parentElement) return;
          const pr = this.parentElement.box;
          this.box = {
            left: pr.right - rPx - 26,
            top: pr.top + 5,
            right: pr.right - rPx,
            bottom: pr.top + 31,
            width: 26,
            height: 26,
          };
        };
        return new Proxy(this.styleObj, {
          get(target, prop: string) {
            if (prop === "setProperty") {
              return (k: string, v: string) => {
                target[k] = v;
              };
            }
            if (prop === "removeProperty") {
              return (k: string) => {
                delete target[k];
              };
            }
            return target[prop] ?? "";
          },
          set(target, prop: string, val: string) {
            target[prop] = val;
            if (prop === "right") {
              applyRight(parseFloat(val) || 0);
            }
            return true;
          },
        });
      }
      get isConnected(): boolean { return true; }
      get id(): string { return this.attrs.id ?? ""; }
      set id(v: string) { this.attrs.id = v; }
      get className(): string { return this.attrs.class ?? ""; }
      set className(v: string) { this.attrs.class = v; }
      get href(): string { return this.attrs.href ?? ""; }
      get classList() {
        return {
          contains: (c: string) => (this.attrs.class ?? "").split(/\s+/).filter(Boolean).includes(c),
        };
      }
      get children(): SideNode[] { return this.childNodes.filter(c => c.nodeType === 1); }
      get nextElementSibling(): SideNode | null {
        if (!this.parentElement) return null;
        const sibs = this.parentElement.children;
        const i = sibs.indexOf(this);
        return i >= 0 && i + 1 < sibs.length ? sibs[i + 1]! : null;
      }
      get previousElementSibling(): SideNode | null {
        if (!this.parentElement) return null;
        const sibs = this.parentElement.children;
        const i = sibs.indexOf(this);
        return i > 0 ? sibs[i - 1]! : null;
      }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      set textContent(v: string) { this.childNodes = [new SideNode(3, "", {}, v)]; }
      appendChild(c: SideNode): SideNode { c.parentElement = this; this.childNodes.push(c); return c; }
      prepend(c: SideNode): void { c.parentElement = this; this.childNodes.unshift(c); }
      insertBefore(c: SideNode, ref: SideNode | null): SideNode {
        c.parentElement = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, c);
        else this.childNodes.push(c);
        return c;
      }
      append(...nodes: SideNode[]): void { for (const n of nodes) this.appendChild(n); }
      removeChild(c: SideNode): SideNode {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) { this.childNodes.splice(idx, 1); c.parentElement = null; }
        return c;
      }
      remove(): void { if (this.parentElement) this.parentElement.removeChild(this); }
      cloneNode(deep = false): SideNode {
        const cp = new SideNode(this.nodeType, this.tagName, this.attrs, this.nodeValue, { ...this.box });
        cp.styleObj = { ...this.styleObj };
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      }
      contains(other: SideNode | null): boolean {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentElement; }
        return false;
      }
      getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
      hasAttribute(k: string): boolean { return k in this.attrs; }
      setAttribute(k: string, v: string): void { this.attrs[k] = v; }
      removeAttribute(k: string): void { delete this.attrs[k]; }
      addEventListener(ev: string, fn: (e: unknown) => void): void { (this.listeners[ev] ??= []).push(fn); }
      removeEventListener(): void {}
      getBoundingClientRect(): Box { return this.styleObj.display === "none" ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } : this.box; }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        for (const raw of group.split(",")) {
          const parts = raw.trim().match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) ?? [];
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) continue;
          let anc = this.parentElement;
          let ok = true;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) { ok = false; break; }
            anc = anc.parentElement;
          }
          if (ok) return true;
        }
        return false;
      }
      closest(g: string): SideNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): SideNode[] {
        const out: SideNode[] = [];
        const walk = (n: SideNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): SideNode | null { return this.querySelectorAll(g)[0] ?? null; }
      attachShadow() { return new SideNode(1, "shadow-root"); }
    }

    const mkSidebarRow = (chatId: string, title: string, topY: number, withPin = false) => {
      const row = new SideNode(1, "div", { class: "conversation-items-container" }, null, { left: 0, top: topY, right: 280, bottom: topY + 36, width: 280, height: 36 });
      const anchor = new SideNode(1, "a", { class: "conversation", href: `/app/${chatId}` }, null, { left: 0, top: topY, right: 280, bottom: topY + 36, width: 280, height: 36 });
      const titleDiv = new SideNode(1, "div", { class: "conversation-title" });
      titleDiv.appendChild(new SideNode(3, "", {}, title));
      anchor.appendChild(titleDiv);
      const actionsWrap = new SideNode(1, "div", { class: "conversation-actions-container" }, null, { left: withPin ? 210 : 242, top: topY, right: 276, bottom: topY + 36, width: withPin ? 66 : 34, height: 36 });
      if (withPin) {
        const pinIcon = new SideNode(1, "mat-icon", { class: "pin-icon", "data-test-id": "pin-icon" }, null, { left: 212, top: topY + 6, right: 236, bottom: topY + 30, width: 24, height: 24 });
        pinIcon.appendChild(new SideNode(3, "", {}, "push_pin"));
        actionsWrap.appendChild(pinIcon);
      }
      const dotsBtn = new SideNode(1, "button", {
        class: "conversation-actions-menu-button",
        "data-test-id": "actions-menu-button",
        "aria-label": "Open menu for conversation actions",
      }, null, { left: 244, top: topY + 4, right: 272, bottom: topY + 32, width: 28, height: 28 });
      const dotsIcon = new SideNode(1, "mat-icon");
      dotsIcon.appendChild(new SideNode(3, "", {}, "more_vert"));
      dotsBtn.appendChild(dotsIcon);
      actionsWrap.appendChild(dotsBtn);
      row.appendChild(anchor);
      row.appendChild(actionsWrap);
      const customHost = new SideNode(1, "conversation-item", {}, null, { left: 0, top: topY, right: 0, bottom: topY + 18, width: 0, height: 18 });
      customHost.styleObj.display = "inline";
      customHost.appendChild(row);
      return { customHost, row, anchor, dotsBtn };
    };

    const sidenav = new SideNode(1, "bard-sidenav", {}, null, { left: 0, top: 0, right: 288, bottom: 900, width: 288, height: 900 });
    const convList = new SideNode(1, "conversations-list", {}, null, { left: 0, top: 120, right: 280, bottom: 800, width: 280, height: 680 });
    const rTop = mkSidebarRow("chat_top_pinned", "置顶会话", 120, true);
    const rMid = mkSidebarRow("chat_mid_interactive", "待交互删除会话", 160, false);
    const rPass = mkSidebarRow("chat_passive_del", "待被动同步删除会话", 200, false);
    const rTail = mkSidebarRow("chat_older_anchor", "较早锚点会话", 240, false);
    convList.append(rTop.customHost, rMid.customHost, rPass.customHost, rTail.customHost);
    sidenav.appendChild(convList);

    const overlay = new SideNode(1, "div", { class: "cdk-overlay-container" });
    const main = new SideNode(1, "main");
    const body = new SideNode(1, "body");
    body.append(sidenav, main, overlay);
    const html = new SideNode(1, "html");
    html.append(new SideNode(1, "head"), body);

    const deletedReports: string[][] = [];
    const mockContext = {
      boundSessionId: null,
      cwd: wsA,
      defaultCwd: wsA,
      mode: "task",
      model: "neon",
      resolvedMcps: ["Orbis Workstation"],
      availableMcps: ["Orbis Workstation"],
      recentWorkspaces: [wsA],
      knownChatIds: ["chat_top_pinned", "chat_mid_interactive", "chat_passive_del", "chat_older_anchor"],
      sidebarSessions: [
        { sessionId: "gemini-web:11111111-1111-4111-8111-111111111111", title: "待交互删除会话", cwd: wsA, chatUrl: "https://gemini.google.com/app/chat_mid_interactive", geminiChatId: "chat_mid_interactive", mode: "task", modifiedAt: Date.now() },
        { sessionId: "gemini-web:22222222-2222-4222-8222-222222222222", title: "待被动同步删除会话", cwd: wsA, chatUrl: "https://gemini.google.com/app/chat_passive_del", geminiChatId: "chat_passive_del", mode: "task", modifiedAt: Date.now() },
      ],
    };

    const win: Record<string, unknown> = { innerWidth: 1440, innerHeight: 900, getSelection: () => null };
    const homeParsed = new URL("https://gemini.google.com/app");
    runInNewContext(contentJs, {
      window: win,
      document: {
        documentElement: html,
        head: html.children[0]!,
        body,
        activeElement: body,
        querySelector: (s: string) => html.querySelector(s),
        querySelectorAll: (s: string) => html.querySelectorAll(s),
        createElement: (t: string) => new SideNode(1, t),
        createElementNS: (_ns: string, t: string) => new SideNode(1, t),
        createTextNode: (t: string) => new SideNode(3, "", {}, t),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      location: { href: homeParsed.toString(), origin: homeParsed.origin, pathname: homeParsed.pathname, hostname: homeParsed.hostname },
      URL,
      MouseEvent: class {},
      PointerEvent: class {},
      KeyboardEvent: class {},
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: (n: SideNode) => ({
        display: n.styleObj.display || "block",
        position: n.styleObj.position || "relative",
        visibility: "visible",
        opacity: "1",
        overflowY: "visible",
        fontFamily: "sans-serif",
        color: "rgb(227, 227, 227)",
        backgroundColor: "rgb(30, 31, 32)",
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      chrome: {
        runtime: {
          getManifest: () => ({ version: GEMINI_WEB_EXTENSION_VERSION }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === "GET_ORBIS_CONTEXT") {
              return { ok: true, context: mockContext };
            }
            if (msg.type === "REPORT_DELETED_CHATS") {
              const ids = msg.chatIds as string[];
              deletedReports.push(ids);
              mockContext.sidebarSessions = mockContext.sidebarSessions.filter(s => !ids.includes(s.geminiChatId));
              mockContext.knownChatIds = mockContext.knownChatIds.filter(id => !ids.includes(id));
              return { ok: true, context: mockContext };
            }
            return { ok: true };
          },
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
    });

    await new Promise(resolve => setTimeout(resolve, 40));
    const api = win.__orbisGeminiWebBridge as {
      decorateNativeSidebarChats: () => void;
      reconcileSidebarDeletions: (chats: Array<{ chatId: string }>, minAgeMs?: number) => string[];
      trackNativeConversationDeleteInteraction: (target: SideNode) => void;
      dispose: () => void;
    };
    api.decorateNativeSidebarChats();

    // Check 3A: Folder button is mounted on row wrapper (NOT inside <a>) and clears both '...' (244..272) and '[pin]+[...]' (212..272) with 0px overlap!
    const midFolderBtn = rMid.row.children.find(c => c.className === "orbis-native-folder-btn")!;
    expect(midFolderBtn).toBeDefined();
    expect(rMid.anchor.querySelector('[data-orbis-tag="1"]')).toBeNull();
    expect(midFolderBtn.tagName).toBe("BUTTON");
    expect(midFolderBtn.getBoundingClientRect().right).toBeLessThanOrEqual(rMid.dotsBtn.getBoundingClientRect().left - 4);

    const topFolderBtn = rTop.row.children.find(c => c.className === "orbis-native-folder-btn")!;
    expect(topFolderBtn).toBeDefined();
    expect(topFolderBtn.getBoundingClientRect().right).toBeLessThanOrEqual(212 - 4);

    // Check 3B: Interactive '...' -> '删除' -> '取消' does NOT report deletion; '...' -> '删除' -> '删除' + DOM removal reports exact chatId!
    const menu = new SideNode(1, "div", { role: "menu" });
    const delMenuItem = new SideNode(1, "button", { role: "menuitem", "data-test-id": "delete-button" });
    const delIcon = new SideNode(1, "mat-icon");
    delIcon.appendChild(new SideNode(3, "", {}, "delete"));
    delMenuItem.append(delIcon, new SideNode(3, "", {}, "删除"));
    menu.appendChild(delMenuItem);
    overlay.appendChild(menu);

    const dialog = new SideNode(1, "mat-dialog-container", { role: "dialog" });
    const cancelBtn = new SideNode(1, "button", { "data-test-id": "cancel-button" });
    cancelBtn.appendChild(new SideNode(3, "", {}, "取消"));
    const confirmBtn = new SideNode(1, "button", { "data-test-id": "confirm-button" });
    confirmBtn.appendChild(new SideNode(3, "", {}, "删除"));
    dialog.append(cancelBtn, confirmBtn);
    overlay.appendChild(dialog);

    api.trackNativeConversationDeleteInteraction(rMid.dotsBtn);
    api.trackNativeConversationDeleteInteraction(delMenuItem);
    api.trackNativeConversationDeleteInteraction(cancelBtn);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(deletedReports).toHaveLength(0);

    // Now confirm delete and remove rMid.row from DOM (simulating Gemini Web deleting the conversation)
    api.trackNativeConversationDeleteInteraction(rMid.dotsBtn);
    api.trackNativeConversationDeleteInteraction(delMenuItem);
    api.trackNativeConversationDeleteInteraction(confirmBtn);
    rMid.customHost.remove();
    await eventually(() => (deletedReports.length === 1 ? true : undefined));
    expect(deletedReports[0]).toEqual(["chat_mid_interactive"]);

    // Check 3C: Passive interior-removal reconciliation catches chat_passive_del vanishing above chat_older_anchor, while ignoring tail pagination truncation
    rPass.customHost.remove();
    expect(api.reconcileSidebarDeletions([{ chatId: "chat_top_pinned" }, { chatId: "chat_older_anchor" }], 0)).toEqual([]);
    expect(api.reconcileSidebarDeletions([{ chatId: "chat_top_pinned" }, { chatId: "chat_older_anchor" }], 0)).toEqual(["chat_passive_del"]);
    await eventually(() => (deletedReports.length === 2 ? true : undefined));
    expect(deletedReports[1]).toEqual(["chat_passive_del"]);

    // Tail truncation (chat_older_anchor pushed off bottom by newer chats) must NOT false-positive
    expect(api.reconcileSidebarDeletions([{ chatId: "brand_new_chat" }, { chatId: "chat_top_pinned" }], 0)).toEqual([]);
    expect(api.reconcileSidebarDeletions([{ chatId: "brand_new_chat" }, { chatId: "chat_top_pinned" }], 0)).toEqual([]);
    expect(deletedReports).toHaveLength(2);

    api.dispose();
  });

  it("prevents live wire truncation after 10+ MCP tool calls, renews passiveWatchdog across MCP & detached turns, defers mid-turn pre-tool completion, and handles chat-mode MCP confirmation cards without disconnecting", async () => {
    const stateDir = await temporaryDirectory();
    const { mkdir: fsMkdir } = await import("node:fs/promises");
    const workspace = join(stateDir, "multi-tool-ws");
    const externalDir = join(stateDir, "outside-ws");
    await fsMkdir(workspace, { recursive: true });
    await fsMkdir(externalDir, { recursive: true });

    const { runtime, config } = await makeRuntime(stateDir, {
      hostName: "Orbis · Workstation",
      passiveWatchdogMs: 260,
      mcpPostToolGraceMs: 240,
    });
    const registry = new AgentStateRegistry();
    const convModel = new AgentConversationState(registry);
    const toolInventory = new AgentToolInventory(registry);
    const toolIngestion = new ToolInventoryIngestion(toolInventory);
    const conversationRejections: string[] = [];
    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    runtime.onOffline = meta => {
      toolInventory.closeRuntime(meta.runtimeId);
      toolIngestion.release(meta.runtimeId);
      convModel.offline({
        kind: "agent",
        key: { hostId: "gemini-web-test-host", agentKind: "geminiWeb", sessionId: meta.sessionId! },
      });
    };
    runtime.setEventSink((event, rid) => {
      events.push({ runtimeId: rid, event });
      const agent = { hostId: "gemini-web-test-host", agentKind: "geminiWeb" as const, sessionId: rid };
      const scope: StateScope = { kind: "agent", key: agent };
      if (event.type === "session.tools.produced") {
        expect(toolIngestion.accept(rid, agent, event)).toBe(true);
      } else if (event.type === "session.patch" || event.type === "session.snapshot") {
        convModel.accept(
          scope,
          event,
          (ready, verifiedBaseline) =>
            ready && event.source && event.live?.toolInventory
              ? toolIngestion.prepare(rid, agent, event.source, event.live.toolInventory, verifiedBaseline)
              : undefined,
          reason => conversationRejections.push(`${event.type}:${reason}`),
        );
      }
    });
    await markExtensionOnline(config.serverUrl, config.token);

    const act = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = act.sessionId!;
    const webUrl = "https://gemini.google.com/app/5e25443c621ce2fe";
    expect(runtime.dispatchCommand(runtimeId, "cmd-initial-sync", {
      type: "session.sync",
      sessionId: runtimeId,
      syncId: "initial-sync",
      range: "preview",
    })).toBe("handled");
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-initial-sync" && e.event.status === "success"));

    // Switch session to chat mode to match the live bug setup
    expect(runtime.dispatchCommand(runtimeId, "cmd-mode-chat", {
      type: "slash.execute",
      name: "mode",
      args: "chat",
    })).toBe("handled");
    await eventually(() => events.find(e => e.event.type === "command.result" && e.event.commandId === "cmd-mode-chat" && e.event.status === "success"));

    // 1. Start passive turn & execute 12 MCP tools (each ~1.4 KB summary) + stream a 1,450-byte live assistant reply + 5,200-byte thinking block.
    // Previously, finished tools accumulated inline in session.patch.live.tools (>8 KiB WIRE_LIVE_LIMIT_BYTES), chopping a 1,301-byte reply down to 512 bytes ("…（已截断，原始 1301 字节）"), and passiveWatchdog fired at 45s ("网页端生成已停止或中断").
    const initProgress = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "最新那个orbis stage的分支 APK和覆盖安装一下host",
      thinkingText: "先检查分支与构建产物",
      responseText: "收到，我现在按以下顺序执行：",
      phase: "progress",
      turnKey: "web-turn-bugfix-1",
      liveObserved: true,
      cwd: workspace,
      mode: "chat",
    });
    expect(initProgress.status).toBe(200);
    expect(initProgress.data).toMatchObject({ ok: true, mode: "chat" });

    // Run 12 MCP tool calls spaced across 360ms (> passiveWatchdogMs = 260ms) WITHOUT any web progress ticks in between,
    // including an out-of-workspace path (externalDir) that exercises sole-running local-MCP watchdog renewal!
    for (let i = 0; i < 12; i++) {
      const targetPath = i === 11 ? externalDir : join(workspace, `file-${i}.ts`);
      const callId = `mcp-live-${i}`;
      const t0 = Date.now();
      runtime.recordGeminiMcpToolCall({
        callId,
        toolName: i % 2 === 0 ? "read_file" : "search_files",
        args: { path: targetPath, query: "long_identifier_for_summary_padding_".repeat(4) },
        phase: "start",
        startedAt: t0,
      });
      if (i === 0) {
        await eventually(() =>
          toolInventory.reference({ hostId: "gemini-web-test-host", agentKind: "geminiWeb", sessionId: runtimeId })?.totalCount === 1 ? true : undefined,
        );
        expect(runtime.dispatchCommand(runtimeId, "cmd-sync-while-tool-running", {
          type: "session.sync",
          sessionId: runtimeId,
          syncId: "sync-while-tool-running",
          range: "preview",
        })).toBe("handled");
      }
      await new Promise(resolve => setTimeout(resolve, 18));
      runtime.recordGeminiMcpToolCall({
        callId,
        toolName: i % 2 === 0 ? "read_file" : "search_files",
        args: { path: targetPath, query: "long_identifier_for_summary_padding_".repeat(4) },
        phase: "finish",
        startedAt: t0,
        completedAt: Date.now(),
        ok: true,
        preview: ("Matched result line for tool " + i + ": ").repeat(8),
        fullText: ("Full output for tool " + i + "\n").repeat(20),
      });
      await new Promise(resolve => setTimeout(resolve, 16));
    }

    // Total elapsed > 400ms (> passiveWatchdogMs 260ms), yet turn MUST still be running (not cancelled with "网页端生成已停止或中断")!
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status).toBe("running");

    // 2. Premature passive completion with unchanged pre-tool text ("收到，我现在按以下顺序执行：") right after tool finish MUST be deferred!
    const prematureComplete = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "最新那个orbis stage的分支 APK和覆盖安装一下host",
      thinkingText: "先检查分支与构建产物",
      responseText: "收到，我现在按以下顺序执行：",
      phase: "completed",
      turnKey: "web-turn-bugfix-1",
      liveObserved: true,
      cwd: workspace,
      mode: "chat",
    });
    expect(prematureComplete.status).toBe(200);
    expect(prematureComplete.data).toMatchObject({ ok: true, deferCompletion: true, mcpBusy: true });
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status).toBe("running");

    // 3. Now stream a 1,500-byte visible Chinese reply + 6,200-byte thinking block during live progress after 12 finished tools!
    // The published session.patch.live visible text MUST NOT contain "已截断" (and live.tools must be empty because tools use toolInventory + evict on finish).
    const fullVisibleReply = [
      "收到，我现在按以下顺序执行：",
      "- 备份当前 `/Applications/OrbisHost.app` 到 `/Applications/OrbisHost.app.bak-20261226-pre-stage`。",
      "- 用 `stage-core` 的 `scripts/package-host-runtime.mjs` 打包新的 runtime 到临时目录确认成功，再原子替换，避免中途失败损坏现有安装。",
      "- 校验所有 `@orbis/*` 工作区包与 ESM 入口均正常导入。",
      "- 退出旧的 `Orbis Host` 进程并使用开发者证书签名后重新启动 `/Applications/OrbisHost.app`，最后核对 Relay 与 Gemini Web 扩展在线状态。",
      "- 补充完整校验明细：" + "步骤验证通过，所有模块字节与签名全部匹配。".repeat(16),
    ].join("\n");
    expect(Buffer.byteLength(fullVisibleReply, "utf8")).toBeGreaterThan(1350);
    const largeThinking = "深度推理链条：逐层核对会话同步预算与工具投影契约。\n".repeat(90);
    expect(Buffer.byteLength(largeThinking, "utf8")).toBeGreaterThan(5500);

    events.length = 0;
    const richProgress = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "最新那个orbis stage的分支 APK和覆盖安装一下host",
      thinkingText: largeThinking,
      responseText: fullVisibleReply,
      phase: "progress",
      turnKey: "web-turn-bugfix-1",
      liveObserved: true,
      cwd: workspace,
      mode: "chat",
    });
    expect(richProgress.status).toBe(200);

    const livePatchEvt = await eventually(() =>
      events.find(e =>
        e.runtimeId === runtimeId &&
        e.event.type === "session.patch" &&
        e.event.live.messages.some(m => m.message.content.some(c => c.type === "text" && c.text.includes("退出旧的"))),
      ),
    );
    if (livePatchEvt.event.type !== "session.patch") throw new Error("expected session.patch");
    expect(livePatchEvt.event.live.tools).toEqual([]);
    const liveMessage = livePatchEvt.event.live.messages[0]?.message;
    const liveTextBlock = liveMessage?.content.find(c => c.type === "text");
    expect(liveTextBlock).toBeDefined();
    if (liveTextBlock?.type === "text") {
      expect(liveTextBlock.text).toBe(fullVisibleReply);
      expect(liveTextBlock.text).not.toContain("已截断");
      expect(liveTextBlock.truncated).toBeUndefined();
    }
    // Critical for iOS (`truncatedNonProseMessages`): NO block in live.messages (including `thinking`) may carry `truncated: true`,
    // otherwise iOS renders a false "内容已截断" + "查看完整内容" banner under an untruncated prose reply!
    for (const block of liveMessage?.content ?? []) {
      expect("truncated" in block ? block.truncated : undefined).toBeUndefined();
      if ("text" in block && typeof block.text === "string") {
        expect(block.text).not.toContain("已截断");
      }
    }
    // And if a client ever requests `readSessionEntry` on the live `gemini-live:<uuid>` message ID while streaming,
    // it returns the complete untruncated thinking + prose blocks rather than `undefined` (`entry_not_found`).
    expect(liveMessage?.messageId).toMatch(/^gemini-live:/);
    const liveEntryRead = await runtime.readSessionEntry(runtimeId, runtimeId, liveMessage!.messageId);
    expect(liveEntryRead?.entryId).toBe(liveMessage!.messageId);
    expect(liveEntryRead?.data).toMatchObject({
      message: {
        messageId: liveMessage!.messageId,
        role: "assistant",
        content: [
          { type: "thinking", text: largeThinking },
          { type: "text", text: fullVisibleReply },
        ],
      },
    });

    // Also verify detached view passive progress renews passiveWatchdog without expiring
    expect(runtime.dispatchCommand(runtimeId, "cmd-close-passive", { type: "slash.execute", name: "quit", args: "" })).toBe("handled");
    expect(runtime.ownsRuntime(runtimeId)).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 150));
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "最新那个orbis stage的分支 APK和覆盖安装一下host",
      thinkingText: largeThinking,
      responseText: fullVisibleReply,
      phase: "progress",
      turnKey: "web-turn-bugfix-1",
      liveObserved: true,
      cwd: workspace,
      mode: "chat",
    });
    await new Promise(resolve => setTimeout(resolve, 160));

    // Re-attach and complete the turn with updated post-tool responseText -> full text + full thinking persisted cleanly!
    await runtime.activate({ type: "resume", sessionId: runtimeId });
    expect(runtime.dispatchCommand(runtimeId, "cmd-resume-sync", {
      type: "session.sync",
      sessionId: runtimeId,
      syncId: "resume-sync",
      range: "preview",
    })).toBe("handled");
    const finalComplete = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "最新那个orbis stage的分支 APK和覆盖安装一下host",
      thinkingText: largeThinking,
      responseText: fullVisibleReply,
      phase: "completed",
      turnKey: "web-turn-bugfix-1",
      liveObserved: true,
      cwd: workspace,
      mode: "chat",
    });
    expect(finalComplete.status).toBe(200);
    expect((finalComplete.data as { deferCompletion?: boolean }).deferCompletion).toBeUndefined();
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status).toBe("idle");
    expect(conversationRejections).toEqual([]);
    toolInventory.dispose();

    const tr = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 10);
    expect(tr?.messages).toEqual([
      { role: "user", text: "最新那个orbis stage的分支 APK和覆盖安装一下host" },
      { role: "assistant", text: fullVisibleReply },
    ]);
    // Verify out-of-workspace tool #11 renewed watchdog without polluting session entries on disk
    const persisted = JSON.parse(await readFile(join(stateDir, "gemini-web", "sessions", `${runtimeId.slice("gemini-web:".length)}.json`), "utf8")) as {
      entries: Array<{ data: { message?: { role?: string; toolCallId?: string } } }>;
    };
    const persistedToolIds = persisted.entries.map(e => e.data.message?.toolCallId).filter(Boolean);
    expect(persistedToolIds).toHaveLength(11);
    expect(persistedToolIds).not.toContain("mcp-live-11");

    // 4. Verify content.js DOM behavior:
    //    - chat-mode confirmation card does NOT get scraped by reconcileMissedBoundTailTurnIfNeeded or settled prematurely by observePassive
    //    - 10s keepalive heartbeat fires while awaiting confirmation
    //    - synthetic <user-query>允许</user-query> preserves original userText and never emits standalone confirmation card as assistant message
    //    - deferCompletion: true from Host keeps activeTurnKey alive until post-tool response arrives
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: config.serverUrl, token: config.token });
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");

    class CardNode {
      nodeType: number;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: CardNode[] = [];
      parentElement: CardNode | null = null;
      style: Record<string, string> = {};
      disabled = false;
      clicked = 0;
      constructor(type: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null) {
        this.nodeType = type;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
      }
      get isConnected(): boolean { return true; }
      get id(): string { return this.attrs.id ?? ""; }
      get className(): string { return this.attrs.class ?? ""; }
      get classList() {
        return { contains: (c: string) => (this.attrs.class ?? "").split(/\s+/).filter(Boolean).includes(c) };
      }
      get children(): CardNode[] { return this.childNodes.filter(c => c.nodeType === 1); }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      appendChild(c: CardNode): CardNode { c.parentElement = this; this.childNodes.push(c); return c; }
      append(...nodes: CardNode[]): void { for (const n of nodes) this.appendChild(n); }
      removeChild(c: CardNode): CardNode {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) { this.childNodes.splice(idx, 1); c.parentElement = null; }
        return c;
      }
      remove(): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
      }
      cloneNode(deep = false): CardNode {
        const cp = new CardNode(this.nodeType, this.tagName, this.attrs, this.nodeValue);
        cp.style = { ...this.style };
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      }
      contains(other: CardNode | null): boolean {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentElement; }
        return false;
      }
      click(): void { this.clicked += 1; }
      dispatchEvent(): boolean { return true; }
      scrollIntoView(): void {}
      getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
      hasAttribute(k: string): boolean { return k in this.attrs; }
      setAttribute(k: string, v: string): void { this.attrs[k] = v; }
      getBoundingClientRect() {
        return this.style.display === "none"
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 40, top: 120, right: 820, bottom: 280, width: 780, height: 160 };
      }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        for (const raw of group.split(",")) {
          const parts = raw.trim().match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) ?? [];
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) continue;
          let anc = this.parentElement;
          let ok = true;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) { ok = false; break; }
            anc = anc.parentElement;
          }
          if (ok) return true;
        }
        return false;
      }
      closest(g: string): CardNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): CardNode[] {
        const out: CardNode[] = [];
        const walk = (n: CardNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): CardNode | null { return this.querySelectorAll(g)[0] ?? null; }
      attachShadow() { return new CardNode(1, "shadow-root"); }
    }

    const mkUser = (txt: string) => {
      const uq = new CardNode(1, "user-query");
      const qt = new CardNode(1, "div", { class: "query-text" });
      qt.appendChild(new CardNode(3, "", {}, txt));
      uq.appendChild(qt);
      return uq;
    };
    const mkResp = (mdTxt: string, withConfirmButtons = false) => {
      const mr = new CardNode(1, "model-response");
      const mc = new CardNode(1, "message-content");
      const md = new CardNode(1, "div", { class: "markdown markdown-main-panel" });
      for (const line of mdTxt.split("\n").filter(Boolean)) {
        const p = new CardNode(1, "p");
        p.appendChild(new CardNode(3, "", {}, line));
        md.appendChild(p);
      }
      mc.appendChild(md);
      mr.appendChild(mc);
      let allowBtn: CardNode | null = null;
      let denyBtn: CardNode | null = null;
      if (withConfirmButtons) {
        const card = new CardNode(1, "div", { class: "mcp-confirm-card" });
        denyBtn = new CardNode(1, "button");
        denyBtn.appendChild(new CardNode(3, "", {}, "取消"));
        allowBtn = new CardNode(1, "button");
        allowBtn.appendChild(new CardNode(3, "", {}, "允许"));
        card.append(denyBtn, allowBtn);
        mr.appendChild(card);
      }
      return { mr, allowBtn, denyBtn };
    };

    const cardMarkdown = "### Orbis Workstation\n\nLet Gemini use \"List Local Directory\" from Orbis Workstation\n\nTool: List Local Directory\n\n- path: /Volumes/WD1TB/Orbis/orbis";
    const main = new CardNode(1, "main");
    const uPrev = mkUser("上一轮");
    const rPrev = mkResp("上一轮完成");
    const uReal = mkUser("查看分支状态");
    const rCard = mkResp(cardMarkdown, true);
    main.append(uPrev, rPrev.mr, uReal, rCard.mr);
    const body = new CardNode(1, "body");
    body.appendChild(main);
    const html = new CardNode(1, "html");
    html.append(new CardNode(1, "head"), body);

    let fakeNow = 1_800_000_000_000;
    const MockDate = Object.assign(
      function () { return new Date(fakeNow); },
      { now: () => fakeNow },
    );
    const passiveSent: Array<Record<string, unknown>> = [];
    let hostMode: "chat" | "task" = "chat";
    let shouldDeferNextCompletion = true;

    const win: Record<string, unknown> = { innerWidth: 1440, innerHeight: 900, getSelection: () => null };
    const parsedUrl = new URL(webUrl);
    runInNewContext(contentJs, {
      window: win,
      Date: MockDate,
      URL,
      MouseEvent: class {},
      PointerEvent: class {},
      KeyboardEvent: class {},
      document: {
        documentElement: html,
        head: html.children[0]!,
        body,
        activeElement: body,
        querySelector: (s: string) => html.querySelector(s),
        querySelectorAll: (s: string) => html.querySelectorAll(s),
        createElement: (t: string) => new CardNode(1, t),
        createElementNS: (_ns: string, t: string) => new CardNode(1, t),
        createTextNode: (t: string) => new CardNode(3, "", {}, t),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      location: { href: webUrl, origin: parsedUrl.origin, pathname: parsedUrl.pathname, hostname: parsedUrl.hostname },
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: (n: CardNode) => ({
        display: n.style.display || "block",
        visibility: "visible",
        opacity: "1",
        overflowY: "visible",
        fontFamily: "sans-serif",
        color: "rgb(0,0,0)",
        backgroundColor: "rgb(255,255,255)",
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      chrome: {
        runtime: {
          getManifest: () => ({ version: GEMINI_WEB_EXTENSION_VERSION }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === "GET_ORBIS_CONTEXT") {
              return {
                ok: true,
                context: {
                  boundSessionId: runtimeId,
                  cwd: workspace,
                  mode: hostMode,
                  model: "helium",
                  lastUserText: "上一轮",
                  lastAssistantText: "上一轮完成",
                  resolvedMcps: ["Orbis Workstation"],
                  availableMcps: ["Orbis Workstation"],
                },
              };
            }
            if (msg.type === "PASSIVE_TURN") {
              const turn = msg.turn as Record<string, unknown>;
              passiveSent.push(turn);
              if (turn.phase === "completed" && shouldDeferNextCompletion) {
                shouldDeferNextCompletion = false;
                return { ok: true, deferCompletion: true, mcpBusy: true, mode: hostMode };
              }
              return { ok: true, mcpBusy: false, mode: hostMode };
            }
            return { ok: true };
          },
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
    });

    const api = win.__orbisGeminiWebBridge as { observePassive: () => void; dispose: () => void };
    await new Promise(resolve => setTimeout(resolve, 35));
    // Reconcile on mount MUST NOT scrape the unclicked MCP confirmation card as a completed turn!
    expect(passiveSent.filter(t => t.phase === "completed")).toHaveLength(0);

    // observePassive in chat mode enters progress (does NOT auto-click in chat mode and does NOT complete)
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(rCard.allowBtn!.clicked).toBe(0);
    expect(passiveSent).toHaveLength(1);
    expect(passiveSent[0]).toMatchObject({
      phase: "progress",
      userText: "查看分支状态",
    });

    // Advance 10.5s while still sitting on confirmation card -> emits 10s keepalive progress heartbeat!
    fakeNow += 10_500;
    hostMode = "task"; // User toggles mode to task in App!
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(passiveSent).toHaveLength(2);
    expect(passiveSent[1]).toMatchObject({ phase: "progress", userText: "查看分支状态" });

    // Next tick sees updated barState.context.mode === "task" and auto-clicks "允许"!
    fakeNow += 400;
    api.observePassive();
    expect(rCard.allowBtn!.clicked).toBe(1);

    // Simulate Gemini Web inserting synthetic <user-query>允许</user-query> + pre-tool responseText
    rCard.allowBtn!.disabled = true;
    rCard.denyBtn!.disabled = true;
    const uSyntheticAllow = mkUser("允许");
    const rPost = mkResp("先查看工作树分支…");
    main.append(uSyntheticAllow, rPost.mr);

    // Settle ticks over 1,600ms -> first completion attempt gets deferCompletion: true from Host, keeping turnKey open!
    fakeNow += 4_200;
    api.observePassive();
    fakeNow += 1_700;
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));
    const firstCompletedAttempt = passiveSent.find(t => t.phase === "completed");
    expect(firstCompletedAttempt).toMatchObject({
      phase: "completed",
      userText: "查看分支状态",
      responseText: "先查看工作树分支…",
    });

    // Now post-tool full markdown arrives -> settles cleanly under the SAME turnKey and original userText ("查看分支状态", NOT "允许")!
    const pFinal = new CardNode(1, "p");
    pFinal.appendChild(new CardNode(3, "", {}, "所有分支与构建状态均已核实完成。"));
    rPost.mr.querySelector(".markdown")!.appendChild(pFinal);

    fakeNow += 400;
    api.observePassive();
    fakeNow += 1_700;
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));

    const completedTurns = passiveSent.filter(t => t.phase === "completed");
    expect(completedTurns).toHaveLength(2);
    expect(completedTurns[1]).toMatchObject({
      phase: "completed",
      turnKey: firstCompletedAttempt!.turnKey,
      userText: "查看分支状态",
      responseText: "先查看工作树分支…\n\n所有分支与构建状态均已核实完成。",
    });

    // 5. Verify chat-mode confirmation card decline ("取消"):
    //    When buttons are disabled/dismissed without generating new text, observePassive sends phase: "cancelled"
    //    after 6.5s and updates baselineUserNode so subsequent ticks do NOT re-open a phantom turn, and Host settles immediately to idle!
    hostMode = "chat";
    const uDecline = mkUser("修改敏感配置");
    const rDeclineCard = mkResp(cardMarkdown, true);
    main.append(uDecline, rDeclineCard.mr);
    fakeNow += 1_000;
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));
    const declineProgress = passiveSent.at(-1)!;
    expect(declineProgress).toMatchObject({ phase: "progress", userText: "修改敏感配置" });

    // Mirror that passive progress to real Host runtime so Host enters running state
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "修改敏感配置",
      thinkingText: "",
      responseText: cardMarkdown,
      phase: "progress",
      turnKey: String(declineProgress.turnKey),
      liveObserved: true,
      cwd: workspace,
      mode: "chat",
    });
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status).toBe("running");

    // User clicks "取消" on web page -> buttons become disabled, standalone confirmation card markdown remains
    rDeclineCard.allowBtn!.disabled = true;
    rDeclineCard.denyBtn!.disabled = true;
    fakeNow += 500;
    api.observePassive();
    fakeNow += 6_800;
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));
    const cancelMsg = passiveSent.find(t => t.phase === "cancelled");
    expect(cancelMsg).toMatchObject({
      phase: "cancelled",
      turnKey: declineProgress.turnKey,
      userText: "修改敏感配置",
      responseText: "",
      cancelReason: "网页端已取消或未确认 MCP 工具调用",
    });

    // Forward phase: "cancelled" to real Host runtime -> Host settles immediately to idle without persisting raw confirmation card markdown!
    const hostCancelRes = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", cancelMsg!);
    expect(hostCancelRes.status).toBe(200);
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status).toBe("idle");
    const trAfterDecline = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 10);
    expect(trAfterDecline?.messages.at(-1)?.text).toBe("网页端已取消或未确认 MCP 工具调用");
    expect(trAfterDecline?.messages.at(-1)?.text).not.toContain("Let Gemini use");

    // Subsequent observePassive ticks must NOT re-open a phantom turn on the declined DOM node!
    const sentBeforeExtraTicks = passiveSent.length;
    fakeNow += 1_000;
    api.observePassive();
    fakeNow += 7_000;
    api.observePassive();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(passiveSent).toHaveLength(sentBeforeExtraTicks);

    // 6. Verify out-of-cwd fallback MCP tool call clears inFlightToolCalls even when a 2nd session starts concurrently mid-call!
    const wsConcurrent2 = join(stateDir, "live-trunc-ws-2");
    const act2 = await runtime.activate({ type: "new", cwd: wsConcurrent2 });
    const runtimeId2 = act2.sessionId!;
    const webUrl2 = "https://gemini.google.com/app/5e25443c621ce2ff";

    // Start passive turn ONLY on session 1 first
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "检查外部目录后汇总",
      thinkingText: "",
      responseText: "正在检查外部目录…",
      phase: "progress",
      turnKey: "web-concurrent-fallback-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
    });
    // Out-of-cwd tool starts while session 1 is the sole running session
    runtime.recordGeminiMcpToolCall({
      callId: "mcp-outside-concurrent",
      toolName: "read_file",
      args: { path: "/tmp/outside-both-workspaces.txt" },
      phase: "start",
      startedAt: Date.now(),
    });
    // Now session 2 starts running BEFORE mcp-outside-concurrent finishes!
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl2,
      userText: "并行任务二",
      thinkingText: "",
      responseText: "并行生成中…",
      phase: "progress",
      turnKey: "web-concurrent-fallback-2",
      liveObserved: true,
      cwd: wsConcurrent2,
      mode: "task",
    });
    // Finish mcp-outside-concurrent while BOTH sessions are running -> #findInFlightToolOwner must pair & clear session 1!
    runtime.recordGeminiMcpToolCall({
      callId: "mcp-outside-concurrent",
      toolName: "read_file",
      args: { path: "/tmp/outside-both-workspaces.txt" },
      phase: "finish",
      startedAt: Date.now() - 25,
      completedAt: Date.now(),
      ok: true,
      preview: "ok",
      fullText: "ok",
    });
    // Complete session 1 with updated responseText -> must NOT be blocked by orphaned inFlightToolCalls!
    const concComplete1 = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl,
      userText: "检查外部目录后汇总",
      thinkingText: "",
      responseText: "正在检查外部目录…\n\n外部目录检查完毕！",
      phase: "completed",
      turnKey: "web-concurrent-fallback-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
    });
    expect(concComplete1.status).toBe(200);
    expect((concComplete1.data as { deferCompletion?: boolean }).deferCompletion).toBeUndefined();
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status).toBe("idle");

    // Cleanly settle session 2 as well
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: webUrl2,
      userText: "并行任务二",
      thinkingText: "",
      responseText: "并行任务二完成。",
      phase: "completed",
      turnKey: "web-concurrent-fallback-2",
      liveObserved: true,
      cwd: wsConcurrent2,
      mode: "task",
    });
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId2)?.status).toBe("idle");

    api.dispose();
  });

  it("tracks per-session account metadata, guards cross-account deletion, and marks pending handoff in store", async () => {
    const stateDir = await temporaryDirectory();
    const store = new GeminiWebSessionStore(stateDir);
    await store.initialize();

    expect(normalizeGeminiAccount("Google 账号：Alice <Alice@Example.com>")).toBe("alice@example.com");
    expect(normalizeGeminiAccount("  Work Profile  ")).toBe("work profile");
    expect(normalizeGeminiAccount("   ")).toBeUndefined();

    const sAlice = await store.create(stateDir);
    const sBob = await store.create(stateDir);
    const sUntagged = await store.create(stateDir);
    await store.addMessage(sAlice.sessionId, {
      messageId: "m-alice-1",
      role: "user",
      content: [{ type: "text", text: "Alice question" }],
      timestamp: Date.now(),
    });
    await store.addMessage(sAlice.sessionId, {
      messageId: "m-alice-2",
      role: "assistant",
      content: [{ type: "text", text: "Alice answer" }],
      timestamp: Date.now(),
    });

    await store.bindChat(sAlice.sessionId, "https://gemini.google.com/app/chat_alice_1", "chat", "Alice@Example.com");
    await store.bindChat(sBob.sessionId, "https://gemini.google.com/app/chat_bob_1", "chat", "bob@example.com");
    await store.bindChat(sUntagged.sessionId, "https://gemini.google.com/app/chat_untagged_1", "chat");

    expect((await store.get(sAlice.sessionId))?.account).toBe("alice@example.com");
    expect((await store.get(sBob.sessionId))?.account).toBe("bob@example.com");
    expect((await store.get(sUntagged.sessionId))?.account).toBeUndefined();

    // Cross-account deletion guard: bob reporting alice's chatId as missing must NOT delete alice's session
    const deleted = await store.deleteByChatIds(
      ["chat_alice_1", "chat_bob_1", "chat_untagged_1"],
      "Bob@Example.com",
    );
    expect(deleted.map(s => s.sessionId).sort()).toEqual([sBob.sessionId, sUntagged.sessionId].sort());
    expect(await store.get(sAlice.sessionId)).toBeDefined();
    expect(await store.get(sBob.sessionId)).toBeUndefined();
    expect(await store.get(sUntagged.sessionId)).toBeUndefined();

    // Mark pending handoff: unbinds chatUrl/account while preserving local entries
    const handoffSession = await store.markPendingHandoff(sAlice.sessionId);
    expect(handoffSession?.pendingHandoff).toBe(true);
    expect(handoffSession?.chatUrl).toBeUndefined();
    expect(handoffSession?.geminiChatId).toBeUndefined();
    expect(handoffSession?.account).toBeUndefined();
    expect(handoffSession?.entries).toHaveLength(2);

    // Reload from disk to verify persistence of pendingHandoff and account fields
    const reloaded = new GeminiWebSessionStore(stateDir);
    await reloaded.initialize();
    expect((await reloaded.get(sAlice.sessionId))?.pendingHandoff).toBe(true);
    expect((await reloaded.get(sAlice.sessionId))?.entries).toHaveLength(2);

    // Rebinding after handoff clears pendingHandoff and records the new account
    await reloaded.bindChat(sAlice.sessionId, "https://gemini.google.com/app/chat_bob_new", "chat", "bob@example.com");
    expect((await reloaded.get(sAlice.sessionId))?.pendingHandoff).toBeUndefined();
    expect((await reloaded.get(sAlice.sessionId))?.account).toBe("bob@example.com");
  });

  it("auto-hands off single-tab account switches while preserving multi-login /u/<N>/ sessions", async () => {
    const stateDir = await temporaryDirectory();
    const workspace = join(stateDir, "multi-account-ws");
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis Workstation" });

    const activated = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = activated.sessionId!;
    const aliceUrl = "https://gemini.google.com/u/1/app/thread_alice_multi";

    // Turn 1 under alice@example.com on /u/1/
    await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: ["https://gemini.google.com/u/1/app"],
      blockedReason: "",
      account: "alice@example.com",
      extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
    });
    expect(runtime.dispatchCommand(runtimeId, "turn-1", { type: "user_message", text: "记住代号：猎户座-42" })).toBe("handled");
    const pollWith = async (account: string, activeChatUrls: string[]): Promise<Record<string, unknown>> => {
      const until = Date.now() + 3000;
      while (Date.now() < until) {
        const res = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
          activeTabs: activeChatUrls.length,
          hasGeminiTab: true,
          activeChatUrls,
          blockedReason: "",
          account,
          extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
        });
        expect(res.status).toBe(200);
        const task = (res.data as { task?: unknown }).task;
        if (task && typeof task === "object") return task as Record<string, unknown>;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error("timed out waiting for task");
    };

    const task1 = await pollWith("alice@example.com", ["https://gemini.google.com/u/1/app"]);
    expect(task1.chatUrl || "").toBe("");
    const fin1 = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(String(task1.id))}/finish`, "POST", {
      status: "completed",
      text: "已记住代号：猎户座-42。",
      thinkingText: "",
      chatUrl: aliceUrl,
      account: "alice@example.com",
    });
    expect(fin1.status).toBe(200);
    await eventually(() => (runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status === "idle" ? true : undefined));

    // Case A: Multi-login preservation — bob is active in another tab, but /u/1/ tab is still open
    await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 2,
      hasGeminiTab: true,
      activeChatUrls: ["https://gemini.google.com/app", aliceUrl],
      blockedReason: "",
      account: "bob@example.com",
      extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
    });
    expect(runtime.dispatchCommand(runtimeId, "turn-2", { type: "user_message", text: "继续用原会话" })).toBe("handled");
    const task2 = await pollWith("bob@example.com", [
      "https://gemini.google.com/app",
      aliceUrl,
    ]);
    expect(task2.chatUrl).toBe(aliceUrl);
    expect(String(task2.workspacePrefix ?? "")).not.toContain("[Orbis Session Handoff Context]");
    const fin2 = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(String(task2.id))}/finish`, "POST", {
      status: "completed",
      text: "好的，仍在原会话中。",
      thinkingText: "",
      chatUrl: aliceUrl,
      account: "alice@example.com",
    });
    expect(fin2.status).toBe(200);
    await eventually(() => (runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status === "idle" ? true : undefined));

    // Case B: Single-tab switch — /u/1/ tab is gone, only default slot under bob@example.com is open
    await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: ["https://gemini.google.com/app"],
      blockedReason: "",
      account: "bob@example.com",
      extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
    });
    expect(runtime.dispatchCommand(runtimeId, "turn-3", { type: "user_message", text: "之前的代号是什么？" })).toBe("handled");
    const task3 = await pollWith("bob@example.com", ["https://gemini.google.com/app"]);
    expect(task3.chatUrl || "").toBe("");
    const prefix3 = String(task3.workspacePrefix ?? "");
    expect(prefix3).toContain("[Orbis Session Handoff Context]");
    expect(prefix3).toContain("记住代号：猎户座-42");
    expect(prefix3).toContain("已记住代号：猎户座-42。");

    const bobUrl = "https://gemini.google.com/app/thread_bob_handoff";
    const fin3 = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(String(task3.id))}/finish`, "POST", {
      status: "completed",
      text: "之前的代号是猎户座-42。",
      thinkingText: "",
      chatUrl: bobUrl,
      account: "bob@example.com",
    });
    expect(fin3.status).toBe(200);
    await eventually(() => (runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status === "idle" ? true : undefined));

    // Session is now bound to bob@example.com with full local history intact
    const ctxRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "GET");
    const ctx = (ctxRes.data as { context: { sidebarSessions: Array<{ sessionId: string; chatUrl?: string; account?: string }> } }).context;
    const matched = ctx.sidebarSessions.find(s => s.sessionId === runtimeId);
    expect(matched?.chatUrl).toBe(bobUrl);
    expect(matched?.account).toBe("bob@example.com");
    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 20);
    expect(transcript?.messages.length).toBeGreaterThanOrEqual(6);
  });

  it("supports /handoff slash command, handoffSessionId context trigger, and cross-account deleted-chats protection", async () => {
    const stateDir = await temporaryDirectory();
    const workspace = join(stateDir, "handoff-cmd-ws");
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis Workstation" });

    const activated = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = activated.sessionId!;
    const aliceUrl = "https://gemini.google.com/app/thread_alice_cmd";

    // Seed turn 1 under alice@example.com
    await markExtensionOnline(config.serverUrl, config.token);
    expect(runtime.dispatchCommand(runtimeId, "seed-1", { type: "user_message", text: "第一轮需求：做多账号接力" })).toBe("handled");
    const task1 = await pollUntilTask(config.serverUrl, config.token);
    const finSeed = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(String(task1.id))}/finish`, "POST", {
      status: "completed",
      text: "收到，准备实现多账号接力。",
      thinkingText: "",
      chatUrl: aliceUrl,
      account: "alice@example.com",
    });
    expect(finSeed.status).toBe(200);
    await eventually(() => (runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status === "idle" ? true : undefined));

    // Cross-account /api/ext/deleted-chats from bob must NOT delete alice's session
    const delRes = await requestJson(config.serverUrl, config.token, "/api/ext/deleted-chats", "POST", {
      chatIds: ["thread_alice_cmd"],
      account: "bob@example.com",
    });
    expect(delRes.status).toBe(200);
    expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)).toBeDefined();

    // Trigger /handoff slash command
    expect(runtime.dispatchCommand(runtimeId, "cmd-handoff", { type: "slash.execute", name: "handoff", args: "" })).toBe("handled");
    let ctxAfterSlash: {
      pendingHandoff?: boolean;
      sidebarSessions: Array<{ sessionId: string; chatUrl?: string }>;
    } | undefined;
    for (let i = 0; i < 50; i += 1) {
      const candidate = ((await requestJson(config.serverUrl, config.token, "/api/ext/context", "GET")).data as {
        context: {
          pendingHandoff?: boolean;
          sidebarSessions: Array<{ sessionId: string; chatUrl?: string }>;
        };
      }).context;
      if (candidate.pendingHandoff === true) {
        ctxAfterSlash = candidate;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(ctxAfterSlash?.pendingHandoff).toBe(true);
    expect(ctxAfterSlash?.sidebarSessions.find(s => s.sessionId === runtimeId)?.chatUrl || "").toBe("");

    // Next message injects handoff context even on the same account (quota-limit switch flow)
    expect(runtime.dispatchCommand(runtimeId, "turn-after-handoff", { type: "user_message", text: "继续推进" })).toBe("handled");
    const task2 = await pollUntilTask(config.serverUrl, config.token);
    expect(task2.chatUrl || "").toBe("");
    expect(String(task2.workspacePrefix ?? "")).toContain("[Orbis Session Handoff Context]");
    expect(String(task2.workspacePrefix ?? "")).toContain("第一轮需求：做多账号接力");

    const newUrl = "https://gemini.google.com/app/thread_after_slash";
    const finHandoff = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(String(task2.id))}/finish`, "POST", {
      status: "completed",
      text: "已接力继续推进。",
      thinkingText: "",
      chatUrl: newUrl,
      account: "bob@example.com",
    });
    expect(finHandoff.status).toBe(200);
    await eventually(() => (runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.status === "idle" ? true : undefined));

    // Trigger handoff via web bar button (POST /api/ext/context { handoffSessionId })
    const webHandoffRes = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", {
      handoffSessionId: runtimeId,
    });
    expect(webHandoffRes.status).toBe(200);
    expect((webHandoffRes.data as { context: { pendingHandoff?: boolean } }).context.pendingHandoff).toBe(true);
  });

  it("extension background invalidates caches on account switch, prefers active tab slot, and guards cross-account redirects", async () => {
    const stateDir = await temporaryDirectory();
    const deletedReports: Array<{ chatIds: string[]; account?: string }> = [];
    const bridge = new GeminiWebBridge({
      stateDir,
      onHeartbeat: () => undefined,
      onDeleteWebChats: async (chatIds, _chatUrl, account) => {
        deletedReports.push({ chatIds: [...chatIds], ...(account !== undefined ? { account } : {}) });
        return {} as never;
      },
    });
    bridges.push(bridge);
    await bridge.start();

    const extensionDirectory = await materializeGeminiWebExtension(stateDir, {
      serverUrl: bridge.baseUrl,
      token: bridge.token,
    });
    const backgroundSource = await readFile(join(extensionDirectory, "background.js"), "utf8");

    const stored: Record<string, unknown> = {
      cachedModels: [{ value: "old", label: "OldModel" }],
      cachedModelsAccount: "alice@example.com",
      cachedActiveModel: { value: "old", label: "OldModel" },
    };
    let onMessageListener: ((msg: Record<string, unknown>, sender: { tab?: { id?: number; active?: boolean } }, sendResponse: (res: unknown) => void) => unknown) | undefined;
    let suspendWorker: (() => void) | undefined;
    const sentTabMessages: Array<{ tabId: number; message: Record<string, unknown> }> = [];
    const probeUrls: string[] = [];
    let currentTab2Url = "https://gemini.google.com/app";
    const tabsState = [
      { id: 1, url: "https://gemini.google.com/u/1/app", active: false, status: "complete" },
      { id: 2, url: currentTab2Url, active: true, status: "complete" },
    ];
    const noopEvent = { addListener: () => undefined };
    const chromeApi = {
      runtime: {
        getURL: (path: string) => `chrome-extension://${"c".repeat(32)}/${path}`,
        getManifest: () => ({ version: GEMINI_WEB_EXTENSION_VERSION }),
        reload: () => undefined,
        onStartup: noopEvent,
        onInstalled: noopEvent,
        onSuspend: { addListener: (fn: () => void) => { suspendWorker = fn; } },
        onMessage: { addListener: (fn: typeof onMessageListener) => { onMessageListener = fn; } },
      },
      storage: {
        local: {
          get: async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in stored) out[k] = stored[k];
            return out;
          },
          set: async (items: Record<string, unknown>) => { Object.assign(stored, items); },
        },
        session: { get: async () => ({}), set: async () => undefined },
      },
      alarms: { create: () => undefined, onAlarm: noopEvent },
      tabs: {
        query: async () => tabsState.map(t => (t.id === 2 ? { ...t, url: currentTab2Url } : { ...t })),
        get: async (id: number) => {
          if (id === 99) return { id: 99, url: probeUrls.at(-1) ?? "https://gemini.google.com/customize/connectors", status: "complete" };
          const found = tabsState.find(t => t.id === id);
          if (!found) throw new Error("tab not found");
          return id === 2 ? { ...found, url: currentTab2Url } : { ...found };
        },
        create: async (props: { url?: string; active?: boolean }) => {
          if (props.url) probeUrls.push(props.url);
          return { id: 99, url: props.url ?? "", active: Boolean(props.active), status: "complete" };
        },
        remove: async () => undefined,
        update: async (id: number, props: { url?: string }) => {
          // Simulate Gemini redirecting an unauthorized cross-account thread URL back to /app home
          if (id === 2 && props.url?.includes("thread_alice_only")) {
            currentTab2Url = "https://gemini.google.com/app";
          } else if (id === 2 && props.url) {
            currentTab2Url = props.url;
          }
          return { id, url: currentTab2Url, status: "complete" };
        },
        sendMessage: async (tabId: number, message: Record<string, unknown>) => {
          sentTabMessages.push({ tabId, message });
          if (message.type === "PING_TASK") {
            return { ok: true, busy: false, account: "bob@example.com" };
          }
          return { ok: true };
        },
      },
      scripting: { executeScript: async () => undefined },
    };

    const extFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/bridge-config.json")) {
        const text = await readFile(join(extensionDirectory, "bridge-config.json"), "utf8");
        return new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (input.endsWith("/manifest.json")) {
        return new Response(JSON.stringify({ version: GEMINI_WEB_EXTENSION_VERSION }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (input.startsWith("https://gemini.google.com/")) {
        probeUrls.push(input);
        return new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } });
      }
      return fetch(input, init);
    };

    runInNewContext(backgroundSource, {
      chrome: chromeApi,
      navigator: { userAgent: "Mozilla/5.0 Chrome/138.0.0.0" },
      fetch: extFetch,
      AbortController,
      URL,
      Blob,
      Uint8Array,
      ArrayBuffer,
      btoa: (val: string) => Buffer.from(val, "binary").toString("base64"),
      setTimeout,
      clearTimeout,
    });

    await eventually(() => (onMessageListener ? true : undefined));
    const sendRuntimeMessage = (msg: Record<string, unknown>, tabId = 2) => new Promise<unknown>(resolve => {
      onMessageListener!(msg, { tab: { id: tabId, active: tabId === 2 } }, resolve);
    });

    // 1. Seed PAGE_STATUS under alice@example.com
    await sendRuntimeMessage({
      type: "PAGE_STATUS",
      account: "alice@example.com",
      availableModels: [{ value: "flash", label: "Flash" }, { value: "pro", label: "Pro" }],
      activeModel: { value: "pro", label: "Pro" },
      availableMcps: ["Orbis Workstation"],
    }, 2);
    expect(stored.cachedModelsAccount).toBe("alice@example.com");

    // 2. Switch account to bob@example.com on active tab 2 (default /app slot, while tab 1 is /u/1/)
    probeUrls.length = 0;
    await sendRuntimeMessage({
      type: "PAGE_STATUS",
      account: "bob@example.com",
      availableModels: [],
      activeModel: null,
      availableMcps: [],
    }, 2);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(stored.cachedModelsAccount).toBe("bob@example.com");
    expect(stored.cachedModels).toEqual([]);
    expect(stored.cachedActiveModel).toBeNull();
    // Active tab 2 is default slot (https://gemini.google.com/), so connector probe must NOT hit /u/1/
    expect(probeUrls.some(u => u === "https://gemini.google.com/customize/connectors")).toBe(true);
    expect(probeUrls.some(u => u.includes("/u/1/"))).toBe(false);

    // 3. NAVIGATE_GEMINI_URL to alice's chat while signed in as bob -> redirected to /app
    // Must NOT report deleted-chats and MUST notify tab with ACCOUNT_MISMATCH_REDIRECT
    sentTabMessages.length = 0;
    const navRes = await sendRuntimeMessage({
      type: "NAVIGATE_GEMINI_URL",
      url: "https://gemini.google.com/app/thread_alice_only",
      checkDeletedOnRedirect: true,
      expectedAccount: "alice@example.com",
      sessionId: "sess-alice-1",
      sessionTitle: "Alice Private Task",
      sessionMode: "task",
    }, 2);
    expect(navRes).toMatchObject({ ok: true });
    const mismatchMsg = await eventually(
      () => sentTabMessages.find(m => m.message.type === "ACCOUNT_MISMATCH_REDIRECT"),
      6000,
    );
    expect(deletedReports).toHaveLength(0);
    expect(mismatchMsg.message).toMatchObject({
      type: "ACCOUNT_MISMATCH_REDIRECT",
      expectedAccount: "alice@example.com",
      currentAccount: "bob@example.com",
      sessionId: "sess-alice-1",
    });

    suspendWorker?.();
  });

  it("detects outdated browser extensions via both offline Chromium preferences and live heartbeats, surfaces update reminders, and delivers forceReload", async () => {
    expect(isGeminiWebExtensionOutdated("1.5.1", "1.6.4")).toBe(true);
    expect(isGeminiWebExtensionOutdated("1.6.4", "1.6.4")).toBe(false);
    expect(isGeminiWebExtensionOutdated("1.7.0", "1.6.4")).toBe(false);
    expect(isGeminiWebExtensionOutdated("", "1.6.4")).toBe(false);

    const extWinPath = "C:\\Users\\alice\\.orbis\\gemini-web\\chrome-extension";
    const detectedReg = await inspectRegisteredGeminiWebExtension(extWinPath, {
      deps: {
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
        pathExists: async candidate => candidate.includes("Google\\Chrome\\User Data"),
        readTextFile: async filePath => {
          if (!filePath.endsWith("Default\\Secure Preferences")) return undefined;
          return JSON.stringify({
            extensions: {
              settings: {
                gghdcidjhmmdkaaaeompiblfdnelhlbh: {
                  state: 1,
                  path: extWinPath,
                  service_worker_registration_info: { version: "1.5.1" },
                },
              },
            },
          });
        },
      },
    });
    expect(detectedReg).toEqual({ browserKind: "chrome", registeredVersion: "1.5.1" });

    const stateDir = await temporaryDirectory();
    const launchedUrls: string[] = [];
    const runtime = new GeminiWebRuntime({
      stateDir,
      autoLaunchChrome: false,
      launchChromeTab: async url => {
        launchedUrls.push(url);
        return "chrome";
      },
    });
    runtimes.push(runtime);
    await runtime.start();
    const cfg = JSON.parse(await readFile(join(runtime.extensionPath, "bridge-config.json"), "utf8")) as {
      serverUrl: string;
      token: string;
    };

    // Outdated live heartbeat -> surfaces update reminder in status.reason & extensionUpdateInfo()
    await requestJson(cfg.serverUrl, cfg.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
      extensionVersion: "1.5.1",
      browserKind: "chrome",
    });
    expect(runtime.extensionUpdateInfo()).toEqual({
      outdated: true,
      installedVersion: "1.5.1",
      expectedVersion: GEMINI_WEB_EXTENSION_VERSION,
      browserKind: "chrome",
    });
    expect(runtime.status().state).toBe("attached");
    expect(runtime.status().reason).toContain("v1.5.1");
    expect(runtime.status().reason).toContain(`可更新至 v${GEMINI_WEB_EXTENSION_VERSION}`);

    const setupStatus = await (await fetch(`${cfg.serverUrl}/api/setup-status`)).json() as Record<string, unknown>;
    expect(setupStatus).toMatchObject({
      connected: true,
      extensionVersion: "1.5.1",
      expectedExtensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      extensionOutdated: true,
    });

    // Triggering requestExtensionReload delivers one-shot forceReload on the next poll
    runtime.requestExtensionReload();
    const poll1 = await requestJson(cfg.serverUrl, cfg.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
      extensionVersion: "1.5.1",
      browserKind: "chrome",
    });
    expect((poll1.data as Record<string, unknown>).forceReload).toBe(true);

    // Once reloaded to current version, outdated clears cleanly
    const poll2 = await requestJson(cfg.serverUrl, cfg.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [CHAT_URL],
      extensionVersion: GEMINI_WEB_EXTENSION_VERSION,
      browserKind: "chrome",
    });
    expect((poll2.data as Record<string, unknown>).forceReload).toBeUndefined();
    expect(runtime.extensionUpdateInfo().outdated).toBe(false);
    expect(runtime.status().reason).toBe("已连接 Chrome Gemini 网页");
  });
});

describe("Gemini Web interactive requests, waiting_local_interaction lifecycle, mode preservation, and MCP correlation", () => {
  it("preserves bound task mode on /app subscriber pages without native Chat/Task segmented buttons when syncing web model", async () => {
    const stateDir = await temporaryDirectory();
    const workspace = join(stateDir, "workspace-subscriber");
    await mkdir(workspace, { recursive: true });
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis Workstation" });
    const subUrl = "https://gemini.google.com/app/5e25443c621ce2fe";

    const act = await runtime.activate({ type: "new", cwd: workspace });
    const sessionId = act.sessionId!;
    await markExtensionOnline(config.serverUrl, config.token);

    // Bind the task-mode session to an /app subscriber thread URL
    const runTurn = (async () => {
      const task = await pollUntilTask(config.serverUrl, config.token);
      expect(task.mode).toBe("task");
      await finishTask(config.serverUrl, config.token, String(task.id), "initial task reply", subUrl);
    })();
    runtime.dispatchCommand(sessionId, "cmd-bind-sub", { type: "user_message", text: "你好" });
    await runTurn;
    expect(runtime.directoryEntries()[0]?.permissions?.approvalPolicy).toBe("task");

    // Mount content.js on /app/5e25443c621ce2fe with a native mode picker ("快速" / helium) and NO Chat|Task segmented toggle
    const extDir = await materializeGeminiWebExtension(stateDir, { serverUrl: config.serverUrl, token: config.token });
    expect(GEMINI_WEB_EXTENSION_VERSION).toBe("1.7.0");
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");

    const sentContextUpdates: Array<Record<string, unknown>> = [];
    class SubDomNode {
      nodeType: number;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: SubDomNode[] = [];
      parentElement: SubDomNode | null = null;
      styleObj: Record<string, string> = {};
      constructor(nodeType: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null) {
        this.nodeType = nodeType;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
      }
      get style() {
        return new Proxy(this.styleObj, {
          get(t, p: string) {
            if (p === "setProperty") return (k: string, v: string) => { t[k] = v; };
            if (p === "removeProperty") return (k: string) => { delete t[k]; };
            return t[p] ?? "";
          },
          set(t, p: string, v: string) { t[p] = v; return true; },
        });
      }
      get isConnected() { return true; }
      get id() { return this.attrs.id ?? ""; }
      set id(v: string) { this.attrs.id = v; }
      get className() { return this.attrs.class ?? ""; }
      set className(v: string) { this.attrs.class = v; }
      get classList() { return { contains: (c: string) => (this.attrs.class ?? "").split(/\s+/).includes(c) }; }
      get children() { return this.childNodes.filter(c => c.nodeType === 1); }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      set textContent(v: string) { this.childNodes = [new SubDomNode(3, "", {}, v)]; }
      appendChild(c: SubDomNode) { c.parentElement = this; this.childNodes.push(c); return c; }
      insertBefore(c: SubDomNode) {
        return this.appendChild(c);
      }
      removeChild(c: SubDomNode) { const i = this.childNodes.indexOf(c); if (i >= 0) { this.childNodes.splice(i, 1); c.parentElement = null; } return c; }
      remove() { if (this.parentElement) this.parentElement.removeChild(this); }
      cloneNode(deep = false): SubDomNode {
        const cp = new SubDomNode(this.nodeType, this.tagName, this.attrs, this.nodeValue);
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      }
      contains(o: SubDomNode | null): boolean { let c = o; while (c) { if (c === this) return true; c = c.parentElement; } return false; }
      getAttribute(k: string) { return this.attrs[k] ?? null; }
      hasAttribute(k: string) { return k in this.attrs; }
      setAttribute(k: string, v: string) { this.attrs[k] = v; }
      removeAttribute(k: string) { delete this.attrs[k]; }
      addEventListener() {}
      removeEventListener() {}
      getBoundingClientRect() { return { left: 10, top: 10, right: 310, bottom: 46, width: 300, height: 36 }; }
      attachShadow() { return new SubDomNode(1, "shadow-root"); }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        return group.split(",").some(raw => {
          const parts = raw.trim().match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) ?? [];
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) return false;
          let anc = this.parentElement;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) return false;
            anc = anc.parentElement;
          }
          return true;
        });
      }
      closest(g: string): SubDomNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): SubDomNode[] {
        const out: SubDomNode[] = [];
        const walk = (n: SubDomNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): SubDomNode | null { return this.querySelectorAll(g)[0] ?? null; }
      compareDocumentPosition(other: SubDomNode): number {
        const all: SubDomNode[] = [];
        const walk = (n: SubDomNode) => {
          all.push(n);
          for (const c of n.childNodes) walk(c);
        };
        const topOf = (n: SubDomNode): SubDomNode => (n.parentElement ? topOf(n.parentElement) : n);
        walk(topOf(this));
        return all.indexOf(other) > all.indexOf(this) ? 4 : 2;
      }
    }

    const docRoot = new SubDomNode(1, "html");
    const body = new SubDomNode(1, "body");
    docRoot.appendChild(body);
    const main = new SubDomNode(1, "main");
    body.appendChild(main);
    const switcher = new SubDomNode(1, "bard-mode-switcher");
    const modeBtn = new SubDomNode(1, "button", { "aria-label": "打开模式选择器，当前已选：快速" });
    modeBtn.textContent = "快速";
    switcher.appendChild(modeBtn);
    main.appendChild(switcher);

    const winObj: Record<string, unknown> = {};
    const docObj = {
      documentElement: docRoot,
      body,
      activeElement: body,
      createElement: (tag: string) => new SubDomNode(1, tag),
      createElementNS: (_ns: string, tag: string) => new SubDomNode(1, tag),
      createTextNode: (v: string) => new SubDomNode(3, "", {}, v),
      querySelectorAll: (s: string) => docRoot.querySelectorAll(s),
      querySelector: (s: string) => docRoot.querySelector(s),
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    };
    const sandbox = {
      window: winObj,
      document: docObj,
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      location: { href: subUrl, origin: "https://gemini.google.com", hostname: "gemini.google.com", pathname: "/app/5e25443c621ce2fe" },
      navigator: { platform: "MacIntel", userAgent: "Chrome/136.0" },
      localStorage: { getItem: () => null, setItem: () => {} },
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", overflowY: "visible", backgroundColor: "rgb(255,255,255)", borderRadius: "16px", flexDirection: "row", justifyContent: "flex-start" }),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      chrome: {
        runtime: {
          getManifest: () => ({ version: "1.7.0" }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === "GET_ORBIS_CONTEXT") {
              const res = await requestJson(config.serverUrl, config.token, `/api/ext/context?chatUrl=${encodeURIComponent(String(msg.chatUrl || ""))}`, "GET");
              return { ok: true, context: (res.data as { context: unknown }).context };
            }
            if (msg.type === "SET_ORBIS_CONTEXT") {
              const update = (msg.update ?? {}) as Record<string, unknown>;
              sentContextUpdates.push(update);
              const res = await requestJson(config.serverUrl, config.token, "/api/ext/context", "POST", update);
              return { ok: true, context: (res.data as { context: unknown }).context };
            }
            return { ok: true };
          },
        },
        storage: { local: { get: async () => ({}) } },
      },
    };
    Object.assign(winObj, sandbox);
    runInNewContext(contentJs, sandbox);
    const bridgeApi = winObj.__orbisGeminiWebBridge as { dispose: () => void };

    try {
      await eventually(() =>
        sentContextUpdates.length >= 1 && runtime.directoryEntries()[0]?.model?.id === "helium"
          ? true
          : undefined,
      );
      expect(sentContextUpdates[0]).toMatchObject({ model: "helium", modelLabel: "快速" });
      expect(sentContextUpdates[0]?.mode).toBeUndefined();

      // Bound session remains in "task" mode and syncs helium model cleanly
      const meta = runtime.directoryEntries()[0]!;
      expect(meta.permissions?.approvalPolicy).toBe("task");
      expect(meta.model?.id).toBe("helium");
    } finally {
      bridgeApi.dispose();
    }
  });

  it("transitions active RUN_TASK turns to waiting_local_interaction and completes full interaction.respond lifecycles for MCP confirm and ask_question questionnaire", async () => {
    const stateDir = await temporaryDirectory();
    const workspace = join(stateDir, "workspace-active-interact");
    await mkdir(workspace, { recursive: true });
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis Workstation" });
    const events: RuntimeEvent[] = [];
    const metadataStatuses: string[] = [];
    runtime.setEventSink(event => events.push(event));
    runtime.onMetadataChange = meta => metadataStatuses.push(meta.status);

    const act = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = act.sessionId!;
    await markExtensionOnline(config.serverUrl, config.token);

    // Switch session to chat mode so MCP confirmations require explicit user approval
    runtime.dispatchCommand(runtimeId, "cmd-mode-chat", {
      type: "permissions.update",
      settingId: GEMINI_WEB_MODE_SETTING,
      value: "chat",
    });
    await eventually(() => (runtime.directoryEntries()[0]?.permissions?.approvalPolicy === "chat" ? true : undefined));
    events.length = 0;

    runtime.dispatchCommand(runtimeId, "cmd-turn-1", { type: "user_message", text: "帮我执行 pwd 查看目录" });
    const task = await pollUntilTask(config.serverUrl, config.token);
    const taskId = String(task.id);
    expect(task.mode).toBe("chat");

    // 1. Report MCP confirmation card in waiting_interaction stage (collapsed details initially)
    const prog1 = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
      stage: "waiting_interaction",
      responseText: "我先帮你查看当前目录：",
      thinkingText: "准备调用 Run Local Command",
      chatUrl: CHAT_URL,
      interaction: {
        fingerprint: "gw-mcp-pwd-1",
        subkind: "mcp_tool",
        kind: "confirm",
        title: "Orbis Workstation · 使用“Run Local Command”来执行操作",
        toolName: "Run Local Command",
        confirmLabel: "允许",
        cancelLabel: "取消",
      },
    });
    expect(prog1.status).toBe(200);

    const reqEvent1 = events.find((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> => e.type === "interaction.requested");
    expect(reqEvent1).toBeDefined();
    expect(reqEvent1!.request).toMatchObject({
      runtimeId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      kind: "confirm",
      title: "Orbis Workstation · 使用“Run Local Command”来执行操作",
      toolName: "Run Local Command",
      confirmLabel: "允许",
      cancelLabel: "取消",
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    expect(runtime.directoryEntries()[0]?.status).toBe("waiting_local_interaction");
    expect(metadataStatuses.at(-1)).toBe("waiting_local_interaction");

    // Enriching argumentSummary after "显示详情" expands updates snapshot with the SAME requestId
    const requestId1 = reqEvent1!.request.requestId;
    await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
      stage: "waiting_interaction",
      responseText: "我先帮你查看当前目录：",
      thinkingText: "准备调用 Run Local Command",
      chatUrl: CHAT_URL,
      interaction: {
        fingerprint: "gw-mcp-pwd-1",
        subkind: "mcp_tool",
        kind: "confirm",
        title: "Orbis Workstation · 使用“Run Local Command”来执行操作",
        toolName: "Run Local Command",
        argumentSummary: `command: "pwd"\ncwd: "${workspace}"`,
        confirmLabel: "允许",
        cancelLabel: "取消",
      },
    });
    const enrichedSnap = [...events].reverse().find((e): e is Extract<RuntimeEvent, { type: "interaction.snapshot" }> => e.type === "interaction.snapshot");
    expect(enrichedSnap?.requests).toHaveLength(1);
    expect(enrichedSnap?.requests[0]?.requestId).toBe(requestId1);
    expect(enrichedSnap?.requests[0]?.argumentSummary).toContain("pwd");

    // 2. Mobile responds with confirm=true -> single-claim delivery via progress response -> ack resolves interaction remotely
    expect(runtime.dispatchCommand(runtimeId, "cmd-approve-1", {
      type: "interaction.respond",
      requestId: requestId1,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      response: { kind: "confirm", value: true },
    })).toBe("handled");

    const claimProg = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
      stage: "waiting_interaction",
      responseText: "我先帮你查看当前目录：",
      thinkingText: "准备调用 Run Local Command",
      chatUrl: CHAT_URL,
      interaction: {
        fingerprint: "gw-mcp-pwd-1",
        subkind: "mcp_tool",
        kind: "confirm",
        title: "Orbis Workstation · 使用“Run Local Command”来执行操作",
        toolName: "Run Local Command",
        confirmLabel: "允许",
        cancelLabel: "取消",
      },
    });
    const claimedAction = (claimProg.data as { interactionAction?: { actionId: string; fingerprint: string; response: unknown } }).interactionAction;
    expect(claimedAction).toMatchObject({
      fingerprint: "gw-mcp-pwd-1",
      response: { kind: "confirm", value: true },
    });

    // Second progress before ack must NOT double-claim the same action
    const secondProg = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
      stage: "waiting_interaction",
      responseText: "我先帮你查看当前目录：",
      thinkingText: "准备调用 Run Local Command",
      chatUrl: CHAT_URL,
    });
    expect((secondProg.data as { interactionAction?: unknown }).interactionAction).toBeUndefined();

    const ack1 = await requestJson(config.serverUrl, config.token, "/api/ext/interactions/ack", "POST", {
      actionId: claimedAction!.actionId,
      ok: true,
      applied: true,
    });
    expect(ack1.status).toBe(200);

    await eventually(() => events.find(
      e => e.type === "interaction.resolved" && e.requestId === requestId1 && e.source === "remote",
    ));
    expect(runtime.directoryEntries()[0]?.status).toBe("running");
    expect(events).toContainEqual({ type: "command.result", commandId: "cmd-approve-1", ok: true, status: "success" });

    // 3. Same turn later asks a structured 2-question ask_question questionnaire (with allowOther + multiSelect)
    await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
      stage: "waiting_interaction",
      responseText: "请确认部署偏好：",
      thinkingText: "",
      chatUrl: CHAT_URL,
      interaction: {
        fingerprint: "gw-ask-q-1",
        subkind: "questionnaire",
        kind: "questionnaire",
        title: "需要确认 2 个问题",
        questions: [
          {
            id: "q_1",
            question: "目标部署环境是什么？",
            options: [
              { value: "opt_1", label: "Staging" },
              { value: "opt_2", label: "Production" },
            ],
            allowOther: true,
          },
          {
            id: "q_2",
            question: "需要包含哪些模块？",
            options: [
              { value: "opt_1", label: "Bridge" },
              { value: "opt_2", label: "Runtime" },
            ],
            multiSelect: true,
          },
        ],
      },
    });

    const qReq = [...events].reverse().find((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> => e.type === "interaction.requested");
    expect(qReq?.request.kind).toBe("questionnaire");
    expect(runtime.directoryEntries()[0]?.status).toBe("waiting_local_interaction");

    // Invalid multi-values on single-select question is rejected synchronously
    runtime.dispatchCommand(runtimeId, "cmd-q-bad", {
      type: "interaction.respond",
      requestId: qReq!.request.requestId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      response: {
        kind: "questionnaire",
        answers: [{ id: "q_1", values: ["opt_1", "opt_2"] }],
      },
    });
    expect(events).toContainEqual({
      type: "command.result",
      commandId: "cmd-q-bad",
      ok: false,
      status: "failure",
      error: "invalid_interaction_response",
    });

    // Partial (missing q_2) or duplicate question ID answers are also rejected synchronously
    runtime.dispatchCommand(runtimeId, "cmd-q-partial", {
      type: "interaction.respond",
      requestId: qReq!.request.requestId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      response: {
        kind: "questionnaire",
        answers: [{ id: "q_1", values: ["opt_1"] }],
      },
    });
    runtime.dispatchCommand(runtimeId, "cmd-q-dup-id", {
      type: "interaction.respond",
      requestId: qReq!.request.requestId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      response: {
        kind: "questionnaire",
        answers: [
          { id: "q_1", values: ["opt_1"] },
          { id: "q_1", values: ["opt_2"] },
        ],
      },
    });
    expect(events).toContainEqual({
      type: "command.result",
      commandId: "cmd-q-partial",
      ok: false,
      status: "failure",
      error: "invalid_interaction_response",
    });
    expect(events).toContainEqual({
      type: "command.result",
      commandId: "cmd-q-dup-id",
      ok: false,
      status: "failure",
      error: "invalid_interaction_response",
    });

    // Valid questionnaire answer with free-text "other" + multi-select values succeeds
    runtime.dispatchCommand(runtimeId, "cmd-q-good", {
      type: "interaction.respond",
      requestId: qReq!.request.requestId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      response: {
        kind: "questionnaire",
        answers: [
          { id: "q_1", values: [], other: "Canary 灰度环境" },
          { id: "q_2", values: ["opt_1", "opt_2"] },
        ],
      },
    });

    const qClaim = await requestJson(config.serverUrl, config.token, `/api/ext/tasks/${encodeURIComponent(taskId)}/progress`, "POST", {
      stage: "waiting_interaction",
      responseText: "请确认部署偏好：",
      thinkingText: "",
      chatUrl: CHAT_URL,
    });
    const qAction = (qClaim.data as { interactionAction?: { actionId: string } }).interactionAction;
    expect(qAction?.actionId).toBeTruthy();
    await requestJson(config.serverUrl, config.token, "/api/ext/interactions/ack", "POST", {
      actionId: qAction!.actionId,
      ok: true,
      applied: true,
    });
    await eventually(() => events.find(
      e => e.type === "interaction.resolved" && e.requestId === qReq!.request.requestId && e.source === "remote",
    ));

    await finishTask(config.serverUrl, config.token, taskId, "已完成灰度环境 Bridge + Runtime 部署。");
    await eventually(() => (runtime.directoryEntries()[0]?.status === "idle" ? true : undefined));
  });

  it("handles passive web waiting turns without collapsing to idle, delivers poll interactionActions, detects local browser resolution, and avoids duplicate user bubbles", async () => {
    const stateDir = await temporaryDirectory();
    const workspace = join(stateDir, "workspace-passive-interact");
    await mkdir(workspace, { recursive: true });
    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis Workstation" });
    const events: RuntimeEvent[] = [];
    runtime.setEventSink(event => events.push(event));

    const passiveUrl = "https://gemini.google.com/app/passive_wait_777";
    const act = await runtime.activate({ type: "new", cwd: workspace });
    const runtimeId = act.sessionId!;

    // 1. Passive turn enters waiting state on a 1P Deep Research confirmation card ("开始研究" / "修改计划")
    const p1 = await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: passiveUrl,
      userText: "深度调研 WebRTC KCP 拥塞控制",
      thinkingText: "正在生成研究计划",
      responseText: "以下是研究方案：",
      phase: "progress",
      turnKey: "web-passive-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
      interaction: {
        fingerprint: "gw-deep-research-1",
        subkind: "action_confirm",
        kind: "confirm",
        title: "深度研究方案已就绪",
        description: "1. 对比 BBR 与 NewReno\n2. 评估移动端弱网丢包恢复",
        confirmLabel: "开始研究",
        cancelLabel: "修改计划",
      },
    });
    expect(p1.status).toBe(200);
    expect(runtime.directoryEntries()[0]?.status).toBe("waiting_local_interaction");
    const req1 = events.find((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> => e.type === "interaction.requested");
    expect(req1?.request).toMatchObject({
      kind: "confirm",
      title: "深度研究方案已就绪",
      confirmLabel: "开始研究",
      cancelLabel: "修改计划",
    });

    // 2. Remote mobile user approves passive interaction -> delivered via /api/ext/poll interactionActions
    runtime.dispatchCommand(runtimeId, "cmd-passive-approve", {
      type: "interaction.respond",
      requestId: req1!.request.requestId,
      extensionId: GEMINI_WEB_INTERACTION_EXTENSION_ID,
      response: { kind: "confirm", value: true },
    });

    const pollRes = await requestJson(config.serverUrl, config.token, "/api/ext/poll", "POST", {
      activeTabs: 1,
      hasGeminiTab: true,
      activeChatUrls: [passiveUrl],
      blockedReason: "",
      account: "orbis-test@example.com",
      extensionVersion: "1.7.0",
    });
    const polledActions = (pollRes.data as { interactionActions?: Array<{ actionId: string; chatUrl: string; fingerprint: string }> }).interactionActions;
    expect(polledActions).toHaveLength(1);
    expect(polledActions![0]).toMatchObject({
      chatUrl: passiveUrl,
      fingerprint: "gw-deep-research-1",
    });

    await requestJson(config.serverUrl, config.token, "/api/ext/interactions/ack", "POST", {
      actionId: polledActions![0]!.actionId,
      ok: true,
      applied: true,
    });
    await eventually(() => events.find(
      e => e.type === "interaction.resolved" && e.requestId === req1!.request.requestId && e.source === "remote",
    ));
    expect(runtime.directoryEntries()[0]?.status).toBe("running");

    // 3. Second interaction card appears in same passive turn and user clicks Allow locally in Chrome -> interaction: null resolves with source: "local"
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: passiveUrl,
      userText: "深度调研 WebRTC KCP 拥塞控制",
      thinkingText: "准备保存研究报告",
      responseText: "以下是研究方案：",
      phase: "progress",
      turnKey: "web-passive-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
      interaction: {
        fingerprint: "gw-save-doc-2",
        subkind: "action_confirm",
        kind: "confirm",
        title: "创建 Google 文档",
        confirmLabel: "创建",
        cancelLabel: "取消",
      },
    });
    expect(runtime.directoryEntries()[0]?.status).toBe("waiting_local_interaction");
    const req2 = [...events].reverse().find((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> => e.type === "interaction.requested");
    expect(req2?.request.title).toBe("创建 Google 文档");

    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: passiveUrl,
      userText: "深度调研 WebRTC KCP 拥塞控制",
      thinkingText: "正在写入报告...",
      responseText: "研究报告已创建完成。",
      phase: "progress",
      turnKey: "web-passive-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
      interaction: null,
    });
    expect(events).toContainEqual({
      type: "interaction.resolved",
      requestId: req2!.request.requestId,
      source: "local",
    });
    expect(runtime.directoryEntries()[0]?.status).toBe("running");

    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: passiveUrl,
      userText: "深度调研 WebRTC KCP 拥塞控制",
      thinkingText: "正在写入报告...",
      responseText: "研究报告已创建完成。",
      phase: "completed",
      turnKey: "web-passive-1",
      liveObserved: true,
      cwd: workspace,
      mode: "task",
    });
    expect(runtime.directoryEntries()[0]?.status).toBe("idle");

    const transcript = await runtime.readTranscript({ sessionId: runtimeId, cwd: workspace }, 20);
    expect(transcript?.messages.map(m => ({ role: m.role, text: m.text }))).toEqual([
      { role: "user", text: "深度调研 WebRTC KCP 拥塞控制" },
      { role: "assistant", text: "研究报告已创建完成。" },
    ]);
  });

  it("recognizes MCP confirm/select, 1P action cards, and ask_question questionnaires in content.js DOM, strips card chrome from markdown(), and replays responses in DOM", async () => {
    const stateDir = await temporaryDirectory();
    const extDir = await materializeGeminiWebExtension(stateDir, {
      serverUrl: "http://127.0.0.1:54321",
      token: "cd".repeat(32),
    });
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");

    class TestDomNode {
      nodeType: number;
      tagName: string;
      attrs: Record<string, string>;
      nodeValue: string | null;
      childNodes: TestDomNode[] = [];
      parentElement: TestDomNode | null = null;
      styleObj: Record<string, string> = {};
      disabled = false;
      checked = false;
      value = "";
      clicks = 0;
      onClickHook: (() => void) | null = null;
      constructor(nodeType: number, tag = "div", attrs: Record<string, string> = {}, val: string | null = null) {
        this.nodeType = nodeType;
        this.tagName = tag.toUpperCase();
        this.attrs = { ...attrs };
        this.nodeValue = val;
      }
      get style() {
        return new Proxy(this.styleObj, {
          get(t, p: string) {
            if (p === "setProperty") return (k: string, v: string) => { t[k] = v; };
            if (p === "removeProperty") return (k: string) => { delete t[k]; };
            return t[p] ?? "";
          },
          set(t, p: string, v: string) { t[p] = v; return true; },
        });
      }
      get isConnected() { return true; }
      get id() { return this.attrs.id ?? ""; }
      set id(v: string) { this.attrs.id = v; }
      get className() { return this.attrs.class ?? ""; }
      set className(v: string) { this.attrs.class = v; }
      get classList() {
        return {
          contains: (c: string) => (this.attrs.class ?? "").split(/\s+/).filter(Boolean).includes(c),
        };
      }
      get children() { return this.childNodes.filter(c => c.nodeType === 1); }
      get nextElementSibling(): TestDomNode | null {
        if (!this.parentElement) return null;
        const sibs = this.parentElement.children;
        const idx = sibs.indexOf(this);
        return idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1]! : null;
      }
      get innerText(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map(c => c.innerText).join(""); }
      get textContent(): string { return this.innerText; }
      set textContent(v: string) { this.childNodes = [new TestDomNode(3, "", {}, v)]; }
      appendChild(c: TestDomNode) { c.parentElement = this; this.childNodes.push(c); return c; }
      replaceWith(c: TestDomNode) {
        if (!this.parentElement) return;
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) { c.parentElement = this.parentElement; this.parentElement.childNodes[idx] = c; this.parentElement = null; }
      }
      insertBefore(c: TestDomNode) {
        return this.appendChild(c);
      }
      removeChild(c: TestDomNode) { const i = this.childNodes.indexOf(c); if (i >= 0) { this.childNodes.splice(i, 1); c.parentElement = null; } return c; }
      remove() { if (this.parentElement) this.parentElement.removeChild(this); }
      focus() {}
      click() {
        this.clicks += 1;
        this.onClickHook?.();
      }
      dispatchEvent() { return true; }
      scrollIntoView() {}
      cloneNode(deep = false): TestDomNode {
        const cp = new TestDomNode(this.nodeType, this.tagName, this.attrs, this.nodeValue);
        cp.styleObj = { ...this.styleObj };
        cp.disabled = this.disabled;
        cp.checked = this.checked;
        cp.value = this.value;
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      }
      contains(o: TestDomNode | null): boolean { let c = o; while (c) { if (c === this) return true; c = c.parentElement; } return false; }
      getAttribute(k: string) { return this.attrs[k] ?? null; }
      hasAttribute(k: string) { return k in this.attrs; }
      setAttribute(k: string, v: string) { this.attrs[k] = v; }
      removeAttribute(k: string) { delete this.attrs[k]; }
      addEventListener() {}
      removeEventListener() {}
      getBoundingClientRect() {
        return this.styleObj.display === "none"
          ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { left: 20, top: 20, right: 420, bottom: 60, width: 400, height: 40 };
      }
      attachShadow() { return new TestDomNode(1, "shadow-root"); }
      matchesSingle(s: string): boolean {
        if (this.nodeType !== 1) return false;
        let rem = s.trim();
        while (/:not\(([^)]+)\)/.test(rem)) {
          const m = /:not\(([^)]+)\)/.exec(rem)!;
          if (this.matchesSingle(m[1]!)) return false;
          rem = rem.slice(0, m.index) + rem.slice(m.index + m[0].length);
        }
        const attrRe = /\[\s*([a-zA-Z0-9_-]+)(?:(\*=|=)"([^"]*)")?(?:\s+i)?\s*\]/g;
        let m: RegExpExecArray | null;
        while ((m = attrRe.exec(rem)) !== null) {
          const val = this.attrs[m[1]!] ?? "";
          if (!(m[1]! in this.attrs)) return false;
          if (m[2] === "=" && val.toLowerCase() !== (m[3] ?? "").toLowerCase()) return false;
          if (m[2] === "*=" && !val.toLowerCase().includes((m[3] ?? "").toLowerCase())) return false;
        }
        rem = rem.replace(attrRe, "");
        const idM = /#([a-zA-Z0-9_-]+)/.exec(rem);
        if (idM && this.id !== idM[1]) return false;
        rem = rem.replace(/#[a-zA-Z0-9_-]+/g, "");
        const clsList = (this.attrs.class ?? "").split(/\s+/).filter(Boolean);
        for (const c of Array.from(rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)).map(x => x[1]!)) {
          if (!clsList.includes(c)) return false;
        }
        rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
        return !rem || rem === "*" || this.tagName === rem.toUpperCase();
      }
      matches(group: string): boolean {
        return group.split(",").some(raw => {
          const parts = raw.trim().match(/(?:[^\s[\]()]+|\([^)]*\)|\[[^\]]*\])+/g) ?? [];
          if (!parts.length || !this.matchesSingle(parts.at(-1)!)) return false;
          let anc = this.parentElement;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (anc && !anc.matchesSingle(parts[i]!)) anc = anc.parentElement;
            if (!anc) return false;
            anc = anc.parentElement;
          }
          return true;
        });
      }
      closest(g: string): TestDomNode | null {
        if (this.nodeType === 1 && this.matches(g)) return this;
        let cur = this.parentElement;
        while (cur) {
          if (cur.nodeType === 1 && cur.matches(g)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelectorAll(g: string): TestDomNode[] {
        const out: TestDomNode[] = [];
        const walk = (n: TestDomNode) => { for (const c of n.children) { if (c.matches(g)) out.push(c); walk(c); } };
        walk(this);
        return out;
      }
      querySelector(g: string): TestDomNode | null { return this.querySelectorAll(g)[0] ?? null; }
      compareDocumentPosition(other: TestDomNode): number {
        const all: TestDomNode[] = [];
        const walk = (n: TestDomNode) => {
          all.push(n);
          for (const c of n.childNodes) walk(c);
        };
        const topOf = (n: TestDomNode): TestDomNode => (n.parentElement ? topOf(n.parentElement) : n);
        walk(topOf(this));
        return all.indexOf(other) > all.indexOf(this) ? 4 : 2;
      }
    }

    const docRoot = new TestDomNode(1, "html");
    const body = new TestDomNode(1, "body");
    docRoot.appendChild(body);
    const main = new TestDomNode(1, "main");
    body.appendChild(main);
    const conv = new TestDomNode(1, "div", { class: "conversation-container" });
    main.appendChild(conv);
    const userQ = new TestDomNode(1, "user-query");
    const userP = new TestDomNode(1, "p", { class: "query-text" });
    userP.textContent = "帮我执行 pwd";
    userQ.appendChild(userP);
    conv.appendChild(userQ);

    const modelResp = new TestDomNode(1, "model-response");
    const msgContent = new TestDomNode(1, "message-content");
    const mdDiv = new TestDomNode(1, "div", { class: "markdown markdown-main-panel" });
    const proseP = new TestDomNode(1, "p");
    proseP.textContent = "我先检查当前工作目录：";
    mdDiv.appendChild(proseP);

    // Mount Chinese MCP confirmation card inside markdown panel (reproducing exact live DOM leak & collapsed details)
    const mcpCard = new TestDomNode(1, "div", { class: "mcp-confirmation-card" });
    const hHeader = new TestDomNode(1, "div");
    hHeader.textContent = "Orbis Workstation";
    const hAction = new TestDomNode(1, "div");
    hAction.textContent = "使用“Run Local Command”来执行操作";
    const detailsBox = new TestDomNode(1, "pre");
    detailsBox.styleObj.display = "none";
    detailsBox.textContent = "command: pwd";
    const showDetailsBtn = new TestDomNode(1, "button", { "aria-expanded": "false" });
    showDetailsBtn.textContent = "显示详情";
    showDetailsBtn.onClickHook = () => {
      showDetailsBtn.setAttribute("aria-expanded", "true");
      detailsBox.styleObj.display = "block";
    };
    const cancelBtn = new TestDomNode(1, "button");
    cancelBtn.textContent = "取消";
    const allowBtn = new TestDomNode(1, "button");
    allowBtn.textContent = "允许";
    mcpCard.appendChild(hHeader);
    mcpCard.appendChild(hAction);
    mcpCard.appendChild(showDetailsBtn);
    mcpCard.appendChild(detailsBox);
    mcpCard.appendChild(cancelBtn);
    mcpCard.appendChild(allowBtn);
    mdDiv.appendChild(mcpCard);
    msgContent.appendChild(mdDiv);
    modelResp.appendChild(msgContent);
    conv.appendChild(modelResp);

    const composerForm = new TestDomNode(1, "form", { class: "input-area-container" });
    const richTa = new TestDomNode(1, "rich-textarea");
    const editor = new TestDomNode(1, "div", { contenteditable: "true", role: "textbox" });
    richTa.appendChild(editor);
    composerForm.appendChild(richTa);
    main.appendChild(composerForm);

    class FakeEvent { constructor(public type: string, public init?: unknown) {} }
    const winObj: Record<string, unknown> = {};
    const sandbox = {
      window: winObj,
      document: {
        documentElement: docRoot,
        body,
        activeElement: body,
        createElement: (tag: string) => new TestDomNode(1, tag),
        createElementNS: (_ns: string, tag: string) => new TestDomNode(1, tag),
        createTextNode: (v: string) => new TestDomNode(3, "", {}, v),
        querySelectorAll: (s: string) => docRoot.querySelectorAll(s),
        querySelector: (s: string) => docRoot.querySelector(s),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      },
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
      Event: FakeEvent,
      InputEvent: FakeEvent,
      MouseEvent: FakeEvent,
      PointerEvent: FakeEvent,
      KeyboardEvent: FakeEvent,
      location: { href: CHAT_URL, origin: "https://gemini.google.com", hostname: "gemini.google.com", pathname: "/app/thread_123" },
      navigator: { platform: "MacIntel", userAgent: "Chrome/136.0" },
      localStorage: { getItem: () => null, setItem: () => {} },
      getComputedStyle: (el: TestDomNode) => ({
        display: el?.styleObj?.display ?? "block",
        visibility: el?.styleObj?.visibility ?? "visible",
        opacity: "1",
        overflowY: "visible",
        backgroundColor: "rgb(255,255,255)",
        borderRadius: "16px",
        flexDirection: "row",
        justifyContent: "flex-start",
      }),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      chrome: {
        runtime: {
          getManifest: () => ({ version: "1.7.0" }),
          onMessage: { addListener: () => {}, removeListener: () => {} },
          sendMessage: async () => ({ ok: false }),
        },
        storage: { local: { get: async () => ({}) } },
      },
    };
    Object.assign(winObj, sandbox);
    runInNewContext(contentJs, sandbox);
    const api = winObj.__orbisGeminiWebBridge as {
      extractMarkdown: (node: TestDomNode) => string;
      inspectTurnInteractiveRequest: (turnNode: TestDomNode | null, lastUserNode?: TestDomNode | null) => {
        interaction: Record<string, unknown>;
      } | null;
      applyInteractionActionInDom: (action: Record<string, unknown>) => Promise<{ ok: boolean; applied?: boolean }>;
      dispose: () => void;
    };

    try {
      // Case A: MCP confirm card -> expands details once, strips card chrome from markdown(), and clicks Allow on confirm=true
      const detectedMcp = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(showDetailsBtn.clicks).toBe(1);
      expect(detectedMcp?.interaction).toMatchObject({
        subkind: "mcp_tool",
        kind: "confirm",
        toolName: "Run Local Command",
        confirmLabel: "允许",
        cancelLabel: "取消",
        argumentSummary: "command: pwd",
      });
      expect(api.extractMarkdown(modelResp)).toBe("我先检查当前工作目录：");

      const appliedMcp = await api.applyInteractionActionInDom({
        fingerprint: detectedMcp!.interaction.fingerprint,
        response: { kind: "confirm", value: true },
      });
      expect(appliedMcp).toEqual({ ok: true, applied: true });
      expect(allowBtn.clicks).toBe(1);
      // Even after buttons disappear post-approval, stamped card chrome never leaks into markdown()
      cancelBtn.remove();
      allowBtn.remove();
      expect(api.extractMarkdown(modelResp)).toBe("我先检查当前工作目录：");
      mcpCard.remove();

      // Case B: Multi-scope English MCP card mounted inside spark-thinking-steps -> detected as kind="select"
      const sparkSteps = new TestDomNode(1, "spark-thinking-steps");
      const engCard = new TestDomNode(1, "div", { class: "tool-step-card" });
      const engTitle = new TestDomNode(1, "div");
      engTitle.textContent = 'Let Gemini use "Edit Local File"';
      const denyBtn = new TestDomNode(1, "button");
      denyBtn.textContent = "Deny";
      const onceBtn = new TestDomNode(1, "button");
      onceBtn.textContent = "Allow once";
      const chatAllowBtn = new TestDomNode(1, "button");
      chatAllowBtn.textContent = "Allow in this chat";
      engCard.appendChild(engTitle);
      engCard.appendChild(denyBtn);
      engCard.appendChild(onceBtn);
      engCard.appendChild(chatAllowBtn);
      sparkSteps.appendChild(engCard);
      modelResp.appendChild(sparkSteps);

      const detectedSelect = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(detectedSelect?.interaction).toMatchObject({
        subkind: "mcp_tool",
        kind: "select",
        toolName: "Edit Local File",
      });
      const opts = detectedSelect!.interaction.options as Array<{ value: string; label: string }>;
      expect(opts.map(o => o.label)).toEqual(["Allow in this chat", "Allow once", "Deny"]);

      const appliedSelect = await api.applyInteractionActionInDom({
        fingerprint: detectedSelect!.interaction.fingerprint,
        response: { kind: "select", value: opts[0]!.value },
      });
      expect(appliedSelect).toEqual({ ok: true, applied: true });
      expect(chatAllowBtn.clicks).toBe(1);
      sparkSteps.remove();

      // Case C: Structured ask_question card (radio group with "其他" free-text input + checkbox multi-select group + disabled-until-checked Submit)
      const qCard = new TestDomNode(1, "div", { class: "ask-question-widget" });
      const submitQBtn = new TestDomNode(1, "button", { "aria-disabled": "true" });
      submitQBtn.disabled = true;
      submitQBtn.textContent = "提交";

      const q1Group = new TestDomNode(1, "mat-radio-group", { role: "radiogroup" });
      const q1Title = new TestDomNode(1, "div", { class: "question-title" });
      q1Title.textContent = "选择目标平台";
      const r1 = new TestDomNode(1, "mat-radio-button", { role: "radio", "aria-checked": "false" });
      r1.textContent = "macOS";
      r1.onClickHook = () => { r1.setAttribute("aria-checked", "true"); submitQBtn.disabled = false; submitQBtn.setAttribute("aria-disabled", "false"); };
      const r2 = new TestDomNode(1, "mat-radio-button", { role: "radio", "aria-checked": "false" });
      r2.textContent = "Windows";
      const rOther = new TestDomNode(1, "mat-radio-button", { role: "radio", "aria-checked": "false" });
      const rOtherLbl = new TestDomNode(1, "span");
      rOtherLbl.textContent = "其他";
      const rOtherInput = new TestDomNode(1, "input", { type: "text", placeholder: "输入其他平台" });
      rOther.appendChild(rOtherLbl);
      rOther.appendChild(rOtherInput);
      rOther.onClickHook = () => { rOther.setAttribute("aria-checked", "true"); submitQBtn.disabled = false; submitQBtn.setAttribute("aria-disabled", "false"); };
      q1Group.appendChild(q1Title);
      q1Group.appendChild(r1);
      q1Group.appendChild(r2);
      q1Group.appendChild(rOther);

      const q2Group = new TestDomNode(1, "div", { class: "question-group" });
      const q2Title = new TestDomNode(1, "div", { class: "question-title" });
      q2Title.textContent = "启用哪些特性";
      const c1 = new TestDomNode(1, "mat-checkbox", { role: "checkbox", "aria-checked": "false" });
      c1.textContent = "远程审批";
      c1.onClickHook = () => { c1.setAttribute("aria-checked", "true"); };
      const c2 = new TestDomNode(1, "mat-checkbox", { role: "checkbox", "aria-checked": "false" });
      c2.textContent = "问卷交互";
      c2.onClickHook = () => { c2.setAttribute("aria-checked", "true"); };
      q2Group.appendChild(q2Title);
      q2Group.appendChild(c1);
      q2Group.appendChild(c2);

      qCard.appendChild(q1Group);
      qCard.appendChild(q2Group);
      qCard.appendChild(submitQBtn);
      mdDiv.appendChild(qCard);

      const detectedQ = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(detectedQ?.interaction).toMatchObject({
        subkind: "questionnaire",
        kind: "questionnaire",
        title: "需要确认 2 个问题",
      });
      const parsedQs = detectedQ!.interaction.questions as Array<{
        id: string;
        question: string;
        allowOther?: boolean;
        multiSelect?: boolean;
        options: Array<{ value: string; label: string }>;
      }>;
      expect(parsedQs).toHaveLength(2);
      expect(parsedQs[0]).toMatchObject({
        id: "q_1",
        question: "选择目标平台",
        allowOther: true,
        options: [
          { value: "opt_1", label: "macOS" },
          { value: "opt_2", label: "Windows" },
        ],
      });
      expect(parsedQs[1]).toMatchObject({
        id: "q_2",
        question: "启用哪些特性",
        multiSelect: true,
        options: [
          { value: "opt_1", label: "远程审批" },
          { value: "opt_2", label: "问卷交互" },
        ],
      });
      expect(api.extractMarkdown(modelResp)).toBe("我先检查当前工作目录：");

      const appliedQ = await api.applyInteractionActionInDom({
        fingerprint: detectedQ!.interaction.fingerprint,
        response: {
          kind: "questionnaire",
          answers: [
            { id: "q_1", values: [], other: "iOS + Android 双端" },
            { id: "q_2", values: ["opt_1", "opt_2"] },
          ],
        },
      });
      expect(appliedQ).toEqual({ ok: true, applied: true });
      expect(rOther.clicks).toBe(1);
      expect(rOtherInput.value).toBe("iOS + Android 双端");
      expect(c1.clicks).toBe(1);
      expect(c2.clicks).toBe(1);
      expect(submitQBtn.clicks).toBe(1);
      qCard.remove();

      // Case D: 3-button Deep Research card ("开始研究" / "修改计划" / "取消") wrapped inside a shared div alongside .markdown,
      // plus an immersive Canvas chip with generic "保存" / "编辑" buttons that must NOT false-positive.
      const immersiveChip = new TestDomNode(1, "div", { class: "immersive-entry-chip" });
      const immSave = new TestDomNode(1, "button");
      immSave.textContent = "保存";
      const immCancel = new TestDomNode(1, "button");
      immCancel.textContent = "取消";
      immersiveChip.appendChild(immSave);
      immersiveChip.appendChild(immCancel);
      modelResp.appendChild(immersiveChip);
      expect(api.inspectTurnInteractiveRequest(modelResp, userQ)).toBeNull();

      const sharedBody = new TestDomNode(1, "div", { class: "response-body-shell" });
      mdDiv.remove();
      sharedBody.appendChild(mdDiv);
      const researchCard = new TestDomNode(1, "div", { class: "research-plan-card" });
      const planHeader = new TestDomNode(1, "div");
      planHeader.textContent = "深度研究计划：Gemini Web 交互协议";
      const btnStart = new TestDomNode(1, "button");
      btnStart.textContent = "开始研究";
      const btnEditPlan = new TestDomNode(1, "button");
      btnEditPlan.textContent = "修改计划";
      const btnCancelPlan = new TestDomNode(1, "button");
      btnCancelPlan.textContent = "取消";
      researchCard.appendChild(planHeader);
      researchCard.appendChild(btnEditPlan);
      researchCard.appendChild(btnCancelPlan);
      researchCard.appendChild(btnStart);
      sharedBody.appendChild(researchCard);
      msgContent.appendChild(sharedBody);

      const detectedResearch = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(detectedResearch?.interaction).toMatchObject({
        subkind: "action_confirm",
        kind: "select",
        title: "深度研究计划：Gemini Web 交互协议",
        options: [
          { value: "allow", label: "开始研究" },
          { value: "secondary_1", label: "修改计划" },
          { value: "reject", label: "取消" },
        ],
      });
      // Stamping researchCard must NEVER stamp sharedBody (which contains .markdown) or blank assistant text!
      expect(sharedBody.getAttribute("data-orbis-interaction-card")).toBeNull();
      expect(api.extractMarkdown(modelResp)).toBe("我先检查当前工作目录：");
      const appliedEditPlan = await api.applyInteractionActionInDom({
        fingerprint: detectedResearch!.interaction.fingerprint,
        response: { kind: "select", value: "secondary_1" },
      });
      expect(appliedEditPlan).toEqual({ ok: true, applied: true });
      expect(btnEditPlan.clicks).toBe(1);
      expect(btnStart.clicks).toBe(0);
      expect(btnCancelPlan.clicks).toBe(0);
      researchCard.remove();

      // Case E: 1P Workspace card mentioning quoted resource name (`Use "Work Calendar"`) stays action_confirm (never mcp_tool),
      // and MCP card fingerprint stays invariant across deferred `显示详情` expansion.
      const workspaceCard = new TestDomNode(1, "div", { class: "workspace-confirm-card" });
      const wsHeader = new TestDomNode(1, "div");
      wsHeader.textContent = 'Send email and Use "Work Calendar" invite';
      const wsSend = new TestDomNode(1, "button");
      wsSend.textContent = "Send";
      const wsCancel = new TestDomNode(1, "button");
      wsCancel.textContent = "Cancel";
      workspaceCard.appendChild(wsHeader);
      workspaceCard.appendChild(wsCancel);
      workspaceCard.appendChild(wsSend);
      sharedBody.appendChild(workspaceCard);

      const detectedWs = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(detectedWs?.interaction).toMatchObject({
        subkind: "action_confirm",
        kind: "confirm",
        confirmLabel: "Send",
        cancelLabel: "Cancel",
      });
      expect(detectedWs?.interaction.toolName).toBeUndefined();
      workspaceCard.remove();

      const deferredMcpCard = new TestDomNode(1, "div", { class: "mcp-confirm-card" });
      const deferredTitle = new TestDomNode(1, "div");
      deferredTitle.textContent = "使用“Read Local File”来执行操作";
      const deferredExpand = new TestDomNode(1, "button");
      deferredExpand.textContent = "显示详情";
      const deferredCancel = new TestDomNode(1, "button");
      deferredCancel.textContent = "取消";
      const deferredAllow = new TestDomNode(1, "button");
      deferredAllow.textContent = "允许";
      deferredMcpCard.appendChild(deferredTitle);
      deferredMcpCard.appendChild(deferredExpand);
      deferredMcpCard.appendChild(deferredCancel);
      deferredMcpCard.appendChild(deferredAllow);
      sharedBody.appendChild(deferredMcpCard);

      // First scan clicks 显示详情 asynchronously (DOM updates on next tick)
      const beforeExpand = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(deferredExpand.clicks).toBe(1);
      const fpBefore = beforeExpand?.interaction.fingerprint;
      expect(beforeExpand?.interaction).toMatchObject({
        subkind: "mcp_tool",
        toolName: "Read Local File",
      });
      deferredExpand.remove();
      const detailsPre = new TestDomNode(1, "pre");
      detailsPre.textContent = '{\n  "path": "/tmp/demo-repo/package.json"\n}';
      deferredMcpCard.appendChild(detailsPre);

      const afterExpand = api.inspectTurnInteractiveRequest(modelResp, userQ);
      expect(afterExpand?.interaction.fingerprint).toBe(fpBefore);
      expect(afterExpand?.interaction).toMatchObject({
        subkind: "mcp_tool",
        toolName: "Read Local File",
        argumentSummary: '{\n"path": "/tmp/demo-repo/package.json"\n}',
      });
      deferredMcpCard.remove();
    } finally {
      api.dispose();
    }
  });

  it("correlates MCP tool calls across linked Git worktrees, repoPath/workers, ~ paths, and approved out-of-repo hints while isolating unapproved external directories", async () => {
    const stateDir = await temporaryDirectory();
    const repoMain = join(stateDir, "orbis-main");
    const gitWorktreeMeta = join(repoMain, ".git", "worktrees", "feat-wt");
    const linkedWorktree = join(stateDir, "worktrees", "feat-wt");
    const otherRepo = join(stateDir, "other-project");
    const approvedExternalDir = join(stateDir, "approved-app-bundle");
    const unapprovedExternalDir = join(stateDir, "unapproved-secret-dir");

    await mkdir(gitWorktreeMeta, { recursive: true });
    await writeFile(join(gitWorktreeMeta, "commondir"), "../..\n", "utf8");
    await mkdir(join(linkedWorktree, "src"), { recursive: true });
    await writeFile(join(linkedWorktree, ".git"), `gitdir: ${gitWorktreeMeta}\n`, "utf8");
    await mkdir(join(otherRepo, ".git"), { recursive: true });
    await mkdir(approvedExternalDir, { recursive: true });
    await mkdir(unapprovedExternalDir, { recursive: true });

    const { runtime, config } = await makeRuntime(stateDir, { hostName: "Orbis Workstation" });
    const patchEvents: Array<{ runtimeId: string; raw: string }> = [];
    runtime.setEventSink((event, rid) => {
      if (event.type === "session.patch") {
        patchEvents.push({ runtimeId: rid, raw: JSON.stringify(event) });
      }
    });
    const hasFinishedTool = (rid: string, callId: string, toolName: string): boolean =>
      patchEvents.some(p =>
        p.runtimeId === rid &&
        p.raw.includes(`"toolCallId":"${callId}"`) &&
        p.raw.includes(`"toolName":"${toolName}"`) &&
        p.raw.includes(`"phase":"finished"`),
      );

    const actA = await runtime.activate({ type: "new", cwd: repoMain });
    const actB = await runtime.activate({ type: "new", cwd: otherRepo });
    const sessionA = actA.sessionId!;
    const sessionB = actB.sessionId!;
    const urlA = "https://gemini.google.com/app/corr_session_a";
    const urlB = "https://gemini.google.com/app/corr_session_b";

    // Start concurrent passive turns in both Session A (repoMain) and Session B (otherRepo)
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: urlA,
      userText: "@Orbis Workstation 检查 worktree 状态",
      thinkingText: "checking worktree",
      responseText: "",
      phase: "progress",
      turnKey: "corr-a",
      liveObserved: true,
      cwd: repoMain,
      mode: "task",
    });
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: urlB,
      userText: "@Orbis Workstation 检查 otherRepo",
      thinkingText: "checking other",
      responseText: "",
      phase: "progress",
      turnKey: "corr-b",
      liveObserved: true,
      cwd: otherRepo,
      mode: "task",
    });

    const fireTool = async (callId: string, toolName: string, args: Record<string, unknown>) => {
      const now = Date.now();
      runtime.recordGeminiMcpToolCall({ callId, toolName, args, phase: "start", startedAt: now });
      runtime.recordGeminiMcpToolCall({ callId, toolName, args, phase: "finish", startedAt: now, completedAt: now + 5, ok: true, preview: "ok" });
      await new Promise(resolve => setTimeout(resolve, 90));
    };

    // 1. Linked Git worktree path correlates to Session A (sharing repoMain/.git commondir) even while Session B is also running!
    await fireTool("call-linked-wt", "read_file", { path: join(linkedWorktree, "src", "index.ts") });
    await eventually(() => hasFinishedTool(sessionA, "call-linked-wt", "read_file") || undefined);
    expect(hasFinishedTool(sessionB, "call-linked-wt", "read_file")).toBe(false);

    // 2. agent_radar / agent_dispatch with repoPath & workers[].cwd correlates to Session A
    await fireTool("call-repo-path", "agent_radar", { repoPath: repoMain });
    await fireTool("call-worker-cwd", "agent_dispatch", { workers: [{ title: "review", prompt: "audit", cwd: linkedWorktree }] });
    await eventually(() => (
      hasFinishedTool(sessionA, "call-repo-path", "agent_radar") &&
      hasFinishedTool(sessionA, "call-worker-cwd", "agent_dispatch")
    ) || undefined);

    // 3. Unapproved external directory is strictly isolated from BOTH concurrent sessions
    await fireTool("call-unapproved-ext", "list_directory", { path: unapprovedExternalDir });
    expect(hasFinishedTool(sessionA, "call-unapproved-ext", "list_directory")).toBe(false);
    expect(hasFinishedTool(sessionB, "call-unapproved-ext", "list_directory")).toBe(false);

    // 4. Approved out-of-repo MCP hint on Session A (even when Session B finishes so Session A is the ONLY active session!)
    // rejects unapproved external paths without consuming the real hint, then correlates the approved path to Session A.
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: urlB,
      userText: "@Orbis Workstation 检查 otherRepo",
      thinkingText: "done",
      responseText: "otherRepo 检查完毕。",
      phase: "completed",
      turnKey: "corr-b",
      liveObserved: true,
      cwd: otherRepo,
      mode: "task",
    });
    const approvedPlist = join(approvedExternalDir, "Info.plist");
    const unapprovedSecret = join(unapprovedExternalDir, "secret-token.json");
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: urlA,
      userText: "@Orbis Workstation 检查 worktree 状态",
      thinkingText: "approved external read",
      responseText: "",
      phase: "progress",
      turnKey: "corr-a",
      liveObserved: true,
      cwd: repoMain,
      mode: "task",
      approvedMcp: {
        toolName: "Read Local File",
        argumentSummary: `path: ${approvedPlist}`,
      },
    });
    await fireTool("call-single-session-unapproved", "read_file", { path: unapprovedSecret });
    expect(hasFinishedTool(sessionA, "call-single-session-unapproved", "read_file")).toBe(false);
    await fireTool("call-approved-ext", "read_file", { path: approvedPlist });
    await eventually(() => hasFinishedTool(sessionA, "call-approved-ext", "read_file") || undefined);
    expect(hasFinishedTool(sessionB, "call-approved-ext", "read_file")).toBe(false);

    // 5. ~-prefixed path correlates cleanly when a session workspace is under homedir()
    const homeSessionAct = await runtime.activate({ type: "new", cwd: homedir() });
    const homeSessionId = homeSessionAct.sessionId!;
    const urlHome = "https://gemini.google.com/app/corr_home_c";
    await requestJson(config.serverUrl, config.token, "/api/ext/passive-turn", "POST", {
      chatUrl: urlHome,
      userText: "@Orbis Workstation 查看 ~/.orbis",
      thinkingText: "checking home",
      responseText: "",
      phase: "progress",
      turnKey: "corr-home",
      liveObserved: true,
      cwd: homedir(),
      mode: "task",
    });
    await fireTool("call-tilde-home", "list_directory", { path: "~/.orbis" });
    await eventually(() => hasFinishedTool(homeSessionId, "call-tilde-home", "list_directory") || undefined);
  });
});
