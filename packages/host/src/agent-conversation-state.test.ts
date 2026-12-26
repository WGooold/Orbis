import { describe, expect, it } from "vitest";
import { RuntimeEventSchema, createToolSummary, displayBatchFor, prepareSessionSync, selectPreparedSessionSync, type AgentExecutionState, type RemoteSessionEntry, type RuntimeEvent } from "@orbis/protocol";
import { AgentConversationState } from "./agent-conversation-state.js";
import { AgentStateFacts } from "./agent-state-facts.js";
import { AgentStateRegistry, type StateScope } from "./agent-state-registry.js";

const scope: StateScope = { kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId: "s" } };
const snapshot = (epoch = "e", seq = 1): Extract<RuntimeEvent, { type: "session.snapshot" }> => ({
  type: "session.snapshot", sessionId: "s", syncId: "sync", range: "preview", cursor: { leafId: "a" }, mode: "replace", entries: [],
  source: { epoch, seq, ready: true }, checkpoint: { checkpointId: "c", head: { leafId: "a" }, headCompleteness: "complete", inventoryComplete: true },
  live: { complete: true, turn: { turnId: "turn", startedAt: 1 }, messages: [{ finished: true, contentComplete: true, message: { messageId: "m", role: "assistant", content: [{ type: "text", text: "finished but not persisted" }], timestamp: 1 } }], tools: [] },
});
describe("Host conversation projection", () => {
  it("accepts branch-filtered patch display and the next live update without allowing missing active rows", () => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const row = (entryId: string, parentId: string | null): RemoteSessionEntry => ({ entryId, parentId,
      type: "message", timestamp: "2026-10-30T00:00:00.000Z", data: { message: { role: "assistant", content: entryId } } });
    const root = row("a", null);
    const initial = snapshot(); initial.entries = [root];
    initial.display = displayBatchFor([root], new Map([[root.entryId, root]]), root.entryId);
    expect(model.accept(scope, initial)).toBe(true);
    // Claude's parallel tool results point to their own call rows. Both are canonical,
    // but only the second result lies on the current head's parent chain.
    const entries = [row("call-1", "a"), row("call-2", "call-1"), row("result-1", "call-1"), row("result-2", "call-2")];
    const all = new Map([root, ...entries].map(entry => [entry.entryId, entry]));
    const display = displayBatchFor(entries, all, "result-2")!;
    expect(display.entries.map(row => row.entryId)).toEqual(["call-1", "call-2", "result-2"]);
    const patch: Extract<RuntimeEvent, { type: "session.patch" }> = {
      type: "session.patch", sessionId: "s", source: { epoch: "e", seq: 2, ready: true }, baseSeq: 1, seq: 2,
      checkpointId: "e:2", head: { leafId: "result-2" }, headCompleteness: "complete", live: initial.live!, entries, display,
    };
    expect(model.accept(scope, { ...patch, display: { ...display, entries: display.entries.filter(row => row.entryId !== "call-2") } })).toBe(false);
    expect(model.accept(scope, patch)).toBe(true);
    expect(model.accept(scope, { ...patch, source: { epoch: "e", seq: 3, ready: true }, baseSeq: 2, seq: 3,
      entries: [], display: undefined, live: { ...initial.live!, messages: [] } })).toBe(true);
    const recovered = model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "reopen", range: "preview" });
    expect(recovered?.entries.map(entry => entry.entryId)).toEqual(["a", "call-1", "call-2", "result-2"]);
  });

  it.each(["pi", "claude"] as const)("requires text belonging to the just-finished %s turn, not the previous reply", agentKind => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const key: StateScope = { kind: "agent", key: { hostId: "h", agentKind, sessionId: "s" } };
    const turn = { turnId: "new", startedAt: 200, durationMs: 10 };
    const initial = snapshot();
    const prior: RemoteSessionEntry = { entryId: "a", parentId: null, type: "message", timestamp: "1",
      data: { message: { role: "assistant", content: "prior answer", timestamp: 100 } } };
    initial.entries = [prior];
    initial.display = displayBatchFor([prior], new Map([[prior.entryId, prior]]), prior.entryId);
    initial.live = { complete: true, turn, tools: [], messages: [{ finished: true, contentComplete: true,
      message: { messageId: "reasoning", role: "assistant", timestamp: 203, content: [{ type: "thinking", text: "not a reply" }] } }] };
    expect(model.accept(key, initial)).toBe(true);
    expect(model.recentTranscript(key, 1, undefined, true)).toEqual([{ role: "assistant", text: "prior answer" }]);
    expect(model.completedTurnReply(key, turn)).toBeUndefined();
    const next = { ...initial, source: { epoch: "e", seq: 2, ready: true }, live: { ...initial.live,
      messages: [{ finished: true, contentComplete: true, message: { messageId: "final", role: "assistant" as const,
        timestamp: 205, content: [{ type: "text" as const, text: "current answer" }] } }] } };
    expect(model.accept(key, next)).toBe(true);
    expect(model.completedTurnReply(key, turn)).toBe("current answer");
    expect(model.completedTurnReply(key, { ...turn, turnId: "different" })).toBeUndefined();
  });

  it.each(["pi", "claude"] as const)("requires a turn anchor for persisted %s replies with an identical millisecond", agentKind => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const key: StateScope = { kind: "agent", key: { hostId: "h", agentKind, sessionId: "s" } };
    const turn = { turnId: "new", startedAt: 200 };
    const row = (entryId: string, parentId: string | null): RemoteSessionEntry => ({ entryId, parentId, type: "message", timestamp: "200",
      data: { message: { role: "assistant", content: entryId, timestamp: turn.startedAt } } });
    const prior = row("a", null);
    const initial = snapshot();
    initial.entries = [prior];
    initial.display = displayBatchFor([prior], new Map([[prior.entryId, prior]]), prior.entryId);
    initial.live = { complete: true, turn, tools: [], messages: [] };
    expect(model.accept(key, initial)).toBe(true);
    const completed = { ...turn, outcome: "completed" as const, durationMs: 0 };
    expect(model.completedTurnReply(key, completed)).toBeUndefined();
    const reply = row("current", "a");
    const patch: Extract<RuntimeEvent, { type: "session.patch" }> = {
      type: "session.patch", sessionId: "s", source: { epoch: "e", seq: 2, ready: true }, seq: 2, baseSeq: 1,
      checkpointId: "e:2", head: { leafId: reply.entryId }, headCompleteness: "complete", entries: [reply],
      display: displayBatchFor([reply], new Map([["a", prior], [reply.entryId, reply]]), reply.entryId),
      live: { complete: true, turn: completed, messages: [], tools: [] },
    };
    expect(model.accept(key, patch)).toBe(true);
    expect(model.completedTurnReply(key, completed)).toBe("current");
  });

  it("invalidates a stale source baseline without serving cached preview state", () => {
    const model = new AgentConversationState(new AgentStateRegistry());
    expect(model.accept(scope, snapshot("old-source", 8))).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);

    model.invalidateBaseline(scope);
    expect(model.hasBaseline(scope)).toBe(false);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "stale", range: "preview",
      knownState: { epoch: "old-source", seq: 8, head: { leafId: "a" } } })).toBeUndefined();

    const fresh = snapshot("new-source", 1);
    const entry: RemoteSessionEntry = { entryId: "a", parentId: null, type: "message", timestamp: "1", data: { text: "fresh" } };
    fresh.entries = [entry];
    fresh.display = displayBatchFor([entry], new Map([[entry.entryId, entry]]), entry.entryId);
    expect(model.accept(scope, fresh)).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "fresh", range: "preview" }))
      .toMatchObject({ syncId: "fresh", source: { epoch: "new-source", seq: 1 }, selection: "snapshot", entries: [entry] });
  });

  // CODEX-SOURCE-02：现场 1076 条 `handshake_base_mismatch` 的成因。把 `ready` 改成 false 不足以
  // 修好一条不可信的基线：旧的 epoch/seq 留着，之后每一块补丁都因 baseSeq 落后或 epoch 不符被拒，
  // 整条会话永久停更。作废必须连 epoch/seq 一起丢。
  const patch = (epoch: string, seq: number, ready = true): Extract<RuntimeEvent, { type: "session.patch" }> => ({
    type: "session.patch", sessionId: "s", source: { epoch, seq, ready }, baseSeq: seq - 1, seq, checkpointId: `${epoch}:${seq}`,
    head: { leafId: "a" }, headCompleteness: "complete", live: { complete: ready, turn: null, messages: [], tools: [] },
  });

  it("recovers a rejected patch stream after the source epoch changes", () => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const reasons: string[] = [];
    expect(model.accept(scope, snapshot("E1", 8))).toBe(true);
    // 运行时换了 epoch：旧基线不可能再用这块补丁衔接上。
    expect(model.accept(scope, patch("E2", 1), undefined, reason => reasons.push(reason))).toBe(false);
    expect(reasons.at(-1)).toBe("patch_baseline_mismatch");

    model.invalidateBaseline(scope);
    // 作废之后，下一块补丁作为握手被接收，流不再卡死。
    expect(model.accept(scope, patch("E2", 2), undefined, reason => reasons.push(reason))).toBe(true);
    expect(model.accept(scope, patch("E2", 3))).toBe(true);
    // 握手不是恢复基线：只有快照能重建它（ADR-0032 §5）。
    expect(model.hasBaseline(scope)).toBe(false);
    expect(model.accept(scope, snapshot("E2", 4))).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);
  });

  it("recovers a patch stream whose base sequence fell behind after a gap", () => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const reasons: string[] = [];
    expect(model.accept(scope, snapshot("E1", 8))).toBe(true);
    // 丢了一块补丁：seq 10 的 baseSeq 是 9，而基线还停在 8。
    expect(model.accept(scope, patch("E1", 10), undefined, reason => reasons.push(reason))).toBe(false);
    expect(reasons.at(-1)).toBe("patch_baseline_mismatch");
    model.invalidateBaseline(scope);
    expect(model.accept(scope, patch("E1", 11), undefined, reason => reasons.push(reason))).toBe(true);
  });

  it("still rejects a delayed patch from an epoch retired before invalidation", () => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const reasons: string[] = [];
    expect(model.accept(scope, snapshot("E1", 8))).toBe(true);
    // 正常的换 epoch 边界（未就绪补丁）退掉 E1。
    expect(model.accept(scope, patch("E2", 1, false))).toBe(true);
    expect(model.accept(scope, patch("E2", 2))).toBe(true);
    model.invalidateBaseline(scope);
    expect(model.accept(scope, patch("E1", 9), undefined, reason => reasons.push(reason))).toBe(false);
    expect(reasons.at(-1)).toMatch(/retired_source_epoch/u);
    expect(model.accept(scope, patch("E2", 3), undefined, reason => reasons.push(reason))).toBe(true);
  });

  // CODEX-SOURCE-04: exhaust the shipped epoch budget, including the registry
  // left behind by invalidation, then recover without admitting any stale frames.
  it("replaces a capped conversation only with a verified ready preview", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const preview = (epoch: string, seq = 1): ReturnType<typeof snapshot> => {
      const event = snapshot(epoch, seq);
      const tail: RemoteSessionEntry = { entryId: "a", parentId: "older", type: "message", timestamp: "1", data: { epoch } };
      return { ...event, selection: "snapshot", complete: false, hasOlder: true, rangeStatus: "limit_reached", entries: [tail],
        display: { projectionVersion: 2, windowStart: null, entries: [{ entryId: "a", displayId: "a", nativeType: "message", kind: "message",
          message: { messageId: "a", role: "assistant", content: [{ type: "text", text: epoch }], timestamp: 1 }, reason: null }] } };
    };
    const page = (epoch: string): ReturnType<typeof snapshot> => ({ type: "session.snapshot", range: "history", mode: "prepend",
      sessionId: "s", syncId: "history", beforeEntryId: "a", cursor: { leafId: "a" }, complete: true,
      entries: [{ entryId: "older", parentId: null, type: "message", timestamp: "0", data: { epoch } }], source: { epoch, seq: 1, ready: true } });
    const reasons: string[] = [];
    const rejected = (reason: string) => reasons.push(reason);
    for (let index = 0; index <= 64; index++) expect(model.accept(scope, preview(`e${index}`))).toBe(true);
    expect(model.accept(scope, page("e64"))).toBe(true);
    expect(model.accept(scope, patch("current", 1, false), undefined, rejected)).toBe(false);
    expect(reasons.at(-1)).toBe("registry_source_epoch_limit:history");
    model.invalidateBaseline(scope);
    expect(model.hasBaseline(scope)).toBe(false);
    expect(model.accept(scope, preview("current"), undefined, rejected)).toBe(false);
    expect(reasons.at(-1)).toBe("registry_source_epoch_limit:history");

    // A correlated partial preview or a retired epoch is still ineligible.
    const current = preview("current");
    expect(model.accept(scope, { ...current, live: { ...current.live!, complete: false } }, undefined, rejected, true)).toBe(false);
    expect(model.accept(scope, { ...current, entries: [], display: undefined }, undefined, rejected, true)).toBe(false);
    expect(model.accept(scope, preview("e63", 9), undefined, rejected, true)).toBe(false);
    expect(model.accept(scope, page("current"), undefined, rejected, true)).toBe(false);
    const before = registry.read(scope, "history")!;
    expect(model.accept(scope, current, undefined, rejected, true)).toBe(true);
    expect(registry.read(scope, "history")).toMatchObject({ revision: before.revision + 1, source: { sourceEpoch: "current" } });
    expect(model.hasBaseline(scope)).toBe(true);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "latest", range: "preview" }))
      .toMatchObject({ source: { epoch: "current" }, hasOlder: true, entries: current.entries });
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "page", range: "history", beforeEntryId: "a" })).toBeUndefined();
    expect(model.accept(scope, page("current"))).toBe(true);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "page", range: "history", beforeEntryId: "a" }))
      .toMatchObject({ entries: page("current").entries });
    expect(model.accept(scope, patch("current", 2))).toBe(true);
    for (const epoch of ["e0", "e63", "e64"]) {
      expect(model.accept(scope, patch(epoch, 1, false))).toBe(false);
      expect(model.accept(scope, page(epoch))).toBe(false);
      expect(model.accept(scope, preview(epoch, 9))).toBe(false);
    }
    // The bounded set stays full: eviction never allows an ordinary cross-epoch patch.
    expect(model.accept(scope, patch("next", 1, false))).toBe(false);
    expect(model.accept(scope, preview("next"), undefined, rejected, true)).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);
  });

  it("supports 256 current sessions with the default registry and rejects the 257th atomically", () => {
    const registry = new AgentStateRegistry();
    const model = new AgentConversationState(registry);
    for (let index = 0; index < 257; index++) {
      const sessionId = `session-${index}`;
      const target: StateScope = { kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId } };
      expect(model.accept(target, { ...snapshot(), sessionId })).toBe(index < 256);
      expect(model.hasBaseline(target)).toBe(index < 256);
    }
    expect(model.stats().currentSessions).toBe(256);
    expect(model.stats().currentBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
  });
  it("commits history and complete recoverable live inventory atomically", () => {
    const registry = new AgentStateRegistry(); const model = new AgentConversationState(registry);
    const observed: unknown[] = [];
    registry.subscribe(() => { observed.push({ history: registry.read(scope, "history")?.availability, live: registry.read(scope, "live")?.value, baseline: model.hasBaseline(scope) }); });
    expect(model.accept(scope, snapshot())).toBe(true);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every(value => JSON.stringify(value) === JSON.stringify({ history: "ready", live: snapshot().live, baseline: true }))).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);
  });
  it("rejects old sequences and retired epochs, and never lets history paging change head/live", () => {
    const registry = new AgentStateRegistry(); const model = new AgentConversationState(registry);
    expect(model.accept(scope, snapshot("e", 3))).toBe(true);
    expect(model.accept(scope, snapshot("e", 2))).toBe(false);
    const page = { ...snapshot("e", 1), range: "history" as const, checkpoint: undefined, live: undefined, cursor: { leafId: "old" } };
    expect(model.accept(scope, page)).toBe(true);
    expect(registry.read<{ head: { leafId: string } }>(scope, "history")?.value?.head.leafId).toBe("a");
    expect(model.accept(scope, snapshot("replacement", 0))).toBe(true);
    expect(model.accept(scope, snapshot("e", 999))).toBe(false);
  });
  it("does not publish a partial transaction when a live inventory exceeds budget", () => {
    const registry = new AgentStateRegistry({ maxValueBytes: 400 }); const model = new AgentConversationState(registry);
    const event = snapshot(); event.live!.messages[0]!.message.content = [{ type: "text", text: "x".repeat(800) }];
    expect(model.accept(scope, event)).toBe(false);
    expect(registry.snapshot(scope)).toEqual([]);
  });
  it("rejects missing patch bases and cross-session writes, bounds history pages", () => {
    const registry = new AgentStateRegistry(); const model = new AgentConversationState(registry);
    model.accept(scope, snapshot());
    expect(model.accept(scope, { ...snapshot(), sessionId: "another" })).toBe(false);
    const initial = snapshot();
    expect(model.accept(scope, { type: "session.patch", sessionId: "s", source: { epoch: "e", seq: 5, ready: true },
      baseSeq: 3, seq: 5, checkpointId: "p", head: { leafId: "a" }, headCompleteness: "complete", live: initial.live! })).toBe(false);
    for (let i = 0; i < 300; i++) model.accept(scope, { ...initial, range: "history", checkpoint: undefined, live: undefined, syncId: `page${i}`, beforeEntryId: `before${i}` });
    expect(model.stats().pages).toBe(256);
    expect(model.stats().bytes).toBeLessThanOrEqual(32 * 1024 * 1024);
  });

  it("never lets a patch become a baseline, even when the source has not pushed a snapshot yet", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const patch: Extract<RuntimeEvent, { type: "session.patch" }> = { type: "session.patch", sessionId: "s", source: { epoch: "e", seq: 1, ready: true }, baseSeq: 0, seq: 1, checkpointId: "p", head: { leafId: "a" }, headCompleteness: "complete", live: snapshot().live! };
    // Codex and DSH publish patches before any snapshot: content keeps flowing, the model stays unreconciled.
    expect(model.accept(scope, patch)).toBe(true);
    expect(model.hasBaseline(scope)).toBe(false);
    expect(registry.read(scope, "live")?.availability).toBe("ready");
    expect(registry.read<{ turn: unknown }>(scope, "live")?.value?.turn).toEqual(patch.live.turn);
    expect(registry.read(scope, "history")).toMatchObject({ availability: "unknown" });
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "unreconciled", range: "preview" })).toBeUndefined();
    // The next patch continues the handshake; a gap still requires the source to re-baseline.
    expect(model.accept(scope, { ...patch, source: { epoch: "e", seq: 2, ready: true }, baseSeq: 1, seq: 2 })).toBe(true);
    expect(model.accept(scope, { ...patch, source: { epoch: "e", seq: 3, ready: true }, baseSeq: 1, seq: 3 })).toBe(false);
    expect(model.accept(scope, snapshot("e", 4))).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);
    const unknown = { ...patch, source: { epoch: "new", seq: 1, ready: false }, headCompleteness: "unknown" as const, live: { ...patch.live, complete: false } };
    expect(model.accept(scope, unknown)).toBe(true);
    expect(registry.read(scope, "live")).toMatchObject({ availability: "unknown", source: { sourceEpoch: "new" } });
    expect(model.hasBaseline(scope)).toBe(false);
    expect(model.accept(scope, snapshot("e", 999))).toBe(false);
    expect(model.accept(scope, { ...patch, source: { epoch: "new", seq: 2, ready: true }, baseSeq: 1, seq: 2 })).toBe(true);
    expect(model.hasBaseline(scope)).toBe(false);
    expect(model.accept(scope, snapshot("new", 2))).toBe(true);
  });

  it("does not advertise offline cache as a current baseline, even for a conditional client", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    model.accept(scope, snapshot()); model.offline(scope);
    expect(model.hasBaseline(scope)).toBe(false);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "after", range: "preview", knownState: { epoch: "e", seq: 1, head: { leafId: "a" } } })).toBeUndefined();
    expect(model.accept(scope, { ...snapshot(), selection: "unchanged", mode: "append", live: undefined })).toBe(false);
    expect(model.accept(scope, snapshot())).toBe(true);
  });

  it("records artifact references from the canonical display and keeps them after live is gone", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const report = { artifactId: "11111111-1111-4111-8111-111111111111", fileName: "report.pdf",
      mimeType: "application/pdf", size: 42, sha256: "a".repeat(64) };
    const chart = { artifactId: "22222222-2222-4222-8222-222222222222", fileName: "chart.png",
      mimeType: "image/png", size: 7, sha256: "b".repeat(64) };
    const entry = (id: string) => ({ entryId: id, parentId: id === "a" ? null : "a", type: "message",
      timestamp: "2026-01-01T00:00:00.000Z", data: { message: { role: "tool", content: [] } } });
    const event = snapshot();
    event.entries = [entry("a"), entry("b")];
    event.display = {
      projectionVersion: 2, windowStart: null, entries: [
        { displayId: "a", entryId: "a", nativeType: "message", kind: "message", reason: null,
          message: { messageId: "a", role: "tool", timestamp: 1, content: [{ type: "artifact", artifact: report }] } },
        { displayId: "b", entryId: "b", nativeType: "message", kind: "message", reason: null,
          message: { messageId: "b", role: "assistant", timestamp: 2, content: [{ type: "text", text: "done" }] } },
      ],
    };
    event.live = { complete: true, turn: null, tools: [], messages: [{ finished: false, contentComplete: true,
      message: { messageId: "live-row", role: "assistant", timestamp: 3, content: [{ type: "artifact", artifact: chart }] } }] };
    expect(model.accept(scope, event)).toBe(true);
    const references = () => registry.read<Record<string, { messageId: string }>>(scope, "artifacts")?.value ?? {};
    // Canonical display and live inventory are two sources of the same reference index.
    expect(Object.keys(references())).toEqual([report.artifactId, chart.artifactId]);
    expect(references()[report.artifactId]?.messageId).toBe("a");

    // A later page (or a snapshot whose live is empty) must not drop references that already arrived.
    const page = { ...snapshot("e", 1), range: "history" as const, checkpoint: undefined, live: undefined,
      entries: [], display: undefined, cursor: { leafId: "a" } };
    expect(model.accept(scope, page)).toBe(true);
    expect(model.accept(scope, { ...snapshot("e", 2), selection: "state", mode: "append", entries: [], display: undefined, live: { complete: true, turn: null, messages: [], tools: [] } })).toBe(true);
    expect(Object.keys(references())).toEqual([report.artifactId, chart.artifactId]);
  });

  it("serves a first preview with canonical entries and their supplied display at the same capture", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const event = snapshot(); event.entries = [{ entryId: "a", parentId: null, type: "native", timestamp: "now", data: {} }];
    event.display = { projectionVersion: 2, windowStart: null, entries: [{ displayId: "a", entryId: "a", nativeType: "native", kind: "message", message: event.live!.messages[0]!.message, reason: null }] };
    expect(model.accept(scope, event)).toBe(true);
    const result = model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "first", range: "preview" });
    expect(result).toMatchObject({ syncId: "first", selection: "snapshot", mode: "replace", entries: event.entries, display: event.display, live: event.live, complete: true });
    expect(RuntimeEventSchema.safeParse(result).success).toBe(true);
    const duplicate = { ...event, syncId: "again" }; model.accept(scope, duplicate);
    expect(model.stats().pages).toBe(1);
  });

  it("accepts and recovers Pi pages crossing a declared display window without allowing missing visible rows", () => {
    const model = new AgentConversationState(new AgentStateRegistry());
    const message = (entryId: string, parentId: string | null): RemoteSessionEntry => ({ entryId, parentId,
      type: "message", timestamp: "t", data: { message: { role: "user", content: [{ type: "text", text: entryId }], timestamp: 1 } } });
    const entries: RemoteSessionEntry[] = [message("old", null), message("kept", "old"),
      { entryId: "summary", parentId: "kept", type: "compaction", timestamp: "t",
        data: { summary: "compacted history", firstKeptEntryId: "kept", tokensBefore: 100 } }];
    const prepared = prepareSessionSync(entries, "s", "summary");
    const initial = snapshot();
    const source = { version: initial.source!, live: initial.live!,
      checkpoint: { ...initial.checkpoint!, head: { leafId: "summary" } } };
    const preview = selectPreparedSessionSync(prepared, { sessionId: "s", syncId: "preview", range: "preview", maxEntries: 1 }, [], source);
    expect(model.accept(scope, preview)).toBe(true);
    const page = selectPreparedSessionSync(prepared, { sessionId: "s", syncId: "page", range: "history",
      beforeEntryId: "summary", maxEntries: 2 }, [], source);
    expect(page.entries.map(entry => entry.entryId)).toEqual(["old", "kept"]);
    expect(page.display?.entries.map(row => row.entryId)).toEqual(["kept"]);
    expect(model.accept(scope, page)).toBe(true);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "retry", range: "history",
      beforeEntryId: "summary", maxEntries: 2 })).toMatchObject({ syncId: "retry", entries: page.entries, display: page.display });
    const full = selectPreparedSessionSync(prepared, { sessionId: "s", syncId: "full", range: "preview", maxEntries: 3 }, [], source);
    expect(model.accept(scope, full)).toBe(true);
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "reopen", range: "preview", maxEntries: 3 }))
      .toMatchObject({ entries: full.entries, display: { windowStart: "kept", entries: expect.arrayContaining(full.display!.entries) } });
    // The window only exempts its excluded prefix, never a missing row inside the visible range.
    expect(model.accept(scope, { ...full, display: { ...full.display!, entries: full.display!.entries.filter(row => row.entryId !== "kept") } })).toBe(false);
    expect(model.accept(scope, { ...page, display: { ...page.display!, windowStart: null } })).toBe(false);
    expect(model.accept(scope, { ...page, display: { ...page.display!, windowStart: "outside" } })).toBe(false);
    expect(model.accept(scope, { ...page, display: { ...page.display!, entries: [...page.display!.entries, page.display!.entries[0]!] } })).toBe(false);
    expect(model.accept(scope, { ...page, display: { ...page.display!, entries: [{ ...page.display!.entries[0]!, entryId: "outside" }] } })).toBe(false);
  });

  it("commits the execution turn and recovery cache before publishing the conversation change", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const facts = new AgentStateFacts({ registry, hostId: "h", kindOf: () => "pi" });
    facts.observe("r", { type: "runtime.metadata", metadata: { runtimeId: "r", name: "Pi", cwd: "D:/repo", status: "running", sessionId: "s" } });
    const observed: unknown[] = [];
    registry.subscribe(change => { if (change.kind === "committed") observed.push({ turn: registry.read<AgentExecutionState>(scope, "execution")?.value?.turn, live: registry.read<{ turn: unknown }>(scope, "live")?.value?.turn, baseline: model.hasBaseline(scope) }); });
    const event = snapshot();
    expect(model.accept(scope, event, ready => facts.prepareConversation("r", event, ready))).toBe(true);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every(value => JSON.stringify(value) === JSON.stringify({ turn: event.live!.turn, live: event.live!.turn, baseline: true }))).toBe(true);
    facts.observe("r", { type: "turn.started", turnId: "late", startedAt: 999 });
    expect(registry.read<AgentExecutionState>(scope, "execution")?.value?.turn).toEqual(event.live!.turn);
    model.offline(scope, facts.prepareOffline("r"));
    expect(registry.read(scope, "execution")?.availability).toBe("unknown");
    expect(registry.read(scope, "live")?.availability).toBe("unknown");
  });

  it("keeps an authoritative runtime status while a new conversation baseline is incomplete", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const facts = new AgentStateFacts({ registry, hostId: "h", kindOf: () => "pi" });
    facts.observe("r", { type: "runtime.metadata", metadata: { runtimeId: "r", name: "Pi", cwd: "D:/repo", status: "running", sessionId: "s" } });
    const state = registry.read<AgentExecutionState>(scope, "execution");
    expect(state?.availability).toBe("ready");
    const incomplete = { ...snapshot(), cursor: { leafId: null }, source: { epoch: "new", seq: 1, ready: false },
      checkpoint: { checkpointId: "new:1", head: { leafId: null }, headCompleteness: "unknown" as const, inventoryComplete: false },
      live: { complete: false, turn: null, messages: [], tools: [] } };
    expect(model.accept(scope, incomplete, ready => facts.prepareConversation("r", incomplete, ready))).toBe(true);
    expect(registry.read<AgentExecutionState>(scope, "execution")?.value).toEqual(state?.value);
    expect(registry.read(scope, "history")?.availability).toBe("unknown");
  });

  it("does not reset a new session's execution on successive handshake patches before its first preview", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry);
    const facts = new AgentStateFacts({ registry, hostId: "h", kindOf: () => "pi" });
    facts.observe("r", { type: "runtime.metadata", metadata: { runtimeId: "r", name: "Pi", cwd: "D:/repo", status: "running", sessionId: "s" } });
    const patch: Extract<RuntimeEvent, { type: "session.patch" }> = {
      type: "session.patch", sessionId: "s", source: { epoch: "e", seq: 1, ready: true }, baseSeq: 0, seq: 1,
      checkpointId: "e:1", head: { leafId: null }, headCompleteness: "complete", live: snapshot().live!,
    };
    expect(model.accept(scope, patch, ready => facts.prepareConversation("r", patch, ready))).toBe(true);
    expect(model.hasBaseline(scope)).toBe(false);
    expect(registry.read<AgentExecutionState>(scope, "execution")).toMatchObject({ availability: "ready", value: { phase: "running" } });
    facts.observe("r", { type: "runtime.status", status: "idle" });
    const settled = { ...patch, source: { epoch: "e", seq: 2, ready: true }, baseSeq: 1, seq: 2,
      live: { complete: true, turn: null, messages: [], tools: [] } };
    expect(model.accept(scope, settled, ready => facts.prepareConversation("r", settled, ready))).toBe(true);
    expect(registry.read<AgentExecutionState>(scope, "execution")).toMatchObject({ availability: "ready", value: { phase: "idle" } });
    const preview = { ...snapshot("e", 2), cursor: { leafId: null },
      checkpoint: { checkpointId: "e:2", head: { leafId: null }, headCompleteness: "complete" as const, inventoryComplete: true }, live: settled.live };
    expect(model.accept(scope, preview, ready => facts.prepareConversation("r", preview, ready))).toBe(true);
    expect(model.hasBaseline(scope)).toBe(true);
    expect(registry.read<AgentExecutionState>(scope, "execution")).toMatchObject({ availability: "ready", value: { phase: "idle", turn: null } });
  });

  it("rolls back companion accumulators and versions when any conversation value is rejected", () => {
    const registry = new AgentStateRegistry({ maxValueBytes: 800 }), model = new AgentConversationState(registry);
    const facts = new AgentStateFacts({ registry, hostId: "h", kindOf: () => "pi" });
    facts.observe("r", { type: "runtime.metadata", metadata: { runtimeId: "r", name: "Pi", cwd: "D:/repo", status: "running", sessionId: "s" } });
    const before = registry.snapshot(scope), event = snapshot(); event.live!.messages[0]!.message.content = [{ type: "text", text: "x".repeat(1000) }];
    expect(model.accept(scope, event, ready => facts.prepareConversation("r", event, ready))).toBe(false);
    expect(registry.snapshot(scope)).toEqual(before);
    facts.observe("r", { type: "runtime.status", status: "idle" });
    expect(registry.read<AgentExecutionState>(scope, "execution")?.value?.turn).toBeNull();
  });

  it("bounds current sessions and bytes, marks over-budget captures unknown, and releases on reset/end", () => {
    const registry = new AgentStateRegistry(), model = new AgentConversationState(registry, { maxCurrentSessions: 1, maxCurrentBytes: 1500, maxPageBytes: 1000 });
    expect(model.accept(scope, snapshot())).toBe(true);
    const otherScope: StateScope = { kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId: "other" } };
    expect(model.accept(otherScope, { ...snapshot(), sessionId: "other" })).toBe(false);
    const large = snapshot("e", 2); large.live!.messages[0]!.message.content = [{ type: "text", text: "x".repeat(2000) }];
    expect(model.accept(scope, large)).toBe(true);
    expect(registry.read(scope, "live")?.availability).toBe("unknown");
    expect(model.stats().currentBytes).toBeLessThanOrEqual(1500);
    registry.endScope(scope); expect(model.stats().currentSessions).toBe(0);
    model.accept(scope, snapshot()); registry.beginModelEpoch();
    expect(model.stats()).toEqual({ pages: 0, bytes: 0, currentSessions: 0, currentBytes: 0 });
  });

  // ADR-0039 §2/§3：entries 以冻结的引用进入权威模型（不再深拷贝），live 保持可变。
  it("freezes accepted entries and keeps live mutable", () => {
    const registry = new AgentStateRegistry(); const model = new AgentConversationState(registry);
    const entry = { entryId: "a", parentId: null, type: "message", timestamp: "t",
      data: { message: { messageId: "a", role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } } };
    const event = { ...snapshot(), mode: "append" as const, cursor: { leafId: "a" }, entries: [entry] };
    expect(model.accept(scope, event)).toBe(true);

    // 冻结发生在**传入的那个对象**上：adapter 事后原地改写会抛错，而不是静默分叉。
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.data.message.content)).toBe(true);
    expect(() => { (entry.data.message.content[0] as { text: string }).text = "changed"; }).toThrow(TypeError);

    // 被拒绝的改写没有留下痕迹，权威模型仍是原文。
    expect(entry.data.message.content[0]).toEqual({ type: "text", text: "hello" });
    // 同 id、内容被改写（换新对象）必须被拒，否则模型会静默分叉。
    const changed = { ...entry, data: { message: { ...entry.data.message, content: [{ type: "text", text: "changed" }] } } };
    expect(model.accept(scope, { ...event, entries: [changed as unknown as typeof entry] })).toBe(false);

    // live 不能冻结：DSH/DSH-Web 的流式累加依赖原地 push。
    const live = registry.read<{ messages: Array<{ message: { content: unknown[] } }> }>(scope, "live")?.value;
    expect(Object.isFrozen(live)).toBe(false);
    expect(() => { live!.messages[0]!.message.content.push({ type: "text", text: "more" }); }).not.toThrow();
  });

  // ADR-0038 §8：按需取回未截断的原始条目（线路投影里它可能被截断）。
  it("serves the untruncated entry on demand", () => {
    const registry = new AgentStateRegistry(); const model = new AgentConversationState(registry);
    const entry = { entryId: "a", parentId: null, type: "message", timestamp: "t",
      data: { message: { messageId: "a", role: "user", content: [{ type: "text", text: "x".repeat(200_000) }], timestamp: 1 } } };
    expect(model.accept(scope, { ...snapshot(), mode: "append" as const, cursor: { leafId: "a" }, entries: [entry] })).toBe(true);
    const full = model.entry(scope, "a");
    expect(full?.entryId).toBe("a");
    // 原文完整保留，逐字一致（截断只发生在发给设备的载荷上）。
    expect(JSON.stringify(full)).toContain("x".repeat(1000));
    expect(model.entry(scope, "missing")).toBeUndefined();
  });

  // ADR-0137：折叠过程快照保持 verifiedBaseline 与完整父链桥接，且绝不把带折叠缺口的快照回送给旧版客户端。
  it("accepts folded process baselines, bridges patches across bookends, and isolates legacy vs folded recovery", () => {
    const registry = new AgentStateRegistry();
    const model = new AgentConversationState(registry);
    const entries: RemoteSessionEntry[] = [
      { entryId: "u1", parentId: null, type: "message", timestamp: "1",
        data: { message: { messageId: "u1", role: "user", content: [{ type: "text", text: "audit repo" }], timestamp: 1 } } },
    ];
    let prev = "u1";
    for (let i = 1; i <= 6; i++) {
      const callId = `c${i}`;
      const callEntryId = `p${i}-call`;
      const resEntryId = `p${i}-res`;
      entries.push({
        entryId: callEntryId, parentId: prev, type: "message", timestamp: `${i}`,
        data: { message: { messageId: callEntryId, role: "assistant", content: [
          { type: "thinking", text: `step ${i}` },
          { type: "tool_call", toolCallId: callId, toolName: "read_file", summary: createToolSummary({
            tool: { agent: { hostId: "h", agentKind: "pi", sessionId: "s" }, toolCallId: callId },
            toolName: "read_file", phase: "finished", order: i, contents: [], durationMs: 100,
          }) },
        ], timestamp: i * 10 } },
      });
      entries.push({
        entryId: resEntryId, parentId: callEntryId, type: "message", timestamp: `${i}`,
        data: { message: { messageId: resEntryId, role: "tool", toolCallId: callId, toolName: "read_file", content: [],
          toolSummary: createToolSummary({
            tool: { agent: { hostId: "h", agentKind: "pi", sessionId: "s" }, toolCallId: callId },
            toolName: "read_file", phase: "finished", order: i, contents: [], durationMs: 100,
          }), timestamp: i * 10 + 1 } },
      });
      prev = resEntryId;
    }
    entries.push({
      entryId: "a1", parentId: prev, type: "message", timestamp: "99",
      data: { message: { messageId: "a1", role: "assistant", content: [{ type: "text", text: "audit complete" }], timestamp: 999 } },
    });

    const prepared = prepareSessionSync(entries, "s", "a1");
    const base = snapshot("fold-ep", 1);
    const source = {
      version: base.source!,
      live: { complete: true, turn: null, messages: [], tools: [] },
      checkpoint: { checkpointId: "fold-ep:1", head: { leafId: "a1" }, headCompleteness: "complete" as const, inventoryComplete: true },
    };
    const foldedPreview = selectPreparedSessionSync(
      prepared,
      { sessionId: "s", syncId: "fold-1", range: "preview", maxEntries: 30, processFold: "fold" },
      [],
      source,
    );
    expect(foldedPreview.entries.map(e => e.entryId)).toEqual(["u1", "p1-call", "p6-res", "a1"]);
    expect(foldedPreview.foldedSpans).toHaveLength(1);

    let sawVerifiedBaseline = false;
    expect(model.accept(scope, foldedPreview, (_ready, verified) => {
      sawVerifiedBaseline = verified;
      return { changes: [], onCommitted: () => {} };
    }, undefined, true)).toBe(true);
    expect(sawVerifiedBaseline).toBe(true);
    expect(model.recentTranscript(scope, 10, undefined, true)).toEqual([
      { role: "user", text: "audit repo" },
      { role: "assistant", text: "audit complete" },
    ]);

    // Legacy client (no processFold) must NOT receive folded gaps from recovery cache.
    expect(model.recover(scope, { type: "session.sync", sessionId: "s", syncId: "legacy-open", range: "preview" })).toBeUndefined();

    // Modern client (processFold: "fold") recovers the folded preview intact and never splits bookend pairs on small maxEntries.
    const recoveredFolded = model.recover(scope, {
      type: "session.sync", sessionId: "s", syncId: "modern-open", range: "preview", processFold: "fold",
    });
    expect(recoveredFolded?.entries.map(e => e.entryId)).toEqual(["u1", "p1-call", "p6-res", "a1"]);
    expect(recoveredFolded?.foldedSpans).toHaveLength(1);

    const tightRecovered = model.recover(scope, {
      type: "session.sync", sessionId: "s", syncId: "modern-tight", range: "preview", maxEntries: 2, processFold: "fold",
    });
    // Cutting at maxEntries=2 would split (p1-call, p6-res), so pair-safe slicing trims to ["a1"] without orphaned spans.
    expect(tightRecovered?.entries.map(e => e.entryId)).toEqual(["a1"]);
    expect(tightRecovered?.foldedSpans).toBeUndefined();

    // Conditional knownState unchanged works for both legacy and modern reconnects.
    expect(model.recover(scope, {
      type: "session.sync", sessionId: "s", syncId: "cond", range: "preview", processFold: "fold",
      knownState: { epoch: "fold-ep", seq: 1, head: { leafId: "a1" } },
    })).toMatchObject({ selection: "unchanged", entries: [] });

    // A subsequent live session.patch appends cleanly without breaking the bridged canonical prefix.
    const u2: RemoteSessionEntry = {
      entryId: "u2", parentId: "a1", type: "message", timestamp: "100",
      data: { message: { messageId: "u2", role: "user", content: [{ type: "text", text: "next question" }], timestamp: 1000 } },
    };
    const nextPatch: Extract<RuntimeEvent, { type: "session.patch" }> = {
      type: "session.patch", sessionId: "s", source: { epoch: "fold-ep", seq: 2, ready: true }, baseSeq: 1, seq: 2,
      checkpointId: "fold-ep:2", head: { leafId: "u2" }, headCompleteness: "complete",
      live: source.live, entries: [u2], display: displayBatchFor([u2], new Map([...entries, u2].map(e => [e.entryId, e])), "u2"),
    };
    expect(model.accept(scope, nextPatch)).toBe(true);
    expect(model.recentTranscript(scope, 10, undefined, true)).toEqual([
      { role: "user", text: "audit repo" },
      { role: "assistant", text: "audit complete" },
      { role: "user", text: "next question" },
    ]);
  });
});
