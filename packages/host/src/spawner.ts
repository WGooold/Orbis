/**
 * 进程激活（spec §8 的 M3 / Node 侧）。
 *
 * 职责边界（§8.4 第 1 条）：Host 的职责是**起 agent**，不是执行命令——手机只递
 * `sessionId` 或 `{ agentKind, cwd }`，argv 由这里构造。spawn 一律 argv 数组 +
 * `shell: false`（§8.4 第 2 条），常驻进程数有上限（第 3 条），每次激活记一行日志。
 *
 * 被拉起的进程不需要 Host 任何后续管理：TUI 的输入输出归用户，headless / TUI 的
 * Pi 都会经 loopback 自己注册回来（`runtime.online`），Host 只跟踪 pid 用于上限，
 * 外加一条「同一会话不重复拉起」的去重（手机可能重复点同一个会话）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentKind, SpawnMode } from "@orbis/protocol";
import { orbisEnvironment } from "@orbis/protocol";
import { PI_STARTUP_ENV, PI_WORKSPACE_APPROVAL_ARGS } from "./agent-startup.js";
import { AGENT_LAUNCH_ENV_KEYS, agentCommandForEntry, agentInvocation, agentPowerShellScript, cliPathDirs, findExternalAgentEntries, isOrbisPiCommand, type AgentCommand } from "./agent-command.js";
import { openWindowsConsole, windowsConsoleLaunch, type WindowsConsoleRequest } from "./windows-console.js";

/** 激活失败的原因码，一对一映射到 `protocol.error` 的 `code`。 */
export type ActivationErrorCode =
  | "session_not_found"
  | "cwd_missing"
  | "spawn_limit_reached"
  | "spawn_failed"
  | "agent_unsupported"
  /** Another native writer (terminal, another Codex window, an orphaned backend) holds the thread. */
  | "session_busy";

export class ActivationError extends Error {
  readonly code: ActivationErrorCode;
  constructor(code: ActivationErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type PiCommand = AgentCommand;

/**
 * PATH 里的目录，按出现顺序。Windows 上变量名可能是 `Path` 而不是 `PATH`，两种都收；
 * 条目本身偶尔带引号（用户手改过 PATH），去掉再拼。
 */
function pathDirs(env: Record<string, string | undefined>): string[] {
  return cliPathDirs(env, platform());
}

/**
 * 定位 npm 全局包的 JS 入口，**按 PATH 顺序**，与用户在终端敲同一个命令时的解析一致。
 *
 * 为什么不能只认 `%APPDATA%\npm`：那只是 npm 的**其中一个**全局前缀。用
 * nvm-windows 时 `C:\nvm4w\nodejs` 既是 node 安装根、也是 npm 的全局前缀，它通常
 * 在 PATH 里排在 `%APPDATA%\npm` 前面——终端敲 `codex` 命中的是它，而只认
 * `%APPDATA%\npm` 会让 Host 拉起另一个（往往是更旧的）副本。同一台机器上两个副本
 * 的内置模型表/行为不一致，现象就是「APP 里的 codex 能选的模型和终端不一样」。
 *
 * `%APPDATA%\npm` 仍然作为最后一个候选：没有 PATH 信息时（如测试注入的 env）它
 * 就是唯一的答案。
 */
export async function resolveNodePackageCli(
  env: Record<string, string | undefined>,
  /** 入口在 `node_modules` 下的相对段，如 `["@openai", "codex", "bin", "codex.js"]`。 */
  segments: readonly string[],
): Promise<string | undefined> {
  const roots = pathDirs(env);
  if (env.APPDATA !== undefined) roots.push(join(env.APPDATA, "npm"));
  for (const root of roots) {
    const candidates = [join(root, "node_modules", ...segments),
      ...(platform() !== "win32" && basename(root) === "bin" ? [join(dirname(root), "lib", "node_modules", ...segments)] : [])];
    for (const candidate of candidates) {
      try {
        await access(candidate);
        return candidate;
      } catch {
        // 这一个前缀没装，看下一个。
      }
    }
  }
  return undefined;
}

/**
 * 解析 `pi` 的启动命令。
 *
 * 保留用户的稳定 launcher、解释器和 PATH 顺序。Windows 脚本在调用边界
 * 通过 agentInvocation 显式交给解释器，手机参数仍然作为 argv 数据传入。
 */
export async function resolvePiCommand(env: Record<string, string | undefined> = process.env): Promise<PiCommand> {
  const entry = env.ORBIS_PI_ENTRY || (await findExternalAgentEntries("pi", env, platform()))[0]?.entry;
  if (entry === undefined) {
    throw new ActivationError(
      "spawn_failed",
      "未找到 Pi 启动入口，请检查原有 pi 命令的安装位置或在 Orbis 中安装 Pi。",
    );
  }
  if (await isOrbisPiCommand(entry)) throw new ActivationError("spawn_failed", "Pi 入口指向 Orbis 终端转发命令，请选择实际安装入口");
  return agentCommandForEntry(entry, env, platform());
}

/**
 * 默认扩展路径：monorepo 里 host 包隔壁就是 pi-extension（可用 ORBIS_EXTENSION_PATH 覆盖）。
 *
 * 必须指向构建产物 `dist/index.js`：扩展包的 manifest（`pi.extensions`）注册的也是 dist，
 * spawn 的 `-e` 若指向 src，两条通道会在同一个 Pi 进程里求值出两个互不相识的实例——
 * 它们带着 `Symbol.for` 共享的同一个 runtimeId 各建一条 loopback 连接，在 Host 的
 * loopback `#register` 处互相踢掉对方，TUI 标题就永远停在 reconnecting。
 */
export function defaultExtensionPath(env: Record<string, string | undefined> = process.env): string {
  const override = orbisEnvironment(env, "EXTENSION_PATH");
  if (override !== undefined && override.length > 0) return override;
  return fileURLToPath(new URL("../../pi-extension/dist/index.js", import.meta.url));
}

/**
 * 有没有可交互桌面会话（§8.3）。
 *
 * Windows：SSH / 计划任务 / 服务里没有 `SESSIONNAME`；桌面与终端会话里有。
 * macOS：本地 Host 尝试 Terminal，SSH 会话不自动开窗。
 * 其他 POSIX：看 DISPLAY / WAYLAND_DISPLAY。
 */
export function hasDesktopSession(env: Record<string, string | undefined> = process.env): boolean {
  if (platform() === "win32") {
    const sessionName = env.SESSIONNAME;
    return sessionName !== undefined && sessionName.trim().length > 0;
  }
  if (platform() === "darwin") return env.SSH_CONNECTION === undefined && env.SSH_TTY === undefined;
  return env.DISPLAY !== undefined || env.WAYLAND_DISPLAY !== undefined;
}

export type SpawnPlan = {
  kind: "tui" | "headless";
  command: string;
  args: string[];
  cwd: string;
  /** macOS 的一次性 .command 文件，由 activate 在私有目录里创建。 */
  script?: string;
  /** Windows 新窗口里运行的内容；`command`/`args` 是打开它的隐藏启动器。 */
  console?: WindowsConsoleRequest;
};

/**
 * 纯函数：给定目标与运行环境，算出要 spawn 的确切 argv。
 *
 * Windows 经系统默认终端开控制台窗口（WIN-CONSOLE-01），macOS 使用 Terminal。显式
 * `tui` 无法开窗时报错；`auto` 才允许在没有桌面或受支持的终端入口时使用 headless。
 */
export function buildSpawnPlan(input: {
  pi: PiCommand;
  extensionPath: string;
  /** L1 的会话文件绝对路径，或 L2 的新会话 id。 */
  target:
    | { type: "resume"; sessionId: string; sessionFile: string }
    | { type: "new"; sessionId: string };
  cwd: string;
  spawnMode: SpawnMode;
  desktop: boolean;
  platform?: NodeJS.Platform;
  /** 本机有没有可用的开窗入口。缺省 true；`activate` 探过后再传进来。 */
  terminal?: boolean;
  /** Terminal 不继承 Host 的环境，显式传递命令查找路径与本机连接配置。 */
  env?: Record<string, string | undefined>;
  /** macOS 启动握手；记录 exec 前的 PID，避免把短命的开窗进程当作 Pi。 */
  pidFile?: string;
  scriptFile?: string;
  configuration?: import("@orbis/protocol").SessionConfigurationValues;
}): SpawnPlan {
  const piArgs: string[] = [...input.pi.prefixArgs];
  if (input.configuration?.model !== undefined) piArgs.push("--model", input.configuration.model);
  if (input.configuration?.thinking !== undefined) piArgs.push("--thinking", input.configuration.thinking);
  if (input.target.type === "resume") {
    piArgs.push("--session", input.target.sessionFile);
  } else {
    // 不传 `--name`：会话名留空，由用户在 pi 里自己 `/name` 命名。手机端标题本来就
    // 优先取首条消息，Host 造的 `remote <时间>` 只会盖住更贴切的信息。
    piArgs.push("--session-id", input.target.sessionId);
  }
  // The user selected this workspace and requested this process (ADR-0056).
  // Pi's public flag authorizes project resources for this process only.
  piArgs.push(...PI_WORKSPACE_APPROVAL_ARGS, "-e", input.extensionPath);

  const hostPlatform = input.platform ?? platform();
  // 显式档优先：只有 `auto` 才依赖「有没有桌面会话」这条启发式。手机明确要窗口时
  // 不该被 `SESSIONNAME` 挡住——服务、计划任务、SSH、IDE 内部启动的 Host 都没有它。
  const wantTui =
    input.spawnMode === "tui" ? true : input.spawnMode === "headless" ? false : input.desktop;
  const canOpenWindow = (hostPlatform === "win32" || hostPlatform === "darwin") && (input.terminal ?? true);
  if (wantTui && !canOpenWindow && input.spawnMode === "tui") {
    throw new ActivationError("spawn_failed", "无法打开 Pi 终端窗口，请检查电脑上的终端配置");
  }
  if (!wantTui || !canOpenWindow) {
    piArgs.push("--mode", "rpc");
    return { kind: "headless", command: input.pi.command, args: piArgs, cwd: input.cwd };
  }
  if (hostPlatform === "darwin") {
    if (input.scriptFile === undefined) throw new ActivationError("spawn_failed", "缺少 Pi 终端启动文件");
    const environment = [...AGENT_LAUNCH_ENV_KEYS, "ORBIS_STATE_DIR", "PI_REMOTE_STATE_DIR", "PI_OFFLINE"]
      .flatMap(key => input.env?.[key] === undefined ? [] : [`${key}=${input.env[key]}`]);
    environment.push(...Object.entries(PI_STARTUP_ENV).map(([key, value]) => `${key}=${value}`));
    const steps = [
      "#!/bin/sh",
      `cd -- ${quotePosix(input.cwd)} || exit 1`,
      ...(input.pidFile === undefined ? [] : [`printf '%s\\n' "$$" > ${quotePosix(input.pidFile)} || exit 1`]),
      `exec /usr/bin/env ${[...environment, input.pi.command, ...piArgs].map(quotePosix).join(" ")}`,
      "",
    ];
    // Terminal executes the private file with real terminal stdio. Unlike AppleScript
    // automation, opening a .command file does not require controlling another app.
    return { kind: "tui", command: "/usr/bin/open", args: ["-a", "Terminal", input.scriptFile],
      cwd: input.cwd, script: steps.join("\n") };
  }
  // Pi 的入口与参数整体 base64 进 `-EncodedCommand`，路径里的空格和引号都不经过命令行
  // 解析；`-NoExit` 让窗口在 pi 退出后留着，报错不闪退。窗口继承启动器的环境。
  const script = `${Object.entries(PI_STARTUP_ENV).map(([key, value]) => `$env:${key} = ${quotePowerShell(value)};`).join(" ")} `
    + agentPowerShellScript({ command: input.pi.command, prefixArgs: [] }, piArgs, input.env);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const window: WindowsConsoleRequest = { file: "powershell.exe", argumentLine: `-NoProfile -NoExit -EncodedCommand ${encoded}`, cwd: input.cwd };
  return { kind: "tui", ...windowsConsoleLaunch(window, input.env), cwd: input.cwd, console: window };
}

/** PowerShell 单引号字面量：内部的 `'` 双写。 */
function quotePowerShell(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export type SpawnedAgent = {
  pid: number;
  agentKind: AgentKind;
  cwd: string;
  sessionId: string | undefined;
  spawnMode: "tui" | "headless";
  startedAt: number;
};

export type ActivateInput = {
  deviceId: string;
  /** L1：继续已有会话。Host 从扫描结果里拿 cwd 与会话文件（§8.2）。 */
  target:
    | { type: "resume"; sessionId: string; cwd: string; sessionFile: string }
    | { type: "new"; agentKind: AgentKind; cwd: string };
  spawnMode?: SpawnMode;
  configuration?: import("@orbis/protocol").SessionConfigurationValues;
  requireCurrent?: () => void;
};

export type SessionSpawnerOptions = {
  /** 常驻进程上限（§8.4 第 3 条：防手滑，不是防攻击）。 */
  maxRunning?: number;
  log?: (line: string) => void;
  spawnImpl?: typeof spawn;
  env?: Record<string, string | undefined>;
  /** 本 Host 的状态目录；拉起的 agent 靠它找到这个 Host 的 loopback 发现文件。 */
  stateDir?: string;
  now?: () => number;
};

const PI_EOF_GRACE_MS = 2_000;
const PI_TERM_GRACE_MS = 1_000;
const PI_KILL_GRACE_MS = 500;

export class SessionSpawner {
  readonly #maxRunning: number;
  readonly #log: (line: string) => void;
  readonly #spawn: typeof spawn;
  readonly #env: Record<string, string | undefined>;
  readonly #stateDir: string | undefined;
  readonly #now: () => number;
  readonly #running = new Map<number, SpawnedAgent>();
  readonly #terminalPids = new Set<number>();
  readonly #headlessChildren = new Map<ChildProcess, Promise<void>>();
  #stopping: Promise<void> | undefined;

  constructor(options: SessionSpawnerOptions = {}) {
    this.#maxRunning = options.maxRunning ?? 8;
    this.#log = options.log ?? (() => {});
    this.#spawn = options.spawnImpl ?? spawn;
    this.#env = options.env ?? process.env;
    this.#stateDir = options.stateDir;
    this.#now = options.now ?? Date.now;
  }

  async sessionConfiguration(cwd: string): Promise<import("@orbis/protocol").SessionConfigurationCatalog> {
    const { piSessionConfiguration } = await import("./session-configuration-probe.js");
    return piSessionConfiguration(await resolvePiCommand(this.#env), cwd, this.#env);
  }

  get running(): readonly SpawnedAgent[] {
    for (const pid of this.#terminalPids) {
      if (isProcessAlive(pid)) continue;
      this.#terminalPids.delete(pid);
      this.#running.delete(pid);
    }
    return [...this.#running.values()];
  }

  forget(pid: number): void {
    this.#terminalPids.delete(pid);
    this.#running.delete(pid);
  }

  /** End RPC input for Pi processes started by this spawner, not attached or terminal sessions. */
  stopHeadless(): Promise<void> {
    return this.#stopping ??= Promise.all([...this.#headlessChildren].map(([child, closed]) =>
      this.#stopHeadlessChild(child, closed))).then(() => undefined);
  }

  async #stopHeadlessChild(child: ChildProcess, closed: Promise<void>): Promise<void> {
    const timeout = new AbortController();
    const wait = (ms: number) => Promise.race([closed.then(() => true), delay(ms, false, { signal: timeout.signal })]);
    const logError = (error: Error): void => this.#log(`[agent pid=${child.pid ?? 0}] 停止无头 Pi 失败：${error.message}`);
    child.on("error", logError);
    // stdin can emit EPIPE separately from the child if Pi exits while we send EOF.
    child.stdin?.on("error", logError);
    try {
      child.stdin?.end();
      if (await wait(PI_EOF_GRACE_MS)) return;
      child.kill("SIGTERM");
      if (await wait(PI_TERM_GRACE_MS)) return;
      child.kill("SIGKILL");
      if (!await wait(PI_KILL_GRACE_MS)) this.#log(`[agent pid=${child.pid ?? 0}] 无头 Pi 尚未完成退出，Host 将关闭管道`);
    } finally {
      child.off("error", logError);
      timeout.abort();
      child.stdin?.destroy();
      child.stderr?.destroy();
    }
  }

  #requireRunning(): void {
    if (this.#stopping) throw new ActivationError("spawn_failed", "Host 正在退出，不能启动 Pi");
  }

  /**
   * 拉起一个 Pi。cwd 不存在时报 `cwd_missing`（§8.2：不静默换目录）；
   * 上限到了报 `spawn_limit_reached`；spawn 本身失败报 `spawn_failed`。
   */
  async activate(input: ActivateInput): Promise<SpawnedAgent> {
    const cwd = input.target.cwd;
    await this.#requireDir(cwd);
    this.#requireRunning();
    input.requireCurrent?.();
    const running = this.running;

    // 先发现，再拉起（§8.4）：这个会话可能已经被本 Host 拉起来的一个进程持有。
    // 不看一眼就 spawn，重复点按会在电脑上堆出多个打开同一会话的 Pi 进程。
    // 只认 resume —— `new` 每次都是新会话，天然不会重复。
    if (input.target.type === "resume") {
      const sessionId = input.target.sessionId;
      const existing = running.find((agent) => agent.sessionId === sessionId);
      if (existing !== undefined) {
        this.#log(`[activate] 会话 ${sessionId} 已有存活进程 pid=${existing.pid}，复用而不重复拉起`);
        return existing;
      }
    }

    if (this.#running.size >= this.#maxRunning) {
      throw new ActivationError(
        "spawn_limit_reached",
        `常驻 agent 进程已达上限（${this.#maxRunning}）。请先结束不用的会话。`,
      );
    }

    const pi = await resolvePiCommand(this.#env);
    const extensionPath = defaultExtensionPath(this.#env);
    // 缺省按「要窗口」处理：手机端会明确发 `tui`，但更早的 APK 根本不发这个字段，
    // 把它当 `auto` 就会掉进 `SESSIONNAME` 那条启发式——那正是「手机要不到窗口」的
    // 成因，所以缺省不该再是无头。开不了窗就报告错误。
    const mode = input.spawnMode ?? "tui";
    const desktop = hasDesktopSession(this.#env);
    // Windows 总能由系统默认终端开控制台窗口，不依赖 PATH 上的 wt.exe。
    const terminal = platform() === "darwin"
      ? await access("/usr/bin/open").then(() => true, () => false)
      : platform() === "win32";
    const env = { ...this.#env, ...PI_STARTUP_ENV, ...(this.#stateDir === undefined ? {} : {
      ORBIS_STATE_DIR: this.#stateDir,
      PI_REMOTE_STATE_DIR: this.#stateDir,
    }) };
    // L2 的新会话 id 由 Host 生成（§8.2），要带回给手机对账 runtime.online。
    const newSessionId = input.target.type === "new" ? randomUUID() : undefined;
    const planInput: Parameters<typeof buildSpawnPlan>[0] = {
      pi,
      extensionPath,
      cwd,
      spawnMode: mode,
      desktop,
      terminal,
      env,
      ...(input.configuration === undefined ? {} : { configuration: input.configuration }),
      target:
        input.target.type === "resume"
          ? { type: "resume", sessionId: input.target.sessionId, sessionFile: input.target.sessionFile }
          : { type: "new", sessionId: newSessionId ?? "" },
    };
    this.#requireRunning();
    input.requireCurrent?.();
    if (platform() === "darwin" && (mode === "tui" || mode === "auto" && desktop && terminal)) {
      return this.#activateMac(input, planInput);
    }
    const plan = buildSpawnPlan(planInput);
    if (plan.console !== undefined) return this.#activateWindowsConsole(input, plan, plan.console, env, planInput.target.sessionId);

    // A clean Linux install has no desktop installer to enable the Pi extension. Opt in only
    // for this Host-created RPC process and its authenticated local discovery file.
    const childEnv = platform() === "linux" && plan.kind === "headless" && this.#stateDir !== undefined
      ? { ...env, ORBIS_PI_LOCAL_SESSION: "1" } : env;
    const invocation = agentInvocation({ command: plan.command, prefixArgs: [] }, plan.args, childEnv, platform());
    const child = this.#spawn(invocation.command, invocation.args, {
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      cwd,
      detached: true,
      shell: false,
      // The agent must find *this* Host's loopback descriptor when the Host does not use the
      // default state directory (several Hosts on one machine is supported).
      env: childEnv,
      // stdin 必须是**保持打开**的管道，不能用 `"ignore"`：`"ignore"` 让子进程的
      // stdin 立刻读到 EOF，而 pi 的 rpc 模式把「输入结束」当成「该收工了」，会干净
      // 退出（实测 exit 0）。于是进程被记成「拉起成功」，几秒后自己消失——电脑上没
      // 窗口，APP 上也永远等不到这个会话（`runtime.online` 不会来）。这就是「点了
      // 激活却什么都没发生」的成因。
      // stderr 同时收进 Host 日志：原先是 `"ignore"`，这种秒退连一行痕迹都不留。
      // CLI 停止时先关闭这些管道的输入端，给无头 Pi 正常退出的机会；TUI 走独立
      // 窗口不受影响，而用户自己终端里的 Pi 更与本管道无关。
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: false,
    });
    if (plan.kind === "headless") {
      this.#headlessChildren.set(child, new Promise(resolve => child.once("close", () => {
        this.#headlessChildren.delete(child);
        resolve();
      })));
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0) this.#log(`[agent pid=${child.pid ?? 0}] ${text.slice(0, 500)}`);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
      });
    } catch (cause) {
      throw new ActivationError("spawn_failed", `拉起 agent 失败（${plan.command}）：${describe(cause)}`);
    }

    const record: SpawnedAgent = {
      pid: child.pid ?? 0,
      agentKind: "pi",
      cwd,
      sessionId: input.target.type === "resume" ? input.target.sessionId : newSessionId,
      spawnMode: plan.kind,
      startedAt: this.#now(),
    };
    // detached + unref 的进程由它自己活；这里只在退出时清掉计数。
    child.once("exit", () => {
      this.#running.delete(record.pid);
    });
    child.unref();
    this.#running.set(record.pid, record);

    this.#log(
      `[activate] ${new Date(record.startedAt).toISOString()} 设备=${input.deviceId} 目标=${input.target.type}`
        + ` cwd=${cwd} pid=${record.pid} 模式=${record.spawnMode}`,
    );
    return record;
  }

  /**
   * Windows 有头启动：启动器退出码 0 才算窗口已创建。窗口不计入 `running`：它带
   * `-NoExit`，Pi 退出后窗口仍在，拿它去重会把已结束的会话当成仍在运行而不再拉起。
   */
  async #activateWindowsConsole(input: ActivateInput, plan: SpawnPlan, window: WindowsConsoleRequest,
    env: Record<string, string | undefined>, sessionId: string): Promise<SpawnedAgent> {
    let pid: number | undefined;
    try { pid = await openWindowsConsole(window, { env, spawnProcess: this.#spawn }); }
    catch (cause) { throw new ActivationError("spawn_failed", `无法打开 Pi 终端窗口：${describe(cause)}`); }
    if (pid === undefined) throw new ActivationError("spawn_failed", "无法确认 Pi 终端窗口已打开，请在电脑上检查");
    const record: SpawnedAgent = {
      pid, agentKind: "pi", cwd: plan.cwd, sessionId, spawnMode: "tui", startedAt: this.#now(),
    };
    this.#log(`[activate] ${new Date(record.startedAt).toISOString()} 设备=${input.deviceId} 目标=${input.target.type}`
      + ` cwd=${record.cwd} pid=${pid} 模式=tui`);
    return record;
  }

  async #activateMac(input: ActivateInput, planInput: Parameters<typeof buildSpawnPlan>[0]): Promise<SpawnedAgent> {
    const handshake = await mkdtemp(join(tmpdir(), "orbis-pi-terminal-"));
    try {
      const pidFile = join(handshake, "pid");
      const scriptFile = join(handshake, "Pi.command");
      const plan = buildSpawnPlan({ ...planInput, pidFile, scriptFile });
      await writeFile(scriptFile, plan.script!, { mode: 0o700 });
      input.requireCurrent?.();
      const child = this.#spawn(plan.command, plan.args, {
        cwd: plan.cwd, env: planInput.env, shell: false, stdio: ["ignore", "ignore", "pipe"], timeout: 15_000,
      });
      // Wait for Launch Services, then Pi's handshake; spawning open alone proves neither.
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stderr?.resume();
        child.once("close", code => code === 0 ? resolve() : reject(new Error("无法打开 macOS 终端，请检查 Terminal 的安装和权限")));
      });
      let pid: number | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const text = await readFile(pidFile, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        if (/^[1-9]\d*\s*$/u.test(text)) {
          pid = Number(text.trim());
          break;
        }
        await delay(25);
      }
      if (pid === undefined || !Number.isSafeInteger(pid) || !isProcessAlive(pid)) {
        throw new Error("Pi 未在终端中启动，请检查终端窗口中的错误后重试");
      }
      const record: SpawnedAgent = {
        pid, agentKind: "pi", cwd: plan.cwd, sessionId: planInput.target.sessionId,
        spawnMode: "tui", startedAt: this.#now(),
      };
      this.#terminalPids.add(pid);
      this.#running.set(pid, record);
      this.#log(`[activate] ${new Date(record.startedAt).toISOString()} 设备=${input.deviceId} 目标=${input.target.type}`
        + ` cwd=${record.cwd} pid=${pid} 模式=tui`);
      return record;
    } catch (cause) {
      throw new ActivationError("spawn_failed", describe(cause));
    } finally {
      await rm(handshake, { recursive: true, force: true });
    }
  }

  async #requireDir(cwd: string): Promise<void> {
    let info;
    try {
      info = await stat(cwd);
    } catch {
      throw new ActivationError("cwd_missing", `目录不存在：${cwd}`);
    }
    if (!info.isDirectory()) {
      throw new ActivationError("cwd_missing", `不是目录：${cwd}`);
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
