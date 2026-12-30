import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RuntimeMetadata, SessionConfigurationCatalog } from "@orbis/protocol";
import { AgentLaunchRevoked } from "./agent-backend.js";
import { ClaudeSessionCatalog } from "./claude-catalog.js";
import type { ClaudeHookBridge } from "./claude-hook-bridge.js";
import { CLAUDE_MARKETPLACE, CLAUDE_PLUGIN } from "./claude-integration-install.js";
import type { ClaudeLaunchRequest, ClaudeLauncher } from "./claude-launcher.js";
import {
  parseClaudeModsHello,
  type ClaudeModsBridge,
  type ClaudeModsHello,
} from "./claude-mods-bridge.js";
import { ClaudeStartupBlocked } from "./claude-startup.js";
import { isWindowsWorkspacePath, sameWorkspaceCwd } from "./workspace-path.js";

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const PID_FILE_RE = /^[1-9]\d{0,9}\.json$/u;
const DESKTOP_SESSION_BINDING = "claude-desktop-local-v1";
const LAUNCH_PENDING_WINDOW_MS = 60_000;
const LAUNCH_CORRELATION_TTL_MS = 300_000;
const MAX_TRACKED_INTENTS = 128;
const MAX_VERIFIED_GENERATIONS = 256;
const MAX_PROJECT_SLUG_LENGTH = 200;

/**
 * Entrypoints used by official 1P subscription (`local-agent`) and 3P/Desktop
 * local Code engines (`claude-desktop`, `claude-desktop-3p`, `local_agent`).
 */
const DESKTOP_ENGINE_ENTRYPOINTS = new Set([
  "claude-desktop",
  "claude-desktop-3p",
  "local-agent",
  "local_agent",
]);

const MSG_DISABLED = "请先在 Orbis 启用 Claude Code 接入。";
const MSG_UNAVAILABLE = "未找到 Claude Desktop 本地 Code。请先在桌面端打开一个本地项目。";
const MSG_PROFILE_AMBIGUOUS = "无法唯一确定 Claude Desktop 的本地配置，未切换账号。";
const MSG_UNTRUSTED = "请先在电脑 Claude Desktop 的 Code 页打开并确认这个项目。";
const MSG_SESSION_MISSING = "未找到唯一匹配的 Claude Desktop 本地对话，请在电脑上检查原会话。";
const MSG_PLUGIN_MISSING = "尚未安装或启用支持 Claude Desktop 的 Orbis 插件（>= 0.1.16）。";
const DESKTOP_PLUGIN_KEY = `${CLAUDE_PLUGIN}@${CLAUDE_MARKETPLACE}`;
const MIN_DESKTOP_PLUGIN_VERSION = [0, 1, 16] as const;

function hasMinimumPluginVersion(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(raw.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const [reqMajor, reqMinor, reqPatch] = MIN_DESKTOP_PLUGIN_VERSION;
  if (major !== reqMajor) return major > reqMajor;
  if (minor !== reqMinor) return minor > reqMinor;
  return patch >= reqPatch;
}

function requireStartup(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new ClaudeStartupBlocked(message);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLocalDesktopSessionId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("local_") && UUID_RE.test(value.slice(6));
}

function sameLocalPath(left: unknown, right: string, platform: NodeJS.Platform): boolean {
  if (typeof left !== "string") return false;
  const leftWin = isWindowsWorkspacePath(left);
  const rightWin = isWindowsWorkspacePath(right);
  if (!leftWin && !isAbsolute(left)) return false;
  if (leftWin || rightWin) {
    return sameWorkspaceCwd(left, right);
  }
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  return platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

async function isRealDirectory(targetPath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await lstat(targetPath);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const resolvedReal = await realpath(targetPath);
    return sameLocalPath(resolvedReal, targetPath, platform);
  } catch {
    return false;
  }
}

/**
 * Reads bounded UTF-8 text from a single-link, non-symlink regular file while
 * verifying file identity across `lstat` -> `open` -> `fstat`.
 */
async function readPrivateRegularText(
  filePath: string,
  maxBytes = 16 * 1024 * 1024,
): Promise<string | undefined> {
  try {
    const before = await lstat(filePath, { bigint: true });
    if (
      !before.isFile()
      || before.isSymbolicLink()
      || before.nlink !== 1n
      || before.size < 1n
      || before.size > BigInt(maxBytes)
    ) {
      return undefined;
    }
    const handle = await open(filePath, "r");
    try {
      const current = await handle.stat({ bigint: true });
      if (
        !current.isFile()
        || current.ino !== before.ino
        || current.dev !== before.dev
        || current.size !== before.size
        || current.nlink !== 1n
      ) {
        return undefined;
      }
      return (await handle.readFile("utf8")).replace(/^\uFEFF/u, "");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function readPrivateJsonRecord(
  filePath: string,
  maxBytes = 16 * 1024 * 1024,
): Promise<Record<string, unknown> | undefined> {
  const raw = await readPrivateRegularText(filePath, maxBytes);
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function listUuidSubdirectories(parentDir: string, platform: NodeJS.Platform): Promise<string[]> {
  if (!await isRealDirectory(parentDir, platform)) return [];
  const entries = await readdir(parentDir, { withFileTypes: true });
  return entries
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && UUID_RE.test(entry.name))
    .map(entry => join(parentDir, entry.name));
}

function isLocalDesktopCodeRecord(
  row: Record<string, unknown> | undefined,
  nativeId: string,
  cliSessionId: string,
  cwd: string,
  platform: NodeJS.Platform,
): boolean {
  if (!row) return false;
  if (row.sessionId !== nativeId || row.cliSessionId !== cliSessionId) return false;
  if (!sameLocalPath(row.cwd, cwd, platform)) return false;
  // Official Claude Desktop stamps `recordKind: "ccd"` on Code records; older
  // records omit `recordKind` while Cowork/exported records carry `processName`
  // or `sourceSessionDir`.
  const validKind = Object.hasOwn(row, "recordKind")
    ? row.recordKind === "ccd"
    : row.processName === undefined && row.sourceSessionDir === undefined;
  if (!validKind) return false;
  return (
    !row.isArchived
    && !row.sshConfig
    && !row.wslConfig
    && !row.wslConnection
    && !row.remoteTarget
    && !row.isWorkspaceRemote
    && !row.isHosted
  );
}

export type ClaudeDesktopLocalLauncherOptions = {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Optional active Orbis Claude profile directory to reject cross-account mismatch. */
  activeConfigDir?: () => string | Promise<string>;
  enabled: () => boolean;
  prepare: () => Promise<void>;
  openUri?: (uri: string) => Promise<void>;
};

type LaunchIntent = {
  cwd: string;
  profileDir: string;
  nativeId: string;
  launchId: string;
  pendingUntil: number;
  expiresAt: number;
};

/**
 * Opt-in launcher and loopback verifier for Claude Desktop local Code sessions
 * (`ADR-0155`). Claude Desktop retains ownership of credentials, model/permission
 * settings, workspace trust dialogs, and application process lifetime.
 */
export class ClaudeDesktopLocalLauncher implements ClaudeLauncher {
  readonly #options: ClaudeDesktopLocalLauncherOptions;
  readonly #home: string;
  readonly #platform: NodeJS.Platform;
  readonly #configDir: string;
  readonly #windowsAlias: string;
  readonly #intents = new Map<string, LaunchIntent>();
  readonly #verifiedGenerations = new Map<string, { cwd: string; generation: string }>();
  readonly #revokedDesktopSessions = new Set<string>();
  readonly #openingSessions = new Set<string>();
  #deepLinkQueue: Promise<void> = Promise.resolve();

  constructor(options: ClaudeDesktopLocalLauncherOptions) {
    this.#options = options;
    this.#home = options.home ?? homedir();
    this.#platform = options.platform ?? process.platform;
    this.#configDir = join(this.#home, ".claude");
    this.#windowsAlias = join(
      this.#home,
      "AppData",
      "Local",
      "Microsoft",
      "WindowsApps",
      "claude-desktop.exe",
    );
  }

  #env(): NodeJS.ProcessEnv {
    return this.#options.env ?? process.env;
  }

  async #hasConfigMismatch(): Promise<boolean> {
    const envConfigDir = this.#env().CLAUDE_CONFIG_DIR;
    if (envConfigDir && !sameLocalPath(envConfigDir, this.#configDir, this.#platform)) {
      return true;
    }
    if (this.#options.activeConfigDir) {
      const activeDir = await Promise.resolve(this.#options.activeConfigDir()).catch(() => undefined);
      if (!activeDir || !sameLocalPath(activeDir, this.#configDir, this.#platform)) {
        return true;
      }
    }
    return false;
  }

  async #resolveMacAppBundle(): Promise<string | undefined> {
    const candidates = [
      join(this.#home, "Applications", "Claude.app"),
      ...(this.#options.home === undefined ? ["/Applications/Claude.app"] : []),
    ];
    for (const candidate of candidates) {
      if (await isRealDirectory(candidate, this.#platform)) {
        return candidate;
      }
    }
    return undefined;
  }

  async #hasDesktopOpener(): Promise<boolean> {
    if (this.#platform === "win32") {
      // Windows App Execution Aliases are zero-byte IO_REPARSE_TAG_APPEXECLINK entries.
      return Boolean(await lstat(this.#windowsAlias).catch(() => undefined));
    }
    if (this.#platform === "darwin") {
      if (this.#options.openUri) {
        const appInHome = await isRealDirectory(join(this.#home, "Applications", "Claude.app"), this.#platform);
        const sessionsRoot = await isRealDirectory(
          join(this.#home, "Library", "Application Support", "Claude"),
          this.#platform,
        ) || await isRealDirectory(
          join(this.#home, "Library", "Application Support", "Claude-3p"),
          this.#platform,
        );
        return appInHome || sessionsRoot;
      }
      return (await this.#resolveMacAppBundle()) !== undefined;
    }
    return false;
  }

  isEnabled(): boolean {
    return this.#options.enabled();
  }

  /**
   * Immediately revokes live Desktop generations and pending Hook interactions
   * when Claude integration is disabled at runtime without restarting Host,
   * leaving ordinary terminal generations untouched.
   */
  revokeDisabledRuntimes(modsBridge: ClaudeModsBridge, hookBridge?: ClaudeHookBridge): boolean {
    if (this.#options.enabled()) return false;
    let revokedAny = false;
    for (const [sessionId, tracked] of [...this.#verifiedGenerations]) {
      this.#verifiedGenerations.delete(sessionId);
      this.#revokedDesktopSessions.add(sessionId);
      while (this.#revokedDesktopSessions.size > MAX_VERIFIED_GENERATIONS) {
        const oldest = this.#revokedDesktopSessions.values().next().value;
        if (oldest === undefined) break;
        this.#revokedDesktopSessions.delete(oldest);
      }
      const runtimeId = `claude:${sessionId}`;
      if (modsBridge.generationOf(runtimeId) === tracked.generation) {
        hookBridge?.cancelRuntime(runtimeId, "owner_closed");
        modsBridge.disconnect(runtimeId, tracked.generation, "agent_disabled");
        revokedAny = true;
      }
    }
    return revokedAny;
  }

  /** Blocks trailing classic Hook requests from a Desktop session revoked while integration is off. */
  blocksHookInput(input: unknown, modsBridge: ClaudeModsBridge): boolean {
    if (this.#options.enabled()) return false;
    if (!isPlainRecord(input) || typeof input.session_id !== "string") return false;
    const sessionId = input.session_id;
    const runtimeId = `claude:${sessionId}`;
    // If an ordinary terminal session later attached this sessionId, its active generation stays allowed.
    if (modsBridge.isOnline(runtimeId) && !this.#verifiedGenerations.has(sessionId)) return false;
    return this.#verifiedGenerations.has(sessionId) || this.#revokedDesktopSessions.has(sessionId);
  }

  async #verifyDesktopPlugin(projectCwd?: string): Promise<string | undefined> {
    const env = this.#env();
    for (const flag of ["CLAUDE_CODE_SAFE_MODE", "CLAUDE_CODE_SIMPLE"]) {
      if (["1", "true"].includes(env[flag]?.toLowerCase() ?? "")) {
        return `Claude 的 ${flag} 禁用了 Orbis 插件，无法连接 Claude Desktop。`;
      }
    }
    const settingsPaths = [
      join(this.#configDir, "settings.json"),
      ...(projectCwd
        ? [
            join(projectCwd, ".claude", "settings.json"),
            join(projectCwd, ".claude", "settings.local.json"),
          ]
        : []),
    ];
    let pluginEnabled: boolean | undefined;
    let disableAllHooks = false;
    for (const filePath of settingsPaths) {
      const exists = await lstat(filePath).then(() => true, () => false);
      if (!exists) continue;
      const layer = await readPrivateJsonRecord(filePath, 4 * 1024 * 1024);
      if (!layer) return MSG_PLUGIN_MISSING;
      if (typeof layer.disableAllHooks === "boolean") {
        disableAllHooks = layer.disableAllHooks;
      }
      if (isPlainRecord(layer.enabledPlugins) && Object.hasOwn(layer.enabledPlugins, DESKTOP_PLUGIN_KEY)) {
        const flag = layer.enabledPlugins[DESKTOP_PLUGIN_KEY];
        if (typeof flag === "boolean") {
          pluginEnabled = flag;
        }
      }
    }
    if (disableAllHooks || pluginEnabled !== true) {
      return MSG_PLUGIN_MISSING;
    }

    const installed = await readPrivateJsonRecord(
      join(this.#configDir, "plugins", "installed_plugins.json"),
      4 * 1024 * 1024,
    );
    const entries = isPlainRecord(installed?.plugins) ? installed.plugins[DESKTOP_PLUGIN_KEY] : undefined;
    if (!Array.isArray(entries) || entries.length === 0) {
      return MSG_PLUGIN_MISSING;
    }
    for (const entry of entries) {
      if (!isPlainRecord(entry) || typeof entry.installPath !== "string") continue;
      if (!await isRealDirectory(entry.installPath, this.#platform)) continue;
      const manifest = await readPrivateJsonRecord(
        join(entry.installPath, ".claude-plugin", "plugin.json"),
        256 * 1024,
      );
      if (!manifest || manifest.name !== CLAUDE_PLUGIN || !hasMinimumPluginVersion(manifest.version)) {
        continue;
      }
      const hooksManifest = await readPrivateJsonRecord(
        join(entry.installPath, "hooks", "hooks.json"),
        256 * 1024,
      );
      const entryModule = await readPrivateRegularText(
        join(entry.installPath, "src", "register.ts"),
        1024 * 1024,
      );
      if (hooksManifest && entryModule) {
        return undefined;
      }
    }
    return MSG_PLUGIN_MISSING;
  }

  async unavailable(): Promise<string | undefined> {
    if (!this.#options.enabled()) return MSG_DISABLED;
    if (this.#platform !== "win32" && this.#platform !== "darwin") return MSG_UNAVAILABLE;
    if (await this.#hasConfigMismatch()) return MSG_PROFILE_AMBIGUOUS;
    if (!await this.#hasDesktopOpener()) return MSG_UNAVAILABLE;
    if (!await isRealDirectory(this.#configDir, this.#platform)) return MSG_UNAVAILABLE;
    const pluginIssue = await this.#verifyDesktopPlugin();
    if (pluginIssue !== undefined) return pluginIssue;
    return undefined;
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    const notice = await this.#verifyTrustedProject(cwd).then(
      () => "使用 Claude Desktop 的 Code 页及其当前设置。",
      () => MSG_UNTRUSTED,
    );
    return {
      binding: DESKTOP_SESSION_BINDING,
      defaults: {},
      models: [],
      permissions: [],
      notice,
    };
  }

  /**
   * Returns live `RuntimeMetadata` if `sessionId` already completed a verified
   * Desktop handshake in `bridge` for `cwd` (reconciling natural Desktop attach
   * that lands while an explicit phone launch/resume is running).
   */
  verifiedOnlineRuntime(
    sessionId: string,
    cwd: string,
    bridge: ClaudeModsBridge,
  ): RuntimeMetadata | undefined {
    const tracked = this.#verifiedGenerations.get(sessionId);
    if (!tracked || !sameLocalPath(tracked.cwd, cwd, this.#platform)) return undefined;
    const runtimeId = `claude:${sessionId}`;
    if (!bridge.isOnline(runtimeId) || bridge.generationOf(runtimeId) !== tracked.generation) {
      return undefined;
    }
    return bridge
      .runtimeMetadata()
      .find(item => item.runtimeId === runtimeId && sameLocalPath(item.cwd, cwd, this.#platform));
  }

  #sessionRoots(): string[] {
    if (this.#platform === "win32") {
      return [
        join(this.#home, "AppData", "Local", "Claude-3p", "claude-code-sessions"),
        join(this.#home, "AppData", "Roaming", "Claude", "claude-code-sessions"),
        join(this.#home, "AppData", "Local", "Claude", "claude-code-sessions"),
      ];
    }
    if (this.#platform === "darwin") {
      return [
        join(this.#home, "Library", "Application Support", "Claude-3p", "claude-code-sessions"),
        join(this.#home, "Library", "Application Support", "Claude", "claude-code-sessions"),
      ];
    }
    return [];
  }

  async #resolveUniqueProfile(): Promise<string> {
    const profiles: string[] = [];
    for (const root of this.#sessionRoots()) {
      for (const accountDir of await listUuidSubdirectories(root, this.#platform)) {
        for (const orgDir of await listUuidSubdirectories(accountDir, this.#platform)) {
          if (await isRealDirectory(orgDir, this.#platform)) {
            profiles.push(orgDir);
          }
          requireStartup(profiles.length <= 1, MSG_PROFILE_AMBIGUOUS);
        }
      }
    }
    const [uniqueProfile] = profiles;
    requireStartup(uniqueProfile !== undefined, MSG_UNAVAILABLE);
    return uniqueProfile;
  }

  async #isSafeLocalProjectPath(cwd: string): Promise<boolean> {
    const winSyntax = isWindowsWorkspacePath(cwd);
    if (!winSyntax && !isAbsolute(cwd)) return false;
    if (dirname(cwd) === cwd || sameLocalPath(cwd, this.#home, this.#platform)) return false;
    if (/\p{Cc}/u.test(cwd) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(cwd)) return false;
    if (this.#platform === "win32" && (winSyntax || process.platform === "win32")) {
      if (!/^[a-z]:[\\/]/iu.test(cwd)) return false;
      if (/[<>|"?*:]/u.test(cwd.slice(2)) || /[ .](?:[\\/]|$)/u.test(cwd)) return false;
    }
    return isRealDirectory(cwd, this.#platform);
  }

  async #verifyTrustedProject(cwd: string): Promise<string> {
    requireStartup(await this.#isSafeLocalProjectPath(cwd), MSG_UNTRUSTED);
    const prefs = await readPrivateJsonRecord(join(this.#home, ".claude.json"), 32 * 1024 * 1024);
    const projects = prefs?.projects;
    const matches = isPlainRecord(projects)
      ? Object.entries(projects).filter(([key]) => sameLocalPath(key, cwd, this.#platform))
      : [];
    const grant = matches[0]?.[1];
    requireStartup(
      matches.length === 1
      && isPlainRecord(grant)
      && grant.hasTrustDialogAccepted === true
      && (grant.grantLeadsTo === undefined || sameLocalPath(grant.grantLeadsTo, cwd, this.#platform)),
      MSG_UNTRUSTED,
    );
    return isWindowsWorkspacePath(cwd) ? cwd : resolve(cwd);
  }

  async #matchUniqueDesktopRecord(
    profileDir: string,
    cliSessionId: string,
    expectedCwd?: string,
  ): Promise<{ nativeId: string; cwd: string } | undefined> {
    let match: { nativeId: string; cwd: string } | undefined;
    for (const entry of await readdir(profileDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const nativeId = entry.name.slice(0, -5);
      if (!isLocalDesktopSessionId(nativeId)) continue;
      const row = await readPrivateJsonRecord(join(profileDir, entry.name));
      if (row?.cliSessionId !== cliSessionId) continue;
      const recordCwd = typeof row.cwd === "string" ? row.cwd : undefined;
      const targetCwd = expectedCwd ?? recordCwd;
      if (
        match !== undefined
        || !targetCwd
        || !isLocalDesktopCodeRecord(row, nativeId, cliSessionId, targetCwd, this.#platform)
      ) {
        return undefined;
      }
      match = { nativeId, cwd: targetCwd };
    }
    return match;
  }

  async #hasVerifiedSessionTranscript(cliSessionId: string, cwd: string): Promise<boolean> {
    const [catalogEntry] = await new ClaudeSessionCatalog().scan([this.#configDir], cliSessionId);
    if (catalogEntry !== undefined) {
      return sameLocalPath(catalogEntry.cwd, cwd, this.#platform);
    }
    // An adopted Desktop session created from a phone `session.launch` seed may
    // not contain its first `user` message yet (`ClaudeSessionCatalog` hides 0-turn
    // seeds from browse lists). Accept it ONLY when exactly one private regular
    // transcript exists under the project's slug and every row matches `(sessionId, cwd)`.
    const projectsRoot = join(this.#configDir, "projects");
    if (!await isRealDirectory(projectsRoot, this.#platform)) return false;
    const expectedSlug = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
    if (expectedSlug.length > MAX_PROJECT_SLUG_LENGTH) return false;

    const candidateFiles: { slug: string; path: string }[] = [];
    for (const dirEntry of await readdir(projectsRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink()) continue;
      const candidatePath = join(projectsRoot, dirEntry.name, `${cliSessionId}.jsonl`);
      const stat = await lstat(candidatePath).catch(() => undefined);
      if (stat) {
        candidateFiles.push({ slug: dirEntry.name, path: candidatePath });
      }
    }
    if (candidateFiles.length !== 1 || candidateFiles[0]?.slug !== expectedSlug) {
      return false;
    }
    const projectDir = join(projectsRoot, expectedSlug);
    if (!await isRealDirectory(projectDir, this.#platform)) return false;

    const raw = await readPrivateRegularText(candidateFiles[0].path, 64 * 1024);
    if (!raw) return false;
    const lines = raw.split("\n").filter(line => line.trim().length > 0);
    if (lines.length === 0) return false;
    for (const line of lines) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        return false;
      }
      if (!isPlainRecord(row) || row.sessionId !== cliSessionId) return false;
      if (row.cwd !== undefined && !sameLocalPath(row.cwd, cwd, this.#platform)) return false;
    }
    return true;
  }

  /**
   * Locates a session already adopted by Claude Desktop (`local_*.json` exists
   * in the unique local profile, trusted workspace, and unique matching `.jsonl`),
   * used for post-restart launch journal recovery and pre-first-turn resume.
   */
  async findAdoptedSession(
    cliSessionId: string,
    expectedCwd?: string,
  ): Promise<{ cwd: string; nativeId: string } | undefined> {
    if (!UUID_RE.test(cliSessionId)) return undefined;
    if (await this.unavailable() !== undefined) return undefined;
    try {
      const profileDir = await this.#resolveUniqueProfile();
      const matched = await this.#matchUniqueDesktopRecord(profileDir, cliSessionId, expectedCwd);
      if (!matched) return undefined;
      const trustedCwd = await this.#verifyTrustedProject(matched.cwd);
      if (!await this.#hasVerifiedSessionTranscript(cliSessionId, trustedCwd)) {
        return undefined;
      }
      return { cwd: trustedCwd, nativeId: matched.nativeId };
    } catch {
      return undefined;
    }
  }

  async #resolveResumableNativeId(profileDir: string, cliSessionId: string, cwd: string): Promise<string> {
    const matched = await this.#matchUniqueDesktopRecord(profileDir, cliSessionId, cwd);
    requireStartup(
      matched !== undefined && await this.#hasVerifiedSessionTranscript(cliSessionId, cwd),
      MSG_SESSION_MISSING,
    );
    return matched.nativeId;
  }

  async #createSeedTranscript(
    profileDir: string,
    sessionId: string,
    cwd: string,
    ensureActive: () => void,
  ): Promise<{ path: string; dev: bigint; ino: bigint; size: bigint }> {
    const projectSlug = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
    const projectDir = join(this.#configDir, "projects", projectSlug);
    requireStartup(
      projectSlug.length <= MAX_PROJECT_SLUG_LENGTH && await isRealDirectory(projectDir, this.#platform),
      MSG_UNTRUSTED,
    );
    const existingNative = await lstat(join(profileDir, `local_${sessionId}.json`)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    requireStartup(!existingNative, "该对话已存在，请刷新列表。");

    const timestamp = new Date().toISOString();
    const systemRow = {
      type: "system",
      subtype: "informational",
      level: "info",
      content: "Orbis 已创建本地对话。",
      cwd,
      sessionId,
      uuid: randomUUID(),
      parentUuid: null,
      isSidechain: false,
      timestamp,
    };
    const titleRow = {
      type: "custom-title",
      sessionId,
      cwd,
      customTitle: `Orbis · ${timestamp}`,
    };
    const transcriptPath = join(projectDir, `${sessionId}.jsonl`);
    ensureActive();
    const handle = await open(transcriptPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") {
        throw new ClaudeStartupBlocked("该对话已存在，请刷新列表。");
      }
      throw error;
    });
    try {
      await handle.writeFile(`${JSON.stringify(systemRow)}\n${JSON.stringify(titleRow)}\n`, "utf8");
      const info = await handle.stat({ bigint: true });
      return { path: transcriptPath, dev: info.dev, ino: info.ino, size: info.size };
    } finally {
      await handle.close();
    }
  }

  async #rollbackUntouchedSeed(seed: { path: string; dev: bigint; ino: bigint; size: bigint }): Promise<void> {
    try {
      const current = await lstat(seed.path, { bigint: true });
      if (
        current.isFile()
        && !current.isSymbolicLink()
        && current.dev === seed.dev
        && current.ino === seed.ino
        && current.size === seed.size
      ) {
        await unlink(seed.path);
      }
    } catch {
      // Best-effort cleanup if the file was already removed.
    }
  }

  async #openDeepLink(uri: string): Promise<void> {
    if (this.#options.openUri) {
      await this.#options.openUri(uri);
      return;
    }
    if (this.#platform === "win32") {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn(this.#windowsAlias, [uri], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        child.once("error", rejectPromise);
        child.once("spawn", () => {
          child.unref();
          resolvePromise();
        });
      });
      return;
    }
    if (this.#platform === "darwin") {
      const appBundle = await this.#resolveMacAppBundle();
      if (!appBundle) throw new Error("Claude.app not found");
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn("/usr/bin/open", ["-a", appBundle, uri], {
          shell: false,
          stdio: "ignore",
        });
        child.once("error", rejectPromise);
        child.once("exit", code => {
          if (code === 0) resolvePromise();
          else rejectPromise(new Error(`open exited with code ${code ?? -1}`));
        });
      });
      return;
    }
    throw new Error(`Unsupported platform: ${this.#platform}`);
  }

  async launch(request: ClaudeLaunchRequest): Promise<"tui"> {
    const sessionId = request.resume ?? request.sessionId ?? randomUUID();
    requireStartup(
      UUID_RE.test(sessionId) && (request.sessionId === undefined || sessionId === request.sessionId),
      MSG_SESSION_MISSING,
    );
    requireStartup(
      !request.setup && request.spawnMode !== "headless",
      "Claude Desktop 仅支持本地交互会话。",
    );
    // Shipped Android clients send `{ permissions: {} }` when no overrides are chosen.
    requireStartup(
      request.configuration?.model === undefined
      && request.configuration?.thinking === undefined
      && Object.keys(request.configuration?.permissions ?? {}).length === 0,
      "请在 Claude Desktop 中设置模型和权限。",
    );
    requireStartup(
      !this.#openingSessions.has(sessionId),
      "Claude Desktop 正在等待这条对话连接。",
    );
    this.#openingSessions.add(sessionId);

    const ensureActive = (): void => {
      request.requireCurrent?.();
      requireStartup(this.#options.enabled(), "Claude Desktop 接入已停用。");
    };

    let createdSeed: { path: string; dev: bigint; ino: bigint; size: bigint } | undefined;
    let registeredIntent = false;
    let handedOff = false;

    try {
      ensureActive();
      await this.#options.prepare();
      const unavailableReason = await this.unavailable();
      if (unavailableReason !== undefined) {
        throw new ClaudeStartupBlocked(unavailableReason);
      }
      const cwd = await this.#verifyTrustedProject(request.cwd);
      const projectPluginIssue = await this.#verifyDesktopPlugin(cwd);
      if (projectPluginIssue !== undefined) {
        throw new ClaudeStartupBlocked(projectPluginIssue);
      }
      const profileDir = await this.#resolveUniqueProfile();
      const nativeId = request.resume
        ? await this.#resolveResumableNativeId(profileDir, sessionId, cwd)
        : `local_${sessionId}`;

      const now = Date.now();
      for (const [id, intent] of this.#intents) {
        if (intent.expiresAt <= now) {
          this.#intents.delete(id);
        }
      }
      const existingIntent = this.#intents.get(sessionId);
      requireStartup(
        !existingIntent || existingIntent.pendingUntil <= now,
        "Claude Desktop 正在等待这条对话连接。",
      );
      requireStartup(
        existingIntent !== undefined || this.#intents.size < MAX_TRACKED_INTENTS,
        "请稍后再打开 Claude Desktop 会话。",
      );

      // Deep links carry only UUID-validated session identifiers (zero paths, flags, or user text).
      const uri = request.resume
        ? `claude://code/continue?session=${nativeId}`
        : `claude://resume?session=${sessionId}`;

      requireStartup(profileDir === await this.#resolveUniqueProfile(), MSG_PROFILE_AMBIGUOUS);
      await this.#verifyTrustedProject(cwd);

      createdSeed = request.resume
        ? undefined
        : await this.#createSeedTranscript(profileDir, sessionId, cwd, ensureActive);
      ensureActive();

      this.#intents.set(sessionId, {
        cwd,
        profileDir,
        nativeId,
        launchId: request.launchId,
        pendingUntil: now + LAUNCH_PENDING_WINDOW_MS,
        expiresAt: now + LAUNCH_CORRELATION_TTL_MS,
      });
      registeredIntent = true;

      try {
        const invoke = this.#deepLinkQueue.then(async () => {
          ensureActive();
          await this.#openDeepLink(uri);
        });
        this.#deepLinkQueue = invoke.catch(() => undefined);
        await invoke;
        handedOff = true;
      } catch (error) {
        if (error instanceof ClaudeStartupBlocked || error instanceof AgentLaunchRevoked) {
          throw error;
        }
        throw new ClaudeStartupBlocked("无法唤起 Claude Desktop，请检查桌面应用安装或应用执行别名。");
      }

      return "tui";
    } catch (error) {
      if (!handedOff) {
        if (registeredIntent) {
          this.#intents.delete(sessionId);
        }
        if (createdSeed) {
          await this.#rollbackUntouchedSeed(createdSeed);
        }
      }
      throw error;
    } finally {
      this.#openingSessions.delete(sessionId);
    }
  }

  async #findLiveDesktopEngine(hello: ClaudeModsHello): Promise<string | undefined> {
    const sessionsDir = join(this.#configDir, "sessions");
    if (!await isRealDirectory(sessionsDir, this.#platform)) return undefined;
    let matchedHostSessionId: string | undefined;
    for (const entry of await readdir(sessionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !PID_FILE_RE.test(entry.name)) continue;
      const row = await readPrivateJsonRecord(join(sessionsDir, entry.name), 65_536);
      if (!row) continue;
      if (
        row.sessionId !== hello.sessionId
        || row.kind !== "interactive"
        || row.version !== hello.claudeVersion
        || typeof row.entrypoint !== "string"
        || !DESKTOP_ENGINE_ENTRYPOINTS.has(row.entrypoint)
        || !isLocalDesktopSessionId(row.hostSessionId)
        || !sameLocalPath(row.cwd, hello.cwd, this.#platform)
        || typeof row.pid !== "number"
        || !Number.isSafeInteger(row.pid)
        || row.pid <= 1
        || `${row.pid}.json` !== entry.name
      ) {
        continue;
      }
      try {
        // Probe process liveness under the current local user only; never adopt PID for termination.
        process.kill(row.pid, 0);
      } catch {
        continue;
      }
      if (matchedHostSessionId !== undefined) {
        return undefined;
      }
      matchedHostSessionId = row.hostSessionId;
    }
    return matchedHostSessionId;
  }

  async hello(
    input: unknown,
    bridge: ClaudeModsBridge,
    isCurrent: () => boolean,
  ): Promise<{ ok: boolean; [key: string]: unknown }> {
    const rejected = { ok: false as const, error: "desktop_unavailable" };
    if (!isCurrent() || !this.#options.enabled()) return rejected;
    if (this.#platform !== "win32" && this.#platform !== "darwin") return rejected;
    if (await this.#hasConfigMismatch()) return rejected;
    if (isPlainRecord(input) && input.type === "probe") {
      return { ok: true as const, desktop: true as const };
    }
    const hello = parseClaudeModsHello(input);
    if (
      !hello?.interactive
      || !UUID_RE.test(hello.sessionId)
      || hello.processId !== undefined
      || hello.launchId !== undefined
      || (hello.configDir !== undefined && !sameLocalPath(hello.configDir, this.#configDir, this.#platform))
    ) {
      return rejected;
    }
    try {
      const nativeId = await this.#findLiveDesktopEngine(hello);
      if (!nativeId || !await this.#isSafeLocalProjectPath(hello.cwd)) {
        return rejected;
      }
      const profileDir = await this.#resolveUniqueProfile();
      const recordRow = await readPrivateJsonRecord(join(profileDir, `${nativeId}.json`));
      if (!isLocalDesktopCodeRecord(recordRow, nativeId, hello.sessionId, hello.cwd, this.#platform)) {
        return rejected;
      }
      const tracked = this.#intents.get(hello.sessionId);
      const activeIntent = tracked && tracked.expiresAt > Date.now() ? tracked : undefined;
      if (
        activeIntent
        && (
          activeIntent.profileDir !== profileDir
          || activeIntent.nativeId !== nativeId
          || !sameLocalPath(hello.cwd, activeIntent.cwd, this.#platform)
        )
      ) {
        return rejected;
      }
      if (!isCurrent() || !this.#options.enabled()) return rejected;
      const response = bridge.hello({
        ...hello,
        configDir: this.#configDir,
        ...(activeIntent ? { launchId: activeIntent.launchId } : {}),
      });
      if (response.ok) {
        if (activeIntent) {
          activeIntent.pendingUntil = 0;
        }
        this.#revokedDesktopSessions.delete(hello.sessionId);
        this.#verifiedGenerations.set(hello.sessionId, {
          cwd: hello.cwd,
          generation: response.generation,
        });
        while (this.#verifiedGenerations.size > MAX_VERIFIED_GENERATIONS) {
          const oldestKey = this.#verifiedGenerations.keys().next().value;
          if (oldestKey === undefined) break;
          this.#verifiedGenerations.delete(oldestKey);
        }
      }
      return response;
    } catch {
      return rejected;
    }
  }
}
