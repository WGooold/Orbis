import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { agentPowerShellScript, agentTerminalEnvironment } from "./agent-command.js";
import { openMacAgentTerminal } from "./macos-agent-terminal.js";
import type { PiCommand } from "./spawner.js";
import { openWindowsConsole, WindowsConsoleLaunchError } from "./windows-console.js";
import { normalizeWorkspaceCwd } from "./workspace-path.js";

const execFileAsync = promisify(execFile);

export const AGY_TUI_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SSH_CONNECTION",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const NON_TUI_SUBCOMMANDS = new Set([
  "acp",
  "server",
  "login",
  "logout",
  "usage",
  "models",
  "agent",
  "agents",
  "conversations",
  "mcp",
  "plugin",
  "plugins",
  "remote-control",
  "mic-serve",
  "update",
  "changelog",
  "help",
  "install",
]);

let settingsWriteChain: Promise<void> = Promise.resolve();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function resolveUserHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return resolve(raw);
}

export function resolveUserGeminiDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveUserHomeDir(env), ".gemini");
}

export function resolveUserAgyCliDir(env: NodeJS.ProcessEnv = process.env, appDataDir = "antigravity-cli"): string {
  return join(resolveUserGeminiDir(env), appDataDir);
}

async function atomicWriteJsonFile(targetPath: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, targetPath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * Non-destructively ensures `"sharedServer": "auto-start"` (and optional `trustedWorkspaces`)
 * in `<HOME>/.gemini/antigravity-cli/settings.json` so bare `agy` typed in any terminal
 * automatically starts or attaches to the shared local `cli-server` daemon.
 */
export function ensureAgySharedServerSettings(cliDir: string, trustedCwd?: string): Promise<void> {
  const next = settingsWriteChain
    .catch(() => {})
    .then(async () => {
      const resolvedDir = await realpath(cliDir).catch(() => resolve(cliDir));
      const settingsPath = join(resolvedDir, "settings.json");
      let current: Record<string, unknown> = {};
      try {
        const raw = await readFile(settingsPath, "utf8");
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as unknown;
          if (!isRecord(parsed)) return;
          current = { ...parsed };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          // Never clobber an unreadable or user-hand-edited malformed settings.json.
          return;
        }
      }

      let dirty = false;
      if (current.sharedServer !== "auto-start" && current.sharedServer !== "attach") {
        current.sharedServer = "auto-start";
        dirty = true;
      }

      if (trustedCwd && trustedCwd.trim()) {
        const normalized = normalizeWorkspaceCwd(trustedCwd);
        const canonical = await realpath(normalized).catch(() => undefined);
        const existingList = Array.isArray(current.trustedWorkspaces)
          ? current.trustedWorkspaces.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : undefined;
        if (existingList !== undefined || current.trustedWorkspaces === undefined) {
          const list = existingList ? [...existingList] : [];
          const known = new Set(list);
          for (const candidate of [normalized, canonical]) {
            if (candidate && !known.has(candidate)) {
              known.add(candidate);
              list.push(candidate);
              dirty = true;
            }
          }
          if (dirty && list.length > 0) {
            current.trustedWorkspaces = list;
          }
        }
      }

      if (dirty) {
        await atomicWriteJsonFile(settingsPath, current);
      }
    });
  settingsWriteChain = next;
  return next;
}

export interface LiveAgyTerminalTui {
  readonly pid: number;
  readonly started: string;
  readonly command: string;
  readonly sessionId?: string | undefined;
}

function tokenizeCommandArgs(commandLine: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(commandLine)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens;
}

function classifyAgyTuiCommandLine(commandLine: string): { isTui: boolean; sessionId?: string | undefined } {
  const tokens = tokenizeCommandArgs(commandLine.trim());
  if (tokens.length === 0) return { isTui: false };

  let agyIndex = -1;
  for (let i = 0; i < Math.min(tokens.length, 4); i++) {
    const base = tokens[i]!.replace(/\\/gu, "/").split("/").at(-1)?.toLowerCase() ?? "";
    if (base === "agy" || base === "agy.exe") {
      agyIndex = i;
      break;
    }
  }
  if (agyIndex < 0) return { isTui: false };

  const args = tokens.slice(agyIndex + 1);
  let sessionId: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (
      arg === "--hub" ||
      arg.startsWith("--hub=") ||
      arg === "--no-server" ||
      arg === "-p" ||
      arg === "--print" ||
      arg.startsWith("--print=") ||
      arg === "--prompt" ||
      arg.startsWith("--prompt=") ||
      arg === "--version" ||
      arg === "-v" ||
      arg === "--help" ||
      arg === "-h"
    ) {
      return { isTui: false };
    }
    if (arg === "--resume" || arg === "-r" || arg === "--conversation") {
      const val = args[i + 1]?.trim();
      if (val && UUID_RE.test(val)) {
        sessionId = val.toLowerCase();
      }
      i++;
      continue;
    }
    if (arg.startsWith("--resume=") || arg.startsWith("--conversation=")) {
      const val = arg.slice(arg.indexOf("=") + 1).trim();
      if (UUID_RE.test(val)) {
        sessionId = val.toLowerCase();
      }
      continue;
    }
    if (
      arg === "--add-dir" ||
      arg === "--agent" ||
      arg === "--effort" ||
      arg === "--input-format" ||
      arg === "--json-schema" ||
      arg === "--log-file" ||
      arg === "--mode" ||
      arg === "--model" ||
      arg === "--output-format" ||
      arg === "--print-timeout" ||
      arg === "--project" ||
      arg === "--settings" ||
      arg === "-i" ||
      arg === "--prompt-interactive" ||
      arg === "--hub-port"
    ) {
      i++;
      continue;
    }
    if (!arg.startsWith("-")) {
      if (NON_TUI_SUBCOMMANDS.has(arg.toLowerCase())) {
        return { isTui: false };
      }
    }
  }

  return { isTui: true, ...(sessionId ? { sessionId } : {}) };
}

export function parseMacAgyTerminalTuis(psOutput: string): LiveAgyTerminalTui[] {
  return psOutput.split("\n").flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\S+)\s+(.{24})\s+(.+)$/u);
    if (!match || match[2] === "??" || match[2] === "?" || !/^\d+$/u.test(match[1]!)) return [];
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return [];
    const started = match[3]!;
    const command = match[4]!;
    const classified = classifyAgyTuiCommandLine(command);
    if (!classified.isTui) return [];
    return [{
      pid,
      started,
      command,
      ...(classified.sessionId ? { sessionId: classified.sessionId } : {}),
    }];
  });
}

export function parseWindowsAgyTerminalTuis(jsonOutput: string): LiveAgyTerminalTui[] {
  const trimmed = jsonOutput.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : [];
    const results: LiveAgyTerminalTui[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const pid = typeof row.ProcessId === "number" ? row.ProcessId : Number(row.ProcessId);
      const command = typeof row.CommandLine === "string" ? row.CommandLine : "";
      const started = typeof row.CreationDate === "string" ? row.CreationDate : String(row.CreationDate ?? "");
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || !command) continue;
      const classified = classifyAgyTuiCommandLine(command);
      if (!classified.isTui) continue;
      results.push({
        pid,
        started,
        command,
        ...(classified.sessionId ? { sessionId: classified.sessionId } : {}),
      });
    }
    return results;
  } catch {
    return [];
  }
}

export async function listLiveAgyTerminalTuis(): Promise<LiveAgyTerminalTui[]> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,tty=,lstart=,args="], {
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseMacAgyTerminalTuis(stdout);
    }
    if (process.platform === "win32") {
      const script =
        "Get-CimInstance Win32_Process -Filter \"Name = 'agy.exe'\" | Select-Object ProcessId, CreationDate, CommandLine | ConvertTo-Json -Compress";
      const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        timeout: 6_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      return parseWindowsAgyTerminalTuis(stdout);
    }
    return [];
  } catch {
    return [];
  }
}

export async function hasLiveAgyTerminalTuiForSession(nativeId: string): Promise<boolean> {
  const target = nativeId.trim().toLowerCase();
  if (!UUID_RE.test(target)) return false;
  const live = await listLiveAgyTerminalTuis();
  return live.some(item => item.sessionId === target);
}

export async function closeAgyTerminalTuisForSession(
  nativeId: string,
  control: {
    list?: typeof listLiveAgyTerminalTuis;
    signal?: (pid: number) => void;
    wait?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  const target = nativeId.trim().toLowerCase();
  if (!UUID_RE.test(target)) return false;
  const list = control.list ?? listLiveAgyTerminalTuis;
  const sendSignal = control.signal ?? ((pid: number) => { process.kill(pid, "SIGTERM"); });
  const waitStep = control.wait ?? (() => delay(100));

  const matches = (await list()).filter(item => item.sessionId === target);
  let closed = false;
  for (const identity of matches) {
    const recheck = (await list()).find(
      item => item.pid === identity.pid && item.started === identity.started && item.command === identity.command,
    );
    if (!recheck) continue;
    try {
      sendSignal(identity.pid);
      closed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      const remaining = (await list()).find(item => item.pid === identity.pid && item.started === identity.started);
      if (!remaining) break;
      await waitStep();
    }
  }
  return closed;
}

export async function openAgyTerminalWindow(input: {
  stateDir: string;
  cliDir: string;
  cwd: string;
  cli: PiCommand;
  sessionId?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  useSshFileAuth?: boolean | undefined;
  requireCurrent?: (() => void) | undefined;
}): Promise<void> {
  const sourceEnv = input.env ?? process.env;
  const normalizedCwd = normalizeWorkspaceCwd(input.cwd);
  await ensureAgySharedServerSettings(input.cliDir, normalizedCwd);
  input.requireCurrent?.();

  if (input.sessionId !== undefined && !UUID_RE.test(input.sessionId)) {
    throw new Error("无效的 Antigravity 会话 ID");
  }

  const args = [
    ...input.cli.prefixArgs,
    "--server",
    ...(input.sessionId ? ["--resume", input.sessionId] : []),
  ];

  const termEnv: NodeJS.ProcessEnv = {
    ...agentTerminalEnvironment(sourceEnv, AGY_TUI_ENV_KEYS),
  };
  if (input.useSshFileAuth) {
    termEnv.SSH_CONNECTION = "1";
  } else if (!sourceEnv.SSH_CONNECTION) {
    delete termEnv.SSH_CONNECTION;
  }

  if (process.platform === "darwin") {
    await openMacAgentTerminal({
      stateDir: input.stateDir,
      cwd: normalizedCwd,
      command: input.cli.command,
      args,
      env: termEnv,
      terminalEnvironmentKeys: AGY_TUI_ENV_KEYS,
      ...(!input.useSshFileAuth && !sourceEnv.SSH_CONNECTION ? { unsetEnv: ["SSH_CONNECTION"] } : {}),
      confirmStart: true,
      ...(input.requireCurrent ? { requireCurrent: input.requireCurrent } : {}),
    });
    return;
  }

  if (process.platform === "win32") {
    const script = agentPowerShellScript(
      { command: input.cli.command, prefixArgs: [] },
      args,
      termEnv,
    );
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      await openWindowsConsole(
        {
          file: "powershell.exe",
          argumentLine: `-NoProfile -NoExit -EncodedCommand ${encoded}`,
          cwd: normalizedCwd,
        },
        { env: termEnv },
      );
      return;
    } catch (error) {
      if (error instanceof WindowsConsoleLaunchError) {
        throw new Error("无法打开 Antigravity 终端界面，请重试");
      }
      throw error;
    }
  }

  throw new Error("当前系统不支持打开 Antigravity 终端窗口");
}
