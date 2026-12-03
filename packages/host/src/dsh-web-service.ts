import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { dshPackageEntry, record, resolveDshCommand } from "./dsh-client.js";
import type { PiCommand } from "./spawner.js";
import { dshWebLaunchEnvironment } from "./dsh-web-provider.js";
import { agentInvocation, stopAgentProcess } from "./agent-command.js";
import { DshWebClient } from "./dsh-web-client.js";
import { listeningPids, processTable, processTree, stopOwnedProcesses } from "./owned-processes.js";

export interface DshWebService {
  /** Private launch URL, including the process token. Never include it in logs. */
  url: string;
  cli?: PiCommand;
  /** Disconnecting Orbis does not close browser sessions owned by the Web service. */
  stop(): Promise<void>;
}

/**
 * HOST-ACTIVITY-04: what a start or restart is waiting for. `waiting` means another starter holds the
 * service lock (up to a minute); the desktop shows each stage instead of a single unchanging line.
 */
export type DshWebServiceStage = "waiting" | "stopping" | "starting";
type Options = { cli?: PiCommand; timeoutMs?: number; port?: number; onStage?: (stage: DshWebServiceStage) => void };
type Descriptor = { version: 1; owner: "orbis"; home: string; pid: number; url: string; cli: PiCommand };
const starting = new Map<string, Promise<DshWebService>>();
const execute = promisify(execFile);

export function validateDshWebUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("DeepSeek Web 启动链接无效"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.pathname !== "/" || url.hash
    || url.searchParams.getAll("token").length !== 1 || !/^[A-Za-z0-9_-]{16,}$/.test(url.searchParams.get("token") ?? "")
    || [...url.searchParams.keys()].some(key => key !== "token")) {
    throw new Error("请填写本机 dsh web 启动时输出的完整 http://127.0.0.1:端口/?token=... 链接");
  }
  return url.href;
}

function dshHome(env: NodeJS.ProcessEnv): string {
  const configured = env.DSH_HOME?.trim() ? env.DSH_HOME : join(homedir(), ".dsh");
  return resolve(configured === "~" ? homedir() : /^~[/\\]/.test(configured) ? join(homedir(), configured.slice(2)) : configured);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && "code" in error && error.code === "ESRCH"); }
}

async function existsPort(port: number): Promise<boolean> {
  if (port === 0) return false;
  return new Promise(resolve => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (result: boolean) => { socket.destroy(); resolve(result); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_500, () => finish(true));
  });
}

async function authenticated(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const cookie = response.headers.getSetCookie().map(value => value.split(";", 1)[0]).find(value => value?.startsWith("dsh-auth-"));
    await response.body?.cancel();
    if (response.status !== 303 || !cookie) return false;
    const page = await fetch(new URL("/", url), { headers: { cookie }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (!page.ok) { await page.body?.cancel(); return false; }
    return (await page.text()).includes("__DSH_BOOT__");
  } catch { return false; }
}

async function readDescriptor(path: string, home: string): Promise<Descriptor | undefined> {
  let stored: Record<string, unknown>;
  try { stored = record(JSON.parse(await readFile(path, "utf8"))); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new Error("无法读取 DeepSeek Web 服务记录", { cause: error });
  }
  if (stored.version !== 1 || stored.owner !== "orbis" || stored.home !== home
    || !Number.isSafeInteger(stored.pid) || Number(stored.pid) <= 0 || !alive(Number(stored.pid)) || typeof stored.url !== "string") return;
  // DSH-STATE-01: keep the executable launcher separate from the version-1
  // Node + package-entry descriptor consumed by released Hosts.
  const cli = record(stored.launchCli === undefined ? stored.cli : stored.launchCli);
  if (typeof cli.command !== "string" || !Array.isArray(cli.prefixArgs) || !cli.prefixArgs.every(value => typeof value === "string")) return;
  let url: string;
  try { url = validateDshWebUrl(stored.url); } catch { return; }
  if (!await authenticated(url, 3_000)) return;
  return { version: 1, owner: "orbis", home, pid: Number(stored.pid), url, cli: { command: cli.command, prefixArgs: cli.prefixArgs,
    ...(typeof cli.packageEntry === "string" ? { packageEntry: cli.packageEntry } : {}) } };
}

const handle = (url: string, cli?: PiCommand): DshWebService => ({ url, ...(cli ? { cli } : {}), stop: async () => {} });

/** Discover an authenticated existing service without creating files, locks or processes. */
export async function findDshWebService(env: NodeJS.ProcessEnv = process.env): Promise<DshWebService | undefined> {
  if (env.ORBIS_DSH_WEB_URL?.trim()) {
    const url = validateDshWebUrl(env.ORBIS_DSH_WEB_URL.trim());
    return await authenticated(url, 3_000) ? handle(url) : undefined;
  }
  const home = dshHome(env);
  const current = await readDescriptor(join(home, "cache", "orbis-web.json"), home);
  return current ? handle(current.url, current.cli) : undefined;
}

/** Check whether a running local DSH Web service currently has any active turn before restarting it. */
export async function isDshWebServiceBusy(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  let service: DshWebService | undefined;
  try { service = await findDshWebService(env); }
  catch { return false; }
  if (!service) return false;
  try {
    const client = await DshWebClient.connect({ url: service.url, env, ...(service.cli ? { cli: service.cli } : {}), timeoutMs: 3_000 });
    try {
      if (typeof client.request !== "function") return false;
      const list = record(await client.request("session/list", { _request: {} }));
      const items = Array.isArray(list.items) ? list.items : Array.isArray(list.sessions) ? list.sessions : [];
      return items.some(item => record(item).running === true);
    } finally {
      await client.stop();
    }
  } catch {
    return false;
  }
}

/** Reuse a normal authenticated Web endpoint before starting one persistent local service. */
export async function ensureDshWebService(env: NodeJS.ProcessEnv = process.env, options: Options = {}): Promise<DshWebService> {
  if (env.ORBIS_DSH_WEB_URL?.trim()) {
    const url = validateDshWebUrl(env.ORBIS_DSH_WEB_URL.trim());
    if (!await authenticated(url, options.timeoutMs ?? 5_000)) throw new Error("无法连接 DeepSeek Web，请确认服务仍在运行并更新启动时输出的完整链接");
    return handle(url, options.cli);
  }
  const home = dshHome(env);
  const existing = starting.get(home);
  if (existing) return existing;
  const pending = ensureLocalService(home, env, options);
  starting.set(home, pending);
  try { return await pending; }
  finally { if (starting.get(home) === pending) starting.delete(home); }
}

async function ensureLocalService(home: string, env: NodeJS.ProcessEnv, options: Options): Promise<DshWebService> {
  const path = join(home, "cache", "orbis-web.json");
  return withServiceLock(home, options.timeoutMs ?? 60_000, async deadline => {
    const current = await readDescriptor(path, home);
    if (current) return handle(current.url, current.cli);
    options.onStage?.("starting");
    return startLocalService(home, env, options, deadline);
  }, options.onStage);
}

/** Update completion is the explicit exception to leaving the persistent browser service running. */
export async function restartDshWebServiceAfterUpdate(env: NodeJS.ProcessEnv, cli: PiCommand,
  onStage?: (stage: DshWebServiceStage) => void): Promise<boolean> {
  const home = dshHome(env);
  return withServiceLock(home, 60_000, async deadline => {
    const path = join(home, "cache", "orbis-web.json");
    // Explicit endpoints belong to their launcher, even when a different Orbis service exists.
    if (env.ORBIS_DSH_WEB_URL?.trim()) throw new Error("当前使用手动配置的 DeepSeek Web 服务，请在其启动位置重启，并更新启动链接");
    const current = await readDescriptor(path, home);
    if (!current) {
      // A live but unauthenticated descriptor must not be treated as a successful restart.
      let stored: Record<string, unknown> = {};
      try { stored = record(JSON.parse(await readFile(path, "utf8"))); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      if (typeof stored.pid === "number" && Number.isSafeInteger(stored.pid) && stored.pid > 0 && alive(stored.pid)) {
        throw new Error("无法验证正在运行的 DeepSeek Web 服务，请手动重启");
      }
      return false;
    }
    const port = Number(new URL(current.url).port || "80");
    // Authentication identifies the service; its listening socket also has to belong to this PID.
    // Never kill a recycled descriptor PID, another Host, or an externally started Web service.
    if (current.pid === process.pid || current.pid === process.ppid) throw new Error("无法安全识别 DeepSeek Web 进程，请手动重启");
    if (process.platform === "win32") {
      const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$owners = Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess; `
        + `foreach ($owner in $owners) { $ancestor = [int]$owner; $seen = @{}; `
        + `while ($ancestor -gt 0 -and !$seen.ContainsKey($ancestor)) { $seen[$ancestor] = $true; Write-Output $ancestor; `
        + `$item = Get-CimInstance Win32_Process -Filter "ProcessId=$ancestor" -ErrorAction Stop; $ancestor = [int]$item.ParentProcessId } }`],
      { windowsHide: true, timeout: 10_000 });
      if (!stdout.trim().split(/\s+/).includes(String(current.pid))) throw new Error("DeepSeek Web 进程记录已失效，请手动重启");
      onStage?.("stopping");
      // The recorded root may now be a package-manager launcher. Its authenticated
      // listening descendant must be in that exact tree before terminating it.
      await execute(join(env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(current.pid), "/T", "/F"],
        { windowsHide: true, timeout: 10_000 });
    } else {
      const rows = await processTable();
      const root = rows.find(row => row.pid === current.pid);
      if (!root) throw new Error("DeepSeek Web 进程记录已失效，请手动重启");
      const tree = processTree(rows, root);
      const listeners = await listeningPids(port);
      if (!listeners.some(pid => tree.some(row => row.pid === pid))) {
        throw new Error("DeepSeek Web 进程记录已失效，请手动重启");
      }
      onStage?.("stopping");
      await stopOwnedProcesses(tree);
    }
    const stoppedBy = Math.min(deadline, Date.now() + 10_000);
    while ((alive(current.pid) || await existsPort(port)) && Date.now() < stoppedBy) await delay(100);
    if (alive(current.pid) || await existsPort(port)) throw new Error("DeepSeek Web 尚未退出或端口未释放，请稍后重试");
    await unlink(path);
    // Keep the same port/home, but always launch the newly verified CLI and publish its fresh token.
    onStage?.("starting");
    await startLocalService(home, env, { cli, port }, deadline);
    return true;
  }, onStage);
}

async function withServiceLock<T>(home: string, timeoutMs: number, action: (deadline: number) => Promise<T>,
  onStage?: (stage: DshWebServiceStage) => void): Promise<T> {
  const path = join(home, "cache", "orbis-web.json");
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const lockId = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let lock: FileHandle | undefined;
  let waiting = false;
  while (!lock) {
    try {
      lock = await open(lockPath, "wx", 0o600);
      await lock.writeFile(JSON.stringify({ pid: process.pid, id: lockId }));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      try {
        const owner = record(JSON.parse(await readFile(lockPath, "utf8")));
        if (typeof owner.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0 && !alive(owner.pid)) { await unlink(lockPath); continue; }
      } catch { /* The other creator may be writing or releasing the lock. */ }
      if (Date.now() >= deadline) throw new Error("另一个 DeepSeek Web 正在启动，请稍后重试");
      if (!waiting) { waiting = true; onStage?.("waiting"); }
      await delay(100);
    }
  }
  try {
    return await action(deadline);
  } finally {
    await lock.close();
    try {
      if (record(JSON.parse(await readFile(lockPath, "utf8"))).id === lockId) await unlink(lockPath);
    } catch { /* A competing process may have reclaimed the lock after our close. */ }
  }
}

async function startLocalService(home: string, env: NodeJS.ProcessEnv, options: Options, deadline: number): Promise<DshWebService> {
  const path = join(home, "cache", "orbis-web.json");
  const port = options.port ?? 3080;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("DeepSeek Web 端口无效");
  if (await existsPort(port)) throw new Error(`本机 ${port} 端口已有服务。请在设置中填写现有 DeepSeek Web 启动时输出的完整链接，接入同一会话`);
  const cli = options.cli ?? await resolveDshCommand(env);
  const outputPath = join(dirname(path), "orbis-web-output.log");
  const output = await open(outputPath, "w", 0o600);
  let child: ChildProcess;
  let failed = false;
  try {
    const invocation = agentInvocation(cli, ["--profile", "web", "--host", "127.0.0.1", "--port", String(port), "--no-open"], env);
    child = spawn(invocation.command, invocation.args, {
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      detached: true, windowsHide: true, cwd: homedir(), env: dshWebLaunchEnvironment(env), stdio: ["ignore", output.fd, output.fd],
    });
    child.once("error", () => { failed = true; });
  } finally { await output.close(); }
  try {
    while (Date.now() < deadline) {
      if (failed || child.exitCode !== null || child.signalCode !== null) throw new Error("DeepSeek Web 启动失败，请检查本机 DSH 配置");
      const text = await readFile(outputPath, "utf8");
      const printed = /(?:^|\r?\n)dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/.exec(text)?.[1];
      if (printed && await authenticated(printed, 3_000)) {
        if (child.pid === undefined) throw new Error("DeepSeek Web 启动失败");
        const descriptor: Descriptor = { version: 1, owner: "orbis", home, pid: child.pid, url: validateDshWebUrl(printed), cli };
        const packageEntry = dshPackageEntry(cli);
        const stored = packageEntry && cli.prefixArgs[0] !== packageEntry
          ? { ...descriptor, cli: { command: process.execPath, prefixArgs: [packageEntry] }, launchCli: cli }
          : descriptor;
        const temporary = `${path}.${randomUUID()}.tmp`;
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(JSON.stringify(stored)); } finally { await file.close(); }
        await rename(temporary, path);
        child.unref();
        return handle(descriptor.url, cli);
      }
      await delay(100);
    }
    throw new Error("DeepSeek Web 启动超时，请检查本机 DSH 配置");
  } catch (error) {
    // Only a service that has never been published is ours to terminate.
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      await stopAgentProcess(child, env);
      await Promise.race([exited, delay(3_000)]);
    }
    throw error;
  }
}
