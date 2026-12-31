import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import {
  StagePluginSurfaceSchema,
  StagePluginValueSchema,
  type StagePluginValue,
} from "@orbis/protocol";
import { z } from "zod";
import {
  resolveDeclarativeModifiers,
  type DeclarativeModifier,
  type ResolvedInputModifier,
  type StagePluginActivateResult,
  type StagePluginDeactivateReason,
  type StagePluginEnvironment,
  type StagePluginFocusTarget,
  type StagePluginHostCallbacks,
  type StagePluginInstance,
  type StagePluginInvokeInput,
  type StagePluginInvokeResult,
} from "./stage-plugin-types.js";

const DEFAULT_ACTIVATE_TIMEOUT_MS = 5_000;
const DEFAULT_CONTINUOUS_INVOKE_TIMEOUT_MS = 4_000;
const DEFAULT_DISCRETE_INVOKE_TIMEOUT_MS = 65_000;
const STDIO_INTERRUPT_TIMEOUT_MS = 1_200;
const STDIO_DEACTIVATE_TIMEOUT_MS = 1_500;
const StateRecordSchema = z.record(z.string().min(1).max(64), StagePluginValueSchema);

const HostSendKeysParamsSchema = z.strictObject({
  key: z.string().min(1).max(64),
  action: z.enum(["press", "down", "up"]).optional(),
  modifiers: z.array(z.enum(["shift", "ctrl", "alt", "meta", "primary"])).max(4).optional(),
  repeat: z.number().int().min(1).max(8).optional(),
});

const HostTextCommitParamsSchema = z.strictObject({
  text: z.string().min(1).max(4096),
});

const HostMenuInvokeParamsSchema = z.strictObject({
  menuPath: z.array(z.number().int().min(0).max(255)).min(1).max(6),
});

const HostClipboardWriteFilesParamsSchema = z.strictObject({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(8),
});

export class StdioStagePluginInstance implements StagePluginInstance {
  readonly pluginId: string;
  readonly #command: string;
  readonly #args: readonly string[];
  readonly #cwd: string | undefined;
  readonly #env: StagePluginEnvironment | undefined;
  readonly #activateTimeoutMs: number;
  readonly #invokeTimeoutMs: number | undefined;

  #target: StagePluginFocusTarget | undefined;
  #proc: ChildProcessWithoutNullStreams | undefined;
  #rl: ReadlineInterface | undefined;
  #callbacks: StagePluginHostCallbacks | undefined;
  #nextId = 1;
  #closed = false;
  readonly #heldDownKeys = new Map<
    string,
    { key: string; modifiers?: readonly ResolvedInputModifier[] }
  >();
  readonly #pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    pluginId: string,
    command: string,
    args: readonly string[] | undefined,
    cwd: string | undefined,
    env?: StagePluginEnvironment,
    timeouts?: { activateTimeoutMs?: number | undefined; invokeTimeoutMs?: number | undefined },
  ) {
    this.pluginId = pluginId;
    this.#command = command === "$node" ? process.execPath : command;
    this.#args = args ?? [];
    this.#cwd = cwd;
    this.#env = env;
    this.#activateTimeoutMs = timeouts?.activateTimeoutMs ?? DEFAULT_ACTIVATE_TIMEOUT_MS;
    this.#invokeTimeoutMs = timeouts?.invokeTimeoutMs;
  }

  async activate(
    target: StagePluginFocusTarget,
    callbacks: StagePluginHostCallbacks,
  ): Promise<StagePluginActivateResult | null> {
    this.#target = target;
    this.#callbacks = callbacks;
    this.#closed = false;
    this.#heldDownKeys.clear();

    const platform = this.#env?.platform ?? process.platform;
    const proc = spawn(this.#command, [...this.#args], {
      ...(this.#cwd ? { cwd: this.#cwd } : {}),
      env: {
        ...process.env,
        ORBIS_STAGE_PLATFORM: platform,
        ...(this.#env?.stateDir ? { ORBIS_STAGE_STATE_DIR: this.#env.stateDir } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#proc = proc;

    const handleChildTerminated = (err: Error) => {
      this.#failAllPending(err);
      if (!this.#closed) {
        this.#closed = true;
        this.#rl?.close();
        this.#rl = undefined;
        const liveProc = this.#proc;
        this.#proc = undefined;
        if (liveProc) {
          StdioStagePluginInstance.#terminateChildProcess(liveProc);
        }
        void this.#releaseAllHeldKeys();
        this.#callbacks?.onUnexpectedExit?.();
      }
    };

    proc.on("error", (err) => {
      handleChildTerminated(err instanceof Error ? err : new Error(String(err)));
    });
    proc.stdin.on("error", (err) => {
      handleChildTerminated(err instanceof Error ? err : new Error(String(err)));
    });
    proc.stdin.on("close", () => {
      handleChildTerminated(new Error("stdio_plugin_stdin_closed"));
    });
    proc.stdout.on("error", (err) => {
      handleChildTerminated(err instanceof Error ? err : new Error(String(err)));
    });
    proc.stderr.on("error", () => {
      // Ignore stderr pipe errors during teardown.
    });
    proc.on("close", () => {
      handleChildTerminated(new Error("stdio_plugin_exited"));
    });
    proc.stderr.on("data", () => {
      // Drain stderr so child never blocks on pipe buffer.
    });

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.#rl = rl;
    rl.on("error", (err) => {
      handleChildTerminated(err instanceof Error ? err : new Error(String(err)));
    });
    rl.on("line", (line) => {
      this.#handleStdoutLine(line);
    });

    const raw = await this.#call(
      "activate",
      {
        sessionId: target.sessionId,
        windowId: target.windowId,
        pid: target.pid,
        appName: target.appName,
        bundleId: target.bundleId,
        windowTitle: target.windowTitle,
        activeDocumentPath: target.activeDocumentPath,
        windowRect: target.windowRect,
        dpiScalePercent: target.dpiScalePercent,
        platform,
      },
      this.#activateTimeoutMs,
    );
    const surfaceParsed = StagePluginSurfaceSchema.safeParse(raw.surface);
    if (!surfaceParsed.success) {
      await this.deactivate("shutdown");
      return null;
    }
    const stateParsed = StateRecordSchema.safeParse(raw.state ?? {});
    return {
      surface: surfaceParsed.data,
      state: stateParsed.success ? stateParsed.data : {},
    };
  }

  async invoke(input: StagePluginInvokeInput): Promise<StagePluginInvokeResult | void> {
    if (this.#closed || !this.#proc) return;
    const isContinuous =
      input.event === "change" || input.event === "shuttle" || input.event === "imu";
    const timeoutMs =
      this.#invokeTimeoutMs ??
      (isContinuous ? DEFAULT_CONTINUOUS_INVOKE_TIMEOUT_MS : DEFAULT_DISCRETE_INVOKE_TIMEOUT_MS);
    const raw = await this.#call(
      "invoke",
      {
        controlId: input.controlId,
        event: input.event,
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.imu !== undefined ? { imu: input.imu } : {}),
      },
      timeoutMs,
    );
    const out: StagePluginInvokeResult = {};
    if (raw.surface !== undefined) {
      const sp = StagePluginSurfaceSchema.safeParse(raw.surface);
      if (sp.success) out.surface = sp.data;
    }
    const rawPatch = raw.statePatch ?? raw.state;
    if (rawPatch !== undefined) {
      const pp = StateRecordSchema.safeParse(rawPatch);
      if (pp.success) out.statePatch = pp.data;
    }
    if (typeof raw.notice === "string" && raw.notice.length > 0) {
      out.notice = raw.notice.slice(0, 256);
    }
    if (typeof raw.noticeEn === "string" && raw.noticeEn.length > 0) {
      out.noticeEn = raw.noticeEn.slice(0, 256);
    }
    return out;
  }

  async interruptControl(): Promise<void> {
    await this.#releaseAllHeldKeys();
    if (!this.#closed && this.#proc) {
      await this.#call("interrupt", {}, STDIO_INTERRUPT_TIMEOUT_MS).catch(() => {});
    }
  }

  static #terminateChildProcess(proc: ChildProcessWithoutNullStreams): void {
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore already-dead process.
      }
      const forceKillTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Ignore already-exited process.
          }
        }
      }, 500);
      forceKillTimer.unref?.();
    }
  }

  async deactivate(reason: StagePluginDeactivateReason): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#releaseAllHeldKeys();
    const proc = this.#proc;
    if (!proc) return;
    try {
      await this.#call("deactivate", { reason }, STDIO_DEACTIVATE_TIMEOUT_MS);
    } catch {
      // Proceed to cleanup if child does not respond in time.
    } finally {
      this.#rl?.close();
      this.#rl = undefined;
      this.#failAllPending(new Error("stdio_plugin_deactivated"));
      StdioStagePluginInstance.#terminateChildProcess(proc);
      this.#proc = undefined;
    }
  }

  async #releaseAllHeldKeys(): Promise<void> {
    if (this.#heldDownKeys.size === 0 || !this.#env) {
      this.#heldDownKeys.clear();
      return;
    }
    const pid = this.#target?.pid;
    const events = [...this.#heldDownKeys.values()].map((h) => ({
      kind: "key" as const,
      action: "up" as const,
      key: h.key,
      ...(h.modifiers ? { modifiers: [...h.modifiers] } : {}),
      ...(pid !== undefined ? { targetPid: pid } : {}),
    }));
    this.#heldDownKeys.clear();
    await this.#env.helper.sendInput({ events }).catch(() => {});
  }

  #call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const proc = this.#proc;
    if (!proc || proc.stdin.destroyed) {
      return Promise.reject(new Error("stdio_plugin_unavailable"));
    }
    const id = this.#nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`stdio_plugin_timeout:${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #writeReply(id: unknown, payload: Record<string, unknown>): void {
    if (typeof id !== "number" && typeof id !== "string") return;
    const proc = this.#proc;
    if (!proc || proc.stdin.destroyed) return;
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
    } catch {
      // Ignore closed pipe.
    }
  }

  #handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && typeof msg.method !== "string") {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(String(msg.error)));
      } else {
        const res =
          msg.result && typeof msg.result === "object"
            ? (msg.result as Record<string, unknown>)
            : msg;
        pending.resolve(res);
      }
      return;
    }

    if (this.#closed) return;

    if (msg.method === "state.patch") {
      const rawPatch =
        msg.params && typeof msg.params === "object"
          ? (msg.params as Record<string, unknown>).patch
          : msg.patch;
      const parsed = StateRecordSchema.safeParse(rawPatch);
      if (parsed.success) {
        const paramsObj =
          msg.params && typeof msg.params === "object"
            ? (msg.params as Record<string, unknown>)
            : msg;
        const notice =
          typeof paramsObj.notice === "string"
            ? paramsObj.notice.slice(0, 256)
            : typeof msg.notice === "string"
              ? msg.notice.slice(0, 256)
              : undefined;
        const noticeEn =
          typeof paramsObj.noticeEn === "string"
            ? paramsObj.noticeEn.slice(0, 256)
            : typeof msg.noticeEn === "string"
              ? msg.noticeEn.slice(0, 256)
              : undefined;
        this.#callbacks?.onStatePatched(
          parsed.data as Record<string, StagePluginValue>,
          notice,
          noticeEn,
        );
      }
      return;
    }

    if (msg.method === "surface.updated") {
      const paramsObj =
        msg.params && typeof msg.params === "object"
          ? (msg.params as Record<string, unknown>)
          : msg;
      const surfaceParsed = StagePluginSurfaceSchema.safeParse(
        paramsObj.surface ?? msg.surface,
      );
      const stateParsed = StateRecordSchema.safeParse(
        paramsObj.state ?? msg.state ?? {},
      );
      if (surfaceParsed.success) {
        this.#callbacks?.onSurfaceUpdated(
          surfaceParsed.data,
          stateParsed.success ? stateParsed.data : {},
        );
      }
      return;
    }

    if (typeof msg.method === "string" && msg.method.startsWith("host.")) {
      void this.#handleReverseHostCall(msg);
    }
  }

  async #handleReverseHostCall(msg: Record<string, unknown>): Promise<void> {
    const reqId = msg.id;
    if (!this.#env || this.#closed) {
      this.#writeReply(reqId, { error: "host_unavailable" });
      return;
    }
    const pid = this.#target?.pid;
    const rawParams =
      msg.params && typeof msg.params === "object"
        ? (msg.params as Record<string, unknown>)
        : {};

    try {
      if (msg.method === "host.send_keys") {
        const parsed = HostSendKeysParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          this.#writeReply(reqId, { error: "invalid_params" });
          return;
        }
        const action = parsed.data.action ?? "press";
        const mods = resolveDeclarativeModifiers(
          parsed.data.modifiers as readonly DeclarativeModifier[] | undefined,
          this.#env.platform,
        );
        const count = action === "press" ? (parsed.data.repeat ?? 1) : 1;
        if (action === "down") {
          this.#heldDownKeys.set(parsed.data.key, {
            key: parsed.data.key,
            ...(mods ? { modifiers: mods } : {}),
          });
        } else if (action === "up") {
          this.#heldDownKeys.delete(parsed.data.key);
        }
        await this.#env.helper.sendInput({
          events: Array.from({ length: count }, () => ({
            kind: "key" as const,
            action,
            key: parsed.data.key,
            ...(mods ? { modifiers: mods } : {}),
            ...(pid !== undefined ? { targetPid: pid } : {}),
          })),
        });
        this.#writeReply(reqId, { result: { ok: true } });
        return;
      }

      if (msg.method === "host.text_commit") {
        const parsed = HostTextCommitParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          this.#writeReply(reqId, { error: "invalid_params" });
          return;
        }
        await this.#env.helper.stageTextCommit?.({ text: parsed.data.text });
        this.#writeReply(reqId, { result: { ok: true } });
        return;
      }

      if (msg.method === "host.menu_invoke") {
        const parsed = HostMenuInvokeParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          this.#writeReply(reqId, { error: "invalid_params" });
          return;
        }
        await this.#env.helper.stageMenuInvoke?.({
          ...(pid !== undefined ? { pid } : {}),
          menuPath: parsed.data.menuPath,
        });
        this.#writeReply(reqId, { result: { ok: true } });
        return;
      }

      if (msg.method === "host.clipboard_write_files") {
        const parsed = HostClipboardWriteFilesParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          this.#writeReply(reqId, { error: "invalid_params" });
          return;
        }
        await this.#env.helper.clipboard({
          action: "write_files",
          paths: parsed.data.paths,
        });
        this.#writeReply(reqId, { result: { ok: true } });
        return;
      }

      if (msg.method === "host.relaunch_target") {
        const ok = (await this.#env.requestGracefulAppRelaunch?.()) ?? false;
        this.#writeReply(reqId, { result: { ok } });
        return;
      }

      this.#writeReply(reqId, { error: "unknown_host_method" });
    } catch (err) {
      this.#writeReply(reqId, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  #failAllPending(err: Error): void {
    for (const [id, entry] of this.#pending.entries()) {
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(err);
    }
  }
}
