import { stateDelta, type AgentStateRequest, type RelayToDeviceMessage } from "@orbis/protocol";
import { AgentStateRegistry, type RegistryChange, type StateScope, type StateDomain } from "./agent-state-registry.js";
import { buildAgentStateSnapshotParts } from "./agent-state-snapshot.js";

type Subscription = { deviceId: string; request: AgentStateRequest; scope: StateScope; changed: Set<string>; baseline: Map<string, ReturnType<AgentStateRegistry["snapshot"]>[number]["state"]> };
const scopeId = (scope: StateScope): string => JSON.stringify(scope);
// Match the conversation model's 256 current sessions; host/device subscriptions use separate scopes.
const MAX_AGENT_SUBSCRIPTIONS_PER_DEVICE = 256;
const DEFAULT_MAX_COALESCE_DELAY_MS = 1_000;

/** Coalesced complete-domain publications. No I/O or source RPC occurs inside Registry commits. */
export class AgentStateSubscriptions {
  readonly #entries = new Map<string, Subscription>();
  readonly #deviceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #unsubscribe: () => void;
  #scheduled = false;
  #closed = false;
  /**
   * `project` adapts a domain value to what one device can parse (ADR-0076 DSH-DESKTOP-06). It runs
   * before delta computation and on the stored baseline, so a delta always moves the device's own view.
   */
  constructor(
    readonly registry: AgentStateRegistry,
    readonly send: (deviceId: string, message: RelayToDeviceMessage) => void,
    readonly project?: (deviceId: string, scope: StateScope, domain: string, value: unknown, activeOnly: boolean) => unknown,
    readonly isCongested?: (deviceId: string) => boolean,
    readonly maxCoalesceDelayMs = DEFAULT_MAX_COALESCE_DELAY_MS,
  ) {
    this.#unsubscribe = registry.subscribe(change => this.#changed(change));
  }
  #projected<T extends { value: unknown }>(deviceId: string, scope: StateScope, domain: string, state: T, request: AgentStateRequest): T {
    return this.project === undefined || state.value === null ? state : { ...state, value: this.project(deviceId, scope, domain, state.value, request.includeArchived === false) };
  }
  canRegister(deviceId: string, scope: StateScope, request: AgentStateRequest): boolean {
    if (request.subscribe !== true) return true;
    const key = JSON.stringify([deviceId, scopeId(scope)]);
    if (scope.kind !== "agent" || this.#entries.has(key)) return true;
    const replaced = request.runtimeId !== undefined
      ? [...this.#entries].filter(([entryKey, entry]) => entryKey !== key && entry.deviceId === deviceId &&
        entry.scope.kind === "agent" && entry.request.runtimeId === request.runtimeId)
      : [];
    return [...this.#entries.values()].filter(entry => entry.deviceId === deviceId && entry.scope.kind === "agent").length - replaced.length < MAX_AGENT_SUBSCRIPTIONS_PER_DEVICE;
  }
  register(deviceId: string, scope: StateScope, request: AgentStateRequest): boolean {
    const key = JSON.stringify([deviceId, scopeId(scope)]);
    if (request.subscribe === false) { this.#entries.delete(key); return true; }
    if (request.subscribe !== true) return true;
    // A runtime can switch Sessions without changing runtimeId. Replace its old routing subscription.
    const replaced = scope.kind === "agent" && request.runtimeId !== undefined
      ? [...this.#entries].filter(([entryKey, entry]) => entryKey !== key && entry.deviceId === deviceId &&
        entry.scope.kind === "agent" && entry.request.runtimeId === request.runtimeId)
      : [];
    if (!this.canRegister(deviceId, scope, request)) return false;
    for (const [entryKey] of replaced) this.#entries.delete(entryKey);
    this.#entries.set(key, { deviceId, scope: structuredClone(scope), request: structuredClone(request), changed: new Set(), baseline: new Map(request.stateFormat === "compact-v2" ? this.registry.snapshot(scope).filter(({ domain }) => !request.domains || request.domains.includes(domain)).map(({ domain, state }) => [domain, this.#projected(deviceId, scope, domain, state, request)]) : []) });
    return true;
  }
  clearDevice(deviceId: string): void {
    const timer = this.#deviceTimers.get(deviceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#deviceTimers.delete(deviceId);
    }
    for (const [key, entry] of this.#entries) if (entry.deviceId === deviceId) this.#entries.delete(key);
  }
  /** Flush deferred domain changes for a device when its outbound `msg` queue drains below low water. */
  flushDevice(deviceId: string, force = false): void {
    if (this.#closed) return;
    this.#flushEntries(deviceId, force);
  }
  /** A feature change invalidates compact deltas from the previous device projection. */
  resetHostProjection(deviceId: string): void {
    for (const entry of this.#entries.values()) if (entry.deviceId === deviceId && entry.scope.kind === "host") entry.baseline.clear();
  }
  interestedRuntimes(domain: string): Set<string> {
    return new Set([...this.#entries.values()].filter(entry => entry.scope.kind === "agent" &&
      (entry.request.domains === undefined || entry.request.domains.includes(domain))).flatMap(entry => entry.request.runtimeId ? [entry.request.runtimeId] : []));
  }
  supportsSharedContent(deviceId: string): boolean {
    return [...this.#entries.values()].some(entry => entry.deviceId === deviceId && entry.request.stateFormat === "compact-v2");
  }
  isActiveCatalogOnly(deviceId: string): boolean {
    const request = this.#entries.get(JSON.stringify([deviceId, scopeId({ kind: "host" })]))?.request;
    return request?.includeArchived === false && (request.domains === undefined || request.domains.includes("catalog"));
  }
  interestedInCatalog(includeArchived = false): boolean {
    return [...this.#entries.values()].some(entry => entry.scope.kind === "host" &&
      (!includeArchived || entry.request.includeArchived !== false) &&
      (entry.request.domains === undefined || entry.request.domains.includes("catalog")));
  }
  owns(deviceId: string, runtimeId: string, domain: string): boolean {
    return [...this.#entries.values()].some(entry => entry.deviceId === deviceId && entry.scope.kind === "agent" &&
      entry.request.runtimeId === runtimeId && (entry.request.domains === undefined || entry.request.domains.includes(domain)));
  }
  #changed(change: RegistryChange): void {
    if (this.#closed || change.kind === "reset") return;
    for (const entry of this.#entries.values()) {
      if (scopeId(entry.scope) !== scopeId(change.scope)) continue;
      if (entry.request.domains && !entry.request.domains.includes(change.domain)) continue;
      entry.changed.add(change.domain);
    }
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.#closed) return;
      this.#flushEntries();
    });
  }
  #flushEntries(targetDeviceId?: string, force = false): void {
    const congestedDevices = new Set<string>();
    const flushedDevices = new Set<string>();
    for (const entry of this.#entries.values()) {
      if (targetDeviceId !== undefined && entry.deviceId !== targetDeviceId) continue;
      if (entry.changed.size === 0) continue;
      if (!force && (congestedDevices.has(entry.deviceId) || this.isCongested?.(entry.deviceId) === true)) {
        congestedDevices.add(entry.deviceId);
        this.#armDeviceTimer(entry.deviceId);
        continue;
      }
      flushedDevices.add(entry.deviceId);
      const domains = [...entry.changed]; entry.changed.clear();
      for (const part of buildAgentStateSnapshotParts({ registry: this.registry, scope: entry.scope,
        requestId: entry.request.requestId, identity: entry.request, domains, update: true, stateFormat: entry.request.stateFormat })) {
        if (this.project !== undefined) for (const current of part.domains) {
          if (current.value !== null) current.value = this.project(entry.deviceId, entry.scope, current.domain, current.value, entry.request.includeArchived === false) as typeof current.value;
        }
        if (entry.request.stateFormat === "compact-v2") for (const current of part.domains) {
          const old = entry.baseline.get(current.domain);
          if (old && old.modelEpoch === current.modelEpoch && old.revision < current.revision &&
            old.availability === "ready" && current.availability === "ready" &&
            old.source.producer === current.source.producer && old.source.sourceEpoch === current.source.sourceEpoch && old.source.sourceId === current.source.sourceId) {
            const operations = stateDelta(old.value, current.value);
            const delta = operations && { baseRevision: old.revision, operations };
            if (delta && Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(current.value)) * 0.8) {
              current.delta = delta; current.value = null;
            }
          }
        }
        this.send(entry.deviceId, part);
      }
      if (entry.request.stateFormat === "compact-v2") for (const domain of domains) {
        const state = this.registry.read(entry.scope, domain as StateDomain);
        if (state) entry.baseline.set(domain, this.#projected(entry.deviceId, entry.scope, domain, state, entry.request)); else entry.baseline.delete(domain);
      }
    }
    for (const deviceId of flushedDevices) {
      if (congestedDevices.has(deviceId)) continue;
      const timer = this.#deviceTimers.get(deviceId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#deviceTimers.delete(deviceId);
      }
    }
  }
  #armDeviceTimer(deviceId: string): void {
    if (this.#deviceTimers.has(deviceId)) return;
    const delay = Math.max(10, this.maxCoalesceDelayMs);
    const timer = setTimeout(() => {
      this.#deviceTimers.delete(deviceId);
      this.flushDevice(deviceId, true);
    }, delay);
    timer.unref?.();
    this.#deviceTimers.set(deviceId, timer);
  }
  close(): void {
    this.#closed = true;
    this.#unsubscribe();
    for (const timer of this.#deviceTimers.values()) clearTimeout(timer);
    this.#deviceTimers.clear();
    this.#entries.clear();
  }
}
