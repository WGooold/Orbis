import { platform } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import type { CodexDesktopAttach } from "@orbis/protocol";
import { CodexAppServer } from "./codex-daemon.js";
import { CODEX_SOURCE_COALESCE_MS, CodexRuntime } from "./codex-runtime.js";
import { launchCodexDesktopApp } from "./codex-desktop-app.js";
import type { CodexDesktopRefreshOptions } from "./codex-desktop-refresh.js";
import { detectCodexDesktopPresence, supportsCodexDesktop, waitForCodexDesktop, type CodexDesktopPresence, type CodexDesktopPresenceOptions } from "./codex-desktop-presence.js";

export { launchCodexDesktopApp } from "./codex-desktop-app.js";

export type CodexDesktopLifecycleOptions = {
  log?: (line: string) => void;
  presence?: CodexDesktopPresenceOptions;
  /**
   * 桌面版走包装器时用它发现可接入的 app-server 端点（Orbis 包装器写在 Host 状态目录里）。
   *
   * 提供了它就进入「端点模式」：接入靠端点存在与否，不再依赖 `codex app-server proxy`
   * 的守护进程控制套接字——后者在 Windows 上永远不成立（见 ADR-0022 的 Known limitation）。
   */
  resolveEndpoint?: () => Promise<string | { url: string; pid?: number | undefined } | undefined>;
  /** Persisted wrapper recovery; retrying markers wait for an endpoint during launch. */
  resolveStartupFailure?: (duringStartup?: boolean) => CodexDesktopAttach | undefined;
  launchApp?: (signal?: AbortSignal) => Promise<void>;
  createServer?: () => Promise<CodexAppServer>;
  createExternal?: (endpoint: string, pid?: number) => Promise<CodexAppServer>;
  onReady?: (runtime: CodexRuntime) => Promise<void> | void;
  onOffline?: (runtime: CodexRuntime) => Promise<void> | void;
  /** 接入分档真的变了才回调（每 2s 的探测不会重复触发）。 */
  onStatusChange?: (status: CodexDesktopAttach) => void;
  pollIntervalMs?: number;
  /** 端点模式下等桌面版把端点交出来的时长（手机按需拉起时会打开 GUI）。 */
  endpointWaitMs?: number;
  /**
   * ADR-0096: stop backends whose wrapper bridge is gone. They keep native thread writer locks, so a
   * later Desktop backend would reject those threads. Runs on first probe, whenever the endpoint
   * changes or disappears, and every `reapIntervalMs`.
   */
  reapBackends?: () => Promise<{ stopped: readonly number[] } | void>;
  reapIntervalMs?: number;
  /**
   * Why a running Desktop has no endpoint, when it can be told precisely. `pending`: a wrapper is
   * still starting, so waiting is worthwhile.
   */
  diagnoseNoEndpoint?: () => Promise<{ status: CodexDesktopAttach; pending?: boolean } | undefined>;
  /** How long to wait for an endpoint when Codex was already running before the launch request. */
  runningWaitMs?: number;
  desktopRefresh?: CodexDesktopRefreshOptions;
};

/**
 * 接入失败的原因不加“请保持桌面版运行”这类归因：探测已经证明窗口在跑，失败的是
 * Host 到 app-server 的那一跳，重试也由每 2s 的探测自己负责。
 */
function describeAttachFailure(error: unknown): string {
  return `接入 Codex Desktop 失败：${error instanceof Error ? error.message : String(error)}；Orbis 会自动重试，无需重启 Host`;
}

const NO_ENDPOINT_REASON = "Codex Desktop 正在运行，但没有可接入的 app-server 端点：它是以未接入方式打开的。请完全退出 Codex 后从 Orbis 重新打开；仍未接入时，请检查 Orbis Host 安装。";

/** Owns the GUI presence, proxy connection and desktop Codex runtime as one unit. */
export class CodexDesktopLifecycle {
  #runtime: CodexRuntime | undefined;
  #mountingRuntime: CodexRuntime | undefined;
  #watcher: NodeJS.Timeout | undefined;
  #starting: Promise<CodexRuntime> | undefined;
  #launching: Promise<void> | undefined;
  #launchFailure: string | undefined;
  #probing: Promise<CodexRuntime | undefined> | undefined;
  #generation = 0;
  #abort = new AbortController();
  #stopping = false;
  /** 端点模式下当前接上的端点；端点变了就必须重接。 */
  #endpoint: string | undefined;
  #status: CodexDesktopAttach = { state: "closed", reason: "正在检测 Codex Desktop" };
  #reaping: Promise<boolean> | undefined;
  #reapedAt = Number.NEGATIVE_INFINITY;
  readonly #options: CodexDesktopLifecycleOptions;

  constructor(options: CodexDesktopLifecycleOptions = {}) {
    this.#options = options;
  }

  get runtime(): CodexRuntime | undefined { return this.#runtime ?? this.#mountingRuntime; }
  get ready(): boolean { return this.#runtime?.isReady() === true; }
  get endpointMode(): boolean { return this.#options.resolveEndpoint !== undefined; }

  /**
   * 用户可见的接入分档。它不猜：`attached` 只在握手成功后才成立，
   * 其余分档都带着探测到的原因。
   */
  get status(): CodexDesktopAttach { return this.#status; }

  /** 只在分档真的变了时回调，避免 2s 探测把 device.ready 变成心跳。 */
  #setStatus(state: CodexDesktopAttach["state"], reason: string): void {
    // 协议把 reason 限到 256 字：底层错误消息可能很长，截断在这里做一次，
    // 不要给两端各留一个“可能超长”的字段。
    const text = reason.length > 256 ? `${reason.slice(0, 255)}…` : reason;
    if (this.#status.state === state && this.#status.reason === text) return;
    this.#status = { state, reason: text };
    this.#options.onStatusChange?.(this.#status);
  }

  #current(generation: number): boolean { return !this.#stopping && generation === this.#generation; }
  #assertCurrent(generation: number): void { if (!this.#current(generation)) throw new Error("Codex Desktop 正在关闭"); }
  #launch(generation: number): Promise<void> {
    this.#assertCurrent(generation);
    if (this.#launching !== undefined) return this.#launching;
    this.#launchFailure = undefined;
    const pending = (async () => {
      try {
        if (this.#options.launchApp) await this.#options.launchApp(this.#abort.signal);
        else await launchCodexDesktopApp(process.env, this.#abort.signal);
        this.#assertCurrent(generation);
      } catch (error) {
        if (this.#current(generation)) {
          this.#launchFailure = `无法打开 Codex Desktop：${error instanceof Error ? error.message : String(error)}`;
          this.#setStatus("error", this.#launchFailure);
        }
        throw error;
      }
    })().finally(() => { if (this.#launching === pending) this.#launching = undefined; });
    return this.#launching = pending;
  }

  /**
   * Single flight; `force` skips the interval (endpoint change, writer conflict). Resolves whether a
   * backend was stopped. Failures are only logged.
   */
  #reap(force = false): Promise<boolean> {
    const reap = this.#options.reapBackends;
    if (reap === undefined || this.#stopping) return Promise.resolve(false);
    if (this.#reaping !== undefined) return this.#reaping;
    if (!force && Date.now() - this.#reapedAt < (this.#options.reapIntervalMs ?? 60_000)) return Promise.resolve(false);
    this.#reapedAt = Date.now();
    const pending = reap().then(result => (result?.stopped.length ?? 0) > 0, error => {
      this.#options.log?.(`回收遗留 Codex 桌面后端失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }).finally(() => { if (this.#reaping === pending) this.#reaping = undefined; });
    return this.#reaping = pending;
  }

  async #diagnose(): Promise<{ status: CodexDesktopAttach; pending?: boolean } | undefined> {
    try { return await this.#options.diagnoseNoEndpoint?.(); }
    catch (error) {
      this.#options.log?.(`诊断 Codex Desktop 接入失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  async #guiRunning(): Promise<boolean> {
    try { return (await detectCodexDesktopPresence(this.#options.presence)).ready; }
    catch { return false; }
  }

  /** A local Open action is independent of whether the phone can attach. */
  async openApp(): Promise<void> {
    const generation = this.#generation;
    this.#startWatcher();
    if (this.#starting === undefined) await this.#launch(generation);
    if (this.#current(generation)) void this.probe().catch(() => {});
  }

  /** 未就绪的探测结果落到哪一档：查询失败、平台不支持、没装、还是装了但没开窗。 */
  #presenceStatus(presence: CodexDesktopPresence): void {
    // 查询本身坏了不能报成「未打开桌面版」：那会让人去重开一个本来就开着的应用。
    if (presence.scanError !== undefined) {
      this.#setStatus("error", `无法确认 Codex Desktop 状态：${presence.scanError}`);
      return;
    }
    if (presence.ready && this.endpointMode) {
      // 窗口在跑但没端点：说明这个桌面版不是经包装器起来的，重开才能接入。
      this.#setStatus("closed", NO_ENDPOINT_REASON);
      return;
    }
    if (presence.executable !== undefined) {
      this.#setStatus("closed", `${presence.reason}；打开 Codex Desktop 后会自动接入`);
      return;
    }
    const target = this.#options.presence?.platform ?? platform();
    this.#setStatus(supportsCodexDesktop(target) ? "notInstalled" : "unsupported", presence.reason);
  }

  /**
   * Whether the official Windows or macOS desktop app is installed and can be launched.
   * 不要求另装 npm 版 Codex CLI：包装器用的是桌面版自带的那份，Host 只连它的 app-server。
   */
  async isInstalled(): Promise<boolean> {
    const generation = this.#generation;
    try {
      const presence = await detectCodexDesktopPresence(this.#options.presence);
      if (!this.#current(generation)) return false;
      if (presence.executable === undefined) { this.#presenceStatus(presence); return false; }
      return true;
    } catch (error) {
      if (!this.#current(generation)) return false;
      this.#setStatus("error", `无法确认 Codex Desktop 状态：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Attach only when the desktop side is already reachable; used during Host startup. */
  probe(): Promise<CodexRuntime | undefined> {
    if (this.#stopping) return Promise.resolve(undefined);
    this.#startWatcher();
    if (this.ready) return Promise.resolve(this.#runtime);
    if (this.#starting !== undefined) return this.#starting;
    if (this.#probing !== undefined) return this.#probing;
    const generation = this.#generation;
    const pending = this.#probe(generation).finally(() => { if (this.#probing === pending) this.#probing = undefined; });
    return this.#probing = pending;
  }

  async #probe(generation: number): Promise<CodexRuntime | undefined> {
    if (this.endpointMode) {
      void this.#reap(this.#reapedAt === Number.NEGATIVE_INFINITY);
      const endpoint = await this.#readEndpoint();
      if (!this.#current(generation)) return undefined;
      if (endpoint === undefined) { await this.#reportNoEndpoint(generation); return undefined; }
      return this.#attachEndpoint(endpoint.url, generation, endpoint.pid);
    }
    const presence = await detectCodexDesktopPresence(this.#options.presence);
    if (!this.#current(generation)) return undefined;
    if (!presence.ready) { this.#presenceStatus(presence); return undefined; }
    return this.#attach(presence, generation);
  }

  /** Launch the desktop app when needed, then attach its app-server. */
  async ensureReady(): Promise<CodexRuntime> {
    const generation = this.#generation;
    this.#assertCurrent(generation);
    this.#startWatcher();
    if (this.ready) return this.#runtime!;
    if (this.#starting !== undefined) return this.#starting;
    // Passive discovery and an explicit request share one native connection.
    if (this.#probing !== undefined) {
      const found = await this.#probing.catch(() => undefined);
      this.#assertCurrent(generation);
      if (found) return found;
      if (this.#starting !== undefined) return this.#starting;
    }
    const pending = (this.endpointMode ? this.#ensureEndpointReady(generation) : this.#ensureReadyInner(generation))
      .finally(() => { if (this.#starting === pending) this.#starting = undefined; });
    return this.#starting = pending;
  }

  /** Detach the currently mounted desktop connection without shutting down passive discovery. */
  async disconnect(): Promise<void> {
    const runtime = this.#runtime;
    if (runtime === undefined) return;
    this.#runtime = undefined;
    this.#endpoint = undefined;
    await this.#options.onOffline?.(runtime);
    await runtime.stop().catch(() => {});
    this.#setStatus("closed", "Codex Desktop 已断开");
  }

  async stop(): Promise<void> {
    // HOST-DESKTOP-CANCEL-01: invalidate slow reads/handshakes immediately.
    // They release any late connection themselves; pause never waits for native discovery.
    const generation = ++this.#generation;
    this.#stopping = true;
    this.#abort.abort(); this.#abort = new AbortController();
    if (this.#watcher !== undefined) clearInterval(this.#watcher);
    this.#watcher = undefined;
    this.#starting = undefined; this.#probing = undefined;
    this.#launching = undefined; this.#launchFailure = undefined;
    const runtime = this.#runtime;
    this.#runtime = undefined;
    this.#endpoint = undefined;
    if (runtime !== undefined) await runtime.stop().catch(error => this.#options.log?.(`关闭 Codex 桌面连接失败：${error instanceof Error ? error.message : String(error)}`));
    if (generation !== this.#generation) return;
    this.#stopping = false;
    this.#setStatus("closed", "Host 已暂停，Codex Desktop 接入已释放；重新连接后会再次接入");
  }

  /** 端点模式下的按需拉起：打开 GUI 只是手段，真正等的是它把端点交出来。 */
  async #ensureEndpointReady(generation: number): Promise<CodexRuntime> {
    const existing = await this.#readEndpoint();
    this.#assertCurrent(generation);
    if (existing !== undefined) return this.#attachEndpoint(existing.url, generation, existing.pid);
    // An already running Codex keeps its environment: opening it only brings it forward, so an endpoint
    // can still arrive only from a wrapper that is starting. Do not make the request wait the full time.
    const runningBefore = await this.#guiRunning();
    this.#assertCurrent(generation);
    await this.#launch(generation);
    const started = Date.now();
    const fullWait = this.#options.endpointWaitMs ?? 45_000;
    const runningWait = Math.min(fullWait, this.#options.runningWaitMs ?? 8_000);
    while (this.#current(generation)) {
      const endpoint = await this.#readEndpoint();
      this.#assertCurrent(generation);
      if (endpoint !== undefined) return this.#attachEndpoint(endpoint.url, generation, endpoint.pid);
      const failure = this.#options.resolveStartupFailure?.(true);
      if (failure !== undefined) { this.#setStatus(failure.state, failure.reason); throw new Error(failure.reason); }
      const elapsed = Date.now() - started;
      if (elapsed >= fullWait) break;
      if (runningBefore && elapsed >= runningWait && (await this.#diagnose())?.pending !== true) break;
      await delay(250);
    }
    this.#assertCurrent(generation);
    const recovery = this.#options.resolveStartupFailure?.();
    if (recovery !== undefined) { this.#setStatus(recovery.state, recovery.reason); throw new Error(recovery.reason); }
    await this.#reportNoEndpoint(generation);
    this.#assertCurrent(generation);
    // The desktop might still be usable locally; a missing endpoint alone does not prove it failed to launch.
    throw new Error(this.#status.reason);
  }

  async #ensureReadyInner(generation: number): Promise<CodexRuntime> {
    let presence = await detectCodexDesktopPresence(this.#options.presence);
    this.#assertCurrent(generation);
    if (!presence.ready) {
      this.#presenceStatus(presence);
      await this.#launch(generation);
      try {
        presence = await waitForCodexDesktop(this.#options.presence);
      } catch (error) {
        if (this.#current(generation)) this.#setStatus("error", `${error instanceof Error ? error.message : String(error)}；请手动打开 Codex Desktop，Host 会自动接入`);
        throw error;
      }
    }
    this.#assertCurrent(generation);
    return this.#attach(presence, generation);
  }

  async #readEndpoint(): Promise<{ url: string; pid?: number | undefined } | undefined> {
    const resolve = this.#options.resolveEndpoint;
    if (resolve === undefined) return undefined;
    try {
      const raw = await resolve();
      if (raw === undefined) return undefined;
      return typeof raw === "string" ? { url: raw } : raw;
    } catch (error) {
      this.#options.log?.(`读取 Codex Desktop 端点失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  async #reportNoEndpoint(generation = this.#generation): Promise<void> {
    if (!this.#current(generation)) return;
    if (this.#launchFailure !== undefined) { this.#setStatus("error", this.#launchFailure); return; }
    const failure = this.#options.resolveStartupFailure?.();
    if (failure !== undefined) { this.#setStatus(failure.state, failure.reason); return; }
    let presence: CodexDesktopPresence;
    try { presence = await detectCodexDesktopPresence(this.#options.presence); }
    catch (error) {
      this.#options.log?.(`Codex Desktop 探测失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!this.#current(generation) || this.ready) return;
    // A running GUI without endpoint: say exactly why when that is known (wrapper starting, entry
    // owned by someone else, Codex opened before the entry existed).
    const diagnosis = presence.ready && presence.scanError === undefined && this.endpointMode ? await this.#diagnose() : undefined;
    if (!this.#current(generation) || this.ready) return;
    if (diagnosis !== undefined) this.#setStatus(diagnosis.status.state, diagnosis.status.reason);
    else this.#presenceStatus(presence);
  }

  /** 端点模式：接别人已经在跑的 app-server，自己不拥有任何进程。 */
  #attachEndpoint(endpoint: string, generation: number, pid?: number): Promise<CodexRuntime> {
    this.#assertCurrent(generation);
    if (this.ready && this.#endpoint === endpoint) return Promise.resolve(this.#runtime!);
    const attach = (async () => {
      const server = await (this.#options.createExternal ?? ((url: string, externalPid?: number) => CodexAppServer.createExternal({
        endpoint: url,
        ...(externalPid === undefined ? {} : { externalPid }),
        ...(this.#options.log === undefined ? {} : { log: this.#options.log }),
      })))(endpoint, pid);
      if (this.#current(generation)) this.#endpoint = endpoint;
      return this.#mount(server, "已接入 Codex Desktop app-server（Orbis 包装器）", generation);
    })();
    return attach.catch(error => {
      if (this.#current(generation)) this.#setStatus("error", describeAttachFailure(error));
      throw error;
    });
  }

  /** 兼容路径：用官方 proxy 接桌面版守护进程（Windows 上不成立，见 ADR-0022）。 */
  async #attach(presence: CodexDesktopPresence | undefined, generation: number): Promise<CodexRuntime> {
    this.#assertCurrent(generation);
    if (this.ready) return this.#runtime!;
    let server: CodexAppServer;
    try {
      server = await (this.#options.createServer ?? (() => CodexAppServer.createDesktop(this.#options.log === undefined ? {} : { log: this.#options.log })))();
    } catch (error) {
      if (this.#current(generation)) this.#setStatus("error", describeAttachFailure(error));
      throw error;
    }
    return this.#mount(server, presence?.title === undefined
      ? "已接入 Codex Desktop app-server"
      : `已接入 Codex Desktop app-server（${presence.title}）`, generation);
  }

  /** 挂载一条已握手的 app-server 连接：Host 先装事件出口，再标记就绪。 */
  async #mount(server: CodexAppServer, reason: string, generation: number): Promise<CodexRuntime> {
    if (!this.#current(generation)) { await server.stop().catch(() => {}); this.#assertCurrent(generation); }
    const runtime = new CodexRuntime({ server, sourceCoalesceMs: CODEX_SOURCE_COALESCE_MS, ...(this.#options.log === undefined ? {} : { log: this.#options.log }),
      // An orphaned backend is the usual holder of a Desktop thread's writer lock: clear it, then retry once.
      ...(this.endpointMode ? { resolveWriterConflict: () => this.#reap(true) } : {}),
      ...(this.#options.desktopRefresh === undefined ? {} : { desktopRefresh: this.#options.desktopRefresh }), onEvent: () => {} });
    try {
      this.#assertCurrent(generation);
      // Expose #mountingRuntime during onReady so DesktopRuntime.#sharedResourceServices sees
      // service:codexDesktop immediately, while stop() leaves in-flight cleanup to #mount's catch.
      this.#mountingRuntime = runtime;
      try {
        // HostService attaches the runtime and its event handlers in onReady. Marking it
        // before that callback can start desktop thread discovery before the Host can
        // publish the resulting metadata.
        await this.#options.onReady?.(runtime);
      } finally {
        if (this.#mountingRuntime === runtime) this.#mountingRuntime = undefined;
      }
      this.#assertCurrent(generation);
      if (!runtime.isReady()) runtime.markStarted();
      this.#runtime = runtime;
      this.#launchFailure = undefined;
      this.#startWatcher();
      this.#setStatus("attached", reason);
      this.#options.log?.(`Codex Desktop 已就绪：${reason}`);
      return runtime;
    } catch (error) {
      if (this.#runtime === runtime) this.#runtime = undefined;
      await runtime.stop().catch(stopError => this.#options.log?.(`关闭未挂载的 Codex 桌面连接失败：${stopError instanceof Error ? stopError.message : String(stopError)}`));
      const offline = this.#options.onOffline?.(runtime);
      if (offline instanceof Promise) await offline.catch(() => undefined);
      if (this.#current(generation)) this.#setStatus("error", describeAttachFailure(error));
      throw error;
    }
  }

  #startWatcher(): void {
    if (this.#stopping || this.#watcher !== undefined) return;
    this.#watcher = setInterval(() => {
      void this.#checkPresence().catch(error => this.#options.log?.(`Codex Desktop 生命周期检查失败：${error instanceof Error ? error.message : String(error)}`));
    }, this.#options.pollIntervalMs ?? 2_000);
    this.#watcher.unref();
  }

  async #checkPresence(): Promise<void> {
    const generation = this.#generation;
    if (this.#stopping) return;
    if (this.endpointMode) { await this.#checkEndpoint(); return; }
    const runtime = this.#runtime;
    if (runtime === undefined) {
      // 接入失败的原因已经在分档里（诊断页/状态页都看得到），每次探测再往日志里刷一条
      // 只会把真正的日志冲掉。这里只吞掉“已经在 status 里说清楚”的失败。
      if (this.#starting === undefined) await this.probe().catch(() => undefined);
      return;
    }
    if (!runtime.isReady()) {
      this.#runtime = undefined;
      await this.#options.onOffline?.(runtime);
      await runtime.stop();
      if (this.#current(generation) && !this.ready) this.#setStatus("error", "Codex Desktop app-server 连接已断开；Host 会自动重试接入");
      return;
    }
    let presence;
    try {
      presence = await detectCodexDesktopPresence(this.#options.presence);
    } catch (error) {
      this.#options.log?.(`Codex Desktop 探测失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!this.#current(generation) || this.#runtime !== runtime || presence.ready) return;
    this.#runtime = undefined;
    this.#options.log?.(`Codex Desktop GUI 已退出，释放 proxy：${presence.reason}`);
    await this.#options.onOffline?.(runtime);
    await runtime.stop();
    if (this.#current(generation) && !this.ready) this.#presenceStatus(presence);
  }

  /**
   * 端点模式的巡检：端点出现就接、变了就重接、没了就释放。
   *
   * 端点由包装器发布，所以「GUI 还在但端点没了」只可能是包装器退出或桌面版被非包装器
   * 方式重启——两种情况都必须先把旧的 runtime 摘掉，不能留着一个连不上的会话目录。
   */
  async #checkEndpoint(): Promise<void> {
    const generation = this.#generation;
    const runtime = this.#runtime;
    const endpoint = await this.#readEndpoint();
    const endpointUrl = endpoint?.url;
    if (!this.#current(generation) || this.#runtime !== runtime) return;
    // A changed or missing endpoint is when a previous bridge may have left its backend behind.
    void this.#reap(runtime !== undefined && endpointUrl !== this.#endpoint);
    if (runtime !== undefined && (!runtime.isReady() || endpointUrl === undefined || endpointUrl !== this.#endpoint)) {
      this.#runtime = undefined;
      this.#endpoint = undefined;
      await this.#options.onOffline?.(runtime);
      await runtime.stop().catch(() => undefined);
      if (endpointUrl !== undefined) this.#options.log?.("Codex Desktop 端点已变化，重新接入");
    }
    if (!this.#current(generation) || this.#runtime !== undefined) return;
    if (this.#starting !== undefined || this.#probing !== undefined) return;
    if (endpointUrl !== undefined) await this.probe().catch(() => undefined);
    else await this.#reportNoEndpoint(generation);
  }
}
