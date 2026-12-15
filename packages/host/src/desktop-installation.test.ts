import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const installation = vi.hoisted(() => ({ run: vi.fn() }));
const web = vi.hoisted(() => ({ restart: vi.fn(), ensure: vi.fn(), connect: vi.fn(), apply: vi.fn(), stop: vi.fn(), busy: vi.fn() }));
vi.mock("./agent-installation.js", async original => ({
  ...await original<typeof import("./agent-installation.js")>(), installAgentPackage: installation.run,
}));
const shim = vi.hoisted(() => ({ status: vi.fn(), install: vi.fn(), elevate: vi.fn() }));
vi.mock("./codex-shim-install.js", async original => ({
  ...await original<typeof import("./codex-shim-install.js")>(),
  codexShimStatus: shim.status, installCodexShim: shim.install, ensureCodexShimWinsPath: shim.elevate,
}));
vi.mock("./dsh-web-service.js", async original => ({
  ...await original<typeof import("./dsh-web-service.js")>(),
  restartDshWebServiceAfterUpdate: web.restart,
  ensureDshWebService: web.ensure,
  isDshWebServiceBusy: web.busy,
}));
vi.mock("./dsh-web-client.js", () => ({ DshWebClient: { connect: web.connect } }));
vi.mock("./dsh-web-provider.js", async original => ({
  ...await original<typeof import("./dsh-web-provider.js")>(), applyDshWebProvider: web.apply,
}));
// Installation lifecycle tests own their PATH; the runner's registry/login shell must not
// select a different Node or Agent. Environment merging is covered by login-shell-env.test.ts.
vi.mock("./login-shell-env.js", async original => ({
  ...await original<typeof import("./login-shell-env.js")>(),
  adoptLoginShellEnvironment: vi.fn().mockResolvedValue(false),
  adoptWindowsEnvironment: vi.fn().mockResolvedValue(false),
}));
import { AgentEnablementStore } from "./agent-enablement.js";
import { agentEntries, agentPackages } from "./agent-installation.js";
import { DesktopRuntime, type DesktopEvent } from "./desktop-runtime.js";
import { resolveCodexCommand } from "./codex-daemon.js";
import { readCodexSelection } from "./codex-selection.js";
import * as claudeUpdate from "./claude-update.js";
import * as claudeDiscovery from "./claude-integration-install.js";
import * as claudeVersion from "./claude-version.js";

const roots: string[] = [];
beforeEach(() => {
  installation.run.mockReset();
  shim.status.mockReset().mockResolvedValue({ state: "disabled", detail: "尚未启用终端接入" });
  shim.install.mockReset().mockResolvedValue(undefined);
  shim.elevate.mockReset().mockResolvedValue(false);
  web.restart.mockReset().mockResolvedValue(false);
  web.ensure.mockReset().mockResolvedValue({ url: "http://127.0.0.1:3080/?token=test-updated-service-token" });
  web.connect.mockReset().mockResolvedValue({ stop: web.stop });
  web.apply.mockReset().mockResolvedValue(undefined);
  web.busy.mockReset().mockResolvedValue(false);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true, maxRetries: 3 })));
});
async function fixture(enableAgents = true) {
  const root = await mkdtemp(join(tmpdir(), "orbis-desktop-install-")); roots.push(root);
  const prefix = join(root, "npm");
  vi.stubEnv("ORBIS_AGENT_INSTALL_ROOT", join(root, "agents"));
  vi.stubEnv("PATH", prefix); vi.stubEnv("APPDATA", join(root, "appdata"));
  for (const kind of ["pi", "codex", "dsh"] as const) {
    vi.stubEnv("ORBIS_" + kind.toUpperCase() + "_ENTRY", "");
    const packageRoot = join(prefix, "node_modules", agentPackages[kind]);
    const entry = join(packageRoot, agentEntries[kind]);
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: agentPackages[kind], version: "1.0.0" }));
    await writeFile(entry, 'console.log("1.0.0")');
  }
  // Legacy installation assertions exercise explicitly enabled sources, not migration.
  if (enableAgents) await new AgentEnablementStore(join(root, "state"), async () => ({ pi: true, codex: true, dsh: true, claude: true, hermes: true })).read();
  const events: DesktopEvent[] = [];
  const runtime = new DesktopRuntime(event => events.push(event), join(root, "state"), { codex: join(root, "codex"), pi: join(root, "pi"), dsh: join(root, "dsh") });
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response('{"latest":"2.0.0"}')));
  vi.spyOn(claudeUpdate, "fetchClaudeLatestVersion").mockResolvedValue("2.1.325");
  return { root, prefix, runtime, events };
}

describe("desktop Agent installation commands", () => {
  it("refreshes the local agy installation before enablement without changing authentication", async () => {
    const { root, prefix, runtime, events } = await fixture(false);
    vi.stubEnv("ORBIS_AGY_ENTRY", "");
    vi.stubEnv("HOME", root);
    vi.stubEnv("LOCALAPPDATA", root);
    const cli = join(prefix, process.platform === "win32" ? "agy.exe" : "agy");
    try {
      expect((await runtime.agySetupInfo()).installed).toBe(false);
      await writeFile(cli, "", { mode: 0o755 });
      await runtime.detect();
      await rm(cli);
      await runtime.detect();
      expect(events.filter(e => e.event === "agyInstallation")).toEqual([
        { event: "agyInstallation", installed: true },
        { event: "agyInstallation", installed: false },
      ]);
    } finally { await runtime.close(); }
  });

  it("does not detect or install disabled Agents on a fresh Host", async () => {
    const { runtime } = await fixture(false);
    const claude = vi.spyOn(claudeDiscovery, "findClaudeExecutable");
    try {
      expect((await runtime.detect({}, true)).every(status => !status.installed)).toBe(true);
      expect(claude).not.toHaveBeenCalled();
      await expect(runtime.selectAgentEntry("hermes", "/fixture/hermes")).rejects.toThrow("启用此接入");
      expect(fetch).not.toHaveBeenCalled();
      await expect(runtime.install("pi")).rejects.toThrow("请先在 Agent 设置中启用此接入");
      expect(await runtime.installAll("update")).toEqual({ succeeded: 0, failures: [], warnings: [], cancelled: false });
      expect(installation.run).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  // HOST-CLAUDE-UPDATE-02: latest discovery is independent of local CLI I/O and
  // must survive local refreshes; a failed recheck cannot retain a stale latest claim.
  it("checks Claude latest in the background, shares pending checks, and recomputes after a local refresh", async () => {
    const { runtime, events } = await fixture();
    vi.spyOn(claudeDiscovery, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    const local = vi.spyOn(claudeVersion, "readClaudeVersion").mockResolvedValue("2.1.322");
    let finish!: (version: string) => void;
    const latest = vi.mocked(claudeUpdate.fetchClaudeLatestVersion).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    try {
      await runtime.detect(undefined, true);
      await runtime.detect(undefined, true);
      expect(latest).toHaveBeenCalledOnce();
      expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ version: "2.1.322", compatible: true, latestChecking: true });
      finish("2.1.325");
      await vi.waitFor(() => expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ latestVersion: "2.1.325", updateAvailable: true }));
      local.mockResolvedValue("2.1.325");
      await runtime.detect();
      expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ version: "2.1.325", latestVersion: "2.1.325", updateAvailable: false });
      latest.mockResolvedValue(undefined);
      await runtime.detect(undefined, true);
      await vi.waitFor(() => expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ version: "2.1.325", compatible: true, latestError: expect.stringContaining("查询失败"), updateAvailable: false }));
      expect(events.filter(event => event.event === "claudeStatus").at(-1)).not.toHaveProperty("latestVersion");
    } finally { finish?.("2.1.325"); await runtime.close(); }
  });

  it("retains latest when it arrives before the local Claude version", async () => {
    const { runtime, events } = await fixture();
    vi.mocked(fetch).mockImplementation(async () => new Response('{"latest":"1.0.0"}'));
    vi.spyOn(claudeDiscovery, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    const update = vi.spyOn(claudeUpdate, "updateClaudeCode").mockRejectedValue(new Error("unconfirmed installation must not update"));
    let finish!: (version: string) => void;
    vi.spyOn(claudeVersion, "readClaudeVersion").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    try {
      await runtime.detect(undefined, true);
      expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ detecting: true, latestVersion: "2.1.325" });
      await expect(runtime.installAll("update")).resolves.toHaveProperty("succeeded", 0);
      expect(update).not.toHaveBeenCalled();
      finish("2.1.322");
      await vi.waitFor(() => expect(events.filter(event => event.event === "claudeStatus").at(-1)).toMatchObject({ version: "2.1.322", latestVersion: "2.1.325", updateAvailable: true }));
    } finally { finish?.("2.1.322"); await runtime.close(); }
  });

  it("includes an outdated installed Claude in update-all without installing a missing Claude", async () => {
    const { runtime } = await fixture();
    vi.mocked(fetch).mockImplementation(async () => new Response('{"latest":"1.0.0"}'));
    const find = vi.spyOn(claudeDiscovery, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    const local = vi.spyOn(claudeVersion, "readClaudeVersion").mockResolvedValue("2.1.322");
    const update = vi.spyOn(claudeUpdate, "updateClaudeCode").mockImplementation(async input => {
      input.onLatest?.("2.1.325");
      local.mockResolvedValue("2.1.325");
      return { entry: "/fixture/claude", version: "2.1.325" };
    });
    try {
      await runtime.detect(undefined, true);
      await expect(runtime.installAll("update")).resolves.toEqual({ succeeded: 1, failures: [], warnings: [], cancelled: false });
      expect(update).toHaveBeenCalledOnce();
      expect(installation.run).not.toHaveBeenCalled();
      await expect(runtime.installAll("update")).resolves.toHaveProperty("succeeded", 0);
      find.mockResolvedValue(undefined);
      await runtime.detect();
      await expect(runtime.installAll("update")).resolves.toHaveProperty("succeeded", 0);
      expect(update).toHaveBeenCalledOnce();
    } finally { await runtime.close(); }
  });

  // HOST-CLAUDE-UPDATE-01: Claude uses the same exclusive/cancellable lifecycle
  // as other updates, but never enters the managed npm installation registry.
  it("updates Claude through its native updater and refreshes compatibility", async () => {
    const { runtime, events } = await fixture();
    vi.spyOn(claudeDiscovery, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    vi.spyOn(claudeVersion, "readClaudeVersion").mockResolvedValue("2.1.322");
    const update = vi.spyOn(claudeUpdate, "updateClaudeCode").mockImplementation(async input => {
      input.onStage?.("downloading"); input.onStage?.("verifying");
      return { entry: "/fixture/claude", version: "2.1.322" };
    });
    try {
      await expect(runtime.updateAgent("claude")).resolves.toEqual({ entry: "/fixture/claude", version: "2.1.322" });
      expect(update).toHaveBeenCalledOnce();
      expect(installation.run).not.toHaveBeenCalled();
      expect(events.filter(event => event.event === "agentInstall").map(event => event.stage)).toEqual(["resolving", "downloading", "verifying", "done"]);
      expect(events).toContainEqual(expect.objectContaining({ event: "claudeStatus", version: "2.1.322", compatible: true }));
    } finally { await runtime.close(); }
  });

  it("cancels a native Claude update, refreshes facts and releases the install slot", async () => {
    const { runtime, events } = await fixture();
    vi.spyOn(claudeDiscovery, "findClaudeExecutable").mockResolvedValue("/fixture/claude");
    vi.spyOn(claudeVersion, "readClaudeVersion").mockResolvedValue("2.1.322");
    const update = vi.spyOn(claudeUpdate, "updateClaudeCode").mockImplementation(input => new Promise((_, reject) => {
      input.signal.addEventListener("abort", () => reject(new Error("fixture cancelled")), { once: true });
    }));
    try {
      const pending = runtime.updateAgent("claude");
      const failure = expect(pending).rejects.toThrow("Claude Code 更新已取消");
      await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
      await expect(runtime.updateAgent("claude")).rejects.toThrow("另一个安装正在进行");
      runtime.cancelInstall();
      await failure;
      expect(events).toContainEqual({ event: "agentInstall", kind: "claude", stage: "cancelled" });
      expect(events.some(event => event.event === "agentInstall" && event.stage === "done")).toBe(false);
      update.mockResolvedValue({ entry: "/fixture/claude", version: "2.1.322" });
      await expect(runtime.updateAgent("claude")).resolves.toHaveProperty("version", "2.1.322");
      expect(installation.run).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  // HOST-CLI-DISCOVERY-01: validate an off-PATH choice before saving, retain it
  // on refresh/restart, and recover to auto discovery without rewriting the original install.
  it.each(["pi", "codex", "dsh", "claude", "hermes"] as const)("validates, persists and clears the manual %s CLI", async kind => {
    const { runtime, prefix, root, events } = await fixture();
    const path = join(root, "manual agent", `${kind}.js`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, kind === "codex"
      ? 'console.log(process.argv.includes("--help") ? process.argv.includes("app-server") ? "--listen" : "--remote" : "2.1.322")'
      : `console.log(${JSON.stringify(kind === "claude" ? "2.1.322 (Claude Code)" : "2.1.322")})`);
    const key = `ORBIS_${kind.toUpperCase()}_ENTRY`;
    vi.stubEnv(key, "");
    vi.stubEnv("HOME", root); vi.stubEnv("USERPROFILE", root); vi.stubEnv("ORBIS_QA_HOME", root);
    try {
      await expect(runtime.selectAgentEntry(kind, "relative/cli")).rejects.toThrow("绝对路径");
      await expect(runtime.selectAgentEntry(kind, join(root, "missing"))).rejects.toThrow("未找到此 CLI 文件");
      await expect(runtime.selectAgentEntry(kind, `"${path}"`)).resolves.toEqual({ entry: path, version: "2.1.322" });
      if (kind === "codex") expect(await readCodexSelection()).toBe(path);
      const statuses = await runtime.detect({ agentEntryOverrides: { [kind]: path } });
      expect(process.env[key]).toBe(path);
      if (kind === "claude" || kind === "hermes") {
        const event = kind === "claude" ? "claudeStatus" : "hermesCli";
        await vi.waitFor(() => expect(events.filter(item => item.event === event).at(-1)).toMatchObject({ installed: true, version: "2.1.322" }));
      } else expect(statuses.find(status => status.kind === kind)).toMatchObject({ installed: true, entry: path, cliIssue: "" });
      await writeFile(path, 'process.exit(2)');
      await expect(runtime.selectAgentEntry(kind, path)).rejects.toThrow("无法用此文件运行");
      expect(process.env[key]).toBe(path);
      if (kind !== "claude" && kind !== "hermes") {
        expect((await runtime.detect()).find(status => status.kind === kind)).toMatchObject({ installed: false, entry: path, cliIssue: "unrunnable" });
      }
      expect(await runtime.selectAgentEntry(kind, "")).toEqual({ entry: "" });
      if (kind === "codex") expect(await readCodexSelection()).toBeUndefined();
      await runtime.detect({ agentEntryOverrides: { [kind]: "" } });
      expect(process.env[key]).toBe(kind === "claude" || kind === "hermes" ? undefined : join(prefix, "node_modules", agentPackages[kind], agentEntries[kind]));
    } finally { await runtime.close(); }
  });

  // SC82: explicit user launchers win over automatic discovery, including failure reporting.
  it("uses a native Pi choice for version detection and does not silently replace a broken choice", async () => {
    const { runtime, root } = await fixture();
    const selected = process.execPath;
    expect((await runtime.detect({ piEntry: selected })).find(status => status.kind === "pi"))
      .toMatchObject({ installed: true, entry: selected, version: process.versions.node, installationSource: "custom" });
    await expect(runtime.updateAgent("pi")).rejects.toThrow("原安装器或包管理器");
    expect(installation.run).not.toHaveBeenCalled();
    const missing = join(root, "removed-launcher");
    expect((await runtime.detect({ piEntry: missing })).find(status => status.kind === "pi"))
      .toMatchObject({ installed: false, installedButBroken: true, entry: missing });
    await runtime.close();
  });

  it.each([true, false])("manually restarts or starts the managed DSH server (running=%s)", async running => {
    const { runtime, prefix, events } = await fixture();
    vi.stubEnv("ORBIS_DSH_ENTRY", join(prefix, "node_modules", agentPackages.dsh, agentEntries.dsh));
    vi.stubEnv("ORBIS_DSH_WEB_URL", "");
    web.restart.mockResolvedValue(running);
    await runtime.restartDshServer();
    expect(web.restart).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ command: process.execPath }), expect.any(Function));
    // HOST-ACTIVITY-04: the desktop reads each stage of a restart that may wait on a lock.
    expect(events.filter(event => event.event === "dshServer").map(event => event.stage)).toEqual(["connecting", "applying"]);
    expect(web.ensure).toHaveBeenCalledOnce();
    expect(web.apply).toHaveBeenCalledOnce();
    expect(web.stop).toHaveBeenCalled();
    await runtime.close();
  });

  it("does not restart an externally configured DSH endpoint", async () => {
    const { runtime } = await fixture();
    vi.stubEnv("ORBIS_DSH_WEB_URL", "http://127.0.0.1:3080/?token=external-service-token");
    await expect(runtime.restartDshServer()).rejects.toThrow("手动配置");
    expect(web.restart).not.toHaveBeenCalled();
    expect(web.ensure).not.toHaveBeenCalled();
    await runtime.close();
  });
  it("persists the selected Codex npm copy for the Host and standalone shim", async () => {
    const { runtime, root, prefix, events } = await fixture();
    await runtime.detect();
    const alternate = join(root, "alternate-npm", "node_modules", agentPackages.codex, agentEntries.codex);
    await mkdir(dirname(alternate), { recursive: true });
    await writeFile(alternate, 'console.log("2.0.0")');
    await writeFile(join(root, "alternate-npm", "node_modules", agentPackages.codex, "package.json"), JSON.stringify({ name: agentPackages.codex, version: "2.0.0" }));
    vi.stubEnv("PATH", prefix + delimiter + join(root, "alternate-npm"));
    expect(await runtime.selectCodexEntry(alternate)).toEqual({ entry: alternate, version: "2.0.0" });
    expect(await readCodexSelection()).toBe(alternate);
    expect((await resolveCodexCommand()).prefixArgs).toEqual([alternate]);
    expect(events).toContainEqual({ event: "agentInstalled", kind: "codex", entry: alternate, version: "2.0.0" });
    expect((await runtime.detect({ codexEntry: alternate })).find(status => status.kind === "codex")?.entry).toBe(alternate);
    await runtime.close();
  });

  // Use a real native executable on every test platform. Feeding its binary to Node must fail;
  // direct execution reports its version, persists the entry and keeps managed updates available.
  it("detects and preserves a native Codex entry across refresh without treating it as npm", async () => {
    const { runtime, root } = await fixture();
    const entry = process.execPath;
    expect((await runtime.detect({ codexEntry: entry })).find(status => status.kind === "codex"))
      .toMatchObject({ installed: true, installedButBroken: false, entry, version: process.versions.node, installationSource: "custom", terminalCompatible: false });
    expect(await readCodexSelection()).toBe(entry);
    expect(await resolveCodexCommand()).toEqual({ command: entry, prefixArgs: [] });
    expect((await runtime.detect()).find(status => status.kind === "codex"))
      .toMatchObject({ installed: true, entry, version: process.versions.node });
    installation.run.mockResolvedValue({ entry: join(root, "managed", "codex.js"), version: "2.0.0" });
    await runtime.updateAgent("codex");
    expect(installation.run.mock.calls[0]?.[5]).toEqual({});
    await runtime.close();
  });

  it("surfaces a machine PATH that needs one elevation so Settings can offer the repair", async () => {
    const { runtime } = await fixture();
    shim.status.mockResolvedValue({ state: "repair", detail: "系统 PATH 里的 nvm codex 抢先于 Orbis", needsElevation: true });
    expect((await runtime.detect()).find(status => status.kind === "codex")).toMatchObject({ terminalIntegration: "repair", terminalNeedsElevation: true });
    // 不需要提权的普通修复不该让界面给出管理员入口。
    shim.status.mockResolvedValue({ state: "repair", detail: "终端入口与当前安装不一致" });
    expect((await runtime.detect()).find(status => status.kind === "codex")?.terminalNeedsElevation).toBe(false);
    await runtime.close();
  });

  it("updates the detected Agent to latest without requiring a source choice", async () => {
    const { runtime, prefix } = await fixture();
    await runtime.detect();
    const entry = join(prefix, "node_modules", agentPackages.codex, agentEntries.codex);
    installation.run.mockResolvedValue({ entry, version: "2.0.0" });
    expect(await runtime.updateAgent("codex")).toEqual({ entry, version: "2.0.0" });
    expect(installation.run.mock.calls[0]?.[1]).toBe("latest");
    expect(installation.run.mock.calls[0]?.[5]).toEqual({ existingEntry: entry });
    // Bundled/project dependencies must get a managed update instead of an in-place npm install.
    await writeFile(join(prefix, "package.json"), "{}");
    await runtime.detect();
    await runtime.updateAgent("codex");
    expect(installation.run.mock.calls[1]?.[5]).toEqual({});
    await runtime.close();
  });

  it("preserves a successful Codex download when terminal selection storage fails", async () => {
    const { runtime, root, events } = await fixture();
    await runtime.detect();
    const entry = join(root, "installed", "bin", "codex.js");
    installation.run.mockResolvedValue({ entry, version: "2.0.0" });
    await rm(join(root, "agents"), { recursive: true, force: true });
    await writeFile(join(root, "agents"), "unwritable selection directory");
    expect(await runtime.install("codex", "2.0.0", "managed")).toEqual({ entry, version: "2.0.0" });
    expect(events).toContainEqual({ event: "agentInstalled", kind: "codex", entry, version: "2.0.0" });
    await runtime.close();
  });

  it("detects broken default entries without silently choosing a different copy", async () => {
    const { runtime, prefix, root } = await fixture();
    await rm(join(prefix, "node_modules", agentPackages.codex, agentEntries.codex));
    const second = join(root, "other-npm");
    const secondEntry = join(second, "node_modules", agentPackages.codex, agentEntries.codex);
    await mkdir(dirname(secondEntry), { recursive: true });
    await writeFile(secondEntry, 'console.log("2.0.0")');
    await writeFile(join(second, "node_modules", agentPackages.codex, "package.json"), JSON.stringify({ name: agentPackages.codex, version: "2.0.0" }));
    vi.stubEnv("PATH", prefix + delimiter + second);
    const statuses = await runtime.detect();
    expect(statuses.find(status => status.kind === "codex")).toMatchObject({ installed: false, installedButBroken: true, installationSource: "npm" });
    await expect(resolveCodexCommand()).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("preserves checked versions during local refresh, clearing stale results on registry failure", async () => {
    const { runtime } = await fixture();
    expect((await runtime.detect({}, true)).every(status => status.updateAvailable)).toBe(true);
    expect((await runtime.detect()).every(status => status.latestVersion === "2.0.0")).toBe(true);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect((await runtime.detect({}, true)).every(status => !status.latestVersion && !status.updateAvailable && status.latestError)).toBe(true);
    await runtime.close();
  });

  it("continues batch updates after one failure and emits settings only for verified successes", async () => {
    const { runtime, events, prefix } = await fixture();
    await runtime.detect({}, true);
    installation.run.mockImplementation(async (kind: "pi" | "codex" | "dsh") => {
      if (kind === "codex") throw new Error("download failed");
      return { entry: join(prefix, "node_modules", agentPackages[kind], agentEntries[kind]), version: "2.0.0", id: "install-record-id" };
    });
    expect(await runtime.installAll("update")).toEqual({ succeeded: 2, failures: ["codex: download failed"], warnings: [], cancelled: false });
    expect(installation.run.mock.calls.map(call => call[0])).toEqual(["pi", "codex", "dsh"]);
    const installed = events.filter(event => event.event === "agentInstalled");
    expect(installed).toHaveLength(2);
    expect(installed.every(event => !("id" in event))).toBe(true); // id is reserved for RPC responses.
    await runtime.close();
  });

  it("cancels the running batch and skips remaining downloads", async () => {
    const { runtime } = await fixture();
    await runtime.detect({}, true);
    installation.run.mockImplementation(async (_kind, _version, _root, signal: AbortSignal) => {
      runtime.cancelInstall();
      signal.throwIfAborted();
    });
    const result = await runtime.installAll("update");
    expect(result.cancelled).toBe(true);
    expect(installation.run).toHaveBeenCalledTimes(1);
    await runtime.close();
  });

  it("rejects overlapping installs and waits for cancellation before closing", async () => {
    const { runtime } = await fixture();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    installation.run.mockImplementation(async (_kind, _version, _root, signal: AbortSignal) => {
      entered();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))));
    });
    const pending = runtime.install("pi", "latest", "managed");
    const rejected = expect(pending).rejects.toThrow("cancelled");
    await started;
    await expect(runtime.install("codex")).rejects.toThrow("另一个安装");
    await runtime.close();
    await rejected;
  });

  it("resolves current DSH latest at install time while enforcing phone compatibility", async () => {
    const { runtime, prefix } = await fixture();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response('{"latest":"0.1.5-rc.3"}')));
    await runtime.detect({}, true);
    installation.run.mockResolvedValue({ version: "0.1.7-rc.1", entry: join(prefix, "node_modules", agentPackages.dsh, agentEntries.dsh) });
    await runtime.install("dsh", "latest");
    expect(installation.run.mock.calls[0]?.[1]).toBe("0.1.7-rc.1");
    await expect(runtime.install("dsh", "0.1.5-rc.3")).rejects.toThrow("手机接入需要");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"latest":"0.1.7-rc.2"}')));
    await runtime.updateAgent("dsh");
    expect(installation.run.mock.calls[1]?.[1]).toBe("0.1.7-rc.2");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(runtime.updateAgent("dsh")).rejects.toThrow("最新版本查询失败");
    expect(installation.run).toHaveBeenCalledTimes(2);
    await runtime.close();
  });

  it("finishes the DSH restart and provider synchronization before reporting installation done", async () => {
    const { runtime, prefix, root, events } = await fixture();
    await runtime.detect();
    const entry = join(prefix, "node_modules", agentPackages.dsh, agentEntries.dsh);
    installation.run.mockImplementation(async (_kind, _version, _root, _signal, progress) => {
      progress({ kind: "dsh", stage: "done", version: "2.0.0" });
      return { entry, version: "2.0.0" };
    });
    let restarted!: (value: boolean) => void;
    web.restart.mockImplementation(() => new Promise(resolve => { restarted = resolve; }));
    const pending = runtime.updateAgent("dsh");
    await vi.waitFor(() => expect(web.restart).toHaveBeenCalled());
    expect(web.restart.mock.calls[0]?.[0]).toMatchObject({ DSH_HOME: join(root, "dsh"), ORBIS_DSH_ENTRY: entry });
    expect(web.restart.mock.calls[0]?.[1]).toEqual({ command: process.execPath, prefixArgs: [entry], packageEntry: await realpath(entry) });
    expect(events.filter(event => event.event === "agentInstall").map(event => event.stage)).toEqual(["restarting"]);
    // A close/cancel arriving after commit must wait for adoption, rather than leave old code running.
    runtime.cancelInstall();
    expect((installation.run.mock.calls[0]![3] as AbortSignal).aborted).toBe(false);
    restarted(true);
    expect(await pending).toEqual({ entry, version: "2.0.0", restarted: true });
    expect(web.apply).toHaveBeenCalledWith(expect.objectContaining({ stop: web.stop }), expect.objectContaining({ DSH_HOME: join(root, "dsh") }));
    expect(web.stop).toHaveBeenCalledOnce();
    expect(events.filter(event => event.event === "agentInstall").map(event => event.stage)).toEqual(["restarting", "done"]);
    await runtime.close();
  });

  it("does not restart DSH after a failed or cancelled installation", async () => {
    const { runtime } = await fixture();
    installation.run.mockRejectedValueOnce(new Error("verification failed"));
    await expect(runtime.install("dsh", "2.0.0", "managed")).rejects.toThrow("verification failed");
    installation.run.mockImplementation(async (_kind, _version, _root, signal: AbortSignal) => {
      runtime.cancelInstall(); signal.throwIfAborted();
    });
    await expect(runtime.install("dsh", "2.0.0", "managed")).rejects.toThrow();
    expect(web.restart).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("keeps the verified selection and reports restart warnings separately in a batch", async () => {
    const { runtime, prefix, events } = await fixture();
    await runtime.detect({}, true);
    installation.run.mockImplementation(async (kind: "pi" | "codex" | "dsh") => ({
      entry: join(prefix, "node_modules", agentPackages[kind], agentEntries[kind]), version: "2.0.0",
    }));
    web.restart.mockRejectedValue(new Error("private-service-diagnostic"));
    const result = await runtime.installAll("update");
    expect(result).toMatchObject({ succeeded: 3, failures: [], cancelled: false });
    expect(result.warnings).toEqual([expect.stringContaining("后台未能自动就绪")]);
    expect(JSON.stringify(events)).not.toContain("private-service-diagnostic");
    expect(events).toContainEqual({ event: "agentInstalled", kind: "dsh", entry: process.env.ORBIS_DSH_ENTRY, version: "2.0.0" });
    expect(web.restart).toHaveBeenCalledOnce();
    expect(web.connect).not.toHaveBeenCalled();
    expect(events.filter(event => event.event === "agentInstall" && event.kind === "dsh").map(event => event.stage)).toEqual(["restarting", "restartFailed"]);
    await runtime.close();
  });

  it("does not start a Web service when DSH was not running", async () => {
    const { runtime, prefix } = await fixture();
    const entry = join(prefix, "node_modules", agentPackages.dsh, agentEntries.dsh);
    installation.run.mockResolvedValue({ entry, version: "2.0.0" });
    expect(await runtime.install("dsh", "2.0.0", "managed")).toMatchObject({ restarted: false });
    expect(web.ensure).not.toHaveBeenCalled();
    expect(web.connect).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("preserves active DSH background tasks during update and restarts automatically once idle", async () => {
    const { runtime, prefix, events } = await fixture();
    await runtime.detect();
    const entry = join(prefix, "node_modules", agentPackages.dsh, agentEntries.dsh);
    installation.run.mockResolvedValue({ entry, version: "2.0.0" });
    web.busy.mockResolvedValue(true);
    web.restart.mockResolvedValue(true);
    const updated = await runtime.updateAgent("dsh");
    expect(updated).toEqual({ entry, version: "2.0.0", deferredRestart: true });
    expect(web.restart).not.toHaveBeenCalled();
    expect(events.filter(event => event.event === "agentInstall" && event.kind === "dsh").map(event => event.stage)).toEqual(["restarting", "done"]);
    web.busy.mockResolvedValue(false);
    runtime.status();
    await vi.waitFor(() => expect(web.restart).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(web.apply).toHaveBeenCalledOnce());
    await runtime.close();
  });
});
