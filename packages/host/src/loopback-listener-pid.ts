import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { processAlive } from "./codex-desktop-endpoint.js";

const execFileAsync = promisify(execFile);
const NEGATIVE_CACHE_MS = 5_000;

export function isLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  if (!host.startsWith("127.")) return false;
  const parts = host.split(".");
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}

function safeParseUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function isLoopbackEndpoint(value: string | undefined): boolean {
  const parsed = safeParseUrl(value);
  if (!parsed || !["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) return false;
  return isLoopbackHostname(parsed.hostname);
}

export function loopbackEndpointPort(value: string | undefined): number | undefined {
  const parsed = safeParseUrl(value);
  if (!parsed || !["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) return undefined;
  if (!isLoopbackHostname(parsed.hostname)) return undefined;
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "wss:" || parsed.protocol === "https:" ? 443 : 80;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

export function parseLsofListeningPid(stdout: string, excludePid = process.pid): number | null {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("p")) continue;
    const pid = Number(line.slice(1));
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== excludePid) return pid;
  }
  return null;
}

export function parseSsListeningPid(stdout: string, excludePid = process.pid): number | null {
  for (const match of stdout.matchAll(/\bpid=(\d+)\b/gu)) {
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== excludePid) return pid;
  }
  return null;
}

export function parseNetstatListeningPid(stdout: string, port: number, excludePid = process.pid): number | null {
  let wildcardMatch: number | null = null;
  const suffix = `:${port}`;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const cols = rawLine.trim().split(/\s+/u);
    if (cols.length < 5 || cols[0]?.toUpperCase() !== "TCP") continue;
    const localAddr = cols[1] ?? "";
    const state = cols[3]?.toUpperCase() ?? "";
    const pid = Number(cols[4]);
    if (state !== "LISTENING" || !localAddr.endsWith(suffix)) continue;
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === excludePid) continue;
    const host = localAddr.slice(0, -suffix.length);
    if (isLoopbackHostname(host)) return pid;
    if ((host === "0.0.0.0" || host === "[::]" || host === "*") && wildcardMatch === null) {
      wildcardMatch = pid;
    }
  }
  return wildcardMatch;
}

export type ExecTextFn = (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;

const defaultExecText: ExecTextFn = async (file, args, timeoutMs) => {
  const { stdout } = await execFileAsync(file, [...args], {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 512 * 1024,
  });
  return stdout;
};

export async function resolveLoopbackListenerPid(
  port: number,
  options: {
    platform?: NodeJS.Platform;
    execText?: ExecTextFn;
    alive?: (pid: number) => boolean;
    excludePid?: number;
  } = {},
): Promise<number | null> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const platform = options.platform ?? process.platform;
  const execText = options.execText ?? defaultExecText;
  const alive = options.alive ?? processAlive;
  const excludePid = options.excludePid ?? process.pid;

  if (platform === "win32") {
    const stdout = await execText("netstat.exe", ["-ano", "-p", "tcp"], 2_000).catch(() => "");
    const pid = parseNetstatListeningPid(stdout, port, excludePid);
    return pid !== null && alive(pid) ? pid : null;
  }

  const lsofArgs = ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"];
  const lsofOut = await execText("/usr/sbin/lsof", lsofArgs, 1_500)
    .catch(() => execText("lsof", lsofArgs, 1_500))
    .catch(() => "");
  const lsofPid = parseLsofListeningPid(lsofOut, excludePid);
  if (lsofPid !== null && alive(lsofPid)) return lsofPid;

  if (platform === "linux") {
    const ssOut = await execText("ss", ["-lptn", `sport = :${port}`], 1_500).catch(() => "");
    const ssPid = parseSsListeningPid(ssOut, excludePid);
    return ssPid !== null && alive(ssPid) ? ssPid : null;
  }
  return null;
}

/** O(1) live-PID memoizer keyed by loopback TCP port so snapshots do not re-spawn lsof/netstat. */
export class LoopbackPidCache {
  readonly #entries = new Map<number, { pid: number | null; checkedAt: number }>();
  readonly #inFlight = new Map<number, Promise<number | null>>();
  readonly #resolve: (port: number) => Promise<number | null>;
  readonly #alive: (pid: number) => boolean;

  constructor(options: {
    resolve?: (port: number) => Promise<number | null>;
    alive?: (pid: number) => boolean;
  } = {}) {
    this.#resolve = options.resolve ?? (port => resolveLoopbackListenerPid(port));
    this.#alive = options.alive ?? processAlive;
  }

  async resolveUrl(url: string | undefined): Promise<number | null> {
    const port = loopbackEndpointPort(url);
    return port === undefined ? null : this.resolvePort(port);
  }

  async resolvePort(port: number): Promise<number | null> {
    const now = Date.now();
    const cached = this.#entries.get(port);
    if (cached !== undefined) {
      if (cached.pid !== null && this.#alive(cached.pid)) return cached.pid;
      if (cached.pid === null && now - cached.checkedAt < NEGATIVE_CACHE_MS) return null;
    }
    const existing = this.#inFlight.get(port);
    if (existing !== undefined) return existing;
    const pending = this.#resolve(port)
      .catch(() => null)
      .then(pid => {
        this.#entries.set(port, { pid, checkedAt: Date.now() });
        return pid;
      })
      .finally(() => {
        if (this.#inFlight.get(port) === pending) this.#inFlight.delete(port);
      });
    this.#inFlight.set(port, pending);
    return pending;
  }

  clear(): void {
    this.#entries.clear();
  }
}
