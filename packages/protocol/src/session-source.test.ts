import { describe, expect, it } from "vitest";
import { RecoverableSessionSource, createToolSummary, type ChatMessage, type RemoteSessionEntry, type SessionPatch, type ToolInventoryProduced } from "./index.js";
import { SESSION_SYNC_MAX_BYTES, SESSION_SYNC_PAGE_BYTES, selectSessionSyncSnapshot } from "./session-sync.js";
import { SESSION_SYNC_WRAPPER_BYTES } from "./session-sync.js";

const message: ChatMessage = { messageId: "live", role: "assistant", timestamp: 1, content: [{ type: "text", text: "answer" }] };
const entry: RemoteSessionEntry = { entryId: "entry", parentId: null, type: "message", timestamp: new Date(1).toISOString(), data: { message } };

describe("recoverable source", () => {
  it("keeps a pending coalesced update when a later transaction has no net change", () => {
    // SC60 / recovery: sync's no-op reconciliation must not discard an earlier live reply.
    const source = new RecoverableSessionSource("session", () => {}, { coalesceMs: 100 });
    source.setAvailability(true, true); source.flushPending();
    source.upsertMessage({ message, finished: false, contentComplete: true });
    source.transaction(() => source.setAvailability(true, true));
    source.flushPending();
    expect(source.published().live.messages).toMatchObject([{ message }]);
  });
  it.each([257, 1055])("recovers %i restored entries through a checkpoint and keeps later updates flowing", count => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    const entries = Array.from({ length: count }, (_, index): RemoteSessionEntry => ({
      entryId: `e${index}`, parentId: index ? `e${index - 1}` : null, type: "message",
      timestamp: new Date(index + 1).toISOString(), data: { message: { role: "user", content: `row ${index}` } },
    }));
    source.transaction(() => { source.reconcile(entries, entries.at(-1)!.entryId); source.setAvailability(true, true); });
    expect(patches.some(patch => !patch.source.ready)).toBe(true);
    expect(source.published().version).toMatchObject({ ready: true });
    expect(source.published().version.seq).toBeGreaterThan(0);
    const initial = source.published();
    const latest = { ...entry, parentId: entries.at(-1)!.entryId };
    source.reconcile([...entries, latest], latest.entryId);
    expect(patches.at(-1)).toMatchObject({ baseSeq: initial.version.seq,
      source: { epoch: initial.version.epoch, seq: initial.version.seq + 1, ready: true },
      entries: [latest], head: { leafId: latest.entryId } });
    const recovered = selectSessionSyncSnapshot([...entries, latest], "session", latest.entryId,
      { sessionId: "session", syncId: "reopen", range: "preview" }, [], source.published());
    expect(recovered.cursor.leafId).toBe(latest.entryId);
    expect(recovered.entries.at(-1)?.entryId).toBe(latest.entryId);
    for (const patch of patches) {
      expect(patch.entries?.length ?? 0).toBeLessThanOrEqual(256);
      expect(Buffer.byteLength(JSON.stringify(patch)) + SESSION_SYNC_WRAPPER_BYTES).toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    }
  });

  it("invalidates a cached baseline when an atomic canonical commit exceeds the wire budget", () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.transaction(() => { source.reconcile([entry], entry.entryId); source.setAvailability(true, true); });
    const before = source.published();
    // A single reply now fits through the shared wire projection; an indivisible multi-entry
    // replay still needs the existing epoch recovery boundary.
    const batch = Array.from({ length: 4 }, (_, index) => ({ ...entry, entryId: `large-${index}`,
      parentId: index === 0 ? entry.entryId : `large-${index - 1}`,
      data: { message: { role: "assistant", content: "x".repeat(SESSION_SYNC_PAGE_BYTES) } } }));
    const large = batch.at(-1)!;
    source.reconcile([entry, ...batch], large.entryId);
    expect(source.version.epoch).not.toBe(before.version.epoch);
    expect(patches.some(patch => patch.source.epoch === source.version.epoch && !patch.source.ready)).toBe(true);
    const recovered = selectSessionSyncSnapshot([entry, ...batch], "session", large.entryId,
      { sessionId: "session", syncId: "recovery", range: "preview", knownState: {
        epoch: before.version.epoch, seq: before.version.seq, head: before.checkpoint.head,
      } }, [], source.published());
    expect(recovered.selection).toBe("snapshot");
    expect(recovered.cursor.leafId).toBe(large.entryId);
    expect(source.published().checkpoint.head.leafId).toBe(large.entryId);
    expect(large.data.message.content.length).toBe(SESSION_SYNC_PAGE_BYTES);
  });

  it("never serves an unpublished state under an already-published seq", () => {
    // 现场：流式输出期间 Host 每 10–50 秒拒收一条 preview，原因码 `same_seq_state_mismatch`。
    // 触发条件是 live 装不进页预算：`#flush` 回滚了 seq，但状态已经改过；`snapshot()` 仍返回
    // 当前状态，于是同一个 seq 带着两份不同的 head/live 出去。Host 侧的正确行为是拒绝。
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.setAvailability(true, true);
    source.observe({ type: "turn.started", turnId: "t1", startedAt: 1 });
    // 每条约 200KB、截断后仍有 64KB；12 条超过 512KB 的页预算，必须回滚。
    for (let index = 0; index < 12; index += 1) {
      source.observe({ type: "tool.started", toolCallId: `c${index}`, toolName: "bash", arguments: { text: "x".repeat(200_000) } });
    }
    const published = patches.at(-1)!;
    // 同步响应用 published()：对外只能看到已发布的那一版，seq、head、live 必须逐字段一致。
    const wire = source.published();
    expect(wire.version).toMatchObject({ seq: published.seq, ready: true });
    expect(wire.checkpoint.head).toEqual(published.head);
    expect(wire.live).toEqual(published.live);
    // 源端自身的原文不受影响：需要全文时仍从 snapshot()/entry() 取。
    expect(source.snapshot().live.tools.length).toBe(12);
  });

  it("never drops committed entries when the live payload has to be shrunk", () => {
    // 现场症状：模型一开始流式输出（思考卡片更新），手机上的旧历史整段消失，停止输出又恢复。
    // 机制：live 超过页预算时旧实现回滚整条 patch，但 `#committed` 已经出队，条目就此丢失；
    // 下一条 patch 的 `head` 指向客户端从未收到的条目，手机侧投影退化为空列表。
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.setAvailability(true, true);
    source.observe({ type: "message.started", message: { messageId: "think", role: "assistant", timestamp: 1,
      content: [{ type: "thinking", text: "x".repeat(600_000) }] } });
    const entryA: RemoteSessionEntry = { entryId: "a", parentId: null, type: "message",
      timestamp: "2026-01-01T00:00:00.000Z", data: { message: { messageId: "u1", role: "user", timestamp: 1, content: [{ type: "text", text: "hi" }] } } };
    source.reconcile([entryA], "a");
    // 再来一次普通变化把留下的条目带出去。
    source.observe({ type: "turn.started", turnId: "t", startedAt: 1 });
    const delivered = patches.flatMap(patch => patch.entries ?? []);
    expect(delivered.map(entry => entry.entryId)).toContain("a");
    // 每条 patch 都必须装得下、且 baseSeq 连成一条链（客户端按链应用）。
    let seq = 0;
    for (const patch of patches) {
      expect(patch.baseSeq).toBe(seq);
      seq = patch.seq;
      expect(Buffer.byteLength(JSON.stringify(patch), "utf8") + SESSION_SYNC_WRAPPER_BYTES)
        .toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    }
  });

  it("keeps a whole canonical batch when the live stream exceeds the first wire budget", () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.transaction(() => {
      source.reconcile(Array.from({ length: 4 }, (_, index): RemoteSessionEntry => ({
        entryId: `e${index}`, parentId: index === 0 ? null : `e${index - 1}`, type: "message",
        timestamp: new Date(index + 1).toISOString(),
        data: { message: { messageId: `u${index}`, role: "user", timestamp: index + 1,
          content: [{ type: "text", text: `row ${index}` }] } },
      })), "e3");
      source.setAvailability(true, true);
      source.observe({ type: "message.started", message: { messageId: "think", role: "assistant", timestamp: 5,
        content: [{ type: "thinking", text: "x".repeat(300_000) }] } });
    });
    const delivered = patches.flatMap(patch => patch.entries ?? []);
    expect(delivered.map(entry => entry.entryId)).toEqual(["e0", "e1", "e2", "e3"]);
    expect(patches.find(patch => patch.entries?.length)?.entries?.map(entry => entry.entryId))
      .toEqual(["e0", "e1", "e2", "e3"]);
    let seq = 0;
    for (const patch of patches) {
      expect(patch.baseSeq).toBe(seq);
      seq = patch.seq;
      expect(Buffer.byteLength(JSON.stringify(patch), "utf8") + SESSION_SYNC_WRAPPER_BYTES)
        .toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    }
  });

  it("reads current live without publishing tool versions for an uncommitted conversation", () => {
    // DSH-SYNC-05：流式代码在同一事务内多次读取 live，不能提前发布绑定旧 seq 的工具版本。
    const pages: ToolInventoryProduced[] = [], patches: SessionPatch[] = [];
    const agent = { hostId: "host", agentKind: "dsh" as const, sessionId: "session" };
    const summary = (id: string) => createToolSummary({ tool: { agent, toolCallId: id }, toolName: "read", phase: "started", order: 0, contents: [] });
    const source = new RecoverableSessionSource("session", patch => patches.push(patch), { publishTools: page => pages.push(page) });
    source.transaction(() => { source.observe({ type: "tool.activity", summary: summary("stable") }); source.setAvailability(true, true); });
    const initial = source.published();
    pages.length = 0;
    source.transaction(() => {
      source.observe({ type: "tool.activity", summary: summary("transient") });
      const current = source.snapshot();
      expect(current.live.tools.map(tool => tool.toolCallId)).toEqual(["stable", "transient"]);
      expect(current.live.toolInventory).toBeUndefined();
      source.reconcile([{ entryId: "result", parentId: null, type: "message", timestamp: new Date(1).toISOString(),
        data: { message: { role: "toolResult", toolCallId: "transient", content: "done" } } }], "result");
      expect(source.snapshot().live.tools.map(tool => tool.toolCallId)).toEqual(["stable"]);
      expect(pages).toEqual([]);
      expect(source.published().live.toolInventory).toEqual(initial.live.toolInventory);
    });
    expect(source.published().live.toolInventory).toEqual(initial.live.toolInventory);
    expect(patches.at(-1)?.baseSeq).toBe(initial.version.seq);
    expect(patches.at(-1)?.seq).toBe(initial.version.seq + 1);
    source.observe({ type: "tool.activity", summary: summary("next") });
    const published = source.published();
    expect(pages.at(-1)?.reference).toEqual(published.live.toolInventory);
    expect(published.live.toolInventory?.source).toEqual({ epoch: published.version.epoch, seq: published.version.seq });
    expect(published.live.toolInventory?.version.revision).toBe(initial.live.toolInventory!.version.revision + 1);
  });

  it("reads more than 256 tool-only messages while keeping the wire live bounded", () => {
    // DSH-SYNC-08：原始状态读取沿用内部容量；外置工具后的线路消息仍受256条上限约束。
    const source = new RecoverableSessionSource("session", () => {}, { publishTools: () => {} });
    const agent = { hostId: "host", agentKind: "dsh" as const, sessionId: "session" };
    source.transaction(() => {
      for (let i = 0; i < 257; i++) {
        const summary = createToolSummary({ tool: { agent, toolCallId: `call-${i}` }, toolName: "read", phase: "started", order: i, contents: [] });
        source.upsertMessage({ finished: false, contentComplete: true, message: { messageId: `message-${i}`, role: "assistant", timestamp: i,
          content: [{ type: "tool_call", toolCallId: `call-${i}`, toolName: "read", summary }] } });
      }
      source.setAvailability(true, true);
    });
    expect(source.snapshot().live.messages).toHaveLength(257);
    expect(source.snapshot().live.tools).toHaveLength(257);
    expect(source.published().live).toMatchObject({ messages: [], tools: [], toolInventory: { totalCount: 257 } });
  });

  it("retains confirmed turn timing through recovery until the next turn starts", () => {
    const source = new RecoverableSessionSource("session", () => undefined);
    source.setAvailability(true, true);
    source.observe({ type: "turn.started", turnId: "t1", startedAt: 100 });
    source.observe({ type: "turn.finished", turnId: "t1", startedAt: 100, durationMs: 75 });
    expect(source.snapshot().live.turn).toEqual({ turnId: "t1", startedAt: 100, durationMs: 75 });
    source.observe({ type: "turn.started", turnId: "t2", startedAt: 200 });
    expect(source.snapshot().live.turn).toEqual({ turnId: "t2", startedAt: 200 });
  });
  it.each(["completed", "failed", "cancelled", "unknown"] as const)("recovers native %s outcome without treating timing as completion", outcome => {
    // S37: completion notifications consume versioned native evidence, including recovery and replay.
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.setAvailability(true, true);
    source.observe({ type: "turn.started", turnId: "turn", startedAt: 100 });
    source.observe({ type: "turn.finished", turnId: "turn", startedAt: 100, durationMs: 75 });
    expect(source.published().live.turn?.outcome).toBeUndefined();
    source.transaction(() => source.observe({ type: "turn.finished", turnId: "turn", startedAt: 100, durationMs: 75, outcome }));
    expect(patches.at(-1)?.live.turn).toEqual({ turnId: "turn", startedAt: 100, durationMs: 75, outcome });
    const seq = source.version.seq;
    source.observe({ type: "turn.finished", turnId: "turn", startedAt: 100, durationMs: 75 });
    expect(source.version.seq).toBe(seq);
    expect(source.published().live.turn?.outcome).toBe(outcome);
    source.observe({ type: "turn.started", turnId: "next", startedAt: 200 });
    expect(source.published().live.turn?.outcome).toBeUndefined();
  });
  it("hands a live reply to canonical storage atomically and recovers the same partition without lifecycle replay", () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.setAvailability(true, true);
    source.observe({ type: "message.started", message: { ...message, content: [] } });
    source.observe({ type: "message.finished", message });
    // Finished does not mean persisted. A sync in this window must keep the final body.
    expect(source.snapshot().live.messages).toMatchObject([{ finished: true, message }]);
    const beforeCommit = source.snapshot();
    source.transaction(() => {
      source.reconcile([entry], entry.entryId, [{ messageId: "live", entryId: "entry" }]);
    });
    const commit = patches.at(-1)!;
    expect(commit.entries).toEqual([entry]);
    expect(commit.live.messages).toEqual([]);
    expect(beforeCommit.live.messages).toHaveLength(1); // Captured response cannot mutate after commit.
    const recovered = selectSessionSyncSnapshot([entry], "session", "entry", { sessionId: "session", syncId: "recover", range: "preview" }, [], source.snapshot());
    expect(recovered.entries).toEqual([entry]);
    expect(recovered.live?.messages).toEqual([]);
    const version = source.snapshot().version;
    source.reconcile([entry], "entry");
    expect(source.snapshot().version).toEqual(version);
    source.setAvailability(false, false);
    expect(source.snapshot().checkpoint.inventoryComplete).toBe(false);
  });

  it("invalidates a corrected or rewound native history rather than confirming an old applied baseline", () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.transaction(() => { source.reconcile([entry], "entry"); source.setAvailability(true, true); });
    const old = source.snapshot();
    const corrected = { ...entry, data: { message: { ...message, content: [{ type: "text", text: "corrected" }] } } };
    source.reconcile([corrected], "entry");
    expect(source.snapshot().version.epoch).not.toBe(old.version.epoch);
    expect(patches.some(patch => !patch.source.ready)).toBe(true);
    const result = selectSessionSyncSnapshot([corrected], "session", "entry", { sessionId: "session", syncId: "recovery", range: "preview", knownState: { epoch: old.version.epoch, seq: old.version.seq, head: old.checkpoint.head } }, [], source.snapshot());
    expect(result.selection).toBe("snapshot");
    expect(result.entries).toEqual([corrected]);
  });

  // ADR-0035 §12：净效果为零的事务（只翻标量）不能推进 seq——客户端的 knownState 依赖它。
  it("does not advance the version when a transaction's net effect is zero", () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.setAvailability(true, true);
    const before = source.snapshot().version;
    patches.length = 0;
    source.transaction(() => {
      source.setAvailability(false, false);
      source.setAvailability(true, true);
    });
    expect(source.snapshot().version).toEqual(before);
    expect(patches).toHaveLength(0);
    // 真实写入必须推进：抑制不能变成漏发。
    source.observe({ type: "turn.started", turnId: "t2", startedAt: 2 });
    expect(source.snapshot().version.seq).toBe(before.seq + 1);
  });

  // ADR-0038：装不下的 live 不再静默丢弃——按线路预算截断后照常发布，
  // 并且版本只在真正发布时推进（否则 seq 缺口会让 Host 永久拒绝后续增量）。
  it("truncates an oversize live patch and keeps version continuity", () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch));
    source.setAvailability(true, true);
    source.transaction(() => source.reconcile([entry], entry.entryId));
    patches.length = 0;
    const before = source.snapshot().version;
    const big = { content: [{ type: "text", text: "y".repeat(SESSION_SYNC_MAX_BYTES) }] };
    source.observe({ type: "tool.finished", toolCallId: "c1", toolName: "read", result: big, isError: false });

    const published = patches.at(-1);
    expect(published).toBeDefined();
    expect(published!.baseSeq).toBe(before.seq);
    expect(published!.seq).toBe(before.seq + 1);
    expect(JSON.stringify(published!.live)).toContain("已截断");
    expect(Buffer.byteLength(JSON.stringify(published)) + SESSION_SYNC_WRAPPER_BYTES)
      .toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    // 源端仍保留完整原文（截断只发生在发给设备的载荷上）。
    expect(source.snapshot().live.tools[0]?.detail).toEqual(big);
  });

  // 同步发布 reconcile 换代边界帧时，published().version 必须已切到新 epoch + seq=1，
  // 否则 HostService 在回调内即时核对当前生产者版本时会误判为过期而拒绝边界恢复。
  it("exposes the new epoch and seq=1 during the synchronous reconcile boundary publish", () => {
    const observed: Array<{ patch: SessionPatch; published: ReturnType<RecoverableSessionSource["published"]>["version"]; version: RecoverableSessionSource["version"] }> = [];
    const source = new RecoverableSessionSource("session", patch => {
      observed.push({ patch, published: source.published().version, version: source.version });
    });
    source.setAvailability(true, true);
    source.reconcile([entry], entry.entryId);
    const originalEpoch = source.version.epoch;
    observed.length = 0;

    source.reconcile([{ ...entry, data: { message: { role: "user", content: "rewritten" } } }], entry.entryId);
    const boundary = observed.find(item => !item.patch.source.ready);
    expect(boundary).toBeDefined();
    expect(boundary!.patch.source.epoch).not.toBe(originalEpoch);
    expect(boundary!.patch.source).toEqual({ epoch: boundary!.patch.source.epoch, seq: 1, ready: false });
    expect(boundary!.published).toEqual(boundary!.patch.source);
    expect(boundary!.version).toEqual(boundary!.patch.source);
  });
});

// ADR-0035 §15：合并流式发布（默认关闭）。seq 仍然只在真正发布时前进，序列保持连续。
describe("coalesced publishing", () => {
  it("publishes one patch per window and keeps the sequence contiguous", async () => {
    const patches: SessionPatch[] = [];
    const source = new RecoverableSessionSource("session", patch => patches.push(patch), { coalesceMs: 20 });
    source.setAvailability(true, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const before = source.snapshot().version;
    patches.length = 0;
    for (let index = 0; index < 5; index += 1) {
      source.upsertMessage({
        message: { messageId: "m", role: "assistant", timestamp: 1, content: [{ type: "text", text: "x".repeat(index + 1) }] },
        finished: false, contentComplete: true,
      });
      expect(patches).toHaveLength(0);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(patches).toHaveLength(1);
    expect(patches[0]!.baseSeq).toBe(before.seq);
    expect(patches[0]!.seq).toBe(before.seq + 1);
  });
});
