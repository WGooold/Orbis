import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  DeviceHandshake,
  E2eChannel,
  buildHandshakeEnvelope,
  loadOrCreateHostIdentity,
  readHandshakeEnvelope,
  saveDeviceStore,
} from "@orbis/e2e";
import {
  DEVICE_FEATURE_KIMI_CODE,
  EnvelopeReassembler,
  PROTOCOL_VERSION,
  fragmentEnvelope,
  type EnvelopeV2,
} from "@orbis/protocol";
import { AgentLaunchRevoked, ClaudeBackend } from "./agent-backend.js";
import { ActivationError } from "./spawner.js";
import { ClaudeSessionCatalog } from "./claude-catalog.js";
import { ClaudeDesktopLocalLauncher } from "./claude-desktop-local.js";
import { ClaudeHookBridge } from "./claude-hook-bridge.js";
import {
  CLAUDE_BRIDGE_CAPABILITIES,
  CLAUDE_BRIDGE_VERSION,
  ClaudeModsBridge,
} from "./claude-mods-bridge.js";
import { ClaudeStartupBlocked } from "./claude-startup.js";
import {
  createBusinessRelayServer,
  relayBusinessHostOptions,
  stopRelayBusinessTransports,
} from "./fixtures/relay-business-transport.js";
import { HostService } from "./host-service.js";
import { HostLoopbackServer } from "./loopback-server.js";

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

async function createDesktopFixture(home: string, platform: NodeJS.Platform = "win32") {
  const configDir = join(home, ".claude");
  const cwd = join(home, "workspace", "项目A");
  const profileDir = platform === "darwin"
    ? join(home, "Library", "Application Support", "Claude", "claude-code-sessions", randomUUID(), randomUUID())
    : join(home, "AppData", "Local", "Claude-3p", "claude-code-sessions", randomUUID(), randomUUID());
  const projectDir = join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
  const windowsAlias = join(home, "AppData", "Local", "Microsoft", "WindowsApps", "claude-desktop.exe");
  const macAppBundle = join(home, "Applications", "Claude.app");
  const pidFile = join(configDir, "sessions", `${process.pid}.json`);
  const preferencesFile = join(home, ".claude.json");
  const sessionId = randomUUID();
  const launchId = randomUUID();
  const transcriptFile = join(projectDir, `${sessionId}.jsonl`);

  await mkdir(cwd, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  if (platform === "darwin") {
    await mkdir(macAppBundle, { recursive: true });
  } else {
    await mkdir(dirname(windowsAlias), { recursive: true });
    await writeFile(windowsAlias, "", "utf8");
  }
  await writeJson(preferencesFile, {
    projects: {
      [cwd]: { hasTrustDialogAccepted: true },
    },
  });
  const pluginKey = "orbis-host-session-link@orbis-host";
  const pluginCacheDir = join(configDir, "plugins", "cache", "orbis-host", "orbis-host-session-link", "0.1.16");
  const userSettingsFile = join(configDir, "settings.json");
  const installedPluginsFile = join(configDir, "plugins", "installed_plugins.json");
  await writeJson(join(pluginCacheDir, ".claude-plugin", "plugin.json"), {
    name: "orbis-host-session-link",
    version: "0.1.16",
  });
  await writeJson(join(pluginCacheDir, "hooks", "hooks.json"), {
    hooks: {},
  });
  await mkdir(join(pluginCacheDir, "src"), { recursive: true });
  await writeFile(join(pluginCacheDir, "src", "register.ts"), "export const register = () => {};\n", "utf8");
  await writeJson(userSettingsFile, {
    enabledPlugins: {
      [pluginKey]: true,
    },
  });
  await writeJson(installedPluginsFile, {
    version: 2,
    plugins: {
      [pluginKey]: [
        {
          scope: "user",
          installPath: pluginCacheDir,
          version: "0.1.16",
        },
      ],
    },
  });

  const mods = new ClaudeModsBridge();
  const hooks = new ClaudeHookBridge();
  const openUri = vi.fn<(uri: string) => Promise<void>>(async () => undefined);
  const prepare = vi.fn(async () => undefined);
  const state = {
    enabled: true,
    activeConfigDir: configDir,
    env: {} as NodeJS.ProcessEnv,
  };
  const launcher = new ClaudeDesktopLocalLauncher({
    home,
    platform,
    env: state.env,
    activeConfigDir: () => state.activeConfigDir,
    prepare,
    openUri,
    enabled: () => state.enabled,
  });
  const backend = new ClaudeBackend({
    bridge: hooks,
    catalog: new ClaudeSessionCatalog(),
    configDirs: () => [configDir],
    modsBridge: mods,
    runtimeIds: () => mods.runtimeIds(),
    desktopLauncher: launcher,
    launchTimeoutMs: 1_500,
  });
  const helloPayload = {
    type: "hello",
    interactive: true,
    instanceId: randomUUID(),
    sessionId,
    cwd,
    bridgeVersion: CLAUDE_BRIDGE_VERSION,
    claudeVersion: "2.1.358",
    capabilities: CLAUDE_BRIDGE_CAPABILITIES,
  };
  const buildRecord = (nativeId: string) => ({
    sessionId: nativeId,
    cliSessionId: sessionId,
    cwd,
    recordKind: "ccd",
  });
  const buildRegistration = (nativeId: string, entrypoint = "local-agent") => ({
    sessionId,
    pid: process.pid,
    kind: "interactive",
    cwd,
    version: helloPayload.claudeVersion,
    hostSessionId: nativeId,
    entrypoint,
  });
  const writeLiveRegistration = async (nativeId: string, entrypoint = "local-agent") => {
    await writeJson(join(profileDir, `${nativeId}.json`), buildRecord(nativeId));
    await writeJson(pidFile, buildRegistration(nativeId, entrypoint));
  };
  const writeExistingHistory = async (nativeId: string) => {
    await writeJson(transcriptFile, {
      type: "user",
      uuid: randomUUID(),
      cwd,
      sessionId,
      message: { role: "user", content: "existing message" },
    });
    await writeJson(join(profileDir, `${nativeId}.json`), buildRecord(nativeId));
  };

  return {
    cwd,
    profileDir,
    configDir,
    projectDir,
    pidFile,
    preferencesFile,
    pluginKey,
    pluginCacheDir,
    userSettingsFile,
    installedPluginsFile,
    sessionId,
    launchId,
    transcriptFile,
    mods,
    hooks,
    openUri,
    prepare,
    state,
    launcher,
    backend,
    helloPayload,
    buildRecord,
    buildRegistration,
    writeLiveRegistration,
    writeExistingHistory,
    launchRequest: { cwd, launchId, sessionId },
  };
}

describe("ADR-0155 • Claude Desktop local Code opt-in launcher and loopback bridge", () => {
  let home: string;
  let f: Awaited<ReturnType<typeof createDesktopFixture>>;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "orbis-claude-desktop-")));
    f = await createDesktopFixture(home, "win32");
  });

  afterEach(async () => {
    f.mods.close();
    f.hooks.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it("authenticates 1P local-agent Desktop sessions over loopback and dispatches messages without PID capture", async () => {
    const server = new HostLoopbackServer({
      stateDir: home,
      hostId: "host-1",
      onClaudeDesktopHello: (input, signal) =>
        f.launcher.hello(input, f.mods, () => !signal.aborted),
    });
    try {
      const descriptor = await server.start();
      const post = (body: unknown, token = descriptor.token) =>
        fetch(`${descriptor.url.replace("ws:", "http:")}/v1/claude/mods/desktop/hello`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });

      expect((await post({ type: "probe" }, "invalid-token")).status).toBe(401);
      expect(await (await post({ type: "probe" })).json()).toEqual({ ok: true, desktop: true });
      expect((await post(f.helloPayload)).status).toBe(409);

      f.openUri.mockImplementation(async () => {
        await f.writeLiveRegistration(`local_${f.sessionId}`, "local-agent");
        await post(f.helloPayload);
      });

      const activation = await f.backend.activate(
        { type: "new", cwd: f.cwd },
        {
          deviceId: "phone-1",
          expectedSessionId: f.sessionId,
          launchId: f.launchId,
          configuration: { permissions: {} },
          spawnMode: "tui",
          legacyCodexSpawn: false,
        },
      );
      expect(activation).toEqual({ sessionId: f.sessionId, spawnMode: "tui" });
      expect(f.openUri.mock.calls).toEqual([[`claude://resume?session=${f.sessionId}`]]);

      const rows = (await readFile(f.transcriptFile, "utf8"))
        .trim()
        .split("\n")
        .map(line => JSON.parse(line));
      expect(rows.map(row => row.type)).toEqual(["system", "custom-title"]);
      expect(rows.every(row => row.cwd === f.cwd && row.sessionId === f.sessionId)).toBe(true);

      const runtimeId = `claude:${f.sessionId}`;
      expect(f.backend.findLaunch(f.launchId, f.sessionId)?.runtimeId).toBe(runtimeId);
      expect(f.mods.processIdentities().size).toBe(0);

      const generation = f.mods.generationOf(runtimeId)!;
      expect(f.backend.dispatchCommand(runtimeId, "cmd-1", { type: "user_message", text: "hello" })).toBe("handled");
      expect(f.mods.poll(runtimeId, generation)).toMatchObject({
        ok: true,
        commands: [{ commandId: "cmd-1" }],
      });
      expect(f.mods.receiveEvent(runtimeId, generation, { type: "command.result", commandId: "cmd-1", ok: true })).toBe("accepted");
      expect(f.mods.receiveEvent(runtimeId, generation, { type: "turn.start", turnId: "turn-1" })).toBe("accepted");
      expect(f.backend.dispatchCommand(runtimeId, "cmd-stop", { type: "stop" })).toBe("handled");
      expect(f.mods.poll(runtimeId, generation)).toMatchObject({
        commands: [{ command: { type: "stop" } }],
      });
    } finally {
      await server.stop();
    }
  });

  it("supports macOS Application Support layout and resumes distinct local_<uuid> Desktop records", async () => {
    const macHome = await realpath(await mkdtemp(join(tmpdir(), "orbis-claude-mac-")));
    const mac = await createDesktopFixture(macHome, "darwin");
    try {
      const nativeId = `local_${randomUUID()}`;
      await mac.writeExistingHistory(nativeId);
      const originalBytes = await readFile(mac.transcriptFile);

      mac.openUri.mockImplementation(async () => {
        await mac.writeLiveRegistration(nativeId, "claude-desktop-3p");
        await mac.launcher.hello(mac.helloPayload, mac.mods, () => true);
      });

      const target = { type: "resume", sessionId: mac.sessionId } as const;
      expect(await mac.backend.activate(target, { deviceId: "phone-1" })).toEqual({
        sessionId: mac.sessionId,
        spawnMode: "tui",
      });
      await mac.backend.activate(target, { deviceId: "phone-1" });
      expect(mac.openUri.mock.calls).toEqual([[`claude://code/continue?session=${nativeId}`]]);
      expect(await readFile(mac.transcriptFile)).toEqual(originalBytes);
      expect(await readdir(mac.projectDir)).toEqual([`${mac.sessionId}.jsonl`]);
    } finally {
      mac.mods.close();
      mac.hooks.close();
      await rm(macHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it("rolls back untouched seed transcripts when deep-link invocation fails or launch is revoked post-seed", async () => {
    f.openUri.mockRejectedValueOnce(new Error("opener failed"));
    await expect(f.launcher.launch(f.launchRequest)).rejects.toThrow(ClaudeStartupBlocked);
    expect(await readdir(f.projectDir)).toEqual([]);

    // Revoking `requireCurrent` right after the seed file has been written (before
    // OS deep-link handoff) must also clean up the untouched seed file.
    let checks = 0;
    await expect(
      f.launcher.launch({
        ...f.launchRequest,
        requireCurrent() {
          checks += 1;
          if (checks >= 3) {
            throw new AgentLaunchRevoked();
          }
        },
      }),
    ).rejects.toThrow(AgentLaunchRevoked);
    expect(f.openUri).toHaveBeenCalledTimes(1);
    expect(await readdir(f.projectDir)).toEqual([]);
  });

  it("allows concurrent launches of distinct sessions while serializing OS deep-link handoffs", async () => {
    const secondSessionId = randomUUID();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    f.openUri.mockImplementation(async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (calls === 1) {
          await firstGate;
        }
      } finally {
        inFlight -= 1;
      }
    });

    const first = f.launcher.launch({ cwd: f.cwd, launchId: randomUUID(), sessionId: f.sessionId });
    const second = f.launcher.launch({ cwd: f.cwd, launchId: randomUUID(), sessionId: secondSessionId });
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(inFlight).toBe(1);
    releaseFirst();
    expect(await Promise.all([first, second])).toEqual(["tui", "tui"]);
    expect(maxInFlight).toBe(1);
    expect(f.openUri.mock.calls.map(call => call[0]).sort()).toEqual(
      [
        `claude://resume?session=${f.sessionId}`,
        `claude://resume?session=${secondSessionId}`,
      ].sort(),
    );
  });

  it("keeps Host Bot workers on the terminal launcher and never falls back to terminal on phone failure", async () => {
    const terminalLaunch = vi.fn(async () => {
      throw new ClaudeStartupBlocked("terminal path");
    });
    const backend = new ClaudeBackend({
      bridge: f.hooks,
      modsBridge: f.mods,
      runtimeIds: () => [],
      launcher: {
        unavailable: async () => undefined,
        launch: terminalLaunch,
        sessionConfiguration: async () => ({
          binding: "terminal-v1",
          defaults: {},
          models: [],
          permissions: [],
        }),
      },
      desktopLauncher: f.launcher,
    });

    expect((await backend.sessionConfiguration(f.cwd, "session-only")).binding).toBe("terminal-v1");
    expect((await backend.sessionConfiguration(f.cwd)).binding).toBe("claude-desktop-local-v1");

    const target = { type: "new", cwd: f.cwd } as const;
    await expect(backend.activate(target, { deviceId: "host:bot" })).rejects.toThrow("terminal path");
    await expect(backend.activate(target)).rejects.toThrow("terminal path");
    f.state.enabled = false;
    await expect(backend.activate(target, { deviceId: "phone-1" })).rejects.toThrow(/停用/u);
    expect(terminalLaunch).toHaveBeenCalledTimes(2);
    expect(f.openUri).not.toHaveBeenCalled();
  });

  it("returns 503 on /v1/claude/mods/desktop/hello when Desktop opt-in is absent", async () => {
    const onTerminalHello = vi.fn(() => ({ ok: false, error: "unexpected" }));
    const server = new HostLoopbackServer({
      stateDir: home,
      hostId: "host-default",
      onClaudeModsHello: onTerminalHello,
    });
    try {
      const descriptor = await server.start();
      const response = await fetch(`${descriptor.url.replace("ws:", "http:")}/v1/claude/mods/desktop/hello`, {
        method: "POST",
        headers: { authorization: `Bearer ${descriptor.token}` },
        body: JSON.stringify({ type: "probe" }),
      });
      expect(response.status).toBe(503);
      expect(onTerminalHello).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it("never mutates .claude.json when workspace trust is missing, redirected, or launch is revoked", async () => {
    for (const grant of [{}, { hasTrustDialogAccepted: true, grantLeadsTo: home }]) {
      await writeJson(f.preferencesFile, { projects: { [f.cwd]: grant } });
      const before = await readFile(f.preferencesFile);
      await expect(f.launcher.launch(f.launchRequest)).rejects.toThrow(ClaudeStartupBlocked);
      expect(await readFile(f.preferencesFile)).toEqual(before);
    }
    await writeJson(f.preferencesFile, { projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
    await expect(
      f.launcher.launch({
        ...f.launchRequest,
        requireCurrent() {
          throw new AgentLaunchRevoked();
        },
      }),
    ).rejects.toThrow(AgentLaunchRevoked);
    expect(f.openUri).not.toHaveBeenCalled();
    expect(await readdir(f.projectDir)).toEqual([]);
  });

  it("rejects mismatched Orbis account profiles, ambiguous Desktop profiles, hardlinks, and non-Code records", async () => {
    const nativeId = `local_${randomUUID()}`;
    await f.writeExistingHistory(nativeId);

    f.state.activeConfigDir = join(home, "managed-oauth-profile");
    expect(await f.launcher.unavailable()).toMatch(/无法唯一确定/u);
    await f.writeLiveRegistration(nativeId);
    expect((await f.launcher.hello(f.helloPayload, f.mods, () => true)).ok).toBe(false);
    f.state.activeConfigDir = f.configDir;

    for (const invalidPatch of [
      { isArchived: true },
      { sshConfig: {} },
      { wslConfig: {} },
      { wslConnection: "Ubuntu" },
      { isHosted: true },
      { recordKind: "cowork" },
      { recordKind: undefined, processName: "cowork-vm" },
      { recordKind: undefined, sourceSessionDir: "/exported" },
      { cwd: home },
      { cliSessionId: randomUUID() },
    ]) {
      const candidate = { ...f.buildRecord(nativeId), ...invalidPatch };
      if (invalidPatch.recordKind === undefined && "processName" in invalidPatch) {
        delete (candidate as { recordKind?: string }).recordKind;
      }
      if (invalidPatch.recordKind === undefined && "sourceSessionDir" in invalidPatch) {
        delete (candidate as { recordKind?: string }).recordKind;
      }
      await writeJson(join(f.profileDir, `${nativeId}.json`), candidate);
      await expect(f.launcher.launch({ ...f.launchRequest, resume: f.sessionId })).rejects.toThrow(ClaudeStartupBlocked);
    }

    await writeJson(join(f.profileDir, `${nativeId}.json`), f.buildRecord(nativeId));
    const hardlinkCopy = join(home, "hardlinked-record.json");
    await link(join(f.profileDir, `${nativeId}.json`), hardlinkCopy);
    await expect(f.launcher.launch({ ...f.launchRequest, resume: f.sessionId })).rejects.toThrow(ClaudeStartupBlocked);
    await rm(hardlinkCopy);

    const secondNative = `local_${randomUUID()}`;
    await writeJson(join(f.profileDir, `${secondNative}.json`), f.buildRecord(secondNative));
    await expect(f.launcher.launch({ ...f.launchRequest, resume: f.sessionId })).rejects.toThrow(ClaudeStartupBlocked);
    await rm(join(f.profileDir, `${secondNative}.json`));

    await mkdir(join(dirname(f.profileDir), randomUUID()), { recursive: true });
    await expect(f.launcher.launch({ ...f.launchRequest, resume: f.sessionId })).rejects.toThrow(ClaudeStartupBlocked);
    expect(f.openUri).not.toHaveBeenCalled();
  });

  it("preserves the first launch correlation token when a concurrent resume arrives mid-flight", async () => {
    const nativeId = `local_${randomUUID()}`;
    await f.writeExistingHistory(nativeId);
    await f.launcher.launch({ ...f.launchRequest, resume: f.sessionId });

    const secondLaunchId = randomUUID();
    await expect(
      f.launcher.launch({ ...f.launchRequest, resume: f.sessionId, launchId: secondLaunchId }),
    ).rejects.toThrow(ClaudeStartupBlocked);
    expect(f.openUri).toHaveBeenCalledTimes(1);

    await f.writeLiveRegistration(nativeId);
    expect((await f.launcher.hello(f.helloPayload, f.mods, () => true)).ok).toBe(true);
    expect(f.mods.findLaunch(f.launchId, f.sessionId)?.sessionId).toBe(f.sessionId);
    expect(f.mods.findLaunch(secondLaunchId, f.sessionId)).toBeUndefined();
  });

  it("rejects PID/launchId overrides and non-interactive or mismatched live engine registrations", async () => {
    const nativeId = `local_${randomUUID()}`;
    await f.writeLiveRegistration(nativeId);

    const sendHello = (overrides = {}, current = true) =>
      f.launcher.hello({ ...f.helloPayload, ...overrides }, f.mods, () => current);

    for (const badReg of [
      { kind: "agent" },
      { entrypoint: "cli" },
      { version: "0.0.0" },
      { pid: 1 },
      { hostSessionId: `local_${randomUUID()}` },
      { sessionId: randomUUID() },
    ]) {
      await writeJson(f.pidFile, { ...f.buildRegistration(nativeId), ...badReg });
      expect((await sendHello()).ok).toBe(false);
    }

    await f.writeLiveRegistration(nativeId);
    for (const badHello of [
      { processId: process.pid },
      { launchId: randomUUID() },
      { interactive: false },
      { cwd: home },
      { configDir: home },
    ]) {
      expect((await sendHello(badHello)).ok).toBe(false);
    }

    expect((await sendHello({}, false)).ok).toBe(false);
    f.state.enabled = false;
    expect((await sendHello()).ok).toBe(false);
    expect(f.mods.runtimeIds()).toEqual([]);

    f.state.enabled = true;
    expect((await sendHello()).ok).toBe(true);
    expect(f.mods.processIdentities().size).toBe(0);
  });

  it("separates paired-device Desktop launchability from Bot worker terminal launchability and fails deterministically", async () => {
    const makeBackend = (cliUnavailable?: string) =>
      new ClaudeBackend({
        bridge: f.hooks,
        modsBridge: f.mods,
        runtimeIds: () => [],
        launcher: {
          unavailable: async () => cliUnavailable,
          launch: async () => undefined,
        },
        desktopLauncher: f.launcher,
      });

    f.state.enabled = false;
    const desktopDisabled = makeBackend(undefined);
    expect(await desktopDisabled.launchable()).toBe(false);
    expect(await desktopDisabled.workerLaunchable()).toBe(true);
    await expect(
      desktopDisabled.activate({ type: "new", cwd: f.cwd }, { deviceId: "phone-1" }),
    ).rejects.toBeInstanceOf(ClaudeStartupBlocked);

    f.state.enabled = true;
    const cliMissing = makeBackend("Claude CLI 未安装");
    expect(await cliMissing.launchable()).toBe(true);
    expect(await cliMissing.workerLaunchable()).toBe(false);
  });

  it("recovers Desktop-adopted 0-turn seed sessions across Host restart while rejecting unclaimed seeds", async () => {
    await f.launcher.launch(f.launchRequest);
    expect(await f.backend.recoverDesktopLaunch(f.sessionId, f.cwd)).toBeUndefined();

    const makeRestarted = () => {
      const mods = new ClaudeModsBridge();
      const hooks = new ClaudeHookBridge();
      const openUri = vi.fn<(uri: string) => Promise<void>>(async () => undefined);
      const launcher = new ClaudeDesktopLocalLauncher({
        home,
        platform: "win32",
        env: f.state.env,
        activeConfigDir: () => f.state.activeConfigDir,
        prepare: f.prepare,
        openUri,
        enabled: () => true,
      });
      const backend = new ClaudeBackend({
        bridge: hooks,
        catalog: new ClaudeSessionCatalog(),
        configDirs: () => [f.configDir],
        modsBridge: mods,
        runtimeIds: () => mods.runtimeIds(),
        desktopLauncher: launcher,
        launchTimeoutMs: 1_500,
      });
      return { mods, hooks, openUri, launcher, backend };
    };

    const unclaimed = makeRestarted();
    try {
      await expect(
        unclaimed.backend.activate({ type: "resume", sessionId: f.sessionId }, { deviceId: "phone-1" }),
      ).rejects.toBeInstanceOf(ActivationError);
    } finally {
      unclaimed.mods.close();
      unclaimed.hooks.close();
    }

    const nativeId = `local_${f.sessionId}`;
    await writeJson(join(f.profileDir, `${nativeId}.json`), f.buildRecord(nativeId));

    const restarted = makeRestarted();
    try {
      expect(await restarted.backend.recoverDesktopLaunch(f.sessionId, home)).toBeUndefined();
      expect(await restarted.backend.recoverDesktopLaunch(f.sessionId, f.cwd)).toBe(f.sessionId);

      restarted.openUri.mockImplementation(async () => {
        await f.writeLiveRegistration(nativeId, "local-agent");
        await restarted.launcher.hello(f.helloPayload, restarted.mods, () => true);
      });
      const resumed = await restarted.backend.activate(
        { type: "resume", sessionId: f.sessionId },
        { deviceId: "phone-1" },
      );
      expect(resumed).toEqual({ sessionId: f.sessionId, spawnMode: "tui" });
      expect(restarted.openUri.mock.calls).toEqual([[`claude://code/continue?session=${nativeId}`]]);
    } finally {
      restarted.mods.close();
      restarted.hooks.close();
    }
  });

  it("short-circuits launch wait when a natural Desktop hello arrives during preflight before intent registration", async () => {
    const nativeId = `local_${randomUUID()}`;
    await f.writeExistingHistory(nativeId);
    f.prepare.mockImplementationOnce(async () => {
      await f.writeLiveRegistration(nativeId, "local-agent");
      expect((await f.launcher.hello(f.helloPayload, f.mods, () => true)).ok).toBe(true);
    });

    const resumed = await f.backend.activate(
      { type: "resume", sessionId: f.sessionId },
      { deviceId: "phone-1" },
    );
    expect(resumed).toEqual({ sessionId: f.sessionId, spawnMode: "tui" });
    expect(f.openUri.mock.calls).toEqual([[`claude://code/continue?session=${nativeId}`]]);
  });

  it("revokes live Desktop generations and pending hooks immediately when integration is disabled on the same Host while sparing terminal sessions", async () => {
    const hookedMods = new ClaudeModsBridge();
    const hookedBridge = new ClaudeHookBridge({ hasRemoteDevice: () => true });
    try {
      const nativeId = `local_${f.sessionId}`;
      await f.writeLiveRegistration(nativeId, "local-agent");
      const desktopHello = await f.launcher.hello(f.helloPayload, hookedMods, () => true);
      expect(desktopHello.ok).toBe(true);

      const terminalSessionId = randomUUID();
      const terminalHello = hookedMods.hello({
        ...f.helloPayload,
        sessionId: terminalSessionId,
        instanceId: randomUUID(),
      });
      expect(terminalHello.ok).toBe(true);

      let hookSettled = false;
      const pendingHook = hookedBridge.accept({
        hook_event_name: "PermissionRequest",
        session_id: f.sessionId,
        cwd: f.cwd,
        permission_mode: "default",
        tool_name: "Bash",
        tool_input: { command: "echo hi" },
      }).then(result => {
        hookSettled = true;
        return result;
      });
      await vi.waitFor(() => expect(hookedBridge.pendingRequests(`claude:${f.sessionId}`)).toHaveLength(1));

      f.state.enabled = false;
      expect(f.launcher.revokeDisabledRuntimes(hookedMods, hookedBridge)).toBe(true);
      expect(await pendingHook).toEqual({});
      expect(hookSettled).toBe(true);
      expect(hookedMods.isOnline(`claude:${f.sessionId}`)).toBe(false);
      expect(hookedMods.isOnline(`claude:${terminalSessionId}`)).toBe(true);
      expect(f.launcher.blocksHookInput({ session_id: f.sessionId }, hookedMods)).toBe(true);
      expect(f.launcher.blocksHookInput({ session_id: terminalSessionId }, hookedMods)).toBe(false);

      f.state.enabled = true;
      expect((await f.launcher.hello(f.helloPayload, hookedMods, () => true)).ok).toBe(true);
      expect(hookedMods.isOnline(`claude:${f.sessionId}`)).toBe(true);
    } finally {
      hookedMods.close();
      hookedBridge.close();
    }
  });

  it("requires an installed and enabled Desktop-capable Orbis plugin (>= 0.1.16) before advertising launchable() or writing seed files", async () => {
    await writeJson(join(f.pluginCacheDir, ".claude-plugin", "plugin.json"), {
      name: "orbis-host-session-link",
      version: "0.1.15",
    });
    expect(await f.backend.launchable()).toBe(false);
    await expect(f.launcher.launch(f.launchRequest)).rejects.toThrow(ClaudeStartupBlocked);
    expect(await readdir(f.projectDir)).toEqual([]);

    await writeJson(join(f.pluginCacheDir, ".claude-plugin", "plugin.json"), {
      name: "orbis-host-session-link",
      version: "0.1.16",
    });
    expect(await f.backend.launchable()).toBe(true);

    // An empty or incomplete plugin cache directory must not pass preflight via installed_plugins.json fallback.
    await rm(join(f.pluginCacheDir, "src", "register.ts"));
    expect(await f.backend.launchable()).toBe(false);
    await expect(f.launcher.launch(f.launchRequest)).rejects.toThrow(ClaudeStartupBlocked);
    expect(await readdir(f.projectDir)).toEqual([]);
    await writeFile(join(f.pluginCacheDir, "src", "register.ts"), "export const register = () => {};\n", "utf8");
    expect(await f.backend.launchable()).toBe(true);

    await writeJson(join(f.cwd, ".claude", "settings.local.json"), {
      enabledPlugins: { [f.pluginKey]: false },
    });
    await expect(f.launcher.launch(f.launchRequest)).rejects.toThrow(ClaudeStartupBlocked);
    expect(await readdir(f.projectDir)).toEqual([]);

    await writeJson(join(f.cwd, ".claude", "settings.local.json"), {
      disableAllHooks: true,
    });
    await expect(f.launcher.launch(f.launchRequest)).rejects.toThrow(ClaudeStartupBlocked);
    expect(await readdir(f.projectDir)).toEqual([]);
    await rm(join(f.cwd, ".claude"), { recursive: true, force: true });

    f.state.env.CLAUDE_CODE_SAFE_MODE = "1";
    expect(await f.backend.launchable()).toBe(false);
    delete f.state.env.CLAUDE_CODE_SAFE_MODE;
    expect(await f.backend.launchable()).toBe(true);
  });

  it("recovers a Claude Desktop 0-turn launch through HostService session.launch.read across Host restart even when Kimi is negotiated", async () => {
    const stateDir = join(home, "host-state");
    await mkdir(stateDir, { recursive: true });
    const identity = await loadOrCreateHostIdentity({ dir: stateDir });
    const psk = randomBytes(32);
    const deviceId = "phone-kimi-and-claude";
    await saveDeviceStore(stateDir, {
      version: 1,
      devices: [{
        deviceId,
        label: "Phone",
        createdAt: 1,
        revoked: false,
        pskRoot: psk.toString("base64url"),
        devicePub: randomBytes(32).toString("base64url"),
      }],
    });
    const credential = "runtime-secret";
    const relay = await createBusinessRelayServer({
      runtimeCredentials: [credential],
      deviceCredentials: [{ deviceId, name: "Phone", credential: deviceId, hostId: identity.hostId }],
    });

    const connectPhone = async () => {
      const ws = new WebSocket(`${relay.url}/v1/device`, { handshakeTimeout: 10_000 });
      await once(ws, "open");
      const authReply = once(ws, "message");
      ws.send(JSON.stringify({
        type: "device.authenticate",
        protocolVersion: PROTOCOL_VERSION,
        credential: deviceId,
      }));
      expect(JSON.parse((await authReply)[0].toString())).toMatchObject({ type: "device.ready" });
      const pieces = new EnvelopeReassembler();
      const hsEnvelopes: EnvelopeV2[] = [];
      const messages: Record<string, unknown>[] = [];
      let channel: E2eChannel | undefined;
      ws.on("message", raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.type !== "v2.frame") return;
        const env = pieces.accept(frame.envelope);
        if (!env) return;
        if (env.hdr.k === "hs") {
          hsEnvelopes.push(env);
          return;
        }
        if (env.hdr.k !== "data") return;
        const opened = channel?.open(env);
        if (opened) messages.push(JSON.parse(opened.toString()) as Record<string, unknown>);
      });
      const sendFrame = (env: EnvelopeV2) => {
        for (const piece of fragmentEnvelope(env)) {
          ws.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: piece }));
        }
      };
      const handshake = new DeviceHandshake(psk);
      const makeHs = (body: Parameters<typeof buildHandshakeEnvelope>[0]["body"]) =>
        buildHandshakeEnvelope({ room: identity.hostId, from: deviceId, to: identity.hostId, body });
      sendFrame(makeHs(handshake.start()));
      await vi.waitFor(() => expect(hsEnvelopes).toHaveLength(1));
      const hs2 = readHandshakeEnvelope(hsEnvelopes.shift()!);
      if (hs2.type !== "hs2") throw new Error("expected hs2");
      const hs3 = handshake.accept(hs2);
      channel = new E2eChannel({ keys: handshake.keys, role: "device" });
      sendFrame(makeHs(hs3));
      const request = (msg: Record<string, unknown>) => {
        sendFrame(
          channel!.seal(
            {
              k: "data",
              room: identity.hostId,
              from: deviceId,
              to: identity.hostId,
              ch: "ctl",
              n: channel!.nextSequence("ctl"),
            },
            Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...msg })),
          ),
        );
      };
      const take = async (
        type: string,
        requestId?: string,
        where: (m: Record<string, unknown>) => boolean = () => true,
      ) => {
        const match = (m: Record<string, unknown>) =>
          m.type === type && (!requestId || m.requestId === requestId) && where(m);
        await vi.waitFor(
          () => expect(messages.some(match), `waiting for ${type}/${requestId ?? "*"} in ${JSON.stringify(messages)}`).toBe(true),
          { timeout: 5_000 },
        );
        return messages.splice(messages.findIndex(match), 1)[0]!;
      };
      request({ type: "host.lan.request" });
      return { ws, request, take };
    };

    const makeKimiStub = () => ({
      kind: "kimiCode" as const,
      start: () => undefined,
      stop: async () => undefined,
      isReady: () => true,
      canLaunch: () => true,
      setToolContentStore: () => undefined,
      setEventSink: () => undefined,
      announce: () => undefined,
      directoryEntries: () => [],
      catalog: async () => [],
      sessionConfiguration: async () => ({ binding: "kimi-v1", defaults: {}, models: [], permissions: [] }),
      activate: async () => ({ sessionId: "kimi-code:stub", spawnMode: "headless" as const }),
      dispatchCommand: () => "offline" as const,
      ownsRuntime: () => false,
    });

    let firstHost: HostService | undefined;
    let secondHost: HostService | undefined;
    let firstPhone: Awaited<ReturnType<typeof connectPhone>> | undefined;
    let secondPhone: Awaited<ReturnType<typeof connectPhone>> | undefined;
    try {
      let adoptedSessionId: string | undefined;
      let holdOpen!: () => void;
      const openHeld = new Promise<void>(resolveHold => {
        holdOpen = resolveHold;
      });
      f.openUri.mockImplementationOnce(async uri => {
        adoptedSessionId = new URL(uri).searchParams.get("session") ?? undefined;
        if (adoptedSessionId) {
          await writeJson(
            join(f.profileDir, `local_${adoptedSessionId}.json`),
            {
              sessionId: `local_${adoptedSessionId}`,
              cliSessionId: adoptedSessionId,
              cwd: f.cwd,
              recordKind: "ccd",
            },
          );
        }
        await openHeld;
      });

      firstHost = await HostService.create({
        relayUrl: relay.url,
        credential,
        ...relayBusinessHostOptions(relay.url),
        stateDir,
        sessionsRoot: join(stateDir, "pi"),
        reconnect: false,
        lan: false,
        loopback: false,
        claude: {
          configDir: f.configDir,
          desktopLauncher: f.launcher,
          launchTimeoutMs: 800,
        },
        kimiCodeRuntime: makeKimiStub() as never,
      });
      await firstHost.start();
      firstPhone = await connectPhone();
      await firstPhone.take("device.ready");
      firstPhone.request({ type: "device.features", features: [DEVICE_FEATURE_KIMI_CODE] });
      await firstPhone.take("device.ready", undefined, m => (m.launchableAgents as string[]).includes("kimiCode"));

      firstPhone.request({
        type: "session.configuration.read",
        requestId: "cfg-1",
        agentKind: "claude",
        cwd: f.cwd,
      });
      const cfg = await firstPhone.take("session.configuration.result", "cfg-1");
      firstPhone.request({
        type: "session.launch",
        requestId: "launch-req-1",
        launchId: "desktop-kimi-coexist-launch",
        agentKind: "claude",
        cwd: f.cwd,
        binding: cfg.binding,
        revision: cfg.revision,
        values: {},
        spawnMode: "tui",
      });
      await firstPhone.take("session.launch.result", "launch-req-1", m => m.phase === "preparing");
      await vi.waitFor(() => expect(adoptedSessionId).toMatch(/^[0-9a-f-]{36}$/iu));

      firstPhone.ws.close();
      holdOpen();
      await firstHost.stop();
      firstHost = undefined;

      const resumedOpenUri = vi.fn(async () => undefined);
      const secondLauncher = new ClaudeDesktopLocalLauncher({
        home,
        platform: "win32",
        env: f.state.env,
        activeConfigDir: () => f.state.activeConfigDir,
        prepare: f.prepare,
        openUri: resumedOpenUri,
        enabled: () => true,
      });
      secondHost = await HostService.create({
        relayUrl: relay.url,
        credential,
        ...relayBusinessHostOptions(relay.url),
        stateDir,
        sessionsRoot: join(stateDir, "pi"),
        reconnect: true,
        lan: false,
        loopback: true,
        claude: {
          configDir: f.configDir,
          desktopLauncher: secondLauncher,
          launchTimeoutMs: 1_500,
        },
        kimiCodeRuntime: makeKimiStub() as never,
      });
      await secondHost.start();
      const loopbackDescriptor = JSON.parse(await readFile(join(stateDir, "loopback.json"), "utf8")) as {
        url: string;
        token: string;
      };
      resumedOpenUri.mockImplementation(async () => {
        const sid = adoptedSessionId!;
        const nativeId = `local_${sid}`;
        await writeJson(f.pidFile, {
          sessionId: sid,
          pid: process.pid,
          kind: "interactive",
          cwd: f.cwd,
          version: f.helloPayload.claudeVersion,
          hostSessionId: nativeId,
          entrypoint: "local-agent",
        });
        await fetch(`${loopbackDescriptor.url.replace("ws:", "http:")}/v1/claude/mods/desktop/hello`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${loopbackDescriptor.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...f.helloPayload, sessionId: sid }),
        });
      });

      secondPhone = await connectPhone();
      await secondPhone.take("device.ready");
      secondPhone.request({ type: "device.features", features: [DEVICE_FEATURE_KIMI_CODE] });
      await secondPhone.take("device.ready", undefined, m => (m.launchableAgents as string[]).includes("kimiCode"));

      secondPhone.request({
        type: "session.launch.read",
        requestId: "recover-after-restart",
        launchId: "desktop-kimi-coexist-launch",
      });
      const recovered = await secondPhone.take(
        "session.launch.result",
        "recover-after-restart",
        m => m.phase === "ready",
      );
      expect(recovered).toMatchObject({
        agentKind: "claude",
        sessionId: adoptedSessionId,
        phase: "ready",
        spawnMode: "tui",
      });
      expect(resumedOpenUri).toHaveBeenCalledWith(`claude://code/continue?session=local_${adoptedSessionId}`);
    } finally {
      firstPhone?.ws.close();
      secondPhone?.ws.close();
      await firstHost?.stop();
      await secondHost?.stop();
      await relay.close();
      await stopRelayBusinessTransports();
    }
  });
});
