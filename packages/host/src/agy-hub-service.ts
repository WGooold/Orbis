import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AcpCleanupError } from "./acp-client.js";
import { agentInvocation, stopAgentProcess } from "./agent-command.js";
import {
  agyUnifiedTokenPath,
  ensureAgyHubHomeBridge,
  parseAgyOAuthTokenMetadata,
  syncAgyProfileOAuthTokens,
  type AgyAuthConfig,
  type AgyProfileLayout,
} from "./agy-auth.js";
import {
  closeAgyTerminalTuisForSession,
  ensureAgySharedServerSettings,
  hasLiveAgyTerminalTuiForSession,
  openAgyTerminalWindow,
  resolveUserAgyCliDir,
} from "./agy-terminal.js";
import { decodeAgyWorkspaceUri } from "./agy-desktop-catalog.js";
import {
  AgyHubClient,
  AgyHubRpcError,
  buildLoopbackOrigin,
  exchangeAgyHubBootstrapToken,
  type AgyHubFetch,
  type AgyHubRpcConnection,
} from "./agy-hub-client.js";
export type { AgyHubFetch };
import { listeningPids, processTable, processTree, stopOwnedProcesses } from "./owned-processes.js";
import type { PiCommand } from "./spawner.js";
import { normalizeWorkspaceCwd } from "./workspace-path.js";

const execFileAsync = promisify(execFile);
const MAX_TRACKED_WORKSPACES = 10;
const HUB_STARTUP_TIMEOUT_MS = 18_000;
const CLI_SERVER_STARTUP_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const cliServerStartQueues = new Map<string, Promise<unknown>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function agyHubArgs(port: number, appDataDir = "antigravity-acp"): string[] {
  return ["--hub", "--hub-port", String(port), `--app_data_dir=${appDataDir}`];
}

export function parseExternalAgyHubUrl(raw: string): {
  readonly origin: string;
  readonly port: number;
  readonly bootstrapToken?: string | undefined;
} {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("ORBIS_AGY_HUB_URL 格式无效");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("ORBIS_AGY_HUB_URL 仅支持本机回环地址（127.0.0.1 / localhost / [::1]）");
  }
  if (parsed.username || parsed.password) {
    throw new Error("ORBIS_AGY_HUB_URL 不应包含用户名或密码");
  }
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 4400);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("ORBIS_AGY_HUB_URL 端口无效");
  }
  let bootstrapToken: string | undefined;
  const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  if (hash) {
    const params = new URLSearchParams(hash);
    const t = params.get("t") ?? params.get("token");
    if (t && t.trim()) bootstrapToken = t.trim();
  }
  if (!bootstrapToken) {
    const q = parsed.searchParams.get("t") ?? parsed.searchParams.get("token");
    if (q && q.trim()) bootstrapToken = q.trim();
  }
  const hostForOrigin = parsed.hostname.toLowerCase() === "localhost" ? "127.0.0.1" : parsed.hostname;
  return {
    origin: buildLoopbackOrigin(hostForOrigin, port, parsed.protocol),
    port,
    ...(bootstrapToken ? { bootstrapToken } : {}),
  };
}

async function reserveFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(err => {
        if (err || !port) rejectPort(err ?? new Error("无法分配空闲回环端口"));
        else resolvePort(port);
      });
    });
  });
}

async function atomicWriteJson(targetPath: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, targetPath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export interface AgyHubDaemonRecord {
  readonly filePath: string;
  readonly pid: number;
  readonly httpPort: number;
  readonly csrfToken: string;
  readonly lsVersion?: string | undefined;
  readonly subclientType?: string | undefined;
}

export async function readAgyHubDaemonRecords(daemonDir: string): Promise<AgyHubDaemonRecord[]> {
  const names = await readdir(daemonDir).catch(() => [] as string[]);
  const hubFiles = names.filter(name => name.startsWith("hub_") && name.endsWith(".json"));
  const records: { record: AgyHubDaemonRecord; mtimeMs: number }[] = [];
  for (const name of hubFiles) {
    const filePath = join(daemonDir, name);
    try {
      const [raw, info] = await Promise.all([readFile(filePath, "utf8"), stat(filePath)]);
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed)) continue;
      const pid = typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) ? parsed.pid : 0;
      const httpPort = typeof parsed.httpPort === "number" && Number.isInteger(parsed.httpPort) ? parsed.httpPort : 0;
      const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken.trim() : "";
      if (pid <= 0 || httpPort <= 0 || !csrfToken) continue;
      if (typeof parsed.subclientType === "string" && parsed.subclientType !== "hub") continue;
      records.push({
        mtimeMs: info.mtimeMs,
        record: {
          filePath,
          pid,
          httpPort,
          csrfToken,
          ...(typeof parsed.lsVersion === "string" ? { lsVersion: parsed.lsVersion } : {}),
          ...(typeof parsed.subclientType === "string" ? { subclientType: parsed.subclientType } : {}),
        },
      });
    } catch {
      // Ignore transient or malformed daemon files.
    }
  }
  records.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return records.map(item => item.record);
}

/**
 * Reads shared CLI server daemon descriptors (`cli-server.json` and `cli_<port>.json`)
 * inside `<HOME>/.gemini/antigravity-cli/daemon`.
 */
export async function readAgyCliServerDaemonRecords(daemonDir: string): Promise<AgyHubDaemonRecord[]> {
  const names = await readdir(daemonDir).catch(() => [] as string[]);
  const candidates = names.filter(
    name => name === "cli-server.json" || (name.startsWith("cli_") && name.endsWith(".json")),
  );
  const byEndpoint = new Map<string, { record: AgyHubDaemonRecord; mtimeMs: number }>();
  for (const name of candidates) {
    const filePath = join(daemonDir, name);
    try {
      const [raw, info] = await Promise.all([readFile(filePath, "utf8"), stat(filePath)]);
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed)) continue;
      if (typeof parsed.subclientType === "string" && parsed.subclientType !== "cli") continue;
      const pid = typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) ? parsed.pid : 0;
      const rawPort = typeof parsed.httpPort === "number" ? parsed.httpPort : parsed.port;
      const httpPort = typeof rawPort === "number" && Number.isInteger(rawPort) ? rawPort : 0;
      const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken.trim() : "";
      if (pid <= 0 || httpPort <= 0 || !csrfToken) continue;
      const lsVersion =
        typeof parsed.lsVersion === "string"
          ? parsed.lsVersion
          : typeof parsed.version === "string"
            ? parsed.version
            : undefined;
      const key = `${pid}:${httpPort}`;
      const existing = byEndpoint.get(key);
      if (!existing || info.mtimeMs >= existing.mtimeMs) {
        byEndpoint.set(key, {
          mtimeMs: info.mtimeMs,
          record: {
            filePath,
            pid,
            httpPort,
            csrfToken,
            ...(lsVersion ? { lsVersion } : {}),
            subclientType: "cli",
          },
        });
      }
    } catch {
      // Ignore transient or malformed daemon files.
    }
  }
  return [...byEndpoint.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map(item => item.record);
}

/** Tracks up to `maxNumTrackedWorkspaces` (10) workspaces in serialized LRU order on a Hub instance. */
export class AgyHubWorkspaceTracker {
  readonly #client: AgyHubRpcConnection;
  readonly #maxTracked: number;
  readonly #lru = new Map<string, number>(); // workspaceUri -> logical clock
  #hydrated = false;
  #clock = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(client: AgyHubRpcConnection, maxTracked = MAX_TRACKED_WORKSPACES) {
    this.#client = client;
    this.#maxTracked = Math.max(1, maxTracked);
  }

  static toWorkspaceUri(cwd: string): string {
    return pathToFileURL(normalizeWorkspaceCwd(cwd)).href;
  }

  #run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #hydrate(signal?: AbortSignal): Promise<void> {
    if (this.#hydrated) return;
    try {
      const res = await this.#client.call<Record<string, unknown>>("GetWorkspaceInfos", {}, { timeoutMs: 5_000, signal });
      const infos = Array.isArray(res.workspaceInfos) ? res.workspaceInfos : [];
      for (const item of infos) {
        if (isRecord(item) && typeof item.workspaceUri === "string" && item.workspaceUri.trim()) {
          const uri = item.workspaceUri.trim();
          if (!this.#lru.has(uri)) this.#lru.set(uri, ++this.#clock);
        }
      }
      this.#hydrated = true;
    } catch {
      // Leave `#hydrated = false` so the next call retries once Hub finishes warming up.
    }
  }

  ensureTracked(
    cwd: string,
    pinnedWorkspaces?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const uri = AgyHubWorkspaceTracker.toWorkspaceUri(cwd);
    return this.#run(async () => {
      signal?.throwIfAborted();
      await this.#hydrate(signal);
      if (this.#lru.has(uri)) {
        this.#lru.delete(uri);
        this.#lru.set(uri, ++this.#clock);
        return uri;
      }

      const triedVictims = new Set<string>();
      while (this.#lru.size >= this.#maxTracked) {
        let victim: string | undefined;
        for (const candidate of this.#lru.keys()) {
          if (triedVictims.has(candidate)) continue;
          const decoded = decodeAgyWorkspaceUri(candidate);
          if (!pinnedWorkspaces || (!pinnedWorkspaces.has(candidate) && (!decoded || !pinnedWorkspaces.has(decoded)))) {
            victim = candidate;
            break;
          }
        }
        if (!victim) break;
        triedVictims.add(victim);
        const removed = await this.#client
          .call("RemoveTrackedWorkspace", { workspace: victim }, { timeoutMs: 5_000, signal })
          .then(() => true, () => false);
        if (removed) {
          this.#lru.delete(victim);
        }
      }

      const added = await this.#client
        .call("AddTrackedWorkspace", { workspace: uri }, { timeoutMs: 8_000, signal })
        .then(() => true, () => false);
      if (added) {
        this.#lru.set(uri, ++this.#clock);
      }
      return uri;
    });
  }
}

export interface AgyHubServiceConnection {
  readonly transport: "hub";
  readonly owner: "orbis" | "external" | "shared";
  readonly client: AgyHubRpcConnection;
  readonly workspaces: AgyHubWorkspaceTracker;
  readonly origin: string;
  readonly pid?: number | undefined;
  readonly brainDir?: string | undefined;
  onExit?: ((reason: string) => void) | undefined;
  mintBootstrapUrl(signal?: AbortSignal): Promise<string>;
  openTerminalWindow?: ((input: {
    sessionId?: string | undefined;
    cwd: string;
    requireCurrent?: (() => void) | undefined;
  }) => Promise<void>) | undefined;
  hasTerminalWindow?: ((nativeId: string) => Promise<boolean>) | undefined;
  closeTerminalWindows?: ((nativeId: string) => Promise<boolean>) | undefined;
  openBotAcpConnection?: ((signal: AbortSignal) => Promise<import("./agy-client.js").AgyConnection>) | undefined;
  stop(): Promise<void>;
}

export function isAgyHubConnection(value: unknown): value is AgyHubServiceConnection {
  return isRecord(value) && value.transport === "hub" && isRecord(value.client);
}

function externalHubMatchesExpectedAuth(
  expectedAuth: AgyAuthConfig | undefined,
  authResult: Record<string, unknown>,
): boolean {
  if (!expectedAuth) return true;
  const authMode = typeof authResult.authMode === "string" ? authResult.authMode.trim() : "";
  if (authMode) {
    if (
      expectedAuth.authMethod === "oauth-personal" &&
      authMode !== "AUTH_MODE_UNSPECIFIED" &&
      authMode !== "AUTH_MODE_PERSONAL_CONSUMER"
    ) {
      return false;
    }
    if (
      expectedAuth.authMethod === "oauth-business" &&
      authMode !== "AUTH_MODE_UNSPECIFIED" &&
      authMode !== "AUTH_MODE_BUSINESS_LICENSED_ENTERPRISE" &&
      authMode !== "AUTH_MODE_ENTERPRISE_GATEWAY"
    ) {
      return false;
    }
  }
  if (expectedAuth.authMethod === "oauth-business" && expectedAuth.gcpProject) {
    const reportedProject = typeof authResult.projectId === "string" ? authResult.projectId.trim() : "";
    if (reportedProject && reportedProject !== expectedAuth.gcpProject) {
      return false;
    }
  }
  return true;
}

async function verifyHubAuthAndBrainDir(
  client: AgyHubRpcConnection,
  signal: AbortSignal,
  fallbackBrainDir?: string,
  expectedAuth?: AgyAuthConfig,
  expectedEmail?: string,
): Promise<{
  authenticated: boolean;
  emailMismatch?: boolean | undefined;
  reportedEmail?: string | undefined;
  brainDir?: string | undefined;
}> {
  const serverCfg = await client.call<Record<string, unknown>>("GetServerConfiguration", {}, { timeoutMs: 5_000, signal });
  const cfg = isRecord(serverCfg.config) ? serverCfg.config : {};
  const appDataDir = typeof cfg.appDataDir === "string" && cfg.appDataDir.trim() ? cfg.appDataDir.trim() : "antigravity-cli";

  let authenticated = false;
  let reportedEmail: string | undefined;
  try {
    const userRes = await client.call<Record<string, unknown>>(
      "GetUserStatus",
      { metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } },
      { timeoutMs: 10_000, signal },
    );
    const userStatus = isRecord(userRes.userStatus) ? userRes.userStatus : undefined;
    const modelData = userStatus && isRecord(userStatus.cascadeModelConfigData)
      ? userStatus.cascadeModelConfigData
      : undefined;
    const configs = modelData && Array.isArray(modelData.clientModelConfigs) ? modelData.clientModelConfigs : [];
    if (userStatus && typeof userStatus.email === "string" && userStatus.email.trim()) {
      reportedEmail = userStatus.email.trim();
      if (expectedEmail && reportedEmail.toLowerCase() !== expectedEmail.toLowerCase()) {
        return { authenticated: false, emailMismatch: true, reportedEmail };
      }
    }
    if (userStatus && (configs.length > 0 || typeof userStatus.email === "string" || typeof userStatus.name === "string")) {
      authenticated = true;
    }
  } catch (error) {
    if (error instanceof AgyHubRpcError) {
      if (/not\s+logged\s+in|unauthenticated|auth/iu.test(error.message) || error.code === "unauthenticated") {
        return { authenticated: false };
      }
    }
    const hasTokenRes = await client.call<Record<string, unknown>>("HasAuthToken", {}, { timeoutMs: 5_000, signal });
    if (hasTokenRes.hasToken === true) {
      const authStatus = await client
        .call<Record<string, unknown>>("GetAuthStatus", {}, { timeoutMs: 5_000, signal })
        .catch((): Record<string, unknown> => ({}));
      const authResult = isRecord(authStatus.authResult) ? authStatus.authResult : {};
      authenticated = authResult.hasValidAuth !== false && externalHubMatchesExpectedAuth(expectedAuth, authResult);
    }
  }

  if (authenticated && expectedAuth) {
    const authStatus = await client
      .call<Record<string, unknown>>("GetAuthStatus", {}, { timeoutMs: 4_000, signal })
      .catch((): Record<string, unknown> => ({}));
    const authResult = isRecord(authStatus.authResult) ? authStatus.authResult : {};
    if (!externalHubMatchesExpectedAuth(expectedAuth, authResult)) {
      return { authenticated: false };
    }
  }

  let brainDir = fallbackBrainDir;
  if (!brainDir) {
    try {
      const wsInfo = await client.call<Record<string, unknown>>("GetWorkspaceInfos", {}, { timeoutMs: 4_000, signal });
      const geminiDirUri = typeof wsInfo.geminiDirUri === "string" ? wsInfo.geminiDirUri : "";
      const geminiDir = geminiDirUri ? decodeAgyWorkspaceUri(geminiDirUri) : undefined;
      if (geminiDir) brainDir = join(geminiDir, appDataDir, "brain");
    } catch {
      // Optional brainDir enrichment for external Hub mode.
    }
  }
  return { authenticated, ...(reportedEmail ? { reportedEmail } : {}), ...(brainDir ? { brainDir } : {}) };
}

async function stopOrphanManagedHubDaemons(daemonDir: string): Promise<void> {
  const records = await readAgyHubDaemonRecords(daemonDir);
  if (records.length === 0) return;
  for (const rec of records) {
    if (!isProcessAlive(rec.pid) || rec.pid === process.pid || rec.pid === process.ppid) {
      await rm(rec.filePath, { force: true }).catch(() => {});
      continue;
    }
    let listeners: number[];
    try {
      listeners = await listeningPids(rec.httpPort);
    } catch {
      throw new Error(`无法确认旧 Antigravity Hub 守护进程端口状态 (PID ${rec.pid}, port ${rec.httpPort})`);
    }
    if (!listeners.includes(rec.pid)) {
      await rm(rec.filePath, { force: true }).catch(() => {});
      continue;
    }
    const rows = await processTable();
    const root = rows.find(row => row.pid === rec.pid);
    if (root) {
      await stopOwnedProcesses(processTree(rows, root));
    } else {
      try {
        process.kill(rec.pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    const waitDeadline = Date.now() + 2_000;
    while (isProcessAlive(rec.pid) && Date.now() < waitDeadline) {
      const stillListening = await listeningPids(rec.httpPort).catch(() => [rec.pid]);
      if (!stillListening.includes(rec.pid)) break;
      await delay(80, undefined, { ref: false });
    }
    const remainingListeners = await listeningPids(rec.httpPort).catch(() => (isProcessAlive(rec.pid) ? [rec.pid] : []));
    if (remainingListeners.includes(rec.pid)) {
      throw new AcpCleanupError("旧 Antigravity Hub 守护进程未退出；拒绝并发启动以避免会话库冲突", rec.pid);
    }
    await rm(rec.filePath, { force: true }).catch(() => {});
  }
}

export async function connectExternalAgyHubService(options: {
  stateDir: string;
  hubUrl: string;
  expectedAuth?: AgyAuthConfig | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  signal: AbortSignal;
  fetcher?: AgyHubFetch | undefined;
  onCredentialRejected: () => Error;
  openBotAcpConnection?: ((signal: AbortSignal) => Promise<import("./agy-client.js").AgyConnection>) | undefined;
}): Promise<AgyHubServiceConnection> {
  options.signal.throwIfAborted();
  const parsed = parseExternalAgyHubUrl(options.hubUrl);
  const cachePath = join(options.stateDir, "providers", "antigravity", "external-hub-session.json");
  const bootstrapHash = parsed.bootstrapToken
    ? createHash("sha256").update(parsed.bootstrapToken).digest("hex")
    : "";

  const probeClient = async (token: string): Promise<AgyHubClient | undefined> => {
    options.signal.throwIfAborted();
    const candidate = new AgyHubClient({ origin: parsed.origin, token, fetcher: options.fetcher });
    try {
      await candidate.call("GetServerConfiguration", {}, { timeoutMs: 3_500, signal: options.signal });
      return candidate;
    } catch {
      candidate.close();
      options.signal.throwIfAborted();
      return undefined;
    }
  };

  let client: AgyHubClient | undefined;
  let resolvedPid: number | undefined;

  // 1. Try cached exchanged sessionToken for this exact origin.
  try {
    const cachedRaw = await readFile(cachePath, "utf8");
    const cached = JSON.parse(cachedRaw) as unknown;
    if (
      isRecord(cached) &&
      cached.origin === parsed.origin &&
      typeof cached.sessionToken === "string" &&
      cached.sessionToken.trim() &&
      (!bootstrapHash || !cached.bootstrapHash || cached.bootstrapHash === bootstrapHash)
    ) {
      client = await probeClient(cached.sessionToken.trim());
      if (!client) {
        await rm(cachePath, { force: true }).catch(() => {});
      }
    }
  } catch {
    options.signal.throwIfAborted();
  }

  // 2. Try explicit `#t=<token>` directly, then via one-time `POST /auth` bootstrap exchange.
  if (!client && parsed.bootstrapToken) {
    client = await probeClient(parsed.bootstrapToken);
    if (!client) {
      try {
        const sessionToken = await exchangeAgyHubBootstrapToken({
          origin: parsed.origin,
          bootstrapToken: parsed.bootstrapToken,
          fetcher: options.fetcher,
          signal: options.signal,
        });
        client = await probeClient(sessionToken);
        if (client) {
          await atomicWriteJson(cachePath, {
            origin: parsed.origin,
            sessionToken,
            ...(bootstrapHash ? { bootstrapHash } : {}),
            updatedAt: Date.now(),
          }).catch(() => {});
        }
      } catch {
        options.signal.throwIfAborted();
      }
    }
  }

  // 3. Fall back to local CLI daemon discovery (`~/.gemini/<cli-app-dir>/daemon/hub_<port>.json`, excluding desktop `antigravity`).
  if (!client) {
    options.signal.throwIfAborted();
    const userHome = options.env?.HOME || options.env?.USERPROFILE || homedir();
    const geminiRoot = join(userHome, ".gemini");
    const subdirs = await readdir(geminiRoot).catch(() => [] as string[]);
    for (const dirName of subdirs) {
      options.signal.throwIfAborted();
      if (dirName === "antigravity" || dirName === "config") continue;
      const daemonDir = join(geminiRoot, dirName, "daemon");
      const [cliRecords, hubRecords] = await Promise.all([
        readAgyCliServerDaemonRecords(daemonDir),
        readAgyHubDaemonRecords(daemonDir),
      ]);
      const records = [...cliRecords, ...hubRecords];
      for (const rec of records) {
        options.signal.throwIfAborted();
        if (rec.httpPort !== parsed.port || !isProcessAlive(rec.pid)) continue;
        client = await probeClient(rec.csrfToken);
        if (client) {
          resolvedPid = rec.pid;
          break;
        }
      }
      if (client) break;
    }
  }

  if (!client) {
    options.signal.throwIfAborted();
    throw new Error("无法连接外部 Antigravity 服务；请检查 ORBIS_AGY_HUB_URL 与本机 agy server / agy --hub 运行状态");
  }

  try {
    const verified = await verifyHubAuthAndBrainDir(client, options.signal, undefined, options.expectedAuth);
    if (!verified.authenticated) {
      throw options.onCredentialRejected();
    }
    const activeClient = client;
    const handle: AgyHubServiceConnection = {
      transport: "hub",
      owner: "external",
      client: activeClient,
      workspaces: new AgyHubWorkspaceTracker(activeClient),
      origin: parsed.origin,
      ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
      ...(verified.brainDir ? { brainDir: verified.brainDir } : {}),
      ...(options.openBotAcpConnection ? { openBotAcpConnection: options.openBotAcpConnection } : {}),
      mintBootstrapUrl: (sig?: AbortSignal) => activeClient.mintBootstrapUrl({ signal: sig }),
      stop: async () => {
        activeClient.close();
      },
    };
    return handle;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function launchManagedAgyHubService(options: {
  profile: AgyProfileLayout;
  auth: AgyAuthConfig;
  cli: PiCommand;
  childEnv: NodeJS.ProcessEnv;
  owner: { close: () => Promise<void>; preserve: (childPid?: number) => Promise<void> };
  signal: AbortSignal;
  fetcher?: AgyHubFetch | undefined;
  onCredentialRejected: () => Error;
  openBotAcpConnection?: ((signal: AbortSignal) => Promise<import("./agy-client.js").AgyConnection>) | undefined;
}): Promise<AgyHubServiceConnection> {
  const { profile, auth, cli, childEnv, owner, signal } = options;
  let ownerSettled = false;

  try {
    await ensureAgyHubHomeBridge(profile);
    if (auth.authMethod === "oauth-personal") {
      await syncAgyProfileOAuthTokens(profile);
    }
    const daemonDir = join(profile.geminiDir, profile.appDataDir, "daemon");
    try {
      await stopOrphanManagedHubDaemons(daemonDir);
    } catch (orphanErr) {
      if (orphanErr instanceof AcpCleanupError) {
        ownerSettled = true;
        await owner.preserve(orphanErr.pid);
      }
      throw orphanErr;
    }

    let lastLaunchError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      const port = await reserveFreeLoopbackPort();
      const origin = buildLoopbackOrigin("127.0.0.1", port);
      const daemonFile = join(daemonDir, `hub_${port}.json`);
      await rm(daemonFile, { force: true }).catch(() => {});

      const invocation = agentInvocation(cli, agyHubArgs(port, profile.appDataDir), childEnv);
      const child: ChildProcess = spawn(invocation.command, invocation.args, {
        cwd: profile.directory,
        env: childEnv,
        shell: false,
        windowsHide: true,
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      let stderrTail = "";
      child.stdout?.resume();
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrTail.length < 4096) {
          stderrTail += chunk.toString("utf8").slice(0, 4096 - stderrTail.length);
        }
      });

      let childClosed = false;
      let exitCode: number | null = null;
      const childExit = new Promise<number | null>(resolveExit => {
        child.once("close", code => {
          childClosed = true;
          exitCode = code;
          resolveExit(code);
        });
        child.once("error", () => {
          childClosed = true;
          resolveExit(null);
        });
      });

      const stopChild = async (): Promise<void> => {
        if (!childClosed) {
          await stopAgentProcess(child, childEnv);
        }
        const exited = await Promise.race([
          childExit.then(() => true),
          delay(3_500, false, { ref: false }),
        ]);
        if (!exited) {
          throw new AcpCleanupError("Antigravity Hub 进程未在时限内退出；保留专用目录锁", child.pid);
        }
      };

      const onAbort = () => {
        void stopAgentProcess(child, childEnv).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });

      let client: AgyHubClient | undefined;
      try {
        const deadline = Date.now() + HUB_STARTUP_TIMEOUT_MS;
        let csrfToken = "";
        while (Date.now() < deadline) {
          signal.throwIfAborted();
          if (childClosed) break;
          try {
            const raw = await readFile(daemonFile, "utf8");
            const parsed = JSON.parse(raw) as unknown;
            if (
              isRecord(parsed) &&
              parsed.httpPort === port &&
              typeof parsed.csrfToken === "string" &&
              parsed.csrfToken.trim()
            ) {
              csrfToken = parsed.csrfToken.trim();
              break;
            }
          } catch {
            // Wait for daemon/hub_<port>.json to be written.
          }
          await delay(80, undefined, { ref: false });
        }

        if (!csrfToken) {
          if (childClosed && /address already in use|EADDRINUSE|port.*busy/iu.test(stderrTail) && attempt < 2) {
            lastLaunchError = new Error(stderrTail.trim() || `Hub port ${port} busy`);
            await stopChild().catch(() => {});
            continue;
          }
          signal.throwIfAborted();
          throw new Error(
            childClosed
              ? `Antigravity Hub 启动失败 (exit ${exitCode ?? "unknown"})`
              : "Antigravity Hub 启动超时",
          );
        }

        client = new AgyHubClient({ origin, token: csrfToken, fetcher: options.fetcher });
        const verified = await verifyHubAuthAndBrainDir(client, signal, profile.brain);
        if (!verified.authenticated) {
          throw options.onCredentialRejected();
        }

        const activeClient = client;
        let stopping = false;
        let stopPromise: Promise<void> | undefined;
        let releasePromise: Promise<void> | undefined;

        const releaseManagedResources = () =>
          (releasePromise ??= (async () => {
            if (auth.authMethod === "oauth-personal") {
              await syncAgyProfileOAuthTokens(profile).catch(() => {});
            }
            await rm(daemonFile, { force: true }).catch(() => {});
            await owner.close();
          })());

        const handle: AgyHubServiceConnection = {
          transport: "hub",
          owner: "orbis",
          client: activeClient,
          workspaces: new AgyHubWorkspaceTracker(activeClient),
          origin,
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          brainDir: verified.brainDir ?? profile.brain,
          ...(options.openBotAcpConnection ? { openBotAcpConnection: options.openBotAcpConnection } : {}),
          mintBootstrapUrl: (sig?: AbortSignal) => activeClient.mintBootstrapUrl({ signal: sig }),
          stop: () =>
            (stopPromise ??= (async () => {
              stopping = true;
              activeClient.close();
              try {
                await stopChild();
                await releaseManagedResources();
              } catch (cleanupErr) {
                await owner.preserve(cleanupErr instanceof AcpCleanupError ? cleanupErr.pid ?? child.pid : child.pid);
                throw cleanupErr;
              }
            })()),
        };

        void childExit.then(async code => {
          if (stopping) return;
          activeClient.close();
          await releaseManagedResources().catch(() => {});
          handle.onExit?.(`Antigravity Hub 已退出 (code ${code ?? "unknown"})`);
        });

        ownerSettled = true;
        return handle;
      } catch (error) {
        client?.close();
        try {
          await stopChild();
        } catch (cleanupErr) {
          ownerSettled = true;
          await owner.preserve(cleanupErr instanceof AcpCleanupError ? cleanupErr.pid ?? child.pid : child.pid);
          throw cleanupErr;
        }
        await rm(daemonFile, { force: true }).catch(() => {});
        lastLaunchError = error;
        break;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }

    ownerSettled = true;
    await owner.close();
    throw lastLaunchError instanceof Error ? lastLaunchError : new Error("Antigravity Hub 启动失败");
  } catch (error) {
    if (!ownerSettled) {
      ownerSettled = true;
      await owner.close().catch(() => {});
    }
    throw error;
  }
}

export async function stopAgyCliServer(options: {
  cli: PiCommand;
  env?: NodeJS.ProcessEnv | undefined;
  cliDir?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const baseEnv = options.env ?? process.env;
  const cliDir = options.cliDir ?? resolveUserAgyCliDir(baseEnv);
  const daemonDir = join(cliDir, "daemon");
  try {
    const invocation = agentInvocation(options.cli, ["server", "stop"], baseEnv);
    const timeoutSignal = AbortSignal.timeout(8_000);
    const combined = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    await execFileAsync(invocation.command, invocation.args, {
      env: baseEnv,
      windowsHide: true,
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      signal: combined,
    });
  } catch {
    // Fall back to direct PID check below if `agy server stop` exited non-zero.
  }

  const remaining = await readAgyCliServerDaemonRecords(daemonDir);
  for (const rec of remaining) {
    if (!isProcessAlive(rec.pid) || rec.pid === process.pid || rec.pid === process.ppid) continue;
    const listeners = await listeningPids(rec.httpPort).catch(() => [] as number[]);
    if (!listeners.includes(rec.pid)) continue;
    try {
      process.kill(rec.pid, "SIGTERM");
    } catch {
      continue;
    }
    const deadline = Date.now() + 2_500;
    while (isProcessAlive(rec.pid) && Date.now() < deadline) {
      await delay(80, undefined, { ref: false });
    }
  }
}

async function seedUnifiedTokenFromFallbackProfile(
  cliDir: string,
  fallbackProfile: AgyProfileLayout | undefined,
): Promise<{ hasFileToken: boolean; expectedEmail?: string | undefined }> {
  const unifiedPath = agyUnifiedTokenPath(cliDir);
  const existingUnified = await readFile(unifiedPath, "utf8").catch(() => "");
  const unifiedMeta = parseAgyOAuthTokenMetadata(existingUnified);

  const fallbackRaw = fallbackProfile
    ? await syncAgyProfileOAuthTokens(fallbackProfile).catch(() => null)
    : null;
  const fallbackMeta = parseAgyOAuthTokenMetadata(fallbackRaw ?? "");

  const expectedSubject = fallbackMeta.valid ? fallbackMeta.subject?.trim() : undefined;
  const expectedEmail = (
    (fallbackMeta.valid ? fallbackMeta.email : undefined) ??
    (unifiedMeta.valid ? unifiedMeta.email : undefined)
  )?.trim().toLowerCase();

  if (fallbackRaw && fallbackMeta.valid) {
    const accountDiffers =
      (expectedSubject && unifiedMeta.subject !== expectedSubject) ||
      (!expectedSubject &&
        fallbackMeta.email &&
        unifiedMeta.email?.toLowerCase() !== fallbackMeta.email.toLowerCase());
    const shouldWrite =
      !unifiedMeta.valid ||
      accountDiffers ||
      (fallbackMeta.expiryMs ?? 0) > (unifiedMeta.expiryMs ?? 0);
    if (shouldWrite) {
      await mkdir(cliDir, { recursive: true, mode: 0o700 });
      const temp = `${unifiedPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, fallbackRaw, { mode: 0o600, flag: "wx" });
        await rename(temp, unifiedPath);
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    }
    return { hasFileToken: true, ...(expectedEmail ? { expectedEmail } : {}) };
  }

  return {
    hasFileToken: unifiedMeta.valid,
    ...(expectedEmail ? { expectedEmail } : {}),
  };
}

export async function readAgyCliServerSshAuthMode(
  stateDir: string,
  cliDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (env.SSH_CONNECTION) return true;
  const resolvedCliDir = resolve(cliDir ?? resolveUserAgyCliDir(env));
  const modeFile = join(stateDir, "providers", "antigravity", "cli-server-mode.json");
  try {
    const parsed = JSON.parse(await readFile(modeFile, "utf8")) as unknown;
    if (!isRecord(parsed) || typeof parsed.pid !== "number" || typeof parsed.useSshFileAuth !== "boolean") {
      return false;
    }
    if (!isProcessAlive(parsed.pid)) return false;
    const records = await readAgyCliServerDaemonRecords(join(resolvedCliDir, "daemon"));
    if (records.length > 0 && !records.some(r => r.pid === parsed.pid)) {
      return false;
    }
    return parsed.useSshFileAuth;
  } catch {
    return false;
  }
}

/**
 * Attaches to or launches the shared local Antigravity CLI server (`agy server start`)
 * in `<HOME>/.gemini/antigravity-cli`, enabling real-time bidirectional Connect-RPC sync
 * between Orbis and native terminal `agy` TUI sessions.
 */
export async function connectOrLaunchAgyCliServer(options: {
  stateDir: string;
  auth: AgyAuthConfig;
  cli: PiCommand;
  env?: NodeJS.ProcessEnv | undefined;
  cliDir?: string | undefined;
  fallbackProfile?: AgyProfileLayout | undefined;
  signal: AbortSignal;
  fetcher?: AgyHubFetch | undefined;
  onCredentialRejected: () => Error;
  openBotAcpConnection?: ((signal: AbortSignal) => Promise<import("./agy-client.js").AgyConnection>) | undefined;
}): Promise<AgyHubServiceConnection> {
  options.signal.throwIfAborted();
  const baseEnv = options.env ?? process.env;
  const cliDir = resolve(options.cliDir ?? resolveUserAgyCliDir(baseEnv));
  const daemonDir = join(cliDir, "daemon");
  const modeFile = join(options.stateDir, "providers", "antigravity", "cli-server-mode.json");

  const withQueue = <T>(work: () => Promise<T>): Promise<T> => {
    const prev = cliServerStartQueues.get(cliDir) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    const tracked = next.finally(() => {
      if (cliServerStartQueues.get(cliDir) === tracked) {
        cliServerStartQueues.delete(cliDir);
      }
    });
    cliServerStartQueues.set(cliDir, tracked);
    return next;
  };

  return withQueue(async () => {
    options.signal.throwIfAborted();
    await ensureAgySharedServerSettings(cliDir);

    const tokenSync =
      options.auth.authMethod === "oauth-personal"
        ? await seedUnifiedTokenFromFallbackProfile(cliDir, options.fallbackProfile)
        : { hasFileToken: false, expectedEmail: undefined };
    const { hasFileToken, expectedEmail } = tokenSync;

    const readRecordedSshMode = async (pid: number): Promise<boolean> => {
      if (baseEnv.SSH_CONNECTION) return true;
      try {
        const parsed = JSON.parse(await readFile(modeFile, "utf8")) as unknown;
        if (isRecord(parsed) && parsed.pid === pid && typeof parsed.useSshFileAuth === "boolean") {
          return parsed.useSshFileAuth;
        }
      } catch {
        // Default to native keyring mode.
      }
      return false;
    };

    const probeRunningCliServer = async (): Promise<{
      client: AgyHubClient;
      record: AgyHubDaemonRecord;
      brainDir: string;
      useSshFileAuth: boolean;
    } | null> => {
      const records = await readAgyCliServerDaemonRecords(daemonDir);
      for (const rec of records) {
        options.signal.throwIfAborted();
        if (!isProcessAlive(rec.pid)) continue;
        const origin = buildLoopbackOrigin("127.0.0.1", rec.httpPort);
        const candidate = new AgyHubClient({ origin, token: rec.csrfToken, fetcher: options.fetcher });
        try {
          const verified = await verifyHubAuthAndBrainDir(
            candidate,
            options.signal,
            join(cliDir, "brain"),
            options.auth,
            expectedEmail,
          );
          if (!verified.authenticated) {
            candidate.close();
            continue;
          }
          const useSshFileAuth = await readRecordedSshMode(rec.pid);
          return {
            client: candidate,
            record: rec,
            brainDir: verified.brainDir ?? join(cliDir, "brain"),
            useSshFileAuth,
          };
        } catch {
          candidate.close();
          options.signal.throwIfAborted();
        }
      }
      return null;
    };

    let attached = await probeRunningCliServer();

    if (!attached) {
      const existingRecords = await readAgyCliServerDaemonRecords(daemonDir);
      if (existingRecords.some(r => isProcessAlive(r.pid))) {
        await stopAgyCliServer({ cli: options.cli, env: baseEnv, cliDir, signal: options.signal });
      }

      const runServerStart = async (useSsh: boolean): Promise<{ ok: boolean; output: string }> => {
        const launchEnv: NodeJS.ProcessEnv = { ...baseEnv };
        if (useSsh) {
          launchEnv.SSH_CONNECTION = "1";
        }
        if (options.auth.gcpProject) launchEnv.GOOGLE_CLOUD_PROJECT = options.auth.gcpProject;
        if (options.auth.gcpLocation) launchEnv.GOOGLE_CLOUD_LOCATION = options.auth.gcpLocation;
        const invocation = agentInvocation(options.cli, ["server", "start"], launchEnv);
        const timeoutSignal = AbortSignal.timeout(CLI_SERVER_STARTUP_TIMEOUT_MS);
        const combined = AbortSignal.any([options.signal, timeoutSignal]);
        try {
          const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
            cwd: resolve(cliDir, "..", ".."),
            env: launchEnv,
            windowsHide: true,
            timeout: CLI_SERVER_STARTUP_TIMEOUT_MS,
            maxBuffer: 512 * 1024,
            signal: combined,
          });
          return { ok: true, output: `${stdout}\n${stderr}` };
        } catch (error) {
          options.signal.throwIfAborted();
          const out = `${String((error as { stdout?: unknown }).stdout ?? "")}\n${String((error as { stderr?: unknown }).stderr ?? "")}\n${error instanceof Error ? error.message : String(error)}`;
          return { ok: false, output: out };
        }
      };

      const waitForStartedDaemon = async (
        useSsh: boolean,
      ): Promise<{
        attached: {
          client: AgyHubClient;
          record: AgyHubDaemonRecord;
          brainDir: string;
          useSshFileAuth: boolean;
        } | null;
        emailMismatch: boolean;
      }> => {
        const deadline = Date.now() + CLI_SERVER_STARTUP_TIMEOUT_MS;
        while (Date.now() < deadline) {
          options.signal.throwIfAborted();
          const records = await readAgyCliServerDaemonRecords(daemonDir);
          for (const rec of records) {
            if (!isProcessAlive(rec.pid)) continue;
            const origin = buildLoopbackOrigin("127.0.0.1", rec.httpPort);
            const candidate = new AgyHubClient({ origin, token: rec.csrfToken, fetcher: options.fetcher });
            try {
              const verified = await verifyHubAuthAndBrainDir(
                candidate,
                options.signal,
                join(cliDir, "brain"),
                options.auth,
                expectedEmail,
              );
              if (verified.emailMismatch) {
                candidate.close();
                return { attached: null, emailMismatch: true };
              }
              if (!verified.authenticated) {
                candidate.close();
                throw options.onCredentialRejected();
              }
              await atomicWriteJson(modeFile, {
                pid: rec.pid,
                useSshFileAuth: useSsh,
                ...(verified.reportedEmail ? { email: verified.reportedEmail } : {}),
                updatedAt: Date.now(),
              }).catch(() => {});
              return {
                attached: {
                  client: candidate,
                  record: rec,
                  brainDir: verified.brainDir ?? join(cliDir, "brain"),
                  useSshFileAuth: useSsh,
                },
                emailMismatch: false,
              };
            } catch (err) {
              candidate.close();
              if (err === options.onCredentialRejected || (err instanceof Error && (err.message.includes("未确认所选认证方式") || err.name === "AgyCredentialRejectedError" || /Google 未接受|未登录/u.test(err.message)))) {
                throw err;
              }
              options.signal.throwIfAborted();
            }
          }
          await delay(100, undefined, { ref: false });
        }
        return { attached: null, emailMismatch: false };
      };

      let usedSsh = Boolean(baseEnv.SSH_CONNECTION);
      let startResult = await runServerStart(usedSsh);

      if (!startResult.ok && !usedSsh && hasFileToken && /not signed in|credentials|login/iu.test(startResult.output)) {
        usedSsh = true;
        startResult = await runServerStart(true);
      }

      if (!startResult.ok) {
        if (/not signed in|credentials|run `agy login`|run 'agy login'/iu.test(startResult.output)) {
          throw options.onCredentialRejected();
        }
        throw new Error(`Antigravity CLI 共享服务启动失败：${startResult.output.trim().slice(0, 200) || "未知错误"}`);
      }

      let waited = await waitForStartedDaemon(usedSsh);
      if (!waited.attached && waited.emailMismatch && !usedSsh && hasFileToken) {
        // OS Keyring holds a different Google account than the Orbis-selected account;
        // stop the keyring-backed cli-server and relaunch in SSH_CONNECTION=1 file-token mode.
        await stopAgyCliServer({ cli: options.cli, env: baseEnv, cliDir, signal: options.signal });
        usedSsh = true;
        startResult = await runServerStart(true);
        if (!startResult.ok) {
          throw options.onCredentialRejected();
        }
        waited = await waitForStartedDaemon(true);
      }

      if (waited.emailMismatch) {
        await stopAgyCliServer({ cli: options.cli, env: baseEnv, cliDir, signal: options.signal }).catch(() => {});
        throw options.onCredentialRejected();
      }
      attached = waited.attached;

      if (!attached) {
        throw new Error("Antigravity CLI 共享服务启动后未生成可用的守护连接记录");
      }
    }

    const { client: activeClient, record: daemonRec, brainDir, useSshFileAuth } = attached;
    const origin = buildLoopbackOrigin("127.0.0.1", daemonRec.httpPort);
    let stopped = false;

    const livenessWatch = setInterval(() => {
      if (stopped) return;
      if (!isProcessAlive(daemonRec.pid)) {
        stopped = true;
        clearInterval(livenessWatch);
        activeClient.close();
        handle.onExit?.("Antigravity CLI 共享服务已停止");
      }
    }, 3_000);
    livenessWatch.unref?.();

    const handle: AgyHubServiceConnection = {
      transport: "hub",
      owner: "shared",
      client: activeClient,
      workspaces: new AgyHubWorkspaceTracker(activeClient),
      origin,
      pid: daemonRec.pid,
      brainDir,
      ...(options.openBotAcpConnection ? { openBotAcpConnection: options.openBotAcpConnection } : {}),
      mintBootstrapUrl: async () => origin,
      openTerminalWindow: ({ sessionId, cwd, requireCurrent }) =>
        openAgyTerminalWindow({
          stateDir: options.stateDir,
          cliDir,
          cwd,
          cli: options.cli,
          sessionId,
          env: baseEnv,
          useSshFileAuth,
          requireCurrent,
        }),
      hasTerminalWindow: nativeId => hasLiveAgyTerminalTuiForSession(nativeId),
      closeTerminalWindows: nativeId => closeAgyTerminalTuisForSession(nativeId),
      stop: async () => {
        if (stopped) return;
        stopped = true;
        clearInterval(livenessWatch);
        activeClient.close();
      },
    };
    return handle;
  });
}
