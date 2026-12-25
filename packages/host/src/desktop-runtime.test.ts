import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { createRelayServer } from "../../relay/src/index.js";
import { RegistrationAuthority } from "../../relay/src/registration.js";
import { loadDeviceStore, saveDeviceStore } from "@orbis/e2e";
import { DesktopRuntime, validateDesktopRelay, type DesktopEvent } from "./desktop-runtime.js";
import { CodexAppServer } from "./codex-daemon.js";
import { CodexDesktopLifecycle } from "./codex-desktop-lifecycle.js";
import { codexDesktopEndpointPath } from "./codex-desktop-launcher.js";
import { clearDesktopRecovery, recordDesktopStdioFallback, recordDesktopStartupFailure } from "./codex-desktop-recovery.js";
import * as claudeInstallation from "./claude-integration-install.js";
import * as claudeVersion from "./claude-version.js";
import { verifyAgyKey } from "./agy-credential.js";
import { agyProfile } from "./agy-auth.js";
import { KimiRuntime } from "./kimi-runtime.js";
import { DshRuntime } from "./dsh-runtime.js";
import * as dshDesktopLifecycle from "./dsh-desktop-lifecycle.js";
import { HostService } from "./host-service.js";
import { ProviderManager } from "./provider-manager.js";
import { RelayAuthenticationError } from "./relay-client.js";
import type { DshConnection } from "./dsh-client.js";

describe("desktop Host lifecycle", () => {
  // Passive discovery must never attach these isolated test Hosts to a user's Web service.
  beforeEach(() => {
    vi.spyOn(DshRuntime, "connectExisting").mockResolvedValue(undefined);
    vi.spyOn(claudeVersion, "readClaudeVersion").mockResolvedValue("2.1.322");
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("restores the Gemini MCP preference without a prompt and publishes actual worker state, including loss and shutdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-mcp-admin-"));
    const events: DesktopEvent[] = [];
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    let disconnect!: () => void;
    const stop = vi.fn(async () => disconnect());
    const createWorker = vi.fn(async () => ({
      execute: vi.fn(), stop, closed: new Promise<void>(resolve => { disconnect = resolve; }),
    }));
    const runtime = new DesktopRuntime(event => events.push(event), root,
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") }, undefined, undefined, createWorker);
    try {
      expect(runtime.geminiMcpStatus()).toMatchObject({ enabled: false, elevated: false, adminState: "off" });
      const settings = { geminiMcpAdminEnabled: true, piIntegrationEnabled: false, claudeIntegrationEnabled: false };
      expect(await runtime.initialize(settings)).toMatchObject({ geminiMcp: { elevated: false, adminState: "reauthorize" } });
      await runtime.start({ ...settings, geminiMcpEnabled: true, relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false });
      await vi.waitFor(() => expect(runtime.geminiMcpStatus()).toMatchObject({ enabled: true, elevated: false, adminState: "reauthorize" }));
      expect(createWorker).not.toHaveBeenCalled();
      expect(await runtime.setGeminiMcpAdminEnabled(true)).toMatchObject({ adminState: "requesting", elevated: false });
      await vi.waitFor(() => expect(runtime.geminiMcpStatus().elevated).toBe(true));
      expect(createWorker).toHaveBeenCalledOnce();
      disconnect();
      await vi.waitFor(() => expect(runtime.geminiMcpStatus()).toMatchObject({ adminState: "error", elevated: false, adminError: expect.stringContaining("断开") }));
      expect((await runtime.setGeminiMcpAdminEnabled(false)).adminState).toBe("off");
      await runtime.setGeminiMcpAdminEnabled(true);
      await vi.waitFor(() => expect(runtime.geminiMcpStatus().elevated).toBe(true));
      await runtime.stop();
      expect(stop).toHaveBeenCalledOnce();
      expect(runtime.geminiMcpStatus()).toMatchObject({ enabled: false, elevated: false, adminState: "off" });
      const statusEvents = events.filter(event => event.event === "geminiMcp");
      expect(statusEvents).toEqual(expect.arrayContaining([expect.objectContaining({ status: expect.objectContaining({ adminState: "active", elevated: true }) })]));
      expect(JSON.stringify(statusEvents)).not.toContain(credential);
      expect(JSON.stringify(statusEvents)).not.toMatch(/ticketPath|PRIVATE KEY/);
    } finally { await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("does not hold the desktop command lane while waiting for authorization and aborts it on exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-mcp-exit-"));
    const aborted = vi.fn();
    const createWorker = vi.fn((_root: string, signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => { aborted(); reject(new Error("cancelled")); }, { once: true });
    }));
    const runtime = new DesktopRuntime(() => {}, root, undefined, undefined, undefined, createWorker);
    try {
      await runtime.setGeminiMcpEnabled(true);
      expect((await runtime.setGeminiMcpAdminEnabled(true)).adminState).toBe("requesting");
      await vi.waitFor(() => expect(createWorker).toHaveBeenCalledOnce());
      expect(await runtime.cancelGeminiMcpAdminAuthorization()).toMatchObject({
        enabled: true, elevated: false, adminState: "error", adminError: expect.stringContaining("取消"),
      });
      expect(aborted).toHaveBeenCalledOnce();
      expect((await runtime.setGeminiMcpAdminEnabled(false)).adminState).toBe("off");
      expect((await runtime.setGeminiMcpAdminEnabled(true)).adminState).toBe("requesting");
      await vi.waitFor(() => expect(createWorker).toHaveBeenCalledTimes(2));
      runtime.shutdownGeminiMcp(); // EOF arrives before the bridge can drain other lanes.
      expect(aborted).toHaveBeenCalledTimes(2);
      await runtime.setGeminiMcpEnabled(true);
      await runtime.setGeminiMcpAdminEnabled(true);
      await runtime.close();
      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(aborted).toHaveBeenCalledTimes(2);
      expect(runtime.geminiMcpStatus()).toMatchObject({ enabled: false, elevated: false, adminState: "off" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // HOST-AGENT-06: the desktop writer works before connecting and retains the explicit off choice.
  it("persists desktop Agent settings while paused and publishes only the Host revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-agent-enablement-"));
    const published: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => published.push(event), root);
    try {
      const initial = await runtime.readAgentEnablement();
      const existing = initial.agents.find(row => row.kind === "openclaw")!;
      expect(initial.revision).toBe(0);
      const changed = await runtime.setAgentEnablement({ kind: "openclaw", enabled: !existing.enabled, expectedRevision: 0 });
      expect(changed).toMatchObject({ status: "applied", snapshot: { revision: 1, agents: expect.arrayContaining([expect.objectContaining({ kind: "openclaw", enabled: !existing.enabled })]) } });
      if (changed.status === "review") throw new Error("A paused Host has no running work to review");
      expect(published.filter(event => event.event === "agentEnablement").map(event => event.snapshot)).toEqual([initial, changed.snapshot]);
      expect(await runtime.setAgentEnablement({ kind: "openclaw", enabled: existing.enabled, expectedRevision: 0 }))
        .toEqual({ status: "conflict", snapshot: changed.snapshot });
      const reopened = new DesktopRuntime(() => {}, root);
      try { expect(await reopened.readAgentEnablement()).toEqual(changed.snapshot); }
      finally { await reopened.close(); }
    } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  // AGY-15: the private bridge only projects safe setup status. An empty Orbis
  // state has the local setup row but no native process or usable credential.
  it("keeps AGY setup local, verifies candidates without applying them, and requires an explicit environment opt-in", async () => {
    vi.stubEnv("ORBIS_AGY_ENABLED", undefined);
    vi.stubEnv("GEMINI_API_KEY", "fixture-ambient-ignored");
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-agy-setup-"));
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const runtime = new DesktopRuntime(() => {}, root, undefined, undefined,
      async (value, options) => verifyAgyKey(typeof value === "string" ? value : (value as { apiKey?: unknown } | null)?.apiKey, options?.signal, request));
    const key = "fixture-user-entered-key";
    try {
      expect((await runtime.readAgentEnablement()).agents).toContainEqual({ kind: "agy", label: "Antigravity CLI", enabled: false });
      expect(await runtime.agySetupInfo()).toMatchObject({ source: "none" });
      const empty = await runtime.readAgentEnablement();
      await expect(runtime.setAgentEnablement({ kind: "agy", enabled: true, expectedRevision: empty.revision })).rejects.toThrow("先在 Host 本机");
      await expect(runtime.setAgentEnablementBatch({ kinds: ["agy"], enabled: true, expectedRevision: empty.revision })).rejects.toThrow("先在 Host 本机");
      expect(await runtime.checkAgyCredential(key)).toEqual({ verification: "verified" });
      expect(await runtime.agySetupInfo()).toMatchObject({ source: "none" });
      expect(await runtime.applyAgyCredential(key)).toMatchObject({ source: "saved" });
      const configured = await runtime.readAgentEnablement();
      expect(await runtime.setAgentEnablement({ kind: "agy", enabled: true, expectedRevision: configured.revision }))
        .toMatchObject({ status: "applied", snapshot: { revision: configured.revision + 1 } });
      expect(JSON.stringify(await runtime.retryAgyCredential())).not.toContain(key);
      expect(await runtime.applyAgyCredential(null)).toMatchObject({ source: "none" });
      const enabled = await runtime.readAgentEnablement();
      await runtime.setAgentEnablement({ kind: "agy", enabled: false, expectedRevision: enabled.revision });
      await expect(runtime.retryAgyCredential()).resolves.toMatchObject({ verification: "invalid" });
      expect(await readFile(join(root, "agent-enablement.json"), "utf8")).not.toContain(key);
      expect(request).toHaveBeenCalledTimes(2);
      vi.stubEnv("ORBIS_AGY_ENABLED", "1");
      expect(await runtime.agySetupInfo()).toMatchObject({ source: "environment" });
      await expect(runtime.applyAgyCredential(key)).rejects.toThrow("无法更改");
    } finally {
      vi.unstubAllEnvs();
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  // AGY-16: the child owns the login. A fresh ACP list must confirm it without reading or exporting any OAuth credential.
  it.skipIf(process.platform === "win32")("uses the official Google login flow before enabling AGY", async () => {
    vi.stubEnv("ORBIS_AGY_ENABLED", undefined);
    vi.stubEnv("GEMINI_API_KEY", "ambient-gemini-secret");
    vi.stubEnv("GOOGLE_API_KEY", "ambient-google-secret");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/secret/ambient-adc.json");
    vi.stubEnv("DISPLAY", ":9");
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-agy-login-"));
    const cli = join(root, "agy-fixture");
    const profile = agyProfile(root, "oauth-personal");
    await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const stdin = require('node:readline').createInterface({ input: process.stdin });
const marker = path.join(process.env.GEMINI_HOME, 'fixture-signed-in');
if (process.env.DISPLAY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS) process.exit(2);
if (!process.env.SSH_CONNECTION || !process.argv.includes(process.env.GEMINI_HOME) || !process.argv.includes('antigravity-acp')) process.exit(3);
if (process.argv.includes('--login')) {
  if (process.argv.includes('--stdio') || process.argv.includes('--sandbox') || !process.argv.includes('--app-data-dir')) process.exit(5);
  console.log('https://accounts.google.com/o/oauth2/auth?state=fixture&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback');
  stdin.on('line', code => { if (code !== 'fixture-code') process.exit(4); fs.writeFileSync(marker, 'ok'); process.exit(0); });
} else stdin.on('line', line => {
  const { id, method } = JSON.parse(line);
  const send = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  if (method === 'initialize') send({ protocolVersion: 1, agentInfo: { version: '1.5.17' },
    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} }, auth: { logout: {} } }, authMethods: [{ id: 'oauth-personal' }] });
  else if (method === 'session/list' && fs.existsSync(marker)) send({ sessions: [] });
  else if (method === 'logout') { fs.unlinkSync(marker); send({}); }
  else console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'authentication required' } }));
});
`, { mode: 0o700 });
    vi.stubEnv("ORBIS_AGY_ENTRY", cli);
    const runtime = new DesktopRuntime(() => {}, root);
    try {
      expect(await runtime.agySetupInfo()).toMatchObject({ source: "none", authMethod: "oauth-personal" });
      await expect(runtime.retryAgyCredential()).resolves.toMatchObject({ source: "none", verification: "rejected" });
      const started = await runtime.startAgyLogin();
      expect(started).toMatchObject({ authorizationUrl: expect.stringMatching(/^https:\/\/accounts\.google\.com\//) });
      const snapshot = await runtime.readAgentEnablement();
      await expect(runtime.setAgentEnablement({ kind: "agy", enabled: true, expectedRevision: snapshot.revision })).rejects.toThrow("Host 本机");
      const receipt = await runtime.completeAgyLogin("fixture-code");
      expect(receipt).toMatchObject({ source: "saved", authMethod: "oauth-personal", verification: "verified" });
      expect(JSON.stringify(receipt)).not.toContain("fixture-code");
      expect(JSON.parse(await readFile(join(profile.geminiDir, profile.appDataDir, "settings.json"), "utf8"))).toEqual({ auth: { type: "oauth-personal" } });
      await writeFile(
        join(profile.geminiDir, profile.appDataDir, "antigravity-oauth-token"),
        JSON.stringify({ token: { access_token: "desktop-agy-access", refresh_token: "desktop-agy-refresh", expiry: "2099-01-01T00:00:00Z" } }),
      );
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.75, resetTime: "2099-01-01T05:00:00Z" },
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.5, resetTime: "2099-01-07T00:00:00Z" },
            ],
          },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } })));
      const desktopQuota = await runtime.querySubscription("agy", "antigravity");
      expect(desktopQuota.windows).toEqual([
        { name: "five_hour", remainingPercent: 75, resetsAt: Date.parse("2099-01-01T05:00:00Z") },
        { name: "seven_day", remainingPercent: 50, resetsAt: Date.parse("2099-01-07T00:00:00Z") },
      ]);
      expect(desktopQuota.pools).toHaveLength(1);
      await expect(runtime.querySubscription("agy", "other-account-id")).rejects.toThrow("请先切换到该 Antigravity 账号");
      await expect(runtime.logoutAgyGoogle()).resolves.toMatchObject({ source: "none" });
      await expect(runtime.querySubscription("agy", "antigravity")).rejects.toThrow("不提供 Google 账号订阅配额");
      await expect(readFile(join(profile.directory, "fixture-signed-in"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(profile.lock)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await runtime.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  });

  // Startup race: HostController triggers retryAgyCredential() and start() concurrently on boot.
  // Google OAuth verification must serialize with openAgyProfile() so AGY neither self-locks nor stays offline.
  it.skipIf(process.platform === "win32")("serializes concurrent startup Google credential verification with managed AGY connection", async () => {
    vi.stubEnv("ORBIS_AGY_ENABLED", undefined);
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-agy-startup-race-"));
    const cli = join(root, "agy-fixture");
    const profile = agyProfile(root, "oauth-personal");
    await mkdir(profile.geminiDir, { recursive: true });
    await writeFile(join(profile.geminiDir, "fixture-signed-in"), "ok");
    await writeFile(join(root, "agent-enablement.json"), JSON.stringify({ version: 1, revision: 1, choices: { agy: true } }));
    await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const stdin = require('node:readline').createInterface({ input: process.stdin });
const marker = path.join(process.env.GEMINI_HOME, 'fixture-signed-in');
stdin.on('line', line => {
  const { id, method } = JSON.parse(line);
  const send = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  if (method === 'initialize') send({ protocolVersion: 1, agentInfo: { version: '1.5.17' },
    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } }, authMethods: [{ id: 'oauth-personal' }] });
  else if (method === 'session/list' && fs.existsSync(marker)) setTimeout(() => send({ sessions: [] }), 250);
  else console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'authentication required' } }));
});
`, { mode: 0o700 });
    vi.stubEnv("ORBIS_AGY_ENTRY", cli);
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const runtime = new DesktopRuntime(() => {}, root, { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await runtime.initialize({ agyAuth: { authMethod: "oauth-personal" } });
      // Start retryAgyCredential() first so it acquires owner.lock before HostService creates #agy,
      // then start Host concurrently just like HostController on boot.
      const verifyPromise = runtime.retryAgyCredential();
      const startPromise = runtime.start({
        relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false,
      });
      const [verifyResult] = await Promise.all([verifyPromise, startPromise]);
      expect(verifyResult).toMatchObject({ source: "saved", authMethod: "oauth-personal", verification: "verified", installed: true });
      await vi.waitFor(async () => {
        const state = await runtime.readState(["backends", "providers"]);
        const backends = state?.domains.find(d => d.domain === "backends")?.value as {
          backends: Array<{ kind: string; ready: boolean; launchable: boolean; reason: string | null }>;
          agents: string[];
          launchableAgents: string[];
        } | undefined;
        expect(backends?.agents).toContain("agy");
        expect(backends?.launchableAgents).toContain("agy");
        expect(backends?.backends).toContainEqual(expect.objectContaining({ kind: "agy", ready: true, launchable: true, reason: null }));
      }, { timeout: 10_000 });
    } finally {
      await runtime.close();
      await relay.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  // Non-Google ADC startup: initialize() already carries the saved project/location while #agyVerified is false.
  // Applying the verified ADC auth with unchanged config fields must still refresh launchability and reconnect AGY.
  it.skipIf(process.platform === "win32")("reconnects and publishes AGY launchability when applyAgyCredential verifies unchanged ADC settings", async () => {
    vi.stubEnv("ORBIS_AGY_ENABLED", undefined);
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-agy-adc-"));
    const cli = join(root, "agy-fixture");
    const allowFile = join(root, "allow-adc");
    await writeFile(join(root, "agent-enablement.json"), JSON.stringify({ version: 1, revision: 1, choices: { agy: true } }));
    await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs');
const stdin = require('node:readline').createInterface({ input: process.stdin });
stdin.on('line', line => {
  const { id, method } = JSON.parse(line);
  const send = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  if (method === 'initialize') send({ protocolVersion: 1, agentInfo: { version: '1.5.17' },
    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } }, authMethods: [{ id: 'agent-platform' }] });
  else if (method === 'authenticate') {
    if (fs.existsSync(${JSON.stringify(allowFile)})) send({});
    else console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'adc not ready yet' } }));
  } else if (method === 'session/list') send({ sessions: [] });
  else console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown' } }));
});
`, { mode: 0o700 });
    vi.stubEnv("ORBIS_AGY_ENTRY", cli);
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const adcAuth = { authMethod: "agent-platform", apiKey: "", gcpProject: "fixture-proj", gcpLocation: "us-central1" } as const;
    const runtime = new DesktopRuntime(() => {}, root, { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await runtime.initialize({ agyAuth: adcAuth });
      await runtime.start({
        relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false,
      });
      // Initial start fails before ADC is verified, and AGY is not advertised as launchable yet.
      await vi.waitFor(async () => {
        const state = await runtime.readState(["backends"]);
        const backends = state?.domains.find(d => d.domain === "backends")?.value as {
          backends: Array<{ kind: string; ready: boolean; launchable: boolean }>;
          launchableAgents: string[];
        } | undefined;
        expect(backends?.backends).toContainEqual(expect.objectContaining({ kind: "agy", ready: false, launchable: false }));
        expect(backends?.launchableAgents).not.toContain("agy");
      }, { timeout: 10_000 });

      // Once ADC passes verification and applyAgyCredential runs with identical fields, AGY becomes launchable and connects.
      await writeFile(allowFile, "ok");
      await runtime.applyAgyCredential(adcAuth);
      await vi.waitFor(async () => {
        const state = await runtime.readState(["backends"]);
        const backends = state?.domains.find(d => d.domain === "backends")?.value as {
          backends: Array<{ kind: string; ready: boolean; launchable: boolean }>;
          agents: string[];
          launchableAgents: string[];
        } | undefined;
        expect(backends?.launchableAgents).toContain("agy");
        expect(backends?.agents).toContain("agy");
        expect(backends?.backends).toContainEqual(expect.objectContaining({ kind: "agy", ready: true, launchable: true }));
      }, { timeout: 10_000 });
    } finally {
      await runtime.close();
      await relay.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  // CODEX-DESKTOP-MAC-RECOVERY-01: the Qt status event follows a wrapper result produced after launch,
  // even when no Relay service owns a desktop lifecycle. An unchanged record is not a heartbeat.
  it("publishes local Codex desktop recovery while the Host is paused", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-local-recovery-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), root);
    const endpoint = codexDesktopEndpointPath(root);
    try {
      const existing = await runtime.readAgentEnablement();
      await runtime.setAgentEnablement({ kind: "codexDesktop", enabled: true, expectedRevision: existing.revision });
      recordDesktopStdioFallback(endpoint, "bridge closed before connecting");
      runtime.status(); runtime.status();
      recordDesktopStartupFailure(endpoint, "Codex 原生进程已异常退出", "exit 127");
      runtime.status();
      clearDesktopRecovery(endpoint);
      runtime.status();
      expect(events.filter(e => e.event === "codexDesktop").map(e => e.status)).toEqual([
        expect.objectContaining({ state: "closed", reason: expect.stringContaining("未接入 Orbis") }),
        { state: "error", reason: "Codex 原生进程已异常退出" }, null,
      ]);
    } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  // HOST-RUNNING-01: Qt drops session facts on reconnecting; a fresh connected event must replay
  // the current status even when the session names and counts are unchanged.
  it("replays unchanged running sessions after the Host reconnects", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-running-reconnect-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const create = vi.spyOn(HostService, "create");
    const running = { pi: { total: 1, sessions: ["Running turn"] } };
    vi.spyOn(HostService.prototype, "runningAgentSessions").mockReturnValue(running);
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), root,
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      runtime.status();
      const onStateChange = create.mock.calls[0]![0].onStateChange!;
      const beforeReconnect = events.length;
      onStateChange("reconnecting");
      onStateChange("connected");
      expect(events.slice(beforeReconnect).filter(event => event.event !== "codexDesktop")).toEqual([
        { event: "state", state: "reconnecting" }, { event: "state", state: "connected" },
        expect.objectContaining({ event: "status", activeAgentSessions: running }),
      ]);
    } finally { await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  // An explicit legacy UI off wins once, while a later common switch starts
  // the actual Kimi adapter with its separately selected native source.
  it("migrates Kimi off once and uses Host policy for its connection status", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-kimi-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), root,
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const started = vi.spyOn(KimiRuntime.prototype, "start").mockImplementation(() => {});
    const ensureReady = vi.spyOn(KimiRuntime.prototype, "ensureReady").mockResolvedValue(undefined);
    vi.spyOn(KimiRuntime.prototype, "connectionState", "get").mockReturnValue("not_running");
    const settings = { relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
      piIntegrationEnabled: false, claudeIntegrationEnabled: false };
    try {
      await writeFile(join(root, "config.json"), JSON.stringify({ kimiCodeEnabled: true, kimiCodeHome: join(root, "kimi") }));
      await runtime.start({ ...settings, kimiCodeEnabled: false });
      expect(started).not.toHaveBeenCalled();
      await runtime.stop();
      await runtime.start(settings);
      expect(started).not.toHaveBeenCalled();
      runtime.status();
      expect(events).toContainEqual(expect.objectContaining({ event: "status", kimiCodeState: "disabled" }));
      await expect(runtime.openAgent("kimiCode")).rejects.toThrow("请先在 Agent 设置中启用");
      expect(ensureReady).not.toHaveBeenCalled();
      await runtime.setAgentEnablement({ kind: "kimiCode", enabled: true, expectedRevision: 0 });
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      runtime.status();
      expect(events).toContainEqual(expect.objectContaining({ event: "status", kimiCodeState: "not_running" }));
      await runtime.openAgent("kimiCode");
      expect(ensureReady).toHaveBeenCalledOnce();
    } finally { await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("starts Kimi Web and Desktop as independent managed sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-kimi-split-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const runtime = new DesktopRuntime(() => {}, join(root, "state"));
    const started: string[] = [], stopped: string[] = [];
    vi.spyOn(KimiRuntime.prototype, "start").mockImplementation(function (this: KimiRuntime) { started.push(this.kind); });
    vi.spyOn(KimiRuntime.prototype, "stop").mockImplementation(async function (this: KimiRuntime) { stopped.push(this.kind); });
    try {
      const settings = { relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false };
      await runtime.start(settings);
      await runtime.setAgentEnablement({ kind: "kimiCode", enabled: true, expectedRevision: 0 });
      await vi.waitFor(() => expect(started).toEqual(["kimiCode"]));
      await runtime.setAgentEnablement({ kind: "kimiCodeDesktop", enabled: true, expectedRevision: 1 });
      await vi.waitFor(() => expect(started).toEqual(["kimiCode", "kimiCodeDesktop"]));
      await runtime.setAgentEnablement({ kind: "kimiCode", enabled: false, expectedRevision: 2 });
      await vi.waitFor(() => expect(stopped).toContain("kimiCode"));
      const snapshot = await runtime.readAgentEnablement();
      expect(snapshot.agents).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "kimiCode", enabled: false }),
        expect.objectContaining({ kind: "kimiCodeDesktop", enabled: true }),
      ]));
      expect(stopped).toEqual(["kimiCode"]);
    } finally { await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("migrates the legacy single Desktop choice without changing the new Web choice afterward", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-kimi-migrate-"));
    const runtime = new DesktopRuntime(() => {}, root);
    try {
      await writeFile(join(root, "config.json"), JSON.stringify({ kimiCodeEnabled: true, kimiCodeSource: "desktop" }));
      await writeFile(join(root, "agent-enablement.json"), JSON.stringify({ version: 1, revision: 7, choices: { kimiCode: true } }));
      const migrated = await runtime.readAgentEnablement();
      expect(migrated).toMatchObject({ revision: 8, agents: expect.arrayContaining([
        expect.objectContaining({ kind: "kimiCode", enabled: false }),
        expect.objectContaining({ kind: "kimiCodeDesktop", enabled: true }),
      ]) });
      expect(await runtime.readAgentEnablement()).toEqual(migrated);
    } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("recovers an existing DSH bridge with prestart disabled and closes it when paused", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-dsh-recovery-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const runtime = new DesktopRuntime(() => {}, join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const client: DshConnection = { onNotification: undefined, onRequest: undefined, onExit: undefined,
      request: vi.fn(async () => ({ sessions: [] })), notify: vi.fn(), stop: vi.fn(async () => {}) };
    const dsh = new DshRuntime(client, { list: async () => [],
      read: async id => ({ header: { id, cwd: root, createdAt: 1 }, events: [] }), close: async () => {} });
    const start = vi.spyOn(dsh, "start");
    vi.mocked(DshRuntime.connectExisting).mockResolvedValue(dsh);
    const launch = vi.spyOn(DshRuntime, "create").mockRejectedValue(new Error("must not prestart DSH"));
    try {
      await runtime.setAgentEnablement({ kind: "dsh", enabled: true, expectedRevision: 0 });
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false });
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(launch).not.toHaveBeenCalled();
      expect(client.request).not.toHaveBeenCalled();
      await runtime.stop();
      expect(client.stop).toHaveBeenCalledTimes(1);
    } finally { await runtime.close(); await dsh.stop(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  // Disabling terminal attachment must not stop the desktop watcher or reconnect Relay.
  it("toggles DeepSeek terminal and desktop independently while Host stays connected", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-dsh-enablement-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const discoverDesktop = vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    const watch = vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "watch").mockImplementation(() => {});
    const desktopStop = vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "stop");
    const recoverDesktop = vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "connectExisting").mockResolvedValue(undefined);
    const launchTerminal = vi.spyOn(DshRuntime, "create");
    const client: DshConnection = { onNotification: undefined, onRequest: undefined, onExit: undefined,
      request: vi.fn(async () => ({ sessions: [] })), notify: vi.fn(), stop: vi.fn(async () => {}) };
    const terminal = new DshRuntime(client, { list: async () => [],
      read: async id => ({ header: { id, cwd: root, createdAt: 1 }, events: [] }), close: async () => {} });
    vi.mocked(DshRuntime.connectExisting).mockResolvedValue(terminal);
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      expect(DshRuntime.connectExisting).not.toHaveBeenCalled();
      expect(discoverDesktop).not.toHaveBeenCalled();
      await expect(runtime.openAgent("dsh")).rejects.toThrow("请先在 Agent 设置中启用");
      await runtime.setAgentEnablement({ kind: "dsh", enabled: true, expectedRevision: 0 });
      await vi.waitFor(() => expect(DshRuntime.connectExisting).toHaveBeenCalledTimes(1));
      expect(watch).not.toHaveBeenCalled();
      await runtime.setAgentEnablement({ kind: "dshDesktop", enabled: true, expectedRevision: 1 });
      await vi.waitFor(() => expect(recoverDesktop).toHaveBeenCalledTimes(1));
      expect(watch).toHaveBeenCalledTimes(1);
      await runtime.setAgentEnablement({ kind: "dsh", enabled: false, expectedRevision: 2 });
      await vi.waitFor(() => expect(client.stop).toHaveBeenCalledTimes(1));
      expect(desktopStop).not.toHaveBeenCalled();
      expect(launchTerminal).not.toHaveBeenCalled();
      await runtime.setAgentEnablement({ kind: "dshDesktop", enabled: false, expectedRevision: 3 });
      await vi.waitFor(() => expect(desktopStop).toHaveBeenCalledTimes(1));
      expect(events.filter(event => event.event === "state").map(event => event.state).at(-1)).toBe("connected");
    } finally { await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  // HOST-DESKTOP-CANCEL-01: invalidate desktop discovery before waiting for the
  // service drain, so a slow shutdown cannot authorize a late GUI launch.
  it.each(["stop", "close"] as const)("cancels Desktop lifecycles and makes concurrent %s await the original service drain", async action => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-slow-stop-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    vi.spyOn(CodexDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    vi.spyOn(CodexDesktopLifecycle.prototype, "probe").mockResolvedValue(undefined);
    vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "watch").mockImplementation(() => {});
    const codexStop = vi.spyOn(CodexDesktopLifecycle.prototype, "stop");
    const dshStop = vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "stop");
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    let release = (): void => {};
    let held = false;
    let stopping: Promise<void> | undefined;
    let overlapping: Promise<void> | undefined;
    const originalStop = HostService.prototype.stop;
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      await runtime.setAgentEnablement({ kind: "dshDesktop", enabled: true, expectedRevision: 0 });
      await vi.waitFor(() => expect(dshDesktopLifecycle.DshDesktopLifecycle.prototype.watch).toHaveBeenCalled());
      await runtime.setAgentEnablement({ kind: "codexDesktop", enabled: true, expectedRevision: 1 });
      await vi.waitFor(() => expect(CodexDesktopLifecycle.prototype.probe).toHaveBeenCalled());
      codexStop.mockClear(); dshStop.mockClear();
      vi.spyOn(HostService.prototype, "stop").mockImplementationOnce(async function (this: HostService) {
        held = true;
        await new Promise<void>(resolve => { release = resolve; });
        await originalStop.call(this);
      });
      stopping = runtime.stop();
      await vi.waitFor(() => expect(held).toBe(true));
      expect(codexStop).toHaveBeenCalledOnce();
      expect(dshStop).toHaveBeenCalledOnce();
      let finished = false;
      overlapping = runtime[action]().then(() => { finished = true; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(finished).toBe(false);
      // close may also wait for unrelated background tasks; its internal stop
      // must itself remain pending instead of announcing a completed pause early.
      expect(events.filter(event => event.event === "state" && event.state === "stopped")).toHaveLength(0);
      release(); await Promise.all([stopping, overlapping]);
    } finally { release(); await Promise.all([stopping, overlapping]); await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a queued Desktop ensure from the service abandoned by pause", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-stale-ensure-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    vi.spyOn(CodexDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    vi.spyOn(CodexDesktopLifecycle.prototype, "probe").mockResolvedValue(undefined);
    vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "watch").mockImplementation(() => {});
    const ensure = vi.spyOn(CodexDesktopLifecycle.prototype, "ensureReady").mockRejectedValue(new Error("unexpected stale launch"));
    const create = vi.spyOn(HostService, "create");
    const runtime = new DesktopRuntime(() => {}, join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      const stale = create.mock.calls[0]![0].ensureCodexDesktop!;
      await runtime.stop();
      await expect(stale()).rejects.toThrow("已取消 Codex Desktop 接入");
      expect(ensure).not.toHaveBeenCalled();
    } finally { await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  // HOST-DESKTOP-CANCEL-01: activation loss retains desired settings until its
  // service drain finishes. The disposed lifecycle must reject already queued
  // session requests so they cannot leave a new native connection without an owner.
  it("revokes a queued Desktop ensure before activation-loss disposal finishes draining", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-activation-dispose-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    vi.spyOn(CodexDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    vi.spyOn(CodexDesktopLifecycle.prototype, "probe").mockResolvedValue(undefined);
    vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "isInstalled").mockResolvedValue(false);
    vi.spyOn(dshDesktopLifecycle.DshDesktopLifecycle.prototype, "watch").mockImplementation(() => {});
    const ensure = vi.spyOn(CodexDesktopLifecycle.prototype, "ensureReady").mockRejectedValue(new Error("unexpected stale launch"));
    const create = vi.spyOn(HostService, "create");
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    let release = (): void => {};
    let draining = false;
    const originalStop = HostService.prototype.stop;
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      const old = create.mock.calls[0]![0];
      vi.spyOn(HostService.prototype, "stop").mockImplementationOnce(async function (this: HostService) {
        draining = true;
        await new Promise<void>(resolve => { release = resolve; });
        await originalStop.call(this);
      });
      old.onRelayAuthenticationError!(new RelayAuthenticationError("unauthorized", "fixture activation revoked"));
      await vi.waitFor(() => expect(draining).toBe(true));
      await expect(old.ensureCodexDesktop!()).rejects.toThrow("已取消 Codex Desktop 接入");
      expect(ensure).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(events.some(event => event.activationRequired === true)).toBe(true));
    } finally { release(); await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it.each([undefined, "/local/bin/claude"])("reports native Claude availability %s independently of managed npm Agents", async executable => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-detect-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const find = vi.spyOn(claudeInstallation, "findClaudeExecutable").mockResolvedValue(executable);
    try {
      await runtime.initialize({ claudeIntegrationEnabled: false, legacyClaudeEnabled: true });
      expect(events).toContainEqual({ event: "claudeStatus", installed: executable !== undefined, minimumVersion: "2.1.287",
        compatible: executable !== undefined, updateAvailable: false, ...(executable ? { version: "2.1.322" } : { cliIssue: "missing" }) });
    } finally { find.mockRestore(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  // CLAUDE-MODS-MIN-01: finding a binary is not proof of Mods support. A failed
  // probe stays visible in Agent status without preventing the Host from opening.
  it.each(["2.1.286", "2.1.287", undefined])("reports the native Mods version requirement for %s", async version => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-version-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    vi.spyOn(claudeInstallation, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    if (version) vi.mocked(claudeVersion.readClaudeVersion).mockResolvedValue(version);
    else vi.mocked(claudeVersion.readClaudeVersion).mockRejectedValue(new Error("无法读取 Claude Code 版本"));
    try {
      await expect(runtime.initialize({ claudeIntegrationEnabled: false, legacyClaudeEnabled: true })).resolves.toHaveProperty("hostId");
      expect(events).toContainEqual(expect.objectContaining({ event: "claudeStatus", installed: true,
        minimumVersion: "2.1.287", compatible: version === "2.1.287",
        ...(version ? { version } : {}), ...(version === "2.1.287" ? {} : { error: expect.stringContaining(version ? "最低 2.1.287" : "无法读取") }) }));
    } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  // CLAUDE-MODS-MIN-03: a slow optional version probe must not hold the entire
  // Host at initialization; its result is delivered independently as Agent status.
  it("initializes the Host while a Claude version check is still pending", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-pending-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    vi.spyOn(claudeInstallation, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    let finish!: (version: string) => void;
    vi.mocked(claudeVersion.readClaudeVersion).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let initialized = false;
    const pending = runtime.initialize({ claudeIntegrationEnabled: false, legacyClaudeEnabled: true }).then(() => { initialized = true; });
    try {
      await vi.waitFor(() => expect(claudeVersion.readClaudeVersion).toHaveBeenCalled());
      await vi.waitFor(() => expect(initialized).toBe(true));
      // ADR-0081 review: the executable is found but its version is still being read. That is still
      // detection, not an incompatible install; the desktop showed 需升级 for the whole probe.
      expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ installed: true, detecting: true });
      finish("2.1.322");
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: "claudeStatus", version: "2.1.322", compatible: true })));
    } finally { finish?.("2.1.322"); await pending; await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  it.each([undefined, true, false])("applies the Claude integration preference %s before Relay activation", async enabled => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-"));
    const runtime = new DesktopRuntime(() => {}, join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const install = vi.spyOn(runtime, "setClaudeIntegration").mockResolvedValue(undefined);
    try {
      await runtime.initialize({ legacyClaudeEnabled: true, ...(enabled === undefined ? {} : { claudeIntegrationEnabled: enabled }) });
      if (enabled === false) expect(install).not.toHaveBeenCalled();
      else expect(install).toHaveBeenCalledWith(true, true, expect.any(AbortSignal));
    } finally { install.mockRestore(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("keeps the desktop usable when automatic Claude registration fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const install = vi.spyOn(runtime, "setClaudeIntegration").mockRejectedValue(new Error("plugin command failed"));
    try {
      await expect(runtime.initialize({ legacyClaudeEnabled: true })).resolves.toHaveProperty("hostId");
      await vi.waitFor(() => expect(events).toContainEqual({ event: "log", message: "登记 Claude Code 插件失败：plugin command failed" }));
      expect(events).toContainEqual({ event: "preparation", kind: "claude", state: "error", message: "plugin command failed" });
    } finally { install.mockRestore(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  // HOST-PREP-04 (ADR-0081 §5-1): plugin registration may run four `claude` commands of up to 60 s
  // each. It used to finish before initialize answered and again before start connected the Relay.
  it("answers initialize and connects the Relay while Claude plugin registration is still running", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-background-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    let signal: AbortSignal | undefined;
    const install = vi.spyOn(runtime, "setClaudeIntegration").mockImplementation((_enabled, _missing, received) => {
      signal = received;
      return new Promise<void>((_resolve, reject) => received?.addEventListener("abort", () => reject(received.reason)));
    });
    try {
      await expect(runtime.initialize({ legacyClaudeEnabled: true })).resolves.toHaveProperty("hostId");
      expect(events).toContainEqual({ event: "preparation", kind: "claude", state: "preparing" });
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: false, dshEnabled: false, piIntegrationEnabled: false });
      expect(events).toContainEqual({ event: "state", state: "connected" });
      // Registration still in flight: start reused it instead of running the commands a second time.
      expect(install).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);
      // Closing the Host cancels the registration rather than leaving `claude` subprocesses behind.
      await runtime.close();
      expect(signal?.aborted).toBe(true);
      expect(events.at(-1)).not.toMatchObject({ event: "preparation", kind: "claude", state: "error" });
    } finally { install.mockRestore(); await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("lets the settings switch supersede an automatic registration still in flight", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-switch-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const calls: [boolean, boolean][] = [];
    const install = vi.spyOn(runtime, "setClaudeIntegration").mockImplementation(async (enabled, missing = false, signal) => {
      calls.push([enabled, missing]);
      if (signal) await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    });
    try {
      await runtime.initialize({ legacyClaudeEnabled: true });
      // Turning the integration off cancels the automatic run first; the two never run `claude plugin` at once.
      await runtime.configureClaudeIntegration(false);
      expect(calls).toEqual([[true, true], [false, false]]);
    } finally { install.mockRestore(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("clears a failed automatic registration once the settings switch succeeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-claude-retry-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const install = vi.spyOn(runtime, "setClaudeIntegration").mockRejectedValueOnce(new Error("plugin command failed")).mockResolvedValue(undefined);
    // Native version detection finishes independently and may be the latest
    // event; registration recovery is judged by its own preparation state.
    const preparation = () => events.filter(event => event.event === "preparation" && event.kind === "claude").at(-1);
    try {
      await runtime.initialize({ legacyClaudeEnabled: true });
      await vi.waitFor(() => expect(preparation()).toMatchObject({ event: "preparation", kind: "claude", state: "error" }));
      await runtime.configureClaudeIntegration(true);
      // Without this the desktop kept showing "插件未登记" after the user fixed it from Settings.
      expect(preparation()).toEqual({ event: "preparation", kind: "claude", state: "idle" });
    } finally { install.mockRestore(); await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("previews incomplete provider drafts without weakening save validation", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-provider-drafts-"));
    const runtime = new DesktopRuntime(() => {}, join(root, "state"), { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      for (const kind of ["pi", "codex", "dsh"]) {
        const draft = await runtime.providerDraft(kind) as { id: string; fields: Record<string, unknown>; config: Record<string, unknown> };
        if (kind === "codex") draft.fields.catalog = [{ model: "", displayName: "Work in progress" }];
        const params = { ...draft, kind, name: "Draft", create: true };
        const preview = runtime.providerPreview(params) as { fields: Record<string, unknown> };
        expect(preview.fields.model).toBe(draft.fields.model);
        if (kind === "codex") expect(preview.fields.catalog).toEqual(draft.fields.catalog);
        await expect(runtime.mutateProvider(kind, "save", params)).rejects.toThrow();
        expect(await runtime.listProviders(kind)).toEqual([]);
      }
    } finally { await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });
  it("can rename and revoke a paired device while the local Host is stopped", async () => {
    const state = await mkdtemp(join(tmpdir(), "orbis-desktop-devices-"));
    await saveDeviceStore(state, { version: 1, devices: [{ deviceId: "phone", devicePub: "public", pskRoot: "secret", label: "old", createdAt: 1, revoked: false }] });
    const runtime = new DesktopRuntime(() => {}, state);
    await runtime.renameDevice("phone", "My phone");
    expect((await loadDeviceStore(state)).devices[0]?.label).toBe("My phone");
    await runtime.revoke("phone");
    expect((await loadDeviceStore(state)).devices[0]?.revoked).toBe(true);
    await expect(runtime.renameDevice("phone", "old phone")).rejects.toThrow("设备不存在");
    await runtime.close();
  });
  // DSH-DESKTOP-09: opening DeepSeek Desktop may wait for the user to quit an instance Orbis did not open. It must
  // not hold the serialized desktop command queue; its progress reaches the Host UI as events.
  it("returns from opening DeepSeek Desktop at once and reports the wait as events", async () => {
    const state = await mkdtemp(join(tmpdir(), "orbis-desktop-dsh-open-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => { events.push(event); }, state);
    let release = (): void => {};
    const open = vi.spyOn(dshDesktopLifecycle, "openDshDesktopFromHost").mockImplementation(async options => {
      options.onWaiting?.(true);
      await new Promise<void>(resolve => { release = resolve; });
      options.onWaiting?.(false);
      return "opened";
    });
    const states = () => events.filter(event => event.event === "dshDesktopOpen").map(event => event.state);
    try {
      await runtime.setAgentEnablement({ kind: "dshDesktop", enabled: true, expectedRevision: 0 });
      await runtime.openAgent("dshDesktop");
      expect(states()).toEqual(["opening", "waiting"]);
      // A second click while waiting keeps the same open.
      await runtime.openAgent("dshDesktop");
      expect(open).toHaveBeenCalledOnce();
      release();
      await vi.waitFor(() => expect(states()).toEqual(["opening", "waiting", "opening", "idle"]));
      expect(events.at(-1)).toEqual({ event: "dshDesktopOpen", state: "idle" });
      open.mockRejectedValueOnce(new Error("未找到 DeepSeek Desktop 安装"));
      await runtime.openAgent("dshDesktop");
      await vi.waitFor(() => expect(events.at(-1)).toEqual({ event: "dshDesktopOpen", state: "idle", error: "未找到 DeepSeek Desktop 安装" }));
    } finally {
      await runtime.close();
      await rm(state, { recursive: true, force: true });
    }
  });
  it("requires TLS for public registration and rejects credentials embedded in URLs", () => {
    expect(validateDesktopRelay("wss://example.com/relay/")).toBe("wss://example.com/relay");
    expect(validateDesktopRelay("ws://127.0.0.1:8000")).toBe("ws://127.0.0.1:8000");
    for (const url of ["ws://example.com", "wss://user:password@example.com", "wss://example.com/?token=secret"]) expect(() => validateDesktopRelay(url)).toThrow();
  });
  it("verifies a QQ mailbox, starts the resident Host, pairs using its own credential, closes the pairing window, and stops cleanly", async () => {
    let verificationCode = "";
    const registration = await RegistrationAuthority.create({ sendMail: async mail => { verificationCode = mail.code; } });
    const relay = await createRelayServer({ registration });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), await mkdtemp(join(tmpdir(), "orbis-desktop-")));
    try {
      const identity = await runtime.initialize() as { hostId: string };
      const request = { email: "owner@qq.com", hostId: identity.hostId };
      const challenge = await registration.requestCode(request, "test");
      const activated = await registration.activate({ ...request, ...challenge, code: verificationCode });
      await runtime.start({ relayUrl: relay.url, credential: activated.credential, lanPort: 0 });
      expect(events).toContainEqual({ event: "state", state: "connected" });
      const { revision } = await runtime.readAgentEnablement();
      await runtime.setAgentEnablement({ kind: "pi", enabled: true, expectedRevision: revision });
      expect(await runtime.installAll("update")).toEqual({ succeeded: 0, failures: [], warnings: [], cancelled: false });
      await expect(runtime.renameHost("another")).rejects.toThrow("请先暂停连接");
      const pair = await runtime.pair() as { qr: string; expiresAt: number };
      expect(pair.qr).toMatch(/^data:image\/png;base64,/);
      expect(pair.expiresAt).toBeGreaterThan(Date.now());
      runtime.cancelPair();
      await runtime.stop();
      await expect(runtime.pair()).rejects.toThrow("请先连接 Host");
      expect(events).toContainEqual({ event: "state", state: "stopped" });
    } finally { await runtime.close(); await relay.close(); }
  });

  // HOST-ACT-01: deleted Relay registration must return to activation without replacing
  // the Host keys or phone trust. Retained registrations still require mailbox ownership.
  it.each(["deleted", "rotated"])("recovers a %s registration with the same Host identity and phone pairings", async mode => {
    const root = await mkdtemp(join(tmpdir(), "orbis-activation-recovery-"));
    const state = join(root, "host");
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), state,
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    let now = Date.now(), code = "";
    const stateFile = join(root, "registration.json");
    let registration = await RegistrationAuthority.create({ stateFile, now: () => now, sendMail: async mail => { code = mail.code; } });
    let relay: Awaited<ReturnType<typeof createRelayServer>> | undefined;
    try {
      const identity = await runtime.initialize({ claudeIntegrationEnabled: false }) as { hostId: string };
      const body = { email: "owner@qq.com", hostId: identity.hostId };
      let challenge = await registration.requestCode(body, "test");
      const original = await registration.activate({ ...body, ...challenge, code });
      await saveDeviceStore(state, { version: 1, devices: [{ deviceId: "phone", devicePub: "public", pskRoot: "secret", label: "My phone", createdAt: 1, revoked: false }] });
      const hostBefore = await readFile(join(state, "host.json"), "utf8");
      const devicesBefore = await readFile(join(state, "devices.json"), "utf8");
      if (mode === "deleted") {
        await writeFile(stateFile, JSON.stringify({ version: 2, hosts: [] }));
        registration = await RegistrationAuthority.create({ stateFile });
      } else {
        now += 61_000;
        challenge = await registration.requestCode(body, "test");
        await registration.activate({ ...body, ...challenge, code });
      }
      relay = await createRelayServer({ registration });
      const settings = { relayUrl: relay.url, lanPort: 0, codexEnabled: false, dshEnabled: false, piIntegrationEnabled: false, claudeIntegrationEnabled: false };
      await runtime.start({ ...settings, credential: original.credential });
      expect(events.at(-1)).toMatchObject({ event: "state", state: "error", activationRequired: true });
      expect(await readFile(join(state, "host.json"), "utf8")).toBe(hostBefore);
      expect(await readFile(join(state, "devices.json"), "utf8")).toBe(devicesBefore);
      expect(await runtime.initialize({ claudeIntegrationEnabled: false })).toMatchObject({ hostId: identity.hostId });
      let credential: string;
      if (mode === "deleted") {
        ({ credential } = await registration.activate({ hostId: identity.hostId }, "test", () => false));
      } else {
        await expect(registration.activate({ hostId: identity.hostId }, "test", () => false)).rejects.toMatchObject({ code: "host_already_registered" });
        now += 61_000;
        challenge = await registration.requestCode(body, "test");
        ({ credential } = await registration.activate({ ...body, ...challenge, code }));
      }
      await runtime.start({ ...settings, credential });
      expect(events).toContainEqual({ event: "state", state: "connected" });
      expect(await readFile(join(state, "host.json"), "utf8")).toBe(hostBefore);
      expect(await readFile(join(state, "devices.json"), "utf8")).toBe(devicesBefore);
    } finally { await runtime.close(); await relay?.close(); await rm(root, { recursive: true, force: true }); }
  });

  // CODEX-SHARED-HISTORY-01: the installed CLI replaces package preparation, but
  // native startup must still leave the Relay reachable and report failures.
  it("connects the Relay before the terminal Codex backend is ready", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-codex-prepare-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const create = vi.spyOn(CodexAppServer, "create").mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      throw new Error("所选 Codex CLI app-server 启动失败");
    });
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: true, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      // The start resolves with the Relay online, before the delayed preparation failure lands.
      expect(events).toContainEqual({ event: "state", state: "connected" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: "preparation", kind: "codex", state: "preparing" })));
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ event: "preparation", kind: "codex", state: "error",
        message: expect.stringContaining("app-server 启动失败") })), { timeout: 5_000 });
      const connectedAt = events.findIndex(event => event.event === "state" && event.state === "connected");
      const failedAt = events.findIndex(event => event.event === "preparation" && event.kind === "codex" && event.state === "error");
      expect(connectedAt).toBeGreaterThanOrEqual(0);
      expect(connectedAt).toBeLessThan(failedAt);
      // A failed preparation is reported, not retried silently or masked by a state change.
      expect(events.filter(event => event.event === "state").at(-1)).toMatchObject({ state: "connected" });
    } finally {
      create.mockRestore();
      await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true });
    }
  });

  it("logs a rejected Codex stop and still publishes idle when disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-codex-stop-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const log = vi.spyOn(runtime, "log");
    const stop = vi.fn(async () => { throw new Error("listener stop failed"); });
    const create = vi.spyOn(CodexAppServer, "create").mockResolvedValue({
      mode: "owned", request: async () => ({ data: [] }), stop,
    } as unknown as CodexAppServer);
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: true, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      await vi.waitFor(() => expect(events).toContainEqual({ event: "preparation", kind: "codex", state: "ready" }));
      const { revision } = await runtime.readAgentEnablement();
      await runtime.setAgentEnablement({ kind: "codex", enabled: false, expectedRevision: revision });
      await vi.waitFor(() => expect(events).toContainEqual({ event: "preparation", kind: "codex", state: "idle" }));
      expect(stop).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith("Error: listener stop failed");
    } finally {
      log.mockRestore(); create.mockRestore();
      await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true });
    }
  });

  // CODEX-SHARED-HISTORY-03: dropping download cancellation must not let a
  // native backend that finishes after pause attach to an abandoned service.
  it("stops a terminal backend that finishes starting after pause", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-codex-stale-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const stop = vi.fn(async () => {});
    let release!: (server: CodexAppServer) => void;
    const create = vi.spyOn(CodexAppServer, "create").mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const attach = vi.spyOn(HostService.prototype, "attachCodexRuntime");
    try {
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: true, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      await runtime.stop();
      release({ stop } as unknown as CodexAppServer);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(attach).not.toHaveBeenCalled();
      expect(events).not.toContainEqual({ event: "preparation", kind: "codex", state: "ready" });
      expect(events.filter(event => event.event === "state").at(-1)).toMatchObject({ state: "stopped" });
    } finally {
      release?.({ stop } as unknown as CodexAppServer);
      await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true });
    }
  });

  it("returns to activation if a previously connected Host is refused during reconnect", async () => {
    // HOST-ACT-02: a reconnect has no pending desktop start command to carry its failure.
    const root = await mkdtemp(join(tmpdir(), "orbis-activation-reconnect-"));
    const events: DesktopEvent[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>(resolve => server.once("listening", resolve));
    let connected: WebSocket | undefined;
    let attempts = 0;
    server.on("connection", socket => {
      socket.once("message", raw => {
        const auth = JSON.parse(raw.toString());
        if (++attempts === 1) {
          connected = socket;
          socket.send(JSON.stringify({ type: "runtime.ready", protocolVersion: auth.protocolVersion, runtimeId: auth.runtime.runtimeId }));
        } else {
          socket.send(JSON.stringify({ type: "protocol.error", code: "unauthorized", message: "Invalid runtime credential" }));
        }
      });
    });
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await runtime.start({ relayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, credential: "orbis_host_" + "A".repeat(43),
        lanPort: 0, codexEnabled: false, dshEnabled: false, piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      expect(events).toContainEqual({ event: "state", state: "connected" });
      connected!.close();
      // Background CLI detection emits independent status events after activation loss.
      await vi.waitFor(() => expect(events.filter(event => event.event === "state").at(-1)).toMatchObject({ event: "state", state: "error", activationRequired: true }), { timeout: 4_000 });
      const terminal = events.filter(event => event.event === "state");
      await new Promise(resolve => setTimeout(resolve, 1_100));
      expect(events.filter(event => event.event === "state")).toEqual(terminal);
      expect(attempts).toBe(2);
    } finally {
      await runtime.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  // HOST-LANE-01 (ADR-0081 §5-2): a pause is no longer queued behind start. One that arrives while start
  // is still preparing must cancel it; one that arrives mid-handshake must not wait for the Relay timeout.
  it("lets a pause cancel a start that has not connected yet", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    let connections = 0;
    // The Relay accepts the socket but never confirms the runtime: a start would wait 25 s for it.
    server.on("connection", () => { connections += 1; });
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-preempt-"));
    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    const settings = { relayUrl: `ws://127.0.0.1:${port}`, credential: "orbis_host_" + "A".repeat(43), lanPort: 0,
      codexEnabled: false, dshEnabled: false, piIntegrationEnabled: false, claudeIntegrationEnabled: false };
    try {
      // Before the Host is marked running: the start gives up without opening a connection.
      const early = runtime.start({ ...settings });
      await runtime.stop();
      await early;
      expect(connections).toBe(0);
      expect(events.filter(event => event.event === "state").map(event => event.state)).toEqual(["stopped"]);

      // Mid-handshake: the pause returns at once, and the abandoned start settles quietly.
      const late = runtime.start({ ...settings });
      // Windows discovery can exceed the default 1s wait; time pause only after the handshake starts.
      await vi.waitFor(() => expect(connections).toBe(1), { timeout: 10_000 });
      const paused = Date.now();
      await runtime.stop();
      expect(Date.now() - paused).toBeLessThan(2_000);
      await expect(late).resolves.toBeUndefined();
      expect([...events].reverse().find(event => event.event === "state")?.state).toBe("stopped");
      // The pause really released the attempt: a new start is accepted.
      const again = runtime.start({ ...settings });
      await vi.waitFor(() => expect(connections).toBe(2), { timeout: 10_000 });
      await runtime.stop(); await again;
    } finally {
      await runtime.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  // HOST-PREP-06 (ADR-0081 §5-4): local routing has no time limit. It no longer holds initialize, but
  // the terminal Codex backend still waits for it because the app-server reads the configuration it rewrites.
  it("initializes before local routing settles and starts Codex only after it", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-routing-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    let routed!: () => void;
    vi.spyOn(ProviderManager.prototype, "startRouting").mockImplementation(() => new Promise<void>(resolve => { routed = resolve; }));
    const create = vi.spyOn(CodexAppServer, "create").mockRejectedValue(new Error("synthetic Codex failure"));
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await expect(runtime.initialize({ claudeIntegrationEnabled: false, codexEnabled: true })).resolves.toHaveProperty("hostId");
      await runtime.start({ relayUrl: relay.url, credential, lanPort: 0, codexEnabled: true, dshEnabled: false,
        piIntegrationEnabled: false, claudeIntegrationEnabled: false });
      expect(events).toContainEqual({ event: "state", state: "connected" });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(create).not.toHaveBeenCalled();
      routed();
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    } finally { routed?.(); await runtime.close(); await relay.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("stays stopped when an already-cancelled connection attempt fails afterwards", async () => {
    // 第一次连接立刻失败，让运行时空转进入重试；第二次挂住，代表“正在连接中被用户暂停”。
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const held: WebSocket[] = [];
    let connections = 0;
    server.on("connection", socket => {
      connections += 1;
      if (connections === 1) { socket.close(); return; }
      held.push(socket);
    });
    const events: DesktopEvent[] = [];
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-desktop-cancel-"));
    let phase = 0;
    let stopPromise: Promise<void> | undefined;
    const runtime: DesktopRuntime = new DesktopRuntime(event => {
      events.push(event);
      if (event.event !== "state") return;
      // 第一次失败排好重试（带 message 的那条“reconnecting”）之后，重试发出的下一条
      // “connecting”就是新尝试刚起步的时刻——旧实现在这里丢掉在途尝试，事后才上报链路状态。
      if (phase === 0 && event.state === "reconnecting" && event.message) { phase = 1; return; }
      if (phase === 1 && event.state === "connecting") { phase = 2; stopPromise = runtime.stop(); }
    }, stateDir);
    try {
      await runtime.start({ relayUrl: `ws://127.0.0.1:${port}`, credential: "orbis_host_" + "A".repeat(43), lanPort: 0, codexEnabled: false, dshEnabled: false });
      const deadline = Date.now() + 2_500;
      while (held.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      await stopPromise;
      // 已暂停就应当允许安装：在途的旧尝试不能把闸门继续锁着。
      const { revision } = await runtime.readAgentEnablement();
      await runtime.setAgentEnablement({ kind: "pi", enabled: true, expectedRevision: revision });
      await expect(runtime.activateInstallation("pi", "missing")).rejects.toThrow("安装记录不存在");
      // 那条在途连接随后才失败：它的链路状态不能翻回来盖掉“已暂停”，否则界面会卡在
      // “连接已断开”，Agent 安装的门就以“需先暂停 Host”永久挡住。
      for (const socket of held) socket.terminate();
      await new Promise(resolve => setTimeout(resolve, 500));
      expect([...events].reverse().find(event => event.event === "state")?.state).toBe("stopped");
    } finally { await runtime.close(); server.close(); await rm(stateDir, { recursive: true, force: true }); }
  });

  it.each(["backend", "service"] as const)("resumes after a pause that abandoned a retry while it created its %s", async gate => {
    // HOST-LIVE-01: the desktop pauses around a settings or Agent change and resumes right away.
    // An abandoned attempt must unwind first: the resume must not report a running Host, the abandoned
    // service must not read the released Codex Desktop lifecycle, and a DSH backend the abandoned run
    // created after the pause must be disposed instead of being attached or overwriting the resumed one.
    // HOST-PREP-05 moved the DSH prestart after the Relay connection, so "backend" pauses a connected run
    // while its background DeepSeek start is still in flight; the pause must not wait for that start.
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    let connections = 0;
    server.on("connection", socket => {
      connections += 1;
      // "service" first lets one attempt fail so that the paused attempt is a retry, as before.
      if (gate === "service" && connections === 1) { socket.close(); return; }
      socket.once("message", raw => {
        const auth = JSON.parse(raw.toString());
        socket.send(JSON.stringify({ type: "runtime.ready", protocolVersion: auth.protocolVersion, runtimeId: auth.runtime.runtimeId }));
      });
    });
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-resume-"));
    const fakeDsh = (): { client: DshConnection; runtime: DshRuntime } => {
      const client: DshConnection = { onNotification: undefined, onRequest: undefined, onExit: undefined,
        request: vi.fn(async () => ({ sessions: [] })), notify: vi.fn(), stop: vi.fn(async () => {}) };
      return { client, runtime: new DshRuntime(client, { list: async () => [],
        read: async id => ({ header: { id, cwd: root, createdAt: 1 }, events: [] }), close: async () => {} }) };
    };
    const stale = fakeDsh(); const resumedDsh = fakeDsh();
    let release: () => void = () => {};
    let held = false;
    const hold = async (): Promise<void> => { held = true; await new Promise<void>(resolve => { release = resolve; }); };
    const create = vi.spyOn(DshRuntime, "create");
    if (gate === "backend") create.mockImplementationOnce(async () => { await hold(); return stale.runtime; });
    create.mockResolvedValue(resumedDsh.runtime);
    const createService = HostService.create.bind(HostService);
    vi.spyOn(HostService, "create")
      .mockImplementationOnce(createService)
      .mockImplementationOnce(async options => { if (gate === "service") await hold(); return createService(options); });
    const events: DesktopEvent[] = [];
    const settings = { relayUrl: `ws://127.0.0.1:${port}`, credential: "orbis_host_" + "A".repeat(43), lanPort: 0,
      codexEnabled: false, dshEnabled: true, piIntegrationEnabled: false, claudeIntegrationEnabled: false };
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await runtime.start({ ...settings });
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 4_000 });
      const paused = Date.now();
      await runtime.stop();
      expect(Date.now() - paused).toBeLessThan(2_000);
      const resumed = runtime.start({ ...settings });
      setTimeout(() => release(), 100);
      await resumed;
      expect([...events].reverse().find(event => event.event === "state")?.state).toBe("connected");
      await vi.waitFor(() => expect(events).toContainEqual({ event: "preparation", kind: "dsh", state: "ready" }));
      if (gate === "backend") await vi.waitFor(() => expect(stale.client.stop).toHaveBeenCalledTimes(1));
      expect(resumedDsh.client.stop).not.toHaveBeenCalled();
      // The abandoned "service" retry never reached the Relay; the abandoned "backend" run had connected.
      expect(connections).toBe(2);
    } finally {
      await runtime.close();
      await stale.runtime.stop(); await resumedDsh.runtime.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  it("aborts openGeminiWebSetup when Host pauses concurrently and propagates fallback browser descriptors", async () => {
    const browserMod = await import("./gemini-web-browser.js");
    const bridgeMod = await import("./gemini-web-bridge.js");
    const { GeminiWebRuntime } = await import("./gemini-web-runtime.js");
    const root = await mkdtemp(join(tmpdir(), "orbis-desktop-gemini-setup-"));
    const credential = "orbis_host_" + "A".repeat(43);
    const relay = await createRelayServer({ runtimeCredentials: [credential] });
    const events: DesktopEvent[] = [];
    const openTabSpy = vi.spyOn(bridgeMod, "openChromeTab").mockResolvedValue("chrome");
    const defaultDetection = {
      preferredBrowser: "edge" as const,
      defaultBrowser: "edge" as const,
      browsers: [
        browserMod.geminiWebBrowserDescriptor("edge"),
        browserMod.geminiWebBrowserDescriptor("chrome"),
      ],
    };
    const detectSpy = vi.spyOn(browserMod, "detectInstalledChromiumBrowsers").mockResolvedValue(defaultDetection);
    const openSetupSpy = vi.spyOn(GeminiWebRuntime.prototype, "openExtensionSetup").mockResolvedValue("chrome");
    const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"),
      { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") });
    try {
      await expect(runtime.openGeminiWebSetup("edge")).rejects.toThrow(/启用/);
      const initialEnablement = await runtime.readAgentEnablement();
      await runtime.setAgentEnablement({
        kind: "geminiWeb",
        enabled: true,
        expectedRevision: initialEnablement.revision,
      });
      await expect(runtime.openGeminiWebSetup("edge")).rejects.toThrow(/启动 Host/);
      await runtime.start({
        relayUrl: relay.url,
        credential,
        lanPort: 0,
        codexEnabled: false,
        dshEnabled: false,
        piIntegrationEnabled: false,
        claudeIntegrationEnabled: false,
      });
      await vi.waitFor(() => expect(events).toContainEqual(
        expect.objectContaining({
          event: "geminiWeb",
          status: expect.objectContaining({ state: "waitingExtension" }),
        }),
      ));

      // 1. Concurrent pause while browser detection is in flight must reject without opening gemini.google.com/app
      let releaseDetect: (() => void) | undefined;
      detectSpy.mockImplementationOnce(
        () => new Promise(resolve => {
          releaseDetect = () => resolve(defaultDetection);
        }),
      );
      const racingSetup = runtime.openGeminiWebSetup("edge");
      racingSetup.catch(() => undefined);
      await vi.waitFor(() => expect(typeof releaseDetect).toBe("function"));
      await runtime.stop();
      releaseDetect!();
      await expect(racingSetup).rejects.toThrow(/暂停/);
      expect(openSetupSpy).not.toHaveBeenCalled();
      expect(openTabSpy).not.toHaveBeenCalled();

      // 2. Restart Host and verify fallback browser ("edge" requested -> "chrome" actually launched) is returned
      events.length = 0;
      await runtime.start({
        relayUrl: relay.url,
        credential,
        lanPort: 0,
        codexEnabled: false,
        dshEnabled: false,
        piIntegrationEnabled: false,
        claudeIntegrationEnabled: false,
      });
      await vi.waitFor(() => expect(events).toContainEqual(
        expect.objectContaining({
          event: "geminiWeb",
          status: expect.objectContaining({ state: "waitingExtension" }),
        }),
      ));
      const descriptor = await runtime.openGeminiWebSetup("edge");
      expect(openSetupSpy).toHaveBeenCalledWith("edge");
      expect(descriptor).toMatchObject({
        kind: "chrome",
        label: "Google Chrome",
        extensionsUrl: "chrome://extensions",
      });
    } finally {
      await runtime.close();
      await relay.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
