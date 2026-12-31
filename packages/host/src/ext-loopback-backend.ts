/**
 * ADR-0131 EXT-AGENT-04: Public Loopback Backend (`ext.<slug>`) for single-process
 * interactive TUI / Desktop third-party agents connecting to `~/.orbis/loopback.json`.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  RUNTIME_CLOSE_CAPABILITY,
  RUNTIME_VIEW_CLOSE_CAPABILITY,
  SessionCatalogEntrySchema,
  makeExtAgentKind,
  type AgentSessionSummary,
  type CustomAgentDescriptor,
  type ExtAgentKind,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type SessionConfigurationCatalog,
} from "@orbis/protocol";
import type { ToolContentReader } from "@orbis/runtime-bridge";
import { z } from "zod";
import type {
  AgentActivateContext,
  AgentActivateTarget,
  AgentBackend,
  BackendActivation,
  CommandDispatch,
} from "./agent-backend.js";
import { agentInvocation, stopAgentProcess } from "./agent-command.js";
import { toCustomAgentDescriptor, type CustomAgentRegistration } from "./custom-agent-registry.js";
import { localHostname } from "./sessions.js";
import { ActivationError } from "./spawner.js";
import { normalizeWorkspaceCwd } from "./workspace-path.js";

const execFileAsync = promisify(execFile);
const CatalogOutputSchema = z.array(SessionCatalogEntrySchema).max(2_000);

function sanitizeTransportEnv(rawEnv: Record<string, string> | undefined): Record<string, string> {
  if (!rawEnv) return {};
  return Object.fromEntries(
    Object.entries(rawEnv).filter(([key]) => !key.toUpperCase().startsWith("ORBIS_")),
  );
}

function buildLoopbackChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  transportEnv: Record<string, string> | undefined,
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...sanitizeTransportEnv(transportEnv),
  };
  if (process.platform === "win32") {
    const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
    for (const key of Object.keys(merged)) {
      if (overrideUpper.has(key.toUpperCase())) {
        delete merged[key];
      }
    }
  }
  return Object.assign(merged, overrides);
}

export interface ExtLoopbackBackendOptions {
  readonly registration: CustomAgentRegistration;
  readonly descriptorPath: () => string | undefined;
  readonly toolContents?: ToolContentReader;
  readonly sendCommand: (runtimeId: string, commandId: string, command: RuntimeCommand) => boolean;
  readonly publishEvent?: (runtimeId: string, event: RuntimeEvent) => void;
  readonly onViewDetached?: (runtime: RuntimeMetadata, reason: string) => void;
  readonly onViewAttached?: (runtime: RuntimeMetadata) => void;
  readonly allLoopbackRuntimes: () => readonly RuntimeMetadata[];
  readonly log?: (line: string) => void;
}

export class ExtLoopbackBackend implements AgentBackend {
  readonly kind: ExtAgentKind;
  readonly slug: string;
  readonly archivedCatalogSupported = false;

  readonly #options: ExtLoopbackBackendOptions;
  readonly #descriptor: CustomAgentDescriptor;
  readonly #shortToLongNativeId = new Map<string, string>();
  readonly #detachedRuntimeIds = new Set<string>();

  constructor(options: ExtLoopbackBackendOptions) {
    this.#options = options;
    this.slug = options.registration.slug;
    this.kind = makeExtAgentKind(this.slug);
    this.#descriptor = toCustomAgentDescriptor(options.registration);
  }

  get descriptor(): CustomAgentDescriptor {
    return this.#descriptor;
  }

  get registration(): CustomAgentRegistration {
    return this.#options.registration;
  }

  canLaunch(): boolean {
    const transport = this.#options.registration.transport;
    return transport.mode === "loopback" && Boolean(transport.launchCommand);
  }

  canCloseSessions(): boolean {
    return !this.#descriptor.viewOnlyClose && this.#liveLoopbackRuntimes().length > 0;
  }

  get toolContents(): ToolContentReader | undefined {
    return this.#options.toolContents;
  }

  isReady(): boolean {
    const transport = this.#options.registration.transport;
    if (transport.mode !== "loopback") return false;
    return Boolean(transport.launchCommand) || this.#liveLoopbackRuntimes().length > 0;
  }

  isDetachedView(runtimeId: string): boolean {
    return this.#detachedRuntimeIds.has(runtimeId);
  }

  clearDetachedView(runtimeId: string): void {
    this.#detachedRuntimeIds.delete(runtimeId);
  }

  #liveLoopbackRuntimes(): RuntimeMetadata[] {
    return this.#options.allLoopbackRuntimes().filter((runtime) => this.ownsRuntime(runtime.runtimeId));
  }

  ownsRuntime(runtimeId: string): boolean {
    const prefix = `${this.kind}:`;
    return runtimeId.startsWith(prefix) && runtimeId.length > prefix.length;
  }

  /**
   * Normalize capabilities advertised by an external Loopback `ExtAgentBridge` so the Host's
   * `CustomAgentRegistry.viewOnlyClose` policy is always the single source of truth.
   */
  normalizeRuntimeEvent<T extends RuntimeEvent>(event: T): T {
    if (event.type !== "runtime.capabilities") return event;
    const expectedCap = this.#descriptor.viewOnlyClose
      ? RUNTIME_VIEW_CLOSE_CAPABILITY
      : RUNTIME_CLOSE_CAPABILITY;
    const expectedDesc = this.#descriptor.viewOnlyClose ? "退出手机视图" : "关闭会话";
    let closeGen: string | undefined;
    const otherCommands: RuntimeSlashCommand[] = [];
    for (const cmd of event.capabilities.commands) {
      if (
        cmd.source === "builtin" &&
        (cmd.name === RUNTIME_CLOSE_CAPABILITY || cmd.name === RUNTIME_VIEW_CLOSE_CAPABILITY)
      ) {
        closeGen ??= cmd.closeGeneration;
      } else {
        otherCommands.push(cmd);
      }
    }
    const normalizedClose: RuntimeSlashCommand = {
      name: expectedCap,
      description: expectedDesc,
      source: "builtin",
      ...(closeGen ? { closeGeneration: closeGen } : {}),
    };
    return {
      ...event,
      capabilities: {
        ...event.capabilities,
        commands: [normalizedClose, ...otherCommands],
      },
    } as T;
  }

  #publicIdForNative(nativeId: string): string {
    const direct = `${this.kind}:${nativeId}`;
    if (direct.length <= 128 && !nativeId.startsWith("h~")) {
      return direct;
    }
    const shortToken = `h~${createHash("sha256").update(nativeId).digest("hex").slice(0, 48)}`;
    this.#shortToLongNativeId.delete(shortToken);
    this.#shortToLongNativeId.set(shortToken, nativeId);
    while (this.#shortToLongNativeId.size > 2_048) {
      const oldest = this.#shortToLongNativeId.keys().next().value;
      if (!oldest) break;
      this.#shortToLongNativeId.delete(oldest);
    }
    return `${this.kind}:${shortToken}`;
  }

  #nativeIdFromPublic(publicId: string): string | undefined {
    const prefix = `${this.kind}:`;
    if (!publicId.startsWith(prefix)) return undefined;
    const tail = publicId.slice(prefix.length).trim();
    if (!tail) return undefined;
    if (tail.startsWith("h~")) {
      return this.#shortToLongNativeId.get(tail) ?? tail;
    }
    return tail;
  }

  directoryEntries(): RuntimeMetadata[] {
    return this.#liveLoopbackRuntimes().filter(
      (runtime) => !this.#detachedRuntimeIds.has(runtime.runtimeId),
    );
  }

  async readSessionEntry(): Promise<RemoteSessionEntry | undefined> {
    return undefined;
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    return { binding: `${this.kind}:${cwd}`, defaults: {}, models: [], permissions: [] };
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    if (archived) return [];
    const transport = this.#options.registration.transport;
    const rows = new Map<string, AgentSessionSummary>();

    if (transport.mode === "loopback" && transport.listCommand) {
      try {
        const listEnv = buildLoopbackChildEnv(process.env, transport.env, {
          ORBIS_EXT_SLUG: this.slug,
        });
        const inv = agentInvocation(
          { command: transport.listCommand, prefixArgs: [] },
          transport.listArgs,
          listEnv,
        );
        const { stdout } = await execFileAsync(inv.command, inv.args, {
          env: listEnv,
          timeout: 10_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
        const parsed = CatalogOutputSchema.parse(JSON.parse(stdout));
        for (const item of parsed) {
          const nativePart = item.sessionId.startsWith(`${this.kind}:`)
            ? item.sessionId.slice(this.kind.length + 1).trim()
            : item.sessionId.trim();
          if (!nativePart || nativePart.length > 512) continue;
          const publicSessionId = this.#publicIdForNative(nativePart);
          rows.set(publicSessionId, {
            ...item,
            sessionId: publicSessionId,
            agentKind: this.kind,
            hostname: localHostname(),
          });
        }
      } catch (err) {
        this.#options.log?.(
          `${this.kind} 离线目录读取失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    for (const live of this.#liveLoopbackRuntimes()) {
      const sessionId =
        live.sessionId && this.ownsRuntime(live.sessionId) ? live.sessionId : live.runtimeId;
      if (!rows.has(sessionId)) {
        rows.set(sessionId, {
          sessionId,
          agentKind: this.kind,
          hostname: live.hostname ?? localHostname(),
          cwd: live.cwd,
          ...(live.sessionName ? { name: live.sessionName } : { name: live.name }),
          createdAt: Date.now(),
          modifiedAt: Date.now(),
          messageCount: 0,
        });
      }
    }
    return [...rows.values()].sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  async setArchived(): Promise<void> {
    throw new ActivationError("agent_unsupported", `${this.#descriptor.title} 不支持归档`);
  }

  async activate(
    target: AgentActivateTarget,
    context?: AgentActivateContext,
  ): Promise<BackendActivation> {
    const transport = this.#options.registration.transport;
    if (transport.mode !== "loopback") {
      throw new ActivationError("agent_unsupported", "扩展传输类型不匹配");
    }

    let resumeNativeId: string | undefined;
    if (target.type === "resume") {
      if (target.sessionId.length > 128 || !this.ownsRuntime(target.sessionId)) {
        throw new ActivationError("session_not_found", "不属于此扩展 Agent 的会话");
      }
      resumeNativeId = this.#nativeIdFromPublic(target.sessionId);
      if (!resumeNativeId) {
        throw new ActivationError("session_not_found", "不属于此扩展 Agent 的会话");
      }
      const alreadyOnline = this.#liveLoopbackRuntimes().find(
        (item) => item.sessionId === target.sessionId || item.runtimeId === target.sessionId,
      );
      if (alreadyOnline) {
        if (this.#detachedRuntimeIds.delete(alreadyOnline.runtimeId)) {
          this.#options.onViewAttached?.(alreadyOnline);
        }
        return { sessionId: alreadyOnline.runtimeId, spawnMode: "headless" };
      }
    }

    if (!transport.launchCommand) {
      throw new ActivationError(
        "agent_unsupported",
        `${this.#descriptor.title} 仅支持从本机终端主动启动接入`,
      );
    }

    const descriptorPath = this.#options.descriptorPath();
    if (!descriptorPath) {
      throw new ActivationError("spawn_failed", "Host Loopback 尚未启动");
    }

    const expectedNativeId = target.type === "resume" ? resumeNativeId! : randomUUID();
    const expectedPublicId = this.#publicIdForNative(expectedNativeId);
    let cwd: string;
    if (target.type === "new") {
      if (!isAbsolute(target.cwd)) {
        throw new ActivationError("cwd_missing", "工作目录必须是绝对路径");
      }
      cwd = normalizeWorkspaceCwd(target.cwd);
    } else {
      const catalogEntry = (await this.catalog()).find(
        (item) => item.sessionId === expectedPublicId || item.sessionId === target.sessionId,
      );
      if (!catalogEntry?.cwd || !isAbsolute(catalogEntry.cwd)) {
        throw new ActivationError("cwd_missing", "无法确定该历史会话的原工作目录，无法离线恢复");
      }
      cwd = normalizeWorkspaceCwd(catalogEntry.cwd);
    }
    const launchId = context?.launchId ?? randomUUID();

    const launchEnv = buildLoopbackChildEnv(process.env, transport.env, {
      ORBIS_LOOPBACK_FILE: descriptorPath,
      ORBIS_EXT_SLUG: this.slug,
      ORBIS_LAUNCH_ID: launchId,
      ORBIS_SESSION_ID: expectedNativeId,
      ORBIS_SPAWN_MODE: context?.spawnMode ?? "auto",
    });
    const inv = agentInvocation(
      { command: transport.launchCommand, prefixArgs: [] },
      transport.launchArgs,
      launchEnv,
    );
    context?.requireCurrent?.();
    const child = spawn(inv.command, inv.args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: "ignore",
      windowsHide: context?.spawnMode === "headless",
      ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: launchEnv,
    });
    let spawnErr: Error | undefined;
    let childExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.on("error", (err) => {
      spawnErr = err instanceof Error ? err : new Error(String(err));
    });
    child.once("exit", (code, signal) => {
      childExit = { code, signal };
    });
    child.unref();

    const deadline = Date.now() + 15_000;
    try {
      while (Date.now() < deadline) {
        context?.requireCurrent?.();
        const matched = this.directoryEntries().find(
          (item) => item.runtimeId === expectedPublicId || item.sessionId === expectedPublicId,
        );
        if (matched) {
          const activation: BackendActivation = {
            sessionId: matched.sessionId ?? matched.runtimeId,
            spawnMode: context?.spawnMode === "tui" ? "tui" : "headless",
            ...(child.pid ? { pid: child.pid } : {}),
          };
          await context?.onCreated?.(activation);
          return activation;
        }
        if (spawnErr) {
          throw new ActivationError(
            "spawn_failed",
            `${this.#descriptor.title} 启动失败：${spawnErr.message}`,
          );
        }
        if (childExit && (childExit.code !== 0 || childExit.signal !== null)) {
          await delay(50);
          const lateMatch = this.directoryEntries().find(
            (item) => item.runtimeId === expectedPublicId || item.sessionId === expectedPublicId,
          );
          if (lateMatch) {
            const activation: BackendActivation = {
              sessionId: lateMatch.sessionId ?? lateMatch.runtimeId,
              spawnMode: context?.spawnMode === "tui" ? "tui" : "headless",
              ...(child.pid ? { pid: child.pid } : {}),
            };
            await context?.onCreated?.(activation);
            return activation;
          }
          throw new ActivationError(
            "spawn_failed",
            `${this.#descriptor.title} 启动后异常退出 (${childExit.code ?? childExit.signal})`,
          );
        }
        await delay(50);
      }
    } catch (err) {
      await stopAgentProcess(child).catch(() => {});
      throw err;
    }
    await stopAgentProcess(child).catch(() => {});
    throw new ActivationError(
      "spawn_failed",
      `${this.#descriptor.title} 启动后未在规定时间内连入 Loopback`,
    );
  }

  async closeSessionFromResources(runtimeId: string): Promise<boolean> {
    if (this.#descriptor.viewOnlyClose || !this.canCloseSessions()) return false;
    const live = this.#liveLoopbackRuntimes().find((r) => r.runtimeId === runtimeId);
    if (!live) return false;
    return this.#options.sendCommand(runtimeId, randomUUID(), {
      type: "session.close",
      sessionId: live.sessionId ?? live.runtimeId,
      confirmed: true,
    });
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.ownsRuntime(runtimeId)) return "offline";
    if (
      this.#descriptor.viewOnlyClose &&
      (command.type === "session.close" ||
        (command.type === "slash.execute" &&
          (command.name === RUNTIME_VIEW_CLOSE_CAPABILITY ||
            command.name === RUNTIME_CLOSE_CAPABILITY ||
            command.name === "quit")))
    ) {
      const live = this.directoryEntries().find((r) => r.runtimeId === runtimeId);
      if (!live) {
        return "offline";
      }
      if (
        command.type === "session.close" &&
        command.sessionId !== (live.sessionId ?? live.runtimeId)
      ) {
        this.#options.publishEvent?.(runtimeId, {
          type: "command.result",
          commandId,
          ok: false,
          status: "failure",
          error: "session_mismatch",
        });
        return "handled";
      }
      this.#detachedRuntimeIds.add(runtimeId);
      this.#options.publishEvent?.(runtimeId, {
        type: "command.result",
        commandId,
        ok: true,
        status: "success",
      });
      this.#options.onViewDetached?.(live, "已退出手机视图");
      return "handled";
    }
    if (this.#detachedRuntimeIds.has(runtimeId)) return "offline";
    return this.#options.sendCommand(runtimeId, commandId, command) ? "handled" : "offline";
  }
}
