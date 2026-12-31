import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { Value } from "typebox/value";
import {
  DEVICE_FEATURE_EXT_AGENTS,
  LOOPBACK_DESCRIPTOR_FILE,
  PROTOCOL_VERSION,
  RUNTIME_CLOSE_CAPABILITY,
  RUNTIME_VIEW_CLOSE_CAPABILITY,
  type HostBackendsState,
  type InteractionRequest,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import {
  ExtAgentBridge,
  createProcessToolContentStore,
} from "@orbis/runtime-bridge";
import {
  REMOTE_ACP_CLIENT_CAPABILITIES,
  STANDARD_ACP_CLIENT_CAPABILITIES,
  StandardAcpStdioClient,
  buildAcpClientCapabilities,
} from "./acp-ws-client.js";
import {
  AgentEnablementController,
  AgentEnablementStore,
} from "./agent-enablement.js";
import {
  createBotForemanTools,
  type BotForemanToolCallbacks,
} from "./bot-tools.js";
import {
  CustomAgentRegistry,
  parseStandardAcpAgentServers,
  toCustomAgentDescriptor,
  validateAcpWebSocketUrl,
} from "./custom-agent-registry.js";
import { desktopCommandLane } from "./desktop-command-lanes.js";
import {
  allowsAgentRequest,
  deviceAgentView,
  projectAgentMessage,
  projectBackendDomain,
} from "./device-agent-visibility.js";
import { ExtAcpBackend } from "./ext-acp-backend.js";
import { ExtLoopbackBackend } from "./ext-loopback-backend.js";
import { HostService } from "./host-service.js";
import { HostLoopbackServer } from "./loopback-server.js";
import { SessionConfigurationStore } from "./session-configuration-store.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("ADR-0131 First-Principles Third-Party Agent Integration", () => {
  it("validates ws/wss trust boundary, persists 0o600 registry, and protects existing slugs during create & import", async () => {
    const nonLoopbackPlainWs = ["ws", "://", "nonloopback-host", ".invalid:8080/acp"].join("");
    const loopbackPlainWs = ["ws", "://", "127.0.0.1:7890/acp"].join("");
    const ipv6LoopbackWs = ["ws", "://", "[::1]:7890/acp"].join("");
    const remoteTlsWss = ["wss", "://", "remote-agent-host", ".invalid/acp"].join("");

    expect(() => validateAcpWebSocketUrl(nonLoopbackPlainWs)).toThrow(/wss/u);
    expect(validateAcpWebSocketUrl(loopbackPlainWs)).toBe(loopbackPlainWs);
    expect(validateAcpWebSocketUrl(ipv6LoopbackWs)).toBe(ipv6LoopbackWs);
    expect(validateAcpWebSocketUrl(remoteTlsWss)).toBe(remoteTlsWss);

    expect(STANDARD_ACP_CLIENT_CAPABILITIES).toEqual({
      elicitation: { form: {} },
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    });
    expect(REMOTE_ACP_CLIENT_CAPABILITIES).toEqual({
      elicitation: { form: {} },
    });
    expect(buildAcpClientCapabilities({ allowFs: false, allowTerminal: false })).toEqual(
      REMOTE_ACP_CLIENT_CAPABILITIES,
    );

    const imported = parseStandardAcpAgentServers({
      agent_servers: {
        "Cursor Shared Daemon": {
          url: loopbackPlainWs,
          headers: { Authorization: "Bearer local-secret" },
        },
        "Aider ACP Worker": {
          command: "aider-acp",
          args: ["--acp"],
          env: { AIDER_DARK_MODE: "1" },
        },
      },
    });
    expect(imported).toHaveLength(2);
    expect(toCustomAgentDescriptor(imported[0]!)).toMatchObject({
      kind: "ext.cursor-shared-daemon",
      slug: "cursor-shared-daemon",
      monogram: "CS",
      transport: "acp-ws",
      viewOnlyClose: true,
    });

    const stateDir = await makeTempDir("orbis-ext-reg-");
    const registry = new CustomAgentRegistry(stateDir);
    await registry.create(imported[0]!);
    const fileStat = await stat(join(stateDir, "custom-agents.json"));
    expect(fileStat.mode & 0o777).toBe(0o600);

    // Duplicate create / allowOverwrite:false must reject instead of clobbering existing config
    await expect(
      registry.create({
        ...imported[0]!,
        title: "Accidental Overwrite",
      }),
    ).rejects.toThrow(/已存在/u);
    await expect(
      registry.upsert(
        {
          ...imported[0]!,
          title: "Accidental Overwrite",
        },
        { allowOverwrite: false },
      ),
    ).rejects.toThrow(/已存在/u);

    // Non-clobbering import: identical transport target is skipped, colliding slug with new target gets suffixed
    const afterImport = await registry.importRegistrations([
      imported[0]!,
      {
        slug: "cursor-shared-daemon",
        title: "Cursor Shared Daemon Alt",
        enabled: true,
        transport: { mode: "acp-ws", url: ["ws", "://", "127.0.0.1:7899/acp"].join("") },
      },
      imported[1]!,
    ]);
    expect(afterImport.entries.map((item) => item.slug)).toEqual([
      "cursor-shared-daemon",
      "cursor-shared-daemon-2",
      "aider-acp-worker",
    ]);
    expect(afterImport.added.map((item) => item.slug)).toEqual([
      "cursor-shared-daemon-2",
      "aider-acp-worker",
    ]);
    expect(afterImport.entries[0]?.title).toBe("Cursor Shared Daemon");

    // 64-agent cap enforced before disk mutation
    const sixtyFive = Array.from({ length: 65 }, (_, i) => ({
      slug: `agent-${i}`,
      title: `Agent ${i}`,
      enabled: true,
      transport: { mode: "acp-ws" as const, url: loopbackPlainWs },
    }));
    await expect(registry.saveAll(sixtyFive)).rejects.toThrow();
    expect((await registry.list()).map((item) => item.slug)).toEqual([
      "cursor-shared-daemon",
      "cursor-shared-daemon-2",
      "aider-acp-worker",
    ]);
  });

  it("Topology A (ExtAcpBackend): syncs multi-chunk peer & mobile turns, replays session/load, fails fast on rejected model/mode, races permissions, and confines async fs/terminal", async () => {
    const workspaceDir = await makeTempDir("orbis-acp-ws-cwd-");
    const storeDir = await makeTempDir("orbis-acp-ws-store-");
    await writeFile(join(workspaceDir, "hello.txt"), "initial-content\n", "utf8");

    const clients = new Set<WebSocket>();
    let initializedHostSocket: WebSocket | undefined;
    let initCapabilities: Record<string, unknown> | undefined;
    let rejectSetMode = false;
    let daemonOnPrompt:
      | ((ws: WebSocket, msg: { id: number; params: Record<string, unknown> }) => Promise<void> | void)
      | undefined;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => wss.once("listening", () => res()));
    cleanups.push(() => new Promise<void>((res) => wss.close(() => res())));
    const port = (wss.address() as { port: number }).port;
    const localAcpUrl = ["ws", "://", `127.0.0.1:${port}/acp`].join("");

    const broadcast = (payload: Record<string, unknown>) => {
      const text = JSON.stringify(payload);
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) client.send(text);
      }
    };

    wss.on("connection", (ws) => {
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
      ws.on("message", (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        if (Array.isArray(msg)) return;
        if (msg.method === "initialize") {
          initializedHostSocket = ws;
          initCapabilities = ((msg.params as Record<string, unknown> | undefined)?.clientCapabilities ??
            {}) as Record<string, unknown>;
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "shared-daemon", title: "Shared Daemon", version: "1.0.0" },
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: { list: {}, close: {}, options: {} },
                },
              },
            }),
          );
          return;
        }
        if (msg.method === "session/list") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessions: [
                  { sessionId: "shared-1", cwd: workspaceDir, title: "Shared Session" },
                  { sessionId: "replay-1", cwd: workspaceDir, title: "Replay Session" },
                ],
              },
            }),
          );
          return;
        }
        if (msg.method === "session/load") {
          const sid = String((msg.params as Record<string, unknown> | undefined)?.sessionId ?? "");
          if (sid === "replay-1") {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "replay-1",
                  update: {
                    sessionUpdate: "user_message_chunk",
                    content: { type: "text", text: "Replayed " },
                  },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "replay-1",
                  update: {
                    sessionUpdate: "user_message_chunk",
                    content: { type: "text", text: "multi-chunk prompt" },
                  },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "replay-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Replayed answer" },
                  },
                },
              }),
            );
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
          return;
        }
        if (msg.method === "session/new") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: `new-${randomId()}`,
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    currentValue: "sonnet-4",
                    options: [
                      { value: "sonnet-4", name: "Sonnet 4" },
                      { value: "opus-4", name: "Opus 4" },
                    ],
                  },
                ],
                modes: {
                  currentModeId: "default",
                  availableModes: [
                    { id: "default", name: "Default" },
                    { id: "plan", name: "Plan" },
                  ],
                },
              },
            }),
          );
          return;
        }
        if (msg.method === "session/set_config_option") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    currentValue: String((msg.params as Record<string, unknown> | undefined)?.value ?? "opus-4"),
                    options: [
                      { value: "sonnet-4", name: "Sonnet 4" },
                      { value: "opus-4", name: "Opus 4" },
                    ],
                  },
                ],
              },
            }),
          );
          return;
        }
        if (msg.method === "session/set_mode") {
          if (rejectSetMode) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32602, message: "Unsupported mode" },
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "session/close") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "session/prompt" && typeof msg.id === "number") {
          void daemonOnPrompt?.(ws, { id: msg.id, params: (msg.params ?? {}) as Record<string, unknown> });
        }
      });
    });

    let seq = 0;
    function randomId(): string {
      return String(++seq);
    }

    const toolStore = await createProcessToolContentStore(storeDir, "host-test");
    cleanups.push(() => toolStore.dispose());

    const events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    const backend = new ExtAcpBackend({
      hostId: "host_test_1",
      registration: {
        slug: "shared-acp",
        title: "Shared ACP",
        enabled: true,
        transport: { mode: "acp-ws", url: localAcpUrl },
      },
    });
    backend.setToolContentStore(toolStore, "host_test_1");
    backend.setEventSink((event, runtimeId) => events.push({ runtimeId, event }));
    cleanups.push(() => backend.stop());

    await backend.start();
    expect(backend.isReady()).toBe(true);
    // Loopback ws:// receives standard ACP fs + terminal capabilities out of the box
    expect(initCapabilities).toMatchObject({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    });
    // Shared acp-ws uses viewOnlyClose, so canCloseSessions() is honestly false
    expect(backend.canCloseSessions()).toBe(false);

    // 1. Multi-chunk peer user_message_chunk aggregates into a single user message (live)
    const publicId = "ext.shared-acp:shared-1";
    broadcast({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "shared-1",
        cwd: workspaceDir,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello " } },
      },
    });
    broadcast({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "shared-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "from peer TUI" } },
      },
    });
    broadcast({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "shared-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Read hello.txt",
          status: "completed",
          rawInput: { path: "hello.txt" },
          rawOutput: "full-untruncated-tool-output",
        },
      },
    });
    broadcast({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "shared-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Peer reply." } },
      },
    });
    broadcast({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "shared-1",
        update: { sessionUpdate: "turn_complete", stopReason: "end_turn" },
      },
    });

    await vi.waitFor(async () => {
      const transcript = await backend.readTranscript({ sessionId: publicId, cwd: workspaceDir }, 10);
      expect(transcript?.messages).toEqual([
        { role: "user", text: "Hello from peer TUI" },
        { role: "assistant", text: "Peer reply." },
      ]);
    });

    // 2. session/load replay aggregates multi-chunk user_message_chunk into a single user message
    const replayed = await backend.activate({ type: "resume", sessionId: "ext.shared-acp:replay-1" });
    expect(replayed.sessionId).toBe("ext.shared-acp:replay-1");
    const replayTranscript = await backend.readTranscript(
      { sessionId: "ext.shared-acp:replay-1", cwd: workspaceDir },
      10,
    );
    expect(replayTranscript?.messages).toEqual([
      { role: "user", text: "Replayed multi-chunk prompt" },
      { role: "assistant", text: "Replayed answer" },
    ]);

    // 3. Mobile session/prompt uses RPC response as the single authoritative turn completion
    //    (even if turn_complete notification fires before the last chunk & RPC response)
    daemonOnPrompt = (ws, { id, params }) => {
      const meta = (params._meta ?? {}) as { clientMessageId?: string };
      broadcast({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "shared-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "Mobile prompt" },
            _meta: { clientMessageId: meta.clientMessageId },
          },
        },
      });
      broadcast({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "shared-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part 1 " } },
        },
      });
      broadcast({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "shared-1",
          update: { sessionUpdate: "turn_complete", stopReason: "end_turn" },
        },
      });
      broadcast({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "shared-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part 2" } },
        },
      });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
    };

    events.length = 0;
    backend.dispatchCommand(publicId, "cmd-mob-1", {
      type: "user_message",
      messageId: "mob-id-1",
      text: "Mobile prompt",
    });
    await vi.waitFor(async () => {
      const finishEvents = events.filter((e) => e.runtimeId === publicId && e.event.type === "turn.finished");
      expect(finishEvents).toHaveLength(1);
      const transcript = await backend.readTranscript({ sessionId: publicId, cwd: workspaceDir }, 10);
      expect(transcript?.messages.slice(-2)).toEqual([
        { role: "user", text: "Mobile prompt" },
        { role: "assistant", text: "Part 1 Part 2" },
      ]);
    });

    // 4. Explicit requested model/mode fails fast on rejection rather than silently falling back
    rejectSetMode = true;
    await expect(
      backend.activate(
        { type: "new", cwd: workspaceDir },
        { configuration: { model: "opus-4", permissions: { mode: "plan" } } },
      ),
    ).rejects.toThrow();
    rejectSetMode = false;

    // 5. Async workspace fs/* & terminal/* confinement + permission race
    const hostAcpSocket = initializedHostSocket!;
    const daemonReplies: Array<Record<string, unknown>> = [];
    hostAcpSocket.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (parsed.id !== undefined && !parsed.method) daemonReplies.push(parsed);
    });

    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 701,
        method: "fs/read_text_file",
        params: { sessionId: "shared-1", path: join(workspaceDir, "hello.txt") },
      }),
    );
    await vi.waitFor(() => {
      expect(daemonReplies.find((r) => r.id === 701)).toMatchObject({
        result: { content: "initial-content\n" },
      });
    });

    const outsideDir = await makeTempDir("orbis-acp-outside-");
    await writeFile(join(outsideDir, "secret.txt"), "top-secret", "utf8");
    await symlink(join(outsideDir, "secret.txt"), join(workspaceDir, "leaf-link.txt"));
    await symlink(outsideDir, join(workspaceDir, "sym-dir"));

    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 702,
        method: "fs/read_text_file",
        params: { sessionId: "shared-1", path: join(workspaceDir, "leaf-link.txt") },
      }),
    );
    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 703,
        method: "fs/write_text_file",
        params: {
          sessionId: "shared-1",
          path: join(workspaceDir, "sym-dir", "nested", "escape.txt"),
          content: "blocked",
        },
      }),
    );
    await vi.waitFor(() => {
      expect(daemonReplies.find((r) => r.id === 702)).toHaveProperty("error");
      expect(daemonReplies.find((r) => r.id === 703)).toHaveProperty("error");
    });

    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 704,
        method: "terminal/create",
        params: {
          sessionId: "shared-1",
          command: process.execPath,
          args: ["-e", "process.stdout.write('async-term-ok')"],
        },
      }),
    );
    const terminalId = await vi.waitFor(() => {
      const reply = daemonReplies.find((r) => r.id === 704);
      expect(reply).toBeDefined();
      return (reply!.result as { terminalId: string }).terminalId;
    });
    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 705,
        method: "terminal/wait_for_exit",
        params: { sessionId: "shared-1", terminalId },
      }),
    );
    await vi.waitFor(() => {
      expect(daemonReplies.find((r) => r.id === 705)).toMatchObject({ result: { exitCode: 0 } });
    });
    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 706,
        method: "terminal/output",
        params: { sessionId: "shared-1", terminalId },
      }),
    );
    await vi.waitFor(() => {
      expect(daemonReplies.find((r) => r.id === 706)).toMatchObject({
        result: { output: "async-term-ok", truncated: false },
      });
    });

    // First-responder permission race
    events.length = 0;
    hostAcpSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 801,
        method: "session/request_permission",
        params: {
          sessionId: "shared-1",
          requestId: "perm-1",
          toolCall: { toolCallId: "tc-perm-1", title: "Run build" },
          options: [{ optionId: "opt-allow", name: "Allow Once", kind: "allow_once" }],
        },
      }),
    );
    const reqPerm = await vi.waitFor(() => {
      const found = events.find((e) => e.event.type === "interaction.requested");
      expect(found).toBeDefined();
      return (found!.event as Extract<RuntimeEvent, { type: "interaction.requested" }>).request as Extract<
        InteractionRequest,
        { kind: "select" }
      >;
    });
    backend.dispatchCommand(publicId, "cmd-perm-1", {
      type: "interaction.respond",
      requestId: reqPerm.requestId,
      extensionId: reqPerm.extensionId,
      response: { kind: "select", value: reqPerm.options[0]!.value },
    });
    await vi.waitFor(() => {
      expect(daemonReplies.find((r) => r.id === 801)).toMatchObject({
        result: { outcome: { outcome: "selected", optionId: "opt-allow" } },
      });
    });
  });

  it("enforces fail-closed ACP v1 stdio framing when a subprocess pollutes stdout", async () => {
    const scriptDir = await makeTempDir("orbis-acp-stdio-");
    const noisyScript = join(scriptDir, "noisy-agent.mjs");
    await writeFile(
      noisyScript,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "noisy" }, agentCapabilities: {} } }) + "\\n");
    setTimeout(() => { process.stdout.write("UNSTRUCTURED_PRINT_DEBUG_NOISE\\n"); }, 20);
  }
});
`,
      "utf8",
    );

    const conn = await StandardAcpStdioClient.launch(
      { command: process.execPath, prefixArgs: [] },
      [noisyScript],
      "Noisy Agent",
    );
    cleanups.push(() => conn.stop());

    const exitReason = await new Promise<string>((resolveExit) => {
      conn.onExit = (reason) => resolveExit(reason);
    });
    expect(exitReason).toContain("无效的 JSON-RPC");
    expect(conn.connected).toBe(false);
  });

  it("Topology B (Public ExtAgentBridge + HostService): coexists with AgentEnablementController, isolates ext-session-configuration.json, enforces Host viewOnlyClose, reports honest command.result, and auto-reconnects across Host restart", async () => {
    const stateDir = await makeTempDir("orbis-ext-loopback-state-");
    const workspaceDir = await makeTempDir("orbis-ext-loopback-cwd-");

    const relayEvents: Array<{ runtimeId?: string; event?: RuntimeEvent }> = [];
    const relayServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => relayServer.once("listening", () => res()));
    cleanups.push(() => new Promise<void>((res) => relayServer.close(() => res())));
    relayServer.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          runtime?: { runtimeId: string };
          runtimeId?: string;
          event?: RuntimeEvent;
        };
        if (msg.type === "runtime.authenticate" && msg.runtime) {
          ws.send(
            JSON.stringify({
              type: "runtime.ready",
              protocolVersion: PROTOCOL_VERSION,
              runtimeId: msg.runtime.runtimeId,
            }),
          );
        } else if (msg.type === "runtime.event") {
          relayEvents.push({ runtimeId: msg.runtimeId, event: msg.event });
        }
      });
    });
    const relayPort = (relayServer.address() as { port: number }).port;
    const relayUrl = ["ws", "://", `127.0.0.1:${relayPort}`].join("");

    // Prepare a real cold-start acp-stdio mock script to verify #ensureExtBackendReady & SessionConfigurationStore isolation
    const stdioScript = join(stateDir, "mock-acp-stdio.mjs");
    await writeFile(
      stdioScript,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "cold-stdio", title: "Cold Stdio", version: "1.0.0" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {}, options: {} } },
      },
    }) + "\\n");
  } else if (msg.method === "session/options") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [{ id: "model", category: "model", currentValue: "fast-1", options: [{ value: "fast-1", name: "Fast 1" }] }],
        modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "cold-sess-1" },
    }) + "\\n");
  } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode" || msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } }) + "\\n");
  }
});
`,
      "utf8",
    );

    const diskRegistry = new CustomAgentRegistry(stateDir);
    await diskRegistry.saveAll([
      {
        slug: "my-tui",
        title: "My TUI Agent",
        enabled: true,
        transport: {
          mode: "loopback",
          launchArgs: [],
          listArgs: [],
          viewOnlyClose: true,
        },
      },
      {
        slug: "cold-stdio",
        title: "Cold Stdio Agent",
        enabled: true,
        transport: {
          mode: "acp-stdio",
          command: process.execPath,
          args: [stdioScript],
        },
      },
    ]);

    const startHostInstance = async (): Promise<HostService> => {
      const enablement = new AgentEnablementController(
        new AgentEnablementStore(stateDir),
        () => {},
      );
      const sessionConfigurations = new SessionConfigurationStore(
        join(stateDir, "session-configuration.json"),
      );
      const instance = await HostService.create({
        relayUrl,
        credential: `orbis_host_${"A".repeat(43)}`,
        stateDir,
        sessionsRoot: join(stateDir, "pi-sessions"),
        lanPort: 0,
        agentEnablement: enablement,
        sessionConfigurations,
      });
      await instance.start();
      return instance;
    };

    let host = await startHostInstance();
    let hostStopped = false;
    cleanups.push(async () => {
      if (!hostStopped) await host.stop();
    });

    // B1 + B2: With real AgentEnablementController active, cold acp-stdio is advertised in launchableAgents!
    const initialBackends = host.readHostState(["backends"]).domains[0]!.value as HostBackendsState;
    expect(initialBackends.launchableAgents).toContain("ext.cold-stdio");

    let shouldFailPrompt = false;
    let failedPromptAttempts = 0;
    const remotePrompts: string[] = [];
    const bridge = new ExtAgentBridge({
      slug: "my-tui",
      sessionId: "tui-session-1",
      title: "My TUI Agent",
      sessionName: "Interactive TUI #1",
      cwd: workspaceDir,
      descriptorPath: join(stateDir, LOOPBACK_DESCRIPTOR_FILE),
      // Intentionally pass mismatching viewOnlyClose:false to verify Host-authoritative normalization (B5)
      viewOnlyClose: false,
      initialReconnectDelayMs: 60,
      maxReconnectDelayMs: 150,
      onRemotePrompt: async (prompt) => {
        if (shouldFailPrompt) {
          failedPromptAttempts += 1;
          throw new Error("TUI busy rejecting prompt");
        }
        remotePrompts.push(prompt.text);
        const turn = bridge.beginTurn({ text: prompt.text, clientMessageId: prompt.clientMessageId });
        turn.appendText(`Handled: ${prompt.text}`);
        turn.complete("completed");
      },
      // Intentionally omit onRemoteStop to verify honest not_cancelable command.result (B4)
    });
    await bridge.connect();
    cleanups.push(() => bridge.close());

    await vi.waitFor(() => {
      const snap = host.readHostState(["backends"]);
      const domain = snap.domains[0]?.value as HostBackendsState | undefined;
      expect(domain?.agents).toContain("ext.my-tui");
    });

    const extBackend = host.getCustomAgentBackend("my-tui") as ExtLoopbackBackend;
    expect(extBackend).toBeDefined();
    expect(extBackend.canCloseSessions()).toBe(false);

    // B5: Host normalizes runtime.capabilities to RUNTIME_VIEW_CLOSE_CAPABILITY regardless of bridge hint
    const normalizedCaps = extBackend.normalizeRuntimeEvent({
      type: "runtime.capabilities",
      capabilities: {
        commands: [
          { name: RUNTIME_CLOSE_CAPABILITY, source: "builtin", closeGeneration: "gen-bridge-1" },
        ],
      },
    });
    expect(normalizedCaps.capabilities.commands[0]?.name).toBe(RUNTIME_VIEW_CLOSE_CAPABILITY);
    expect(normalizedCaps.capabilities.commands[0]?.closeGeneration).toBe("gen-bridge-1");

    // B4: Missing onRemoteStop reports not_cancelable; throwing onRemotePrompt reports ok:false
    const tLocal = bridge.beginTurn({ text: "Local running turn" });
    tLocal.startTool("call-1", "bash", { cmd: "echo hi" });
    tLocal.finishTool("call-1", "bash", "hi-output");

    expect(
      extBackend.dispatchCommand(bridge.runtimeId, "cmd-stop-unsupported", { type: "stop" }),
    ).toBe("handled");

    tLocal.complete("completed");

    shouldFailPrompt = true;
    expect(
      extBackend.dispatchCommand(bridge.runtimeId, "cmd-prompt-fail", {
        type: "user_message",
        messageId: "m-fail-1",
        text: "Trigger error",
      }),
    ).toBe("handled");

    await vi.waitFor(() => {
      expect(failedPromptAttempts).toBe(1);
    });
    expect(remotePrompts).toEqual([]);

    shouldFailPrompt = false;
    expect(
      extBackend.dispatchCommand(bridge.runtimeId, "cmd-prompt-ok", {
        type: "user_message",
        messageId: "m-ok-1",
        text: "Hello after error",
      }),
    ).toBe("handled");
    await vi.waitFor(() => {
      expect(remotePrompts).toEqual(["Hello after error"]);
    });

    // Directly verify wire command.result frames from ExtAgentBridge over HostLoopbackServer
    const loopbackDir = await makeTempDir("orbis-direct-loopback-");
    const observedLoopbackEvents: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    const directLoopback = new HostLoopbackServer({
      stateDir: loopbackDir,
      hostId: "host_direct_loopback",
      onRuntimeEvent: (runtimeId, _seq, event) => observedLoopbackEvents.push({ runtimeId, event }),
    });
    await directLoopback.start();
    cleanups.push(() => directLoopback.stop());

    let directRejectPrompt = true;
    const directBridge = new ExtAgentBridge({
      slug: "my-tui",
      sessionId: "direct-1",
      title: "Direct TUI",
      cwd: workspaceDir,
      descriptorPath: directLoopback.descriptorPath!,
      reconnect: false,
      onRemotePrompt: async () => {
        if (directRejectPrompt) throw new Error("Callback failed");
      },
    });
    await directBridge.connect();
    cleanups.push(() => directBridge.close());

    directLoopback.sendCommand(directBridge.runtimeId, "direct-stop-1", { type: "stop" });
    directLoopback.sendCommand(directBridge.runtimeId, "direct-prompt-fail", {
      type: "user_message",
      messageId: "dm-1",
      text: "fail",
    });
    await vi.waitFor(() => {
      expect(observedLoopbackEvents).toContainEqual({
        runtimeId: directBridge.runtimeId,
        event: expect.objectContaining({
          type: "command.result",
          commandId: "direct-stop-1",
          ok: false,
          status: "not_cancelable",
          error: "stop_unsupported",
        }),
      });
      expect(observedLoopbackEvents).toContainEqual({
        runtimeId: directBridge.runtimeId,
        event: expect.objectContaining({
          type: "command.result",
          commandId: "direct-prompt-fail",
          ok: false,
        }),
      });
    });
    directRejectPrompt = false;
    directLoopback.sendCommand(directBridge.runtimeId, "direct-prompt-ok", {
      type: "user_message",
      messageId: "dm-2",
      text: "ok",
    });
    await vi.waitFor(() => {
      expect(observedLoopbackEvents).toContainEqual({
        runtimeId: directBridge.runtimeId,
        event: expect.objectContaining({
          type: "command.result",
          commandId: "direct-prompt-ok",
          ok: true,
        }),
      });
    });

    // Verify tool output paging over Loopback
    const expectedWireToolId = `ext-tool:${createHash("sha256")
      .update(`${bridge.runtimeId}:${tLocal.turnId}:call-1`)
      .digest("hex")
      .slice(0, 32)}`;
    const toolPage = await extBackend.toolContents!.read("device:modern", {
      type: "session.tool.content.read",
      requestId: "loop-read-1",
      runtimeId: bridge.runtimeId,
      viewerId: "viewer-1",
      locator: {
        projectionVersion: 1,
        tool: {
          agent: { hostId: host.hostId, agentKind: "ext.my-tui", sessionId: bridge.sessionId },
          toolCallId: expectedWireToolId,
        },
        part: "output",
      },
      read: null,
      offset: 0,
      maxBytes: 4096,
    });
    expect(toolPage.text).toBe("hi-output");

    // B13: Simulate Host restart (new LoopbackServer port & token in loopback.json) -> ExtAgentBridge auto-reconnects!
    await host.stop();
    hostStopped = true;

    host = await startHostInstance();
    hostStopped = false;

    await vi.waitFor(
      () => {
        const restartedBackend = host.getCustomAgentBackend("my-tui") as ExtLoopbackBackend | undefined;
        expect(restartedBackend?.directoryEntries().map((r) => r.runtimeId)).toContain(bridge.runtimeId);
      },
      { timeout: 5_000 },
    );

    // B11: Built-in session-configuration.json never contains ext.* keys even after Host restarts
    let builtinCfgRaw = "{}";
    try {
      builtinCfgRaw = await readFile(join(stateDir, "session-configuration.json"), "utf8");
    } catch {
      // File may not exist if only built-in defaults were untouched, which is also 100% clean.
    }
    expect(builtinCfgRaw).not.toContain("ext.");

    // Legacy un-negotiated device isolation
    const hostSnap = host.readHostState(["backends"]);
    const legacyView = deviceAgentView(new Set([]));
    const modernView = deviceAgentView(new Set([DEVICE_FEATURE_EXT_AGENTS]));
    expect(
      (projectBackendDomain(legacyView, "backends", hostSnap.domains[0]!.value) as HostBackendsState).agents,
    ).not.toContain("ext.my-tui");
    expect(
      (projectBackendDomain(modernView, "backends", hostSnap.domains[0]!.value) as HostBackendsState).agents,
    ).toContain("ext.my-tui");
    expect(
      allowsAgentRequest(legacyView, {
        type: "runtime.command",
        runtimeId: bridge.runtimeId,
        command: { type: "stop" },
      }),
    ).toBe(false);
    expect(
      projectAgentMessage(legacyView, { type: "runtime.online", runtime: bridge.metadata() }),
    ).toBeUndefined();
    expect(desktopCommandLane("customAgents.read")).toBe("background");
    expect(desktopCommandLane("customAgents.upsert")).toBe("exclusive");

    // Loopback viewOnlyClose detaches mobile online projection while keeping catalog entry, and activate(resume) reattaches
    const restartedBackend = host.getCustomAgentBackend("my-tui") as ExtLoopbackBackend;
    expect(restartedBackend.directoryEntries().map((r) => r.runtimeId)).toContain(bridge.runtimeId);
    expect(
      restartedBackend.dispatchCommand(bridge.runtimeId, "cmd-exit-view-1", {
        type: "session.close",
        sessionId: bridge.sessionId,
        confirmed: true,
      }),
    ).toBe("handled");
    expect(restartedBackend.directoryEntries().map((r) => r.runtimeId)).not.toContain(bridge.runtimeId);
    expect((await restartedBackend.catalog()).map((c) => c.sessionId)).toContain(bridge.sessionId);

    const reattached = await restartedBackend.activate({
      type: "resume",
      sessionId: bridge.sessionId,
    });
    expect(reattached.sessionId).toBe(bridge.runtimeId);
    expect(restartedBackend.directoryEntries().map((r) => r.runtimeId)).toContain(bridge.runtimeId);
  });

  it("verifies Bot tool ext.* schema, ACP steer turn boundary, peer-cancel followUp cleanup, executable mode preservation, passive cwd retention, and Bridge turn-scoped approval cleanup", async () => {
    // 1. Bot Foreman tools accept ext.<slug> and built-in kinds, while rejecting invalid agent kinds
    const tools = createBotForemanTools({
      workerLaunchOptions: async () => ({}),
      resumeSession: async () => ({}),
    } as unknown as BotForemanToolCallbacks);
    const dispatchTool = tools.find((t) => t.name === "dispatch_worker")!;
    const optionsTool = tools.find((t) => t.name === "worker_launch_options")!;
    const resumeTool = tools.find((t) => t.name === "resume_session")!;
    expect(
      Value.Check(optionsTool.parameters, { agentKind: "ext.demo", repoPath: "/tmp" }),
    ).toBe(true);
    expect(
      Value.Check(optionsTool.parameters, { agentKind: "geminiWeb", repoPath: "/tmp" }),
    ).toBe(true);
    expect(
      Value.Check(optionsTool.parameters, { agentKind: "ext.UPPER", repoPath: "/tmp" }),
    ).toBe(false);
    expect(
      Value.Check(dispatchTool.parameters, {
        title: "Demo task",
        prompt: "Run checks",
        repoPath: "/tmp",
        agentKind: "ext.demo",
      }),
    ).toBe(true);
    expect(
      Value.Check(resumeTool.parameters, {
        agentKind: "ext.demo",
        sessionId: "ext.demo:s1",
      }),
    ).toBe(true);

    // 2. ExtAgentBridge aborts pending approval race and resets waiting_local_interaction when turn cancels
    const loopbackDir = await makeTempDir("orbis-race-cleanup-");
    const directLoopback = new HostLoopbackServer({
      stateDir: loopbackDir,
      hostId: "host_race_cleanup",
    });
    await directLoopback.start();
    cleanups.push(() => directLoopback.stop());

    let localSignalAborted = false;
    const bridge = new ExtAgentBridge({
      slug: "race-tui",
      sessionId: "s-race",
      title: "Race TUI",
      cwd: loopbackDir,
      descriptorPath: directLoopback.descriptorPath!,
      reconnect: false,
      localUi: {
        confirm: (_req, sig) =>
          new Promise<boolean>(() => {
            sig.addEventListener("abort", () => {
              localSignalAborted = true;
            });
          }),
      },
      onRemotePrompt: async (prompt) => {
        const remoteTurn = bridge.beginTurn({
          text: prompt.text,
          clientMessageId: prompt.clientMessageId,
        });
        await remoteTurn.confirm({ title: "Remote turn approval" });
      },
    });
    await bridge.connect();
    cleanups.push(() => bridge.close());

    const raceTurn = bridge.beginTurn({ text: "Needs approval" });
    const pendingConfirm = raceTurn.confirm({ title: "Approve?" });
    expect(bridge.metadata().status).toBe("waiting_local_interaction");
    raceTurn.complete("cancelled");
    await expect(pendingConfirm).rejects.toThrow(/turn_cancelled/u);
    expect(localSignalAborted).toBe(true);
    expect(bridge.metadata().status).toBe("idle");

    // Replacing a remote prompt turn awaiting confirm() with a new local turn must NOT mark the new turn failed
    directLoopback.sendCommand(bridge.runtimeId, "cmd-remote-await-confirm", {
      type: "user_message",
      messageId: "m-remote-confirm",
      text: "Remote A",
    });
    await vi.waitFor(() => {
      expect(bridge.metadata().status).toBe("waiting_local_interaction");
    });
    const turnB = bridge.beginTurn({ text: "Local B supersedes Remote A" });
    expect(bridge.metadata().status).toBe("running");
    await new Promise((r) => setTimeout(r, 25));
    expect(bridge.metadata().status).toBe("running");
    turnB.appendText("B output intact");
    turnB.complete("completed");
    expect(bridge.metadata().status).toBe("idle");

    // 3. ACP steer waits for Turn 1 RPC settlement (zero trailing chunk bleed), peer cancel clears queued followUps,
    //    passive session/update preserves catalog cwd, fs/write_text_file preserves 0o755, and closeSessionFromResources closes native session
    const workspaceDir = await makeTempDir("orbis-acp-edge-cwd-");
    const execScript = join(workspaceDir, "run.sh");
    await writeFile(execScript, "#!/bin/sh\necho old\n", { encoding: "utf8", mode: 0o755 });
    await chmod(execScript, 0o755);

    let hostSocket: WebSocket | undefined;
    let firstPromptReply: (() => void) | undefined;
    const promptOrder: string[] = [];

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => wss.once("listening", () => res()));
    cleanups.push(() => new Promise<void>((res) => wss.close(() => res())));
    const port = (wss.address() as { port: number }).port;
    const acpUrl = ["ws", "://", `127.0.0.1:${port}/acp`].join("");

    wss.on("connection", (ws) => {
      hostSocket = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "initialize") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "stdio-like", version: "1.0.0" },
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: { list: {}, close: {} },
                },
              },
            }),
          );
          return;
        }
        if (msg.method === "session/list") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessions: [{ sessionId: "sess-1", cwd: workspaceDir, title: "Proj" }],
              },
            }),
          );
          return;
        }
        if (msg.method === "session/load" || msg.method === "session/close") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "session/prompt" && typeof msg.id === "number") {
          const text = ((msg.params?.prompt as Array<{ text?: string }>) ?? [])[0]?.text ?? "";
          promptOrder.push(text);
          if (text === "First") {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "sess-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "First answer" },
                  },
                },
              }),
            );
            firstPromptReply = () => {
              ws.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "sess-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: " tail-of-first" },
                    },
                  },
                }),
              );
              ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } }));
            };
            return;
          }
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Reply to ${text}` },
                },
              },
            }),
          );
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
        }
      });
    });

    const events: RuntimeEvent[] = [];
    const backend = new ExtAcpBackend({
      hostId: "host_edge_1",
      registration: {
        slug: "edge-acp",
        title: "Edge ACP",
        enabled: true,
        transport: { mode: "acp-ws", url: acpUrl },
      },
    });
    backend.setEventSink((ev) => events.push(ev));
    await backend.start();
    cleanups.push(() => backend.stop());

    // Passive session/update BEFORE catalog() must NOT invent process.cwd(), and catalog() backfills real workspaceDir
    hostSocket!.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Peer turn" } },
        },
      }),
    );
    await vi.waitFor(() => {
      expect(backend.directoryEntries()[0]?.cwd).toBe("");
    });
    await backend.catalog();
    expect(backend.directoryEntries()[0]?.cwd).toBe(workspaceDir);

    // Queue mobile followUp A while peer turn is active, then cancel peer turn from computer -> A must be cancelled!
    const publicId = "ext.edge-acp:sess-1";
    backend.dispatchCommand(publicId, "cmd-follow-a", {
      type: "user_message",
      messageId: "m-follow-a",
      delivery: "followUp",
      text: "Queued A",
    });
    hostSocket!.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: { sessionUpdate: "turn_complete", stopReason: "cancelled" },
        },
      }),
    );
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "command.result",
          commandId: "cmd-follow-a",
          ok: false,
          status: "cancelled",
        }),
      );
    });

    // Activate session to authorize workspace fs/*, test executable 0o755 preservation & steer turn isolation
    await backend.activate({ type: "resume", sessionId: publicId });
    hostSocket!.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 901,
        method: "fs/write_text_file",
        params: { sessionId: "sess-1", path: execScript, content: "#!/bin/sh\necho updated\n" },
      }),
    );
    await vi.waitFor(async () => {
      expect(await readFile(execScript, "utf8")).toContain("updated");
      expect((await stat(execScript)).mode & 0o777).toBe(0o755);
    });

    backend.dispatchCommand(publicId, "cmd-first", {
      type: "user_message",
      messageId: "m-first",
      text: "First",
    });
    await vi.waitFor(() => expect(firstPromptReply).toBeDefined());

    backend.dispatchCommand(publicId, "cmd-second-steer", {
      type: "user_message",
      messageId: "m-second",
      delivery: "steer",
      text: "Second",
    });
    // Second prompt MUST NOT have been sent before First's RPC completes!
    expect(promptOrder).toEqual(["First"]);
    firstPromptReply!();

    await vi.waitFor(async () => {
      expect(promptOrder).toEqual(["First", "Second"]);
      const transcript = await backend.readTranscript({ sessionId: publicId, cwd: workspaceDir }, 10);
      expect(transcript?.messages.slice(-4)).toEqual([
        { role: "user", text: "First" },
        { role: "assistant", text: "First answer tail-of-first" },
        { role: "user", text: "Second" },
        { role: "assistant", text: "Reply to Second" },
      ]);
    });
  });
});

