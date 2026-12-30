import type { WorkerSelection, WorkerBinding } from "./bot-worker-selection.js";
/**
 * Host 的 agent 后端统一端口（spec §7.4 的适配器收口）。
 *
 * **目标形态以 Pi 为准**：Pi 会话对手机暴露的每个能力（目录、激活、命令、事件流）
 * 就是这份接口的形状——它不是新发明，`runtime-bridge` 的 `RuntimePort` 本来就是
 * Pi 侧的事实契约。其它 agent（目前是 Codex）各自实现同一个接口，Host 的分派
 * 逻辑只面向接口，不再为单个后端写 `if (codex)` 特判。
 *
 * 归属与顺序约定：
 * - 会话 id 空间互不相交（Pi 自增 id vs Codex UUID，§7.5），resume 按 backends
 *   数组顺序（Pi → Codex）逐个尝试；`ActivationError("session_not_found")` 表示
 *   「不归我管」，交给下一个后端，全部不认领才是真的找不到。
 * - 命令路由按 runtimeId 归属（`ownsRuntime`）一次命中：认领了却不认识命令回
 *   `unsupported_command`，不认领任何后端才回 `runtime_offline`（§8：手机据此
 *   区分「该重拉进程」和「这个后端做不到」）。
 */
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { AgentKind, AgentSessionSummary, RemoteSessionEntry, RuntimeCommand, RuntimeEvent, RuntimeMetadata, SpawnMode, SessionConfigurationCatalog, SessionConfigurationValues, SessionSourceEpoch } from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";

import { ActivationError, type SessionSpawner } from "./spawner.js";
import { readFileExchange } from "./bot-session-exchange.js";
import { matchesTranscriptRow, parseTranscriptRow, readBotJsonl, transcriptMessage, type NativeTranscript } from "./bot-transcript.js";
import { sameWorkspaceCwd } from "./workspace-path.js";
import { ClaudeTranscriptProjection, claudeConfigDir } from "./claude-transcript.js";
import { defaultPiSessionsRoot, listPiSessions, localHostname, readPiSessionEntry } from "./sessions.js";
import { piArchiveRoot, SessionArchiveError, setPiSessionArchived } from "./session-archive.js";
import type { ClaudeArchiveStore, ClaudeSessionCatalog } from "./claude-catalog.js";
import type { ClaudeDesktopLocalLauncher } from "./claude-desktop-local.js";
import type { ClaudeHookBridge } from "./claude-hook-bridge.js";
import type { ClaudeLauncher } from "./claude-launcher.js";
import { ClaudeStartupBlocked } from "./claude-startup.js";
import { CLAUDE_MIN_VERSION } from "./claude-version.js";
import type { ClaudeModsBridge } from "./claude-mods-bridge.js";

export type AgentActivateTarget =
  | { type: "new"; cwd: string }
  | { type: "resume"; sessionId: string };

export type BackendActivation = {
  workerBinding?: WorkerBinding;
  /** Actual native restriction observed instead of a requested Bot preset. */
  workerPermissionNotice?: string;
  sessionId?: string;
  spawnMode: "tui" | "headless";
  pid?: number;
};

/** 分派一条已认领命令的三种结果：处理成功 / 后端不认识 / runtime 掉线。 */
export type CommandDispatch = "handled" | "unsupported" | "offline";

/** Revoked before issuing a native launch; this generation must not be retried. */
export class AgentLaunchRevoked extends ActivationError {
  constructor() { super("agent_unsupported", "Agent 已停用或连接已改变，已取消待启动的操作"); }
}

export type AgentActivateContext = {
  /** Host-only, for ACP engines without a pre-launch catalog. */
  workerSelection?: WorkerSelection;
  /** Invoke after asynchronous preflight, just before issuing a native launch. */
  requireCurrent?: () => void;
  deviceId?: string;
  launchId?: string;
  /** New Codex worker only: verify native confinement when the backend catalog disallows full access. */
  requireRestrictedSandbox?: boolean;
  /** Claude's preallocated native identity, durably recorded before terminal launch. */
  expectedSessionId?: string;
  /** Opaque marker reserved in the launch ledger before Kimi creates a session. */
  nativeLaunchMarker?: string;
  spawnMode?: SpawnMode;
  /** Old App `tui` defaults and replay of a recorded mode are not explicit window requests. */
  legacyCodexSpawn?: boolean;
  configuration?: SessionConfigurationValues;
  onCreated?: (activation: BackendActivation) => Promise<void>;
};

/** Read-only desktop presence; it does not confer a runtime or mobile control. */
export type NativeRunningSession = { sessionId: string; name?: string };

export interface AgentBackend {
  readonly kind: AgentKind;
  /** False when the native catalog has no way to enumerate archived rows; active rows may still be complete. */
  readonly archivedCatalogSupported?: boolean;
  /** Whether the most recent active catalog read is known complete. */
  readonly catalogComplete?: boolean | (() => boolean);
  /** Device-private full entry read; never publish native details into the shared event stream. */
  readSessionEntry?(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined>;
  /** Bounded user/assistant text for an already resolved native identity. Never activates a session. */
  readTranscript?(target: { sessionId: string; cwd: string; archived?: boolean }, limit: number, turnId?: string):
    Promise<NativeTranscript | undefined>;
  /** Device-private content access; never returns raw content through the shared event sink. */
  readonly toolContents?: ToolContentReader | undefined;
  setToolContentStore?(store: ToolContentStore, hostId: string): void;
  /** 后端进程就绪、能承接请求。未就绪的后端不进 agents 快照、不拉目录、不认领命令。 */
  isReady(): boolean;
  /** Only a live, native Codex Apps approval may supply this policy key. */
  mcpAlways?(runtimeId: string, requestId: string): import("./codex-interactions.js").CodexMcpAlways | undefined;
  /** 该 runtimeId 是否归本后端（命令路由的归属判定，一次命中）。 */
  ownsRuntime(runtimeId: string): boolean;
  /** Host-local authority check; never inferred from the snapshot's own source fields. */
  conversationSource?(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined;
  /** Reconcile a backend-owned notification inventory without issuing a chat command. */
  syncNotifications?(runtimeId: string): void;
  /** 本后端名下的会话目录（§7.5）。失败抛错，由上层聚合（单后端失败不拖垮整个列表）。 */
  catalog(archived?: boolean): Promise<AgentSessionSummary[]>;
  catalogCoverage?(archived?: boolean): Promise<{ sessions: AgentSessionSummary[]; complete: boolean }>;
  /** A bounded backend can return valid rows without asserting catalog exhaustion. */
  /** Effective configured provider, independent of any open session. Unknown on failure. */
  currentProvider?(): Promise<string | undefined>;
  /** session-only: do not initialize or repair shared profile defaults on behalf of a Bot. */
  sessionConfiguration?(cwd: string, mode?: "session-only"): Promise<SessionConfigurationCatalog>;
  findLaunch?(launchId: string, expectedSessionId: string): RuntimeMetadata | undefined;
  recoverLaunch?(marker: string, cwd: string, binding: string): Promise<string | undefined>;
  setArchived(sessionId: string, archived: boolean, requireCurrent?: (cwd: string, modifiedAt?: number) => void): Promise<void>;
  /**
   * 激活一个会话。不归本后端的会话抛 `ActivationError("session_not_found")`，
   * 其余错误（cwd_missing / spawn_failed 等）原样上抛。
   */
  activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation>;
  /** 分派一条命令（runtimeId 已确认归本后端）。 */
  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch;
  /**
   * 进程目录里的条目（§8.1）。没有活跃会话时返回空数组——空壳（cwd=主目录的
   * 占位进程）不进目录，那正是「主页面多出一条用户目录」假进程的成因。
   * 常驻进程可以同时挂多个会话（如 Codex 的 app-server）：一个会话一条进程卡。
   */
  directoryEntries?(): RuntimeMetadata[];
  /** Optional bounded read from an already-connected native source, without activating sessions. */
  readRunningSessions?(): Promise<NativeRunningSession[]>;
}

export type PiBackendOptions = {
  toolContents?: ToolContentReader;
  spawner: SessionSpawner;
  /** 把命令投给 loopback 上注册的 Pi 进程。false = 进程不在线/没注册。 */
  sendCommand: (runtimeId: string, commandId: string, command: RuntimeCommand) => boolean;
  /** loopback 当前注册的 runtimeId 列表（归属判定用；动态读，不快照）。 */
  runtimeIds: () => readonly string[];
  runtimeMetadata?: () => readonly RuntimeMetadata[];
  sessionIsOnline?: (sessionId: string) => boolean;
  sessionsRoot?: string;
  log?: (line: string) => void;
};

/** Pi 后端：会话目录在磁盘（`~/.pi/agent/sessions`），进程在 loopback 上注册。 */
export class PiBackend implements AgentBackend {
  readonly kind = "pi" as const;
  readonly #options: PiBackendOptions;
  // Reuse the active catalog's native file index across one scan of several
  // candidates. Never use this cache for writes or trust its header at read time.
  #sessionFiles = new Map<string, string>();
  get toolContents(): ToolContentReader | undefined { return this.#options.toolContents; }

  constructor(options: PiBackendOptions) {
    this.#options = options;
  }

  /** Pi 的激活能力（spawner）永远在；命令能否送达由 sendCommand 运行时回答。 */
  isReady(): boolean {
    return true;
  }

  sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> { return this.#options.spawner.sessionConfiguration(cwd); }

  ownsRuntime(runtimeId: string): boolean {
    return this.#options.runtimeIds().includes(runtimeId);
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (!this.ownsRuntime(runtimeId) || this.#options.runtimeMetadata?.().find(item => item.runtimeId === runtimeId)?.sessionId !== sessionId) return undefined;
    return readPiSessionEntry(this.#options.sessionsRoot ?? defaultPiSessionsRoot(), sessionId, entryId);
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const root = this.#options.sessionsRoot ?? defaultPiSessionsRoot();
    const scan = await listPiSessions({ root: archived ? piArchiveRoot(root) : root });
    if (!archived) {
      const ids = new Set<string>();
      for (const { sessionId } of scan.sessions) {
        if (ids.has(sessionId)) scan.files.delete(sessionId);
        ids.add(sessionId);
      }
      this.#sessionFiles = scan.files;
    }
    return scan.sessions.map((entry) => ({ ...entry, archived }));
  }

  async readTranscript(target: { sessionId: string; cwd: string; archived?: boolean }, limit: number): Promise<NativeTranscript | undefined> {
    const root = this.#options.sessionsRoot ?? defaultPiSessionsRoot();
    const roots = target.archived === undefined ? [root, piArchiveRoot(root)] : [target.archived ? piArchiveRoot(root) : root];
    const matches = [];
    for (const parent of roots) {
      const scan = await listPiSessions({ root: parent });
      const sessions = scan.sessions.filter(s => s.sessionId === target.sessionId);
      if (sessions.length > 1) return;
      const path = scan.files.get(target.sessionId);
      const version = scan.fileVersions.get(target.sessionId);
      if (!sameWorkspaceCwd(sessions[0]?.cwd, target.cwd) || !path || !version) continue;
      const file = await readBotJsonl(path, parent, version).catch(() => undefined);
      if (!file) continue;
      const header = parseTranscriptRow(file.head.split("\n", 1)[0]!);
      if (header?.type === "session" && header.id === target.sessionId && sameWorkspaceCwd(header.cwd, target.cwd) && matchesTranscriptRow(header, target)) matches.push(file);
    }
    if (matches.length !== 1) return;
    const file = matches[0]!;
    let partial = file.partial;
    const rows = file.tail.split("\n").flatMap(line => {
      const row = parseTranscriptRow(line);
      if (!row && line.trim()) partial = true;
      return row ? [row] : [];
    });
    if (!file.partial) rows.shift(); // Header has already been checked against the catalog version.
    if (rows.some(row => row.type === "session" || !matchesTranscriptRow(row, target))) return;
    const byId = new Map(rows.flatMap(row => typeof row.id === "string" ? [[row.id, row] as const] : []));
    if (byId.size !== rows.filter(row => typeof row.id === "string").length) return;
    if (rows.some(row => row.parentId != null && (typeof row.parentId !== "string" || !byId.has(row.parentId)))) partial = true;
    const branch = [];
    if (byId.size > 0) {
      for (let row = [...byId.values()].at(-1); row;) {
        // Follow the native leaf; physically newer rows need not extend the same branch.
        branch.push(row);
        byId.delete(row.id as string);
        if (row.parentId == null) break;
        row = typeof row.parentId === "string" ? byId.get(row.parentId) : undefined;
        if (!row) partial = true;
      }
      branch.reverse();
    } else branch.push(...rows); // Old transcripts without tree entries.
    const messages = branch.flatMap(row => {
      const msg = row.type === "message" ? transcriptMessage(row.message) : undefined;
      return msg ? [msg] : [];
    });
    const first = partial ? undefined : messages.find(msg => msg.role === "user")?.text;
    return { messages: messages.slice(-limit), availability: partial ? "partial" : "verified",
      truncated: partial || messages.length > limit, firstMessage: first ?? null };
  }

  async lastExchange(sessionId: string, cwd: string, modifiedAt: number) {
    const root = this.#options.sessionsRoot ?? defaultPiSessionsRoot();
    const file = this.#sessionFiles.get(sessionId);
    if (file) return readFileExchange(file, [root], modifiedAt, { sessionId, cwd });
  }

  async setArchived(sessionId: string, archived: boolean, requireCurrent?: (cwd: string, modifiedAt?: number) => void): Promise<void> {
    await setPiSessionArchived(sessionId, archived, {
      requireCurrent,
      ...(this.#options.sessionsRoot === undefined ? {} : { root: this.#options.sessionsRoot }),
      assertIdle: () => {
        if (this.#options.sessionIsOnline?.(sessionId) ||
            this.#options.spawner.running.some((agent) => agent.sessionId === sessionId)) {
          throw new SessionArchiveError("session_busy", "请先退出这个 Pi 会话，再进行归档或恢复");
        }
      },
    });
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (target.type === "resume") {
      const online = this.#options.runtimeMetadata?.().find(item => item.sessionId === target.sessionId);
      if (online) {
        context?.requireCurrent?.();
        if (context?.configuration) await this.#confirmConfiguration(target.sessionId, context.configuration, true);
        return { sessionId: target.sessionId, spawnMode: "tui" };
      }
      // 从磁盘找会话文件与 cwd（§8.2）。找不到 = 不归 Pi 管（可能是 codex 的 thread）。
      const scan = await listPiSessions(
        this.#options.sessionsRoot === undefined ? {} : { root: this.#options.sessionsRoot },
      );
      const sessionFile = scan.files.get(target.sessionId);
      const entry = scan.sessions.find((candidate) => candidate.sessionId === target.sessionId);
      if (sessionFile === undefined || entry === undefined) {
        throw new ActivationError("session_not_found", `Pi 会话目录里没有 ${target.sessionId}`);
      }
      const spawned = await this.#options.spawner.activate({
        deviceId: context?.deviceId ?? "",
        target: { type: "resume", sessionId: target.sessionId, cwd: entry.cwd, sessionFile },
        ...(context?.requireCurrent === undefined ? {} : { requireCurrent: context.requireCurrent }),
        ...(context?.configuration === undefined ? {} : { configuration: context.configuration }),
        ...(context?.spawnMode === undefined ? {} : { spawnMode: context.spawnMode }),
      });
      if (context?.configuration) await this.#confirmConfiguration(target.sessionId, context.configuration);
      return {
        ...(spawned.sessionId === undefined ? {} : { sessionId: spawned.sessionId }),
        spawnMode: spawned.spawnMode,
        pid: spawned.pid,
      };
    }
    const spawned = await this.#options.spawner.activate({
      deviceId: context?.deviceId ?? "",
      target: { type: "new", agentKind: "pi", cwd: target.cwd },
      ...(context?.requireCurrent === undefined ? {} : { requireCurrent: context.requireCurrent }),
      ...(context?.spawnMode === undefined ? {} : { spawnMode: context.spawnMode }),
      ...(context?.configuration === undefined ? {} : { configuration: context.configuration }),
    });
    await context?.onCreated?.({ ...(spawned.sessionId === undefined ? {} : { sessionId: spawned.sessionId }), spawnMode: spawned.spawnMode, pid: spawned.pid });
    if (context?.configuration && spawned.sessionId) await this.#confirmConfiguration(spawned.sessionId, context.configuration);

    return {
      ...(spawned.sessionId === undefined ? {} : { sessionId: spawned.sessionId }),
      spawnMode: spawned.spawnMode,
      pid: spawned.pid,
    };
  }

  async #confirmConfiguration(sessionId: string, values: SessionConfigurationValues, apply = false): Promise<void> {
    for (const [name, wanted] of [["model", values.model], ["thinking", values.thinking]] as const) {
      if (wanted === undefined) continue;
      const read = () => this.#options.runtimeMetadata?.().find(item => item.sessionId === sessionId);
      const actual = () => name === "model" ? `${read()?.model?.provider}/${read()?.model?.id}` : read()?.thinkingLevel;
      if (apply && actual() !== wanted) {
        const runtime = read();
        if (!runtime || !this.#options.sendCommand(runtime.runtimeId, randomUUID(), { type: "slash.execute", name, args: wanted }))
          throw new Error("Pi 原会话不在线，配置尚未确认");
      }
      const deadline = Date.now() + 60_000;
      while (actual() !== wanted) {
        if (Date.now() >= deadline) throw new Error("Pi 启动配置尚未确认，首句未发送");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.ownsRuntime(runtimeId)) return "offline";
    return this.#options.sendCommand(runtimeId, commandId, command) ? "handled" : "offline";
  }
}

export type ClaudeBackendOptions = {
  bridge: ClaudeHookBridge;
  modsBridge: ClaudeModsBridge;
  runtimeIds: () => readonly string[];
  /** Claude config directories whose transcripts form the Session directory. */
  configDirs?: () => readonly string[];
  catalog?: ClaudeSessionCatalog;
  archive?: ClaudeArchiveStore;
  launcher?: ClaudeLauncher;
  /** Opt-in Claude Desktop local Code launcher for paired remote devices (`ADR-0155`). */
  desktopLauncher?: ClaudeDesktopLocalLauncher;
  /** How long an opened terminal may take to report its bridge. */
  launchTimeoutMs?: number;
  onCommandResult?: (runtimeId: string, event: Extract<RuntimeEvent, { type: "command.result" }>) => void;
  onEvent?: (runtimeId: string, event: RuntimeEvent) => void;
  log?: (line: string) => void;
};

/**
 * Backend for Claude Code's official TUI (ADR-0033). Live Sessions attach through the
 * Mods and Hook bridges; the directory comes from the native transcripts; opening a
 * Session from the phone opens the official TUI in a terminal window on this computer.
 */
export class ClaudeBackend implements AgentBackend {
  readonly kind = "claude" as const;
  readonly #options: ClaudeBackendOptions;
  readonly #spawnModes = new Map<string, "tui" | "headless">();
  #unavailable: Promise<string | undefined> | undefined;

  constructor(options: ClaudeBackendOptions) { this.#options = options; }

  defaultSpawnMode(): "tui" | "headless" {
    return this.#options.launcher?.defaultSpawnMode?.() ?? "tui";
  }

  async stop(): Promise<void> {
    await this.#options.launcher?.stop?.();
  }

  readonly toolContents: ToolContentReader = {
    read: (owner, request, signal) => this.#options.modsBridge.readTool(owner, request, signal) ??
      Promise.reject(new ToolContentReadError("content_unavailable")),
    cancel: async () => undefined,
  };

  setToolContentStore(store: ToolContentStore): void { this.#options.modsBridge.attachToolStore(store); }

  /** Ready while a TUI is attached or this computer has Claude Code installed. */
  isReady(): boolean {
    return this.#options.runtimeIds().length > 0 || this.#options.catalog !== undefined;
  }

  /** Whether this Host can open Claude Code sessions for paired devices (`launchableAgents`). */
  async launchable(): Promise<boolean> {
    const desktop = this.#options.desktopLauncher;
    return (desktop ? await desktop.unavailable() : await this.#launchUnavailable()) === undefined;
  }

  /** Whether Host Bot workers and internal CLI flows can spawn terminal Claude Code. */
  async workerLaunchable(): Promise<boolean> {
    return (await this.#launchUnavailable()) === undefined;
  }

  /** Recovers a Desktop-adopted session across Host restarts via its reserved session UUID. */
  async recoverDesktopLaunch(expectedSessionId: string, cwd: string): Promise<string | undefined> {
    const adopted = await this.#options.desktopLauncher?.findAdoptedSession(expectedSessionId, cwd);
    return adopted ? expectedSessionId : undefined;
  }

  async sessionConfiguration(cwd: string, mode?: "session-only"): Promise<SessionConfigurationCatalog> {
    const targetLauncher = mode === "session-only"
      ? this.#options.launcher
      : this.#options.desktopLauncher ?? this.#options.launcher;
    if (!targetLauncher?.sessionConfiguration) throw new Error("Claude 启动器尚未提供配置读取");
    return targetLauncher.sessionConfiguration(cwd);
  }

  ownsRuntime(runtimeId: string): boolean { return runtimeId.startsWith("claude:") && this.#options.runtimeIds().includes(runtimeId); }

  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    return this.ownsRuntime(runtimeId) ? this.#options.modsBridge.conversationSource(runtimeId, sessionId) : undefined;
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const catalog = this.#options.catalog;
    if (catalog === undefined) return [];
    const [files, hidden] = await Promise.all([catalog.scan(this.#configDirs()), this.#options.archive?.archived() ?? new Set<string>()]);
    return files.filter(file => hidden.has(file.sessionId) === archived).map(file => ({
      sessionId: file.sessionId, agentKind: "claude", hostname: localHostname(), cwd: file.cwd,
      ...(file.name === undefined ? {} : { name: file.name }), ...(file.firstMessage === undefined ? {} : { firstMessage: file.firstMessage }),
      createdAt: file.createdAt, modifiedAt: file.modifiedAt, messageCount: 0, archived,
    }));
  }

  async readTranscript(target: { sessionId: string; cwd: string }, limit: number): Promise<NativeTranscript | undefined> {
    const roots = this.#configDirs();
    const [file] = await this.#options.catalog?.scan(roots, target.sessionId) ?? [];
    if (!file || !sameWorkspaceCwd(file.cwd, target.cwd)) return;
    let saved;
    for (const root of roots) {
      saved = await readBotJsonl(file.path, join(root, "projects"), file.version).catch(() => undefined);
      if (saved) break;
    }
    if (!saved || basename(saved.path) !== `${target.sessionId}.jsonl`) return;
    const projection = new ClaudeTranscriptProjection();
    let partial = saved.partial;
    for (const line of saved.tail.split("\n")) {
      const row = parseTranscriptRow(line);
      if (!row) {
        if (line.trim()) partial = true;
        continue;
      }
      if (row.isSidechain === true) continue;
      // Projection deliberately treats a missing anchor as a root. Track the
      // raw edge before projection so we cannot advertise an intact snapshot.
      if (row.parentUuid != null && (typeof row.parentUuid !== "string" || !projection.has(row.parentUuid))) partial = true;
      if (!matchesTranscriptRow(row, target)) return;
      projection.push(row);
    }
    if (projection.facts.cwd && !sameWorkspaceCwd(projection.facts.cwd, target.cwd)) return;
    const entries = new Map(projection.entries.map(entry => [entry.entryId, entry]));
    const rows = [];
    for (let id = projection.leafId; id !== null;) {
      const entry = entries.get(id);
      if (!entry) { partial = true; break; }
      const msg = entry.type === "message" ? transcriptMessage(entry.data.message) : undefined;
      if (msg) rows.push(msg);
      id = entry.parentId;
    }
    return { messages: rows.slice(0, limit).reverse(), availability: partial ? "partial" : "verified",
      truncated: partial || rows.length > limit, firstMessage: partial ? null : [...rows].reverse().find(msg => msg.role === "user")?.text ?? null };
  }

  async lastExchange(sessionId: string, cwd: string, modifiedAt: number) {
    const roots = this.#configDirs();
    const [file] = await this.#options.catalog?.scan(roots, sessionId) ?? [];
    if (file && sameWorkspaceCwd(file.cwd, cwd) && file.modifiedAt === modifiedAt) {
      return readFileExchange(file.path, roots.map(root => join(root, "projects")), modifiedAt);
    }
  }

  async archiveState(sessionId: string): Promise<{ cwd: string; archived: boolean; modifiedAt: number } | undefined> {
    const { catalog, archive } = this.#options;
    if (!catalog || !archive) return undefined;
    const [[file], ids] = await Promise.all([catalog.scan(this.#configDirs(), sessionId), archive.archived()]);
    return file && { cwd: file.cwd, modifiedAt: file.modifiedAt, archived: ids.has(sessionId) };
  }

  async setArchived(sessionId: string, archived: boolean, requireCurrent?: (cwd: string, modifiedAt?: number) => void): Promise<void> {
    const archive = this.#options.archive;
    if (archive === undefined || this.#options.catalog === undefined) throw new SessionArchiveError("session_not_found", "Claude Code 会话目录不可用");
    const file = requireCurrent ? await this.archiveState(sessionId) : await this.#options.catalog.find(sessionId, this.#configDirs());
    if (file === undefined) {
      throw new SessionArchiveError("session_not_found", "找不到这个 Claude Code 会话");
    }
    if (this.#options.runtimeIds().includes(`claude:${sessionId}`)) {
      throw new SessionArchiveError("session_busy", "请先在电脑上退出这个 Claude Code 会话，再进行归档或恢复");
    }
    await archive.set(sessionId, archived, requireCurrent && (async () => {
      // The archive index serializes writes and may have waited behind another
      // session. Check the native file again at the rename, not before queuing.
      const [current] = await this.#options.catalog!.scan(this.#configDirs(), sessionId);
      if (!current || !sameWorkspaceCwd(current.cwd, file.cwd) || this.#options.runtimeIds().includes(`claude:${sessionId}`)) {
        throw new SessionArchiveError("session_conflict", "Claude Code 会话归属或状态变化");
      }
      requireCurrent(current.cwd, current.modifiedAt);
    }));
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    const explicitTui = context?.spawnMode === "tui" && context?.legacyCodexSpawn === false;
    const desktopLauncher = context?.deviceId && context.deviceId !== "host:bot"
      ? this.#options.desktopLauncher
      : undefined;
    if (target.type === "resume") {
      if (this.#options.runtimeIds().includes(`claude:${target.sessionId}`)) {
        const existingMode = this.#spawnModes.get(target.sessionId) ?? this.defaultSpawnMode();
        if (explicitTui && existingMode === "headless") {
          throw new ActivationError("spawn_failed", "此 Linux CLI Host 仅支持无头 Claude Code 会话；请使用自动或无头启动模式");
        }
        if (context?.configuration) {
          const live = this.directoryEntries().find(item => item.sessionId === target.sessionId);
          if (!live) throw new Error("Claude 原会话未上线");
          await this.#confirmConfiguration(live, context.configuration);
        }
        return { sessionId: target.sessionId, spawnMode: existingMode };
      }
      const file = await this.#options.catalog?.find(target.sessionId, this.#configDirs());
      const adopted = file === undefined && desktopLauncher
        ? await desktopLauncher.findAdoptedSession(target.sessionId)
        : undefined;
      const resumeCwd = file?.cwd ?? adopted?.cwd;
      if (resumeCwd === undefined) {
        throw new ActivationError("session_not_found", `Claude Code 会话目录里没有 ${target.sessionId}`);
      }
      await this.#requireDirectory(resumeCwd);
      const { runtime, spawnMode } = await this.#launch({
        cwd: resumeCwd,
        resume: target.sessionId,
        explicitTui,
        ...(context?.spawnMode === undefined ? {} : { spawnMode: context.spawnMode }),
        ...(context?.requireCurrent === undefined ? {} : { requireCurrent: context.requireCurrent }),
        ...(context?.configuration === undefined ? {} : { configuration: context.configuration }),
      }, desktopLauncher);
      const resolvedId = runtime.sessionId ?? target.sessionId;
      this.#spawnModes.set(resolvedId, spawnMode);
      if (context?.configuration) await this.#confirmConfiguration(runtime, context.configuration);
      return { sessionId: resolvedId, spawnMode };
    }
    if (!isAbsolute(target.cwd)) throw new ActivationError("cwd_missing", "请选择存在的绝对目录");
    await this.#requireDirectory(target.cwd);
    const { runtime, spawnMode } = await this.#launch({
      cwd: target.cwd,
      explicitTui,
      ...(context?.spawnMode === undefined ? {} : { spawnMode: context.spawnMode }),
      ...(context?.requireCurrent === undefined ? {} : { requireCurrent: context.requireCurrent }),
      ...(context?.launchId === undefined ? {} : { launchId: context.launchId }),
      ...(context?.expectedSessionId === undefined ? {} : { sessionId: context.expectedSessionId }),
      ...(context?.configuration === undefined ? {} : { configuration: context.configuration }),
    }, desktopLauncher);
    if (runtime.sessionId !== undefined) this.#spawnModes.set(runtime.sessionId, spawnMode);
    await context?.onCreated?.({ ...(runtime.sessionId === undefined ? {} : { sessionId: runtime.sessionId }), spawnMode });
    if (context?.configuration) await this.#confirmConfiguration(runtime, context.configuration);
    return { ...(runtime.sessionId === undefined ? {} : { sessionId: runtime.sessionId }), spawnMode };
  }

  async #confirmConfiguration(runtime: RuntimeMetadata, value: SessionConfigurationValues): Promise<void> {
    const chosen = value.model === undefined ? undefined
      : (await this.sessionConfiguration(runtime.cwd, "session-only")).models.find(item => item.value === value.model);
    const requireAuto = value.permissions?.mode === "auto";
    if (value.thinking !== undefined) {
      if (!this.#options.modsBridge.supportsTurnConfiguration(runtime.runtimeId)) throw new Error("请更新 Claude 的 Orbis 插件后确认思考深度；首句未发送");
      const accepted = this.#options.modsBridge.sendCommand(runtime.runtimeId, randomUUID(), { type: "slash", name: "effort", args: value.thinking });
      if (accepted !== "accepted") throw new Error("Claude 思考深度设置未接入原生 turn.step，首句未发送");
    }
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const current = this.#options.modsBridge.runtimeMetadata().find(item => item.runtimeId === runtime.runtimeId);
      // A provider may silently fall back in the interactive terminal even
      // after passing preflight. Only a live classic Hook can confirm Auto.
      const mode = this.#options.modsBridge.observedPermissionMode(runtime.runtimeId);
      if (requireAuto && mode !== undefined && mode !== "auto") {
        throw new Error("Claude Code 终端未启用所选 Auto Mode，首句未发送。请在电脑端检查供应商、模型和权限模式");
      }
      if (current && (!requireAuto || mode === "auto") && (value.model === undefined || current.model?.id === value.model || chosen?.label.includes(`(${current.model?.id})`) === true)
        && (value.thinking === undefined || current.thinkingLevel === value.thinking)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("Claude 已打开，启动配置尚未确认；首句未发送，请在电脑端核对当前会话");
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.ownsRuntime(runtimeId)) return "offline";
    if (command.type === "interaction.respond") {
      const result = this.#options.bridge.respond(command.requestId, this.#options.bridge.generation, command.response,
        { runtimeId, extensionId: command.extensionId });
      if (result === "accepted") {
        this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: true, status: "success" });
        return "handled";
      }
      if (result === "duplicate") {
        this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: true, status: "already_delivered" });
        return "handled";
      }
      const error = result === "unknown" ? "interaction_not_found" :
        result === "stale" ? "stale_generation" : "interaction_conflict";
      this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: false, status: "failure", error });
      // The runtime is still online and this backend owns it. A rejected response
      // is a command failure, not an offline or unsupported-runtime condition.
      return "handled";
    }

    if (command.type === "user_message") {
      if (!this.#options.modsBridge.isOnline(runtimeId)) return "unsupported";
      // Older Claude Mods plugins without prompt.sendNow cannot interrupt a running turn.
      if (command.delivery === "steer" && !this.#options.modsBridge.supportsPromptSendNow(runtimeId)) {
        this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: false,
          status: "failure", error: "claude_steer_unsupported" });
        return "handled";
      }
      // Like Codex and DSH: the agent reads attachments with its own tools from their paths.
      const text = command.attachments === undefined || command.attachments.length === 0
        ? command.text : `${command.text}\n\n附件路径：\n${command.attachments.join("\n")}`;
      const result = this.#options.modsBridge.sendCommand(runtimeId, commandId,
        { type: "user_message", text,
          ...(command.messageId === undefined ? {} : { messageId: command.messageId }),
          ...(command.delivery === undefined ? {} : { delivery: command.delivery }) });
      return this.#reportModsCommandResult(runtimeId, commandId, result);
    }
    if (command.type === "slash.execute" || command.type === "session.close") {
      if (!this.#options.modsBridge.isOnline(runtimeId)) return "unsupported";
      if (command.type === "slash.execute" && !this.#options.modsBridge.hasCommand(runtimeId, command.name)) return "unsupported";
      if (command.type === "session.close" || command.name === "quit") {
        if (command.type === "slash.execute" && command.args.trim()) return "unsupported";
        const generation = this.#options.modsBridge.generationOf(runtimeId);
        this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: true, status: "pending" });
        void this.#options.modsBridge.quit(runtimeId, command.type === "session.close" ? command : undefined).then(() => {
          this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: true, status: "success" });
          if (this.#options.modsBridge.generationOf(runtimeId) !== generation) return;
          this.#options.bridge.cancelRuntime(runtimeId, "owner_closed");
          this.#options.modsBridge.disconnect(runtimeId, generation, "closed_by_phone");
        }, error => {
          this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: false, status: "failure",
            error: error instanceof Error ? error.message : "Claude Code 关闭失败" });
        });
        return "handled";
      }
      const result = this.#options.modsBridge.sendCommand(runtimeId, commandId, { type: "slash", name: command.name, args: command.args });
      return this.#reportModsCommandResult(runtimeId, commandId, result);
    }
    if (command.type === "stop") {
      if (!this.#options.modsBridge.isOnline(runtimeId)) return "unsupported";
      const result = this.#options.modsBridge.sendCommand(runtimeId, commandId, { type: "stop" });
      return this.#reportModsCommandResult(runtimeId, commandId, result);
    }
    if (command.type === "user_message.cancel") {
      if (!this.#options.modsBridge.isOnline(runtimeId)) return "unsupported";
      const result = this.#options.modsBridge.cancelQueuedMessage(runtimeId, command.messageId);
      if (result === "offline") return "offline";
      if (result === "cancelled") {
        this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: true, status: "cancelled" });
        return "handled";
      }
      this.#options.onCommandResult?.(runtimeId, {
        type: "command.result",
        commandId,
        ok: false,
        status: result,
        error: result === "already_delivered" ? "消息已送达或不存在" : "claude_prompt_submit_not_cancelable",
      });
      return "handled";
    }
    if (command.type === "session.sync") {
      if (!this.#options.modsBridge.isOnline(runtimeId)) return "unsupported";
      void this.#sync(runtimeId, commandId, command);
      return "handled";
    }
    return "unsupported";
  }

  directoryEntries(): RuntimeMetadata[] {
    const hooks = new Map(this.#options.bridge.runtimeMetadata().map(runtime => [runtime.runtimeId, runtime]));
    const entries = new Map(hooks);
    for (const runtime of this.#options.modsBridge.runtimeMetadata()) {
      entries.set(runtime.runtimeId, { ...runtime, status: hooks.get(runtime.runtimeId)?.status ?? runtime.status });
    }
    return [...entries.values()];
  }

  /** Home facts must not wait for a conversation sync: even an empty Hook inventory is authoritative. */
  announce(runtimeId?: string): void {
    for (const id of runtimeId === undefined ? this.#options.runtimeIds() : [runtimeId]) {
      if (!this.ownsRuntime(id)) continue;
      this.#options.modsBridge.announce(id);
      this.#options.onEvent?.(id, { type: "interaction.snapshot", requests: this.#options.bridge.pendingRequests(id) });
    }
  }

  async #sync(runtimeId: string, commandId: string, command: Extract<RuntimeCommand, { type: "session.sync" }>): Promise<void> {
    const emit = (event: RuntimeEvent): void => this.#options.onEvent?.(runtimeId, event);
    emit(this.#options.modsBridge.deliverySnapshot(runtimeId) ?? { type: "delivery.snapshot", items: [], complete: true });
    const activity = this.#options.modsBridge.activity(runtimeId);
    if (activity !== undefined) emit(activity);
    let snapshot: Awaited<ReturnType<ClaudeModsBridge["sync"]>>;
    let error = "claude_bridge_offline";
    try { snapshot = await this.#options.modsBridge.sync(runtimeId, command); }
    catch (cause) { error = cause instanceof Error ? cause.message.slice(0, 256) : "claude_history_unavailable"; }
    if (snapshot === undefined) {
      this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: false, status: "failure", error });
      return;
    }
    emit(snapshot);
    this.announce(runtimeId);
  }

  readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    return this.#options.modsBridge.readSessionEntry(runtimeId, sessionId, entryId);
  }

  #configDirs(): string[] {
    return [...new Set([...(this.#options.configDirs?.() ?? []), ...this.#options.modsBridge.configDirs()])];
  }

  #launchUnavailable(): Promise<string | undefined> {
    const launcher = this.#options.launcher;
    if (launcher === undefined) return Promise.resolve("这台 Host 没有启用 Claude Code 终端启动");
    // The answer depends on the installed CLI and the desktop session; re-check after a failure.
    this.#unavailable ??= launcher.unavailable().then(reason => {
      if (reason !== undefined) this.#unavailable = undefined;
      return reason;
    }, () => { this.#unavailable = undefined; return "无法检查 Claude Code 是否可用"; });
    return this.#unavailable;
  }

  async #requireDirectory(cwd: string): Promise<void> {
    if (!await stat(cwd).then(info => info.isDirectory(), () => false)) {
      throw new ActivationError("cwd_missing", `会话目录已不存在：${cwd}`);
    }
  }

  findLaunch(launchId: string, expectedSessionId: string): RuntimeMetadata | undefined {
    return this.#options.modsBridge.findLaunch(launchId, expectedSessionId);
  }

  /**
   * Reloads idle Orbis-launched Claude Terminal sessions in-place inside their existing
   * Terminal window when the active Claude account's `CLAUDE_CONFIG_DIR` changes, avoiding
   * closing or popping up new Terminal windows on the user's desktop.
   */
  async reloadAccountInPlace(targetConfigDir?: string, onlyRuntimeId?: string): Promise<boolean> {
    const prepare = this.#options.launcher?.prepareInPlaceReload;
    if (!prepare) return false;
    const desired = claudeConfigDir(targetConfigDir);
    const ids = onlyRuntimeId ? [onlyRuntimeId] : this.#options.runtimeIds();
    let anyReloaded = false;
    for (const runtimeId of ids) {
      const info = this.#options.modsBridge.sessionReloadInfo(runtimeId);
      if (!info || !info.launchId || !info.hasProcess || !info.idle) continue;
      if (info.configDir === desired) continue;
      if (this.#options.bridge.pendingRequests(runtimeId).length > 0) continue;
      const staged = await prepare.call(this.#options.launcher, {
        cwd: info.cwd,
        resume: info.sessionId,
        launchId: info.launchId,
      }).catch(() => false);
      if (!staged) continue;
      const next = await this.#options.modsBridge.reloadSessionInPlace(
        runtimeId,
        this.#options.launchTimeoutMs ?? 20_000,
      );
      if (next) anyReloaded = true;
    }
    return anyReloaded;
  }

  async #launch(
    request: {
      cwd: string;
      resume?: string;
      sessionId?: string;
      launchId?: string;
      spawnMode?: SpawnMode;
      explicitTui?: boolean;
      configuration?: SessionConfigurationValues;
      requireCurrent?: () => void;
    },
    desktopLauncher?: ClaudeDesktopLocalLauncher,
  ): Promise<{ runtime: RuntimeMetadata; spawnMode: "tui" | "headless" }> {
    const targetLauncher = desktopLauncher ?? this.#options.launcher;
    if (!desktopLauncher) {
      const reason = await this.#launchUnavailable();
      if (reason !== undefined || targetLauncher === undefined) {
        throw new ActivationError("agent_unsupported", reason ?? "无法打开 Claude Code");
      }
    } else if (targetLauncher === undefined) {
      throw new ClaudeStartupBlocked("无法打开 Claude Desktop");
    }
    request.requireCurrent?.();
    const launchId = request.launchId ?? randomUUID();
    const timeoutMs = this.#options.launchTimeoutMs ?? 60_000;
    const expectedId = request.sessionId ?? request.resume;
    const connected = this.#options.modsBridge.waitForLaunch(launchId, timeoutMs, expectedId);
    let launchedMode: "tui" | "headless" | void;
    try {
      launchedMode = await targetLauncher.launch({ ...request, launchId });
    } catch (error) {
      this.#options.modsBridge.cancelLaunch(launchId);
      if (error instanceof ClaudeStartupBlocked || error instanceof AgentLaunchRevoked) throw error;
      if (desktopLauncher) {
        throw new ActivationError("spawn_failed", "无法打开 Claude Desktop，请检查本地 Code 项目与会话记录。");
      }
      throw new ActivationError("spawn_failed", `无法在电脑上打开 Claude Code 终端：${error instanceof Error ? error.message : String(error)}`);
    }
    const spawnMode = launchedMode ?? this.defaultSpawnMode();
    if (desktopLauncher && expectedId !== undefined) {
      const alreadyOnline = desktopLauncher.verifiedOnlineRuntime(
        expectedId,
        request.cwd,
        this.#options.modsBridge,
      );
      if (alreadyOnline !== undefined) {
        this.#options.modsBridge.cancelLaunch(launchId);
        return { runtime: alreadyOnline, spawnMode };
      }
    }
    if (desktopLauncher) {
      this.#options.log?.("[activate] 已请求 Claude Desktop 打开本地 Code 会话");
    } else {
      this.#options.log?.(`[activate] 已在电脑上打开 Claude Code ${spawnMode === "headless" ? "无头 PTY" : "终端"}（${request.resume === undefined ? "新会话" : `恢复 ${request.resume}`}，cwd=${request.cwd}）`);
    }
    const runtime = await connected;
    if (runtime === undefined) {
      if (desktopLauncher) {
        throw new ActivationError("spawn_failed", "Claude Desktop 未在超时内接通，首句未发送。请在电脑上检查项目确认提示与 Orbis 插件后刷新列表。");
      }
      throw new ActivationError("spawn_failed", `已在电脑上打开 Claude Code，但 ${Math.round(timeoutMs / 1000)} 秒内没有连上 Orbis。`
        + `首句未发送。请检查电脑端终端提示、Orbis 插件或管理策略，并确认 Claude Code 为 ${CLAUDE_MIN_VERSION} 或更新版本。`);
    }
    return { runtime, spawnMode };
  }

  #reportModsCommandResult(runtimeId: string, commandId: string,
    result: ReturnType<ClaudeModsBridge["sendCommand"]>): CommandDispatch {
    if (result === "offline") return "offline";
    if (result === "accepted") {
      this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: true, status: "pending" });
      return "handled";
    }
    const error = result === "queue_full" ? "claude_command_queue_full" :
      result === "id_conflict" ? "command_id_conflict" :
        result === "not_cancelable" ? "claude_turn_not_running" : "claude_bridge_offline";
    this.#options.onCommandResult?.(runtimeId, { type: "command.result", commandId, ok: false,
      status: result === "not_cancelable" ? "not_cancelable" : "failure", error });
    return "handled";
  }
}
