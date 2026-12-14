// Isolated per-account Claude Code CLAUDE_CONFIG_DIR profiles, modeled on Orca's
// ClaudeAccountService / ClaudeProfileRouter: each managed account owns its own auth
// folder (and native scoped Keychain entry), while sharing history, skills and plugins
// with the user's primary Claude config directory.
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { agentInvocation, claudeCommandForEntry, stopAgentProcess } from "./agent-command.js";
import { findClaudeExecutable } from "./claude-integration-install.js";
import { prepareClaude } from "./provider-claude.js";
import { ProviderError } from "./provider-error.js";

const execFileAsync = promisify(execFile);
type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

const SHARED_DIRS = ["projects", "sessions", "skills", "commands", "agents", "plugins", "hooks", "plans", "todos"] as const;
const SHARED_FILES = ["history.jsonl"] as const;
const CLAUDE_AUTH_HOSTS = new Set(["claude.ai", "claude.com", "console.anthropic.com"]);
const LOCAL_CALLBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LINK_POLL_MS = 250;
const HELPER_NAME = ".orbis-claude-browser";
const HELPER_SCRIPT = "#!/bin/sh\nprintf '%s' \"$1\" > \"$0.tmp\" && mv \"$0.tmp\" \"$0.link\"\n";

export type ClaudeStoredAccount = {
  id: string;
  email: string;
  organizationUuid?: string;
  organizationName?: string;
  displayName?: string;
  planType?: string;
  authenticatedAt: number;
  updatedAt: number;
};

export type ClaudeOAuthAccount = ClaudeStoredAccount & {
  profileHome: string;
  needsSignIn?: boolean;
};

export type ClaudeNativeLoginInfo = {
  email: string;
  organizationUuid?: string;
  organizationName?: string;
  planType?: string;
  savedAccountId?: string;
};

export type ClaudeLoginHandle = {
  accountId: string;
  authorizationUrl?: string;
  waitForCompletion: Promise<ClaudeOAuthAccount>;
  cancel: () => Promise<void>;
};

type Store = { version: 1; accounts: ClaudeStoredAccount[] };

export function isClaudeLocalSignInUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || !CLAUDE_AUTH_HOSTS.has(url.hostname)) return false;
    const redirectRaw = url.searchParams.get("redirect_uri");
    if (!redirectRaw) return true;
    const redirect = new URL(redirectRaw);
    return redirect.protocol === "http:" && LOCAL_CALLBACK_HOSTS.has(redirect.hostname);
  } catch {
    return false;
  }
}

export function claudeProfileHome(stateDir: string, accountId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(accountId)) throw new ProviderError("无效的 Claude 账号标识");
  return join(stateDir, "claude-profiles", accountId, "home");
}

function claudeStateFileForDir(configDir: string, systemClaudeDir: string, userHome: string): string {
  // Default `~/.claude` keeps global state at `~/.claude.json`; custom CLAUDE_CONFIG_DIR keeps it inside `<dir>/.claude.json`.
  const normalizedDir = resolve(configDir);
  const defaultDir = resolve(join(userHome, ".claude"));
  if (normalizedDir === defaultDir && resolve(systemClaudeDir) === defaultDir) {
    return join(userHome, ".claude.json");
  }
  return join(configDir, ".claude.json");
}

function readPlanType(raw: unknown): string | undefined {
  const oauth = object(object(raw).claudeAiOauth ?? object(raw)["claude.ai_oauth"]);
  const sub = text(oauth.subscriptionType);
  if (!sub) return undefined;
  const tier = text(oauth.rateLimitTier);
  const mult = /(?:^|_)max_(\d+x)$/i.exec(tier)?.[1];
  return sub.toLowerCase() === "max" && mult ? `max_${mult.toLowerCase()}` : sub;
}

export async function readClaudeFolderIdentity(configDir: string, systemClaudeDir: string, userHome = homedir()): Promise<{
  email: string; organizationUuid?: string; organizationName?: string; planType?: string;
} | null> {
  const candidates = [
    claudeStateFileForDir(configDir, systemClaudeDir, userHome),
    join(configDir, ".claude.json"),
  ];
  let parsedState: Obj | null = null;
  for (const path of new Set(candidates)) {
    try {
      const data = object(JSON.parse(await readFile(path, "utf8")));
      if (text(object(data.oauthAccount).emailAddress)) { parsedState = data; break; }
    } catch { /* try next */ }
  }
  if (!parsedState) return null;
  const acct = object(parsedState.oauthAccount);
  const email = text(acct.emailAddress);
  if (!email) return null;
  const organizationUuid = text(acct.organizationUuid) || undefined;
  const organizationName = text(acct.organizationName) || undefined;
  let planType: string | undefined;
  try {
    const creds = JSON.parse(await readFile(join(configDir, ".credentials.json"), "utf8"));
    planType = readPlanType(creds);
  } catch { /* ignore file absence; never trigger keychain prompt */ }
  return {
    email,
    ...(organizationUuid ? { organizationUuid } : {}),
    ...(organizationName ? { organizationName } : {}),
    ...(planType ? { planType } : {}),
  };
}

function sameClaudeIdentity(left: { email: string; organizationUuid?: string }, right: { email: string; organizationUuid?: string }): boolean {
  return left.email.trim().toLowerCase() === right.email.trim().toLowerCase()
    && (!left.organizationUuid || !right.organizationUuid || left.organizationUuid === right.organizationUuid);
}

async function linkSharedEntry(source: string, target: string, isDir: boolean, platform: NodeJS.Platform): Promise<void> {
  let canonical: string;
  try { canonical = await realpath(source); } catch { return; }
  const existing = await lstat(target).catch(() => null);
  if (existing) {
    if (existing.isSymbolicLink()) {
      const linked = await realpath(target).catch(() => null);
      if (linked === canonical) return;
      await unlink(target).catch(() => {});
    } else if (isDir && existing.isDirectory()) {
      const entries = await readdir(target).catch(() => ["nonempty"]);
      if (entries.length > 0) return;
      await rmdir(target).catch(() => {});
    } else {
      return;
    }
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const linkType = isDir ? (platform === "win32" ? "junction" : "dir") : "file";
  await symlink(source, target, linkType).catch(() => {});
}

async function unlinkSymlinksRecursively(dir: string): Promise<void> {
  const entries = await readdir(dir).catch(() => []);
  for (const name of entries) {
    const full = join(dir, name);
    const info = await lstat(full).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      await unlink(full).catch(() => rmdir(full).catch(() => {}));
    } else if (info.isDirectory()) {
      await unlinkSymlinksRecursively(full);
    }
  }
}

export async function removeClaudeProfileFolder(stateDir: string, accountId: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const home = claudeProfileHome(stateDir, accountId);
  const folder = dirname(home);
  if (platform === "darwin" && !["1", "true"].includes((process.env.ORBIS_NO_KEYCHAIN ?? "").toLowerCase())) {
    const canonical = await realpath(home).catch(() => home);
    for (const candidate of new Set([home, canonical])) {
      const suffix = createHash("sha256").update(candidate.normalize("NFC")).digest("hex").slice(0, 8);
      const service = `Claude Code-credentials-${suffix}`;
      for (let i = 0; i < 3; i++) {
        const deleted = await execFileAsync("/usr/bin/security", ["delete-generic-password", "-s", service], { timeout: 5_000 }).then(() => true, () => false);
        if (!deleted) break;
      }
    }
  }
  await unlinkSymlinksRecursively(folder);
  await rm(folder, { recursive: true, force: true });
}

export async function provisionClaudeProfile(stateDir: string, accountId: string, systemClaudeDir: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const home = claudeProfileHome(stateDir, accountId);
  await mkdir(home, { recursive: true, mode: 0o700 });
  for (const dir of SHARED_DIRS) {
    await linkSharedEntry(join(systemClaudeDir, dir), join(home, dir), true, platform);
  }
  for (const file of SHARED_FILES) {
    await linkSharedEntry(join(systemClaudeDir, file), join(home, file), false, platform);
  }
  await syncClaudeProfileOfficialSettings(systemClaudeDir, home);
  return home;
}

export async function syncClaudeProfileOfficialSettings(systemClaudeDir: string, profileHome: string, profileConfig: Obj = { env: {} }): Promise<void> {
  let systemLive: Obj = {};
  try { systemLive = object(JSON.parse(await readFile(join(systemClaudeDir, "settings.json"), "utf8"))); } catch { /* ignore */ }
  const merged = prepareClaude(profileConfig, systemLive);
  const target = join(profileHome, "settings.json");
  await mkdir(profileHome, { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

export type ClaudeLoginRunner = (input: {
  profileHome: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onAuthorizationUrl?: (url: string) => void;
}) => Promise<void>;

async function defaultClaudeLoginRunner(input: {
  profileHome: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onAuthorizationUrl?: (url: string) => void;
}): Promise<void> {
  const platform = process.platform;
  const claude = await findClaudeExecutable(input.env, platform);
  if (!claude) throw new ProviderError("未找到 Claude Code CLI，请先安装后再添加账号");
  const cmd = await claudeCommandForEntry(claude, input.env, platform);
  const loginEnv: NodeJS.ProcessEnv = { ...input.env, CLAUDE_CONFIG_DIR: input.profileHome };
  // Strip ambient third-party API overrides so `claude auth login` always runs Claude.ai OAuth cleanly.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) delete loginEnv[key];

  const helperPath = join(input.profileHome, HELPER_NAME);
  const linkPath = `${helperPath}.link`;
  let useHelper = false;
  if (platform !== "win32") {
    try {
      await Promise.all([helperPath, linkPath, `${helperPath}.tmp`].map(p => rm(p, { force: true })));
      await writeFile(helperPath, HELPER_SCRIPT, { mode: 0o700 });
      loginEnv.BROWSER = helperPath;
      useHelper = true;
    } catch { useHelper = false; }
  }

  const invocation = agentInvocation(cmd, ["auth", "login", "--claudeai"], loginEnv);
  const child = spawn(invocation.command, invocation.args, {
    cwd: input.profileHome,
    env: loginEnv,
    shell: false,
    windowsHide: true,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    stdio: ["pipe", "pipe", "pipe"],
    detached: platform !== "win32",
  });

  const pollAbort = new AbortController();
  const stopSignal = AbortSignal.any([input.signal, pollAbort.signal]);
  let emittedUrl = false;
  const emitUrl = (candidate: string) => {
    if (emittedUrl || stopSignal.aborted) return;
    if (isClaudeLocalSignInUrl(candidate)) {
      emittedUrl = true;
      input.onAuthorizationUrl?.(candidate.trim());
    }
  };

  if (useHelper) {
    void (async () => {
      while (!stopSignal.aborted && !emittedUrl) {
        const raw = await readFile(linkPath, "utf8").catch(() => null);
        if (raw && raw.trim()) { emitUrl(raw.trim()); break; }
        await delay(LINK_POLL_MS, undefined, { signal: stopSignal }).catch(() => {});
      }
    })();
  }

  let outputTail = "";
  const scanOutput = (chunk: Buffer) => {
    const textChunk = chunk.toString("utf8");
    outputTail = (outputTail + textChunk).slice(-4000);
    const match = /https:\/\/(?:claude\.ai|claude\.com|console\.anthropic\.com)\/[^\s"'<>]+/u.exec(textChunk);
    if (match) emitUrl(match[0]);
  };
  child.stdout?.on("data", scanOutput);
  child.stderr?.on("data", scanOutput);

  const onAbort = () => { void stopAgentProcess(child).catch(() => {}); };
  input.signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(onAbort, LOGIN_TIMEOUT_MS);
  timeout.unref();

  try {
    const code = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("close", exitCode => resolveExit(exitCode));
    });
    if (input.signal.aborted) throw new ProviderError("已取消 Claude 账号登录");
    if (code !== 0) {
      throw new ProviderError("Claude 账号登录未完成，请重试");
    }
  } finally {
    clearTimeout(timeout);
    pollAbort.abort();
    input.signal.removeEventListener("abort", onAbort);
    if (useHelper) {
      await Promise.all([helperPath, linkPath, `${helperPath}.tmp`].map(p => rm(p, { force: true }))).catch(() => {});
    }
  }
}

export class ClaudeOAuthAccounts {
  readonly #file: string;
  #activeLogin: { abort: AbortController; accountId: string; isNew: boolean; done: Promise<void> } | null = null;
  constructor(
    readonly stateDir: string,
    readonly now = Date.now,
    readonly loginRunner: ClaudeLoginRunner = defaultClaudeLoginRunner,
    readonly platform: NodeJS.Platform = process.platform,
    readonly userHome = homedir(),
  ) {
    this.#file = join(stateDir, "claude-oauth-accounts.json");
  }

  async #load(): Promise<Store> {
    let raw: string;
    try { raw = await readFile(this.#file, "utf8"); }
    catch (error) { if (object(error).code === "ENOENT") return { version: 1, accounts: [] }; throw error; }
    const data = object(JSON.parse(raw));
    if (data.version !== 1 || !Array.isArray(data.accounts)) throw new ProviderError("Claude 账号目录格式无效，未覆盖现有文件");
    return data as Store;
  }

  async #save(store: Store): Promise<void> {
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temp, this.#file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  profileHome(accountId: string): string {
    return claudeProfileHome(this.stateDir, accountId);
  }

  async allProfileHomes(): Promise<string[]> {
    const store = await this.#load().catch(() => ({ version: 1 as const, accounts: [] as ClaudeStoredAccount[] }));
    return store.accounts.map(a => claudeProfileHome(this.stateDir, a.id));
  }

  async list(systemClaudeDir: string): Promise<ClaudeOAuthAccount[]> {
    const store = await this.#load();
    return Promise.all(store.accounts.map(async a => {
      const home = claudeProfileHome(this.stateDir, a.id);
      const live = await readClaudeFolderIdentity(home, systemClaudeDir, this.userHome);
      const exists = await stat(home).then(s => s.isDirectory(), () => false);
      return {
        ...a,
        ...(live?.planType ? { planType: live.planType } : {}),
        ...(live?.organizationName ? { organizationName: live.organizationName } : {}),
        profileHome: home,
        needsSignIn: !exists || !live,
      };
    }));
  }

  async inspectSystemDefault(systemClaudeDir: string): Promise<ClaudeNativeLoginInfo | null> {
    const live = await readClaudeFolderIdentity(systemClaudeDir, systemClaudeDir, this.userHome);
    if (!live) return null;
    const store = await this.#load().catch(() => ({ version: 1 as const, accounts: [] as ClaudeStoredAccount[] }));
    const same = store.accounts.find(a => sameClaudeIdentity(a, live));
    return {
      ...live,
      ...(same ? { savedAccountId: same.id } : {}),
    };
  }

  async rename(id: string, displayName: string, systemClaudeDir: string): Promise<ClaudeOAuthAccount[]> {
    const trimmed = displayName.trim();
    if (trimmed.length > 80) throw new ProviderError("账号名称不能超过 80 个字符");
    const store = await this.#load();
    const account = store.accounts.find(a => a.id === id);
    if (!account) throw new ProviderError("Claude 账号不存在");
    if (trimmed) account.displayName = trimmed; else delete account.displayName;
    account.updatedAt = this.now();
    await this.#save(store);
    return this.list(systemClaudeDir);
  }

  async remove(id: string, systemClaudeDir: string): Promise<ClaudeOAuthAccount[]> {
    if (this.#activeLogin?.accountId === id) await this.cancelLogin();
    const store = await this.#load();
    store.accounts = store.accounts.filter(a => a.id !== id);
    await this.#save(store);
    await removeClaudeProfileFolder(this.stateDir, id, this.platform);
    return this.list(systemClaudeDir);
  }

  async cancelLogin(): Promise<void> {
    const current = this.#activeLogin;
    if (!current) return;
    current.abort.abort();
    await current.done.catch(() => {});
  }

  async login(options: {
    targetId?: string;
    systemClaudeDir: string;
    env?: NodeJS.ProcessEnv;
    onAuthorizationUrl?: (url: string) => void;
  }): Promise<ClaudeOAuthAccount> {
    if (this.#activeLogin) throw new ProviderError("Claude 账号登录已在进行，请先完成或取消");
    const store = await this.#load();
    const saved = options.targetId ? store.accounts.find(a => a.id === options.targetId) : undefined;
    if (options.targetId && !saved) throw new ProviderError("待重新登录的 Claude 账号不存在");
    const accountId = saved?.id ?? randomUUID();
    const isNew = !saved;
    const abort = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>(r => { resolveDone = r; });
    this.#activeLogin = { abort, accountId, isNew, done };

    try {
      const profileHome = await provisionClaudeProfile(this.stateDir, accountId, options.systemClaudeDir, this.platform);
      await this.loginRunner({
        profileHome,
        env: options.env ?? process.env,
        signal: abort.signal,
        ...(options.onAuthorizationUrl ? { onAuthorizationUrl: options.onAuthorizationUrl } : {}),
      });
      await provisionClaudeProfile(this.stateDir, accountId, options.systemClaudeDir, this.platform);
      const live = await readClaudeFolderIdentity(profileHome, options.systemClaudeDir, this.userHome);
      if (!live) throw new ProviderError("未检测到已完成的 Claude 登录，请重试");

      const latest = await this.#load();
      const duplicate = latest.accounts.find(a => a.id !== accountId && sameClaudeIdentity(a, live));
      if (duplicate) {
        if (isNew) await removeClaudeProfileFolder(this.stateDir, accountId, this.platform);
        throw new ProviderError(`账号 ${live.email} 已在列表中，无需重复添加`);
      }

      const timestamp = this.now();
      const record: ClaudeStoredAccount = {
        id: accountId,
        email: live.email,
        ...(live.organizationUuid ? { organizationUuid: live.organizationUuid } : {}),
        ...(live.organizationName ? { organizationName: live.organizationName } : {}),
        ...(saved?.displayName ? { displayName: saved.displayName } : {}),
        ...(live.planType ? { planType: live.planType } : {}),
        authenticatedAt: timestamp,
        updatedAt: timestamp,
      };
      latest.accounts = [...latest.accounts.filter(a => a.id !== accountId), record];
      await this.#save(latest);
      return { ...record, profileHome, needsSignIn: false };
    } catch (error) {
      if (isNew) await removeClaudeProfileFolder(this.stateDir, accountId, this.platform).catch(() => {});
      throw error;
    } finally {
      if (this.#activeLogin?.accountId === accountId) this.#activeLogin = null;
      resolveDone();
    }
  }
}
