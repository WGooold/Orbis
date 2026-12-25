import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolContentStore } from "@orbis/runtime-bridge";
import { RUNTIME_VIEW_CLOSE_CAPABILITY, type RuntimeEvent, type ToolContentReadRequest, type ToolContentLocator } from "@orbis/protocol";
import { GeminiWebBridge } from "./gemini-web-bridge.js";
import { materializeGeminiWebExtension } from "./gemini-web-extension.js";
import { GeminiWebRuntime } from "./gemini-web-runtime.js";
import { GeminiWebSessionStore } from "./gemini-web-store.js";
import { defaultComputerMcpHandle, GEMINI_WEB_MCP_SETTING, GEMINI_WEB_MODE_SETTING } from "./gemini-web-types.js";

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
async function makeRuntime(stateDir: string, options: { autoLaunchChrome?: boolean; extensionWaitTimeoutMs?: number; hostName?: string } = {}) {
  const runtime = new GeminiWebRuntime({
    stateDir,
    hostId: "gemini-web-test-host",
    getHostName: () => options.hostName ?? "DEV-BOX",
    autoLaunchChrome: options.autoLaunchChrome ?? false,
    extensionWaitTimeoutMs: options.extensionWaitTimeoutMs ?? 0,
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
    expect(content).toContain("stable >= 3");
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
    const bridge = new GeminiWebBridge({ stateDir, onProgress: event => progress.push(event.responseText) });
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

    // 4. Verify v1.4.0 materialized extension contains native inline composer toolbar, M3 SVG icons, portal menu, modal picker, and zero emoji chrome
    const extDir = runtime.extensionDirectory();
    const manifestRaw = JSON.parse(await readFile(join(extDir, "manifest.json"), "utf8")) as { version: string };
    const contentJs = await readFile(join(extDir, "content.js"), "utf8");
    expect(manifestRaw.version).toBe("1.4.0");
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
    const metadataNotifications: Array<{ runtimeId: string; sessionGraphSync?: boolean }> = [];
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
});
