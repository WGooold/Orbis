import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  AGENT_CATALOG_ENTRIES,
  isBotRuntimeId,
  type AgentKind,
  type AgentResourceGroup,
  type HostResourceAction,
  type HostResourceSnapshot,
  type HostResourcesActionResultMessage,
  type HostSelfSlice,
  type ManagedProcessItem,
  type ManagedProcessKind,
  type ResourceLocality,
  type SessionResourceItem,
  type SharedServiceResourceItem,
  type WorkspaceResourceGroup,
} from "@orbis/protocol";
import { preserveDshDesktop } from "./desktop-shutdown.js";
import {
  isProcessChild,
  processCommand,
  processTable,
  sameProcess,
  stopOwnedProcesses,
  type ProcessIdentity,
} from "./owned-processes.js";
import {
  HostResourceCollector,
  type HostSystemSample,
  type SampledProcess,
} from "./resource-collector.js";
import type { SessionSpawner } from "./spawner.js";
import { normalizeWorkspaceCwd, pickPreferredWorkspaceCwd, workspacePathKey } from "./workspace-path.js";

const UNATTRIBUTED_WORKSPACE_ID = "__unattributed__";
const TERMINAL_AGENT_GROUP_ID = "__terminals__";
const HISTORY_LIMIT = 20;
const MAX_WORKSPACES = 64;
const MAX_AGENT_GROUPS = 64;
const MAX_SERVICES_PER_AGENT = 8;
const MAX_SESSIONS_PER_WORKSPACE = 64;
const MAX_PROCESSES_PER_WORKSPACE = 64;
const MAX_FLAT_PROCESSES = 128;
const MAX_SHARED_SERVICES = 88;

function agentDisplayLabel(kind: AgentKind): string {
  const entries = AGENT_CATALOG_ENTRIES as Readonly<Record<string, { readonly hostDisplayLabel: string } | undefined>>;
  return entries[kind]?.hostDisplayLabel ?? kind;
}

function alwaysLocalAgentKind(kind: AgentKind): boolean {
  return kind !== "openclaw" && kind !== "hermes" && kind !== "dsh";
}

export type ResourceRuntimeSource = {
  runtimeId: string;
  sessionId: string | null;
  agentKind: AgentKind;
  title: string;
  cwd: string;
  status: "idle" | "running" | "starting" | "error";
  locality?: ResourceLocality | undefined;
  pid?: number | undefined;
  ownedProcess?: boolean | undefined;
  canCloseSession?: boolean | undefined;
  startedAt?: number | undefined;
};

export type ResourceSharedServiceSource = {
  id: string;
  agentKind: AgentKind;
  label: string;
  pid: number | null;
  status: "running" | "starting" | "attached";
  locality?: ResourceLocality | undefined;
  ownedProcess: boolean;
  canTerminate: boolean;
  canRestart: boolean;
};

export type HostResourceManagerOptions = {
  collector?: HostResourceCollector;
  hostCorePid?: number;
  desktopUiPid?: number | undefined;
  stateDir?: string | undefined;
  spawner?: SessionSpawner | undefined;
  runtimes?: () => readonly ResourceRuntimeSource[];
  sharedServices?: () => Promise<readonly ResourceSharedServiceSource[]> | readonly ResourceSharedServiceSource[];
  closeSession?: (target: { runtimeId: string; sessionId: string | null; agentKind: AgentKind }) => Promise<boolean>;
  restartService?: (serviceId: string) => Promise<boolean>;
  terminateService?: (serviceId: string) => Promise<boolean>;
  afterTerminateService?: (serviceId: string) => Promise<void>;
  readProcessCommand?: (pid: number) => Promise<string>;
  stopProcesses?: (
    owned: ProcessIdentity[],
    preserve?: (rows: ProcessIdentity[]) => Promise<readonly ProcessIdentity[]>,
  ) => Promise<void>;
  liveProcessTable?: () => Promise<ProcessIdentity[]>;
};

type OwnedRootRecord = {
  targetId: string;
  identity: ProcessIdentity;
  label: string;
  command: string;
  cwd: string | null;
  agentKind: AgentKind | null;
  sessionId: string | null;
  sessionTitle: string | null;
  startedAt?: number | undefined;
  ownedByOrbis: boolean;
  source: "spawner" | "claude" | "service" | "registered";
};

type SubtreeMetrics = {
  pidCount: number;
  cpuPercent: number;
  memoryBytes: number;
  privateBytes?: number | undefined;
};

export function buildProcessTargetId(identity: Pick<ProcessIdentity, "pid" | "started" | "executable">): string {
  const digest = createHash("sha256")
    .update(`${identity.pid}\0${identity.started}\0${identity.executable}`)
    .digest("hex")
    .slice(0, 16);
  return `proc:${identity.pid}:${digest}`;
}

function normalizeWorkspacePath(cwd: string | null | undefined): string | null {
  const trimmed = cwd?.trim();
  if (!trimmed) return null;
  const unified = normalizeWorkspaceCwd(trimmed);
  return unified || trimmed;
}

function workspaceDisplayName(cwd: string): string {
  const normalized = cwd.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (!normalized || normalized === "/") return "/";
  return basename(normalized) || normalized;
}

function roundCpu(value: number): number {
  return Math.round(Math.max(0, value) * 10) / 10;
}

function pushHistory(map: Map<string, number[]>, key: string, bytes: number): number[] {
  const existing = map.get(key) ?? [];
  existing.push(Math.max(0, Math.round(bytes)));
  if (existing.length > HISTORY_LIMIT) {
    existing.splice(0, existing.length - HISTORY_LIMIT);
  }
  map.set(key, existing);
  return [...existing];
}

function computeSubtree(
  rootPid: number,
  byPid: ReadonlyMap<number, SampledProcess>,
  childrenByPid: ReadonlyMap<number, readonly SampledProcess[]>,
  excludedRoots: ReadonlySet<number>,
): SubtreeMetrics {
  const root = byPid.get(rootPid);
  if (!root) return { pidCount: 0, cpuPercent: 0, memoryBytes: 0 };
  const visited = new Set<number>([rootPid]);
  const queue: SampledProcess[] = [root];
  let cpuPercent = 0;
  let memoryBytes = 0;
  let privateBytes = 0;
  let hasPrivate = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    cpuPercent += current.cpuPercent;
    memoryBytes += current.memoryBytes;
    if (current.privateBytes !== undefined) {
      privateBytes += current.privateBytes;
      hasPrivate = true;
    }
    for (const child of childrenByPid.get(current.pid) ?? []) {
      if (visited.has(child.pid) || excludedRoots.has(child.pid)) continue;
      visited.add(child.pid);
      queue.push(child);
    }
  }

  return {
    pidCount: visited.size,
    cpuPercent: roundCpu(cpuPercent),
    memoryBytes: Math.max(0, Math.round(memoryBytes)),
    ...(hasPrivate ? { privateBytes: Math.max(0, Math.round(privateBytes)) } : {}),
  };
}

export class HostResourceManager {
  readonly #collector: HostResourceCollector;
  readonly #hostCorePid: number;
  readonly #desktopUiPid: number | undefined;
  readonly #stateDir: string | undefined;
  readonly #spawner: SessionSpawner | undefined;
  readonly #runtimes: () => readonly ResourceRuntimeSource[];
  readonly #sharedServices: () => Promise<readonly ResourceSharedServiceSource[]> | readonly ResourceSharedServiceSource[];
  readonly #closeSession: ((target: { runtimeId: string; sessionId: string | null; agentKind: AgentKind }) => Promise<boolean>) | undefined;
  readonly #restartService: ((serviceId: string) => Promise<boolean>) | undefined;
  readonly #terminateService: ((serviceId: string) => Promise<boolean>) | undefined;
  readonly #afterTerminateService: ((serviceId: string) => Promise<void>) | undefined;
  readonly #readCommand: (pid: number) => Promise<string>;
  readonly #stopProcesses: (
    owned: ProcessIdentity[],
    preserve?: (rows: ProcessIdentity[]) => Promise<readonly ProcessIdentity[]>,
  ) => Promise<void>;
  readonly #liveTable: () => Promise<ProcessIdentity[]>;
  readonly #ownedRoots = new Map<number, OwnedRootRecord>();
  readonly #commandCache = new Map<string, string>();
  readonly #workspaceHistory = new Map<string, number[]>();
  readonly #agentHistory = new Map<string, number[]>();
  readonly #hostHistory = new Map<string, number[]>();

  constructor(options: HostResourceManagerOptions = {}) {
    this.#collector = options.collector ?? new HostResourceCollector();
    this.#hostCorePid = options.hostCorePid ?? process.pid;
    this.#desktopUiPid = options.desktopUiPid && options.desktopUiPid > 1 && options.desktopUiPid !== this.#hostCorePid
      ? options.desktopUiPid
      : undefined;
    this.#stateDir = options.stateDir;
    this.#spawner = options.spawner;
    this.#runtimes = options.runtimes ?? (() => []);
    this.#sharedServices = options.sharedServices ?? (() => []);
    this.#closeSession = options.closeSession;
    this.#restartService = options.restartService;
    this.#terminateService = options.terminateService;
    this.#afterTerminateService = options.afterTerminateService;
    this.#readCommand = options.readProcessCommand ?? (pid => processCommand(pid).catch(() => ""));
    this.#stopProcesses = options.stopProcesses ?? ((owned, preserve) => stopOwnedProcesses(owned, undefined, preserve));
    this.#liveTable = options.liveProcessTable ?? processTable;
  }

  /** Register an externally launched but Orbis-owned process (e.g. a local terminal agent). */
  registerOwnedProcess(input: {
    identity: ProcessIdentity;
    label?: string;
    cwd?: string | null;
    agentKind?: AgentKind | null;
    sessionId?: string | null;
    startedAt?: number;
  }): void {
    const { identity } = input;
    if (identity.pid <= 1 || identity.pid === this.#hostCorePid || identity.pid === this.#desktopUiPid) return;
    const targetId = buildProcessTargetId(identity);
    this.#ownedRoots.set(identity.pid, {
      targetId,
      identity,
      label: input.label?.trim() || identity.executable,
      command: identity.executable.slice(0, 256),
      cwd: normalizeWorkspacePath(input.cwd),
      agentKind: input.agentKind ?? null,
      sessionId: input.sessionId ?? null,
      sessionTitle: null,
      ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
      ownedByOrbis: true,
      source: "registered",
    });
  }

  async readSnapshot(forceFresh = false): Promise<HostResourceSnapshot> {
    if (forceFresh) this.#collector.invalidate();
    const [sample, serviceSources] = await Promise.all([
      this.#collector.sample(forceFresh ? 0 : 900),
      Promise.resolve(this.#sharedServices()),
    ]);
    return this.#buildSnapshot(sample, serviceSources);
  }

  async executeAction(
    requestId: string,
    action: HostResourceAction,
    allowAgent?: (kind: AgentKind) => boolean,
  ): Promise<HostResourcesActionResultMessage> {
    try {
      let terminatedCount = 0;
      const agentAllowed = (kind: AgentKind | null | undefined): boolean =>
        !allowAgent || !kind || allowAgent(kind);
      // Ensure `#ownedRoots` is reconciled against the current live system before acting.
      const currentSnapshot = await this.readSnapshot(false);

      switch (action.kind) {
        case "terminate_process": {
          const proc = currentSnapshot.processes.find(p => p.id === action.targetId || p.pid === action.pid);
          if (proc && !agentAllowed(proc.agentKind)) throw new Error("该进程不属于当前客户端可见范围");
          terminatedCount = await this.#terminateProcessTargets(currentSnapshot, [{ targetId: action.targetId, pid: action.pid }]);
          break;
        }
        case "terminate_processes": {
          const allowedTargets = action.targets.filter(t => {
            const proc = currentSnapshot.processes.find(p => p.id === t.targetId || p.pid === t.pid);
            return !proc || agentAllowed(proc.agentKind);
          });
          terminatedCount = await this.#terminateProcessTargets(currentSnapshot, allowedTargets);
          break;
        }
        case "terminate_session": {
          const targetSess = currentSnapshot.workspaces
            .flatMap(w => w.sessions)
            .find(s => s.id === action.sessionItemId || (action.runtimeId != null && s.runtimeId === action.runtimeId));
          if (targetSess && !agentAllowed(targetSess.agentKind)) {
            throw new Error("该会话不属于当前客户端可见范围");
          }
          terminatedCount = await this.#terminateSessionItem(currentSnapshot, action);
          break;
        }
        case "cleanup_orphans": {
          const orphanTargets = currentSnapshot.processes
            .filter(item => item.isOrphan && item.canTerminate && agentAllowed(item.agentKind))
            .map(item => ({ targetId: item.id, pid: item.pid }));
          terminatedCount = orphanTargets.length > 0
            ? await this.#terminateOwnedTargets(orphanTargets, { preserveDesktop: true })
            : 0;
          break;
        }
        case "terminate_all_managed": {
          const processTargets = currentSnapshot.processes
            .filter(item => item.canTerminate && item.kind !== "service" && agentAllowed(item.agentKind) && Boolean(this.#ownedRoots.get(item.pid)?.ownedByOrbis))
            .map(item => ({ targetId: item.id, pid: item.pid }));
          if (processTargets.length > 0) {
            terminatedCount += await this.#terminateOwnedTargets(processTargets, { preserveDesktop: true });
          }
          if (this.#closeSession) {
            for (const ws of currentSnapshot.workspaces) {
              for (const session of ws.sessions) {
                if (session.canTerminate && session.terminateMode === "session" && session.runtimeId && agentAllowed(session.agentKind)) {
                  const closed = await this.#closeSession({
                    runtimeId: session.runtimeId,
                    sessionId: session.sessionId,
                    agentKind: session.agentKind,
                  }).catch(() => false);
                  if (closed) terminatedCount += 1;
                }
              }
            }
          }
          break;
        }
        case "restart_service": {
          const svc = currentSnapshot.sharedServices.find(item => item.id === action.serviceId);
          if (svc && !agentAllowed(svc.agentKind)) throw new Error("该后台服务不属于当前客户端可见范围");
          if (!this.#restartService) throw new Error("当前运行模式不支持重启该后台服务");
          const ok = await this.#restartService(action.serviceId);
          if (!ok) throw new Error("重启后台服务未完成，请稍后重试");
          terminatedCount = 1;
          break;
        }
        case "terminate_service": {
          const svc = currentSnapshot.sharedServices.find(item => item.id === action.serviceId);
          if (svc && !agentAllowed(svc.agentKind)) throw new Error("该后台服务不属于当前客户端可见范围");
          if (!svc || !svc.canTerminate) {
            throw new Error(svc?.locality === "remote" ? "远程后台服务不在当前电脑上，无法直接结束" : "该后台服务当前无法直接结束");
          }
          terminatedCount = await this.#terminateServiceItem(svc);
          break;
        }
      }

      const snapshot = await this.readSnapshot(true);
      return {
        type: "host.resources.result",
        requestId,
        ok: true,
        terminatedCount,
        snapshot,
      };
    } catch (error) {
      const snapshot = await this.readSnapshot(true).catch(() => undefined);
      return {
        type: "host.resources.result",
        requestId,
        ok: false,
        terminatedCount: 0,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 512),
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    }
  }

  async #terminateServiceItem(svc: SharedServiceResourceItem): Promise<number> {
    const targetOwned = svc.pid !== null ? this.#ownedRoots.get(svc.pid) : undefined;
    let handledByHook = false;
    if (this.#terminateService) {
      handledByHook = await this.#terminateService(svc.id);
    }
    let killedCount = 0;
    if (targetOwned) {
      killedCount = await this.#terminateOwnedTargets(
        [{ targetId: targetOwned.targetId, pid: targetOwned.identity.pid }],
        { preserveDesktop: false },
      );
    }
    if ((handledByHook || killedCount > 0) && this.#afterTerminateService) {
      await this.#afterTerminateService(svc.id).catch(() => undefined);
    }
    if (!handledByHook && killedCount === 0) {
      throw new Error("结束后台服务未完成，请稍后重试");
    }
    return Math.max(killedCount, handledByHook ? 1 : 0);
  }

  async #terminateProcessTargets(
    snapshot: HostResourceSnapshot,
    targets: readonly { targetId: string; pid: number }[],
  ): Promise<number> {
    let terminated = 0;
    const directTargets: { targetId: string; pid: number }[] = [];
    const handledServices = new Set<string>();

    for (const target of targets) {
      if (target.pid <= 1 || target.pid === this.#hostCorePid || target.pid === this.#desktopUiPid) {
        throw new Error("拒绝结束 Orbis 核心或界面进程");
      }
      const owned = this.#ownedRoots.get(target.pid);
      if (!owned || owned.targetId !== target.targetId) {
        continue;
      }
      const svc = snapshot.sharedServices.find(item => item.pid === target.pid && item.canTerminate);
      if (svc) {
        if (!handledServices.has(svc.id)) {
          handledServices.add(svc.id);
          terminated += await this.#terminateServiceItem(svc);
        }
        continue;
      }
      directTargets.push(target);
    }

    if (directTargets.length > 0) {
      terminated += await this.#terminateOwnedTargets(directTargets, { preserveDesktop: false });
    }
    return terminated;
  }

  async #terminateSessionItem(
    snapshot: HostResourceSnapshot,
    action: Extract<HostResourceAction, { kind: "terminate_session" }>,
  ): Promise<number> {
    const allSessions = snapshot.workspaces.flatMap(ws => ws.sessions);
    const matched = allSessions.find(item => item.id === action.sessionItemId)
      ?? (action.runtimeId ? allSessions.find(item => item.runtimeId === action.runtimeId) : undefined);
    if (!matched || !matched.canTerminate) {
      throw new Error("该会话已结束或不支持直接关闭");
    }
    if (matched.terminateMode === "process" && matched.pid !== null) {
      const owned = this.#ownedRoots.get(matched.pid);
      if (owned) {
        const count = await this.#terminateOwnedTargets(
          [{ targetId: owned.targetId, pid: matched.pid }],
          { preserveDesktop: false },
        );
        if (matched.runtimeId && this.#closeSession) {
          await this.#closeSession({
            runtimeId: matched.runtimeId,
            sessionId: matched.sessionId,
            agentKind: matched.agentKind,
          }).catch(() => false);
        }
        return count;
      }
    }
    if (matched.runtimeId && this.#closeSession) {
      const ok = await this.#closeSession({
        runtimeId: matched.runtimeId,
        sessionId: matched.sessionId,
        agentKind: matched.agentKind,
      }).catch(() => false);
      if (ok) return 1;
      if (matched.pid !== null) {
        const owned = this.#ownedRoots.get(matched.pid);
        if (owned) {
          return await this.#terminateOwnedTargets(
            [{ targetId: owned.targetId, pid: matched.pid }],
            { preserveDesktop: false },
          );
        }
      }
      throw new Error("关闭会话未完成，请在电脑端检查会话状态");
    }
    if (matched.pid !== null) {
      const owned = this.#ownedRoots.get(matched.pid);
      if (owned) {
        return await this.#terminateOwnedTargets(
          [{ targetId: owned.targetId, pid: matched.pid }],
          { preserveDesktop: false },
        );
      }
    }
    throw new Error("无法定位可安全结束的会话进程");
  }

  async #terminateOwnedTargets(
    targets: readonly { targetId: string; pid: number }[],
    options: { preserveDesktop?: boolean } = {},
  ): Promise<number> {
    const liveRows = await this.#liveTable();
    const byPid = new Map(liveRows.map(row => [row.pid, row]));
    const verified: ProcessIdentity[] = [];

    for (const target of targets) {
      if (target.pid <= 1 || target.pid === this.#hostCorePid || target.pid === this.#desktopUiPid) {
        throw new Error("拒绝结束 Orbis 核心或界面进程");
      }
      const owned = this.#ownedRoots.get(target.pid);
      if (!owned || owned.targetId !== target.targetId) {
        continue;
      }
      const current = byPid.get(target.pid);
      if (!current || !sameProcess(owned.identity, current)) {
        this.#ownedRoots.delete(target.pid);
        this.#spawner?.forget(target.pid);
        continue;
      }
      verified.push(owned.identity);
    }

    if (verified.length === 0) return 0;

    const preserveDesktop = options.preserveDesktop ?? true;
    const ownedMap = new Map(verified.map(row => [row.pid, row]));
    const preserve = preserveDesktop && this.#stateDir
      ? preserveDshDesktop(this.#stateDir, ownedMap, undefined, this.#readCommand)
      : undefined;

    await this.#stopProcesses(verified, preserve);
    for (const row of verified) {
      this.#ownedRoots.delete(row.pid);
      this.#spawner?.forget(row.pid);
    }
    this.#collector.invalidate();
    return verified.length;
  }

  async #buildSnapshot(
    sample: HostSystemSample,
    serviceSources: readonly ResourceSharedServiceSource[],
  ): Promise<HostResourceSnapshot> {
    const byPid = new Map<number, SampledProcess>();
    for (const proc of sample.processes) {
      byPid.set(proc.pid, proc);
    }

    const childrenByPid = new Map<number, SampledProcess[]>();
    for (const proc of sample.processes) {
      const parent = byPid.get(proc.parent);
      if (parent && isProcessChild(parent, proc)) {
        const list = childrenByPid.get(parent.pid) ?? [];
        list.push(proc);
        childrenByPid.set(parent.pid, list);
      }
    }

    const runtimeList = this.#runtimes();
    const spawnedList = this.#spawner?.running ?? [];

    // Map sessionId -> spawned record first so wrapper-launched runtimes (e.g. Windows PowerShell -> node pi)
    // resolve to their owned root PID rather than splitting the subtree or creating a duplicate child root.
    const spawnedBySessionId = new Map<string, typeof spawnedList[number]>();
    for (const sp of spawnedList) {
      if (sp.sessionId && byPid.has(sp.pid)) {
        spawnedBySessionId.set(sp.sessionId, sp);
      }
    }

    const activeReportedLocalPids = new Set<number>();
    for (const sp of spawnedList) activeReportedLocalPids.add(sp.pid);
    for (const rt of runtimeList) {
      const matchedSpawn = rt.sessionId ? spawnedBySessionId.get(rt.sessionId) : undefined;
      const rootPid = matchedSpawn?.pid ?? rt.pid;
      if (rootPid !== undefined && rt.locality !== "remote") activeReportedLocalPids.add(rootPid);
    }
    for (const svc of serviceSources) {
      if (svc.pid !== null && svc.locality !== "remote") activeReportedLocalPids.add(svc.pid);
    }

    // Prune stale owned roots whose OS process exited, had its PID recycled,
    // or was an externally launched process that detached from Orbis (never turn external processes into Orbis orphans).
    for (const [pid, record] of this.#ownedRoots) {
      const live = byPid.get(pid);
      if (!live || !sameProcess(record.identity, live) || (!record.ownedByOrbis && !activeReportedLocalPids.has(pid))) {
        this.#ownedRoots.delete(pid);
        this.#commandCache.delete(record.targetId);
      }
    }
    if (this.#commandCache.size > 256) {
      this.#commandCache.clear();
    }

    // Register / refresh owned roots from SessionSpawner.
    for (const spawned of spawnedList) {
      const live = byPid.get(spawned.pid);
      if (!live || spawned.pid === this.#hostCorePid || spawned.pid === this.#desktopUiPid) continue;
      const targetId = buildProcessTargetId(live);
      const command = await this.#cachedCommand(targetId, live);
      this.#ownedRoots.set(live.pid, {
        targetId,
        identity: { pid: live.pid, parent: live.parent, started: live.started, executable: live.executable },
        label: live.label || spawned.agentKind,
        command,
        cwd: normalizeWorkspacePath(spawned.cwd),
        agentKind: spawned.agentKind,
        sessionId: spawned.sessionId ?? null,
        sessionTitle: null,
        startedAt: spawned.startedAt,
        ownedByOrbis: true,
        source: "spawner",
      });
    }

    // Register / refresh all live local runtime processes (whether spawned by Orbis or user-launched on this computer).
    for (const rt of runtimeList) {
      if (rt.sessionId && spawnedBySessionId.has(rt.sessionId)) continue;
      if (rt.pid === undefined || rt.locality === "remote") continue;
      const live = byPid.get(rt.pid);
      if (!live || rt.pid === this.#hostCorePid || rt.pid === this.#desktopUiPid) continue;
      const targetId = buildProcessTargetId(live);
      const command = await this.#cachedCommand(targetId, live);
      const prior = this.#ownedRoots.get(live.pid);
      this.#ownedRoots.set(live.pid, {
        targetId,
        identity: { pid: live.pid, parent: live.parent, started: live.started, executable: live.executable },
        label: live.label || rt.agentKind,
        command,
        cwd: normalizeWorkspacePath(rt.cwd) ?? prior?.cwd ?? null,
        agentKind: rt.agentKind,
        sessionId: rt.sessionId ?? prior?.sessionId ?? null,
        sessionTitle: rt.title,
        ...(rt.startedAt !== undefined ? { startedAt: rt.startedAt } : prior?.startedAt !== undefined ? { startedAt: prior.startedAt } : {}),
        ownedByOrbis: Boolean(prior?.ownedByOrbis || rt.ownedProcess),
        source: prior?.source ?? "claude",
      });
    }

    // Register / refresh all live local shared service roots (both Orbis-launched and user-launched local services).
    for (const svc of serviceSources) {
      if (svc.pid === null || svc.locality === "remote") continue;
      const live = byPid.get(svc.pid);
      if (!live || svc.pid === this.#hostCorePid || svc.pid === this.#desktopUiPid) continue;
      const targetId = buildProcessTargetId(live);
      const command = await this.#cachedCommand(targetId, live);
      const prior = this.#ownedRoots.get(live.pid);
      this.#ownedRoots.set(live.pid, {
        targetId,
        identity: { pid: live.pid, parent: live.parent, started: live.started, executable: live.executable },
        label: svc.label,
        command,
        cwd: null,
        agentKind: svc.agentKind,
        sessionId: null,
        sessionTitle: null,
        ownedByOrbis: Boolean(prior?.ownedByOrbis || svc.ownedProcess),
        source: "service",
      });
    }



    // Collect all claimed non-Host roots so Host Core / Desktop UI subtrees never double-count them.
    const nonHostRootPids = new Set<number>();
    for (const pid of this.#ownedRoots.keys()) nonHostRootPids.add(pid);
    for (const rt of runtimeList) {
      const matchedSpawn = rt.sessionId ? spawnedBySessionId.get(rt.sessionId) : undefined;
      const rootPid = matchedSpawn?.pid ?? rt.pid;
      if (rootPid !== undefined && byPid.has(rootPid)) nonHostRootPids.add(rootPid);
    }
    for (const svc of serviceSources) if (svc.pid !== null && byPid.has(svc.pid)) nonHostRootPids.add(svc.pid);

    // 1. Build Host Self breakdown (`桌面界面` + `Host 核心` + `辅助子进程`).
    const hostSelf = this.#computeHostSelf(byPid, childrenByPid, nonHostRootPids);

    // 2. Build Shared Services list.
    const activeServicePids = new Set<number>();
    const serviceIdByPid = new Map<number, string>();
    const serviceIdByKind = new Map<AgentKind, string>();
    const serviceLocalityByKind = new Map<AgentKind, ResourceLocality>();
    const sharedServices: SharedServiceResourceItem[] = [];
    for (const svc of serviceSources.slice(0, MAX_SHARED_SERVICES)) {
      const hasLivePid = svc.pid !== null && byPid.has(svc.pid);
      const svcLocality: ResourceLocality | undefined = svc.locality
        ?? (hasLivePid || svc.status === "attached" || alwaysLocalAgentKind(svc.agentKind) ? "local" : undefined);
      if (hasLivePid && svc.pid !== null) {
        activeServicePids.add(svc.pid);
        serviceIdByPid.set(svc.pid, svc.id);
      }
      if (!serviceIdByKind.has(svc.agentKind)) {
        serviceIdByKind.set(svc.agentKind, svc.id);
      }
      if (svcLocality && !serviceLocalityByKind.has(svc.agentKind)) {
        serviceLocalityByKind.set(svc.agentKind, svcLocality);
      }
      const otherRoots = new Set<number>();
      for (const candidate of nonHostRootPids) {
        if (candidate !== svc.pid) otherRoots.add(candidate);
      }
      const metrics = hasLivePid && svc.pid !== null
        ? computeSubtree(svc.pid, byPid, childrenByPid, otherRoots)
        : { pidCount: 0, cpuPercent: 0, memoryBytes: 0 };
      sharedServices.push({
        id: svc.id,
        agentKind: svc.agentKind,
        label: svc.label.slice(0, 128),
        pid: hasLivePid ? svc.pid : null,
        pidCount: metrics.pidCount,
        status: svc.status,
        ...(svcLocality ? { locality: svcLocality } : {}),
        cpuPercent: metrics.cpuPercent,
        memoryBytes: metrics.memoryBytes,
        ...(metrics.privateBytes === undefined ? {} : { privateBytes: metrics.privateBytes }),
        canTerminate: svcLocality !== "remote" && (
          (hasLivePid && svc.pid !== null && this.#ownedRoots.has(svc.pid))
          || (svc.canTerminate && Boolean(this.#terminateService))
        ),
        canRestart: svc.canRestart && Boolean(this.#restartService),
      });
    }

    // 3. Match runtimes & spawned processes to build Sessions and ManagedProcesses.
    const activeSessionPids = new Set<number>();
    const activeSessionIds = new Set<string>();
    const sessionsByWorkspace = new Map<string, SessionResourceItem[]>();

    const representedSpawnPids = new Set<number>();
    for (const rt of runtimeList) {
      if (rt.sessionId) activeSessionIds.add(rt.sessionId);
      const matchedSpawn = rt.sessionId ? spawnedBySessionId.get(rt.sessionId) : undefined;
      const effectivePid = matchedSpawn?.pid ?? rt.pid ?? null;
      const hasLivePid = effectivePid !== null && byPid.has(effectivePid);
      const pid = hasLivePid ? effectivePid : null;
      if (pid !== null) {
        activeSessionPids.add(pid);
        representedSpawnPids.add(pid);
        const existingOwned = this.#ownedRoots.get(pid);
        if (existingOwned) {
          existingOwned.sessionTitle = rt.title;
          if (!existingOwned.sessionId && rt.sessionId) existingOwned.sessionId = rt.sessionId;
          if (!existingOwned.cwd && rt.cwd) existingOwned.cwd = normalizeWorkspacePath(rt.cwd);
        }
      }

      const otherRoots = new Set<number>();
      for (const candidate of nonHostRootPids) {
        if (candidate !== pid) otherRoots.add(candidate);
      }
      // Do not fold a shared daemon's whole memory into every thread running inside that shared daemon.
      const isSharedDaemonPid = pid !== null && activeServicePids.has(pid);
      const serviceId = isSharedDaemonPid && pid !== null
        ? (serviceIdByPid.get(pid) ?? serviceIdByKind.get(rt.agentKind) ?? null)
        : pid === null
          ? (serviceIdByKind.get(rt.agentKind) ?? null)
          : null;
      const metrics = pid !== null && !isSharedDaemonPid
        ? computeSubtree(pid, byPid, childrenByPid, otherRoots)
        : { pidCount: 0, cpuPercent: 0, memoryBytes: 0 };

      const ownsOsProcess = pid !== null && !isSharedDaemonPid && Boolean(this.#ownedRoots.get(pid)?.ownedByOrbis);
      const canCloseViaSession = Boolean(rt.canCloseSession && this.#closeSession);
      const canKillLocalProcess = pid !== null && !isSharedDaemonPid && this.#ownedRoots.has(pid);
      const terminateMode = ownsOsProcess ? "process" : canCloseViaSession ? "session" : canKillLocalProcess ? "process" : "none";

      const sessionLocality: ResourceLocality | undefined = rt.locality
        ?? serviceLocalityByKind.get(rt.agentKind)
        ?? (pid !== null || alwaysLocalAgentKind(rt.agentKind) ? "local" : undefined);

      const workspaceCwd = normalizeWorkspacePath(rt.cwd) ?? UNATTRIBUTED_WORKSPACE_ID;
      const list = sessionsByWorkspace.get(workspaceCwd) ?? [];
      if (list.length < MAX_SESSIONS_PER_WORKSPACE) {
        list.push({
          id: `session:${rt.runtimeId}`,
          runtimeId: rt.runtimeId,
          sessionId: rt.sessionId,
          agentKind: rt.agentKind,
          ...(serviceId ? { serviceId } : {}),
          ...(sessionLocality ? { locality: sessionLocality } : {}),
          title: (rt.title.trim() || rt.agentKind).slice(0, 256),
          cwd: rt.cwd || "/",
          status: rt.status,
          pid: isSharedDaemonPid ? null : pid,
          pidCount: metrics.pidCount,
          cpuPercent: metrics.cpuPercent,
          memoryBytes: metrics.memoryBytes,
          ...(metrics.privateBytes === undefined ? {} : { privateBytes: metrics.privateBytes }),
          ...(rt.startedAt !== undefined
            ? { startedAt: rt.startedAt }
            : matchedSpawn?.startedAt !== undefined ? { startedAt: matchedSpawn.startedAt } : {}),
          canTerminate: terminateMode !== "none",
          terminateMode,
        });
        sessionsByWorkspace.set(workspaceCwd, list);
      }
    }

    // Spawned processes that have NOT yet connected a runtime (starting / standalone TUI) still appear as session rows or process rows!
    for (const sp of spawnedList) {
      if (representedSpawnPids.has(sp.pid) || !byPid.has(sp.pid)) continue;
      if (sp.sessionId && activeSessionIds.has(sp.sessionId)) continue;
      // Treat freshly spawned (<15s) TUI/headless agent as "starting" session; older disconnected ones become orphan processes!
      const ageMs = sample.timestamp - sp.startedAt;
      if (ageMs < 15_000) {
        activeSessionPids.add(sp.pid);
        const otherRoots = new Set<number>();
        for (const candidate of nonHostRootPids) if (candidate !== sp.pid) otherRoots.add(candidate);
        const metrics = computeSubtree(sp.pid, byPid, childrenByPid, otherRoots);
        const workspaceCwd = normalizeWorkspacePath(sp.cwd) ?? UNATTRIBUTED_WORKSPACE_ID;
        const list = sessionsByWorkspace.get(workspaceCwd) ?? [];
        if (list.length < MAX_SESSIONS_PER_WORKSPACE) {
          list.push({
            id: `spawn:${sp.pid}`,
            runtimeId: null,
            sessionId: sp.sessionId ?? null,
            agentKind: sp.agentKind,
            locality: "local",
            title: `${sp.agentKind.toUpperCase()} (${sp.spawnMode === "tui" ? "终端" : "后台"})`,
            cwd: sp.cwd,
            status: "starting",
            pid: sp.pid,
            pidCount: metrics.pidCount,
            cpuPercent: metrics.cpuPercent,
            memoryBytes: metrics.memoryBytes,
            ...(metrics.privateBytes === undefined ? {} : { privateBytes: metrics.privateBytes }),
            startedAt: sp.startedAt,
            canTerminate: this.#ownedRoots.has(sp.pid),
            terminateMode: this.#ownedRoots.has(sp.pid) ? "process" : "none",
          });
          sessionsByWorkspace.set(workspaceCwd, list);
        }
      }
    }

    // 4. Build ManagedProcessItem[] across all owned roots (both bound & orphan) for the `进程` tab and workspace trees.
    const processesByWorkspace = new Map<string, ManagedProcessItem[]>();
    const allManagedProcesses: ManagedProcessItem[] = [];
    let orphanCount = 0;

    for (const [pid, owned] of this.#ownedRoots) {
      const live = byPid.get(pid);
      if (!live) continue;
      const otherRoots = new Set<number>();
      for (const candidate of nonHostRootPids) if (candidate !== pid) otherRoots.add(candidate);
      const metrics = computeSubtree(pid, byPid, childrenByPid, otherRoots);

      const isService = activeServicePids.has(pid) || owned.source === "service";
      const isBoundSession = activeSessionPids.has(pid)
        || (owned.sessionId !== null && activeSessionIds.has(owned.sessionId));
      const isOrphan = owned.ownedByOrbis && !isService && !isBoundSession;
      if (isOrphan) orphanCount += 1;

      const kind: ManagedProcessKind = isService
        ? "service"
        : isOrphan
          ? "orphan"
          : owned.source === "spawner"
            ? "terminal"
            : "agent";

      const procItem: ManagedProcessItem = {
        id: owned.targetId,
        pid,
        ppid: live.parent,
        label: owned.label.slice(0, 128),
        command: (owned.command || live.executable).slice(0, 256),
        cwd: owned.cwd,
        agentKind: owned.agentKind,
        sessionId: owned.sessionId,
        sessionTitle: isBoundSession ? (owned.sessionTitle ?? null) : null,
        kind,
        isOrphan,
        pidCount: Math.max(1, metrics.pidCount),
        cpuPercent: metrics.cpuPercent,
        memoryBytes: metrics.memoryBytes,
        ...(metrics.privateBytes === undefined ? {} : { privateBytes: metrics.privateBytes }),
        ...(owned.startedAt === undefined ? {} : { startedAt: owned.startedAt }),
        canTerminate: !isService || sharedServices.some(s => s.pid === pid && s.canTerminate),
      };

      allManagedProcesses.push(procItem);

      // In the `资源` workspace tree, avoid duplicating processes already shown as active session rows,
      // unless they are orphan / standalone terminal processes!
      if (!isService && !isBoundSession) {
        const wsKey = owned.cwd ?? UNATTRIBUTED_WORKSPACE_ID;
        const wsProcs = processesByWorkspace.get(wsKey) ?? [];
        if (wsProcs.length < MAX_PROCESSES_PER_WORKSPACE) {
          wsProcs.push(procItem);
          processesByWorkspace.set(wsKey, wsProcs);
        }
      }
    }

    allManagedProcesses.sort((a, b) => {
      if (a.isOrphan !== b.isOrphan) return a.isOrphan ? -1 : 1;
      if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes;
      return b.cpuPercent - a.cpuPercent;
    });

    // 5. Assemble WorkspaceResourceGroup[] with deduplicated metrics and Sparkline history.
    const rawKeysByGroup = new Map<string, string[]>();
    for (const rawKey of [...sessionsByWorkspace.keys(), ...processesByWorkspace.keys()]) {
      const groupKey = rawKey === UNATTRIBUTED_WORKSPACE_ID ? rawKey : workspacePathKey(rawKey);
      const list = rawKeysByGroup.get(groupKey);
      if (list) {
        if (!list.includes(rawKey)) list.push(rawKey);
      } else {
        rawKeysByGroup.set(groupKey, [rawKey]);
      }
    }
    const workspaces: WorkspaceResourceGroup[] = [];

    for (const [groupKey, rawKeys] of rawKeysByGroup) {
      const wsKey =
        groupKey === UNATTRIBUTED_WORKSPACE_ID
          ? UNATTRIBUTED_WORKSPACE_ID
          : (pickPreferredWorkspaceCwd(rawKeys) ?? rawKeys[0]!);
      const sessions = rawKeys
        .flatMap(k => sessionsByWorkspace.get(k) ?? [])
        .slice(0, MAX_SESSIONS_PER_WORKSPACE)
        .sort((a, b) => b.memoryBytes - a.memoryBytes);
      const processes = rawKeys
        .flatMap(k => processesByWorkspace.get(k) ?? [])
        .slice(0, MAX_PROCESSES_PER_WORKSPACE)
        .sort((a, b) => b.memoryBytes - a.memoryBytes);
      if (sessions.length === 0 && processes.length === 0) continue;

      let cpuPercent = 0;
      let memoryBytes = 0;
      let privateBytes = 0;
      let hasPrivate = false;
      const countedPids = new Set<number>();

      for (const s of sessions) {
        if (s.pid !== null) {
          if (countedPids.has(s.pid)) continue;
          countedPids.add(s.pid);
        }
        cpuPercent += s.cpuPercent;
        memoryBytes += s.memoryBytes;
        if (s.privateBytes !== undefined) {
          privateBytes += s.privateBytes;
          hasPrivate = true;
        }
      }
      for (const p of processes) {
        if (countedPids.has(p.pid)) continue;
        countedPids.add(p.pid);
        cpuPercent += p.cpuPercent;
        memoryBytes += p.memoryBytes;
        if (p.privateBytes !== undefined) {
          privateBytes += p.privateBytes;
          hasPrivate = true;
        }
      }

      const isUnattributed = wsKey === UNATTRIBUTED_WORKSPACE_ID;
      const history = pushHistory(this.#workspaceHistory, groupKey, memoryBytes);
      workspaces.push({
        id: wsKey,
        cwd: isUnattributed ? "" : wsKey,
        name: isUnattributed ? "unattributed" : workspaceDisplayName(wsKey),
        isUnattributed,
        cpuPercent: roundCpu(cpuPercent),
        memoryBytes,
        ...(hasPrivate ? { privateBytes } : {}),
        history,
        sessions,
        processes,
      });
    }

    workspaces.sort((a, b) => {
      if (a.isUnattributed !== b.isUnattributed) return a.isUnattributed ? 1 : -1;
      if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes;
      return a.name.localeCompare(b.name);
    });

    // Prune stale workspace history keys so memory stays strictly bounded.
    for (const key of this.#workspaceHistory.keys()) {
      if (!rawKeysByGroup.has(key)) this.#workspaceHistory.delete(key);
    }

    // 5b. Assemble AgentResourceGroup[] (per-Agent breakdown combining shared services + sessions + terminal group).
    const servicesByAgent = new Map<AgentKind, SharedServiceResourceItem[]>();
    for (const svc of sharedServices) {
      const list = servicesByAgent.get(svc.agentKind) ?? [];
      if (list.length < MAX_SERVICES_PER_AGENT) { list.push(svc); servicesByAgent.set(svc.agentKind, list); }
    }
    const sessionsByAgent = new Map<AgentKind, SessionResourceItem[]>();
    const botSessions: SessionResourceItem[] = [];
    for (const wsSessions of sessionsByWorkspace.values()) {
      for (const s of wsSessions) {
        if (s.runtimeId !== null && isBotRuntimeId(s.runtimeId)) {
          if (botSessions.length < MAX_SESSIONS_PER_WORKSPACE) botSessions.push(s);
          continue;
        }
        const list = sessionsByAgent.get(s.agentKind) ?? [];
        if (list.length < MAX_SESSIONS_PER_WORKSPACE) { list.push(s); sessionsByAgent.set(s.agentKind, list); }
      }
    }
    const terminalProcesses: ManagedProcessItem[] = [];
    for (const wsProcs of processesByWorkspace.values()) {
      for (const p of wsProcs) terminalProcesses.push(p);
    }
    const agentKinds = new Set<AgentKind>([...servicesByAgent.keys(), ...sessionsByAgent.keys()]);
    const agentHistoryKeys = new Set<string>();
    const agents: AgentResourceGroup[] = [];

    if (botSessions.length > 0) {
      botSessions.sort((a, b) => {
        if ((a.status === "running") !== (b.status === "running")) return a.status === "running" ? -1 : 1;
        if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes;
        return a.title.localeCompare(b.title);
      });
      const botHistoryKey = "agent:orbisBot";
      agentHistoryKeys.add(botHistoryKey);
      agents.push({
        id: botHistoryKey,
        agentKind: null,
        label: "Orbis Bot",
        isTerminalGroup: false,
        locality: "local",
        cpuPercent: 0,
        memoryBytes: 0,
        history: pushHistory(this.#agentHistory, botHistoryKey, 0),
        services: [],
        sessions: botSessions,
        processes: [],
      });
    }

    for (const kind of agentKinds) {
      const services = servicesByAgent.get(kind) ?? [];
      const sessions = (sessionsByAgent.get(kind) ?? []).sort((a, b) => {
        if ((a.status === "running") !== (b.status === "running")) return a.status === "running" ? -1 : 1;
        if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes;
        return a.title.localeCompare(b.title);
      });
      if (services.length === 0 && sessions.length === 0) continue;

      let cpuPercent = 0;
      let memoryBytes = 0;
      let privateBytes = 0;
      let hasPrivate = false;
      const countedPids = new Set<number>();

      for (const svc of services) {
        if (svc.pid !== null) {
          if (countedPids.has(svc.pid)) continue;
          countedPids.add(svc.pid);
        }
        cpuPercent += svc.cpuPercent;
        memoryBytes += svc.memoryBytes;
        if (svc.privateBytes !== undefined) {
          privateBytes += svc.privateBytes;
          hasPrivate = true;
        }
      }
      for (const s of sessions) {
        if (s.pid !== null) {
          if (countedPids.has(s.pid)) continue;
          countedPids.add(s.pid);
        }
        cpuPercent += s.cpuPercent;
        memoryBytes += s.memoryBytes;
        if (s.privateBytes !== undefined) {
          privateBytes += s.privateBytes;
          hasPrivate = true;
        }
      }

      const hasLocalEvidence = countedPids.size > 0
        || services.some(svc => svc.locality === "local" || svc.status === "attached")
        || sessions.some(s => s.locality === "local");
      const hasRemoteEvidence = services.some(svc => svc.locality === "remote")
        || sessions.some(s => s.locality === "remote");
      const groupLocality: ResourceLocality | undefined = hasLocalEvidence
        ? "local"
        : hasRemoteEvidence
          ? "remote"
          : alwaysLocalAgentKind(kind) ? "local" : undefined;

      const historyKey = `agent:${kind}`;
      agentHistoryKeys.add(historyKey);
      agents.push({
        id: historyKey,
        agentKind: kind,
        label: agentDisplayLabel(kind),
        isTerminalGroup: false,
        ...(groupLocality ? { locality: groupLocality } : {}),
        cpuPercent: roundCpu(cpuPercent),
        memoryBytes,
        ...(hasPrivate ? { privateBytes } : {}),
        history: pushHistory(this.#agentHistory, historyKey, memoryBytes),
        services,
        sessions,
        processes: [],
      });
    }

    if (terminalProcesses.length > 0) {
      terminalProcesses.sort((a, b) => {
        if (a.isOrphan !== b.isOrphan) return a.isOrphan ? -1 : 1;
        if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes;
        return b.cpuPercent - a.cpuPercent;
      });
      let cpuPercent = 0;
      let memoryBytes = 0;
      let privateBytes = 0;
      let hasPrivate = false;
      const countedPids = new Set<number>();
      for (const p of terminalProcesses) {
        if (countedPids.has(p.pid)) continue;
        countedPids.add(p.pid);
        cpuPercent += p.cpuPercent;
        memoryBytes += p.memoryBytes;
        if (p.privateBytes !== undefined) {
          privateBytes += p.privateBytes;
          hasPrivate = true;
        }
      }
      agentHistoryKeys.add(TERMINAL_AGENT_GROUP_ID);
      agents.push({
        id: TERMINAL_AGENT_GROUP_ID,
        agentKind: null,
        label: "终端与孤儿进程",
        isTerminalGroup: true,
        cpuPercent: roundCpu(cpuPercent),
        memoryBytes,
        ...(hasPrivate ? { privateBytes } : {}),
        history: pushHistory(this.#agentHistory, TERMINAL_AGENT_GROUP_ID, memoryBytes),
        services: [],
        sessions: [],
        processes: terminalProcesses.slice(0, MAX_PROCESSES_PER_WORKSPACE),
      });
    }

    agents.sort((a, b) => {
      if (a.isTerminalGroup !== b.isTerminalGroup) return a.isTerminalGroup ? 1 : -1;
      if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes;
      if (b.cpuPercent !== a.cpuPercent) return b.cpuPercent - a.cpuPercent;
      return a.label.localeCompare(b.label);
    });

    for (const key of this.#agentHistory.keys()) {
      if (!agentHistoryKeys.has(key)) this.#agentHistory.delete(key);
    }

    // 6. Compute Owner Split & System Memory Summary (Orca 3-way split: Host / Agent / Terminal).
    const hostBytes = hostSelf.total.memoryBytes;
    let agentBytes = 0;
    let terminalBytes = 0;
    let trackedCommitted = hostSelf.total.privateBytes ?? 0;
    let hasCommitted = hostSelf.total.privateBytes !== undefined;
    let totalCpuPercent = hostSelf.total.cpuPercent;

    const splitCountedPids = new Set<number>();
    for (const svc of sharedServices) {
      if (svc.pid !== null) {
        if (splitCountedPids.has(svc.pid)) continue;
        splitCountedPids.add(svc.pid);
      }
      agentBytes += svc.memoryBytes;
      totalCpuPercent += svc.cpuPercent;
      if (svc.privateBytes !== undefined) {
        trackedCommitted += svc.privateBytes;
        hasCommitted = true;
      }
    }
    for (const ws of workspaces) {
      for (const s of ws.sessions) {
        if (s.pid !== null) {
          if (splitCountedPids.has(s.pid)) continue;
          splitCountedPids.add(s.pid);
        }
        agentBytes += s.memoryBytes;
        totalCpuPercent += s.cpuPercent;
        if (s.privateBytes !== undefined) {
          trackedCommitted += s.privateBytes;
          hasCommitted = true;
        }
      }
      for (const p of ws.processes) {
        if (splitCountedPids.has(p.pid)) continue;
        splitCountedPids.add(p.pid);
        terminalBytes += p.memoryBytes;
        totalCpuPercent += p.cpuPercent;
        if (p.privateBytes !== undefined) {
          trackedCommitted += p.privateBytes;
          hasCommitted = true;
        }
      }
    }

    const trackedBytes = hostBytes + agentBytes + terminalBytes;
    const usedBytes = Math.max(0, sample.totalBytes - sample.availableBytes);
    const usedRatio = Math.max(0, Math.min(1, sample.totalBytes > 0 ? usedBytes / sample.totalBytes : 0));

    const truncated = workspaces.length > MAX_WORKSPACES
      || agents.length > MAX_AGENT_GROUPS
      || allManagedProcesses.length > MAX_FLAT_PROCESSES;

    return {
      timestamp: sample.timestamp,
      platform: sample.platform,
      summary: {
        metricKind: sample.metricKind,
        trackedBytes,
        totalBytes: sample.totalBytes,
        availableBytes: sample.availableBytes,
        usedBytes,
        usedRatio: Math.round(usedRatio * 1000) / 1000,
        ...(hasCommitted ? { committedBytes: trackedCommitted } : {}),
        cpuCores: sample.cpuCores,
        totalCpuPercent: roundCpu(totalCpuPercent),
        loadAvg1m: sample.loadAvg1m,
        ownerSplit: {
          hostBytes,
          agentBytes,
          terminalBytes,
        },
      },
      hostSelf,
      agents: agents.slice(0, MAX_AGENT_GROUPS),
      workspaces: workspaces.slice(0, MAX_WORKSPACES),
      sharedServices,
      processes: allManagedProcesses.slice(0, MAX_FLAT_PROCESSES),
      orphanCount,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  #computeHostSelf(
    byPid: ReadonlyMap<number, SampledProcess>,
    childrenByPid: ReadonlyMap<number, readonly SampledProcess[]>,
    nonHostRootPids: ReadonlySet<number>,
  ) {
    const coreRow = byPid.get(this.#hostCorePid);
    const uiCandidate = this.#desktopUiPid !== undefined ? byPid.get(this.#desktopUiPid) : undefined;
    const validUi = uiCandidate && (!coreRow || isProcessChild(uiCandidate, coreRow)) ? uiCandidate : undefined;

    const coreSlice: HostSelfSlice = coreRow
      ? {
          pid: coreRow.pid,
          pidCount: 1,
          cpuPercent: coreRow.cpuPercent,
          memoryBytes: coreRow.memoryBytes,
          ...(coreRow.privateBytes === undefined ? {} : { privateBytes: coreRow.privateBytes }),
        }
      : { pid: this.#hostCorePid, pidCount: 0, cpuPercent: 0, memoryBytes: 0 };

    // Helpers = descendants of Host Core that are NOT claimed by nonHostRootPids.
    const coreSubtree = computeSubtree(this.#hostCorePid, byPid, childrenByPid, nonHostRootPids);
    const helperPidCount = Math.max(0, coreSubtree.pidCount - coreSlice.pidCount);
    const helperCpu = roundCpu(Math.max(0, coreSubtree.cpuPercent - coreSlice.cpuPercent));
    const helperMem = Math.max(0, coreSubtree.memoryBytes - coreSlice.memoryBytes);
    const helperPrivate = coreSubtree.privateBytes !== undefined
      ? Math.max(0, coreSubtree.privateBytes - (coreSlice.privateBytes ?? 0))
      : undefined;

    const helpersSlice: HostSelfSlice = {
      pidCount: helperPidCount,
      cpuPercent: helperCpu,
      memoryBytes: helperMem,
      ...(helperPrivate === undefined ? {} : { privateBytes: helperPrivate }),
    };

    let uiSlice: HostSelfSlice | undefined;
    if (validUi) {
      const uiExcluded = new Set<number>(nonHostRootPids);
      uiExcluded.add(this.#hostCorePid);
      const uiMetrics = computeSubtree(validUi.pid, byPid, childrenByPid, uiExcluded);
      uiSlice = {
        pid: validUi.pid,
        pidCount: uiMetrics.pidCount,
        cpuPercent: uiMetrics.cpuPercent,
        memoryBytes: uiMetrics.memoryBytes,
        ...(uiMetrics.privateBytes === undefined ? {} : { privateBytes: uiMetrics.privateBytes }),
      };
    }

    const totalMem = coreSlice.memoryBytes + helpersSlice.memoryBytes + (uiSlice?.memoryBytes ?? 0);
    const totalCpu = roundCpu(coreSlice.cpuPercent + helpersSlice.cpuPercent + (uiSlice?.cpuPercent ?? 0));
    const totalPids = coreSlice.pidCount + helpersSlice.pidCount + (uiSlice?.pidCount ?? 0);
    const hasPrivate = coreSlice.privateBytes !== undefined || helpersSlice.privateBytes !== undefined || uiSlice?.privateBytes !== undefined;
    const totalPrivate = (coreSlice.privateBytes ?? 0) + (helpersSlice.privateBytes ?? 0) + (uiSlice?.privateBytes ?? 0);

    const history = pushHistory(this.#hostHistory, "host", totalMem);

    return {
      total: {
        pidCount: totalPids,
        cpuPercent: totalCpu,
        memoryBytes: totalMem,
        ...(hasPrivate ? { privateBytes: totalPrivate } : {}),
      },
      history,
      ...(uiSlice === undefined ? {} : { ui: uiSlice }),
      core: coreSlice,
      helpers: helpersSlice,
    };
  }

  async #cachedCommand(targetId: string, live: SampledProcess): Promise<string> {
    const cached = this.#commandCache.get(targetId);
    if (cached !== undefined) return cached;
    const raw = await this.#readCommand(live.pid);
    const cleaned = (raw.trim() || live.executable).slice(0, 256);
    this.#commandCache.set(targetId, cleaned);
    return cleaned;
  }
}
