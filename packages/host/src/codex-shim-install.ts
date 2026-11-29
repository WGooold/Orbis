import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { isRegisteredWindowsDesktopCli } from "./codex-desktop-cli.js";
import { clearLaunchdEnvironment, readLaunchdEnvironment, writeLaunchdEnvironment } from "./codex-desktop-macos.js";

const execFileAsync = promisify(execFile);
function orbisBin(): string { return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Orbis", "bin"); }
/** Windows 上 Orbis 生成的终端命令（`codex.cmd`、`pi.cmd`）所在目录。 */
export function orbisBinDirectory(): string { return orbisBin(); }
function shimPath(): string { return join(orbisBin(), "codex.cmd"); }
function manifestPath(): string { return join(orbisBin(), "codex-shim.json"); }

/** 机器 PATH 里的 Orbis 终端入口；用 `%LOCALAPPDATA%` 让同一项对每个用户各自展开。 */
const MACHINE_PATH_ENTRY = "%LOCALAPPDATA%\\Orbis\\bin";
const MACHINE_ENVIRONMENT_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

export function renderCodexShim(runtimeRoot: string): string {
  const escapedRuntime = resolve(runtimeRoot).replace(/"/gu, "");
  return [
    "@echo off",
    "setlocal",
    `set "ORBIS_CODEX_RUNTIME=${escapedRuntime}"`,
    `"%ORBIS_CODEX_RUNTIME%\\node\\node.exe" "%ORBIS_CODEX_RUNTIME%\\packages\\host\\dist\\codex-shim.js" %*`,
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");
}

export async function installCodexShim(runtimeRoot: string): Promise<void> {
  const prior = await readFile(shimPath(), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (prior && !prior.includes("ORBIS_CODEX_RUNTIME=")) throw new Error("Orbis bin 中已有非 Orbis 的 codex.cmd，未覆盖");
  await access(join(runtimeRoot, "node", "node.exe"));
  await access(join(runtimeRoot, "packages", "host", "dist", "codex-shim.js"));
  const current = await readUserPath();
  await mkdir(orbisBin(), { recursive: true });
  await writeFile(shimPath(), renderCodexShim(runtimeRoot), "utf8");
  await writeFile(manifestPath(), `${JSON.stringify({ version: 1, bin: orbisBin(), runtimeRoot: resolve(runtimeRoot) }, null, 2)}\n`, "utf8");
  await updateUserPath(current, path => [orbisBin(), ...path.filter(entry => !samePath(entry, orbisBin()))]);
}

export async function uninstallCodexShim(): Promise<void> {
  await removeCodexDesktopEntry();
  // 同一目录里的 `pi.cmd`（见 pi-command.ts）随卸载一起移除；只删带 Orbis 标记的那份。
  const piCommand = join(orbisBin(), "pi.cmd");
  if ((await readFile(piCommand, "utf8").catch(() => "")).includes("orbis-pi-command")) await rm(piCommand, { force: true });
  const current = await readUserPath();
  await updateUserPath(current, path => path.filter(entry => !samePath(entry, orbisBin())));
  // 提权失败不该让卸载失败：临时 PATH 项没了，杀余的机器 PATH 项只是指向不存在的目录。
  await dropOrbisFromMachinePath().catch(() => {});
  const owned = await readFile(shimPath(), "utf8").catch(() => "");
  if (owned.includes("ORBIS_CODEX_RUNTIME=")) await rm(shimPath(), { force: true });
  await rm(manifestPath(), { force: true });
}

export type CodexTerminalIntegration = {
  state: "enabled" | "pending" | "repair" | "disabled";
  detail: string;
  /** 机器 PATH 抢在用户 PATH 前面：只有一次提权能修，所以交给设置页的用户确认。 */
  needsElevation?: boolean;
};
export async function codexShimStatus(expectedRuntimeRoot?: string): Promise<CodexTerminalIntegration> {
  if (process.platform !== "win32") return { state: "disabled", detail: "macOS 使用原生终端，不需要 PATH shim" };
  let manifest: { runtimeRoot?: unknown };
  let script: string;
  try {
    script = await readFile(shimPath(), "utf8");
    manifest = JSON.parse(await readFile(manifestPath(), "utf8")) as { runtimeRoot?: unknown };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { state: "disabled", detail: "尚未启用终端接入" };
    return { state: "repair", detail: "终端接入文件不可读，请修复" };
  }
  if (typeof manifest.runtimeRoot !== "string" || script !== renderCodexShim(manifest.runtimeRoot)
    || expectedRuntimeRoot && !samePath(manifest.runtimeRoot, expectedRuntimeRoot)
    || !await exists(join(manifest.runtimeRoot, "node", "node.exe"))
    || !await exists(join(manifest.runtimeRoot, "packages", "host", "dist", "codex-shim.js"))) {
    return { state: "repair", detail: "终端入口与当前安装不一致，请修复" };
  }
  try {
    const userPath = await readUserPath();
    if (!samePath(userPath[0] ?? "", orbisBin())) return { state: "repair", detail: "用户 PATH 未优先指向 Orbis，请修复" };
    const first = await firstCodexOnPath(process.env.Path ?? process.env.PATH ?? "");
    if (first && samePath(first, shimPath())) return { state: "enabled", detail: "当前终端已解析到 Orbis" };
    if ((process.env.Path ?? process.env.PATH ?? "").split(";").some(entry => samePath(entry, orbisBin()))) {
      // 用户 PATH 已经排好了，所以抢先的只能是系统 PATH（机器 PATH 永远排在用户 PATH 前）。
      // 已经修过就只是当前进程还没重读环境变量。
      const freshFirst = await firstCodexOnPath([...await readRegistryPath(MACHINE_ENVIRONMENT_KEY), ...userPath].join(";"));
      if (freshFirst !== undefined && samePath(freshFirst, shimPath())) return { state: "pending", detail: "已调整系统 PATH 顺序；重新打开终端后生效" };
      return { state: "repair", detail: `系统 PATH 里的 ${first ?? "其他入口"} 抢先于 Orbis`, needsElevation: true };
    }
    return { state: "pending", detail: "已写入用户 PATH；请重新打开终端后检查 codex 命中位置" };
  } catch {
    return { state: "repair", detail: "无法读取用户 PATH，请检查权限" };
  }
}

async function firstCodexOnPath(path: string): Promise<string | undefined> {
  for (const dir of splitPath(path)) {
    const expanded = expandVariables(dir);
    for (const ext of [".COM", ".EXE", ".BAT", ".CMD"]) {
      const candidate = join(expanded.replace(/^"|"$/gu, ""), `codex${ext.toLowerCase()}`);
      if (await exists(candidate)) return candidate;
    }
  }
  return undefined;
}
async function exists(path: string): Promise<boolean> { try { await access(path); return true; } catch { return false; } }
function expandVariables(value: string): string {
  return value.replace(/%([^%]+)%/gu, (_, name: string) =>
    Object.entries(process.env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? `%${name}%`);
}

/** 通知已运行的资源管理器／终端重新读取环境变量。失败无害：新进程总会读到新值。 */
const ENVIRONMENT_BROADCAST = 'Add-Type -Namespace Orbis -Name EnvNotify -MemberDefinition \'[DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, int msg, System.IntPtr wp, string lp, int flags, int timeout, out System.IntPtr result);\'; $result = [IntPtr]::Zero; [void][Orbis.EnvNotify]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [IntPtr]::Zero, "Environment", 2, 5000, [ref]$result)';

/**
 * Windows 的有效 PATH 是「机器 PATH + 用户 PATH」，所以机器 PATH 里任何 codex
 * （例如 nvm 写进 HKLM 的 `C:\nvm4w\nodejs`）都排在用户 PATH 的 Orbis shim 之前，
 * 用户 PATH 排第一也没用。机器 PATH 在 HKLM 下，只能提权改写一次；把 Orbis bin
 * 放到机器 PATH 最前，shim 才是任何终端里 `codex` 的第一个命中。
 *
 * 已经命中 shim、或机器 PATH 里已经有这一项时什么都不做，所以重复点修复是安全的。
 * 返回值表示这次是否真的改了机器 PATH（改完要重开终端才看得到）。
 */
export async function ensureCodexShimWinsPath(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const first = await firstCodexOnPath(process.env.Path ?? process.env.PATH ?? "");
  if (first !== undefined && samePath(first, shimPath())) return false;
  if (await machinePathHasOrbisBin()) return false;
  await runElevatedPathChange("add");
  return true;
}

/** 卸载时把机器 PATH 里的这一项拿掉；本来就没改过就不提权。 */
async function dropOrbisFromMachinePath(): Promise<void> {
  if (process.platform !== "win32") return;
  if (!await machinePathHasOrbisBin()) return;
  await runElevatedPathChange("remove");
}

async function machinePathHasOrbisBin(): Promise<boolean> {
  const entries = await readRegistryPath(MACHINE_ENVIRONMENT_KEY);
  return entries.some(entry => samePath(expandVariables(entry), orbisBin()));
}

async function runElevatedPathChange(action: "add" | "remove"): Promise<void> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$entry = '${MACHINE_PATH_ENTRY}'`,
    `$key = '${MACHINE_ENVIRONMENT_KEY.replace(/^HKLM/u, "HKLM:")}'`,
    "$target = [Environment]::ExpandEnvironmentVariables($entry)",
    "$current = (Get-ItemProperty -Path $key -Name Path).Path",
    "$kept = @($current -split ';' | Where-Object { $_.Trim() } | Where-Object { [Environment]::ExpandEnvironmentVariables($_.Trim()) -ne $target })",
    `$next = if ($${action === "add" ? "true" : "false"}) { @($entry) + $kept } else { @($kept) }`,
    "if (($next -join ';') -eq $current) { exit 0 }",
    "Set-ItemProperty -Path $key -Name Path -Value ($next -join ';') -Type ExpandString",
    // 广播只是尽力而为：注册表已经改好了，通知失败不该让整次修复报失败。
    `try { ${ENVIRONMENT_BROADCAST} } catch { }`,
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const launcher = `$ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'; exit $p.ExitCode`;
  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", launcher], { windowsHide: true, timeout: 120_000 });
  } catch {
    throw new Error("需要管理员权限才能把 Orbis 终端入口放到系统 PATH 最前，本次操作已取消");
  }
}

async function updateUserPath(current: string[], update: (path: string[]) => string[]): Promise<void> {
  const next = update(current);
  if (next.join(";") === current.join(";")) return;
  if (next.length === 0) {
    await execFileAsync("reg.exe", ["delete", "HKCU\\Environment", "/v", "Path", "/f"], { windowsHide: true });
  } else {
    await execFileAsync("reg.exe", ["add", "HKCU\\Environment", "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", next.join(";"), "/f"], { windowsHide: true });
  }
  await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ENVIRONMENT_BROADCAST], { windowsHide: true, timeout: 10_000 }).catch(() => {});
}

/** 把 Orbis bin 放进用户 PATH（已在就不动）；`pi.cmd` 与 `codex.cmd` 共用这一项。 */
export async function ensureOrbisBinOnUserPath(): Promise<void> {
  if (process.platform !== "win32") return;
  await mkdir(orbisBin(), { recursive: true });
  const current = await readUserPath();
  if (current.some(entry => samePath(expandVariables(entry), orbisBin()))) return;
  await updateUserPath(current, path => [...path, orbisBin()]);
}

async function readUserPath(): Promise<string[]> {
  return await readRegistryPath("HKCU\\Environment");
}
async function readRegistryPath(key: string): Promise<string[]> {
  const { stdout } = await execFileAsync("reg.exe", ["query", key], { windowsHide: true });
  const match = stdout.match(/^\s*Path\s+REG_\w+\s+(.*)$/imu);
  return match ? splitPath(match[1]!) : [];
}
function splitPath(value: string): string[] { return value.split(";").map(entry => entry.trim()).filter(Boolean); }

/**
 * 「用户自己打开 Codex Desktop」的接入入口。
 *
 * 桌面版在 Windows 上永远用 stdio 起它自己的 app-server，而它认一个 CLI 覆盖环境变量
 * `CODEX_CLI_PATH`（asar 里的 `gc()`）。把它指到包装器，用户从开始菜单直接打开桌面版也
 * 会被包装——不依赖 Orbis 拉起，也不分先后顺序。
 */
export const CODEX_DESKTOP_ENTRY_NAME = "CODEX_CLI_PATH";

export type CodexDesktopEntry =
  | { state: "enabled"; detail: string }
  /** 变量已被别人占用：绝不覆盖，只报告（与机器 PATH 冲突同一处理方式）。 */
  | { state: "foreign"; detail: string }
  | { state: "unsupported"; detail: string };

/** 这个值像不像 Orbis 自己的桌面版包装器入口（接管与卸载都靠它判断）。 */
export function looksLikeOrbisWrapperEntry(value: string): boolean {
  const normalized = value.trim().replaceAll("/", "\\").toLowerCase();
  return (normalized.endsWith("\\codex-launcher.exe") || normalized.endsWith("\\codex-launcher")) && normalized.includes("\\orbis");
}

/**
 * 读到的当前值与目标不一致时该怎么办。纯函数：不碰注册表，便于把规则钉在测试里。
 */
export function codexDesktopEntryDecision(current: string | undefined, launcher: string, platform: NodeJS.Platform = process.platform): { state: "enabled" | "foreign"; write?: string; detail: string } {
  const value = current?.trim() ?? "";
  const ready = platform === "darwin" ? "从程序坞或启动台直接打开 Codex Desktop 即可接入" : "从开始菜单直接打开 Codex Desktop 即可接入";
  if (value.length === 0) return { state: "enabled", write: launcher, detail: ready };
  if (samePath(value, launcher)) return { state: "enabled", detail: ready };
  if (looksLikeOrbisWrapperEntry(value)) return { state: "enabled", write: launcher, detail: "包装器位置已更新，已重新指向" };
  return { state: "foreign", detail: `${CODEX_DESKTOP_ENTRY_NAME} 已被其他程序占用（${value}），未改动` };
}

type WindowsEntry = { raw: string; kind: "String" | "ExpandString"; value: string };
type WindowsEntryRequest = { action: "read" }
  | { action: "register"; expected: WindowsEntry | null; launcher: string; preserveOriginal: boolean }
  | { action: "suspend"; expected: WindowsEntry };

// Keep the displaced value out of the environment. Preserve its registry type as well as its text.
const WINDOWS_ENTRY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($requestJson)) | ConvertFrom-Json
$registry = [Microsoft.Win32.Registry]::CurrentUser
$name = '${CODEX_DESKTOP_ENTRY_NAME}'
$environment = $registry.OpenSubKey('Environment', ($request.action -ne 'read'))
function Read-CliEntry($key) {
    if ($null -eq $key) { return $null }
    $raw = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $raw) {
        if ($key.GetValueNames() -contains $name) { throw 'Unable to read CODEX_CLI_PATH' }
        return $null
    }
    $kind = $key.GetValueKind($name).ToString()
    if ($kind -notin @('String', 'ExpandString')) { throw 'Invalid CODEX_CLI_PATH registry type' }
    $value = if ($kind -eq 'ExpandString') { [Environment]::ExpandEnvironmentVariables($raw) } else { $raw }
    return @{ raw = $raw; kind = $kind; value = $value }
}
function Test-SameEntry($left, $right) {
    return [object]::Equals($left.raw, $right.raw) -and [object]::Equals($left.kind, $right.kind)
}
$current = Read-CliEntry $environment
if ($request.action -eq 'read') {
    @{ entry = $current } | ConvertTo-Json -Compress
    exit 0
}
if (-not (Test-SameEntry $current $request.expected)) { throw 'CODEX_CLI_PATH changed' }
$backupPath = 'Software\Orbis\CodexDesktop'
$backup = $registry.OpenSubKey($backupPath, $true)
if ($request.action -eq 'register') {
    if ($request.preserveOriginal) {
        if ($null -eq $backup) { $backup = $registry.CreateSubKey($backupPath) }
        $backup.SetValue($name, $current.raw, [Microsoft.Win32.RegistryValueKind]$current.kind)
    } elseif ($null -ne $backup -and [string]::IsNullOrWhiteSpace($current.value)) {
        $backup.DeleteValue($name, $false)
    }
    $next = @{ raw = $request.launcher; kind = 'String' }
} else {
    $next = Read-CliEntry $backup
}
if ($null -eq $environment) { $environment = $registry.CreateSubKey('Environment') }
if (-not (Test-SameEntry (Read-CliEntry $environment) $current)) { throw 'CODEX_CLI_PATH changed' }
if ($null -eq $next) { $environment.DeleteValue($name, $false) }
else { $environment.SetValue($name, $next.raw, [Microsoft.Win32.RegistryValueKind]$next.kind) }
if (-not (Test-SameEntry (Read-CliEntry $environment) $next)) { throw 'CODEX_CLI_PATH write did not take effect' }
if ($request.action -eq 'suspend' -and $null -ne $backup) {
    try { $backup.DeleteValue($name, $false) } catch { }
}
`;

async function runWindowsEntry(request: WindowsEntryRequest): Promise<string> {
  const json = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
  const script = `$requestJson = '${json}'\n${WINDOWS_ENTRY_SCRIPT}`;
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 10_000 });
  return stdout;
}

async function readWindowsEntry(): Promise<WindowsEntry | undefined> {
  const stdout = await runWindowsEntry({ action: "read" });
  const { entry } = JSON.parse(stdout.trim()) as { entry: WindowsEntry | null };
  if (entry === null) return undefined;
  if (typeof entry?.value !== "string" || typeof entry.raw !== "string" || !["String", "ExpandString"].includes(entry.kind)) {
    throw new Error("无法读取 CODEX_CLI_PATH");
  }
  return entry;
}

async function updateWindowsEntry(request: Exclude<WindowsEntryRequest, { action: "read" }>): Promise<void> {
  await runWindowsEntry(request);
  // Registry writes are verified before the best-effort notification to Explorer.
  await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ENVIRONMENT_BROADCAST], { windowsHide: true, timeout: 10_000 }).catch(() => {});
}

/** 幂等地把桌面版接入入口指向包装器。 */
export async function ensureCodexDesktopEntry(launcher: string): Promise<CodexDesktopEntry> {
  if (process.platform === "darwin") return ensureMacCodexDesktopEntry(launcher);
  if (process.platform !== "win32") return { state: "unsupported", detail: "Codex Desktop 只支持 Windows 与 macOS" };
  let current: WindowsEntry | undefined;
  try { current = await readWindowsEntry(); }
  catch { return { state: "foreign", detail: "无法读取用户环境变量 CODEX_CLI_PATH，未改动桌面入口" }; }
  let decision = codexDesktopEntryDecision(current?.value, launcher);
  // CODEX-DESKTOP-WIN-ENTRY-01: the current Store package's CLI is a reversible native entry.
  const preserveOriginal = decision.state === "foreign" && current !== undefined && await isRegisteredWindowsDesktopCli(current.value);
  if (preserveOriginal) decision = codexDesktopEntryDecision(undefined, launcher);
  if (decision.write !== undefined) {
    try { await updateWindowsEntry({ action: "register", expected: current ?? null, launcher: decision.write, preserveOriginal }); }
    catch { return { state: "foreign", detail: `无法登记用户环境变量 ${CODEX_DESKTOP_ENTRY_NAME}` }; }
  }
  return { state: decision.state, detail: decision.detail };
}

/** Uninstall and recovery both restore any displaced native entry, without touching a foreign one. */
export async function removeCodexDesktopEntry(): Promise<void> {
  await suspendCodexDesktopEntry().catch(() => {});
}

/** A failed registry read must never count as an absent user override. */
export async function readWindowsCodexDesktopEntry(): Promise<string | undefined> {
  return (await readWindowsEntry())?.value || undefined;
}

/** Recovery must report a failed write rather than silently claiming native launch is restored. */
export async function suspendCodexDesktopEntry(expectedLauncher?: string): Promise<void> {
  if (process.platform === "darwin") {
    const current = await readLaunchdEnvironment(CODEX_DESKTOP_ENTRY_NAME);
    const entry = current ?? expectedLauncher;
    if (entry === undefined) return;
    if (!looksLikeOrbisWrapperEntry(entry)) throw new Error("CODEX_CLI_PATH 不是 Orbis 入口，未修改");
    if (expectedLauncher !== undefined && entry !== expectedLauncher) throw new Error("CODEX_CLI_PATH 已改变，未修改");
    await clearLaunchdEnvironment(CODEX_DESKTOP_ENTRY_NAME, entry);
    return;
  }
  if (process.platform !== "win32") return;
  const current = await readWindowsEntry();
  if (!current?.value) return;
  if (!looksLikeOrbisWrapperEntry(current.value)) {
    // A repeated native recovery may find the original Store path already restored.
    if (expectedLauncher === undefined && await isRegisteredWindowsDesktopCli(current.value)) return;
    throw new Error("CODEX_CLI_PATH 不是 Orbis 入口，未修改");
  }
  if (expectedLauncher !== undefined && !samePath(current.value, expectedLauncher)) throw new Error("CODEX_CLI_PATH 已改变，未修改");
  await updateWindowsEntry({ action: "suspend", expected: current });
}
/**
 * macOS 的入口在 launchd 用户会话里：从程序坞、启动台、Finder 打开的应用都从这里继承环境。
 * launcher 没写出来时绝不写入口——指向不存在的文件虽然会被桌面版忽略，但会让诊断说谎。
 */
async function ensureMacCodexDesktopEntry(launcher: string): Promise<CodexDesktopEntry> {
  if (!existsSync(launcher)) return { state: "unsupported", detail: `Orbis 包装器 launcher 未就位（${launcher}）；Codex Desktop 暂时无法接入` };
  let current: string | undefined;
  try { current = await readLaunchdEnvironment(CODEX_DESKTOP_ENTRY_NAME); }
  catch { return { state: "foreign", detail: "无法读取 launchd 环境变量 CODEX_CLI_PATH，未改动桌面入口" }; }
  const decision = codexDesktopEntryDecision(current, launcher, "darwin");
  // 已经是我们的值也重写一次：它同时保证登录项（LaunchAgent）存在且一致。
  const write = decision.write ?? (decision.state === "enabled" ? launcher : undefined);
  if (write !== undefined) {
    try { await writeLaunchdEnvironment(CODEX_DESKTOP_ENTRY_NAME, write); }
    catch { return { state: "foreign", detail: `无法写入 launchd 环境变量 ${CODEX_DESKTOP_ENTRY_NAME}；Codex Desktop 需由 Orbis 打开才能接入` }; }
  }
  return { state: decision.state, detail: decision.detail };
}

function samePath(left: string, right: string): boolean {
  return resolve(left).replaceAll("/", "\\").replace(/[\\]+$/u, "").toLowerCase()
    === resolve(right).replaceAll("/", "\\").replace(/[\\]+$/u, "").toLowerCase();
}

if (process.argv[1]?.endsWith("codex-shim-install.js") === true) {
  const option = process.argv[2];
  const operation = option === "--uninstall" ? uninstallCodexShim() : option === "--install" && process.argv[3]
    ? installCodexShim(process.argv[3])
    : Promise.reject(new Error("Usage: codex-shim-install --install <runtime-root> | --uninstall"));
  operation.catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
