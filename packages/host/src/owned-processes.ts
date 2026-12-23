import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { resolveDesktopHelperExecutable } from "./remote-desktop-helper-client.js";

const execute = promisify(execFile);
export type ProcessIdentity = { pid: number; parent: number; started: string; executable: string };
const options = { windowsHide: true, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 };

let cachedWinHelperPath: string | null | undefined;

export function parseWindowsNativeProcessTableJson(stdout: string): ProcessIdentity[] {
  const value: unknown = JSON.parse(stdout || "[]");
  const rows = Array.isArray(value) ? value : [value];
  const out: ProcessIdentity[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as { pid?: unknown; parent?: unknown; started?: unknown; executable?: unknown; hasFullPath?: unknown };
    if (
      rec.hasFullPath !== false &&
      typeof rec.pid === "number" && Number.isSafeInteger(rec.pid) && rec.pid > 0 &&
      typeof rec.parent === "number" && Number.isSafeInteger(rec.parent) && rec.parent >= 0 &&
      typeof rec.started === "string" && rec.started.length > 0 &&
      typeof rec.executable === "string" && rec.executable.length > 0
    ) {
      out.push({ pid: rec.pid, parent: rec.parent, started: rec.started, executable: rec.executable });
    }
  }
  return out;
}

/** HOST-EXIT-01: ownership uses a captured creation time and executable, never a process name. */
export async function processTable(): Promise<ProcessIdentity[]> {
  if (process.platform === "win32") {
    if (cachedWinHelperPath === undefined) {
      cachedWinHelperPath = resolveDesktopHelperExecutable({ platform: "win32" }) ?? null;
    }
    if (cachedWinHelperPath) {
      try {
        const { stdout } = await execute(cachedWinHelperPath, ["--sample-processes"], { ...options, timeout: 2_500 });
        if (stdout.trim().startsWith("[")) {
          return parseWindowsNativeProcessTableJson(stdout);
        }
      } catch {
        cachedWinHelperPath = null;
      }
    }
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath | Where-Object { $_.ExecutablePath -and $_.CreationDate } | ForEach-Object { @{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; started=$_.CreationDate.ToUniversalTime().Ticks.ToString(); executable=$_.ExecutablePath } }) | ConvertTo-Json -Compress"], options);
    return parseWindowsNativeProcessTableJson(stdout);
  }
  const { stdout } = await execute("/bin/ps", ["-axo", "pid=,ppid=,uid=,lstart=,stat=,comm="], options);
  return stdout.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.{24})\s+(\S+)\s+(.+)$/u.exec(line);
    if (!match || Number(match[3]) !== process.getuid?.() || match[5]!.startsWith("Z")) return [];
    return [{ pid: Number(match[1]), parent: Number(match[2]), started: match[4]!, executable: match[6]! }];
  });
}

export async function processCommand(pid: number): Promise<string> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("无效的后台进程记录");
  if (process.platform === "win32") {
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], options);
    return stdout.trim();
  }
  try { return (await execute("/bin/ps", ["-p", String(pid), "-o", "args="], options)).stdout.trim(); }
  catch (error) { if ((error as { code?: unknown }).code === 1) return ""; throw error; }
}

function sameStartedTimestamp(a: string, b: string): boolean {
  if (a === b) return true;
  // Windows CIM WMI CreationDate.Ticks has 1us resolution (always ends in '0'), while raw Win32 FILETIME has 100ns ticks.
  if (/^\d{18,}$/u.test(a) && /^\d{18,}$/u.test(b) && (a.endsWith("0") || b.endsWith("0"))) {
    return BigInt(a) / 10n === BigInt(b) / 10n;
  }
  return false;
}

export function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return a.pid === b.pid && sameStartedTimestamp(a.started, b.started) && a.executable === b.executable;
}

export function isProcessChild(parent: ProcessIdentity, child: ProcessIdentity): boolean {
  if (child.parent !== parent.pid) return false;
  // Windows retains the original parent PID after exit, so that PID may now name a newer process.
  // CIM CreationDate ticks exceed Number precision; other platforms retain their existing format.
  return !/^\d+$/u.test(parent.started) || !/^\d+$/u.test(child.started)
    || BigInt(parent.started) <= BigInt(child.started);
}

export function processTree(rows: ProcessIdentity[], root: ProcessIdentity, preserved: readonly ProcessIdentity[] = []): ProcessIdentity[] {
  const protectedProcess = (row: ProcessIdentity) => preserved.some(entry => sameProcess(entry, row));
  if (protectedProcess(root) || !rows.some(row => sameProcess(row, root))) return [];
  const result = [root]; const seen = new Set([root.pid]);
  for (let i = 0; i < result.length; i++) for (const row of rows) {
    if (isProcessChild(result[i]!, row) && !seen.has(row.pid) && !protectedProcess(row)) { seen.add(row.pid); result.push(row); }
  }
  return result;
}

export async function listeningPids(port: number): Promise<number[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("无效的后台端口记录");
  if (process.platform === "win32") {
    // The original query is correct (and returns empty for a free port); only the
    // full connection enumeration can exceed a tight timeout on a loaded hosted
    // runner. Keep the semantics and give the query room, then retry once.
    const command = `$ErrorActionPreference = 'Stop'; Get-NetTCPConnection | Where-Object { $_.State -eq 'Listen' -and $_.LocalPort -eq ${port} } | Select-Object -ExpandProperty OwningProcess`;
    const query = (timeout: number) => execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { ...options, timeout });
    let stdout: string;
    try {
      ({ stdout } = await query(15_000));
    } catch {
      // A transient CIM failure during desktop shutdown must not be read as an
      // empty port (which could leave an unverified owner) or kill an unrelated
      // process. Retry once with a longer bound before surfacing the error.
      await delay(100);
      ({ stdout } = await query(20_000));
    }
    return stdout.trim().split(/\s+/u).map(Number).filter(pid => pid > 1);
  }
  try {
    const { stdout } = await execute(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], options);
    return stdout.split("\n").filter(line => /^p\d+$/u.test(line)).map(line => Number(line.slice(1)));
  } catch (error) { if ((error as { code?: unknown }).code === 1) return []; throw error; }
}

/** Capture descendants before killing a root, then re-check each identity before every signal. */
export async function stopOwnedProcesses(owned: ProcessIdentity[], dependencies = {
  table: processTable, signal: (pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); },
  wait: () => delay(100),
}, preserve?: (rows: ProcessIdentity[]) => Promise<readonly ProcessIdentity[]>): Promise<void> {
  const tracked = new Map(owned.map(row => [row.pid, row]));
  const snapshot = async () => {
    const rows = await dependencies.table();
    const preserved = await preserve?.(rows) ?? [];
    // HOST-EXIT-07: a late Desktop record can revoke a previously captured ownership claim.
    for (const [pid, owner] of tracked) if (preserved.some(row => sameProcess(owner, row))) tracked.delete(pid);
    return { rows, preserved };
  };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const { rows, preserved } = await snapshot();
    for (const owner of [...tracked.values()]) for (const row of processTree(rows, owner, preserved)) tracked.set(row.pid, row);
    // Parents first prevents them from replacing children while the tree is being stopped.
    for (const owner of tracked.values()) {
      if (owner.pid <= 1 || owner.pid === process.pid || owner.pid === process.ppid) throw new Error("拒绝关闭当前收尾进程或其父进程");
      const { preserved: currentPreserved } = await snapshot();
      if (currentPreserved.some(row => sameProcess(owner, row))) continue;
      // Reading a protection record can yield. Re-check the signal target afterwards so a PID
      // replaced during that I/O never inherits the earlier process's termination permission.
      const current = (await dependencies.table()).find(row => row.pid === owner.pid);
      if (!current || !sameProcess(owner, current)) continue;
      try { dependencies.signal(owner.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    for (let attempt = 0; attempt < 15; attempt++) {
      const { rows: remaining } = await snapshot();
      if (![...tracked.values()].some(owner => remaining.some(row => sameProcess(owner, row)))) return;
      await dependencies.wait();
    }
  }
  throw new Error("相关后台尚未退出，请重试；本次未继续安装");
}
