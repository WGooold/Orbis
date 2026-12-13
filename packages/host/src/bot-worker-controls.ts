import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeSlashCommandArgumentSchema, type AgentCapabilityItem, type AgentKind, type RuntimeCommand,
  type RuntimeEvent, type RuntimeMetadata, type SessionConfigurationCatalog } from "@orbis/protocol";
import { validCodexWorkerPermissions } from "./codex-permissions.js";
import { isCodexKind } from "./codex-history-catalog.js";
import { resolveWorkerChoice, type WorkerSelection } from "./bot-worker-selection.js";

export type PermissionChoice = { settingId: string; value: string };
export type WorkerSettings = WorkerSelection & { itemId: string; permission?: PermissionChoice; timing?: "normal" | "immediate" };
export type WorkerTarget = {
  runtimeId: string; sessionId: string; agentKind: AgentKind; cwd: string; watched: boolean;
  requireCurrent: () => void;
};
export type WorkerPort = {
  read(): { live: RuntimeMetadata; menu?: Record<string, AgentCapabilityItem> | undefined };
  send(id: string, command: RuntimeCommand): boolean;
  catalog?: () => Promise<SessionConfigurationCatalog>;
};
export type WorkerControlResult = {
  ok: boolean;
  status: "current" | "confirmed" | "next_turn" | "needs_interrupt" | "needs_confirmation" | "idle_required" |
    "unsupported" | "failed" | "unconfirmed" | "timing_unconfirmed" | "partial";
  error?: string;
  interrupted?: boolean;
  confirmationKey?: string;
  state?: ReturnType<typeof settingsView>;
  applied?: WorkerSelection;
  agyBinding?: { generation: string; revision: number };
};

/** Native session selection, not evidence of the model actually executing a turn. */
export function workerLiveSelection(kind: AgentKind, runtime: RuntimeMetadata): WorkerSelection {
  const model = runtime.modelSelection?.model ?? (kind === "pi" && runtime.model
    ? `${runtime.model.provider}/${runtime.model.id}` : runtime.model?.id);
  const thinking = runtime.modelSelection?.thinking ?? runtime.thinkingLevel;
  return { ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
}

// This is the original Host menu (before mobile option paging), not a catalog of guessed backend defaults.
function settingsView(kind: AgentKind, { live, menu }: ReturnType<WorkerPort["read"]>) {
  const options = (name: string) => {
    const command = menu?.[name];
    if (command?.source !== "builtin" || command.name !== name) return [];
    const arg = RuntimeSlashCommandArgumentSchema.safeParse(command.argument);
    return arg.success ? arg.data.options?.map(({ value, label }) => ({ value, label })) ?? [] : [];
  };
  const active = live.status !== "idle" || !!live.currentTurnConfiguration;
  const thinkingName = kind === "claude" ? "effort" : "thinking";
  const models = options("model"), thinking = options(thinkingName);
  const selection = kind === "agy" || kind === "hermes" ? "idle_required" : "next_turn";
  const permissions = live.permissionManagement;
  const writable = permissions?.settings.some(s => !s.disabledReason && s.options.length);
  const unavailable = menu ? "unsupported" : "unknown";
  return { agentKind: kind, sessionId: live.sessionId, status: live.status, active,
    selected: workerLiveSelection(kind, live), currentTurn: live.currentTurnConfiguration ?? null,
    permissions: permissions ?? null, nativePermissions: live.permissions ?? null,
    models, thinking, thinkingName, menuReady: menu !== undefined,
    whileRunning: { permission: !writable ? (permissions ? "disabled" : "unavailable") : kind === "agy" ? "new_requests_only" : isCodexKind(kind) ? "next_turn" : "native_boundary",
      model: models.length ? selection : unavailable, thinking: thinking.length ? selection : unavailable } };
}

class Unconfirmed extends Error {}
const unsupported = (error: string): WorkerControlResult => ({ ok: false, status: "unsupported", error });

/** One writer per runtime across Bots. An accepted dispatch, a pending receipt, and a matching value
 * in isolation are all insufficient. Never route these commands through user_message or /quit. */
export class WorkerControlLane {
  readonly #pending = new Map<string, { id: string; stop: boolean; finish: (error?: Error) => void }>();
  readonly #generation = new Map<string, string>();
  readonly #busy = new Set<string>();

  close() {
    for (const id of this.#generation.keys()) this.invalidate(id);
  }

  invalidate(runtimeId: string) {
    this.#generation.delete(runtimeId);
    this.#pending.get(runtimeId)?.finish(new Unconfirmed("会话连接、回合或设置已变化，请重新查询"));
  }

  observe(runtimeId: string, event: RuntimeEvent) {
    if (event.type !== "command.result" && event.type !== "runtime.error") return;
    const request = this.#pending.get(runtimeId);
    if (!request || request.id !== event.commandId) return;
    if (event.type === "runtime.error") request.finish(new Unconfirmed(event.message));
    else if (event.status === "pending") return;
    else if (request.stop && event.ok && !event.status) request.finish(new Unconfirmed("未收到停止终态"));
    else if (event.ok && (!event.status || event.status === "success")) request.finish();
    else request.finish(event.status === "unconfirmed" ? new Unconfirmed(event.error ?? "原生结果未确认")
      : new Error(event.error ?? event.status ?? "原生命令失败"));
  }

  #command(runtimeId: string, send: WorkerPort["send"], command: RuntimeCommand) {
    return new Promise<void>((resolve, reject) => {
      const id = `bot:settings:${randomUUID()}`;
      const timer = setTimeout(() => finish(new Unconfirmed("原生回执超时，请查询；不要自动重试")), 20_000);
      const finish = (error?: Error) => {
        if (this.#pending.get(runtimeId)?.id !== id) return;
        clearTimeout(timer);
        this.#pending.delete(runtimeId);
        if (error) reject(error); else resolve();
      };
      this.#pending.set(runtimeId, { id, stop: command.type === "stop", finish });
      try {
        if (!send(id, command)) finish(new Error("原生后端未接受命令"));
      } catch (error) { finish(new Unconfirmed(String(error))); }
    });
  }

  async run(target: WorkerTarget, request: WorkerSettings, port: WorkerPort, authorization?: string): Promise<WorkerControlResult> {
    const { runtimeId, agentKind: kind } = target;
    const { permission, model, thinking } = request;
    const write = !!permission || model !== undefined || thinking !== undefined;
    if (write && this.#busy.has(runtimeId)) return { ok: false, status: "failed", error: "会话配置正在更新" };
    if (write) this.#busy.add(runtimeId);
    const generation = this.#generation.get(runtimeId) ?? randomUUID();
    this.#generation.set(runtimeId, generation);
    const read = () => {
      target.requireCurrent();
      if (this.#generation.get(runtimeId) !== generation) throw new Unconfirmed("会话已掉线或切换");
      const snapshot = port.read();
      if (snapshot.live.sessionId !== target.sessionId || snapshot.live.runtimeId !== runtimeId) throw new Unconfirmed("会话身份已变化");
      return settingsView(kind, snapshot);
    };
    const confirm = async (matches: (v: ReturnType<typeof read>) => boolean) => {
      for (let i = 0; i < 41; i++) {
        const current = read();
        if (matches(current)) return current;
        await delay(50);
      }
      throw new Unconfirmed("回执已收到，但原生回读不匹配；请重新查询");
    };
    let interrupted = false;
    const applied: WorkerSelection = {};
    try {
      let state = read();
      if (!write) return { ok: true, status: "current", state };
      if (permission && (model !== undefined || thinking !== undefined)) return unsupported("权限与模型配置请分开提交");
      const setting = state.permissions?.settings.find(s => s.id === permission?.settingId);
      if (permission && (!setting || setting.disabledReason || setting.options.filter(o => o.value === permission.value).length !== 1)) {
        return { ...unsupported(setting?.disabledReason ?? "会话没有该可写权限选项"), state };
      }
      if (!permission && !state.menuReady) return { ok: false, status: "unconfirmed", error: "原生菜单尚未就绪", state };
      if (!permission && ((model && !state.models.length) || (!model && thinking && !state.thinking.length))) {
        return { ...unsupported("会话没有可核实的原生选项"), state };
      }
      const hot = permission && kind === "agy";
      if (permission && isCodexKind(kind) && !validCodexWorkerPermissions({ [permission.settingId]: permission.value }, false)) {
        return { ...unsupported("Bot 不允许此 Codex 权限选项"), state };
      }
      if (state.active && !permission && ((model && state.whileRunning.model === "idle_required") ||
          (thinking && state.whileRunning.thinking === "idle_required"))) {
        return { ok: false, status: "idle_required", error: "原生配置需等会话空闲", state };
      }
      const interrupt = !!permission && state.active && !hot && request.timing === "immediate";
      if (interrupt && target.watched) return { ...unsupported("已跟踪的普通会话不能由 Bot 停止"), state };
      if (state.active && !hot && request.timing === "immediate" && (!interrupt || !isCodexKind(kind) || !state.currentTurn?.turnId)) {
        return { ok: false, status: "needs_interrupt", error: "无法安全热改或确认可中断的目标回合；未执行", state };
      }
      if (permission) {
        const key = JSON.stringify([generation, runtimeId, target.sessionId, target.cwd, kind, request.itemId, permission.settingId,
          permission.value, interrupt, state.currentTurn?.turnId, state.permissions?.settings.map(s => [s.id, s.currentValue])]);
        if (authorization !== key) return { ok: false, status: interrupt ? "needs_interrupt" : "needs_confirmation", confirmationKey: key, state };
        if (interrupt) {
          await this.#command(runtimeId, port.send, { type: "stop" });
          interrupted = true;
          state = await confirm(v => {
            if (v.currentTurn?.turnId && v.currentTurn.turnId !== state.currentTurn?.turnId) throw new Error("会话已切换回合，未修改");
            return !v.active;
          });
          const next = state.permissions?.settings.find(s => s.id === permission.settingId);
          if (!next || next.disabledReason || next.currentValue !== setting?.currentValue || !next.options.some(o => o.value === permission.value)) {
            throw new Error("停止后权限状态已变化，未修改");
          }
        }
        const nextTurn = state.active && !hot;
        if (interrupted && read().active) throw new Error("已开始新回合，未修改");
        await this.#command(runtimeId, port.send, { type: "permissions.update", settingId: permission.settingId, value: permission.value });
        state = await confirm(v => v.permissions?.settings.some(s => s.id === permission.settingId && s.currentValue === permission.value) === true);
        // A DSH permission projection proves the saved preset, not which in-flight tool uses it.
        if (nextTurn && !isCodexKind(kind)) return { ok: false, status: "timing_unconfirmed", state,
          error: "原生会话已确认权限设置，但当前轮工具使用新权限的时点不可核实；不要重试" };
        return { ok: true, status: nextTurn ? "next_turn" : "confirmed", state, interrupted };
      }

      const nextTurn = state.active;
      let requestedThinking = thinking;
      let expectedThinking: string | undefined;
      const select = (field: keyof WorkerSelection, value: string, choices: typeof state.models) => {
        if (field === "thinking" && value === "highest") return resolveWorkerChoice(field, value, choices);
        const exact = choices.filter(c => c.value === value || c.label === value);
        if (exact.length !== 1 || !exact[0]?.value) throw new Error(`${field} 需要唯一的原生值或完整名称`);
        return exact[0].value;
      };
      if (model !== undefined) {
        const value = select("model", model, state.models);
        if (value !== state.selected.model) {
          const prior = state.selected;
          // A model change can reset effort (e.g. Codex). Preflight known incompatibilities;
          // the live post-switch menu remains authoritative, including for ACP-only sessions.
          if (port.catalog && (thinking !== undefined || prior.thinking !== undefined)) {
            const catalog = await port.catalog();
            const row = catalog.models.find(m => m.value === value);
            if (row) {
              if (thinking !== undefined) expectedThinking = select("thinking", thinking, row.thinking);
              else if (!row.thinking.some(c => c.value === prior.thinking)) throw new Error("新模型无法保留当前思考档，请明确指定兼容档位");
            }
            state = read();
            if (state.selected.model !== prior.model || state.selected.thinking !== prior.thinking || select("model", model, state.models) !== value || state.active !== nextTurn) {
              throw new Error("会话或模型目录已变化，请重新查询");
            }
          }
          await this.#command(runtimeId, port.send, { type: "slash.execute", name: "model", args: value });
          state = await confirm(v => v.selected.model === value);
          applied.model = value;
          if (thinking === undefined && prior.thinking !== undefined && state.selected.thinking !== prior.thinking) {
            if (!state.thinking.some(c => c.value === prior.thinking)) throw new Error("原生模型切换改变了思考档，未选择替代值，请核对");
            requestedThinking = prior.thinking;
          }
        }
      }
      if (requestedThinking !== undefined) {
        state = read();
        if (applied.model && state.selected.model !== applied.model) throw new Error("模型已变化，未修改思考档");
        const value = select("thinking", requestedThinking, state.thinking);
        if (expectedThinking !== undefined && value !== expectedThinking) throw new Error("切换后原生思考档目录不一致，未写入");
        const expected = state.selected.model;
        if (state.selected.thinking !== value) {
          await this.#command(runtimeId, port.send, { type: "slash.execute", name: state.thinkingName, args: value });
          state = await confirm(v => v.selected.model === expected && v.selected.thinking === value);
        }
        applied.thinking = value;
      }
      return { ok: true, status: nextTurn ? "next_turn" : "confirmed", state, applied };
    } catch (error) {
      const status = interrupted || applied.model ? "partial" : error instanceof Unconfirmed ? "unconfirmed" : "failed";
      const failure = { ok: false, status, error: error instanceof Error ? error.message : String(error), interrupted, applied } as const;
      try { return { ...failure, state: read() }; } catch { return failure; }
    } finally { if (write) this.#busy.delete(runtimeId); }
  }
}
