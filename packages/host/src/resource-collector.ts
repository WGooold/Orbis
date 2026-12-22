import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { HostMemoryMetricKind, HostResourcePlatform } from "@orbis/protocol";
import type { ProcessIdentity } from "./owned-processes.js";
import { resolveDesktopHelperExecutable } from "./remote-desktop-helper-client.js";

const execute = promisify(execFile);
const EXEC_OPTIONS = { windowsHide: true, timeout: 4_000, maxBuffer: 8 * 1024 * 1024 };

export type SampledProcess = ProcessIdentity & {
  label: string;
  cpuPercent: number;
  memoryBytes: number;
  privateBytes?: number;
};

export type HostSystemSample = {
  timestamp: number;
  platform: HostResourcePlatform;
  metricKind: HostMemoryMetricKind;
  totalBytes: number;
  availableBytes: number;
  cpuCores: number;
  loadAvg1m: number;
  processes: SampledProcess[];
};

export type ResourceCollectorDependencies = {
  platform?: NodeJS.Platform;
  uid?: number | undefined;
  now?: () => number;
  totalMem?: () => number;
  freeMem?: () => number;
  cpuCount?: () => number;
  loadAvg1m?: () => number;
  exec?: (file: string, args: readonly string[], timeoutMs?: number) => Promise<string>;
  readText?: (path: string) => Promise<string>;
  resolveHelperExecutable?: () => string | undefined;
};

export function normalizeResourcePlatform(platform: NodeJS.Platform): HostResourcePlatform {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  return "other";
}

export function cleanExecutableLabel(executable: string): string {
  const normalized = executable.trim().replaceAll("\\", "/");
  if (!normalized) return "process";
  const base = basename(normalized) || normalized;
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/iu, "") || base;
}

export function parseDarwinMemoryToken(raw: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([BKMGT]?)[+-/*]?$/iu.exec(raw.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const unit = (match[2] ?? "B").toUpperCase();
  const scale = unit === "T" ? 1024 ** 4
    : unit === "G" ? 1024 ** 3
    : unit === "M" ? 1024 ** 2
    : unit === "K" ? 1024
    : 1;
  return Math.round(amount * scale);
}

export function parseDarwinTopFootprintOutput(stdout: string): Map<number, number> {
  const footprints = new Map<number, number>();
  let inProcesses = false;
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^PID\s+MEM\b/iu.test(trimmed)) {
      inProcesses = true;
      continue;
    }
    if (!inProcesses) continue;
    const match = /^(\d+)\s+(\S+)$/u.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const bytes = parseDarwinMemoryToken(match[2]!);
    if (Number.isSafeInteger(pid) && pid > 0 && bytes !== undefined) {
      footprints.set(pid, bytes);
    }
  }
  return footprints;
}

export function parseDarwinMemoryPressure(stdout: string, totalBytes: number): number | undefined {
  const match = /System-wide memory free percentage:\s*(\d+(?:\.\d+)?)%/iu.exec(stdout);
  if (!match) return undefined;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return undefined;
  return Math.max(0, Math.min(totalBytes, Math.round(totalBytes * (pct / 100))));
}

export function parseLinuxMeminfoAvailable(content: string, totalBytes: number): number | undefined {
  const availableMatch = /^MemAvailable:\s*(\d+)\s*kB$/imu.exec(content);
  if (availableMatch) {
    const bytes = Number(availableMatch[1]) * 1024;
    if (Number.isFinite(bytes) && bytes >= 0) return Math.min(totalBytes, bytes);
  }
  return undefined;
}

export function parsePosixPsOutput(
  stdout: string,
  uid: number | undefined,
  footprints?: ReadonlyMap<number, number>,
): SampledProcess[] {
  const rows: SampledProcess[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\d+)\s+(.{24})\s+(\S+)\s+(.+)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    const rowUid = Number(match[3]);
    if (uid !== undefined && rowUid !== uid) continue;
    const stat = match[7]!;
    if (stat.startsWith("Z")) continue;
    const cpuRaw = Number(match[4]!.replace(",", "."));
    const rssKb = Number(match[5]);
    const started = match[6]!;
    const executable = match[8]!.trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parent) || parent < 0 || !executable) continue;
    const rssBytes = Number.isFinite(rssKb) && rssKb >= 0 ? Math.round(rssKb * 1024) : 0;
    const footprint = footprints?.get(pid);
    rows.push({
      pid,
      parent,
      started,
      executable,
      label: cleanExecutableLabel(executable),
      cpuPercent: Number.isFinite(cpuRaw) && cpuRaw >= 0 ? Math.round(cpuRaw * 10) / 10 : 0,
      memoryBytes: footprint ?? rssBytes,
    });
  }
  return rows;
}

type RawWinProcess = {
  pid?: unknown;
  parent?: unknown;
  started?: unknown;
  executable?: unknown;
  name?: unknown;
  workingSet?: unknown;
  privateBytes?: unknown;
  cpuMs?: unknown;
};

export function parseWindowsProcessJson(
  stdout: string,
  previousCpu: Map<string, { cpuMs: number; at: number }>,
  now: number,
): SampledProcess[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const nextKeys = new Set<string>();
  const rows: SampledProcess[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const raw = item as RawWinProcess;
    const pid = Number(raw.pid);
    const parent = Number(raw.parent);
    const started = typeof raw.started === "string" ? raw.started : "";
    const executable = typeof raw.executable === "string" && raw.executable.trim()
      ? raw.executable.trim()
      : typeof raw.name === "string" ? raw.name.trim() : "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parent) || parent < 0 || !started || !executable) {
      continue;
    }
    const key = `${pid}:${started}`;
    nextKeys.add(key);
    const cpuMs = typeof raw.cpuMs === "number" && Number.isFinite(raw.cpuMs) && raw.cpuMs >= 0 ? raw.cpuMs : 0;
    const prior = previousCpu.get(key);
    let cpuPercent = 0;
    if (prior !== undefined && now > prior.at && cpuMs >= prior.cpuMs) {
      cpuPercent = Math.round(((cpuMs - prior.cpuMs) / (now - prior.at)) * 1000) / 10;
    }
    previousCpu.set(key, { cpuMs, at: now });
    const workingSet = typeof raw.workingSet === "number" && Number.isFinite(raw.workingSet) && raw.workingSet >= 0
      ? Math.round(raw.workingSet) : 0;
    const privateBytes = typeof raw.privateBytes === "number" && Number.isFinite(raw.privateBytes) && raw.privateBytes >= 0
      ? Math.round(raw.privateBytes) : undefined;
    rows.push({
      pid,
      parent,
      started,
      executable,
      label: cleanExecutableLabel(typeof raw.name === "string" && raw.name.trim() ? raw.name : executable),
      cpuPercent,
      memoryBytes: workingSet,
      ...(privateBytes === undefined ? {} : { privateBytes }),
    });
  }
  for (const key of previousCpu.keys()) {
    if (!nextKeys.has(key)) previousCpu.delete(key);
  }
  return rows;
}

const WINDOWS_SAMPLE_SCRIPT = [
  "$procs = @{}; Get-Process -ErrorAction SilentlyContinue | ForEach-Object {",
  "  $cpu = 0; try { if ($null -ne $_.TotalProcessorTime) { $cpu = [double]$_.TotalProcessorTime.TotalMilliseconds } } catch {}",
  "  $procs[[int]$_.Id] = @{ ws = [double]$_.WorkingSet64; pb = [double]$_.PrivateMemorySize64; cpu = $cpu; name = [string]$_.ProcessName }",
  "};",
  "@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath,Name -ErrorAction SilentlyContinue | Where-Object { $_.CreationDate } | ForEach-Object {",
  "  $id = [int]$_.ProcessId; $perf = $procs[$id];",
  "  $exe = if ($_.ExecutablePath) { [string]$_.ExecutablePath } elseif ($_.Name) { [string]$_.Name } else { '' };",
  "  if ($exe) { @{ pid = $id; parent = [int]$_.ParentProcessId; started = $_.CreationDate.ToUniversalTime().Ticks.ToString(); executable = $exe; name = if ($perf) { $perf.name } else { [string]$_.Name }; workingSet = if ($perf) { $perf.ws } else { 0 }; privateBytes = if ($perf) { $perf.pb } else { 0 }; cpuMs = if ($perf) { $perf.cpu } else { 0 } } }",
  "}) | ConvertTo-Json -Compress",
].join(" ");

export class HostResourceCollector {
  readonly #platform: NodeJS.Platform;
  readonly #uid: number | undefined;
  readonly #now: () => number;
  readonly #totalMem: () => number;
  readonly #freeMem: () => number;
  readonly #cpuCount: () => number;
  readonly #loadAvg1m: () => number;
  readonly #exec: (file: string, args: readonly string[], timeoutMs?: number) => Promise<string>;
  readonly #readText: (path: string) => Promise<string>;
  readonly #resolveHelperExecutable: () => string | undefined;
  readonly #winCpu = new Map<string, { cpuMs: number; at: number }>();
  #cachedSample: { at: number; sample: HostSystemSample } | undefined;
  #inFlight: Promise<HostSystemSample> | undefined;
  #darwinAvailableCache: { at: number; bytes: number } | undefined;
  #cachedHelperPath: string | null | undefined;

  constructor(deps: ResourceCollectorDependencies = {}) {
    this.#platform = deps.platform ?? process.platform;
    this.#uid = "uid" in deps ? deps.uid : process.getuid?.();
    this.#now = deps.now ?? Date.now;
    this.#totalMem = deps.totalMem ?? totalmem;
    this.#freeMem = deps.freeMem ?? freemem;
    this.#cpuCount = deps.cpuCount ?? (() => Math.max(1, cpus().length));
    this.#loadAvg1m = deps.loadAvg1m ?? (() => Math.max(0, loadavg()[0] ?? 0));
    this.#exec = deps.exec ?? (async (file, args, timeoutMs) => {
      const { stdout } = await execute(file, [...args], {
        ...EXEC_OPTIONS,
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      });
      return stdout;
    });
    this.#readText = deps.readText ?? (path => readFile(path, "utf8"));
    this.#resolveHelperExecutable = deps.resolveHelperExecutable
      ?? (deps.exec === undefined ? () => resolveDesktopHelperExecutable({ platform: this.#platform }) : () => undefined);
  }

  #helperExecutable(): string | undefined {
    if (this.#cachedHelperPath === undefined) {
      this.#cachedHelperPath = this.#resolveHelperExecutable() ?? null;
    }
    return this.#cachedHelperPath ?? undefined;
  }

  async #sampleWindowsProcessesRaw(): Promise<string> {
    const helper = this.#helperExecutable();
    if (helper) {
      try {
        const out = await this.#exec(helper, ["--sample-processes"], 2_500);
        if (out.trim().startsWith("[")) return out;
      } catch {
        this.#cachedHelperPath = null;
      }
    }
    return this.#exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SAMPLE_SCRIPT], 6_000).catch(() => "[]");
  }

  async #sampleDarwinFootprintsRaw(): Promise<string> {
    const helper = this.#helperExecutable();
    if (helper) {
      try {
        const out = await this.#exec(helper, ["--sample-footprints"], 1_500);
        if (out.includes("PID MEM")) return out;
      } catch {
        this.#cachedHelperPath = null;
      }
    }
    return this.#exec("/usr/bin/top", ["-l", "1", "-s", "0", "-stats", "pid,mem"], 2_500).catch(() => "");
  }

  invalidate(): void {
    this.#cachedSample = undefined;
  }

  async sample(maxAgeMs = 900): Promise<HostSystemSample> {
    const now = this.#now();
    if (this.#cachedSample !== undefined && now - this.#cachedSample.at <= maxAgeMs) {
      return this.#cachedSample.sample;
    }
    if (this.#inFlight !== undefined) return this.#inFlight;
    const task = this.#collect().finally(() => {
      if (this.#inFlight === task) this.#inFlight = undefined;
    });
    this.#inFlight = task;
    const sample = await task;
    this.#cachedSample = { at: sample.timestamp, sample };
    return sample;
  }

  async #collect(): Promise<HostSystemSample> {
    const timestamp = this.#now();
    const totalBytes = Math.max(1, Math.round(this.#totalMem()));
    const cpuCores = Math.max(1, Math.round(this.#cpuCount()));
    const platform = normalizeResourcePlatform(this.#platform);

    if (this.#platform === "win32") {
      const stdout = await this.#sampleWindowsProcessesRaw();
      const processes = parseWindowsProcessJson(stdout, this.#winCpu, timestamp);
      const totalCpu = processes.reduce((sum, row) => sum + row.cpuPercent, 0);
      return {
        timestamp,
        platform,
        metricKind: "workingSet",
        totalBytes,
        availableBytes: Math.max(0, Math.min(totalBytes, Math.round(this.#freeMem()))),
        cpuCores,
        loadAvg1m: Math.round((totalCpu / 100) * 100) / 100,
        processes,
      };
    }

    const psPromise = this.#exec("/bin/ps", ["-axo", "pid=,ppid=,uid=,pcpu=,rss=,lstart=,stat=,comm="], 4_000).catch(() => "");
    if (this.#platform === "darwin") {
      const [psStdout, topStdout, availableBytes] = await Promise.all([
        psPromise,
        this.#sampleDarwinFootprintsRaw(),
        this.#readDarwinAvailableBytes(timestamp, totalBytes),
      ]);
      const footprints = topStdout ? parseDarwinTopFootprintOutput(topStdout) : undefined;
      const processes = parsePosixPsOutput(psStdout, this.#uid, footprints && footprints.size > 0 ? footprints : undefined);
      return {
        timestamp,
        platform,
        metricKind: footprints && footprints.size > 0 ? "footprint" : "rss",
        totalBytes,
        availableBytes,
        cpuCores,
        loadAvg1m: Math.round(this.#loadAvg1m() * 100) / 100,
        processes,
      };
    }

    const [psStdout, availableBytes] = await Promise.all([
      psPromise,
      this.#readLinuxAvailableBytes(totalBytes),
    ]);
    return {
      timestamp,
      platform,
      metricKind: "rss",
      totalBytes,
      availableBytes,
      cpuCores,
      loadAvg1m: Math.round(this.#loadAvg1m() * 100) / 100,
      processes: parsePosixPsOutput(psStdout, this.#uid),
    };
  }

  async #readDarwinAvailableBytes(now: number, totalBytes: number): Promise<number> {
    if (this.#darwinAvailableCache !== undefined && now - this.#darwinAvailableCache.at < 4_000) {
      return Math.min(totalBytes, this.#darwinAvailableCache.bytes);
    }
    const stdout = await this.#exec("/usr/bin/memory_pressure", ["-Q"], 2_000).catch(() => "");
    const parsed = stdout ? parseDarwinMemoryPressure(stdout, totalBytes) : undefined;
    const bytes = parsed ?? Math.max(0, Math.min(totalBytes, Math.round(this.#freeMem())));
    this.#darwinAvailableCache = { at: now, bytes };
    return bytes;
  }

  async #readLinuxAvailableBytes(totalBytes: number): Promise<number> {
    if (this.#platform === "linux") {
      const content = await this.#readText("/proc/meminfo").catch(() => "");
      const parsed = content ? parseLinuxMeminfoAvailable(content, totalBytes) : undefined;
      if (parsed !== undefined) return parsed;
    }
    return Math.max(0, Math.min(totalBytes, Math.round(this.#freeMem())));
  }
}
