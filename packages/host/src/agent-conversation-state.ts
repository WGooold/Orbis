import { type DisplayBatch, type RemoteSessionEntry, type RuntimeEvent, type RuntimeTurnTiming, type SessionBranchCursor, type SessionFoldedProcessSpan, type SessionLiveState, type SessionSourceEpoch, type SessionSyncRequest } from "@orbis/protocol";
import { createHash } from "node:crypto";

import { SESSION_SYNC_DEFAULT_MAX_ENTRIES, truncateWireEntry } from "@orbis/protocol";

import { AgentStateRegistry, type PreparedRegistryCommit, type RegistryMutation, type StateScope } from "./agent-state-registry.js";

import { transcriptMessage, transcriptText } from "./bot-transcript.js";

type Snapshot = Extract<RuntimeEvent, { type: "session.snapshot" }>;
type Patch = Extract<RuntimeEvent, { type: "session.patch" }>;
type Current = {
  turnStart?: { turnId: string; startedAt: number; leafId: string | null };
  source: SessionSourceEpoch; head: SessionBranchCursor; live: SessionLiveState;
  entries: RemoteSessionEntry[]; display?: DisplayBatch; foldedSpans?: SessionFoldedProcessSpan[];
  foldedBaseline?: boolean; timings: RuntimeTurnTiming[]; bytes: number;
};
export type ConversationStateOptions = { maxCurrentSessions?: number; maxCurrentBytes?: number; maxPageBytes?: number; maxPages?: number; maxPageCacheBytes?: number };
const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * ADR-0039 §4：条目字节数在首次接收时测一次并缓存。
 *
 * 以前每个事件都 `size(next)` 把整份当前状态序列化一遍，成本是 O(全部条目字节)，
 * 而条目在 §2 之后是**不可变引用**——同一个对象只需要量一次。替换条目时按
 * `总字节 - 旧 + 新` 记账，口径与 §4 一致。
 */
const entryBytes = new WeakMap<object, number>();
const bytesOfEntry = (entry: object): number => {
  const cached = entryBytes.get(entry);
  if (cached !== undefined) return cached;
  const measured = size(entry);
  entryBytes.set(entry, measured);
  return measured;
};
const bytesOfEntries = (entries: readonly object[] | undefined): number =>
  (entries ?? []).reduce((total, entry) => total + bytesOfEntry(entry), 0);

/** 事件字节数：条目部分走缓存，其余字段（很小）照常序列化。 */
const bytesOfEvent = (event: { entries?: readonly unknown[] | undefined } & Record<string, unknown>): number => {
  const { entries, ...rest } = event;
  return bytesOfEntries(entries as readonly object[] | undefined) + size(rest);
};

/** 当前状态的字节数：条目走缓存，live/头/版本再序列化（它们与条目总量相比很小）。 */
const bytesOfCurrent = (current: { entries: readonly object[]; live: unknown; head: unknown; source: unknown; foldedSpans?: unknown }): number =>
  bytesOfEntries(current.entries) + size({ live: current.live, head: current.head, source: current.source, ...(current.foldedSpans === undefined ? {} : { foldedSpans: current.foldedSpans }) });
/** Bounded by construction: the conversation projection only keeps the newest references. */
const MAX_ARTIFACT_REFERENCES = 256;
const scopeKey = (scope: StateScope): string => scope.kind === "agent" ? JSON.stringify([scope.key.hostId, scope.key.agentKind, scope.key.sessionId]) : "";

/** Native adapters own semantics. This boundary owns bounded, versioned current projections and
 * replaceable canonical/display pages, never a second durable history database. */

/**
 * ADR-0039 §2：权威模型持有**冻结的引用**，而不是深拷贝。
 *
 * 深拷贝的职责本来是"adapter 不得改写权威状态"，但它是静默的：adapter 改了它自己那份，
 * 模型看起来没变。冻结把同一条约束变成显式错误——在严格模式下赋值直接抛异常。
 *
 * 只用于 entries（和 display 行）。**不能**用于 `event.live`：live 在 DSH/DSH-Web 里是
 * 原地累加的，冻结会当场打断流式输出（ADR-0039 §2 的明确禁止项）。
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (child !== null && typeof child === "object") deepFreeze(child);
  }
  return value;
}


/**
 * ADR-0039 §3：条目修订号必须由**内容**派生，且同一内容重发必须得到同一值。
 *
 * 它是"同 entryId 内容被改写必须被拒"的判据。以前每次都 `JSON.stringify` 两侧各算一遍，
 * 成本 O(字节) 且每个事件都付；现在按对象身份缓存摘要——条目在 §2 之后是不可变引用，
 * 因此同一个对象只算一次，比较变成 O(1)。
 *
 * 不使用全局源序号：同一 entry 重发时全局序号可能变化，会被误判为"内容被改写"从而
 * 永久拒绝该条目（ADR-0039 §3 的明确禁止项）。
 */
/**
 * 线路截断版本的内容摘要。
 *
 * ADR-0038 的截断只该影响**发给设备的载荷**，但 Pi 的快照同时是模型输入：同一 `entryId`
 * 可能在历史页里是截断版、在 patch 里是原文。若按原文比较，模型会把这种一致的内容判成
 * "不可变被违反"并拒收整页——现场表现就是往上翻历史永远加载不出来。
 * 所以比较前先归一到同一个截断投影：两者等价，就不是改写。
 */
const truncatedRevisions = new WeakMap<object, string>();
function truncatedRevision(entry: RemoteSessionEntry): string {
  const cached = truncatedRevisions.get(entry);
  if (cached !== undefined) return cached;
  const projected = truncateWireEntry(entry);
  // A released adapter cannot report the full JSON byte count after it already truncated
  // native fields. This advisory size is not content identity; normalized bodies still are.
  const data = { ...projected.data };
  delete data.wireTruncation;
  const revision = contentRevision({ ...projected, data });
  truncatedRevisions.set(entry, revision);
  return revision;
}
const entryRevisions = new WeakMap<object, string>();
function contentRevision(value: object): string {
  const cached = entryRevisions.get(value);
  if (cached !== undefined) return cached;
  const revision = createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);
  entryRevisions.set(value, revision);
  return revision;
}

export class AgentConversationState {
  readonly #registry: AgentStateRegistry;
  readonly #current = new Map<string, Current>();
  readonly #pages = new Map<string, { event: Snapshot; bytes: number }>();
  readonly #limits: Required<ConversationStateOptions>;
  #bytes = 0;
  #currentBytes = 0;
  constructor(registry: AgentStateRegistry, options: ConversationStateOptions = {}) {
    this.#registry = registry;
    this.#limits = { maxCurrentSessions: 256, maxCurrentBytes: 32 * 1024 * 1024, maxPageBytes: 1024 * 1024, maxPages: 256, maxPageCacheBytes: 32 * 1024 * 1024, ...options };
    registry.subscribe(change => {
      if (change.kind === "reset") { this.#current.clear(); this.#pages.clear(); this.#bytes = this.#currentBytes = 0; }
      else if (change.kind === "closed" && change.domain === "history") this.#forget(scopeKey(change.scope));
    });
  }

  // ADR-0032 §5 §7：patch 可先写内容，但永远不是恢复基线；别放宽 hasBaseline。
  accept(scope: StateScope, event: Snapshot | Patch, prepare?: (ready: boolean, verifiedBaseline: boolean) => PreparedRegistryCommit | undefined,
    onRejected?: (reason: string) => void, verifiedPreview = false): boolean {
    const reject = (reason: string): false => { try { onRejected?.(reason); } catch { /* Diagnostics cannot affect acceptance. */ } return false; };
    if (scope.kind !== "agent" || event.sessionId !== scope.key.sessionId) return reject("session_scope_mismatch");
    const key = scopeKey(scope), source = event.source, old = this.#current.get(key);
    if (!source || !Number.isSafeInteger(source.seq) || source.seq < 0) return reject("invalid_source");
    const sameEpoch = old?.source.epoch === source.epoch;
    // One retirement ledger also guards read-only pages and survives invalidation.
    if (!sameEpoch && this.#registry.isRetiredSourceEpoch(scope, "history", source.epoch)) return reject("retired_source_epoch");
    if (!this.#validDisplay(event, old?.source.epoch === source.epoch ? old : undefined)) return reject("invalid_display");
    const range = event.type === "session.snapshot" && (event.range === "history" || event.range === "catchup");
    if (range) {
      // A delayed page cannot establish a new source, revive an offline source or switch head.
      if (!old?.source.ready) return reject("range_baseline_required");
      if (!source.ready) return reject("range_source_not_ready");
      if (old.source.epoch !== source.epoch) return reject("range_epoch_mismatch");
      if (source.seq > old.source.seq) return reject("range_source_ahead");
      if (bytesOfEvent(event) > this.#limits.maxPageBytes) return reject("page_byte_limit");
      this.#cache(key, event);
      return true;
    }
    if (old?.source.epoch === source.epoch && source.seq < old.source.seq) return reject("stale_source_seq");
    if (event.type === "session.snapshot" && event.selection === "unchanged") {
      return old?.source.ready === true && old.source.epoch === source.epoch && old.source.seq === source.seq && event.cursor.leafId === old.head.leafId || reject("unchanged_baseline_mismatch");
    }
    const replacement = verifiedPreview && event.type === "session.snapshot" && event.range === "preview" && event.mode === "replace" &&
      (event.selection === undefined || event.selection === "snapshot") &&
      (event.rangeStatus === undefined || event.rangeStatus === "complete" || event.rangeStatus === "limit_reached");
    // A source that has delivered no snapshot yet still publishes patches (Codex and DSH only emit
    // snapshots on request). Such a patch is a handshake: it carries content forward to devices and
    // keeps the source watermark, but it can never establish a recovery baseline.
    const handshake = event.type === "session.patch" && source.ready && old?.source.ready !== true;
    if (event.type === "session.patch") {
      if (source.seq !== event.seq || event.baseSeq >= event.seq) return reject("invalid_patch_seq");
      // Unknown is source-rebuild; an established source requires its committed baseline.
      if (!handshake && source.ready && (!sameEpoch || !old?.source.ready || event.baseSeq !== old.source.seq)) return reject("patch_baseline_mismatch");
      if (handshake && old !== undefined && (!sameEpoch || event.baseSeq !== old.source.seq)) return reject("handshake_base_mismatch");
      if (!source.ready && sameEpoch && event.baseSeq !== old!.source.seq) return reject("unknown_patch_base_mismatch");
      if (!source.ready && !sameEpoch && event.baseSeq !== 0) return reject("unknown_epoch_base_mismatch");
    } else if ((event.selection === "state" || event.selection === "delta") && (!sameEpoch || !old?.source.ready)) return reject("selection_baseline_required");
    const head = event.type === "session.patch" ? event.head : event.checkpoint?.head;
    if (event.type === "session.snapshot" && head && head.leafId !== event.cursor.leafId) return reject("snapshot_head_mismatch");
    let ready = !handshake && source.ready && (event.type === "session.patch" ? event.headCompleteness === "complete" : event.checkpoint?.headCompleteness === "complete" && event.checkpoint.inventoryComplete) && event.live?.complete === true && head !== undefined;
    if (!old && this.#current.size >= this.#limits.maxCurrentSessions) return reject("current_session_limit");
    if (bytesOfEvent(event) > this.#limits.maxPageBytes) ready = false;
    if (ready && old?.source.ready && sameEpoch && old.source.seq === source.seq &&
      (JSON.stringify(old.head) !== JSON.stringify(head) || JSON.stringify(old.live) !== JSON.stringify(event.live))) return reject("same_seq_state_mismatch");
    const canonical = ready ? this.#canonical(sameEpoch ? old : undefined, event, head!, reject) : { entries: [], timings: [] };
    if (!canonical) return false;
    let next: Current = { source: { ...source, ready: ready === true }, head: structuredClone(head ?? old?.head ?? { leafId: null }),
      live: structuredClone(event.live ?? old?.live ?? { complete: false, turn: null, messages: [], tools: [] }), ...canonical,
      foldedBaseline: ready && (event.type === "session.snapshot"
        ? (event.foldedSpans?.length ?? 0) > 0 || (canonical.entries.length < 4 && canonical.entries[0]?.parentId == null)
        : (old?.foldedBaseline === true && (event.entries?.length ?? 0) === 0)),
      bytes: 0 };
    // A millisecond timestamp is not a turn boundary. Remember the canonical
    // leaf observed while this turn was open, scoped to the same source epoch.
    const turn = next.live.turn;
    if (ready && turn) {
      if (sameEpoch && old?.turnStart?.turnId === turn.turnId && old.turnStart.startedAt === turn.startedAt) {
        next.turnStart = old.turnStart;
      } else if (turn.durationMs === undefined && !turn.outcome) {
        next.turnStart = { turnId: turn.turnId, startedAt: turn.startedAt, leafId: next.head.leafId };
      }
    }
    next.bytes = bytesOfCurrent(next);
    if (this.#currentBytes - (old?.bytes ?? 0) + next.bytes > this.#limits.maxCurrentBytes) {
      // Retain provenance and last-known registry values; discarded ranges cannot be a baseline.
      ready = false;
      next = { source: { ...source, ready: false }, head: { leafId: null }, live: { complete: false, turn: null, messages: [], tools: [] }, entries: [], timings: [], bytes: 0 };
      next.bytes = bytesOfCurrent(next);
      if (this.#currentBytes - (old?.bytes ?? 0) + next.bytes > this.#limits.maxCurrentBytes) return reject("current_byte_limit");
    }
    // A bounded preview need not contain all history, but its path must actually
    // reach the advertised head before it may retire a full generation ledger.
    const foldedParents = new Map((event.type === "session.snapshot" ? event.foldedSpans ?? [] : []).map(span => [span.anchorEntryId, span.parentEntryId]));
    const verifiedBaseline = replacement && ready && (event.entries?.at(-1)?.entryId ?? null) === head!.leafId &&
      event.entries?.every((entry, index, entries) => index === 0 || entry.parentId === entries[index - 1]!.entryId ||
        foldedParents.get(entry.entryId) === entries[index - 1]!.entryId) === true;
    const provenance = { producer: "adapter" as const, sourceId: `conversation:${scope.key.agentKind}`, sourceEpoch: source.epoch, sourceRevision: source.seq };
    // Conversation history requires a verified baseline, while a complete live
    // checkpoint is independently safe to persist during the initial handshake.
    // This lets Host/iOS show the current turn and its terminal outcome even when
    // the device has never requested session.snapshot.
    const liveReady = source.ready === true && event.live?.complete === true && bytesOfEvent(event) <= this.#limits.maxPageBytes;
    const changes: RegistryMutation[] = [
      ready
        ? { kind: "value", scope, domain: "history", fact: { source: provenance, availability: "ready", completeness: "complete", value: { source, head, headCompleteness: "complete", displayVersion: next.display?.projectionVersion ?? null } } }
        : { kind: "value", scope, domain: "history", fact: { source: provenance, availability: "unknown", completeness: "unknown", value: null } },
      liveReady
        ? { kind: "value", scope, domain: "live", fact: { source: provenance, availability: "ready", completeness: "complete", value: event.live } }
        : { kind: "value", scope, domain: "live", fact: { source: provenance, availability: "unknown", completeness: "unknown", value: null } },
      ...(ready ? [] : [{ kind: "value" as const, scope, domain: "artifacts" as const, fact: { source: provenance, availability: "unknown" as const, completeness: "unknown" as const, value: null } }]),
    ];
    if (ready) {
      // References survive live -> canonical migration, and come from both places: an artifact that
      // reached the canonical display is still a real file after its live row is gone (and after a
      // Host restart, when a page re-supplies the display). Empty live never deletes native history.
      const previousArtifacts = this.#registry.read<Record<string, unknown>>(scope, "artifacts")?.value;
      const artifacts = new Map<string, unknown>(previousArtifacts === null || previousArtifacts === undefined
        ? [] : Object.entries(previousArtifacts));
      const collect = (message: { messageId: string; content: readonly unknown[] } | null | undefined): void => {
        if (message === null || message === undefined) return;
        for (const content of message.content) {
          if (typeof content !== "object" || content === null) continue;
          const block = content as { type?: unknown; artifact?: unknown };
          if (block.type !== "artifact") continue;
          const artifact = block.artifact as { artifactId?: unknown } | undefined;
          if (typeof artifact?.artifactId !== "string") continue;
          artifacts.set(artifact.artifactId, { ...(artifact as Record<string, unknown>), messageId: message.messageId });
        }
      };
      for (const row of event.display?.entries ?? []) collect(row.message);
      for (const item of event.live!.messages) collect(item.message);
      // This is a reference index for the bounded window, not an inventory of the session's files:
      // absence never deletes, and the oldest references are dropped by id, not by omission.
      const dropped: string[] = [];
      while (artifacts.size > MAX_ARTIFACT_REFERENCES) {
        const oldest = artifacts.keys().next().value as string;
        artifacts.delete(oldest);
        dropped.push(oldest);
      }
      changes.push({ kind: "collection", scope, domain: "artifacts", fact: { source: provenance, availability: "ready", completeness: "complete", items: Object.fromEntries(artifacts) } });
      if (dropped.length > 0) changes.push({ kind: "remove", scope, domain: "artifacts", fact: { source: provenance, availability: "ready", completeness: "complete", removeIds: dropped } });
    }
    const companion = prepare?.(ready === true, verifiedBaseline);
    if (companion?.isCurrent?.() === false) return reject("stale_prepared_state");
    const dependency = companion?.conversationSource;
    if (dependency && (scopeKey({ kind: "agent", key: dependency.agent }) !== key ||
      dependency.epoch !== source.epoch || dependency.seq !== source.seq)) return reject("companion_source_mismatch");
    const result = this.#registry.commitTransaction([...changes, ...(companion?.changes ?? [])], () => {
      this.#currentBytes += next.bytes - (old?.bytes ?? 0);
      this.#current.set(key, next);
      if (!sameEpoch) this.#dropPages(key);
      if (ready && event.type === "session.snapshot" && bytesOfEvent(event) <= this.#limits.maxPageBytes) this.#cache(key, event);
      companion?.onCommitted();
    }, verifiedBaseline ? { scope, epoch: source.epoch, seq: source.seq } : undefined);
    return result.ok || reject(`registry_${result.code}:${[...changes, ...(companion?.changes ?? [])][result.index]?.domain ?? "unknown"}`);
  }

  #validDisplay(event: Snapshot | Patch, old?: Current): boolean {
    if (!event.display) return true;
    const ids = new Set((event.entries ?? []).map(entry => entry.entryId)), seen = new Set<string>();
    for (const row of event.display.entries) {
      if (row.entryId === null || !ids.has(row.entryId) || seen.has(row.entryId)) return false;
      seen.add(row.entryId);
    }
    // ADR-0032 §5：显示窗口外的 canonical 前缀可以没有显示行，窗口内仍须逐条覆盖。
    let entries = event.entries ?? [];
    // A patch can commit siblings (Claude's parallel tool results), while its display
    // covers only the active head path. Require every visible ancestor, not siblings
    // deliberately excluded by the producer's branch projection.
    if (event.type === "session.patch" && event.head.leafId !== null) {
      const byId = new Map([...(old?.entries ?? []), ...entries].map(entry => [entry.entryId, entry]));
      const foldedParents = new Map((old?.foldedSpans ?? []).map(span => [span.anchorEntryId, span.parentEntryId]));
      if (byId.has(event.head.leafId)) {
        const active = new Set<string>();
        let id: string | null = event.head.leafId;
        while (id !== null && byId.has(id)) {
          if (active.has(id)) return false;
          active.add(id);
          const parentId: string | null = byId.get(id)!.parentId;
          id = parentId !== null && byId.has(parentId) ? parentId : foldedParents.get(id) ?? parentId;
        }
        entries = entries.filter(entry => active.has(entry.entryId));
      }
    }
    const start = entries.findIndex(entry => entry.entryId === event.display!.windowStart);
    return entries.slice(Math.max(0, start)).every(entry => seen.has(entry.entryId));
  }
  #canonical(old: Current | undefined, event: Snapshot | Patch, head: SessionBranchCursor, reject: (reason: string) => false): Pick<Current, "entries" | "display" | "foldedSpans" | "timings"> | undefined {
    const replace = event.type === "session.snapshot" && event.mode === "replace";
    const byId = new Map((replace ? [] : old?.entries ?? []).map(entry => [entry.entryId, entry]));
    const foldedByAnchor = new Map((replace ? [] : old?.foldedSpans ?? []).map(span => [span.anchorEntryId, span]));
    if (event.type === "session.snapshot") {
      for (const span of event.foldedSpans ?? []) foldedByAnchor.set(span.anchorEntryId, deepFreeze(structuredClone(span)));
    }
    for (const entry of event.entries ?? []) {
      const previous = byId.get(entry.entryId);
      // ADR-0039 §3：按内容派生的修订号比较，两侧都是 O(1)（按对象身份缓存）。
      if (previous && contentRevision(previous) !== contentRevision(entry)) {
        // 截断版与原文是同一条内容（ADR-0038）：归一后相等就保留已有的那份，不重写、不拒收。
        // 保留原文也意味着 §8 的"取全文"拿到的仍是完整内容。
        if (truncatedRevision(previous) === truncatedRevision(entry)) continue;
        reject("canonical_entry_modified");
        return;
      }
      byId.set(entry.entryId, deepFreeze(entry));
    }
    const path: RemoteSessionEntry[] = [], activeSpans: SessionFoldedProcessSpan[] = [], seen = new Set<string>(); let id = head.leafId;
    while (id !== null && byId.has(id) && path.length < 500) {
      if (seen.has(id)) { reject("canonical_cycle"); return; }
      seen.add(id); const entry = byId.get(id)!; path.push(entry);
      if (entry.parentId !== null && byId.has(entry.parentId)) {
        id = entry.parentId;
      } else {
        const span = foldedByAnchor.get(entry.entryId);
        if (span && byId.has(span.parentEntryId)) {
          activeSpans.push(span);
          id = span.parentEntryId;
        } else {
          id = entry.parentId;
        }
      }
    }
    path.reverse();
    activeSpans.reverse();
    const version = event.display?.projectionVersion ?? old?.display?.projectionVersion;
    const rows = new Map((!replace && old?.display && old.display.projectionVersion === version ? old.display.entries : []).map(row => [row.entryId, row]));
    for (const row of event.display?.entries ?? []) rows.set(row.entryId, deepFreeze(row));
    const windowStart = event.display ? event.display.windowStart : old?.display?.windowStart ?? null;
    const visiblePath = path.slice(Math.max(0, path.findIndex(entry => entry.entryId === windowStart)));
    const display = version !== undefined && visiblePath.every(entry => rows.has(entry.entryId)) ? { projectionVersion: version, windowStart, entries: visiblePath.map(entry => rows.get(entry.entryId)!) } : undefined;
    const timings = new Map((replace ? [] : old?.timings ?? []).map(timing => [timing.turnId, timing]));
    if (event.type === "session.snapshot") for (const timing of event.turnTimings ?? []) timings.set(timing.turnId, structuredClone(timing));
    return { entries: path, ...(display ? { display } : {}), ...(activeSpans.length > 0 ? { foldedSpans: activeSpans } : {}), timings: [...timings.values()].slice(-256) };
  }
  #cache(key: string, event: Snapshot): void {
    const cacheKey = JSON.stringify([key, event.source?.epoch, event.cursor.leafId, event.range, event.beforeEntryId ?? null]);
    const bytes = bytesOfEvent(event); if (bytes > this.#limits.maxPageBytes || bytes > this.#limits.maxPageCacheBytes) return;
    const previous = this.#pages.get(cacheKey);
    if ((previous?.event.source?.seq ?? -1) > (event.source?.seq ?? -1)) return;
    if (previous) { this.#bytes -= previous.bytes; this.#pages.delete(cacheKey); }
    this.#pages.set(cacheKey, { event: structuredClone(event), bytes }); this.#bytes += bytes;
    while (this.#pages.size > this.#limits.maxPages || this.#bytes > this.#limits.maxPageCacheBytes) {
      const first = this.#pages.keys().next().value as string; this.#bytes -= this.#pages.get(first)!.bytes; this.#pages.delete(first);
    }
  }
  #dropPages(key: string): void { for (const [id, page] of this.#pages) if (JSON.parse(id)[0] === key) { this.#bytes -= page.bytes; this.#pages.delete(id); } }
  #forget(key: string): void { const old = this.#current.get(key); if (old) { this.#currentBytes -= old.bytes; this.#current.delete(key); } this.#dropPages(key); }
  stats(): { pages: number; bytes: number; currentSessions: number; currentBytes: number } { return { pages: this.#pages.size, bytes: this.#bytes, currentSessions: this.#current.size, currentBytes: this.#currentBytes }; }
  /**
   * ADR-0038 §8：按需取回**未截断**的那一条 Entry。
   *
   * 线路投影会截断超长载荷，但权威模型里保留的是原文；这里只按 id 查表，并且把
   * "能不能发"交给调用方（超上限按确定性失败拒绝，不发半截内容）。
   */
  entry(scope: StateScope, entryId: string): RemoteSessionEntry | undefined {
    if (scope.kind !== "agent") return undefined;
    const current = this.#current.get(scopeKey(scope));
    return current?.entries.find(entry => entry.entryId === entryId);
  }

  recentTranscript(
    scope: StateScope,
    limit = 16,
    since?: number,
    textOnly = false,
  ): Array<{ role: "user" | "assistant" | "tool"; text: string; live?: boolean }> {
    if (scope.kind !== "agent") return [];
    const current = this.#current.get(scopeKey(scope));
    if (!current) return [];
    const maxItems = Math.max(1, Math.min(51, Math.floor(limit)));
    const rows: Array<{ role: "user" | "assistant" | "tool"; text: string; live?: boolean }> = [];
    const pushMessage = (raw: unknown, live = false): void => {
      if (!raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;
      if (since !== undefined && (typeof msg.timestamp !== "number" || msg.timestamp < since)) return;
      const roleRaw = typeof msg.role === "string" ? msg.role : "";
      const role: "user" | "assistant" | "tool" | null = roleRaw === "user"
        ? "user"
        : roleRaw === "assistant"
          ? "assistant"
          : roleRaw === "tool" || roleRaw === "toolResult"
            ? "tool"
            : null;
      if (!role || (textOnly && role === "tool")) return;
      const text = textOnly ? transcriptText(msg) : extractMessageText(msg).trim();
      if (!text) return;
      rows.push({ role, text: textOnly ? text : text.slice(0, 1200), ...(live ? { live: true } : {}) });
    };
    for (const entry of current.entries) {
      if (entry.type === "message") pushMessage(entry.data.message, false);
    }
    for (const msg of current.live.messages) pushMessage(msg.message, true);
    return rows.slice(-maxItems);
  }

  /** A completion must not inherit a reply from a prior turn or an unready baseline. */
  completedTurnReply(scope: StateScope, turn: { turnId: string; startedAt: number; durationMs?: number | undefined }): string | undefined {
    if (!this.hasBaseline(scope) || !Number.isFinite(turn.startedAt) || turn.startedAt <= 0) return;
    const current = this.#current.get(scopeKey(scope));
    if (!current || (current.live.turn && (current.live.turn.turnId !== turn.turnId || current.live.turn.startedAt !== turn.startedAt))) return;
    const end = turn.durationMs === undefined ? Date.now() : turn.startedAt + turn.durationMs;
    const inTurn = (message: unknown): boolean => {
      if (!message || typeof message !== "object") return false;
      const ts = (message as { timestamp?: unknown }).timestamp;
      return typeof ts === "number" && ts >= turn.startedAt && ts <= end;
    };
    const live = current.live.turn ? current.live.messages.filter(row => row.finished && row.contentComplete).map(row => row.message) : [];
    const start = current.turnStart;
    const anchor = start?.leafId == null ? -1 : current.entries.findIndex(e => e.entryId === start.leafId);
    const proven = start?.turnId === turn.turnId && start.startedAt === turn.startedAt &&
      (start.leafId === null ? current.entries[0]?.parentId === null : anchor >= 0);
    const entries = current.entries.flatMap((entry, index) => {
      if (entry.type !== "message") return [];
      const message = entry.data.message as { turnId?: unknown };
      if (message?.turnId !== undefined ? message.turnId !== turn.turnId : !proven || index <= anchor) return [];
      return [message];
    });
    for (const raw of [...entries, ...live].reverse()) {
      if (!inTurn(raw)) continue;
      const msg = transcriptMessage(raw);
      if (msg) return msg.role === "assistant" ? msg.text : undefined;
    }
  }

  hasBaseline(scope: StateScope): boolean { return this.#current.get(scopeKey(scope))?.source.ready === true && this.#registry.read(scope, "live")?.availability === "ready"; }
  recover(scope: StateScope, request: SessionSyncRequest): Snapshot | undefined {
    if (scope.kind !== "agent" || request.sessionId !== scope.key.sessionId) return;
    if (request.processFold === "expand" || request.stopAtEntryId !== undefined) return;
    const wantsFold = request.processFold === "fold";
    const key = scopeKey(scope), current = this.#current.get(key);
    if (!current?.source.ready || !this.hasBaseline(scope)) return;
    if (request.range !== "preview") {
      for (const page of [...this.#pages.values()].reverse()) {
        if (page.event.range !== request.range || page.event.source?.epoch !== current.source.epoch ||
          page.event.cursor.leafId !== (request.targetLeafId ?? current.head.leafId) ||
          (page.event.beforeEntryId ?? null) !== (request.beforeEntryId ?? null) ||
          page.event.entries.length > (request.maxEntries ?? SESSION_SYNC_DEFAULT_MAX_ENTRIES)) continue;
        const pageFolded = (page.event.foldedSpans?.length ?? 0) > 0;
        if (!wantsFold && pageFolded) continue;
        if (wantsFold && !pageFolded && (page.event.hasOlder || page.event.entries.length >= 4)) continue;
        // Catchup depends on the caller's known branch, which old wire pages do not record.
        if (request.range === "catchup") return;
        return { ...structuredClone(page.event), syncId: request.syncId };
      }
      return;
    }
    if (request.targetLeafId !== undefined && request.targetLeafId !== current.head.leafId) return;
    const known = request.knownState;
    const conditional = known?.epoch === current.source.epoch && known.seq <= current.source.seq && known.head.leafId === current.head.leafId;
    const unchanged = conditional && known.seq === current.source.seq;
    const base: Snapshot = { type: "session.snapshot", sessionId: request.sessionId, syncId: request.syncId, range: "preview", mode: conditional ? "append" : "replace", selection: conditional ? unchanged ? "unchanged" : "state" : "snapshot", entries: [], cursor: structuredClone(current.head), source: { ...current.source }, complete: true, hasOlder: false, rangeStatus: "complete", checkpoint: { checkpointId: `host:${current.source.epoch}:${current.source.seq}`, head: structuredClone(current.head), headCompleteness: "complete", inventoryComplete: true }, ...(unchanged ? {} : { live: structuredClone(current.live) }) };
    if (!conditional) {
      const currentHasFoldedGaps = (current.foldedSpans?.length ?? 0) > 0;
      if (!wantsFold && currentHasFoldedGaps) return;
      if (wantsFold && !current.foldedBaseline) return;
      if (current.head.leafId !== null && current.entries.at(-1)?.entryId !== current.head.leafId) return;
      const maxEntries = request.maxEntries ?? SESSION_SYNC_DEFAULT_MAX_ENTRIES;
      const foldedByAnchor = new Map((current.foldedSpans ?? []).map(span => [span.anchorEntryId, span]));
      let startIdx = Math.max(0, current.entries.length - maxEntries);
      if (startIdx > 0 && startIdx < current.entries.length) {
        const first = current.entries[startIdx]!;
        if (foldedByAnchor.get(first.entryId)?.parentEntryId === current.entries[startIdx - 1]!.entryId) {
          startIdx += 1;
        }
      }
      const entries = current.entries.slice(startIdx);
      if (entries.length > 0 && !current.display) return;
      base.entries = structuredClone(entries);
      if (current.display) base.display = { ...structuredClone(current.display), entries: structuredClone(current.display.entries.slice(-entries.length)) };
      if (wantsFold && currentHasFoldedGaps) {
        const entryIds = new Set(entries.map(entry => entry.entryId));
        const spans = (current.foldedSpans ?? []).filter(span => entryIds.has(span.anchorEntryId) && entryIds.has(span.parentEntryId));
        if (spans.length > 0) base.foldedSpans = structuredClone(spans);
      }
      base.turnTimings = structuredClone(current.timings);
      base.hasOlder = entries[0]?.parentId != null; base.complete = !base.hasOlder;
      base.rangeStatus = base.hasOlder ? "limit_reached" : "complete";
    }
    return bytesOfEvent(base) <= this.#limits.maxPageBytes ? base : undefined;
  }
  /** 把已作废的源身份从三个事实域里撤掉（拿到值也不可信）。 */
  #retiredFacts(scope: StateScope, current: Current | undefined): RegistryMutation[] {
    return current === undefined ? [] : ["history", "live", "artifacts"].map(domain => ({ kind: "value" as const, scope,
      domain: domain as "history" | "live" | "artifacts",
      fact: { source: { producer: "adapter" as const, sourceId: `conversation:${scope.kind === "agent" ? scope.key.agentKind : ""}`,
        sourceEpoch: current.source.epoch, sourceRevision: current.source.seq },
      availability: "unknown" as const, completeness: "unknown" as const, value: null } }));
  }

  /**
   * ADR-0032 §5：patch 永远不是恢复基线，所以一条已经不可信的基线**不能**靠把 `ready` 改成
   * false 来修复：那样保留的 epoch/seq 仍是旧的，下一块补丁要么因 epoch 不符被拒成
   * `handshake_base_mismatch`，要么因 baseSeq 落后被拒成 `patch_baseline_mismatch`，此后每一块
   * 补丁都同样被拒（现场就是这个稳定状态）。作废时把整份当前状态连同它的 epoch/seq 一起丢掉，
   * 下一块补丁就按「还没有基线」的握手处理；已退役的 epoch 仍由 Registry 拦截。
   */
  invalidateBaseline(scope: StateScope, companion?: PreparedRegistryCommit): void {
    if (scope.kind !== "agent") return;
    const key = scopeKey(scope), current = this.#current.get(key);
    this.#registry.commitTransaction([...this.#retiredFacts(scope, current), ...(companion?.changes ?? [])], () => {
      if (current !== undefined) this.#forget(key);
      companion?.onCommitted();
    });
  }
  /** 断线只丢“可恢复性”，保留已读到的行供按 id 取回原文；重连后由真实快照重建。 */
  offline(scope: StateScope, companion?: PreparedRegistryCommit): void {
    if (scope.kind !== "agent") return;
    const current = this.#current.get(scopeKey(scope));
    this.#registry.commitTransaction([...this.#retiredFacts(scope, current), ...(companion?.changes ?? [])], () => {
      if (current) current.source.ready = false;
      companion?.onCommitted();
    });
  }
}

function extractMessageText(msg: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof msg.text === "string" && msg.text.trim()) parts.push(msg.text.trim());
  if (typeof msg.content === "string" && msg.content.trim()) {
    parts.push(msg.content.trim());
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        parts.push(b.text.trim());
      } else if (b.type === "tool_call" || b.type === "toolCall") {
        const summary = b.summary && typeof b.summary === "object" ? (b.summary as Record<string, unknown>) : undefined;
        const label = typeof summary?.title === "string"
          ? summary.title
          : typeof b.name === "string"
            ? b.name
            : "tool";
        parts.push(`[tool: ${label}]`);
      }
    }
  }
  const toolSummary = msg.toolSummary && typeof msg.toolSummary === "object"
    ? (msg.toolSummary as Record<string, unknown>)
    : undefined;
  if (parts.length === 0 && toolSummary) {
    const title = typeof toolSummary.title === "string" ? toolSummary.title : typeof toolSummary.toolName === "string" ? toolSummary.toolName : "tool";
    const status = typeof toolSummary.status === "string" ? ` (${toolSummary.status})` : "";
    parts.push(`[${title}${status}]`);
  }
  return parts.join("\n");
}
