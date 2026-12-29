import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { cliPathDirs } from "./agent-command.js";

const exec = promisify(execFile);
const UNIX_SOCKET_INLINE_BUDGET = 96;

export type LinuxClaudeTmuxSocket = {
  socketPath: string;
  ownedTempDir?: string | undefined;
};

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds `tmux` for Linux headless Claude Code PTY hosting (ADR-0090 LINUX-CLAUDE-HEADLESS-03).
 * Respects `ORBIS_TMUX_ENTRY` and `ORBIS_QA_HOME` isolation for deterministic tests.
 */
export async function findTmuxExecutable(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME || homedir(),
): Promise<string | undefined> {
  const override = env.ORBIS_TMUX_ENTRY?.trim();
  if (override !== undefined) {
    if (override.length === 0) return undefined;
    return await isExecutableFile(override) ? override : undefined;
  }
  const dirs = [...cliPathDirs(env)];
  if (!env.ORBIS_QA_HOME) {
    dirs.push(
      join(home, ".local", "bin"),
      join(home, "bin"),
      "/home/linuxbrew/.linuxbrew/bin",
      join(home, ".linuxbrew", "bin"),
      "/usr/local/bin",
      "/snap/bin",
      "/usr/bin",
      "/bin",
    );
  }
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const normalized = resolve(dir);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const candidate = join(normalized, "tmux");
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Keeps the private tmux socket inside `<stateDir>/tmp` whenever it fits `UNIX_PATH_MAX`,
 * falling back to a UID-verified `0700` directory in `tmpdir()` for deeply nested paths.
 */
export async function resolveLinuxClaudeTmuxSocket(
  stateDir: string,
  ensureDir = true,
): Promise<LinuxClaudeTmuxSocket> {
  const resolvedState = resolve(stateDir);
  const inlineDir = join(resolvedState, "tmp");
  const inlineSocket = join(inlineDir, "claude-tmux.sock");
  if (Buffer.byteLength(inlineSocket) <= UNIX_SOCKET_INLINE_BUDGET) {
    if (ensureDir) await mkdir(inlineDir, { recursive: true, mode: 0o700 });
    return { socketPath: inlineSocket };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const digest = createHash("sha256").update(resolvedState).digest("hex").slice(0, 16);
  const shortDir = join(tmpdir(), `orbis-tmux-${uid}-${digest}`);
  if (ensureDir) {
    await mkdir(shortDir, { recursive: true, mode: 0o700 });
    const info = await lstat(shortDir);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("tmux 临时套接字目录不是受保护目录");
    }
    if (typeof process.getuid === "function" && info.uid !== uid) {
      throw new Error("tmux 临时套接字目录归属异常");
    }
    await chmod(shortDir, 0o700);
  }
  return { socketPath: join(shortDir, "s.sock"), ownedTempDir: shortDir };
}

export function linuxClaudeTmuxSessionName(launchId: string): string {
  const clean = launchId.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 32) || "session";
  const digest = createHash("sha256").update(launchId).digest("hex").slice(0, 8);
  return `claude-${clean}-${digest}`;
}

export function buildLinuxClaudeTmuxArgs(input: {
  socketPath: string;
  sessionName: string;
  cwd: string;
  scriptPath: string;
}): string[] {
  return [
    "-S",
    input.socketPath,
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-x",
    "120",
    "-y",
    "40",
    "-s",
    input.sessionName,
    "-c",
    input.cwd,
    "/bin/sh",
    input.scriptPath,
  ];
}

export function linuxClaudeTmuxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.TMUX;
  delete next.TMUX_PANE;
  next.TERM = env.TERM && env.TERM !== "dumb" ? env.TERM : "xterm-256color";
  next.COLORTERM = env.COLORTERM || "truecolor";
  if (!env.LANG && !env.LC_ALL) next.LANG = "C.UTF-8";
  return next;
}

export function spawnLinuxClaudeTmux(
  tmux: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(tmux, [...args], {
      cwd,
      env: linuxClaudeTmuxEnv(env),
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 15_000,
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 1_024) stderr += chunk;
    });
    child.once("error", rejectPromise);
    child.once("exit", code => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      const detail = stderr.trim().split(/\r?\n/u).pop()?.slice(0, 200);
      rejectPromise(new Error(detail ? `无法通过 tmux 启动 Claude Code：${detail}` : "无法通过 tmux 启动 Claude Code"));
    });
  });
}

export async function killLinuxClaudeTmuxSession(input: {
  tmux: string;
  socketPath: string;
  sessionName: string;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  await exec(input.tmux, ["-S", input.socketPath, "kill-session", "-t", `=${input.sessionName}`], {
    env: linuxClaudeTmuxEnv(input.env),
    timeout: 5_000,
  }).catch(() => undefined);
}

async function readLinuxProcStartTicks(pid: number): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/u);
    if (fields[0] === "Z") return undefined;
    return fields[19];
  } catch {
    return undefined;
  }
}

function signalPaneLeader(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Shuts down the Host-owned Linux tmux server for `stateDir` and verifies that all pane
 * leader process groups started inside it exit without touching recycled PIDs.
 */
export async function stopLinuxClaudeTmuxServer(input: {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  home?: string | undefined;
}): Promise<void> {
  const { socketPath, ownedTempDir } = await resolveLinuxClaudeTmuxSocket(input.stateDir, false);
  const exists = await lstat(socketPath).then(() => true, () => false);
  if (!exists) {
    if (ownedTempDir) await rm(ownedTempDir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  const env = input.env ?? process.env;
  const tmux = input.home === undefined
    ? await findTmuxExecutable(env)
    : await findTmuxExecutable(env, input.home);
  const tracked = new Map<number, string>();
  if (tmux !== undefined) {
    const listed = await exec(tmux, ["-S", socketPath, "list-panes", "-a", "-F", "#{pane_pid}"], {
      env: linuxClaudeTmuxEnv(env),
      timeout: 5_000,
    }).catch(() => undefined);
    for (const token of (listed?.stdout ?? "").split(/\r?\n/u)) {
      const pid = Number.parseInt(token.trim(), 10);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
      const ticks = await readLinuxProcStartTicks(pid);
      if (ticks !== undefined) tracked.set(pid, ticks);
    }
    await exec(tmux, ["-S", socketPath, "kill-server"], {
      env: linuxClaudeTmuxEnv(env),
      timeout: 5_000,
    }).catch(() => undefined);
  }
  if (tracked.size > 0) {
    const startedAt = Date.now();
    let sentTerm = false;
    let sentKill = false;
    while (tracked.size > 0 && Date.now() - startedAt < 2_000) {
      for (const [pid, expectedTicks] of [...tracked.entries()]) {
        const currentTicks = await readLinuxProcStartTicks(pid);
        if (currentTicks === undefined || currentTicks !== expectedTicks) {
          tracked.delete(pid);
        }
      }
      if (tracked.size === 0) break;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 300 && !sentTerm) {
        sentTerm = true;
        for (const pid of tracked.keys()) signalPaneLeader(pid, "SIGTERM");
      } else if (elapsed >= 1_500 && !sentKill) {
        sentKill = true;
        for (const pid of tracked.keys()) signalPaneLeader(pid, "SIGKILL");
      }
      await delay(50);
    }
  }
  await unlink(socketPath).catch(() => undefined);
  if (ownedTempDir) {
    await rm(ownedTempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
