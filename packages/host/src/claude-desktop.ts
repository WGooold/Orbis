import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { SessionConfigurationCatalog } from "@orbis/protocol";
import { ClaudeSessionCatalog } from "./claude-catalog.js";
import type { ClaudeLaunchRequest, ClaudeLauncher } from "./claude-launcher.js";
import { parseClaudeModsHello, type ClaudeModsBridge, type ClaudeModsHello } from "./claude-mods-bridge.js";
import { ClaudeStartupBlocked } from "./claude-startup.js";

// CLAUDE-DESKTOP-01. The Desktop UI owns the account, model, trust prompts and
// process lifetime. Neither the URI nor the mobile protocol carries credentials.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const localId = (id: string): boolean => id.startsWith("local_") && uuid.test(id.slice(6));
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: string): boolean => typeof a === "string" && isAbsolute(a)
  && (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
const unavailable = "未找到 Claude Desktop 本地 Code。请先在桌面版打开一个本地项目。";
const wrongProfile = "无法唯一确定 Claude Desktop 的本地配置，未切换账号。";
const untrusted = "请先在电脑 Claude Desktop 的 Code 页打开并确认这个项目。";
const missing = "未找到唯一匹配的 Claude Desktop 本地对话，请在电脑上检查原会话。";

function guard(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ClaudeStartupBlocked(message);
}

async function directory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && same(await realpath(path), path);
  } catch { return false; }
}

/** Only bounded, private, ordinary local records. Never report file contents in errors. */
async function record(file: string, limit = 16 * 1024 * 1024): Promise<Record<string, unknown> | undefined> {
  try {
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 1 || before.size > limit) return;
    const handle = await open(file, "r");
    try {
      const current = await handle.stat({ bigint: true });
      if (current.ino !== before.ino || current.dev !== before.dev || current.size !== before.size) return;
      const value: unknown = JSON.parse((await handle.readFile("utf8")).replace(/^\uFEFF/u, ""));
      if (object(value)) return value;
    } finally { await handle.close(); }
  } catch { /* Native records can disappear or be mid-write. */ }
}

async function directories(parent: string): Promise<string[]> {
  if (!await directory(parent)) return [];
  const names = await readdir(parent, { withFileTypes: true });
  return names.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && uuid.test(entry.name))
    .map(entry => join(parent, entry.name));
}

function localSession(row: Record<string, unknown> | undefined, nativeId: string, id: string, cwd: string): boolean {
  return row?.sessionId === nativeId && row.cliSessionId === id && same(row.cwd, cwd)
    && (row.recordKind === undefined || row.recordKind === "ccd") && !row.isArchived
    && !row.sshConfig && !row.remoteTarget && !row.wslConnection && !row.isWorkspaceRemote && !row.isHosted;
}

type Options = {
  home?: string;
  enabled: () => boolean;
  prepare: () => Promise<void>;
  openUri?: (uri: string) => Promise<void>;
};
type Intent = { cwd: string; profile: string; nativeId: string; launchId: string; pendingUntil: number; expires: number };

/** Available only from the explicitly opted-in Windows GUI Host. */
export class WindowsClaudeDesktopLauncher implements ClaudeLauncher {
  readonly #options: Options;
  readonly #home: string;
  readonly #alias: string;
  readonly #config: string;
  readonly #intents = new Map<string, Intent>();
  #opening = false;

  constructor(options: Options) {
    this.#options = options;
    this.#home = options.home ?? homedir();
    this.#config = join(this.#home, ".claude");
    this.#alias = join(this.#home, "AppData", "Local", "Microsoft", "WindowsApps", "claude-desktop.exe");
  }

  async unavailable(): Promise<string | undefined> {
    if (!this.#options.enabled()) return "请先在 Orbis 启用 Claude Code 接入。";
    if (process.env.CLAUDE_CONFIG_DIR && !same(process.env.CLAUDE_CONFIG_DIR, this.#config)) return wrongProfile;
    if (!await lstat(this.#alias).catch(() => undefined) || !await directory(this.#config)) return unavailable;
    return undefined;
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    const notice = await this.#trustedProject(cwd).then(() => "使用 Claude Desktop 的 Code 页及其当前设置。", () => untrusted);
    return { binding: "claude-desktop-local-v1", defaults: {}, models: [], permissions: [], notice };
  }

  async #profile(): Promise<string> {
    const profiles: string[] = [];
    for (const base of ["Local/Claude-3p", "Roaming/Claude", "Local/Claude"]) {
      const root = join(this.#home, "AppData", base, "claude-code-sessions");
      for (const group of await directories(root)) {
        for (const candidate of await directories(group)) {
          if (await directory(candidate)) profiles.push(candidate);
          guard(profiles.length <= 1, wrongProfile);
        }
      }
    }
    guard(profiles[0], unavailable);
    return profiles[0];
  }

  async #localProject(cwd: string): Promise<boolean> {
    return isAbsolute(cwd) && dirname(cwd) !== cwd && !same(cwd, this.#home)
      && (process.platform !== "win32" || /^[a-z]:[\\/]/iu.test(cwd))
      && !/[\p{Cc}<>|"?*:]/u.test(cwd.slice(2)) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)|[ .](?:[\\/]|$)/u.test(cwd)
      && await directory(cwd);
  }

  async #trustedProject(cwd: string): Promise<string> {
    guard(await this.#localProject(cwd), untrusted);
    const projects = (await record(join(this.#home, ".claude.json"), 32 * 1024 * 1024))?.projects;
    const entries = object(projects) ? Object.entries(projects).filter(([key]) => same(key, cwd)) : [];
    const grant = entries[0]?.[1];
    guard(entries.length === 1 && object(grant) && grant.hasTrustDialogAccepted === true
      && (grant.grantLeadsTo === undefined || same(grant.grantLeadsTo, cwd)), untrusted);
    return resolve(cwd);
  }

  // Only an exact, unarchived Desktop record is resumable. A terminal-only
  // transcript or a previous CLI id must never be imported as a second conversation.
  async #resume(profile: string, id: string, cwd: string): Promise<string> {
    const [file] = await new ClaudeSessionCatalog().scan([this.#config], id);
    guard(file && same(file.cwd, cwd), missing);
    let match: string | undefined;
    for (const entry of await readdir(profile, { withFileTypes: true })) {
      const nativeId = entry.name.slice(0, -5);
      if (!entry.isFile() || !entry.name.endsWith(".json") || !localId(nativeId)) continue;
      const row = await record(join(profile, entry.name));
      if (row?.cliSessionId !== id) continue;
      guard(!match && localSession(row, nativeId, id, cwd), missing);
      match = nativeId;
    }
    guard(match, missing);
    return match;
  }

  // "New" needs an identity before the phone can send its first turn. Only
  // create a fresh transcript in a project already used by the local app.
  async #create(profile: string, id: string, cwd: string, check: () => void): Promise<void> {
    const slug = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
    const project = join(this.#config, "projects", slug);
    guard(slug.length <= 200 && await directory(project), untrusted);
    const native = await lstat(join(profile, "local_" + id + ".json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    guard(!native, "该对话已存在，请刷新列表。");
    const timestamp = new Date().toISOString();
    const event = { type: "system", subtype: "informational", level: "info", content: "Orbis 已创建本地对话。",
      cwd, sessionId: id, uuid: randomUUID(), parentUuid: null, isSidechain: false, timestamp };
    const title = { type: "custom-title", sessionId: id, cwd, customTitle: "Orbis · " + timestamp };
    check();
    const handle = await open(join(project, id + ".jsonl"), "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new ClaudeStartupBlocked("该对话已存在，请刷新列表。");
      throw error;
    });
    try { await handle.writeFile(JSON.stringify(event) + "\n" + JSON.stringify(title) + "\n"); }
    finally { await handle.close(); }
  }

  #open(uri: string): Promise<void> {
    if (this.#options.openUri) return this.#options.openUri(uri);
    return new Promise((resolve, reject) => {
      const child = spawn(this.#alias, [uri], { shell: false, windowsHide: true, stdio: "ignore" });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
  }

  async launch(request: ClaudeLaunchRequest): Promise<"tui"> {
    const id = request.resume ?? request.sessionId ?? randomUUID();
    guard(uuid.test(id) && (request.sessionId === undefined || id === request.sessionId), missing);
    guard(!request.setup && request.spawnMode !== "headless", "Claude Desktop 仅支持本地交互会话。");
    // Android sends an empty permissions map even when the user selected no overrides.
    guard(request.configuration?.model === undefined && request.configuration?.thinking === undefined
      && Object.keys(request.configuration?.permissions ?? {}).length === 0,
      "请在 Claude Desktop 中设置模型和权限。");
    guard(!this.#opening, "Claude Desktop 正在打开另一条对话，请稍后再试。");
    this.#opening = true;
    const check = (): void => {
      request.requireCurrent?.();
      guard(this.#options.enabled(), "Claude Desktop 接入已停用。");
    };
    try {
      check();
      await this.#options.prepare();
      const reason = await this.unavailable();
      if (reason) throw new ClaudeStartupBlocked(reason);
      const cwd = await this.#trustedProject(request.cwd);
      const profile = await this.#profile();
      const nativeId = request.resume ? await this.#resume(profile, id, cwd) : "local_" + id;
      const now = Date.now();
      for (const [key, intent] of this.#intents) if (intent.expires < now) this.#intents.delete(key);
      const previous = this.#intents.get(id);
      guard(!previous || previous.pendingUntil <= now, "Claude Desktop 正在等待这条对话连接。");
      guard(previous || this.#intents.size < 128, "请稍后再打开 Claude Desktop 会话。");
      // No user text, paths, flags, prompts or shell interpretation in a deep link.
      const uri = request.resume ? "claude://code/continue?session=" + nativeId : "claude://resume?session=" + id;
      guard(profile === await this.#profile(), wrongProfile);
      await this.#trustedProject(cwd);
      if (!request.resume) await this.#create(profile, id, cwd, check);
      check();
      // Do not let a concurrent resume steal the first request's correlation token.
      // Keep late launch recovery available after the standard one-minute activation wait.
      this.#intents.set(id, { cwd, profile, nativeId, launchId: request.launchId, pendingUntil: now + 60_000, expires: now + 300_000 });
      try { await this.#open(uri); }
      catch {
        this.#intents.delete(id);
        throw new ClaudeStartupBlocked("Windows 无法打开 Claude Desktop，请检查桌面版应用执行别名。");
      }
      // The existing foreground wire mode. ClaudeBackend still waits for a verified Mods hello.
      return "tui";
    } finally {
      this.#opening = false;
    }
  }

  async #liveSession(hello: ClaudeModsHello): Promise<string | undefined> {
    const sessions = join(this.#config, "sessions");
    if (!await directory(sessions)) return;
    let match: string | undefined;
    for (const file of await readdir(sessions, { withFileTypes: true })) {
      if (!file.isFile() || !/^[1-9]\d{0,9}\.json$/u.test(file.name)) continue;
      const row = await record(join(sessions, file.name), 65_536);
      if (!row || row.sessionId !== hello.sessionId || row.kind !== "interactive" || row.version !== hello.claudeVersion
        || (row.entrypoint !== "claude-desktop" && row.entrypoint !== "claude-desktop-3p")
        || typeof row.hostSessionId !== "string" || !localId(row.hostSessionId) || !same(row.cwd, hello.cwd)
        || typeof row.pid !== "number" || !Number.isSafeInteger(row.pid) || row.pid <= 1
        || String(row.pid) + ".json" !== file.name) continue;
      try { process.kill(row.pid, 0); } catch { continue; } // Existence check only. Never adopt the Desktop process.
      if (match) return;
      match = row.hostSessionId;
    }
    return match;
  }

  /** Keep Desktop discovery separate from a terminal hello, including with an old Host.
   * The launch token is owned by this Host. Desktop cannot inherit it via the URI. */
  async hello(input: unknown, bridge: ClaudeModsBridge, current: () => boolean) {
    const reject = { ok: false as const, error: "desktop_unavailable" };
    if (!current() || !this.#options.enabled()) return reject;
    if (process.env.CLAUDE_CONFIG_DIR && !same(process.env.CLAUDE_CONFIG_DIR, this.#config)) return reject;
    if (object(input) && input.type === "probe") return { ok: true as const, desktop: true as const };
    const hello = parseClaudeModsHello(input);
    if (!hello?.interactive || !uuid.test(hello.sessionId) || hello.processId !== undefined || hello.launchId !== undefined
      || (hello.configDir !== undefined && !same(hello.configDir, this.#config))) return reject;
    try {
      const nativeId = await this.#liveSession(hello);
      if (!nativeId || !await this.#localProject(hello.cwd)) return reject;
      const profile = await this.#profile();
      const row = await record(join(profile, nativeId + ".json"));
      if (!localSession(row, nativeId, hello.sessionId, hello.cwd)) return reject;
      const saved = this.#intents.get(hello.sessionId);
      const intent = saved && saved.expires > Date.now() ? saved : undefined;
      if (intent && (intent.profile !== profile || intent.nativeId !== nativeId || !same(hello.cwd, intent.cwd))) return reject;
      if (!current() || !this.#options.enabled()) return reject;
      const result = bridge.hello({ ...hello, configDir: this.#config, ...(intent ? { launchId: intent.launchId } : {}) });
      if (result.ok && intent) intent.pendingUntil = 0;
      return result;
    } catch { return reject; }
  }
}
