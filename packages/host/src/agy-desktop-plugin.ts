import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const AGY_DESKTOP_PLUGIN_NAME = "orbis-agy-desktop";
export const AGY_DESKTOP_SIDECAR_ID = `${AGY_DESKTOP_PLUGIN_NAME}/bridge`;
const MANAGED_STAMP_FILE = ".orbis-managed.json";
export const AGY_DESKTOP_PLUGIN_SCHEMA_VERSION = 7;
const PLUGIN_SCHEMA_VERSION = AGY_DESKTOP_PLUGIN_SCHEMA_VERSION;

export interface AgyDesktopPaths {
  readonly geminiConfigDir: string;
  readonly antigravityDataDir: string;
  readonly pluginDir: string;
  readonly endpointFile: string;
  readonly configFile: string;
}

export interface AgyDesktopInstallDetection {
  readonly installed: boolean;
  readonly appPath?: string | undefined;
  readonly dataDirExists: boolean;
  readonly agentapiPath?: string | undefined;
}

export class AgyDesktopPluginConflictError extends Error {
  constructor(readonly pluginDir: string) {
    super(`检测到非 Orbis 管理的同名插件目录：${pluginDir}`);
    this.name = "AgyDesktopPluginConflictError";
  }
}

export function resolveAgyDesktopPaths(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  geminiConfigDir?: string;
  antigravityDataDir?: string;
}): AgyDesktopPaths {
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? (process.platform === "win32" ? env.USERPROFILE || homedir() : env.HOME || homedir());
  const geminiConfigDir = resolve(
    options?.geminiConfigDir ?? env.ORBIS_AGY_DESKTOP_CONFIG_DIR ?? join(home, ".gemini", "config"),
  );
  const antigravityDataDir = resolve(
    options?.antigravityDataDir ?? env.ORBIS_AGY_DESKTOP_DATA_DIR ?? join(home, ".gemini", "antigravity"),
  );
  const pluginDir = join(geminiConfigDir, "plugins", AGY_DESKTOP_PLUGIN_NAME);
  return {
    geminiConfigDir,
    antigravityDataDir,
    pluginDir,
    endpointFile: join(pluginDir, "runtime", "bridge-endpoint.json"),
    configFile: join(geminiConfigDir, "config.json"),
  };
}

export function candidateAgyDesktopAppPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = platform === "win32" ? env.USERPROFILE || homedir() : env.HOME || homedir(),
): string[] {
  const explicit = env.ORBIS_AGY_DESKTOP_APP?.trim();
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app",
      join(home, "Applications", "Antigravity.app"),
    );
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    candidates.push(
      win32.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      win32.join(localAppData, "Antigravity", "Antigravity.exe"),
      win32.join(programFiles, "Antigravity", "Antigravity.exe"),
      win32.join(programFilesX86, "Antigravity", "Antigravity.exe"),
      "D:\\Antigravity\\Antigravity.exe",
      "D:\\Programs\\Antigravity\\Antigravity.exe",
      "E:\\Antigravity\\Antigravity.exe",
      "E:\\Programs\\Antigravity\\Antigravity.exe",
    );
  } else {
    candidates.push(
      "/usr/bin/antigravity",
      "/usr/local/bin/antigravity",
      "/opt/Antigravity/antigravity",
      join(home, ".local", "bin", "antigravity"),
    );
  }
  return candidates;
}

export function inferAppPathFromAgentApiWrapper(wrapperContent: string): string | undefined {
  // 1. Windows batch wrapper: "...\resources\bin\language_server.exe" agentapi %*
  const winMatch = /["']?([^"'\r\n]+?[\\/]resources[\\/]bin[\\/]language_server\.exe)["']?/iu.exec(wrapperContent);
  if (winMatch?.[1]) {
    const lsPath = winMatch[1].trim();
    const appRoot = lsPath.includes("\\")
      ? win32.resolve(win32.dirname(lsPath), "..", "..")
      : resolve(dirname(lsPath), "..", "..");
    return lsPath.includes("\\") ? win32.join(appRoot, "Antigravity.exe") : join(appRoot, "Antigravity.exe");
  }
  // 2. macOS .app bundle wrapper: exec "/.../Antigravity.app/Contents/Resources/bin/language_server" agentapi "$@"
  const macMatch = /["']?([^"'\r\n]+?\.app)[\\/]Contents[\\/]Resources[\\/]bin[\\/]language_server(?:\b|["'])/iu.exec(
    wrapperContent,
  );
  if (macMatch?.[1]) {
    return macMatch[1].trim();
  }
  // 3. Linux bundle wrapper: exec "/.../resources/bin/language_server" agentapi "$@"
  const linuxMatch = /["']?([^"'\r\n]+?)[\\/]resources[\\/]bin[\\/]language_server(?:\b|["'])/iu.exec(wrapperContent);
  if (linuxMatch?.[1]) {
    const root = linuxMatch[1].trim().replace(/\\/gu, "/");
    if (existsSync(posix.join(root, "antigravity"))) return posix.join(root, "antigravity");
    if (existsSync(posix.join(root, "Antigravity"))) return posix.join(root, "Antigravity");
    return posix.join(root, "antigravity");
  }
  return undefined;
}

async function detectMacSpotlightAppPath(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/mdfind",
      ["kMDItemCFBundleIdentifier == 'com.google.antigravity' || kMDItemFSName == 'Antigravity.app'"],
      { timeout: 2_000, maxBuffer: 256 * 1024 },
    );
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line.endsWith(".app") && existsSync(line)) return line;
    }
  } catch {
    // Ignore Spotlight unavailability.
  }
  return undefined;
}

export async function isAgyDesktopProcessRunning(options?: {
  platform?: NodeJS.Platform;
}): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform !== process.platform) return false;
  try {
    if (platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist.exe",
        ["/FI", "IMAGENAME eq Antigravity.exe", "/NH"],
        { timeout: 2_500, windowsHide: true, maxBuffer: 256 * 1024 },
      );
      return /Antigravity\.exe/iu.test(stdout);
    }
    if (platform === "darwin") {
      const { stdout } = await execFileAsync(
        "/usr/bin/pgrep",
        ["-f", "Antigravity\\.app/Contents/MacOS/"],
        { timeout: 2_000, maxBuffer: 64 * 1024 },
      );
      return Boolean(stdout.trim());
    }
    const { stdout } = await execFileAsync(
      "pgrep",
      ["-x", "antigravity"],
      { timeout: 2_000, maxBuffer: 64 * 1024 },
    );
    return Boolean(stdout.trim());
  } catch {
    return false;
  }
}

async function detectWindowsRegistryAppPath(): Promise<string | undefined> {
  const keys = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  for (const key of keys) {
    try {
      const { stdout } = await execFileAsync("reg.exe", ["query", key, "/s", "/f", "Antigravity"], {
        timeout: 2_500,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      });
      const iconMatch = /DisplayIcon\s+REG_SZ\s+["']?([^"'\r\n,]+?Antigravity\.exe)/iu.exec(stdout);
      if (iconMatch?.[1] && existsSync(iconMatch[1].trim())) {
        return iconMatch[1].trim();
      }
      const uninstMatch = /UninstallString\s+REG_SZ\s+"([^"\r\n]+?)[\\/]Uninstall Antigravity\.exe"/iu.exec(stdout);
      if (uninstMatch?.[1]) {
        const candidate = win32.join(uninstMatch[1].trim(), "Antigravity.exe");
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // Ignore registry lookup errors.
    }
  }
  return undefined;
}

export async function detectAgyDesktopInstall(options?: {
  paths?: AgyDesktopPaths;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<AgyDesktopInstallDetection> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const paths = options?.paths ?? resolveAgyDesktopPaths({ env, ...(options?.homeDir ? { homeDir: options.homeDir } : {}) });
  const appCandidates = candidateAgyDesktopAppPaths(platform, env, options?.homeDir);
  let appPath: string | undefined;
  for (const candidate of appCandidates) {
    if (existsSync(candidate)) {
      appPath = candidate;
      break;
    }
  }
  const agentapiCandidates = platform === "win32"
    ? [
        join(paths.antigravityDataDir, "bin", "agentapi.bat"),
        join(paths.antigravityDataDir, "bin", "agentapi.cmd"),
        join(paths.antigravityDataDir, "bin", "agentapi.exe"),
        join(paths.antigravityDataDir, "bin", "agentapi"),
      ]
    : [join(paths.antigravityDataDir, "bin", "agentapi")];
  let agentapiPath: string | undefined;
  for (const candidate of agentapiCandidates) {
    if (existsSync(candidate)) {
      const info = await stat(candidate).catch(() => undefined);
      if (info && info.isFile() && info.size > 0 && info.size <= 16_384) {
        const wrapperText = await readFile(candidate, "utf8").catch(() => "");
        const targetMatch =
          /["']?([^"'\r\n]+?[\\/](?:Resources|resources)[\\/]bin[\\/]language_server(?:\.exe)?)["']?/iu.exec(
            wrapperText,
          );
        if (targetMatch?.[1] && !existsSync(targetMatch[1].trim())) {
          // Stale wrapper left behind after Antigravity.app / Antigravity.exe was uninstalled.
          continue;
        }
      }
      agentapiPath = candidate;
      break;
    }
  }
  if (!appPath && agentapiPath) {
    const info = await stat(agentapiPath).catch(() => undefined);
    if (info && info.isFile() && info.size > 0 && info.size <= 16_384) {
      const wrapperText = await readFile(agentapiPath, "utf8").catch(() => "");
      const inferred = inferAppPathFromAgentApiWrapper(wrapperText);
      if (inferred && existsSync(inferred)) {
        appPath = inferred;
      }
    }
  }
  if (!appPath && platform === "win32" && platform === process.platform) {
    appPath = await detectWindowsRegistryAppPath();
  }
  if (!appPath && platform === "darwin" && platform === process.platform) {
    appPath = await detectMacSpotlightAppPath();
  }
  const dataDirExists = await stat(paths.antigravityDataDir).then(s => s.isDirectory(), () => false);
  const summariesExists = existsSync(join(paths.antigravityDataDir, "conversation_summaries.db"));
  return {
    installed: Boolean(appPath || summariesExists || (dataDirExists && agentapiPath)),
    ...(appPath ? { appPath } : {}),
    dataDirExists,
    ...(agentapiPath ? { agentapiPath } : {}),
  };
}

export async function launchAgyDesktopApp(options?: {
  appPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const detected = options?.appPath ?? (await detectAgyDesktopInstall({ platform, env, ...(options?.homeDir ? { homeDir: options.homeDir } : {}) })).appPath;
  if (!detected) {
    throw new Error("未找到本机 Antigravity Desktop 应用程序，请先手动打开 Antigravity App");
  }
  options?.signal?.throwIfAborted();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = platform === "darwin" && detected.endsWith(".app")
      ? spawn("/usr/bin/open", ["-g", "-a", detected], { stdio: "ignore", env })
      : spawn(detected, [], { detached: true, stdio: "ignore", windowsHide: false, env });
    child.once("error", rejectPromise);
    if (platform === "darwin" && detected.endsWith(".app")) {
      child.once("exit", code => {
        if (code === 0) resolvePromise();
        else rejectPromise(new Error(`open Antigravity.app exited with code ${code ?? "null"}`));
      });
    } else {
      child.once("spawn", () => {
        child.unref();
        resolvePromise();
      });
    }
  });
}

async function atomicWriteText(targetPath: string, content: string, mode?: number): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.orbis-tmp-${process.pid}-${Math.random().toString(36).slice(2, 9)}`;
  await writeFile(tempPath, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
  if (mode !== undefined && process.platform !== "win32") {
    await chmod(tempPath, mode).catch(() => {});
  }
  await rename(tempPath, targetPath);
}

function buildPluginManifestJson(): string {
  return JSON.stringify(
    {
      $schema: "https://antigravity.google/schemas/v1/plugin.json",
      name: AGY_DESKTOP_PLUGIN_NAME,
      displayName: "Orbis Antigravity Desktop Bridge",
      version: "1.0.0",
      description: "Bridges live Antigravity Desktop sessions, tool approvals, questionnaires, and mid-turn steering to Orbis.",
      logo: "assets/logo.svg",
    },
    null,
    2,
  ) + "\n";
}

function buildPluginLogoSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" rx="16" fill="#F5F3EE"/>
  <circle cx="32" cy="32" r="18" stroke="#3569BC" stroke-width="5"/>
  <circle cx="44" cy="20" r="5" fill="#3569BC"/>
</svg>
`;
}

function resolvePreferredNodeExecPath(explicit?: string): string | undefined {
  const candidate = explicit ?? process.execPath;
  if (!candidate) return undefined;
  const base = basename(candidate);
  if (/^node(?:\.exe)?$/iu.test(base) && existsSync(candidate)) {
    return candidate;
  }
  return undefined;
}

function buildPosixNodeRunnerScript(relativeTarget: string, pluginRootRel: string, fallbackEmptyHookJson: boolean): string {
  const failAction = fallbackEmptyHookJson
    ? 'cat >/dev/null 2>&1 || true\nprintf "{}\\n"\nexit 0'
    : 'echo "Orbis Antigravity Bridge: node runtime not found" >&2\nexit 127';
  return `#!/bin/sh
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/${pluginRootRel}" && pwd)
TARGET="$SCRIPT_DIR/${relativeTarget}"
NODE_PATH_FILE="$PLUGIN_ROOT/runtime/host-node-path.txt"
APP_PATH_FILE="$PLUGIN_ROOT/runtime/host-app-path.txt"

if [ -f "$NODE_PATH_FILE" ]; then
  HOST_NODE=$(cat "$NODE_PATH_FILE" 2>/dev/null || true)
  if [ -n "$HOST_NODE" ] && [ -x "$HOST_NODE" ]; then
    exec "$HOST_NODE" "$TARGET" "$@"
  fi
fi

if command -v node >/dev/null 2>&1; then
  exec "$(command -v node)" "$TARGET" "$@"
fi

for CAND in \\
  "/Applications/OrbisHost.app/Contents/Resources/runtime/node/node" \\
  "$HOME/Applications/OrbisHost.app/Contents/Resources/runtime/node/node" \\
  "/Applications/OrbisHost.app/Contents/Resources/runtime/node/bin/node" \\
  "$HOME/Applications/OrbisHost.app/Contents/Resources/runtime/node/bin/node" \\
  "/opt/homebrew/bin/node" \\
  "/usr/local/bin/node" \\
  "/usr/bin/node" \\
  "$HOME/.local/bin/node" \\
  "$HOME/.volta/bin/node" \\
  "$HOME/.fnm/current/bin/node"
do
  if [ -x "$CAND" ]; then
    exec "$CAND" "$TARGET" "$@"
  fi
done

for NVM_CAND in "$HOME"/.nvm/versions/node/*/bin/node; do
  if [ -x "$NVM_CAND" ]; then
    LATEST_NVM="$NVM_CAND"
  fi
done
if [ -n "$LATEST_NVM" ] && [ -x "$LATEST_NVM" ]; then
  exec "$LATEST_NVM" "$TARGET" "$@"
fi

for APP_CAND in "$(cat "$APP_PATH_FILE" 2>/dev/null || true)" "/Applications/Antigravity.app" "$HOME/Applications/Antigravity.app"; do
  if [ -n "$APP_CAND" ]; then
    for BIN_NAME in "Antigravity" "Electron"; do
      if [ -x "$APP_CAND/Contents/MacOS/$BIN_NAME" ]; then
        ELECTRON_RUN_AS_NODE=1 exec "$APP_CAND/Contents/MacOS/$BIN_NAME" "$TARGET" "$@"
      fi
    done
  fi
done

${failAction}
`;
}

function buildWindowsNodeRunnerCmd(relativeTarget: string, pluginRootRelWin: string, fallbackEmptyHookJson: boolean): string {
  const failLine = fallbackEmptyHookJson ? "echo {}" : "exit /b 127";
  return `@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "TARGET=%SCRIPT_DIR%${relativeTarget}"
set "NODE_FILE=%SCRIPT_DIR%${pluginRootRelWin}\\runtime\\host-node-path.txt"
set "APP_FILE=%SCRIPT_DIR%${pluginRootRelWin}\\runtime\\host-app-path.txt"

if exist "%NODE_FILE%" (
  set /p HOST_NODE=<"%NODE_FILE%"
  if defined HOST_NODE if exist "%HOST_NODE%" (
    "%HOST_NODE%" "%TARGET%" %*
    exit /b %ERRORLEVEL%
  )
)

where node >nul 2>nul
if %ERRORLEVEL% EQU 0 (
  node "%TARGET%" %*
  exit /b %ERRORLEVEL%
)

for %%P in (
  "%LOCALAPPDATA%\\Programs\\Orbis Host\\runtime\\node\\node.exe"
  "%ProgramFiles%\\Orbis Host\\runtime\\node\\node.exe"
  "D:\\Orbis Host\\runtime\\node\\node.exe"
  "%LOCALAPPDATA%\\Orbis\\wrapper\\node\\node.exe"
  "%ProgramFiles%\\nodejs\\node.exe"
  "%NVM_SYMLINK%\\node.exe"
) do (
  if exist "%%~P" (
    "%%~P" "%TARGET%" %*
    exit /b %ERRORLEVEL%
  )
)

if exist "%APP_FILE%" (
  set /p AGY_APP=<"%APP_FILE%"
  if defined AGY_APP if exist "%AGY_APP%" (
    set "ELECTRON_RUN_AS_NODE=1"
    "%AGY_APP%" "%TARGET%" %*
    exit /b %ERRORLEVEL%
  )
)

${failLine}
`;
}

function buildHooksJson(platform: NodeJS.Platform, resolvedNodePath?: string): string {
  const hookCommand = platform === "win32"
    ? (resolvedNodePath && !/[&|<>^%\r\n"]/u.test(resolvedNodePath)
        ? `"${resolvedNodePath}" ./scripts/orbis-hook.mjs`
        : "cmd.exe /d /s /c .\\scripts\\run-hook.cmd")
    : "/bin/sh ./scripts/run-hook.sh";
  const hookHandler = (timeout: number) => [
    {
      type: "command",
      command: hookCommand,
      timeout,
    },
  ];
  return JSON.stringify(
    {
      "orbis-desktop-bridge": {
        SessionStart: hookHandler(15),
        PreInvocation: hookHandler(15),
        PostInvocation: hookHandler(15),
        PreToolUse: [
          {
            matcher: "*",
            hooks: hookHandler(300),
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: hookHandler(15),
          },
        ],
        Stop: hookHandler(15),
      },
    },
    null,
    2,
  ) + "\n";
}

function buildSidecarJson(platform: NodeJS.Platform, resolvedNodePath?: string): string {
  const commandSpec = platform === "win32"
    ? (resolvedNodePath
        ? { command: resolvedNodePath, args: ["bridge.mjs"] }
        : { command: "cmd.exe", args: ["/d", "/s", "/c", "run-bridge.cmd"] })
    : { command: "/bin/sh", args: ["./run-bridge.sh"] };
  return JSON.stringify(
    {
      display_name: "Orbis Desktop Bridge",
      description: "Maintains loopback heartbeat and executes agentapi session commands for Orbis.",
      ...commandSpec,
      restart_policy: "always",
    },
    null,
    2,
  ) + "\n";
}

function buildHookScriptMjs(): string {
  return `#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const endpointFile = process.env.ORBIS_AGY_BRIDGE_ENDPOINT || join(__dirname, "..", "runtime", "bridge-endpoint.json");

function defaultOutput(eventName) {
  return eventName === "Stop" ? JSON.stringify({ decision: "" }) : "{}";
}

function stripTrailingSeparators(rawPath) {
  if (typeof rawPath !== "string") return "";
  let end = rawPath.length;
  while (end > 1 && (rawPath[end - 1] === "/" || rawPath[end - 1] === "\\\\")) {
    if (end === 3 && rawPath[1] === ":") break;
    end -= 1;
  }
  return rawPath.slice(0, end);
}

function resolveWithExistingAncestor(targetPath) {
  let current = stripTrailingSeparators(resolve(targetPath));
  const tail = [];
  while (current && !existsSync(current)) {
    const parent = stripTrailingSeparators(dirname(current));
    if (!parent || parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  let base = current;
  if (base && existsSync(base)) {
    try {
      base = typeof realpathSync.native === "function" ? realpathSync.native(base) : realpathSync(base);
    } catch {
      // Keep lexical resolution when realpath fails.
    }
  }
  return stripTrailingSeparators(tail.length > 0 ? join(base, ...tail) : base);
}

function normalizeComparable(filePath) {
  const canonical = resolveWithExistingAncestor(filePath).split("\\\\").join("/");
  return process.platform === "win32" || process.platform === "darwin"
    ? canonical.toLowerCase()
    : canonical;
}

function isPathInsideDir(candidatePath, rootDir) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return true;
  if (typeof rootDir !== "string" || !rootDir.trim()) return true;
  const candidate = normalizeComparable(candidatePath.trim());
  const root = normalizeComparable(rootDir.trim());
  if (!candidate || !root) return true;
  return candidate === root || candidate.startsWith(root.endsWith("/") ? root : root + "/");
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let rawInput = "";
  let parsed = {};
  try {
    rawInput = await readStdin();
    parsed = rawInput.trim() ? JSON.parse(rawInput) : {};
  } catch {
    process.stdout.write("{}\\n");
    return;
  }
  const eventName = typeof parsed?.hookEventName === "string" ? parsed.hookEventName : "";
  if (typeof parsed?.source === "string" && parsed.source.trim() === "CORTEX_TRAJECTORY_SOURCE_CLI") {
    process.stdout.write(defaultOutput(eventName) + "\\n");
    return;
  }
  let endpoint;
  try {
    endpoint = JSON.parse(await readFile(endpointFile, "utf8"));
  } catch {
    process.stdout.write(defaultOutput(eventName) + "\\n");
    return;
  }
  if (!endpoint || typeof endpoint.url !== "string" || typeof endpoint.token !== "string") {
    process.stdout.write(defaultOutput(eventName) + "\\n");
    return;
  }
  const desktopDataDir =
    typeof endpoint.antigravityDataDir === "string" && endpoint.antigravityDataDir.trim()
      ? endpoint.antigravityDataDir.trim()
      : process.env.ORBIS_AGY_DESKTOP_DATA_DIR || "";
  if (desktopDataDir) {
    if (
      (typeof parsed?.transcriptPath === "string" &&
        parsed.transcriptPath.trim() &&
        !isPathInsideDir(parsed.transcriptPath, desktopDataDir)) ||
      (typeof parsed?.artifactDirectoryPath === "string" &&
        parsed.artifactDirectoryPath.trim() &&
        !isPathInsideDir(parsed.artifactDirectoryPath, desktopDataDir))
    ) {
      process.stdout.write(defaultOutput(eventName) + "\\n");
      return;
    }
  }
  const forwardPayload =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.hookCallerPid === undefined && Number.isInteger(process.ppid) && process.ppid > 0
      ? { ...parsed, hookCallerPid: process.ppid }
      : parsed;
  const timeoutMs = eventName === "PreToolUse" ? 290_000 : 12_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(endpoint.url.replace(/\\/+$/, "") + "/v1/hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + endpoint.token,
      },
      body: JSON.stringify(forwardPayload),
      signal: controller.signal,
    });
    if (!response.ok) {
      process.stdout.write(defaultOutput(eventName) + "\\n");
      return;
    }
    const text = (await response.text()).trim();
    if (!text) {
      process.stdout.write(defaultOutput(eventName) + "\\n");
      return;
    }
    JSON.parse(text);
    process.stdout.write(text + "\\n");
  } catch {
    process.stdout.write(defaultOutput(eventName) + "\\n");
  } finally {
    clearTimeout(timer);
  }
}

main().catch(() => {
  process.stdout.write("{}\\n");
});
`;
}

function buildSidecarBridgeMjs(): string {
  return `#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, "..", "..");
const endpointFile = process.env.ORBIS_AGY_BRIDGE_ENDPOINT || join(pluginRoot, "runtime", "bridge-endpoint.json");
const configFile = resolve(pluginRoot, "..", "..", "config.json");
const projectsDir = resolve(pluginRoot, "..", "..", "projects");

function resolveHome() {
  return process.platform === "win32" ? process.env.USERPROFILE || homedir() : process.env.HOME || homedir();
}

function resolveDataDir() {
  return process.env.ORBIS_AGY_DESKTOP_DATA_DIR || join(resolveHome(), ".gemini", "antigravity");
}

function unwrapWrapperLanguageServer(candidate) {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 16384) return candidate;
    const raw = readFileSync(candidate, "utf8");
    if (process.platform === "win32" && /\\.(bat|cmd)$/i.test(candidate)) {
      const match = /["']?([^"'\\r\\n]+?language_server\\.exe)["']?\\s+agentapi\\b/i.exec(raw);
      if (match && match[1]) {
        const target = match[1].trim();
        return existsSync(target) ? target : undefined;
      }
      return candidate;
    }
    if (raw.startsWith("#!")) {
      const match = /exec\\s+["']?([^"'\\r\\n]+?language_server)["']?\\s+agentapi\\b/.exec(raw);
      if (match && match[1]) {
        const target = match[1].trim();
        return existsSync(target) ? target : undefined;
      }
    }
  } catch {}
  return candidate;
}

function findAgentApi() {
  if (process.env.ORBIS_AGY_AGENTAPI_BIN && existsSync(process.env.ORBIS_AGY_AGENTAPI_BIN)) {
    const unwrapped = unwrapWrapperLanguageServer(process.env.ORBIS_AGY_AGENTAPI_BIN);
    if (unwrapped) return unwrapped;
  }
  if (process.env.ANTIGRAVITY_AGENTAPI_EXE && existsSync(process.env.ANTIGRAVITY_AGENTAPI_EXE)) {
    const unwrapped = unwrapWrapperLanguageServer(process.env.ANTIGRAVITY_AGENTAPI_EXE);
    if (unwrapped) return unwrapped;
  }
  const exts = process.platform === "win32" ? [".bat", ".cmd", ".exe", ""] : [""];
  const dataDir = resolveDataDir();
  const dataBin = join(dataDir, "bin");
  for (const ext of exts) {
    const candidate = join(dataBin, "agentapi" + ext);
    if (existsSync(candidate)) {
      const unwrapped = unwrapWrapperLanguageServer(candidate);
      if (unwrapped) return unwrapped;
    }
  }
  const pathDirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = join(dir, "agentapi" + ext);
      if (existsSync(candidate)) {
        const unwrapped = unwrapWrapperLanguageServer(candidate);
        if (unwrapped) return unwrapped;
      }
    }
  }
  try {
    const appPathFile = join(pluginRoot, "runtime", "host-app-path.txt");
    if (existsSync(appPathFile)) {
      const recordedApp = readFileSync(appPathFile, "utf8").trim();
      if (recordedApp) {
        if (process.platform === "darwin" && recordedApp.endsWith(".app")) {
          const macLs = join(recordedApp, "Contents", "Resources", "bin", "language_server");
          if (existsSync(macLs)) return macLs;
        } else if (process.platform === "win32") {
          const winLs = join(dirname(recordedApp), "resources", "bin", "language_server.exe");
          if (existsSync(winLs)) return winLs;
        } else {
          const linuxLs = join(dirname(recordedApp), "resources", "bin", "language_server");
          if (existsSync(linuxLs)) return linuxLs;
        }
      }
    }
  } catch {}
  if (process.platform === "darwin" && existsSync("/Applications/Antigravity.app/Contents/Resources/bin/language_server")) {
    return "/Applications/Antigravity.app/Contents/Resources/bin/language_server";
  }
  if (process.platform === "win32" && existsSync("D:\\\\Antigravity\\\\resources\\\\bin\\\\language_server.exe")) {
    return "D:\\\\Antigravity\\\\resources\\\\bin\\\\language_server.exe";
  }
  return undefined;
}

async function readSidecarProjectId() {
  try {
    const cfg = JSON.parse(await readFile(configFile, "utf8"));
    const proj = cfg?.sidecars?.["${AGY_DESKTOP_SIDECAR_ID}"]?.projectId;
    return typeof proj === "string" && proj.trim() ? proj.trim() : undefined;
  } catch {
    return undefined;
  }
}

function stripTrailingSeparators(value) {
  let out = value;
  while (out.length > 1 && (out.endsWith("/") || out.endsWith("\\\\"))) {
    if (process.platform === "win32" && out.length === 3 && out[1] === ":") break;
    out = out.slice(0, -1);
  }
  return out;
}

function canonicalRealPath(target) {
  try {
    const resolved = typeof realpathSync.native === "function" ? realpathSync.native(target) : realpathSync(target);
    return stripTrailingSeparators(resolved);
  } catch {
    return stripTrailingSeparators(resolve(target));
  }
}

const WIN_ENCODED_FILE_URI_3_RE = new RegExp("^file:///([a-zA-Z])%3[aA](?=/|$)", "u");
const WIN_ENCODED_FILE_URI_2_RE = new RegExp("^file://([a-zA-Z])%3[aA](?=/|$)", "u");
const WIN_LEADING_SLASH_DRIVE_RE = new RegExp("^/[a-zA-Z]:", "u");

function decodeWorkspaceUriToPath(uriOrPath) {
  if (typeof uriOrPath !== "string") return undefined;
  const trimmed = uriOrPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("file://")) {
    const normalizedUri = trimmed
      .replace(WIN_ENCODED_FILE_URI_3_RE, "file:///$1:")
      .replace(WIN_ENCODED_FILE_URI_2_RE, "file:///$1:");
    try {
      let converted = fileURLToPath(normalizedUri);
      if (WIN_LEADING_SLASH_DRIVE_RE.test(converted)) {
        converted = converted.slice(1);
      }
      return canonicalRealPath(converted);
    } catch {
      try {
        const parsed = new URL(normalizedUri);
        if (parsed.protocol === "file:" && parsed.pathname) {
          let decoded = decodeURIComponent(parsed.pathname);
          if (WIN_LEADING_SLASH_DRIVE_RE.test(decoded)) {
            decoded = decoded.slice(1);
          }
          return canonicalRealPath(decoded);
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
  }
  return canonicalRealPath(trimmed);
}

function normalizeComparablePath(filePath) {
  if (typeof filePath !== "string" || !filePath) return "";
  const stripped = stripTrailingSeparators(filePath).split("\\\\").join("/");
  return process.platform === "win32" || process.platform === "darwin"
    ? stripped.toLowerCase()
    : stripped;
}

function pathsEqual(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return normalizeComparablePath(a) === normalizeComparablePath(b);
}

function findEnclosingGitRoot(startDir) {
  let current = stripTrailingSeparators(startDir);
  while (current) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = stripTrailingSeparators(dirname(current));
    if (!parent || parent === current) break;
    current = parent;
  }
  return undefined;
}

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

async function listLsCandidates() {
  const results = [];
  const seen = new Set();
  const pushCandidate = (address, csrfToken) => {
    if (typeof address !== "string" || !address.trim() || typeof csrfToken !== "string" || !csrfToken.trim()) return;
    const cleanAddr = address.trim();
    const cleanToken = csrfToken.trim();
    const key = cleanAddr + "|" + cleanToken;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ address: cleanAddr, csrfToken: cleanToken });
  };

  const envHubPort = Number(process.env.ANTIGRAVITY_HUB_HTTP_PORT || 0);
  try {
    const daemonDir = join(resolveDataDir(), "daemon");
    const names = (await readdir(daemonDir).catch(() => []))
      .filter(n => n.startsWith("hub_") && n.endsWith(".json"));
    const hubEntries = [];
    for (const name of names) {
      const full = join(daemonDir, name);
      try {
        const st = statSync(full);
        const hub = JSON.parse(await readFile(full, "utf8"));
        if (typeof hub?.httpPort !== "number" || hub.httpPort <= 0 || typeof hub?.csrfToken !== "string" || !hub.csrfToken) {
          continue;
        }
        if (typeof hub.pid === "number" && hub.pid > 0 && !isPidAlive(hub.pid)) {
          continue;
        }
        hubEntries.push({
          httpPort: hub.httpPort,
          csrfToken: hub.csrfToken,
          matchesEnvPort: envHubPort > 0 && hub.httpPort === envHubPort ? 1 : 0,
          mtimeMs: st.mtimeMs,
        });
      } catch {}
    }
    hubEntries.sort((a, b) => (b.matchesEnvPort - a.matchesEnvPort) || (b.mtimeMs - a.mtimeMs));
    for (const item of hubEntries) {
      pushCandidate("127.0.0.1:" + item.httpPort, item.csrfToken);
    }
  } catch {}

  if (envHubPort > 0 && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    pushCandidate("127.0.0.1:" + envHubPort, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    pushCandidate(process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  }
  return results;
}

async function callLanguageServer(lsConn, method, body, timeoutMs = 3_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const endpoint = ["http", "//" + lsConn.address + "/exa.language_server_pb.LanguageServerService/" + method].join(":");
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-codeium-csrf-token": lsConn.csrfToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function scanProjectsOnDisk(realCwd, enclosingGitRoot) {
  const existingNames = new Set();
  let exactProjectId;
  let gitRootProjectId;
  try {
    const files = (await readdir(projectsDir).catch(() => [])).filter(f => f.endsWith(".json"));
    for (const file of files) {
      try {
        const proj = JSON.parse(await readFile(join(projectsDir, file), "utf8"));
        if (!proj || typeof proj !== "object") continue;
        if (typeof proj.name === "string" && proj.name.trim()) {
          existingNames.add(proj.name.trim().toLowerCase());
        }
        if (proj.sidecar || typeof proj.id !== "string" || !proj.id.trim() || proj.id.trim() === "default-cli-project") {
          continue;
        }
        const projectId = proj.id.trim();
        const resources = Array.isArray(proj?.projectResources?.resources) ? proj.projectResources.resources : [];
        for (const res of resources) {
          const uri = res?.folderUri || res?.gitFolder?.folderUri;
          const decodedPath = uri ? decodeWorkspaceUriToPath(uri) : undefined;
          if (!decodedPath) continue;
          if (!exactProjectId && pathsEqual(decodedPath, realCwd)) {
            exactProjectId = projectId;
          } else if (!gitRootProjectId && enclosingGitRoot && pathsEqual(decodedPath, enclosingGitRoot)) {
            gitRootProjectId = projectId;
          }
        }
      } catch {}
    }
  } catch {}
  return {
    matchedProjectId: exactProjectId || gitRootProjectId,
    existingNames,
  };
}

function chooseUniqueProjectName(realCwd, existingNames) {
  const baseName = (basename(realCwd) || "workspace").trim() || "workspace";
  if (!existingNames.has(baseName.toLowerCase())) {
    return baseName;
  }
  const parentName = basename(dirname(realCwd)).trim();
  if (parentName && parentName.toLowerCase() !== baseName.toLowerCase()) {
    const withParent = baseName + " (" + parentName + ")";
    if (!existingNames.has(withParent.toLowerCase())) {
      return withParent;
    }
  }
  for (let idx = 2; idx <= 200; idx++) {
    const numbered = baseName + " " + idx;
    if (!existingNames.has(numbered.toLowerCase())) {
      return numbered;
    }
  }
  return baseName + " (" + randomUUID().slice(0, 8) + ")";
}

async function resolveOrCreateWorkspaceProject(cwd) {
  if (!cwd || !existsSync(cwd)) return undefined;
  const realCwd = canonicalRealPath(cwd);
  const enclosingGitRoot = findEnclosingGitRoot(realCwd);
  const lsCandidates = await listLsCandidates();
  const initialScan = await scanProjectsOnDisk(realCwd, enclosingGitRoot);
  if (initialScan.matchedProjectId) {
    return { projectId: initialScan.matchedProjectId, realCwd, lsConn: lsCandidates[0] };
  }

  if (lsCandidates.length === 0) {
    return { projectId: undefined, realCwd, lsConn: undefined };
  }

  const targetUri = stripTrailingSeparators(pathToFileURL(realCwd).href);
  const localHasGit = existsSync(join(realCwd, ".git"));
  const primaryProjectName = chooseUniqueProjectName(realCwd, initialScan.existingNames);

  for (const lsConn of lsCandidates) {
    const folderInfo = await callLanguageServer(lsConn, "ResolveFolder", { folderUri: targetUri }, 2_000);
    const isGit = folderInfo?.resourceType === "FOLDER_TYPE_GIT_FOLDER" || localHasGit;
    const resource = isGit
      ? { gitFolder: { folderUri: targetUri, defaultBranch: "main" } }
      : { folderUri: targetUri };
    const newProjectId = randomUUID();
    const created = await callLanguageServer(
      lsConn,
      "CreateProject",
      {
        project: {
          id: newProjectId,
          name: primaryProjectName,
          projectResources: { resources: [resource] },
        },
      },
      3_500,
    );
    if (created !== undefined) {
      return { projectId: newProjectId, realCwd, lsConn };
    }

    const fallbackName = (basename(realCwd) || "workspace") + " (" + newProjectId.slice(0, 8) + ")";
    if (fallbackName.toLowerCase() !== primaryProjectName.toLowerCase()) {
      const retried = await callLanguageServer(
        lsConn,
        "CreateProject",
        {
          project: {
            id: newProjectId,
            name: fallbackName,
            projectResources: { resources: [resource] },
          },
        },
        3_500,
      );
      if (retried !== undefined) {
        return { projectId: newProjectId, realCwd, lsConn };
      }
    }
  }

  const rescan = await scanProjectsOnDisk(realCwd, enclosingGitRoot);
  return { projectId: rescan.matchedProjectId, realCwd, lsConn: lsCandidates[0] };
}

function runAgentApi(bin, subArgs, cwd, workspaceBinding) {
  return new Promise(resolveResult => {
    const isLanguageServer = bin.endsWith("language_server") || bin.endsWith("language_server.exe");
    const finalArgs = isLanguageServer ? ["agentapi", ...subArgs] : subArgs;
    const useShell = process.platform === "win32" && /\\.(cmd|bat)$/i.test(bin);
    const effectiveCwd = workspaceBinding?.realCwd || (cwd && existsSync(cwd) ? cwd : process.cwd());
    const childEnv = { ...process.env };
    if (workspaceBinding?.projectId) {
      childEnv.ANTIGRAVITY_PROJECT_ID = workspaceBinding.projectId;
      delete childEnv.ANTIGRAVITY_SOURCE_METADATA;
    }
    if (workspaceBinding?.lsConn) {
      if (!childEnv.ANTIGRAVITY_LS_ADDRESS) {
        childEnv.ANTIGRAVITY_LS_ADDRESS = workspaceBinding.lsConn.address;
      }
      if (!childEnv.ANTIGRAVITY_CSRF_TOKEN) {
        childEnv.ANTIGRAVITY_CSRF_TOKEN = workspaceBinding.lsConn.csrfToken;
      }
    }
    execFile(
      bin,
      finalArgs,
      {
        cwd: effectiveCwd,
        env: childEnv,
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        shell: useShell,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolveResult({
          exitCode: code,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: error ? String(error.message || error) : undefined,
        });
      },
    );
  });
}

async function readEndpoint() {
  try {
    const parsed = JSON.parse(await readFile(endpointFile, "utf8"));
    if (parsed && typeof parsed.url === "string" && typeof parsed.token === "string") {
      return { url: parsed.url.replace(/\\/+$/, ""), token: parsed.token };
    }
  } catch {}
  return undefined;
}

async function postJson(endpoint, path, body, timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(endpoint.url + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + endpoint.token,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function extractAgentApiError(stdout, stderr, fallbackError) {
  const errText = typeof stderr === "string" ? stderr.trim() : "";
  if (errText) return errText;
  const outText = typeof stdout === "string" ? stdout.trim() : "";
  if (outText) {
    try {
      const parsed = JSON.parse(outText);
      if (parsed && typeof parsed === "object" && typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim();
      }
    } catch {}
    return outText;
  }
  return typeof fallbackError === "string" ? fallbackError.trim() : "";
}

async function executeCommand(cmd) {
  const bin = findAgentApi();
  if (!bin) {
    return { id: cmd.id, ok: false, exitCode: 127, stdout: "", stderr: "agentapi binary not found in Sidecar environment" };
  }
  const modelArgs = typeof cmd.model === "string" && cmd.model.trim() ? ["--model=" + cmd.model.trim()] : [];
  const workspaceBinding = cmd.action === "new-conversation" && cmd.cwd
    ? await resolveOrCreateWorkspaceProject(cmd.cwd)
    : undefined;
  const subArgs = cmd.action === "new-conversation"
    ? ["new-conversation", ...modelArgs, cmd.prompt]
    : ["send-message", "--as-user", ...modelArgs, cmd.conversationId, cmd.prompt];
  const out = await runAgentApi(bin, subArgs, cmd.cwd, workspaceBinding);
  const effectiveErr = out.exitCode === 0
    ? (out.stderr || "")
    : extractAgentApiError(out.stdout, out.stderr, out.error);
  return {
    id: cmd.id,
    ok: out.exitCode === 0,
    exitCode: out.exitCode,
    stdout: out.stdout.slice(0, 16_384),
    stderr: effectiveErr.slice(0, 16_384),
  };
}

async function loop() {
  while (true) {
    const endpoint = await readEndpoint();
    if (!endpoint) {
      await delay(1_000);
      continue;
    }
    const agentapiPath = findAgentApi();
    const projectId = await readSidecarProjectId();
    const poll = await postJson(
      endpoint,
      "/v1/sidecar/poll",
      {
        pid: process.pid,
        bridgeVersion: ${PLUGIN_SCHEMA_VERSION},
        agentapiAvailable: Boolean(agentapiPath),
        agentapiPath,
        projectId,
        waitMs: 12_000,
      },
      18_000,
    );
    if (!poll) {
      await delay(1_000);
      continue;
    }
    if (poll.restart === true) {
      process.exit(0);
    }
    const commands = Array.isArray(poll.commands) ? poll.commands : [];
    for (const cmd of commands) {
      if (!cmd || typeof cmd.id !== "string") continue;
      const keepalive = setInterval(() => {
        void postJson(
          endpoint,
          "/v1/sidecar/heartbeat",
          {
            pid: process.pid,
            agentapiAvailable: Boolean(agentapiPath),
            agentapiPath,
            projectId,
          },
          5_000,
        );
      }, 10_000);
      keepalive.unref?.();
      let result;
      try {
        result = await executeCommand(cmd);
      } catch (err) {
        result = {
          id: cmd.id,
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: (err instanceof Error ? err.message : String(err)).slice(0, 16_384),
        };
      } finally {
        clearInterval(keepalive);
      }
      await postJson(endpoint, "/v1/sidecar/result", result, 10_000);
    }
  }
}

loop().catch(() => process.exit(1));
`;
}

async function verifyOrbisPluginOwnership(pluginDir: string): Promise<void> {
  const exists = await stat(pluginDir).then(s => s.isDirectory(), () => false);
  if (!exists) return;
  const stampPath = join(pluginDir, MANAGED_STAMP_FILE);
  try {
    const stamp = JSON.parse(await readFile(stampPath, "utf8")) as { managedBy?: unknown };
    if (stamp?.managedBy === "orbis-host") return;
  } catch {
    const manifestExists = existsSync(join(pluginDir, "plugin.json")) || existsSync(join(pluginDir, ".antigravity-plugin", "plugin.json"));
    if (!manifestExists) return;
  }
  throw new AgyDesktopPluginConflictError(pluginDir);
}

async function updateGeminiPluginConfig(configFile: string, enabled: boolean): Promise<void> {
  let current: Record<string, unknown> = {};
  try {
    const raw = await readFile(configFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      current = { ...(parsed as Record<string, unknown>) };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const existingPlugins =
    current.plugins && typeof current.plugins === "object" && !Array.isArray(current.plugins)
      ? { ...(current.plugins as Record<string, unknown>) }
      : {};
  const existingEntry =
    existingPlugins[AGY_DESKTOP_PLUGIN_NAME] &&
    typeof existingPlugins[AGY_DESKTOP_PLUGIN_NAME] === "object" &&
    !Array.isArray(existingPlugins[AGY_DESKTOP_PLUGIN_NAME])
      ? { ...(existingPlugins[AGY_DESKTOP_PLUGIN_NAME] as Record<string, unknown>) }
      : {};
  existingPlugins[AGY_DESKTOP_PLUGIN_NAME] = { ...existingEntry, enabled };
  current.plugins = existingPlugins;
  await atomicWriteText(configFile, JSON.stringify(current, null, 2) + "\n", 0o600);
}

async function isPluginAlreadyEnabledInConfig(configFile: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(configFile, "utf8")) as {
      plugins?: Record<string, { enabled?: unknown }>;
    };
    return parsed?.plugins?.[AGY_DESKTOP_PLUGIN_NAME]?.enabled === true;
  } catch {
    return false;
  }
}

export interface InstallAgyDesktopPluginOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly nodeExecPath?: string | undefined;
  readonly appPath?: string | undefined;
}

export async function installOrUpdateAgyDesktopPlugin(
  paths: AgyDesktopPaths,
  options?: InstallAgyDesktopPluginOptions,
): Promise<{ freshlyEnabled: boolean }> {
  await verifyOrbisPluginOwnership(paths.pluginDir);
  const platform = options?.platform ?? process.platform;
  const resolvedNode = resolvePreferredNodeExecPath(options?.nodeExecPath);
  const hadSidecarFile = existsSync(join(paths.pluginDir, "sidecars", "bridge", "sidecar.json"));
  const wasEnabled = await isPluginAlreadyEnabledInConfig(paths.configFile);

  await mkdir(join(paths.pluginDir, "assets"), { recursive: true });
  await mkdir(join(paths.pluginDir, "scripts"), { recursive: true });
  await mkdir(join(paths.pluginDir, "sidecars", "bridge"), { recursive: true });
  await mkdir(join(paths.pluginDir, "runtime"), { recursive: true });

  if (resolvedNode) {
    await atomicWriteText(join(paths.pluginDir, "runtime", "host-node-path.txt"), resolvedNode + "\n", 0o600);
  }
  if (options?.appPath) {
    await atomicWriteText(join(paths.pluginDir, "runtime", "host-app-path.txt"), options.appPath + "\n", 0o600);
  }

  await atomicWriteText(
    join(paths.pluginDir, MANAGED_STAMP_FILE),
    JSON.stringify({ managedBy: "orbis-host", version: PLUGIN_SCHEMA_VERSION }, null, 2) + "\n",
  );
  await atomicWriteText(join(paths.pluginDir, "assets", "logo.svg"), buildPluginLogoSvg());
  await atomicWriteText(join(paths.pluginDir, "plugin.json"), buildPluginManifestJson());
  await atomicWriteText(join(paths.pluginDir, "hooks.json"), buildHooksJson(platform, resolvedNode));
  await atomicWriteText(join(paths.pluginDir, "scripts", "orbis-hook.mjs"), buildHookScriptMjs(), 0o755);
  await atomicWriteText(
    join(paths.pluginDir, "scripts", "run-hook.sh"),
    buildPosixNodeRunnerScript("orbis-hook.mjs", "..", true),
    0o755,
  );
  await atomicWriteText(
    join(paths.pluginDir, "scripts", "run-hook.cmd"),
    buildWindowsNodeRunnerCmd("orbis-hook.mjs", "..", true),
  );
  await atomicWriteText(join(paths.pluginDir, "sidecars", "bridge", "sidecar.json"), buildSidecarJson(platform, resolvedNode));
  await atomicWriteText(join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs"), buildSidecarBridgeMjs(), 0o755);
  await atomicWriteText(
    join(paths.pluginDir, "sidecars", "bridge", "run-bridge.sh"),
    buildPosixNodeRunnerScript("bridge.mjs", "../..", false),
    0o755,
  );
  await atomicWriteText(
    join(paths.pluginDir, "sidecars", "bridge", "run-bridge.cmd"),
    buildWindowsNodeRunnerCmd("bridge.mjs", "..\\..", false),
  );
  await updateGeminiPluginConfig(paths.configFile, true);
  return { freshlyEnabled: !hadSidecarFile || !wasEnabled };
}

export async function disableAgyDesktopPlugin(paths: AgyDesktopPaths, options?: { removeFiles?: boolean }): Promise<void> {
  await rm(paths.endpointFile, { force: true }).catch(() => {});
  if (existsSync(paths.configFile)) {
    await updateGeminiPluginConfig(paths.configFile, false).catch(() => {});
  }
  if (options?.removeFiles) {
    const owned = await readFile(join(paths.pluginDir, MANAGED_STAMP_FILE), "utf8")
      .then(raw => (JSON.parse(raw) as { managedBy?: unknown })?.managedBy === "orbis-host")
      .catch(() => false);
    if (owned) {
      await rm(paths.pluginDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function writeAgyDesktopBridgeEndpoint(
  paths: AgyDesktopPaths,
  endpoint: { url: string; token: string; pid: number },
): Promise<void> {
  await atomicWriteText(paths.endpointFile, JSON.stringify(endpoint, null, 2) + "\n", 0o600);
}

export async function clearAgyDesktopBridgeEndpoint(paths: AgyDesktopPaths): Promise<void> {
  await rm(paths.endpointFile, { force: true }).catch(() => {});
}
