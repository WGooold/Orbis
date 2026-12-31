/**
 * HOST-LANE-01：桌面桥命令的调度（ADR-0081 §5-2）。
 *
 * 以前所有命令排成一条全局串行队列：一次 `detect`（每个 Agent 的 `--version` 加 npm 查询，
 * 约 25 s）就能把紧随其后的 `start` 挡住，用户点“开始连接 / 暂停连接 / 添加手机”都要等它。
 * 串行本身是刻意的——配置、身份、安装不能并发改写——所以只有独立生命周期、只读后台工作和独立的 AGY 凭据操作可以并行：
 *
 * - `lifecycle`（start / pair / cancelPair）：彼此有序，不等只读的后台命令。
 * - `background`（detect / state.* / provider.check / provider.models）：只读或自带互斥，彼此有序，不等连接。
 * - `agySetup`：Host 私有的凭据验证／应用串行，与普通 Agent 操作和连接独立。
 * - `geminiMcp`：Gemini 网页端 MCP 开关、管理员授权请求（不等待弹窗）、配对码重置与撤销独立串行，不等 25 s 的 Agent 检测，也不阻塞中继连接。
 * - `githubStar`：GitHub CLI 检测与一键点 Star 独立串行，既不等 25 s 的 Agent 检测，也不阻塞中继连接。
 * - `preempt`（stop / shutdown）：用户要立刻停下，不等在途的 start；在途 start 由运行时自己作废并收尾。
 *   shutdown 仍等后台命令写完它们的文件（例如终端 pi 命令、Codex shim）再退出进程。
 * - 其余全部是 `exclusive`：等连接和后台通道结束，之后的命令也都等它。暂停—改动—恢复
 *   （HOST-LIVE-01）因此仍按 stop → 改动 → start 的顺序执行。
 */
export type DesktopCommandLane = "exclusive" | "lifecycle" | "background" | "install" | "agySetup" | "geminiMcp" | "desktopControl" | "resources" | "usage" | "githubStar" | "preempt";

const LIFECYCLE = new Set(["start", "pair", "cancelPair"]);
const BACKGROUND = new Set(["detect", "state.read", "state.range", "provider.check", "provider.models", "provider.accounts.state", "provider.autoSwitch.state", "provider.autoSwitch.update", "provider.claude.login.start", "provider.claude.login.cancel", "openclaw.config.read", "extensions.read", "extensions.mcp.get", "customAgents.read", "bot.read", "bot.item.preview", "geminiMcp.status"]);
const INSTALL = new Set(["updateAgent", "installAll", "activateInstallation", "selectAgentEntry", "selectCodexEntry"]);
const RESOURCES = new Set(["resources.read", "resources.action"]);
const USAGE = new Set(["usage.read", "usage.sync"]);
const PREEMPT = new Set(["stop", "shutdown"]);

export function desktopCommandLane(method: string): DesktopCommandLane {
  if (method.startsWith("agy.setup.") || method.startsWith("agy.accounts.")) return "agySetup";
  if (method.startsWith("github.star.")) return "githubStar";
  if (method.startsWith("desktopControl.")) return "desktopControl";
  if (LIFECYCLE.has(method)) return "lifecycle";
  if (BACKGROUND.has(method)) return "background";
  if (method.startsWith("geminiMcp.") || method.startsWith("geminiWeb.")) return "geminiMcp";
  if (INSTALL.has(method)) return "install";
  if (RESOURCES.has(method)) return "resources";
  if (USAGE.has(method)) return "usage";
  if (PREEMPT.has(method)) return "preempt";
  return "exclusive";
}

export class DesktopCommandLanes {
  /** 最近一条独占命令：任何命令都不能越过它。 */
  #exclusive: Promise<void> = Promise.resolve();
  #lifecycle: Promise<void> = Promise.resolve();
  #background: Promise<void> = Promise.resolve();
  #install: Promise<void> = Promise.resolve();
  #agySetup: Promise<void> = Promise.resolve();
  #geminiMcp: Promise<void> = Promise.resolve();
  #desktopControl: Promise<void> = Promise.resolve();
  #resources: Promise<void> = Promise.resolve();
  #usage: Promise<void> = Promise.resolve();
  #githubStar: Promise<void> = Promise.resolve();

  /** 排入一条命令。`task` 自己处理并上报错误；这里只决定它何时开始。 */
  enqueue(method: string, task: () => Promise<void>): Promise<void> {
    const run = (): Promise<void> => task().catch(() => undefined);
    switch (desktopCommandLane(method)) {
      case "lifecycle": {
        const done = this.#lifecycle.then(run);
        this.#lifecycle = done;
        return done;
      }
      case "background": {
        const done = this.#background.then(run);
        this.#background = done;
        return done;
      }
      case "install": {
        // Agent downloads/updates serialize with each other without disconnecting the Host
        // or blocking lifecycle, read-only probes, provider edits, extensions, or Bot commands.
        const done = Promise.all([this.#exclusive, this.#install]).then(run);
        this.#install = done;
        return done;
      }
      case "agySetup": {
        // The credential check has its own timeout and cannot hold up Host pause
        // or Agent detection. The GUI serializes vault I/O with its calls here.
        const done = Promise.all([this.#exclusive, this.#agySetup]).then(run);
        this.#agySetup = done;
        return done;
      }
      case "geminiMcp": {
        const done = Promise.all([this.#exclusive, this.#geminiMcp]).then(run);
        this.#geminiMcp = done;
        return done;
      }
      case "desktopControl": {
        const done = Promise.all([this.#exclusive, this.#desktopControl]).then(run);
        this.#desktopControl = done;
        return done;
      }
      case "resources": {
        // 2s resource snapshots and process termination run on their own lane so
        // they neither wait behind a 25s Agent detect nor delay start/pair.
        const done = Promise.all([this.#exclusive, this.#resources]).then(run);
        this.#resources = done;
        return done;
      }
      case "usage": {
        // Local session log scanning runs on its own lane so disk I/O never delays
        // resources, extensions, Agent detection, or Host lifecycle commands.
        const done = Promise.all([this.#exclusive, this.#usage]).then(run);
        this.#usage = done;
        return done;
      }
      case "githubStar": {
        const done = Promise.all([this.#exclusive, this.#githubStar]).then(run);
        this.#githubStar = done;
        return done;
      }
      case "preempt": {
        // 只等独占命令落定，不等在途连接或后台 Agent 下载；退出还要等安装收尾与后台命令写完文件。
        // 之后的 start 要等这次暂停结束，后面的独占命令也一样。
        const before = method === "shutdown"
          ? Promise.all([this.#exclusive, this.#install, this.#background, this.#agySetup, this.#geminiMcp, this.#desktopControl, this.#resources, this.#usage, this.#githubStar])
          : this.#exclusive;
        const done = before.then(run);
        this.#lifecycle = Promise.all([this.#lifecycle, done]).then(() => undefined);
        return done;
      }
      default: {
        const done = Promise.all([this.#lifecycle, this.#background]).then(run);
        this.#exclusive = this.#lifecycle = this.#background = done;
        return done;
      }
    }
  }

  /** 等到此刻已排入的所有命令都结束（含后台、安装与连接通道）。 */
  async drain(): Promise<void> {
    await Promise.all([this.#exclusive, this.#lifecycle, this.#background, this.#install, this.#agySetup, this.#geminiMcp, this.#desktopControl, this.#resources, this.#usage, this.#githubStar]);
  }
}
