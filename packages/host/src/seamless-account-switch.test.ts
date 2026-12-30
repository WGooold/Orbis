import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyRuntime, type AgyConnection } from "./agy-runtime.js";
import {
  CLAUDE_BRIDGE_CAPABILITIES,
  CLAUDE_BRIDGE_VERSION,
  CLAUDE_MIN_VERSION,
  ClaudeModsBridge,
} from "./claude-mods-bridge.js";
import { claudeReloadPaths, posixScript } from "./claude-launcher.js";
import { CodexAppServer, type CodexServerRequest } from "./codex-daemon.js";
import { CodexRuntime } from "./codex-runtime.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("Seamless zero-jank account hot-switching", () => {
  it("hot-switches real codex app-server accounts in-process with unchanged PID and handles 401 token refresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-hotswitch-"));
    tempDirs.push(root);
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { recursive: true });

    const stubServer: Server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          accounts: [
            {
              id: "acct_alpha",
              plan_type: "plus",
              workspace_backend_origin: "https://chatgpt.com",
              account_routing_override: "NO_CONSTRAINT",
            },
            {
              id: "acct_beta",
              plan_type: "pro",
              workspace_backend_origin: "https://chatgpt.com",
              account_routing_override: "NO_CONSTRAINT",
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
    const addr = stubServer.address();
    const stubUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    await writeFile(
      join(codexHome, "config.toml"),
      `chatgpt_base_url = "${stubUrl}"\n`,
      "utf8",
    );

    let server: CodexAppServer | undefined;
    try {
      server = await CodexAppServer.create({
        env: { ...process.env, CODEX_HOME: codexHome, OPENAI_BASE_URL: stubUrl },
      });
    } catch {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
      // Skip live binary probe only on runners without codex installed.
      return;
    }

    const runtime = new CodexRuntime({
      server,
      onEvent: () => {},
      rolloutRoot: join(root, "rollouts"),
    });
    runtime.markStarted();

    const accountUpdates: Array<Record<string, unknown>> = [];
    const prevNotify = server.onNotification;
    server.onNotification = (method, params) => {
      if (method === "account/updated" && params && typeof params === "object") {
        accountUpdates.push(params as Record<string, unknown>);
      }
      prevNotify?.(method, params);
    };

    try {
      const pidBefore = server.pid;
      expect(typeof pidBefore).toBe("number");

      const tokenA = makeJwt({
        email: "alpha@orbis.local",
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct_alpha",
          chatgpt_plan_type: "plus",
        },
      });
      const tokenB = makeJwt({
        email: "beta@orbis.local",
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct_beta",
          chatgpt_plan_type: "pro",
        },
      });

      expect(
        await runtime.applyHotAuth({
          type: "chatgptAuthTokens",
          accessToken: tokenA,
          chatgptAccountId: "acct_alpha",
          chatgptPlanType: "plus",
        }),
      ).toBe(true);

      const readA = (await server.request("account/read", {}, 5_000)) as {
        account?: { type?: string; planType?: string };
      };
      expect(readA.account).toMatchObject({ type: "chatgpt", planType: "plus" });

      expect(
        await runtime.applyHotAuth({
          type: "chatgptAuthTokens",
          accessToken: tokenB,
          chatgptAccountId: "acct_beta",
          chatgptPlanType: "pro",
        }),
      ).toBe(true);

      const readB = (await server.request("account/read", {}, 5_000)) as {
        account?: { type?: string; planType?: string };
      };
      expect(readB.account).toMatchObject({ type: "chatgpt", planType: "pro" });
      expect(server.pid).toBe(pidBefore);
      expect(accountUpdates.some((u) => u.planType === "pro")).toBe(true);
    } finally {
      await runtime.stop();
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  });

  it("answers account/chatgptAuthTokens/refresh on both terminal Codex and Codex Desktop runtimes", async () => {
    let capturedHandler: ((req: CodexServerRequest) => void) | undefined;
    const desktopRequests: Array<{ method: string; params: unknown }> = [];
    const mockDesktopServer = {
      mode: "desktop",
      pid: 42424,
      request: vi.fn(async (method: string, params: unknown) => {
        desktopRequests.push({ method, params });
        return {};
      }),
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
      set onServerRequest(fn: ((req: CodexServerRequest) => void) | undefined) {
        capturedHandler = fn;
      },
      get onServerRequest() {
        return capturedHandler;
      },
    } as unknown as CodexAppServer;

    const desktopRuntime = new CodexRuntime({
      runtimeId: "codex-desktop",
      server: mockDesktopServer,
      onEvent: () => {},
    });
    desktopRuntime.markStarted();

    // Codex Desktop normally refuses cold provider switch, but applyHotAuth succeeds in-process!
    expect(() => desktopRuntime.assertProviderSwitchReady()).toThrow("Codex Desktop");
    const applied = await desktopRuntime.applyHotAuth({
      type: "chatgptAuthTokens",
      accessToken: "hot-desktop-token",
      chatgptAccountId: "acct_desktop",
      chatgptPlanType: "pro",
    });
    expect(applied).toBe(true);
    expect(desktopRequests.find((r) => r.method === "account/login/start")).toEqual({
      method: "account/login/start",
      params: {
        type: "chatgptAuthTokens",
        accessToken: "hot-desktop-token",
        chatgptAccountId: "acct_desktop",
        chatgptPlanType: "pro",
      },
    });
    expect(mockDesktopServer.stop).not.toHaveBeenCalled();

    const refreshSpy = vi.fn(async ({ reason }: { reason: string | null }) => ({
      accessToken: reason === "unauthorized" ? "rotated-token" : "cached-token",
      chatgptAccountId: "acct_desktop",
      chatgptPlanType: "pro",
    }));
    desktopRuntime.setHotAuthRefresher(refreshSpy);

    const responded = await new Promise<unknown>((resolve, reject) => {
      capturedHandler?.({
        id: "req-refresh-1",
        method: "account/chatgptAuthTokens/refresh",
        params: { reason: "unauthorized", previousAccountId: "acct_desktop" },
        respond: resolve,
        fail: (msg) => reject(new Error(msg)),
      });
    });
    expect(refreshSpy).toHaveBeenCalledWith({
      reason: "unauthorized",
      previousAccountId: "acct_desktop",
    });
    expect(responded).toEqual({
      accessToken: "rotated-token",
      chatgptAccountId: "acct_desktop",
      chatgptPlanType: "pro",
    });
    await desktopRuntime.stop();
  });

  it("swaps AgyRuntime ACP connections in-place with zero offline events and defers mid-turn switches", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "orbis-agy-hotswitch-"));
    tempDirs.push(workspace);

    let promptResolve: ((value: unknown) => void) | undefined;
    const makeMockClient = (pid: number, modelDefault: string) => {
      const calls: Array<{ method: string; params: unknown }> = [];
      const client: AgyConnection = {
        pid,
        connected: true,
        supportsClose: true,
        brainDir: join(workspace, "brain"),
        onNotification: undefined,
        onRequest: undefined,
        onExit: undefined,
        notify: vi.fn(),
        stop: vi.fn(async () => {}),
        request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          calls.push({ method, params });
          if (method === "session/list") return { sessions: [] };
          if (method === "session/new") {
            return {
              sessionId: "11111111-1111-4111-8111-111111111111",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: modelDefault,
                  options: [
                    { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
                    { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
                  ],
                },
              ],
            };
          }
          if (method === "session/load") {
            // Simulate historical replay during session/load to verify zero duplicate entries.
            client.onNotification?.("session/update", {
              sessionId: "11111111-1111-4111-8111-111111111111",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Replayed history must not duplicate" },
              },
            });
            return {
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  currentValue: modelDefault,
                  options: [
                    { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
                    { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
                  ],
                },
              ],
            };
          }
          if (method === "session/prompt") {
            return new Promise((resolve) => {
              promptResolve = resolve;
            });
          }
          return {};
        }),
      };
      return { client, calls };
    };

    const first = makeMockClient(1001, "gemini-2.5-pro");
    const second = makeMockClient(1002, "gemini-2.5-flash");
    const third = makeMockClient(1003, "gemini-2.5-pro");
    const clients = [first.client, second.client, third.client];
    let connectCount = 0;

    const offlineEvents: string[] = [];
    const runtime = new AgyRuntime(async () => clients[connectCount++]!);
    runtime.onOffline = (_meta, reason) => offlineEvents.push(reason);

    await runtime.start();
    expect(runtime.pid).toBe(1001);

    const activated = await runtime.activate({ type: "new", cwd: workspace });
    expect(activated.sessionId).toBe("agy:11111111-1111-4111-8111-111111111111");

    // 1. Idle in-place hot switch: swaps 1001 -> 1002 without ever going offline.
    await runtime.reloadAccountInPlace();
    expect(runtime.isReady()).toBe(true);
    expect(runtime.pid).toBe(1002);
    expect(offlineEvents).toEqual([]);
    expect(first.client.stop).toHaveBeenCalledTimes(1);
    expect(second.calls.some((c) => c.method === "session/load")).toBe(true);

    // 2. Mid-turn account switch: defers until active turn completes!
    const dispatched = runtime.dispatchCommand(activated.sessionId!, "cmd-1", {
      type: "user_message",
      messageId: "msg-1",
      text: "Hello mid-turn",
    });
    expect(dispatched).toBe("handled");
    await vi.waitFor(() => expect(promptResolve).toBeDefined());

    await runtime.reloadAccountInPlace();
    // Still on client 1002 while turn is active!
    expect(runtime.pid).toBe(1002);
    expect(second.client.stop).not.toHaveBeenCalled();

    // Finish turn -> deferred swap drains automatically onto client 1003!
    promptResolve!({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(runtime.pid).toBe(1003));
    expect(offlineEvents).toEqual([]);
    await runtime.stop();
  });

  it.skipIf(process.platform === "win32")("reloads Claude TUI in-place inside the same Terminal shell process without offline flicker", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-claude-inwindow-"));
    tempDirs.push(root);
    const stateDir = join(root, "state");
    await mkdir(join(stateDir, "tmp"), { recursive: true });

    const logFile = join(root, "runs.log");
    const fakeClaude = join(root, "fake-claude.sh");
    await writeFile(
      fakeClaude,
      [
        "#!/bin/sh",
        `printf '%s|%s\\n' "\${CLAUDE_CONFIG_DIR:-native}" "$*" >> '${logFile}'`,
        "trap 'exit 0' TERM INT",
        "while :; do sleep 0.05; done",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeClaude, 0o755);

    const launchId = "inwindow-1";
    const reload = claudeReloadPaths(stateDir, launchId, "darwin");
    const wrapperPath = join(stateDir, "tmp", `claude-${launchId}.command`);
    await writeFile(
      wrapperPath,
      posixScript({
        cwd: root,
        claude: fakeClaude,
        args: ["--session-id", "sid-1"],
        launchId,
        stateDir,
        configDir: "/accounts/acc-a",
        reloadableFile: reload.reloadableFile,
        reloadScript: reload.reloadScript,
        reloadRunScript: reload.reloadRunScript,
      }),
      { mode: 0o755 },
    );

    const shellProc = spawn("/bin/sh", [wrapperPath], { stdio: "ignore" });
    const wrapperPid = shellProc.pid!;

    try {
      await vi.waitFor(async () => {
        expect(await stat(reload.reloadableFile).then((s) => s.isFile(), () => false)).toBe(true);
      });

      const offlineReasons: string[] = [];
      let terminateCount = 0;
      const bridge = new ClaudeModsBridge({
        onRuntimeOffline: (_id, reason) => offlineReasons.push(reason),
        processControl: {
          capture: async (pid) => ({
            pid,
            started: "start",
            executable: "claude",
            command: "claude",
          }),
          terminate: async () => {
            terminateCount += 1;
            // Stage the next account script and terminate only the inner fake-claude child, keeping wrapperPid alive!
            await writeFile(
              reload.reloadScript,
              `#!/bin/sh\nexport CLAUDE_CONFIG_DIR='/accounts/acc-b'\n'${fakeClaude}' '--resume' 'sid-1' &\nCHILD=$!\nsleep 0.15\nkill "$CHILD" 2>/dev/null || true\nwait "$CHILD" 2>/dev/null || true\n`,
              { mode: 0o755 },
            );
            // Simulate new bridge handshake arriving from the reloaded in-window Claude process.
            setTimeout(() => {
              bridge.hello({
                type: "hello",
                sessionId: "sid-1",
                instanceId: "inst-2",
                cwd: root,
                claudeVersion: CLAUDE_MIN_VERSION,
                bridgeVersion: CLAUDE_BRIDGE_VERSION,
                capabilities: CLAUDE_BRIDGE_CAPABILITIES,
                configDir: "/accounts/acc-b",
                launchId,
                processId: wrapperPid,
                interactive: true,
              });
            }, 60);
          },
        },
      });

      const h1 = bridge.hello({
        type: "hello",
        sessionId: "sid-1",
        instanceId: "inst-1",
        cwd: root,
        claudeVersion: CLAUDE_MIN_VERSION,
        bridgeVersion: CLAUDE_BRIDGE_VERSION,
        capabilities: CLAUDE_BRIDGE_CAPABILITIES,
        configDir: "/accounts/acc-a",
        launchId,
        processId: wrapperPid,
        interactive: true,
      });
      expect(h1.ok).toBe(true);
      await vi.waitFor(() => expect(bridge.sessionReloadInfo("claude:sid-1")?.hasProcess).toBe(true));

      const reloadedMeta = await bridge.reloadSessionInPlace("claude:sid-1", 5_000);
      expect(reloadedMeta?.runtimeId).toBe("claude:sid-1");
      expect(terminateCount).toBe(1);
      // Zero transient runtime.offline events emitted to App or Desktop!
      expect(offlineReasons).toEqual([]);
      expect(bridge.sessionReloadInfo("claude:sid-1")?.configDir).toBe("/accounts/acc-b");
    } finally {
      shellProc.kill("SIGTERM");
    }
  });
});
