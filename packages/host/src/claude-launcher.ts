import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { findClaudeExecutable } from "./claude-integration-install.js";
import { checkClaudeAuthentication, ClaudeStartupBlocked, claudeStartupSettings, claudeNeedsManualPermissionFallback, claudeManagedSettingsPath } from "./claude-startup.js";
import { hasDesktopSession } from "./spawner.js";
import { claudeLaunchConfig, trustClaudeWorkspace } from "./claude-workspace-trust.js";
import { waitForMacTerminalScriptStart } from "./macos-agent-terminal.js";
import { CLAUDE_STARTUP_ENV } from "./agent-startup.js";
import { claudeCommandForEntry, agentTerminalEnvironment, agentPowerShellScript } from "./agent-command.js";
import {
  buildLinuxClaudeTmuxArgs,
  findTmuxExecutable,
  killLinuxClaudeTmuxSession,
  linuxClaudeTmuxSessionName,
  resolveLinuxClaudeTmuxSocket,
  spawnLinuxClaudeTmux,
  stopLinuxClaudeTmuxServer,
} from "./linux-claude-pty.js";
import { openWindowsConsole, windowsConsoleLaunch, type WindowsConsoleRequest } from "./windows-console.js";
import { requireClaudeModsVersion } from "./claude-version.js";

/**
 * Opens Claude Code's official TUI on this computer (ADR-0033 §1 & ADR-0090 LINUX-CLAUDE-HEADLESS-03).
 *
 * macOS uses Terminal.app; Windows opens a console window through the system default terminal
 * (WIN-CONSOLE-01); Linux hosts the official interactive TUI inside a private Host-owned tmux
 * PTY so headless servers and SSH hosts need no GUI or caller TTY.
 */
export type ClaudeLaunchRequest = {
  /** User-selected workspace; launching authorizes this project's native workspace trust. */
  cwd: string;
  /** Session to resume; absent starts a new Session in `cwd`. */
  resume?: string;
  /** Preallocated UUID for a new session; independent of the bridge launch token. */
  sessionId?: string;
  /** Echoed by the bridge's hello so the Host can match the TUI it opened. */
  launchId: string;
  /** Explicit local setup may show native account/onboarding UI instead of requiring login. */
  setup?: boolean;
  spawnMode?: import("@orbis/protocol").SpawnMode;
  /** True when a modern device explicitly asked for a visible desktop TUI window. */
  explicitTui?: boolean;
  requireCurrent?: () => void;
  configuration?: import("@orbis/protocol").SessionConfigurationValues;
};

export interface ClaudeLauncher {
  /** A reason the Host cannot launch Claude Code here, or undefined when it can. */
  unavailable(): Promise<string | undefined>;
  launch(request: ClaudeLaunchRequest): Promise<"tui" | "headless" | void>;
  defaultSpawnMode?(): "tui" | "headless";
  stop?(): Promise<void>;
  /** Stages an in-window reload script for an already-open Orbis Terminal session if supported. */
  prepareInPlaceReload?(request: { cwd: string; resume: string; launchId: string }): Promise<boolean>;
  sessionConfiguration?(cwd: string): Promise<import("@orbis/protocol").SessionConfigurationCatalog>;
}

export function claudeReloadPaths(stateDir: string, launchId: string, platform: NodeJS.Platform = process.platform) {
  const scripts = join(stateDir, "tmp");
  const ext = platform === "win32" ? "cmd" : "sh";
  return {
    reloadableFile: join(scripts, `claude-${launchId}.reloadable`),
    reloadScript: join(scripts, `claude-${launchId}.reload.${ext}`),
    reloadRunScript: join(scripts, `claude-${launchId}.reload.run.${ext}`),
  };
}

export type ClaudeLauncherOptions = {
  stateDir: string;
  /** The Claude config directory whose settings tell whether the Orbis plugin is installed. */
  configDir: string | (() => string | Promise<string>);
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  pluginDir?: string;
  /** User home for native executable discovery and default trust config; the current user's by default. */
  home?: string;
  /** Test seam: runs the terminal opener. */
  run?: (command: string, args: readonly string[]) => Promise<void>;
};

export function defaultClaudePluginDir(): string {
  return fileURLToPath(new URL("../../claude-mod/", import.meta.url));
}

const CLAUDE_CONFIGURATION_CACHE_TTL_MS = 30_000;
const CLAUDE_CONFIGURATION_CACHE_LIMIT = 32;

async function fileStamp(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return "absent";
  }
}

async function claudeConfigurationCacheKey(
  cli: string,
  cwd: string,
  configDir: string | undefined,
  managedSettingsPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const stamps = await Promise.all([
    fileStamp(cli),
    configDir ? fileStamp(join(configDir, "settings.json")) : Promise.resolve("default"),
    fileStamp(managedSettingsPath),
    fileStamp(join(cwd, ".claude", "settings.json")),
    fileStamp(join(cwd, ".claude", "settings.local.json")),
  ]);
  const envDigest = createHash("sha256").update(JSON.stringify([
    env.CLAUDE_CONFIG_DIR ?? null,
    env.ANTHROPIC_BASE_URL ?? null,
    env.ANTHROPIC_MODEL ?? null,
    env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? null,
    env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? null,
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? null,
    env.CLAUDE_CODE_SUBAGENT_MODEL ?? null,
    env.ANTHROPIC_API_KEY ?? null,
    env.ANTHROPIC_AUTH_TOKEN ?? null,
  ])).digest("hex");
  return JSON.stringify([cli, cwd, configDir ?? null, stamps, envDigest]);
}

export class TerminalClaudeLauncher implements ClaudeLauncher {
  readonly #options: ClaudeLauncherOptions;
  readonly #configurationCache = new Map<string, { expiresAt: number; catalog: import("@orbis/protocol").SessionConfigurationCatalog }>();
  readonly #configurationInFlight = new Map<string, Promise<import("@orbis/protocol").SessionConfigurationCatalog>>();

  constructor(options: ClaudeLauncherOptions) { this.#options = options; }

  async #resolveConfigDir(): Promise<string> {
    return typeof this.#options.configDir === "function" ? await this.#options.configDir() : this.#options.configDir;
  }

  async sessionConfiguration(cwd: string): Promise<import("@orbis/protocol").SessionConfigurationCatalog> {
    const cli = await this.#claude();
    if (cli === undefined) throw new Error("找不到 Claude Code");
    const { claudeSessionConfiguration } = await import("./session-configuration-probe.js");
    const platform = this.#options.platform ?? process.platform;
    const env = { ...(this.#options.env ?? process.env) };
    const resolvedConfigDir = await this.#resolveConfigDir();
    const config = claudeLaunchConfig(resolvedConfigDir, env, this.#options.home);
    if (config.directory === undefined) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = config.directory;
    const key = await claudeConfigurationCacheKey(
      cli,
      cwd,
      config.directory ?? resolvedConfigDir,
      claudeManagedSettingsPath(platform, env),
      env,
    );
    const now = Date.now();
    const cached = this.#configurationCache.get(key);
    if (cached && cached.expiresAt > now) {
      return structuredClone(cached.catalog);
    }
    const existing = this.#configurationInFlight.get(key);
    if (existing) {
      return structuredClone(await existing);
    }
    const task = (async () => {
      await requireClaudeModsVersion(cli, env, cwd);
      const catalog = await claudeSessionConfiguration(cli, cwd, env);
      while (this.#configurationCache.size >= CLAUDE_CONFIGURATION_CACHE_LIMIT) {
        const oldest = this.#configurationCache.keys().next().value;
        if (oldest === undefined) break;
        this.#configurationCache.delete(oldest);
      }
      this.#configurationCache.set(key, {
        expiresAt: Date.now() + CLAUDE_CONFIGURATION_CACHE_TTL_MS,
        catalog: structuredClone(catalog),
      });
      return catalog;
    })();
    this.#configurationInFlight.set(key, task);
    try {
      return structuredClone(await task);
    } finally {
      if (this.#configurationInFlight.get(key) === task) {
        this.#configurationInFlight.delete(key);
      }
    }
  }

  defaultSpawnMode(): "tui" | "headless" {
    return (this.#options.platform ?? process.platform) === "linux" ? "headless" : "tui";
  }

  async stop(): Promise<void> {
    if ((this.#options.platform ?? process.platform) !== "linux") return;
    await stopLinuxClaudeTmuxServer({
      stateDir: this.#options.stateDir,
      env: this.#options.env,
      home: this.#options.home,
    });
  }

  async unavailable(): Promise<string | undefined> {
    const platform = this.#options.platform ?? process.platform;
    const env = this.#options.env ?? process.env;
    if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
      return "这台电脑的系统没有 Orbis 能打开的终端窗口，请在电脑上运行 claude";
    }
    if (platform === "win32" && !hasDesktopSession(env)) return "Host 没有运行在桌面会话里，无法在电脑上打开终端窗口";
    if (platform === "linux" && await this.#tmux() === undefined) {
      return "没有找到 tmux（Linux 无头启动 Claude Code 需要 tmux），请先安装 tmux 或在终端手动运行 claude";
    }
    if (await this.#claude() === undefined) return "没有找到 Claude Code（claude 命令），请先在电脑上安装";
    return undefined;
  }

  async launch(request: ClaudeLaunchRequest): Promise<"tui" | "headless"> {
    const platform = this.#options.platform ?? process.platform;
    if (platform === "linux" && request.explicitTui === true) {
      throw new ClaudeStartupBlocked("此 Linux CLI Host 仅支持无头 Claude Code 会话；请使用自动或无头启动模式");
    }
    if ((platform === "darwin" || platform === "win32") && request.spawnMode === "headless") {
      throw new ClaudeStartupBlocked("当前平台的 Claude Code 仅支持终端窗口模式");
    }
    const reason = await this.unavailable();
    if (reason !== undefined) throw new ClaudeStartupBlocked(reason);
    const env = this.#options.env ?? process.env;
    const claude = (await this.#claude())!;
    let terminalAttempted = false;
    try {
    const resolvedConfigDir = await this.#resolveConfigDir();
    const config = claudeLaunchConfig(resolvedConfigDir, env, this.#options.home);
    const launchEnv = { ...env };
    if (config.directory === undefined) delete launchEnv.CLAUDE_CONFIG_DIR;
    else launchEnv.CLAUDE_CONFIG_DIR = config.directory;
    await requireClaudeModsVersion(claude, launchEnv, request.cwd);
    if (!await stat(request.cwd).then(info => info.isDirectory(), () => false)) {
      throw new ClaudeStartupBlocked("请选择电脑上存在的绝对工作目录");
    }
    const startup = await claudeStartupSettings({ cwd: request.cwd, configDir: resolvedConfigDir, env, platform,
      managedSettingsPath: claudeManagedSettingsPath(platform, env) });
    const args = [...(request.resume !== undefined ? ["--resume", request.resume]
      : request.sessionId === undefined ? [] : ["--session-id", request.sessionId]), ...startup.args];
    if (request.configuration?.model !== undefined) args.push("--model", request.configuration.model);
    if (request.configuration?.thinking !== undefined) args.push("--effort", request.configuration.thinking);
    if (request.configuration?.permissions?.mode !== undefined) {
      args.push("--permission-mode", request.configuration.permissions.mode === "default" ? "manual" : request.configuration.permissions.mode);
    } else if (!request.setup && await claudeNeedsManualPermissionFallback({
      cwd: request.cwd, configDir: resolvedConfigDir, env: launchEnv, platform,
      managedSettingsPath: claudeManagedSettingsPath(platform, env),
    })) {
      args.push("--permission-mode", "manual");
    }
    // Without the installed plugin, load it for this TUI only; never both, or one process
    // would run two bridges for the same Session.
    if (!startup.installed) {
      const pluginDir = this.#options.pluginDir ?? defaultClaudePluginDir();
      try { await access(join(pluginDir, ".claude-plugin", "plugin.json")); }
      catch { throw new Error("找不到 Orbis 的 Claude Code 插件，请在电脑端 Host 设置里开启 Claude Code 连接"); }
      args.push("--plugin-dir", pluginDir);
    }
    if (!request.setup) await checkClaudeAuthentication(claude, request.cwd, launchEnv);
    if (request.configuration?.permissions?.mode !== undefined) {
      const { claudeSessionConfiguration } = await import("./session-configuration-probe.js");
      const checked = await claudeSessionConfiguration(claude, request.cwd, launchEnv, request.configuration);
      if (checked.defaults.permissions?.mode !== request.configuration.permissions.mode)
        throw new Error(request.configuration.permissions.mode === "auto"
          ? "Claude Code 未确认 Auto Mode，已停止启动。请在电脑端检查供应商和模型是否支持该模式"
          : "Claude 原生启动参数未确认所选权限模式，已停止启动");
    }
    request.requireCurrent?.();
    await trustClaudeWorkspace({ cwd: request.cwd, configFile: config.file, env,
      ...(this.#options.home === undefined ? {} : { home: this.#options.home }) });
    const scripts = join(this.#options.stateDir, "tmp");
    await mkdir(scripts, { recursive: true, mode: 0o700 });
    // Pass JSON by private file: cmd.exe would otherwise reinterpret embedded quotes.
    const settingsFile = startup.args.length === 0 ? undefined : join(scripts, `claude-${request.launchId}.settings.json`);
    if (settingsFile !== undefined) {
      await writeFile(settingsFile, startup.args[1]!, { mode: 0o600, flag: "wx" });
      args[args.indexOf("--settings") + 1] = settingsFile;
    }
    const command = await claudeCommandForEntry(claude, launchEnv, platform);
    const launchArgs = [...command.prefixArgs, ...args];
    const configDir = config.directory;
    const reload = claudeReloadPaths(this.#options.stateDir, request.launchId, platform);
    const run = this.#options.run ?? spawnDetached;
    if (platform === "darwin") {
      const script = join(scripts, `claude-${request.launchId}.command`);
      const startedFile = `${script}.started`;
      await writeFile(script, posixScript({ cwd: request.cwd, claude: command.command, args: launchArgs, launchId: request.launchId, stateDir: this.#options.stateDir, configDir, settingsFile, startedFile, reloadableFile: reload.reloadableFile, reloadScript: reload.reloadScript, reloadRunScript: reload.reloadRunScript, env: launchEnv }), { mode: 0o700, flag: "wx" });
      await chmod(script, 0o700);
      try {
        request.requireCurrent?.();
        terminalAttempted = true;
        await run("/usr/bin/open", ["-a", "Terminal", script]);
        await waitForMacTerminalScriptStart(startedFile, "Terminal 未确认执行 Claude Code 启动脚本，请在电脑上检查终端窗口或系统提示后重试");
      }
      catch (error) {
        await unlink(script).catch(() => undefined);
        if (settingsFile) await unlink(settingsFile).catch(() => undefined);
        await unlink(reload.reloadableFile).catch(() => undefined);
        throw error;
      } finally { await unlink(startedFile).catch(() => undefined); }
      return "tui";
    }
    if (platform === "linux") {
      const tmux = (await this.#tmux())!;
      const { socketPath } = await resolveLinuxClaudeTmuxSocket(this.#options.stateDir);
      const script = join(scripts, `claude-${request.launchId}.sh`);
      const startedFile = `${script}.started`;
      await writeFile(
        script,
        posixScript({
          cwd: request.cwd,
          claude: command.command,
          args: launchArgs,
          launchId: request.launchId,
          stateDir: this.#options.stateDir,
          configDir,
          settingsFile,
          startedFile,
          reloadableFile: reload.reloadableFile,
          reloadScript: reload.reloadScript,
          reloadRunScript: reload.reloadRunScript,
          env: launchEnv,
        }),
        { mode: 0o700, flag: "wx" },
      );
      await chmod(script, 0o700);
      const sessionName = linuxClaudeTmuxSessionName(request.launchId);
      const tmuxArgs = buildLinuxClaudeTmuxArgs({
        socketPath,
        sessionName,
        cwd: request.cwd,
        scriptPath: script,
      });
      let spawnedTmux = false;
      try {
        request.requireCurrent?.();
        terminalAttempted = true;
        if (this.#options.run === undefined) {
          await spawnLinuxClaudeTmux(tmux, tmuxArgs, launchEnv, request.cwd);
          spawnedTmux = true;
        } else {
          await this.#options.run(tmux, tmuxArgs);
        }
        await waitForMacTerminalScriptStart(
          startedFile,
          "tmux 未确认执行 Claude Code 启动脚本，请检查本机 tmux 环境后重试",
        );
      } catch (error) {
        if (spawnedTmux) {
          await killLinuxClaudeTmuxSession({ tmux, socketPath, sessionName, env: launchEnv });
        }
        await unlink(script).catch(() => undefined);
        if (settingsFile) await unlink(settingsFile).catch(() => undefined);
        await unlink(reload.reloadableFile).catch(() => undefined);
        throw error;
      } finally {
        await unlink(startedFile).catch(() => undefined);
      }
      return "headless";
    }
    const script = join(scripts, `claude-${request.launchId}.cmd`);
    await writeFile(script, windowsScript({ cwd: request.cwd, claude: command.command, args: launchArgs, launchId: request.launchId, stateDir: this.#options.stateDir, configDir, settingsFile, reloadableFile: reload.reloadableFile, reloadScript: reload.reloadScript, reloadRunScript: reload.reloadRunScript, env: launchEnv }));
    try {
      const window = windowsClaudeConsole(script, request.cwd, env);
      request.requireCurrent?.();
      terminalAttempted = true;
      if (this.#options.run === undefined) {
        await openWindowsConsole(window, { env }).catch((error: unknown) => {
          throw new Error(`无法打开 Claude Code 终端窗口：${error instanceof Error ? error.message : String(error)}`, { cause: error });
        });
      } else { const launch = windowsConsoleLaunch(window, env); await run(launch.command, launch.args); }
    } catch (error) {
      await unlink(script).catch(() => undefined);
      if (settingsFile) await unlink(settingsFile).catch(() => undefined);
      await unlink(reload.reloadableFile).catch(() => undefined);
      throw error;
    }
    return "tui";
    } catch (error) {
      if (terminalAttempted || error instanceof ClaudeStartupBlocked) throw error;
      throw new ClaudeStartupBlocked(error instanceof Error ? error.message : String(error), { cause: error });
    }
  }

  async prepareInPlaceReload(request: { cwd: string; resume: string; launchId: string }): Promise<boolean> {
    const platform = this.#options.platform ?? process.platform;
    if (platform !== "darwin" && platform !== "win32" && platform !== "linux") return false;
    const reload = claudeReloadPaths(this.#options.stateDir, request.launchId, platform);
    if (!await stat(reload.reloadableFile).then(info => info.isFile(), () => false)) return false;
    const claude = await this.#claude();
    if (claude === undefined) return false;
    if (!await stat(request.cwd).then(info => info.isDirectory(), () => false)) return false;
    const env = this.#options.env ?? process.env;
    const resolvedConfigDir = await this.#resolveConfigDir();
    const config = claudeLaunchConfig(resolvedConfigDir, env, this.#options.home);
    const launchEnv = { ...env };
    if (config.directory === undefined) delete launchEnv.CLAUDE_CONFIG_DIR;
    else launchEnv.CLAUDE_CONFIG_DIR = config.directory;
    const startup = await claudeStartupSettings({
      cwd: request.cwd,
      configDir: resolvedConfigDir,
      env,
      platform,
      managedSettingsPath: claudeManagedSettingsPath(platform, env),
    });
    const args = ["--resume", request.resume, ...startup.args];
    if (await claudeNeedsManualPermissionFallback({
      cwd: request.cwd,
      configDir: resolvedConfigDir,
      env: launchEnv,
      platform,
      managedSettingsPath: claudeManagedSettingsPath(platform, env),
    })) {
      args.push("--permission-mode", "manual");
    }
    if (!startup.installed) {
      const pluginDir = this.#options.pluginDir ?? defaultClaudePluginDir();
      try { await access(join(pluginDir, ".claude-plugin", "plugin.json")); }
      catch { return false; }
      args.push("--plugin-dir", pluginDir);
    }
    await checkClaudeAuthentication(claude, request.cwd, launchEnv);
    await trustClaudeWorkspace({
      cwd: request.cwd,
      configFile: config.file,
      env,
      ...(this.#options.home === undefined ? {} : { home: this.#options.home }),
    });
    const scripts = join(this.#options.stateDir, "tmp");
    await mkdir(scripts, { recursive: true, mode: 0o700 });
    const reloadId = `${request.launchId}-r${Date.now().toString(36)}`;
    const settingsFile = startup.args.length === 0 ? undefined : join(scripts, `claude-${reloadId}.settings.json`);
    if (settingsFile !== undefined) {
      await writeFile(settingsFile, startup.args[1]!, { mode: 0o600 });
      args[args.indexOf("--settings") + 1] = settingsFile;
    }
    const command = await claudeCommandForEntry(claude, launchEnv, platform);
    const launchArgs = [...command.prefixArgs, ...args];
    const tmpScript = `${reload.reloadScript}.tmp`;
    if (platform !== "win32") {
      await writeFile(
        tmpScript,
        posixScript({
          cwd: request.cwd,
          claude: command.command,
          args: launchArgs,
          launchId: request.launchId,
          stateDir: this.#options.stateDir,
          configDir: config.directory,
          settingsFile,
          env: launchEnv,
        }),
        { mode: 0o700 },
      );
      await chmod(tmpScript, 0o700);
    } else {
      await writeFile(
        tmpScript,
        windowsScript({
          cwd: request.cwd,
          claude: command.command,
          args: launchArgs,
          launchId: request.launchId,
          stateDir: this.#options.stateDir,
          configDir: config.directory,
          settingsFile,
          env: launchEnv,
        }),
      );
    }
    const { rename } = await import("node:fs/promises");
    await rename(tmpScript, reload.reloadScript);
    return true;
  }

  #claude(): Promise<string | undefined> {
    const env = this.#options.env ?? process.env;
    const platform = this.#options.platform ?? process.platform;
    return this.#options.home === undefined ? findClaudeExecutable(env, platform) : findClaudeExecutable(env, platform, this.#options.home);
  }

  #tmux(): Promise<string | undefined> {
    const env = this.#options.env ?? process.env;
    return this.#options.home === undefined ? findTmuxExecutable(env) : findTmuxExecutable(env, this.#options.home);
  }

}

type ScriptInput = {
  cwd: string;
  claude: string;
  args: readonly string[];
  launchId: string;
  stateDir: string;
  configDir?: string | undefined;
  settingsFile?: string | undefined;
  startedFile?: string | undefined;
  reloadableFile?: string | undefined;
  reloadScript?: string | undefined;
  reloadRunScript?: string | undefined;
  env?: NodeJS.ProcessEnv;
};

/** Terminal runs it in the person's login shell; it removes itself before handing over to Claude. */
export function posixScript(input: ScriptInput): string {
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const environment = agentTerminalEnvironment(input.env ?? {});
  const qa = input.env?.ORBIS_QA_HOME ? { ...environment, ...CLAUDE_STARTUP_ENV,
    ORBIS_CLAUDE_LAUNCH_ID: input.launchId, ORBIS_STATE_DIR: input.stateDir,
    ...(input.configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: input.configDir }) } : undefined;
  const invocation = [...(qa ? ["/usr/bin/env", "-i", ...Object.entries(qa).map(([key, value]) => `${key}=${value}`)] : []),
    input.claude, ...input.args].map(quote).join(" ");
  const hasReloadLoop = Boolean(input.reloadableFile && input.reloadScript && input.reloadRunScript);
  const cleanupTargets = [
    ...(input.settingsFile === undefined ? [] : [input.settingsFile]),
    ...(hasReloadLoop ? [input.reloadableFile!, input.reloadScript!, input.reloadRunScript!] : []),
  ];
  const tailLines = !hasReloadLoop
    ? (input.settingsFile === undefined
        ? [`exec ${invocation}`]
        : [`trap ${quote(`rm -f -- ${quote(input.settingsFile)}`)} EXIT`, invocation, "result=$?", 'exit "$result"'])
    : [
        `trap ${quote(`rm -f -- ${cleanupTargets.map(quote).join(" ")}`)} EXIT`,
        `: > ${quote(input.reloadableFile!)} 2>/dev/null || true`,
        invocation,
        "result=$?",
        `while [ -f ${quote(input.reloadScript!)} ]; do`,
        `  mv -f -- ${quote(input.reloadScript!)} ${quote(input.reloadRunScript!)} || break`,
        "  printf '\\033[2J\\033[H'",
        `  /bin/sh ${quote(input.reloadRunScript!)}`,
        "  result=$?",
        `  rm -f -- ${quote(input.reloadRunScript!)}`,
        "done",
        'exit "$result"',
      ];
  return [
    "#!/bin/sh",
    `cd -- ${quote(input.cwd)} || exit 1`,
    `export ORBIS_CLAUDE_LAUNCH_ID=${quote(input.launchId)}`,
    `export ORBIS_STATE_DIR=${quote(input.stateDir)}`,
    ...Object.entries(environment).map(([key, value]) => `export ${key}=${quote(value)}`),
    ...Object.entries(CLAUDE_STARTUP_ENV).map(([key, value]) => `export ${key}=${quote(value)}`),
    ...(input.configDir === undefined ? ["unset CLAUDE_CONFIG_DIR"] : [`export CLAUDE_CONFIG_DIR=${quote(input.configDir)}`]),
    ...(input.startedFile === undefined ? [] : ["[ -t 0 ] || exit 1", `: > ${quote(input.startedFile)} || exit 1`]),
    "rm -f -- \"$0\"",
    ...tailLines,
    "",
  ].join("\n");
}

export function windowsScript(input: ScriptInput): string {
  // `%` is the only character cmd still expands inside quotes; paths and ids carry no quotes.
  const quote = (value: string): string => `"${value.replaceAll("%", "%%")}"`;
  const invocation = agentPowerShellScript({ command: input.claude, prefixArgs: [] }, input.args, input.env);
  const encoded = Buffer.from(invocation + "; exit $LASTEXITCODE", "utf16le").toString("base64");
  const hasReloadLoop = Boolean(input.reloadableFile && input.reloadScript && input.reloadRunScript);
  const runLine = /\.(?:cmd|bat|ps1)$/iu.test(input.claude)
    ? `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`
    : [input.claude, ...input.args].map(quote).join(" ");
  const reloadLines = !hasReloadLoop
    ? (input.settingsFile === undefined ? [] : ['set "ORBIS_CLAUDE_EXIT=%ERRORLEVEL%"', `del /q ${quote(input.settingsFile)}`, "exit /b %ORBIS_CLAUDE_EXIT%"])
    : [
        'set "ORBIS_CLAUDE_EXIT=%ERRORLEVEL%"',
        ":orbis_reload_loop",
        `if not exist ${quote(input.reloadScript!)} goto :orbis_reload_done`,
        `move /y ${quote(input.reloadScript!)} ${quote(input.reloadRunScript!)} >nul 2>nul || goto :orbis_reload_done`,
        "cls",
        `call ${quote(input.reloadRunScript!)}`,
        'set "ORBIS_CLAUDE_EXIT=%ERRORLEVEL%"',
        `del /q ${quote(input.reloadRunScript!)} >nul 2>nul`,
        "goto :orbis_reload_loop",
        ":orbis_reload_done",
        ...(input.settingsFile === undefined ? [] : [`del /q ${quote(input.settingsFile)} >nul 2>nul`]),
        `del /q ${quote(input.reloadableFile!)} ${quote(input.reloadScript!)} ${quote(input.reloadRunScript!)} >nul 2>nul`,
        `del /q "%~f0" >nul 2>nul`,
        "exit /b %ORBIS_CLAUDE_EXIT%",
      ];
  return [
    "@echo off",
    `cd /d ${quote(input.cwd)} || exit /b 1`,
    `set ${quote(`ORBIS_CLAUDE_LAUNCH_ID=${input.launchId}`)}`,
    `set ${quote(`ORBIS_STATE_DIR=${input.stateDir}`)}`,
    ...Object.entries(CLAUDE_STARTUP_ENV).map(([key, value]) => `set ${quote(`${key}=${value}`)}`),
    `set ${quote(`CLAUDE_CONFIG_DIR=${input.configDir ?? ""}`)}`,
    ...(hasReloadLoop ? [`type nul > ${quote(input.reloadableFile!)} 2>nul`] : []),
    // A child interpreter returns to this script, so .cmd wrappers cannot skip cleanup.
    runLine,
    ...reloadLines,
    "",
  ].join("\r\n");
}

/**
 * The Windows window runs the private launch script under `cmd /k`, so a failed start stays
 * readable. `""…""` survives cmd's quote stripping whether or not the path has spaces or
 * characters such as `(`.
 */
export function windowsClaudeConsole(script: string, cwd: string, env: NodeJS.ProcessEnv): WindowsConsoleRequest {
  return { file: env.ComSpec || env.COMSPEC || "cmd.exe", argumentLine: `/k ""${script}""`, cwd };
}

/** macOS only: `open` merely hands the script to Terminal, which still owes a start receipt. */
function spawnDetached(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: "ignore", timeout: 15_000 });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("无法打开 macOS 终端，请检查 Terminal 是否可用")));
  });
}
