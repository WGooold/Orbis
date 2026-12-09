import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDirectory } from "../../../scripts/test-fixtures/temp-directory.js";
import { desktopInstallationCli, matchesWindowsPackageVersion, toWindowsStoreVersion, windowsDesktopCliCandidates, type WindowsDesktopDiscovery } from "./codex-desktop-cli.js";

async function fixture() {
  const root = await testDirectory(join(tmpdir(), "orbis-cli-match-"));
  const local = join(root, "Local");
  const install = join(root, "Program Files", "WindowsApps", "OpenAI.Codex_26.1106.6628.0_x64__test");
  const packaged = join(install, "app", "resources", "codex.exe");
  const discovery: WindowsDesktopDiscovery = { packages: [{ installLocation: install, packageFullName: "OpenAI.Codex_26.1106.6628.0_x64__test" }] };
  const file = async (path: string, value: string) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); return path; };
  await file(packaged, "current-cli");
  await file(join(dirname(packaged), "codex-code-mode-host.exe"), "current-helper");
  const copy = async (name: string, cli = "current-cli", helper: string | null = "current-helper") => {
    const path = await file(join(local, "OpenAI", "Codex", "bin", name, "codex.exe"), cli);
    if (helper !== null) await file(join(dirname(path), "codex-code-mode-host.exe"), helper);
    return path;
  };
  const options = { discover: async () => discovery, digestCacheFile: join(root, "state", "hashes.json") };
  return { root, local, packaged, discovery, options, file, copy };
}

describe("matching the launching Desktop's existing CLI", () => {
  // CODEX-DESKTOP-WIN-ENTRY-01: Host preflight may inherit the original native CLI after recovery.
  it("does not treat the inherited native CLI as the wrapper during Host preflight", async () => {
    const f = await fixture();
    const env = { LOCALAPPDATA: f.local, CODEX_CLI_PATH: f.packaged };
    expect(await windowsDesktopCliCandidates(env, f.options)).toEqual([]);
    expect((await windowsDesktopCliCandidates(env, { ...f.options, parentPid: 0 })).map(cli => cli.command)).toEqual([f.packaged]);
  });

  it("uses the actual GUI installation even when a newer package is registered", () => {
    const ancestor = join("C:/WindowsApps/OpenAI.Codex_26.1103.1.0_x64__test/app", "ChatGPT.exe");
    const newer = { installLocation: "C:/WindowsApps/new", packageFullName: "OpenAI.Codex_26.1106.1.0_x64__test" };
    expect(desktopInstallationCli({ ancestorExecutable: ancestor, packages: [newer] }, "26.1106.1.0"))
      .toBe(join(dirname(ancestor), "resources", "codex.exe"));
    expect(desktopInstallationCli({ packages: [newer] })).toBe(join(newer.installLocation, "app", "resources", "codex.exe"));
    const old = { installLocation: "C:/WindowsApps/old", packageFullName: "OpenAI.Codex_26.1103.1.0_x64__test" };
    expect(desktopInstallationCli({ packages: [newer, old] })).toBeUndefined();
    expect(desktopInstallationCli({ packages: [newer, old] }, "26.1103.1")).toBe(join(old.installLocation, "app", "resources", "codex.exe"));
  });

  // CODEX-DESKTOP-WIN-STAGE-01: 26.1117+ stamps 5-6 digit DDHHMM patches in --startup-client-info,
  // while MSIX encodes patch as (DD - 1) * 1440 + HH * 60 + MM to stay <= 65535.
  it("matches 5-6 digit Desktop client versions against their Windows Store MSIX encoding and Beta packages", () => {
    expect(toWindowsStoreVersion("26.1123.101703")).toBe("26.1123.13983.0");
    expect(toWindowsStoreVersion("26.1117.41037")).toBe("26.1117.4957.0");
    expect(toWindowsStoreVersion("26.305.21430")).toBe("26.305.2310.0");
    expect(toWindowsStoreVersion("26.1106.6628")).toBeUndefined();
    expect(matchesWindowsPackageVersion("26.1123.13983.0", "26.1123.101703")).toBe(true);
    const old = { installLocation: "C:/WindowsApps/old", packageFullName: "OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0" };
    const current = { installLocation: "C:/WindowsApps/current", packageFullName: "OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0" };
    expect(desktopInstallationCli({ packages: [old, current] }, "26.1123.101703"))
      .toBe(join(current.installLocation, "app", "resources", "codex.exe"));
    expect(desktopInstallationCli({ packages: [old, current] }, "26.1201.99999")).toBeUndefined();
    // A user with a single installed Codex (or CodexBeta) package is never rejected by an unexpected client version string.
    const beta = { installLocation: "C:/WindowsApps/beta", packageFullName: "OpenAI.CodexBeta_26.1123.13983.0_arm64__2p2nqsd0c76g0" };
    expect(desktopInstallationCli({ packages: [beta] }, "26.1201.99999"))
      .toBe(join(beta.installLocation, "app", "resources", "codex.exe"));
  });

  it("prefers a complete identical official copy, ignoring mtime and incomplete companions", async () => {
    const f = await fixture();
    const valid = await f.copy("valid");
    const stale = await f.copy("stale", "old-cli");
    await utimes(stale, new Date("2030-01-01"), new Date("2030-01-01"));
    await f.copy("missing", "current-cli", null);
    await f.copy("wrong-helper", "current-cli", "older-helper");
    const candidates = await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options);
    expect(candidates.map(cli => cli.command)).toEqual([valid, f.packaged]);
    expect(candidates.map(cli => cli.source)).toEqual(["desktop-cache", "desktop-package"]);
    expect(candidates[1]?.relocate).toBeUndefined();
    expect(await readdir(join(f.root, "state"))).toEqual(["hashes.json"]);
    expect(JSON.parse(await readFile(f.options.digestCacheFile, "utf8")).schema).toBe(1);
  });

  // CODEX-DESKTOP-WIN-STAGE-01: Codex Desktop `codexWindowsAppContainedCore` no longer populates
  // `%LOCALAPPDATA%\OpenAI\Codex\bin` during native launches; relocate on demand and prune after upgrades.
  it("stages the verified WindowsApps CLI into Orbis cache on demand, reuses it, and prunes stale copies on upgrade", async () => {
    const f = await fixture();
    await f.file(join(dirname(f.packaged), "rg.exe"), "bundled-rg");
    const env = { LOCALAPPDATA: f.local };
    const initial = await windowsDesktopCliCandidates(env, f.options);
    expect(initial.map(cli => cli.source)).toEqual(["desktop-package"]);
    expect(existsSync(join(f.local, "Orbis", "wrapper", "codex-cli"))).toBe(false);
    const relocated = await initial[0]?.relocate?.();
    expect(relocated?.source).toBe("orbis-cache");
    expect(await readFile(relocated!.command, "utf8")).toBe("current-cli");
    expect(await readFile(join(dirname(relocated!.command), "codex-code-mode-host.exe"), "utf8")).toBe("current-helper");
    expect(await readFile(join(dirname(relocated!.command), "rg.exe"), "utf8")).toBe("bundled-rg");
    const firstDir = dirname(relocated!.command);

    // Subsequent calls immediately prefer the verified Orbis cache without attaching another relocator.
    const next = await windowsDesktopCliCandidates(env, f.options);
    expect(next.map(cli => cli.source)).toEqual(["orbis-cache", "desktop-package"]);
    expect(next[0]?.command).toBe(relocated!.command);
    expect(next[1]?.relocate).toBeUndefined();

    // After a Desktop upgrade, the old staged directory is pruned and not reused.
    await f.file(f.packaged, "upgraded-cli");
    await f.file(join(dirname(f.packaged), "codex-code-mode-host.exe"), "upgraded-helper");
    const upgraded = await windowsDesktopCliCandidates(env, f.options);
    expect(upgraded.map(cli => cli.source)).toEqual(["desktop-package"]);
    expect(existsSync(firstDir)).toBe(false);
    expect(upgraded[0]?.relocate).toBeTypeOf("function");
  });

  it("revalidates hashes after upgrade and never selects the old cached runtime", async () => {
    const f = await fixture();
    await f.copy("old");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options))[0]?.source).toBe("desktop-cache");
    await f.file(f.packaged, "updated-cli");
    await f.file(join(dirname(f.packaged), "codex-code-mode-host.exe"), "updated-helper");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options)).map(cli => cli.command)).toEqual([f.packaged]);
    const updated = await f.copy("updated", "updated-cli", "updated-helper");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options))[0]?.command).toBe(updated);
    // A companion changed in place must invalidate the metadata cache too.
    await f.file(join(dirname(updated), "codex-code-mode-host.exe"), "corrupt-helper");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options)).map(cli => cli.command)).toEqual([f.packaged]);
  });

  it("falls through missing, stale or recursive pins; a matching explicit CLI stays first", async () => {
    const f = await fixture();
    const copy = await f.copy("valid");
    const env = { LOCALAPPDATA: f.local, ORBIS_CODEX_REAL: join(f.root, "missing.exe") };
    expect((await windowsDesktopCliCandidates(env, f.options))[0]?.command).toBe(copy);
    const launcher = await f.file(join(f.root, "Orbis", "codex-launcher.exe"), "wrapper");
    expect((await windowsDesktopCliCandidates({ ...env, ORBIS_CODEX_REAL: launcher }, f.options))[0]?.command).toBe(copy);
    const pin = await f.file(join(f.root, "custom", "codex.exe"), "explicit-cli");
    expect((await windowsDesktopCliCandidates({ ...env, ORBIS_CODEX_REAL: pin }, f.options))[0]?.command).toBe(copy);
    await f.file(pin, "current-cli");
    await f.file(join(dirname(pin), "codex-code-mode-host.exe"), "current-helper");
    expect((await windowsDesktopCliCandidates({ ...env, ORBIS_CODEX_REAL: pin }, f.options))[0]?.command).toBe(pin);
  });

  it("requires the separate code-mode helper and matches all shipped companions", async () => {
    const f = await fixture();
    const copy = await f.copy("valid");
    await f.file(join(dirname(f.packaged), "codex-command-runner.exe"), "runner");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options)).map(cli => cli.command)).toEqual([f.packaged]);
    await f.file(join(dirname(copy), "codex-command-runner.exe"), "runner");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, f.options))[0]?.command).toBe(copy);
    const pin = await f.file(join(f.root, "bare", "codex.exe"), "explicit");
    expect((await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local, ORBIS_CODEX_REAL: pin }, { ...f.options, requireCodeModeHost: true }))[0]?.command).toBe(copy);
  });

  it("does not pick an arbitrary cache or PATH binary when installation discovery is ambiguous", async () => {
    const f = await fixture();
    await f.copy("unverified");
    const log = vi.fn();
    expect(await windowsDesktopCliCandidates({ LOCALAPPDATA: f.local }, { discover: async () => ({ packages: [] }), log })).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("无法唯一确认"));
  });
});
