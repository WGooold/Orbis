import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, open, readFile, rm, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { AcpCleanupError, AcpClient, AcpResponseError, record, type AcpConnection } from "./acp-client.js";
import { agentCommandForEntry, agentInvocation, cliPathDirs } from "./agent-command.js";
import { meetsMinimumAgentVersion } from "./agent-installation.js";
import { agyKey, agyKeyFailure, verifyAgyKey, type AgyKeyCheck } from "./agy-credential.js";
import {
  agyAuthIssue,
  agyProfile,
  agyUsesGoogle,
  parseAgyAuthConfig,
  removeAgyProfileOAuthTokens,
  syncAgyProfileOAuthTokens,
  writeAgyProfileOAuthTokens,
  type AgyAuthConfig,
  type AgyAuthMethod,
} from "./agy-auth.js";
import {
  agyHubArgs,
  connectExternalAgyHubService,
  connectOrLaunchAgyCliServer,
  launchManagedAgyHubService,
  readAgyCliServerSshAuthMode,
  stopAgyCliServer,
  type AgyHubFetch,
  type AgyHubServiceConnection,
} from "./agy-hub-service.js";
import type { PiCommand } from "./spawner.js";

const execFileAsync = promisify(execFile);

export const AGY_VERSION = "1.5.17";
export const AGY_HUB_MIN_VERSION = "1.6.2";
export { agyHubArgs, connectOrLaunchAgyCliServer, launchManagedAgyHubService, readAgyCliServerSshAuthMode, stopAgyCliServer };
export type AgyTransportMode = "auto" | "cli-server" | "hub";
export type AgyProfile = ReturnType<typeof agyProfile>;
export interface AgyConnection extends AcpConnection {
  readonly brainDir?: string | undefined;
}
export type AgyBackendConnection = AgyConnection | AgyHubServiceConnection;
export type AgyProcessOptions = {
  env?: NodeJS.ProcessEnv; cli?: PiCommand; signal?: AbortSignal; verify?: typeof verifyAgyKey;
  hubFetcher?: AgyHubFetch;
  onAuthorizationUrl?: (url: string) => void;
};

export class AgyCredentialRejectedError extends Error {
  constructor() { super("Antigravity CLI 未确认所选认证方式；请在 Host 本机检查登录"); }
}

export class AgyProfileLockedError extends Error {
  constructor() { super("Antigravity CLI 专用目录已被占用"); }
}

export class AgyCliMissingError extends Error {
  constructor() { super("未找到 Antigravity CLI；请使用 Host 可见的安装路径"); }
}

export class AgyCliIncompatibleError extends Error {}

const activeProfileLocks = new Set<string>();

function isDeadPid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  // EPERM still proves the PID exists; only ESRCH means the process is gone.
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

function isStaleLockContent(raw: string, lockKey: string): boolean {
  if (!raw || activeProfileLocks.has(lockKey)) return false;
  if (/^\d+\s*$/u.test(raw)) {
    const pid = Number(raw.trim());
    return pid !== process.pid && isDeadPid(pid);
  }
  try {
    const parsed = record(JSON.parse(raw));
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
    if (parsed.preserved === true) {
      const childPid = parsed.childPid;
      if (typeof childPid === "number" && Number.isSafeInteger(childPid) && childPid > 0) return isDeadPid(childPid);
      return pid !== process.pid && isDeadPid(pid);
    }
    return pid !== process.pid && isDeadPid(pid);
  } catch {
    return false;
  }
}

async function reclaimStaleLock(lockPath: string, lockKey: string, expectedRaw: string): Promise<boolean> {
  const recoverPath = `${lockPath}.recover`;
  let guard: FileHandle | undefined;
  for (let attempt = 0; attempt < 2 && !guard; attempt++) {
    try {
      guard = await open(recoverPath, "wx", 0o600);
      await guard.writeFile(`${process.pid}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const recoverRaw = await readFile(recoverPath, "utf8").catch(() => "");
      if (/^\d+\s*$/u.test(recoverRaw)) {
        const recoverPid = Number(recoverRaw.trim());
        if (recoverPid !== process.pid && isDeadPid(recoverPid)) {
          await unlink(recoverPath).catch(() => {});
          continue;
        }
      }
      return false;
    }
  }
  if (!guard) return false;
  try {
    const current = await readFile(lockPath, "utf8").catch(() => "");
    if (current !== expectedRaw || !isStaleLockContent(current, lockKey)) return false;
    await unlink(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    await guard.close().catch(() => {});
    await unlink(recoverPath).catch(() => {});
  }
}

export async function resolveAgy(env: NodeJS.ProcessEnv): Promise<PiCommand> {
  const entry = env.ORBIS_AGY_ENTRY?.trim();
  if (entry && !isAbsolute(entry)) throw new Error("ORBIS_AGY_ENTRY 必须是绝对路径");
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const home = env.HOME || env.USERPROFILE || homedir();
  const dirs = [...cliPathDirs(env), join(home, ".local", "bin")];
  if (process.platform === "win32" && env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, "agy", "bin"));
  for (const candidate of entry ? [entry] : dirs.filter(isAbsolute).map(dir => join(dir, name))) {
    if (!await stat(candidate).then(s => s.isFile(), () => false)) continue;
    if (/\.[cm]?js$/iu.test(candidate)) return agentCommandForEntry(candidate, env);
    if (process.platform === "win32" && entry) {
      const firstLine = await readFile(candidate, "utf8").then(raw => raw.split(/\r?\n/u, 1)[0] ?? "", () => "");
      if (firstLine.startsWith("#!") && /\bnode(?:\.exe)?\b/iu.test(firstLine)) {
        return { command: process.execPath, prefixArgs: [candidate] };
      }
    }
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) {
      return { command: candidate, prefixArgs: [] };
    }
  }
  throw new AgyCliMissingError();
}

export const findAgy = async (env = process.env): Promise<boolean> => resolveAgy(env).then(() => true, () => false);

export function agyArgs(geminiDir?: string, appDataDir = "orbis-agy"): string[] {
  return ["acp", "--stdio", "--disable-telemetry", "--sandbox", "--app-data-dir", appDataDir,
    ...(geminiDir ? ["--gemini-dir", geminiDir] : [])];
}

/** Match the CLI's dedicated non-ACP-stdio login mode; unlike the agent process it has no sandbox flag. */
export function agyLoginArgs(geminiDir: string, appDataDir = "antigravity-acp"): string[] {
  return ["acp", "--app-data-dir", appDataDir, "--gemini-dir", geminiDir, "--login"];
}

export async function connectAgy(options: AgyProcessOptions & {
  cwd?: string; geminiDir?: string; appDataDir?: string; authMethod?: AgyAuthMethod;
}): Promise<AcpClient> {
  const cli = options.cli ?? await resolveAgy(options.env ?? process.env);
  const authMethod = options.authMethod ?? "gemini-api-key";
  const key = agyKey(options.env?.GEMINI_API_KEY) ?? agyKey(options.env?.GOOGLE_API_KEY);
  const args = agyArgs(options.geminiDir, options.appDataDir);
  return AcpClient.launch(cli, args, "Antigravity CLI", {
    ...options, ...(key ? { redact: (line: string) => line.replaceAll(key, "[REDACTED]") } : {}), timeoutMs: 15_000, validate(result) {
      const caps = record(result.agentCapabilities);
      const list = record(caps.sessionCapabilities).list;
      if (!meetsMinimumAgentVersion(record(result.agentInfo).version, AGY_VERSION) || result.protocolVersion !== 1 || caps.loadSession !== true
        || list === null || typeof list !== "object" || Array.isArray(list)) {
        throw new AgyCliIncompatibleError(`需要 Antigravity CLI ${AGY_VERSION} 或更新版本与 ACP v1 list/load 能力`);
      }
      if (!Array.isArray(result.authMethods) || !result.authMethods.some(method => record(method).id === authMethod)) {
        throw new AgyCliIncompatibleError("Antigravity CLI 未提供所选认证方式");
      }
    },
  });
}

/** Explicit auth settings, never inherited Google/Relay secrets. OAuth stays in the CLI. */
export function agyBrowserCommand(executable = process.execPath, platform = process.platform): string {
  const marker = "__ORBIS_ANTIGRAVITY_AUTH_URL__";
  const source = `process.stderr.on("error",()=>process.exit(0)).write(${JSON.stringify(marker)}+JSON.stringify(process.argv[1])+"\\n",()=>process.exit(0))`;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const command = [executable, "-e", source, "--", "%s"].map(quote).join(" ");
  if (command.includes(platform === "win32" ? ";" : ":") || /[\r\n\0]/u.test(executable) || executable.includes("%s")) {
    throw new Error("Antigravity browser helper path is not supported");
  }
  return command;
}

export function agyEnvironment(env: NodeJS.ProcessEnv, profile: AgyProfile, auth: AgyAuthConfig, browser = false): NodeJS.ProcessEnv {
  const { home, temp, geminiDir } = profile;
  const result: NodeJS.ProcessEnv = {};
  const allowed = ["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "LANG", "LC_ALL",
    ...(browser ? ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] : [])];
  for (const name of allowed) {
    const source = env[name] ?? (process.platform === "win32" ? Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1] : undefined);
    if (source !== undefined) result[name] = source;
  }
  Object.assign(result, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"), TMPDIR: temp, TMP: temp, TEMP: temp,
    GEMINI_HOME: geminiDir, AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  });
  // The pinned CLI chooses its own profile-local storage for remote sign-in.
  // Only personal uses that native flow; never inject any token or OAuth client identity.
  if (auth.authMethod === "oauth-personal") result.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  if (browser) {
    const runtime = process.platform === "win32" ? env.ORBIS_AGY_NODE_RUNTIME || process.execPath : process.execPath;
    result.BROWSER = agyBrowserCommand(runtime);
  }
  if (auth.authMethod === "gemini-api-key") result.GEMINI_API_KEY = auth.apiKey;
  if (auth.authMethod === "agent-platform") {
    if (auth.apiKey) result.GOOGLE_API_KEY = auth.apiKey;
    else {
      // ADC is an explicit choice; permit the official auth library to find the default
      // user credentials, without honoring an ambient GOOGLE_APPLICATION_CREDENTIALS override.
      const userHome = env.HOME || env.USERPROFILE || homedir();
      result.HOME = userHome;
      result.USERPROFILE = userHome;
      if (process.platform === "win32") result.APPDATA = env.APPDATA || join(userHome, "AppData", "Roaming");
    }
  }
  return result;
}

export async function lockAgyProfile(profile: AgyProfile, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await Promise.all([profile.home, profile.temp].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const lockKey = resolve(profile.lock);
  if (activeProfileLocks.has(lockKey)) throw new AgyProfileLockedError();
  let owner: FileHandle | undefined;
  for (let attempt = 0; attempt < 2 && !owner; attempt++) {
    try {
      owner = await open(profile.lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === 0) {
        const raw = await readFile(profile.lock, "utf8").catch(() => "");
        if (isStaleLockContent(raw, lockKey) && await reclaimStaleLock(profile.lock, lockKey, raw)) continue;
      }
      throw new AgyProfileLockedError();
    }
  }
  if (!owner) throw new AgyProfileLockedError();
  const handle = owner;
  const lockId = randomUUID();
  activeProfileLocks.add(lockKey);
  let handleClosed = false;
  let release: Promise<void> | undefined;
  let preserved: Promise<void> | undefined;
  const closeHandle = async () => {
    if (handleClosed) return;
    handleClosed = true;
    await handle.close();
  };
  const unlinkIfOwned = async () => {
    try {
      const current = await readFile(profile.lock, "utf8");
      if (record(JSON.parse(current)).id === lockId) await unlink(profile.lock);
    } catch { /* Another owner already reclaimed or removed the lock. */ }
  };
  const close = () => release ??= (async () => {
    activeProfileLocks.delete(lockKey);
    if (preserved) await preserved;
    else await closeHandle();
    await unlinkIfOwned();
  })();
  const preserve = (childPid?: number) => preserved ??= (async () => {
    activeProfileLocks.delete(lockKey);
    if (!handleClosed) {
      const payload = JSON.stringify({
        pid: process.pid,
        ...(typeof childPid === "number" && Number.isSafeInteger(childPid) && childPid > 0 ? { childPid } : {}),
        preserved: true,
        id: lockId,
      }) + "\n";
      await handle.truncate(0).catch(() => {});
      await handle.write(payload, 0, "utf8").catch(() => {});
    }
    await closeHandle();
  })();
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, id: lockId })}\n`);
    signal?.throwIfAborted();
  } catch (error) {
    await close();
    throw error;
  }
  return { close, preserve };
}

export async function writeAgySettings(profile: AgyProfile, auth: AgyAuthConfig): Promise<void> {
  if (auth.authMethod === "gemini-api-key") return; // No migration or rewrite of the existing native profile.
  const directory = join(profile.geminiDir, profile.appDataDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const gcp = { ...(auth.gcpProject ? { project: auth.gcpProject } : {}), ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}) };
  await writeFile(join(directory, "settings.json"), `${JSON.stringify({ auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length ? { gcp } : {}) })}\n`, { mode: 0o600 });
}

/** Headless service; only the explicit local setup flow may start browser authentication. */
export async function openAgyProfile(stateDir: string, signal: AbortSignal, options: AgyProcessOptions & {
  key?: unknown; auth?: AgyAuthConfig; instanceId?: string;
  beforeConnect?: ((profile: AgyProfile) => Promise<void>) | undefined;
}): Promise<AgyConnection> {
  signal.throwIfAborted();
  const auth = parseAgyAuthConfig(options.auth ?? options.key);
  if (!auth) throw new Error(agyKeyFailure("invalid"));
  const issue = agyAuthIssue(auth);
  if (issue) throw new Error(issue);
  const env = options.env ?? process.env;
  const cli = options.cli ?? await resolveAgy(env);
  if (auth.authMethod === "gemini-api-key") {
    const verification = await (options.verify ?? verifyAgyKey)(auth.apiKey, signal);
    signal.throwIfAborted();
    if (verification !== "verified") throw new Error(agyKeyFailure(verification));
  }
  const profile = agyProfile(stateDir, auth.authMethod, options.instanceId);
  let owner: Awaited<ReturnType<typeof lockAgyProfile>> | undefined;
  let client: AcpClient | undefined;
  try {
    owner = await lockAgyProfile(profile, signal);
    await writeAgySettings(profile, auth);
    if (options.beforeConnect) {
      await options.beforeConnect(profile);
      signal.throwIfAborted();
    }
    if (auth.authMethod === "oauth-personal") {
      await syncAgyProfileOAuthTokens(profile).catch(() => {});
    }
    client = await connectAgy({ cli, env: agyEnvironment(env, profile, auth), cwd: profile.directory,
      geminiDir: profile.geminiDir, appDataDir: profile.appDataDir, authMethod: auth.authMethod, signal });
    const unlockedOwner = owner;
    const stop = client.stop.bind(client);
    let cleanup: Promise<void> | undefined;
    client.stop = () => cleanup ??= stop().then(unlockedOwner.close, async error => {
      await unlockedOwner.preserve(error instanceof AcpCleanupError ? error.pid ?? client?.pid : client?.pid);
      throw error;
    });
    const abort = () => { void client?.stop().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      // The official CLI determines whether its saved Google sign-in still works.
      // No browser from background work, and never extract its credentials.
      if (!agyUsesGoogle(auth.authMethod)) await client.request("authenticate", { methodId: auth.authMethod }, 20_000);
      signal.throwIfAborted();
      if (!client.connected) throw new Error("ACP 已断开");
      return Object.assign(client, { brainDir: profile.brain });
    } finally { signal.removeEventListener("abort", abort); }
  } catch (error) {
    if (client) await client.stop();
    else if (error instanceof AcpCleanupError) await owner?.preserve(error.pid);
    else await owner?.close();
    if (error instanceof AcpResponseError) throw new AgyCredentialRejectedError();
    if (error instanceof AgyProfileLockedError || error instanceof AgyCliMissingError || error instanceof AgyCliIncompatibleError || error instanceof AcpCleanupError) throw error;
    signal.throwIfAborted();
    if (error instanceof Error && error.name !== "AbortError" && "code" in error) throw new Error("Antigravity CLI 专用目录或进程不可用");
    throw error;
  }
}

const cachedCliVersions = new Map<string, string>();

export function resolveAgyTransportMode(env: NodeJS.ProcessEnv = process.env): AgyTransportMode {
  const raw = env.ORBIS_AGY_TRANSPORT?.trim().toLowerCase();
  if (!raw || raw === "auto" || raw === "cli-server" || raw === "server") return "cli-server";
  if (raw === "hub") return "hub";
  if (raw === "acp") {
    throw new AgyCliIncompatibleError("Antigravity CLI 终端实时同步已移除 ACP 模式；请升级至 Antigravity CLI 1.6.2+");
  }
  throw new Error("ORBIS_AGY_TRANSPORT 仅支持 auto、cli-server 或 hub");
}

async function probeAgyCliVersionDetailed(
  cli: PiCommand,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ version?: string | undefined; probeFailed: boolean }> {
  signal?.throwIfAborted();
  let cacheKey: string | undefined;
  if (cli.prefixArgs.length === 0) {
    const info = await stat(cli.command).catch(() => undefined);
    if (info) {
      cacheKey = `${cli.command}\0${info.mtimeMs}\0${info.size}`;
      const hit = cachedCliVersions.get(cacheKey);
      if (hit) return { version: hit, probeFailed: false };
    }
  }
  try {
    const invocation = agentInvocation(cli, ["--version"], env);
    const timeoutSignal = AbortSignal.timeout(3_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
      env,
      windowsHide: true,
      timeout: 3_000,
      maxBuffer: 64 * 1024,
      signal: combined,
    });
    const text = `${stdout}\n${stderr}`;
    const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(text);
    const version = match?.[1];
    if (version && cacheKey) {
      if (cachedCliVersions.size >= 32) cachedCliVersions.clear();
      cachedCliVersions.set(cacheKey, version);
    }
    return { ...(version ? { version } : {}), probeFailed: !version };
  } catch {
    signal?.throwIfAborted();
    return { probeFailed: true };
  }
}

export async function probeAgyCliVersion(
  cli: PiCommand,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await probeAgyCliVersionDetailed(cli, env, signal);
  return res.version;
}

/**
 * Antigravity CLI (`AgentKind = "agy"`) C/S opener:
 * - Default (`cli-server`): attaches to or launches the shared local CLI server (`agy server start`)
 *   in `<HOME>/.gemini/antigravity-cli`, sharing live memory state bidirectionally with terminal `agy` TUIs.
 * - Explicit `ORBIS_AGY_SERVER_URL` / `ORBIS_AGY_HUB_URL`: attaches to an explicit local Connect-RPC endpoint.
 * - Explicit `ORBIS_AGY_TRANSPORT=hub`: launches a managed isolated `agy --hub` WebUI server.
 * User-facing ACP fallback has been removed; requires Google OAuth and `agy >= 1.6.2`.
 */
export async function openAgyBackend(
  stateDir: string,
  signal: AbortSignal,
  options: AgyProcessOptions & { key?: unknown; auth?: AgyAuthConfig; instanceId?: string },
): Promise<AgyBackendConnection> {
  signal.throwIfAborted();
  const auth = parseAgyAuthConfig(options.auth ?? options.key);
  if (!auth) throw new Error(agyKeyFailure("invalid"));
  const issue = agyAuthIssue(auth);
  if (issue) throw new Error(issue);

  const env = options.env ?? process.env;
  const transport = resolveAgyTransportMode(env);
  const externalHubUrl = env.ORBIS_AGY_SERVER_URL?.trim() || env.ORBIS_AGY_HUB_URL?.trim();

  if (!agyUsesGoogle(auth.authMethod)) {
    throw new AgyCliIncompatibleError(
      "Antigravity CLI 实时终端同步仅支持 Google 账号（OAuth）登录；请在电脑端运行 agy login 或在 Host 登录 Google 账号",
    );
  }

  const baseInstanceId = options.instanceId ?? "orbis:agy:default";
  const primaryProfile = agyProfile(stateDir, auth.authMethod, baseInstanceId);
  const botInstanceId = `${baseInstanceId}:bot-acp`;
  const openBotAcpConnection = async (botSignal: AbortSignal): Promise<AgyConnection> => {
    return openAgyProfile(stateDir, botSignal, {
      ...options,
      auth,
      instanceId: botInstanceId,
      beforeConnect:
        auth.authMethod === "oauth-personal"
          ? async botProfile => {
              const latestToken = await syncAgyProfileOAuthTokens(primaryProfile);
              if (latestToken) {
                await writeAgyProfileOAuthTokens(botProfile, latestToken);
              } else {
                await removeAgyProfileOAuthTokens(botProfile);
              }
            }
          : undefined,
    });
  };

  if (externalHubUrl) {
    return connectExternalAgyHubService({
      stateDir,
      hubUrl: externalHubUrl,
      expectedAuth: auth,
      env,
      signal,
      fetcher: options.hubFetcher,
      onCredentialRejected: () => new AgyCredentialRejectedError(),
      openBotAcpConnection,
    });
  }

  const cli = options.cli ?? await resolveAgy(env);
  const versionProbe = await probeAgyCliVersionDetailed(cli, env, signal);
  signal.throwIfAborted();
  if (!versionProbe.version || !meetsMinimumAgentVersion(versionProbe.version, AGY_HUB_MIN_VERSION)) {
    throw new AgyCliIncompatibleError(
      versionProbe.version
        ? `Antigravity CLI 实时终端同步需要 ${AGY_HUB_MIN_VERSION} 或更新版本（当前 ${versionProbe.version}）；请运行 agy update 升级`
        : "无法探测 Antigravity CLI 版本；请检查 CLI 可执行文件是否正常响应 --version",
    );
  }

  if (transport === "cli-server") {
    try {
      return await connectOrLaunchAgyCliServer({
        stateDir,
        auth,
        cli,
        env,
        fallbackProfile: primaryProfile,
        signal,
        fetcher: options.hubFetcher,
        onCredentialRejected: () => new AgyCredentialRejectedError(),
        openBotAcpConnection,
      });
    } catch (error) {
      if (
        error instanceof AgyProfileLockedError ||
        error instanceof AgyCliMissingError ||
        error instanceof AgyCliIncompatibleError ||
        error instanceof AcpCleanupError ||
        error instanceof AgyCredentialRejectedError
      ) {
        throw error;
      }
      signal.throwIfAborted();
      throw error;
    }
  }

  let owner: Awaited<ReturnType<typeof lockAgyProfile>> | undefined;
  let handedOff = false;
  try {
    const childEnv = agyEnvironment(env, primaryProfile, auth);
    owner = await lockAgyProfile(primaryProfile, signal);
    await writeAgySettings(primaryProfile, auth);
    handedOff = true;
    return await launchManagedAgyHubService({
      profile: primaryProfile,
      auth,
      cli,
      childEnv,
      owner,
      signal,
      fetcher: options.hubFetcher,
      onCredentialRejected: () => new AgyCredentialRejectedError(),
      openBotAcpConnection,
    });
  } catch (error) {
    if (!handedOff) await owner?.close().catch(() => {});
    if (
      error instanceof AgyProfileLockedError ||
      error instanceof AgyCliMissingError ||
      error instanceof AgyCliIncompatibleError ||
      error instanceof AcpCleanupError ||
      error instanceof AgyCredentialRejectedError
    ) {
      throw error;
    }
    signal.throwIfAborted();
    if (error instanceof Error && error.name !== "AbortError" && "code" in error) {
      throw new Error("Antigravity CLI 专用目录或进程不可用");
    }
    throw error;
  }
}

/** Verify a candidate without touching the active profile. Google sign-in is verified in its own native profile. */
export async function verifyAgyConnection(value: unknown, options: AgyProcessOptions & { stateDir?: string; instanceId?: string } = {}): Promise<AgyKeyCheck> {
  const auth = parseAgyAuthConfig(value);
  if (!auth || agyAuthIssue(auth)) return "invalid";
  const google = agyUsesGoogle(auth.authMethod);
  if (google && !options.stateDir) return "invalid";
  if (auth.authMethod === "gemini-api-key") {
    const verification = await (options.verify ?? verifyAgyKey)(auth.apiKey, options.signal);
    options.signal?.throwIfAborted();
    if (verification !== "verified") return verification;
  }
  const env = options.env ?? process.env;
  let transportMode: AgyTransportMode;
  try {
    transportMode = resolveAgyTransportMode(env);
  } catch {
    return "invalid";
  }
  const externalUrl = env.ORBIS_AGY_SERVER_URL?.trim() || env.ORBIS_AGY_HUB_URL?.trim();
  if (google && externalUrl) {
    const signal = options.signal ?? new AbortController().signal;
    let hub: AgyHubServiceConnection | undefined;
    try {
      hub = await connectExternalAgyHubService({
        stateDir: options.stateDir!,
        hubUrl: externalUrl,
        expectedAuth: auth,
        env,
        signal,
        fetcher: options.hubFetcher,
        onCredentialRejected: () => new AgyCredentialRejectedError(),
      });
      signal.throwIfAborted();
      return "verified";
    } catch (error) {
      signal.throwIfAborted();
      return error instanceof AgyCredentialRejectedError ? "rejected" : "unavailable";
    } finally {
      await hub?.stop().catch(() => {});
    }
  }
  if (google && !options.instanceId?.startsWith("orbis:agy:staging:") && transportMode === "cli-server") {
    const signal = options.signal ?? new AbortController().signal;
    let cliCandidate: PiCommand | undefined;
    try {
      cliCandidate = options.cli ?? await resolveAgy(env);
    } catch (err) {
      if (err instanceof AgyCliMissingError) return "cliMissing";
    }
    if (cliCandidate) {
      const versionProbe = await probeAgyCliVersionDetailed(cliCandidate, env, signal);
      signal.throwIfAborted();
      if (versionProbe.version && !meetsMinimumAgentVersion(versionProbe.version, AGY_HUB_MIN_VERSION)) {
        return "cliIncompatible";
      }
      if (versionProbe.version) {
        let srv: AgyHubServiceConnection | undefined;
        try {
          srv = await connectOrLaunchAgyCliServer({
            stateDir: options.stateDir!,
            auth,
            cli: cliCandidate,
            env,
            fallbackProfile: agyProfile(options.stateDir!, auth.authMethod, options.instanceId),
            signal,
            fetcher: options.hubFetcher,
            onCredentialRejected: () => new AgyCredentialRejectedError(),
          });
          signal.throwIfAborted();
          return "verified";
        } catch (error) {
          signal.throwIfAborted();
          return error instanceof AgyCredentialRejectedError ? "rejected"
            : error instanceof AgyProfileLockedError ? "profileBusy"
            : error instanceof AgyCliMissingError ? "cliMissing"
            : error instanceof AgyCliIncompatibleError ? "cliIncompatible"
            : "unavailable";
        } finally {
          await srv?.stop().catch(() => {});
        }
      }
    }
  }
  const temp = google ? undefined : await mkdtemp(join(tmpdir(), "orbis-agy-auth-check-"));
  const directory = temp ?? options.stateDir!;
  const signal = options.signal ?? new AbortController().signal;
  let client: AcpConnection | undefined;
  let result: AgyKeyCheck = "unavailable";
  try {
    client = await openAgyProfile(directory, signal, { ...options, auth, verify: async () => "verified" });
    const abort = () => { void client?.stop().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      const sessions = record(await client.request("session/list", {}, 5_000));
      result = Array.isArray(sessions.sessions) ? "verified" : "unavailable";
    } finally { signal.removeEventListener("abort", abort); }
  } catch (error) {
    result = error instanceof AgyCredentialRejectedError || error instanceof AcpResponseError && error.code === -32000 ? "rejected"
      : error instanceof AgyProfileLockedError || error instanceof AcpCleanupError ? "profileBusy"
      : error instanceof AgyCliMissingError ? "cliMissing"
      : error instanceof AgyCliIncompatibleError ? "cliIncompatible"
      : "unavailable";
  } finally {
    try {
      await client?.stop();
      if (temp && !await stat(agyProfile(temp, auth.authMethod, options.instanceId).lock).then(() => true, () => false)) await rm(temp, { recursive: true, force: true });
    } catch (cleanupError) {
      if (!temp && cleanupError instanceof AcpCleanupError) result = "profileBusy";
      else if (result === "verified") result = "unavailable";
    }
  }
  signal.throwIfAborted();
  return result;
}
