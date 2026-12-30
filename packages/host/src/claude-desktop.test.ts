import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLaunchRevoked, ClaudeBackend } from "./agent-backend.js";
import { ClaudeSessionCatalog } from "./claude-catalog.js";
import { WindowsClaudeDesktopLauncher } from "./claude-desktop.js";
import { ClaudeHookBridge } from "./claude-hook-bridge.js";
import { CLAUDE_BRIDGE_CAPABILITIES, CLAUDE_BRIDGE_VERSION, ClaudeModsBridge } from "./claude-mods-bridge.js";
import { ClaudeStartupBlocked } from "./claude-startup.js";
import { HostLoopbackServer } from "./loopback-server.js";

async function json(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value) + "\n");
}

async function fixture(home: string) {
  const config = join(home, ".claude");
  const cwd = join(home, "test project", "示例");
  const profile = join(home, "AppData", "Local", "Claude-3p", "claude-code-sessions", randomUUID(), randomUUID());
  const project = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
  const alias = join(home, "AppData", "Local", "Microsoft", "WindowsApps", "claude-desktop.exe");
  const pidFile = join(config, "sessions", process.pid + ".json");
  const preferences = join(home, ".claude.json");
  const id = randomUUID();
  const launchId = randomUUID();
  const transcript = join(project, id + ".jsonl");
  for (const dir of [cwd, project, profile, dirname(alias)]) await mkdir(dir, { recursive: true });
  await writeFile(alias, "");
  await json(preferences, { projects: { [cwd]: { hasTrustDialogAccepted: true } } });
  const mods = new ClaudeModsBridge();
  const hooks = new ClaudeHookBridge();
  const openUri = vi.fn<(uri: string) => Promise<void>>(async () => {});
  const prepare = vi.fn(async () => {});
  const state = { enabled: true };
  const launcher = new WindowsClaudeDesktopLauncher({ home, prepare, openUri, enabled: () => state.enabled });
  const backend = new ClaudeBackend({ bridge: hooks, catalog: new ClaudeSessionCatalog(), configDirs: () => [config],
    modsBridge: mods, runtimeIds: () => mods.runtimeIds(), desktopLauncher: launcher, launchTimeoutMs: 1500 });
  const hello = { type: "hello", interactive: true, instanceId: randomUUID(), sessionId: id, cwd,
    bridgeVersion: CLAUDE_BRIDGE_VERSION, claudeVersion: "2.1.358", capabilities: CLAUDE_BRIDGE_CAPABILITIES };
  const record = (nativeId: string) => ({ sessionId: nativeId, cliSessionId: id, cwd, recordKind: "ccd" });
  const registration = (nativeId: string) => ({ sessionId: id, pid: process.pid, kind: "interactive", cwd,
    version: hello.claudeVersion, hostSessionId: nativeId, entrypoint: "claude-desktop-3p" });
  const register = async (nativeId: string) => {
    await json(join(profile, nativeId + ".json"), record(nativeId));
    await json(pidFile, registration(nativeId));
  };
  const history = async (nativeId: string) => {
    await json(transcript, { type: "user", uuid: randomUUID(), cwd, sessionId: id, message: { role: "user", content: "fixture" } });
    await json(join(profile, nativeId + ".json"), record(nativeId));
  };
  const request = { cwd, launchId, sessionId: id };
  return { cwd, profile, config, project, pidFile, preferences, id, launchId, transcript, mods, hooks, openUri,
    prepare, state, launcher, backend, hello, record, registration, register, history, request };
}

describe("CLAUDE-DESKTOP-01 • Windows local Code (synthetic profile and URI opener)", () => {
  let home: string;
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    home = await realpath(await mkdtemp(join(tmpdir(), "orbis-desktop-")));
    f = await fixture(home);
  });
  afterEach(async () => {
    f.mods.close();
    f.hooks.close();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it("binds the preallocated identity through the authenticated Host, then sends and stops on the same bridge", async () => {
    const { backend, cwd, id, launchId, launcher, mods, openUri, hello, register, transcript } = f;
    const server = new HostLoopbackServer({ stateDir: home, hostId: "test",
      onClaudeDesktopHello: (input, signal) => launcher.hello(input, mods, () => !signal.aborted) });
    try {
      const descriptor = await server.start();
      const post = (input: unknown, token = descriptor.token) => fetch(
        descriptor.url.replace("ws:", "http:") + "/v1/claude/mods/desktop/hello",
        { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(input) });
      expect((await post({ type: "probe" }, "wrong")).status).toBe(401);
      expect(await (await post({ type: "probe" })).json()).toEqual({ ok: true, desktop: true });
      expect((await post(hello)).status).toBe(409);
      openUri.mockImplementation(async () => {
        await register("local_" + id);
        await post(hello);
      });
      const activation = await backend.activate({ type: "new", cwd }, {
        deviceId: "phone", expectedSessionId: id, launchId, configuration: { permissions: {} }, spawnMode: "tui", legacyCodexSpawn: false,
      });
      expect(activation).toEqual({ sessionId: id, spawnMode: "tui" });
      expect(openUri.mock.calls).toEqual([["claude://resume?session=" + id]]);
      const rows = (await readFile(transcript, "utf8")).trim().split("\n").map(row => JSON.parse(row));
      expect(rows.map(row => row.type)).toEqual(["system", "custom-title"]);
      expect(rows.every(row => row.cwd === cwd && row.sessionId === id)).toBe(true);
      const runtimeId = "claude:" + id;
      expect(backend.findLaunch(launchId, id)?.runtimeId).toBe(runtimeId);
      expect(backend.findLaunch(launchId, randomUUID())).toBeUndefined();
      expect(mods.processIdentities().size).toBe(0);
      const generation = mods.generationOf(runtimeId)!;
      expect(backend.dispatchCommand(runtimeId, "msg", { type: "user_message", text: "fixture" })).toBe("handled");
      expect(mods.poll(runtimeId, generation)).toMatchObject({ ok: true, commands: [{ commandId: "msg" }] });
      expect(mods.receiveEvent(runtimeId, generation, { type: "command.result", commandId: "msg", ok: true })).toBe("accepted");
      expect(mods.receiveEvent(runtimeId, generation, { type: "turn.start", turnId: "one" })).toBe("accepted");
      expect(backend.dispatchCommand(runtimeId, "cancel", { type: "stop" })).toBe("handled");
      expect(mods.poll(runtimeId, generation)).toMatchObject({ commands: [{ command: { type: "stop" } }] });
    } finally { await server.stop(); }
  });

  it("continues a different native Desktop ID without changing or duplicating the old transcript", async () => {
    const { history, transcript, id, backend, openUri, register, launcher, hello, mods, project } = f;
    const nativeId = "local_" + randomUUID();
    await history(nativeId);
    const original = await readFile(transcript);
    openUri.mockImplementation(async () => {
      await register(nativeId);
      await launcher.hello(hello, mods, () => true);
    });
    const target = { type: "resume", sessionId: id } as const;
    expect(await backend.activate(target, { deviceId: "phone" })).toEqual({ sessionId: id, spawnMode: "tui" });
    await backend.activate(target, { deviceId: "phone" });
    expect(openUri.mock.calls).toEqual([["claude://code/continue?session=" + nativeId]]);
    expect(await readFile(transcript)).toEqual(original);
    expect(await readdir(project)).toEqual([id + ".jsonl"]);
  });

  it("keeps Host workers on the CLI and never uses it as a fallback for a blocked phone launch", async () => {
    const terminal = vi.fn(async () => { throw new ClaudeStartupBlocked("terminal only"); });
    const backend = new ClaudeBackend({ bridge: f.hooks, modsBridge: f.mods, runtimeIds: () => [],
      launcher: { unavailable: async () => undefined, launch: terminal,
        sessionConfiguration: async () => ({ binding: "terminal", defaults: {}, models: [], permissions: [] }) },
      desktopLauncher: f.launcher });
    expect((await backend.sessionConfiguration(f.cwd, "session-only")).binding).toBe("terminal");
    expect((await backend.sessionConfiguration(f.cwd)).binding).toBe("claude-desktop-local-v1");
    const target = { type: "new", cwd: f.cwd } as const;
    await expect(backend.activate(target, { deviceId: "host:bot" })).rejects.toThrow("terminal only");
    await expect(backend.activate(target)).rejects.toThrow("terminal only");
    f.state.enabled = false;
    await expect(backend.activate(target, { deviceId: "phone" })).rejects.toThrow(/启用/u);
    expect(terminal).toHaveBeenCalledTimes(2);
    expect(f.openUri).not.toHaveBeenCalled();
  });

  it("keeps the Desktop path separate on a default terminal Host", async () => {
    const terminal = vi.fn(() => ({ ok: false, error: "unexpected" }));
    const server = new HostLoopbackServer({ stateDir: home, hostId: "test", onClaudeModsHello: terminal });
    try {
      const descriptor = await server.start();
      const response = await fetch(descriptor.url.replace("ws:", "http:") + "/v1/claude/mods/desktop/hello",
        { method: "POST", headers: { authorization: "Bearer " + descriptor.token }, body: JSON.stringify({ type: "probe" }) });
      expect(response.status).toBe(503);
      expect(terminal).not.toHaveBeenCalled();
    } finally { await server.stop(); }
  });

  it("leaves trust and project data untouched when trust is absent, moved or revoked", async () => {
    const { cwd, preferences, openUri, project, request, launcher } = f;
    for (const grant of [{}, { hasTrustDialogAccepted: true, grantLeadsTo: home }]) {
      await json(preferences, { projects: { [cwd]: grant } });
      const before = await readFile(preferences);
      await expect(launcher.launch(request)).rejects.toThrow(ClaudeStartupBlocked);
      expect(await readFile(preferences)).toEqual(before);
    }
    await json(preferences, { projects: { [cwd]: { hasTrustDialogAccepted: true } } });
    await expect(launcher.launch({ ...request, requireCurrent() { throw new AgentLaunchRevoked(); } })).rejects.toThrow(AgentLaunchRevoked);
    expect(openUri).not.toHaveBeenCalled();
    expect(await readdir(project)).toEqual([]);
  });

  it("refuses ambiguous profiles, duplicate Desktop IDs and duplicate transcripts", async () => {
    const { config, profile, transcript, request, id, history, openUri, launcher, record } = f;
    const nativeId = "local_" + randomUUID();
    const resume = { ...request, resume: id };
    await expect(launcher.launch(resume)).rejects.toThrow(ClaudeStartupBlocked);
    await history(nativeId);
    const original = await readFile(transcript);
    const other = "local_" + randomUUID();
    const duplicate = join(profile, other + ".json");
    await json(duplicate, record(other));
    await expect(launcher.launch(resume)).rejects.toThrow(ClaudeStartupBlocked);
    await rm(duplicate);
    const copy = join(config, "projects", "copy", id + ".jsonl");
    await mkdir(dirname(copy), { recursive: true });
    await writeFile(copy, original);
    await expect(launcher.launch(resume)).rejects.toThrow(ClaudeStartupBlocked);
    await rm(copy);
    await mkdir(join(dirname(profile), randomUUID()));
    await expect(launcher.launch(resume)).rejects.toThrow(ClaudeStartupBlocked);
    expect(openUri).not.toHaveBeenCalled();
    expect(await readFile(transcript)).toEqual(original);
  });

  it("keeps the original launch token when a second resume arrives before the first hello", async () => {
    const { launcher, id, history, openUri, request, register, mods, hello } = f;
    const nativeId = "local_" + randomUUID();
    await history(nativeId);
    await launcher.launch({ ...request, resume: id });
    const other = randomUUID();
    await expect(launcher.launch({ ...request, resume: id, launchId: other })).rejects.toThrow(ClaudeStartupBlocked);
    expect(openUri).toHaveBeenCalledTimes(1);
    await register(nativeId);
    expect((await launcher.hello(hello, mods, () => true)).ok).toBe(true);
    expect(mods.findLaunch(request.launchId, id)?.sessionId).toBe(id);
    expect(mods.findLaunch(other, id)).toBeUndefined();
  });

  it("never opens archived, remote, cross-project or terminal-only history", async () => {
    const { profile, request, id, history, openUri, launcher, record } = f;
    const nativeId = "local_" + randomUUID();
    await history(nativeId);
    for (const change of [{ isArchived: true }, { sshConfig: {} }, { cwd: home }, { cliSessionId: randomUUID() }]) {
      await json(join(profile, nativeId + ".json"), { ...record(nativeId), ...change });
      await expect(launcher.launch({ ...request, resume: id })).rejects.toThrow(ClaudeStartupBlocked);
    }
    expect(openUri).not.toHaveBeenCalled();
  });

  it("requires a live matching local Desktop engine and rejects PID or launch overrides", async () => {
    const { launcher, pidFile, mods, register, registration, hello, state, profile, record } = f;
    const nativeId = "local_" + randomUUID();
    const connect = (extra = {}, current = true) => launcher.hello({ ...hello, ...extra }, mods, () => current);
    await register(nativeId);
    for (const change of [{ kind: "agent" }, { entrypoint: "cli" }, { version: "0.0.0" }, { pid: 1 },
      { hostSessionId: "local_" + randomUUID() }, { sessionId: randomUUID() }]) {
      await json(pidFile, { ...registration(nativeId), ...change });
      expect((await connect()).ok).toBe(false);
    }
    await register(nativeId);
    for (const extra of [{ processId: process.pid }, { launchId: randomUUID() }, { interactive: false }, { cwd: home }, { configDir: home }]) {
      expect((await connect(extra)).ok).toBe(false);
    }
    await json(join(profile, nativeId + ".json"), { ...record(nativeId), isHosted: true });
    expect((await connect()).ok).toBe(false);
    await register(nativeId);
    expect((await connect({}, false)).ok).toBe(false);
    state.enabled = false;
    expect((await connect()).ok).toBe(false);
    expect(mods.runtimeIds()).toEqual([]);
    state.enabled = true;
    expect((await connect()).ok).toBe(true);
    expect(mods.processIdentities().size).toBe(0);
    expect(f.openUri).not.toHaveBeenCalled();
  });

  it("does not overwrite a collision, switch profile or fall back to a terminal", async () => {
    const { launcher, transcript, request, openUri, state } = f;
    await writeFile(transcript, "existing");
    await expect(launcher.launch(request)).rejects.toThrow(ClaudeStartupBlocked);
    await expect(launcher.launch({ ...request, sessionId: "invalid?text=unexpected" })).rejects.toThrow(ClaudeStartupBlocked);
    await expect(launcher.launch({ ...request, spawnMode: "headless" })).rejects.toThrow(ClaudeStartupBlocked);
    await expect(launcher.launch({ ...request, setup: true })).rejects.toThrow(ClaudeStartupBlocked);
    await expect(launcher.launch({ ...request, configuration: { model: "another" } })).rejects.toThrow(ClaudeStartupBlocked);
    await expect(launcher.launch({ ...request, configuration: { permissions: { mode: "auto" } } })).rejects.toThrow(ClaudeStartupBlocked);
    state.enabled = false;
    expect(await launcher.unavailable()).toBeDefined();
    state.enabled = true;
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "other"));
    expect(await launcher.unavailable()).toBeDefined();
    expect(openUri).not.toHaveBeenCalled();
    expect(await readFile(transcript, "utf8")).toBe("existing");
  });
});
