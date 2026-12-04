import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const installation = vi.hoisted(() => ({ run: vi.fn() }));
const web = vi.hoisted(() => ({ restart: vi.fn(), ensure: vi.fn(), connect: vi.fn(), apply: vi.fn(), stop: vi.fn(), busy: vi.fn() }));
vi.mock("./agent-installation.js", async original => ({
  ...await original<typeof import("./agent-installation.js")>(),
  installAgentPackage: installation.run,
}));
vi.mock("./dsh-web-service.js", async original => ({
  ...await original<typeof import("./dsh-web-service.js")>(),
  restartDshWebServiceAfterUpdate: web.restart,
  ensureDshWebService: web.ensure,
  isDshWebServiceBusy: web.busy,
}));
vi.mock("./dsh-web-client.js", () => ({ DshWebClient: { connect: web.connect } }));
vi.mock("./dsh-web-provider.js", async original => ({
  ...await original<typeof import("./dsh-web-provider.js")>(),
  applyDshWebProvider: web.apply,
}));
vi.mock("./login-shell-env.js", async original => ({
  ...await original<typeof import("./login-shell-env.js")>(),
  adoptLoginShellEnvironment: vi.fn().mockResolvedValue(false),
  adoptWindowsEnvironment: vi.fn().mockResolvedValue(false),
}));

import { agentTaskInventory, hasActiveAgentTasks } from "./agent-tasks.js";
import { AgentEnablementStore } from "./agent-enablement.js";
import { agentEntries, agentPackages } from "./agent-installation.js";
import { CodexAppServer } from "./codex-daemon.js";
import { CodexRuntime } from "./codex-runtime.js";
import { DesktopRuntime, type DesktopEvent } from "./desktop-runtime.js";
import { DshRuntime } from "./dsh-runtime.js";
import { DshWebRuntime } from "./dsh-web-runtime.js";
import type { DshWebConnection } from "./dsh-web-client.js";
import { HostService } from "./host-service.js";
import * as claudeUpdate from "./claude-update.js";
import * as claudeDiscovery from "./claude-integration-install.js";
import * as claudeVersion from "./claude-version.js";

const roots: string[] = [];

beforeEach(() => {
  installation.run.mockReset();
  web.restart.mockReset().mockResolvedValue(false);
  web.ensure.mockReset().mockResolvedValue({ url: "http://127.0.0.1:3080/?token=test-updated-service-token" });
  web.connect.mockReset().mockResolvedValue({ stop: web.stop });
  web.apply.mockReset().mockResolvedValue(undefined);
  web.busy.mockReset().mockResolvedValue(false);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true, maxRetries: 3 })));
});

describe("non-blocking live Agent updates and background task preservation", () => {
  it("identifies running or unconfirmed background subagents and commands in AgentTaskInventory", () => {
    expect(hasActiveAgentTasks(undefined)).toBe(false);
    const finished = agentTaskInventory([
      { id: "sub-1", kind: "subagent", status: "completed", title: "Done" },
      { id: "cmd-1", kind: "command", status: "killed", title: "Killed" },
      { id: "sub-2", kind: "subagent", status: "idle", title: "Idle" },
    ]);
    expect(hasActiveAgentTasks(finished)).toBe(false);
    expect(hasActiveAgentTasks(agentTaskInventory([
      ...finished.items,
      { id: "sub-3", kind: "subagent", status: "running", title: "Researching" },
    ]))).toBe(true);
    expect(hasActiveAgentTasks(agentTaskInventory([
      { id: "cmd-2", kind: "command", status: "unknown", title: "Unconfirmed shell" },
    ]))).toBe(true);
    expect(hasActiveAgentTasks(agentTaskInventory([], "ready", true))).toBe(true);
  });

  it("checks CodexRuntime.isIdleForReload across desktop mode, active turns, and background subagents", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-idle-"));
    roots.push(root);
    const makeServer = (mode: "owned" | "desktop") => ({
      mode,
      stop: vi.fn(async () => {}),
      notify: vi.fn(),
      request: vi.fn(async (method: string, params?: { threadId?: string }) => {
        if (method === "model/list") return { data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] };
        if (method === "skills/list" || method === "mcpServerStatus/list" || method === "thread/list") return { data: [] };
        if (method === "thread/start") return { thread: { id: "thread-1", cwd: root, turns: [] } };
        if (method === "thread/turns/list") return { data: [] };
        if (method === "turn/start") return { turn: { id: "turn-1", status: "inProgress" } };
        return { thread: { id: params?.threadId ?? "thread-1", cwd: root } };
      }),
    }) as unknown as CodexAppServer & { onNotification?: (method: string, params: unknown) => void };

    const desktopRuntime = new CodexRuntime({ server: makeServer("desktop"), rolloutRoot: root, sourceCoalesceMs: 0, onEvent: () => {} });
    expect(desktopRuntime.isIdleForReload()).toBe(false);
    await desktopRuntime.stop();

    const ownedServer = makeServer("owned");
    const runtime = new CodexRuntime({ server: ownedServer, rolloutRoot: root, sourceCoalesceMs: 0, onEvent: () => {} });
    runtime.markStarted();
    expect(runtime.isIdleForReload()).toBe(true);

    await runtime.activate({ type: "new", cwd: root });
    expect(runtime.isIdleForReload()).toBe(true);

    ownedServer.onNotification?.("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    expect(runtime.isIdleForReload()).toBe(false);

    ownedServer.onNotification?.("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    expect(runtime.isIdleForReload()).toBe(true);
    await runtime.stop();
  });

  it("detects running browser sessions in DshWebRuntime.hasActiveWork", async () => {
    let items: Record<string, unknown>[] = [];
    const client: DshWebConnection = {
      onEvent: undefined,
      onExit: undefined,
      onReconnect: undefined,
      request: vi.fn(async (method: string) => (method === "session/list" ? { items } : {})) as DshWebConnection["request"],
      subscribe: () => () => {},
      respondEvent: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    const webRuntime = new DshWebRuntime(client);
    expect(await webRuntime.hasActiveWork()).toBe(false);
    items = [{ sessionId: "s-1", cwd: "/work", running: true }];
    expect(await webRuntime.hasActiveWork()).toBe(true);
    items = [{ sessionId: "s-1", cwd: "/work", running: false }];
    expect(await webRuntime.hasActiveWork()).toBe(false);
    await webRuntime.stop();
  });

  it("updates Pi, Claude, Codex, and DeepSeek while Host stays online, deferring busy backends until idle", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-live-agent-update-"));
    roots.push(root);
    const prefix = join(root, "npm");
    vi.stubEnv("ORBIS_AGENT_INSTALL_ROOT", join(root, "agents"));
    vi.stubEnv("PATH", prefix);
    vi.stubEnv("APPDATA", join(root, "appdata"));
    for (const kind of ["pi", "codex", "dsh"] as const) {
      vi.stubEnv(`ORBIS_${kind.toUpperCase()}_ENTRY`, "");
      const packageRoot = join(prefix, "node_modules", agentPackages[kind]);
      const entry = join(packageRoot, agentEntries[kind]);
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: agentPackages[kind], version: "1.0.0" }));
      await writeFile(entry, 'console.log("1.0.0")');
    }
    await new AgentEnablementStore(join(root, "state"), async () => ({
      pi: true, codex: true, dsh: true, claude: true, hermes: true,
    })).read();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response('{"latest":"2.0.0"}')));
    vi.spyOn(claudeDiscovery, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    vi.spyOn(claudeVersion, "readClaudeVersion").mockResolvedValue("2.1.322");
    vi.spyOn(claudeUpdate, "fetchClaudeLatestVersion").mockResolvedValue("2.1.325");
    vi.spyOn(claudeUpdate, "updateClaudeCode").mockResolvedValue({ entry: "/fixture/claude", version: "2.1.325" });

    let codexIdle = false;
    const codexStops: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(CodexAppServer, "create").mockImplementation(async () => {
      const stop = vi.fn(async () => {});
      codexStops.push(stop);
      return {
        mode: "owned",
        pid: 4000 + codexStops.length,
        stop,
        notify: vi.fn(),
        request: vi.fn(async (method: string) => {
          if (method === "model/list") return { data: [{ id: "gpt-5.5", displayName: "GPT-5.5", isDefault: true }] };
          return { data: [] };
        }),
      } as unknown as CodexAppServer;
    });
    vi.spyOn(CodexRuntime.prototype, "isIdleForReload").mockImplementation(() => codexIdle);

    let dshBusy = true;
    const dshStop = vi.fn(async () => {});
    const fakeDsh = {
      kind: "dsh",
      isReady: () => true,
      hasActiveWork: vi.fn(async () => dshBusy),
      stop: dshStop,
      directoryEntries: () => [],
    } as unknown as DshRuntime;

    const serviceStop = vi.fn(async () => {});
    const attachedCodex: CodexRuntime[] = [];
    const detachedCodex: CodexRuntime[] = [];
    const detachedDsh: DshRuntime[] = [];
    const refreshedKinds: string[] = [];
    let serviceOptions!: Parameters<typeof HostService.create>[0];
    const fakeService = {
      devices: [{ deviceId: "phone-1", name: "iPhone", revoked: false }],
      localRuntimes: [{ runtimeId: "pi-running-bg-1" }],
      lanEndpoints: [], kimiCodeConnectionState: "disconnected", kimiCodeDesktopConnectionState: "disconnected", openClawConnectionState: { phase: "disconnected" }, readHostState: () => ({ domains: [] }), runningAgentSessions: () => [{ runtimeId: "agy-running-bg-1" }],
      activePathOf: () => "relay" as const,
      refreshRunningAgentSessions: vi.fn(),
      attachCodexRuntime: vi.fn((rt: CodexRuntime) => { rt.markStarted(); attachedCodex.push(rt); }),
      detachCodexRuntime: vi.fn((rt: CodexRuntime) => { detachedCodex.push(rt); }),
      detachDshRuntime: vi.fn((rt: DshRuntime) => { detachedDsh.push(rt); }),
      prepareDshRuntime: vi.fn(async () => serviceOptions.ensureDshRuntime?.()),
      refreshLocalAgentAvailability: vi.fn(async (kind: "pi" | "codex" | "dsh" | "claude" | "hermes") => {
        refreshedKinds.push(kind);
        const lease = { isCurrent: () => true, signal: new AbortController().signal };
        if (kind === "codex") await serviceOptions.prepareManagedCodex?.("codex", lease);
        if (kind === "dsh") await serviceOptions.prepareManagedDsh?.("dsh", lease);
      }),
      start: vi.fn(async () => {
        serviceOptions.onStateChange?.("connected");
        const lease = { isCurrent: () => true, signal: new AbortController().signal };
        await serviceOptions.prepareManagedCodex?.("codex", lease);
        await serviceOptions.prepareManagedDsh?.("dsh", lease);
      }),
      stop: serviceStop,
    } as unknown as HostService;
    vi.spyOn(HostService, "create").mockImplementation(async options => {
      serviceOptions = options;
      return fakeService;
    });
    vi.spyOn(DshRuntime, "create").mockResolvedValue(fakeDsh);

    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), {
      pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh"),
    });
    try {
      await runtime.detect({}, true);
      await runtime.start({
        relayUrl: "ws://127.0.0.1:9999",
        credential: "orbis_host_" + "A".repeat(43),
        lanPort: 0,
        codexEnabled: true,
        dshEnabled: true,
        piIntegrationEnabled: false,
        claudeIntegrationEnabled: false,
      });
      await vi.waitFor(() => expect(attachedCodex).toHaveLength(1));
      await vi.waitFor(() => expect(DshRuntime.create).toHaveBeenCalledOnce());

      installation.run.mockImplementation(async (kind: "pi" | "codex" | "dsh") => ({
        entry: join(prefix, "node_modules", agentPackages[kind], agentEntries[kind]),
        version: "2.0.0",
      }));
      web.restart.mockResolvedValue(true);

      await expect(runtime.updateAgent("pi")).resolves.toEqual({
        entry: join(prefix, "node_modules", agentPackages.pi, agentEntries.pi),
        version: "2.0.0",
      });
      await expect(runtime.updateAgent("claude")).resolves.toEqual({
        entry: "/fixture/claude",
        version: "2.1.325",
      });
      expect(serviceStop).not.toHaveBeenCalled();
      expect(events.some(event => event.event === "state" && event.state === "stopped")).toBe(false);
      expect(refreshedKinds).toEqual(["pi", "claude"]);

      const codexResult = await runtime.updateAgent("codex");
      expect(codexResult).toEqual({
        entry: join(prefix, "node_modules", agentPackages.codex, agentEntries.codex),
        version: "2.0.0",
        deferredRestart: true,
      });
      expect(codexStops[0]).not.toHaveBeenCalled();
      expect(detachedCodex).toHaveLength(0);

      const dshResult = await runtime.updateAgent("dsh");
      expect(dshResult).toEqual({
        entry: join(prefix, "node_modules", agentPackages.dsh, agentEntries.dsh),
        version: "2.0.0",
        deferredRestart: true,
      });
      expect(web.restart).not.toHaveBeenCalled();
      expect(dshStop).not.toHaveBeenCalled();
      expect(serviceStop).not.toHaveBeenCalled();

      codexIdle = true;
      dshBusy = false;
      runtime.status();
      await vi.waitFor(() => expect(codexStops[0]).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(attachedCodex).toHaveLength(2));
      await vi.waitFor(() => expect(web.restart).toHaveBeenCalledOnce());
      expect(detachedDsh).toHaveLength(1);
      expect(serviceStop).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });
});
