import { DEVICE_FEATURE_AGY, DEVICE_FEATURE_AGY_DESKTOP, DEVICE_FEATURE_DSH_DESKTOP, DEVICE_FEATURE_EXT_AGENTS, DEVICE_FEATURE_GEMINI_WEB, DEVICE_FEATURE_KIMI_CODE, DEVICE_FEATURE_KIMI_CODE_DESKTOP, DEVICE_FEATURE_OPENCLAW, DEVICE_FEATURE_HERMES, DEVICE_FEATURE_OPENCODE, BUILT_IN_AGENT_KINDS, isBotRuntimeId, isExtAgentKind, isExtRuntimeId, type AgentKind, type ExtAgentKind } from "@orbis/protocol";
import { kimiKindFromId, KIMI_DESKTOP_KIND, KIMI_KIND } from "./kimi-sessions.js";
import { GEMINI_WEB_KIND } from "./gemini-web-types.js";
export { GEMINI_WEB_KIND };
export const DSH_DESKTOP_KIND = "dshDesktop" as const satisfies AgentKind;
export const AGY_DESKTOP_KIND = "agyDesktop" as const satisfies AgentKind;
export const OPENCODE_KIND = "opencode" satisfies AgentKind;
export const OPENCODE_RUNTIME_PREFIX = "opencode:";

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : undefined;

/** Sentinel entry in `hiddenKinds(view)` isolating catalog cursors & hiding all `ext.*` rows on un-negotiated devices. */
export const EXT_AGENTS_HIDDEN_SENTINEL = "ext.0-all-hidden" as ExtAgentKind;

/** Each distinct hidden-kind set is one directory/cursor projection. */
const negotiatedAgents = [
  [KIMI_KIND, DEVICE_FEATURE_KIMI_CODE],
  [KIMI_DESKTOP_KIND, DEVICE_FEATURE_KIMI_CODE_DESKTOP],
  [DSH_DESKTOP_KIND, DEVICE_FEATURE_DSH_DESKTOP],
  ["openclaw", DEVICE_FEATURE_OPENCLAW],
  ["hermes", DEVICE_FEATURE_HERMES],
  [OPENCODE_KIND, DEVICE_FEATURE_OPENCODE],
  ["agy", DEVICE_FEATURE_AGY],
  [AGY_DESKTOP_KIND, DEVICE_FEATURE_AGY_DESKTOP],
  [GEMINI_WEB_KIND, DEVICE_FEATURE_GEMINI_WEB],
  [EXT_AGENTS_HIDDEN_SENTINEL, DEVICE_FEATURE_EXT_AGENTS],
] as const;
export type AgentView = number;
export const agentViews = Array.from({ length: 1 << negotiatedAgents.length }, (_, view) => view);
const policyOnlyKinds = BUILT_IN_AGENT_KINDS.filter(kind => !negotiatedAgents.some(([candidate]) => candidate === kind));
const hiddenKindOrder: readonly AgentKind[] = [...negotiatedAgents.map(([kind]) => kind), ...policyOnlyKinds];
const EXT_AGENTS_HIDDEN_BIT = 1 << hiddenKindOrder.indexOf(EXT_AGENTS_HIDDEN_SENTINEL);
const kindBit = (kind: AgentKind): number => {
  const index = hiddenKindOrder.indexOf(kind);
  return index >= 0 ? 1 << index : 0;
};
const policyMask = (disabled?: ReadonlySet<AgentKind>): number => disabled ? [...disabled].reduce((mask, kind) => mask | kindBit(kind), 0) : 0;
export const allowsExtAgents = (view: AgentView): boolean => (view & EXT_AGENTS_HIDDEN_BIT) === 0;
const hiddenKindsCache = new Map<AgentView, readonly AgentKind[]>();
export const hiddenKinds = (view: AgentView): readonly AgentKind[] => {
  let cached = hiddenKindsCache.get(view);
  if (!cached) {
    cached = Object.freeze(hiddenKindOrder.filter(kind => (view & kindBit(kind)) !== 0));
    hiddenKindsCache.set(view, cached);
  }
  return cached;
};
export function deviceAgentView(features?: ReadonlySet<string>, disabled?: ReadonlySet<AgentKind>): AgentView {
  return negotiatedAgents.reduce((view, [kind, feature]) => view | (features?.has(feature) ? 0 : kindBit(kind)), policyMask(disabled));
}
/** One Host policy applies to every device: enumerate capability variants, not every on/off combination. */
export function policyAgentViews(disabled: ReadonlySet<AgentKind>): readonly AgentView[] {
  const mask = policyMask(disabled);
  return [...new Set([0, ...agentViews.map(view => view | mask)])];
}
export function negotiatedAgentFeature(kind: AgentKind): string | undefined {
  if (isExtAgentKind(kind)) return DEVICE_FEATURE_EXT_AGENTS;
  return negotiatedAgents.find(([candidate]) => candidate === kind)?.[1];
}
export const allowsAgent = (view: AgentView, kind: unknown): boolean =>
  isExtAgentKind(kind) ? allowsExtAgents(view) : !hiddenKinds(view).some(hidden => hidden === kind);
const runtimePrefixes: Readonly<Partial<Record<AgentKind, string>>> = {
  dshDesktop: "dsh-desktop:", dsh: "dsh:", openclaw: "openclaw:", hermes: "hermes:",
  opencode: OPENCODE_RUNTIME_PREFIX, agy: "agy:", agyDesktop: "agy-desktop:", geminiWeb: "gemini-web:", codex: "codex:", codexDesktop: "codex-desktop:", claude: "claude:",
};
export const allowsRuntime = (view: AgentView, id: unknown): boolean => {
  if (typeof id !== "string") return true;
  if (isExtRuntimeId(id)) return allowsExtAgents(view);
  return !hiddenKinds(view).some(kind => {
    if (kind === KIMI_KIND) return kimiKindFromId(id) === KIMI_KIND;
    if (kind === KIMI_DESKTOP_KIND) return kimiKindFromId(id) === KIMI_DESKTOP_KIND;
    const prefix = runtimePrefixes[kind];
    return prefix !== undefined && (id.startsWith(prefix) || id === prefix.slice(0, -1));
  });
};
export function allowsAgentIdentity(view: AgentView, value: object): boolean {
  const row = value as Obj;
  if ((typeof row.runtimeId === "string" && isBotRuntimeId(row.runtimeId)) || (typeof row.sessionId === "string" && isBotRuntimeId(row.sessionId))) {
    return true;
  }
  return allowsAgent(view, row.agentKind) && allowsAgent(view, row.kind) && allowsRuntime(view, row.sessionId) && allowsRuntime(view, row.runtimeId);
}

const safeIdentity = (view: AgentView, value: unknown): boolean => {
  const row = object(value); return row === undefined || allowsAgentIdentity(view, row);
};
const filter = (view: AgentView, value: unknown): unknown => Array.isArray(value) ? value.filter(row => safeIdentity(view, row)) : value;

/** Inspect named protocol envelopes only; user input, messages and tool results are opaque. */
export function allowsAgentRequest(view: AgentView, message: object): boolean {
  const row = message as Obj;
  if (!allowsAgentIdentity(view, row)) return false;
  if (row.type === "transport.fields.read") return allowsAgent(view, row.backend);
  switch (row.type) {
    case "session.activate": return safeIdentity(view, row.target);
    case "session.catalog.query": return safeIdentity(view, row.query);
    case "runtime.command": return safeIdentity(view, row.command) && safeIdentity(view, object(row.command)?.agent);
    case "host.bot.control": return safeIdentity(view, object(row.schedule));
    default: return true;
  }
}

export function projectAgentMessage(view: AgentView, message: object): object | undefined {
  const value = message as Obj;
  if (!allowsAgentIdentity(view, value)) return undefined;
  switch (value.type) {
    case "runtime.online": return safeIdentity(view, value.runtime) ? message : undefined;
    case "device.ready": {
      const next: Obj = { ...value, runtimes: filter(view, value.runtimes) };
      for (const key of ["agents", "launchableAgents"]) if (Array.isArray(value[key])) next[key] = value[key].filter(kind => allowsAgent(view, kind));
      if (!allowsAgent(view, DSH_DESKTOP_KIND)) delete next.dshDesktop;
      if (!allowsAgent(view, AGY_DESKTOP_KIND)) delete next.agyDesktop;
      if (!allowsAgent(view, GEMINI_WEB_KIND)) delete next.geminiWeb;
      if (!allowsExtAgents(view)) delete next.customAgents;
      else if (Array.isArray(value.customAgents)) next.customAgents = filter(view, value.customAgents);
      if (!allowsAgent(view, "codexDesktop")) next.codexDesktop = null;
      if (!allowsAgent(view, "openclaw")) delete next.deviceFeatures;
      return next;
    }
    case "session.list.result": return { ...value, sessions: filter(view, value.sessions), currentProviders: filter(view, value.currentProviders) };
    case "diagnostics.page": {
      const page = object(value.page);
      return page ? { ...value, page: { ...page, records: filter(view, page.records) } } : message;
    }
    case "host.resources.snapshot": {
      const snap = object(value.snapshot);
      return snap ? { ...value, snapshot: projectResourceSnapshot(view, snap) } : message;
    }
    case "host.resources.result": {
      const snap = object(value.snapshot);
      return snap ? { ...value, snapshot: projectResourceSnapshot(view, snap) } : message;
    }
    case "host.bot.snapshot":
    case "host.bot.result": {
      const snap = object(value.snapshot);
      const act = object(value.activated);
      if (act && !safeIdentity(view, act)) return undefined;
      return snap ? { ...value, snapshot: projectBotSnapshot(view, snap) } : message;
    }
    default: return message;
  }
}

function projectResourceSnapshot(view: AgentView, snap: Obj): Obj {
  if (!view) return snap;
  const processes = Array.isArray(snap.processes)
    ? snap.processes.filter(row => safeIdentity(view, row))
    : snap.processes;
  const sharedServices = Array.isArray(snap.sharedServices)
    ? snap.sharedServices.filter(row => safeIdentity(view, row))
    : snap.sharedServices;
  const workspaces = Array.isArray(snap.workspaces)
    ? snap.workspaces.flatMap(wsRaw => {
        const ws = object(wsRaw);
        if (!ws) return [];
        const sessions = Array.isArray(ws.sessions) ? ws.sessions.filter(row => safeIdentity(view, row)) : [];
        const wsProcesses = Array.isArray(ws.processes) ? ws.processes.filter(row => safeIdentity(view, row)) : [];
        if (sessions.length === 0 && wsProcesses.length === 0) return [];
        return [{ ...ws, sessions, processes: wsProcesses }];
      })
    : snap.workspaces;
  const agents = Array.isArray(snap.agents)
    ? snap.agents.flatMap(agentRaw => {
        const group = object(agentRaw);
        if (!group) return [];
        if (group.agentKind !== null && group.agentKind !== undefined && !allowsAgent(view, group.agentKind)) return [];
        const services = Array.isArray(group.services) ? group.services.filter(row => safeIdentity(view, row)) : [];
        const sessions = Array.isArray(group.sessions) ? group.sessions.filter(row => safeIdentity(view, row)) : [];
        const groupProcesses = Array.isArray(group.processes) ? group.processes.filter(row => safeIdentity(view, row)) : [];
        if (services.length === 0 && sessions.length === 0 && groupProcesses.length === 0) return [];
        return [{ ...group, services, sessions, processes: groupProcesses }];
      })
    : snap.agents;
  const orphanCount = Array.isArray(processes)
    ? processes.filter(row => object(row)?.isOrphan === true).length
    : snap.orphanCount;
  return { ...snap, ...(agents === undefined ? {} : { agents }), workspaces, sharedServices, processes, orphanCount };
}

export function projectBackendDomain(view: AgentView, domain: string, value: unknown): unknown {
  const row = object(value);
  if (!row || !view) return value;
  if (domain === "backends" || domain === "management") {
    const next: Obj = { ...row, backends: filter(view, row.backends) };
    for (const key of ["agents", "launchableAgents"]) if (Array.isArray(row[key])) next[key] = row[key].filter(kind => allowsAgent(view, kind));
    if (!allowsAgent(view, DSH_DESKTOP_KIND)) delete next.dshDesktop;
    if (!allowsAgent(view, AGY_DESKTOP_KIND)) delete next.agyDesktop;
    if (!allowsAgent(view, GEMINI_WEB_KIND)) delete next.geminiWeb;
    return next;
  }
  if (domain === "providers" && Array.isArray(row.providers)) return { ...row, providers: row.providers.filter(value =>
    safeIdentity(view, value) || (object(value)?.agentKind === "codex" && allowsAgent(view, "codexDesktop"))) };
  if (domain === "operations") return { ...row, items: filter(view, row.items) };
  return value;
}

/** Wire epoch is session/view-local, but the committed model still has one owner/revision. */
export function applyDeviceViewEpoch(message: object, epoch: string | undefined): object {
  if (!epoch) return message;
  const value = message as Obj;
  const assign = (row: Obj) => row.modelEpoch === null ? row : { ...row, modelEpoch: epoch };
  switch (value.type) {
    case "device.ready": return assign(value);
    case "session.catalog.page":
    case "agent.state.range.page": {
      const page = object(value.page); return page ? { ...value, page: assign(page) } : message;
    }
    case "agent.state.snapshot": return { ...assign(value), ...(Array.isArray(value.domains) ? { domains: value.domains.map((entry: Obj) => {
      const ref = entry.domain === "records" ? object(entry.value) : undefined;
      return { ...assign(entry), ...(ref && "modelEpoch" in ref ? { value: assign(ref) } : {}) };
    }) } : {}) };
    default: return message;
  }
}

function projectBotSnapshot(view: AgentView, snap: Obj): Obj {
  if (!view) return snap;
  const availableAgents = Array.isArray(snap.availableAgents)
    ? snap.availableAgents.filter((k) => allowsAgent(view, k))
    : snap.availableAgents;
  const availableEngines = Array.isArray(snap.availableEngines)
    ? snap.availableEngines.filter((entry) => {
        const opt = object(entry);
        return opt !== undefined && (opt.kind === "orbis" || allowsAgent(view, opt.kind));
      })
    : snap.availableEngines;
  const items = Array.isArray(snap.items) ? snap.items.filter((row) => safeIdentity(view, row)) : [];
  const runningCount = items.filter((row) => object(row)?.status === "running").length;
  const needsYouCount = items.filter((row) => object(row)?.status === "needs_you").length;
  const rawPool = object(snap.dispatchPool);
  let dispatchPool: Obj | undefined;
  if (rawPool) {
    const rawConfig = object(rawPool.config);
    const nextConfig = rawConfig
      ? {
          ...rawConfig,
          ...(Array.isArray(rawConfig.enabledAgents)
            ? { enabledAgents: rawConfig.enabledAgents.filter((k) => allowsAgent(view, k)) }
            : {}),
          ...(object(rawConfig.allowedModels)
            ? {
                allowedModels: Object.fromEntries(
                  Object.entries(object(rawConfig.allowedModels)!).filter(([k]) => allowsAgent(view, k)),
                ),
              }
            : {}),
          ...(object(rawConfig.defaultWorker) && !allowsAgent(view, object(rawConfig.defaultWorker)!.agentKind)
            ? { defaultWorker: null }
            : {}),
        }
      : {};
    const agents = Array.isArray(rawPool.agents)
      ? rawPool.agents.filter((entry) => allowsAgent(view, object(entry)?.agentKind))
      : [];
    dispatchPool = { ...rawPool, config: nextConfig, agents };
  }
  const schedules = Array.isArray(snap.schedules)
    ? snap.schedules.flatMap((entry) => {
        const row = object(entry);
        if (!row) return [];
        if (row.agentKind !== undefined && row.agentKind !== null && !allowsAgent(view, row.agentKind)) {
          if (row.actionKind === "worker") return [];
          const sanitized: Obj = { ...row };
          delete sanitized.agentKind;
          return [sanitized];
        }
        return [entry];
      })
    : undefined;
  const rawDigest = object(snap.deskDigest);
  const deskDigest = rawDigest
    ? {
        ...rawDigest,
        ...(Array.isArray(rawDigest.externalSessions)
          ? { externalSessions: rawDigest.externalSessions.filter((row) => safeIdentity(view, row)) }
          : {}),
        ...(Array.isArray(rawDigest.recentWorkspaces)
          ? {
              recentWorkspaces: rawDigest.recentWorkspaces.map((wsRaw) => {
                const ws = object(wsRaw);
                if (!ws || !Array.isArray(ws.agents)) return wsRaw;
                return { ...ws, agents: ws.agents.filter((k) => allowsAgent(view, k)) };
              }),
            }
          : {}),
      }
    : undefined;
  const collabGroups = Array.isArray(snap.collabGroups)
    ? snap.collabGroups.filter((groupRaw) => {
        const group = object(groupRaw);
        if (!group || !Array.isArray(group.nodes)) return true;
        return group.nodes.every((nodeRaw) => allowsAgent(view, object(nodeRaw)?.agentKind));
      })
    : undefined;
  const managedRuntimeIds = Array.isArray(snap.managedRuntimeIds)
    ? snap.managedRuntimeIds.filter((id) => allowsRuntime(view, id))
    : undefined;
  const managedSessionIds = Array.isArray(snap.managedSessionIds)
    ? snap.managedSessionIds.filter((id) => allowsRuntime(view, id))
    : undefined;
  return {
    ...snap,
    availableAgents,
    ...(snap.availableEngines !== undefined ? { availableEngines } : {}),
    ...(dispatchPool !== undefined ? { dispatchPool } : {}),
    ...(schedules !== undefined ? { schedules } : {}),
    ...(rawDigest !== undefined ? { deskDigest } : {}),
    ...(collabGroups !== undefined ? { collabGroups } : {}),
    ...(managedRuntimeIds !== undefined ? { managedRuntimeIds } : {}),
    ...(managedSessionIds !== undefined ? { managedSessionIds } : {}),
    items,
    runningCount,
    needsYouCount,
  };
}
