import { describe, expect, it } from "vitest";
import {
  isLightweightCommentaryText, RuntimeEventSchema, RuntimeWireEventSchema, selectSessionSyncSnapshot,
  SESSION_SYNC_PAGE_BYTES, SESSION_SYNC_TARGET_PAGE_BYTES, SESSION_SYNC_WRAPPER_BYTES, SessionSyncPreparer,
  WIRE_ENTRY_LIMIT_BYTES, type RemoteSessionEntry, type RuntimeTurnTiming,
} from "./index.js";

const entries = (count: number, text = ""): RemoteSessionEntry[] => Array.from({ length: count }, (_, index) => ({
  entryId: String(index + 1), parentId: index === 0 ? null : String(index),
  type: "message", timestamp: "2026-09-21T00:00:00.000Z", data: { text },
}));
const request = { sessionId: "s", syncId: "request", maxEntries: 3 };

describe("bounded Session ranges", () => {
  it("keeps the default preview, history and catchup page counts at thirty", () => {
    const tree = entries(100);
    for (const range of ["preview", "history", "catchup"] as const) {
      const page = selectSessionSyncSnapshot(tree, "s", "100", {
        sessionId: "s", syncId: range, range, targetLeafId: "100",
        ...(range === "history" ? { beforeEntryId: "71" } : {}),
      });
      expect(page.entries).toHaveLength(30);
      expect(page.complete).toBe(false);
    }
  });
  it("pages backwards for display and forwards for catchup on a fixed branch", () => {
    const tree = [...entries(11), { ...entries(1)[0]!, entryId: "sibling", parentId: "3" }];
    const preview = selectSessionSyncSnapshot(tree, "s", "11", { ...request, range: "preview", targetLeafId: "10" });
    expect(preview).toMatchObject({ mode: "replace", targetLeafId: "10", hasOlder: true, complete: false });
    expect(preview.entries.map((entry) => entry.entryId)).toEqual(["8", "9", "10"]);
    const history = selectSessionSyncSnapshot(tree, "s", "11", { ...request, range: "history", targetLeafId: "10", beforeEntryId: "8" });
    expect(history).toMatchObject({ mode: "prepend", beforeEntryId: "8", rangeStatus: "older_available" });
    expect(history.entries.map((entry) => entry.entryId)).toEqual(["5", "6", "7"]);
    const collected: RemoteSessionEntry[] = [];
    let knownLeafId: string | null = null;
    for (let page = 0; page < 4; page++) {
      const snapshot = selectSessionSyncSnapshot(tree, "s", "11", { ...request, range: "catchup", targetLeafId: "10", knownLeafId });
      expect(RuntimeEventSchema.safeParse(snapshot).success).toBe(true);
      collected.push(...snapshot.entries);
      knownLeafId = snapshot.entries.at(-1)?.entryId ?? null;
      expect(snapshot.complete).toBe(page === 3);
    }
    expect(collected).toEqual(tree.slice(0, 10));
    const fork = selectSessionSyncSnapshot(tree, "s", "sibling", { ...request, range: "catchup", knownLeafId: "10" });
    expect(fork).toMatchObject({ mode: "append", complete: true });
    expect(fork.entries.map((entry) => entry.entryId)).toEqual(["sibling"]);
  });

  // ADR-0038：超长载荷按线路投影截断后仍要满足页预算，而身份字段必须来自原文。
  it.each(["preview", "history", "catchup"] as const)("enforces UTF-8 response budgets for %s with identity intact", (range) => {
    const tree = entries(50, "中文🙂".repeat(10_000));
    const snapshot = selectSessionSyncSnapshot(tree, "s", "50", { ...request, maxEntries: 100, range });
    expect(snapshot.entries.length).toBeGreaterThan(0);
    expect(snapshot.entries.length).toBeLessThan(50);
    expect(Buffer.byteLength(JSON.stringify(snapshot)) + SESSION_SYNC_WRAPPER_BYTES).toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    for (const entry of snapshot.entries) {
      const source = tree[Number(entry.entryId) - 1]!;
      // 身份/版本字段逐字来自原文；只有载荷允许被截断。
      expect(entry.entryId).toBe(source.entryId);
      expect(entry.parentId).toBe(source.parentId);
      expect(entry.type).toBe(source.type);
      expect(entry.timestamp).toBe(source.timestamp);
      expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(WIRE_ENTRY_LIMIT_BYTES);
    }
    expect(snapshot.complete).toBe(false);
  });

  // ADR-0038 / ADR-0069：单条线路投影必须同时适配 canonical 与 display 双表示；
  // 页目标是 32 KiB，结构开销过大的单条保留可展开摘要，不跳过 canonical 节点。
  it("truncates a single large Entry and summarizes one with excessive structure", () => {
    const tree = entries(2, "x".repeat(400_000));
    const snapshot = selectSessionSyncSnapshot(tree, "s", "2", { ...request, range: "catchup" });
    expect(snapshot.entries.map((entry) => entry.entryId)).toEqual(["1"]);
    expect(snapshot.entries[0]!.data).not.toEqual(tree[0]!.data);
    expect(JSON.stringify(snapshot.entries[0]!.data)).toContain("已截断");
    expect(Buffer.byteLength(JSON.stringify(snapshot)) + SESSION_SYNC_WRAPPER_BYTES).toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    expect(Buffer.byteLength(JSON.stringify(snapshot.entries[0]!))).toBeLessThanOrEqual(WIRE_ENTRY_LIMIT_BYTES);

    // 字段数本身过大：即使每个字段被压到下限，总字节仍超过 64 KiB hard limit。
    const wide: Record<string, string> = {};
    for (let index = 0; index < 3_000; index += 1) wide[`f${index}`] = "y".repeat(2_000);
    // 条目不可变（ADR-0035）：修正内容一律换新对象，不能原地改（截断结果按对象身份缓存）。
    const replaced = [{ ...tree[0]! }, { ...tree[1]!, data: wide }];
    const widePage = selectSessionSyncSnapshot(replaced, "s", "2", { ...request, range: "catchup", knownLeafId: "1" });
    expect(widePage.entries.map(entry => entry.entryId)).toEqual(["2"]);
    expect(widePage.entries[0]?.data.wireTruncation).toEqual({ originalBytes: Buffer.byteLength(JSON.stringify(wide)) });
    expect(Buffer.byteLength(JSON.stringify(widePage)) + SESSION_SYNC_WRAPPER_BYTES).toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
  });

  it("keeps a large message plus its duplicated display projection under the hard page limit", () => {
    const message = { role: "user" as const, content: [{ type: "text" as const, text: "界🙂".repeat(200_000) }] };
    const source: RemoteSessionEntry = { ...entries(1)[0]!, data: { message } };
    const snapshot = selectSessionSyncSnapshot([source], "s", source.entryId,
      { ...request, range: "preview", maxEntries: 1 });
    const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8") + SESSION_SYNC_WRAPPER_BYTES;
    expect(bytes).toBeLessThanOrEqual(SESSION_SYNC_PAGE_BYTES);
    expect(bytes).toBeGreaterThan(SESSION_SYNC_TARGET_PAGE_BYTES);
    expect(snapshot.entries[0]!.entryId).toBe(source.entryId);
    expect(JSON.stringify(snapshot.entries[0]!.data)).toContain("已截断");
    expect(JSON.stringify(snapshot.display)).toContain("已截断");
  });

  it("pages anchored timing with its Entries and includes metadata in the byte limit", () => {
    const tree = entries(4);
    const timing = (id: string): RuntimeTurnTiming => ({ turnId: `turn-${id}`, messageId: id, startedAt: 1, durationMs: 2 });
    const snapshot = selectSessionSyncSnapshot(tree, "s", "4", { ...request, maxEntries: 1, range: "preview" }, [timing("1"), timing("4")]);
    expect(snapshot.turnTimings).toEqual([timing("4")]);
    const hugeMetadata = Array.from({ length: 12000 }, (_, index) => ({ turnId: `turn-${index}`, startedAt: 1, durationMs: 2 }));
    expect(() => selectSessionSyncSnapshot(tree, "s", "4", { ...request, range: "preview" }, hugeMetadata))
      .toThrow("session_metadata_too_large");
  });

  it("rejects missing ranges, bad identity, duplicate nodes and invalid limits", () => {
    expect(() => selectSessionSyncSnapshot([], "s", null, request)).toThrow("session_sync_range_required");
    expect(() => selectSessionSyncSnapshot([], "other", null, { ...request, range: "preview" })).toThrow("session_mismatch");
    expect(() => selectSessionSyncSnapshot([...entries(1), ...entries(1)], "s", "1", { ...request, range: "preview" })).toThrow("duplicate_entry_id");
    expect(() => selectSessionSyncSnapshot(entries(1), "s", "1", { ...request, range: "preview", maxEntries: 0 })).toThrow("invalid_max_entries");
  });

  it("never reports missing ancestors, cycles or invalid history boundaries as a complete range", () => {
    const tree = entries(3);
    tree[0]!.parentId = "3";
    expect(selectSessionSyncSnapshot(tree, "s", "3", { ...request, range: "catchup" }))
      .toMatchObject({ entries: [], complete: false, rangeStatus: "cycle_detected" });
    expect(selectSessionSyncSnapshot(entries(3).slice(1), "s", "3", { ...request, range: "preview" }))
      .toMatchObject({ entries: [], complete: false, rangeStatus: "missing_parent" });
    expect(selectSessionSyncSnapshot(entries(3), "s", "missing", { ...request, range: "preview" }))
      .toMatchObject({ complete: false, rangeStatus: "leaf_not_found" });
    expect(selectSessionSyncSnapshot(entries(3), "s", "3", { ...request, range: "history", beforeEntryId: "sibling" }))
      .toMatchObject({ entries: [], complete: false, rangeStatus: "range_start_not_found" });
    expect(selectSessionSyncSnapshot([], "s", null, { ...request, range: "preview" }))
      .toMatchObject({ entries: [], complete: true, rangeStatus: "complete" });
  });

  it("carries display results for exactly the entries in each page", () => {
    const tree: RemoteSessionEntry[] = [1, 2, 3, 4, 5].map((index) => ({
      entryId: String(index), parentId: index === 1 ? null : String(index - 1), type: "message",
      timestamp: "2026-09-21T00:00:00.000Z",
      data: { message: { role: index % 2 === 1 ? "user" : "assistant", content: `第 ${index} 句` } },
    }));
    const preview = selectSessionSyncSnapshot(tree, "s", "5", { ...request, range: "preview", targetLeafId: "5" });
    expect(preview.entries.map((entry) => entry.entryId)).toEqual(["3", "4", "5"]);
    expect(preview.display?.entries.map((item) => item.displayId)).toEqual(["3", "4", "5"]);
    expect(preview.display?.entries[0]?.message?.content).toEqual([{ type: "text", text: "第 3 句" }]);
    expect(preview.display?.windowStart).toBeNull();
    expect(RuntimeEventSchema.safeParse(preview).success).toBe(true);
    const history = selectSessionSyncSnapshot(tree, "s", "5", {
      ...request, range: "history", targetLeafId: "5", beforeEntryId: "3",
    });
    expect(history.entries.map((entry) => entry.entryId)).toEqual(["1", "2"]);
    expect(history.display?.entries.map((item) => item.displayId)).toEqual(["1", "2"]);
    // 没有条目就没有批次：ack/状态页不该为一无所有的一页付出显示投影的开销。
    const empty = selectSessionSyncSnapshot([], "s", null, { ...request, range: "preview" });
    expect(empty.display).toBeUndefined();
  });

  it("branch is incomplete: no display batch, unless the native boundary is verified", () => {
    const tree: RemoteSessionEntry[] = [1, 2, 3].map((index) => ({
      entryId: String(index), parentId: index === 1 ? "native-tail" : String(index - 1), type: "message",
      timestamp: "2026-09-21T00:00:00.000Z",
      data: { message: { role: "user", content: `第 ${index} 句` } },
    }));
    const partial = selectSessionSyncSnapshot(tree, "s", "3", { ...request, range: "preview", targetLeafId: "3" });
    expect(partial.rangeStatus).toBe("missing_parent");
    expect(partial.entries).toEqual([]);
    expect(partial.display).toBeUndefined();
    const source = {
      version: { epoch: "e1", seq: 1, ready: true },
      checkpoint: { checkpointId: "e1:1", head: { leafId: "3" }, headCompleteness: "complete" as const, inventoryComplete: true },
      live: { complete: true, turn: null, messages: [], tools: [] },
    };
    const bounded = selectSessionSyncSnapshot(tree, "s", "3", { ...request, range: "preview", targetLeafId: "3" },
      [], source, "native-tail");
    // 已验证的边界让这一页成为自洽的前缀（祖先链到此为止），但边界之外仍有更旧的内容。
    expect(bounded).toMatchObject({ rangeStatus: "limit_reached", hasOlder: true, complete: false });
    expect(bounded.entries.map((entry) => entry.entryId)).toEqual(["1", "2", "3"]);
    expect(bounded.display?.entries.map((item) => item.displayId)).toEqual(["1", "2", "3"]);
  });

  it("carries a source version and recoverable live state independently of transport sequence", () => {
    const snapshot = selectSessionSyncSnapshot(entries(1), "s", "1", {
      ...request, range: "preview",
    }, [], {
      version: { epoch: "codex-epoch-7", seq: 42, ready: true },
      checkpoint: { checkpointId: "codex-epoch-7:42", head: { leafId: "1" }, headCompleteness: "complete", inventoryComplete: true },
      live: {
        complete: true,
        turn: { turnId: "turn-1", startedAt: 10 },
        messages: [{
          message: { messageId: "live-1", role: "assistant", content: [{ type: "text", text: "partial" }], timestamp: 10 },
          finished: false,
          contentComplete: false,
        }],
        tools: [],
      },
    });
    expect(snapshot.source).toEqual({ epoch: "codex-epoch-7", seq: 42, ready: true });
    expect(snapshot.checkpoint?.inventoryComplete).toBe(true);
    expect(snapshot.live?.messages[0]?.message.messageId).toBe("live-1");
    expect(RuntimeEventSchema.safeParse(snapshot).success).toBe(true);
  });
});

// ADR-0035 §10：分页复用预处理，但条目集真的变了必须重新 prepare——缓存不能给出过期页。
describe("prepared session sync cache", () => {
  it("re-prepares when the same-length entries change", () => {
    const preparer = new SessionSyncPreparer();
    const text = (value: string): RemoteSessionEntry[] => [{
      entryId: "e1", parentId: null, type: "message", timestamp: "2026-09-21T00:00:00.000Z",
      data: { message: { messageId: "e1", role: "user", timestamp: 1, content: [{ type: "text", text: value }] } },
    }];
    const first = preparer.select({ entries: text("first"), sessionId: "s", leafId: "e1", request: { sessionId: "s", syncId: "1", range: "preview" } });
    expect((first.display?.entries[0]?.message?.content[0] as { text?: string } | undefined)?.text).toBe("first");
    // 同 id、同长度、只有内容改了：没有 revision 信号时缓存就是错的。
    const second = preparer.select({
      entries: text("other"), sessionId: "s", leafId: "e1",
      request: { sessionId: "s", syncId: "2", range: "preview" }, revision: 2,
    });
    expect((second.display?.entries[0]?.message?.content[0] as { text?: string } | undefined)?.text).toBe("other");
  });
});

describe("ADR-0137 folded process spans and on-demand expansion", () => {
  const agent = { hostId: "h", agentKind: "codex" as const, sessionId: "s" };
  const makeSummary = (toolCallId: string, toolName: string, isError = false, durationMs = 100) => ({
    projectionVersion: 1 as const,
    tool: { agent, toolCallId },
    toolName,
    phase: "finished" as const,
    order: 0,
    isError,
    durationMs,
    contents: [],
  });

  function buildMultiTurnHeavyTranscript(turnCount: number, stepsPerTurn: number): RemoteSessionEntry[] {
    const entries: RemoteSessionEntry[] = [];
    let parentId: string | null = null;
    const push = (entryId: string, data: Record<string, unknown>) => {
      entries.push({ entryId, parentId, type: "message", timestamp: "2026-12-25T00:00:00.000Z", data });
      parentId = entryId;
    };
    for (let t = 1; t <= turnCount; t++) {
      push(`u-${t}`, { message: { messageId: `u-${t}`, role: "user", timestamp: t * 1000, content: [{ type: "text", text: `question ${t}` }] } });
      push(`a-pre-${t}`, { message: { messageId: `a-pre-${t}`, role: "assistant", timestamp: t * 1000 + 1, content: [{ type: "text", text: `checking ${t}` }] } });
      for (let s = 1; s <= stepsPerTurn; s++) {
        const callId = `call-${t}-${s}`;
        const toolName = s % 3 === 1 ? "read_file" : s % 3 === 2 ? "search_files" : "bash";
        const failed = t === turnCount && s === 3;
        push(`p-call-${t}-${s}`, {
          message: {
            messageId: `p-call-${t}-${s}`,
            role: "assistant",
            timestamp: t * 1000 + s * 2,
            content: [
              ...(s % 2 === 1 ? [{ type: "thinking", text: `thinking about step ${s}` }] : []),
              { type: "tool_call", toolCallId: callId, toolName, summary: makeSummary(callId, toolName, false, 50) },
            ],
          },
        });
        push(`p-res-${t}-${s}`, {
          message: {
            messageId: `p-res-${t}-${s}`,
            role: "tool",
            timestamp: t * 1000 + s * 2 + 1,
            toolCallId: callId,
            toolName,
            isError: failed,
            toolSummary: makeSummary(callId, toolName, failed, 120),
            content: [],
          },
        });
      }
      push(`a-ans-${t}`, { message: { messageId: `a-ans-${t}`, role: "assistant", timestamp: t * 1000 + 900, content: [{ type: "text", text: `answer ${t}` }] } });
    }
    return entries;
  }

  it("keeps legacy unfolded paging unchanged when processFold is omitted and folds multi-turn runs accurately when opted in", () => {
    const tree = buildMultiTurnHeavyTranscript(5, 20); // 5 turns * (1 user + 2 prose + 40 process entries) = 215 entries
    const leaf = tree.at(-1)!.entryId;

    const legacy = selectSessionSyncSnapshot(tree, "s", leaf, { sessionId: "s", syncId: "legacy", range: "preview", maxEntries: 30 });
    expect(legacy.foldedSpans).toBeUndefined();
    expect(legacy.entries.length).toBeLessThanOrEqual(30);
    // Legacy 30-entry preview cannot even reach the user prompt of turn 5 (41 entries back).
    expect(legacy.entries.some(e => e.entryId === "u-5")).toBe(false);

    const folded = selectSessionSyncSnapshot(tree, "s", leaf, {
      sessionId: "s", syncId: "folded", range: "preview", maxEntries: 30, processFold: "fold",
    });
    expect(RuntimeWireEventSchema.safeParse(folded).success).toBe(true);
    // All 5 turns fit in a single 30-entry folded preview (5 * 5 entries = 25 entries)!
    expect(folded.entries.length).toBe(25);
    expect(folded.complete).toBe(true);
    expect(folded.hasOlder).toBe(false);
    expect(folded.foldedSpans).toHaveLength(5);

    const lastSpan = folded.foldedSpans!.at(-1)!;
    expect(lastSpan.parentEntryId).toBe("p-call-5-1");
    expect(lastSpan.firstEntryId).toBe("p-res-5-1");
    expect(lastSpan.anchorEntryId).toBe("p-res-5-20");
    expect(lastSpan.entryCount).toBe(38); // 40 process entries minus 2 bookends
    // Bookends hold call-5-1 (on p-call-5-1) and call-5-20 (on p-res-5-20); interior holds 18 distinct calls (call-5-2..call-5-19).
    expect(lastSpan.toolCount).toBe(18);
    // Odd steps 1..19 have 10 thinking blocks total; step 1 is on parentEntryId bookend, leaving 9 in interior (steps 3,5,7,9,11,13,15,17,19).
    expect(lastSpan.thinkingCount).toBe(9);
    expect(lastSpan.failed).toBe(true); // step 3 failed in turn 5
    // Interior 18 calls * 120ms + bookend call-5-1 delta (120ms on omitted p-res-5-1 minus 50ms on p-call-5-1 = 70ms) = 2230ms.
    // Total with bookends (50ms on p-call-5-1 + 120ms on p-res-5-20 + 2230ms) = 2400ms === 20 * 120ms!
    expect(lastSpan.durationMs).toBe(18 * 120 + 70);
    const breakdownTotal = lastSpan.breakdown.reduce((sum, item) => sum + item.count, 0);
    expect(breakdownTotal).toBe(18);
  });

  it("expands a folded process span on demand and emits remainingSpan across multi-page bounds", () => {
    const tree = buildMultiTurnHeavyTranscript(1, 20);
    const leaf = tree.at(-1)!.entryId;
    const folded = selectSessionSyncSnapshot(tree, "s", leaf, {
      sessionId: "s", syncId: "folded", range: "preview", maxEntries: 30, processFold: "fold",
    });
    const span = folded.foldedSpans![0]!;

    // Partial expansion (maxEntries: 10) returns newest 10 omitted entries + remainingSpan bridging to p-call-1-1.
    const partial = selectSessionSyncSnapshot(tree, "s", leaf, {
      sessionId: "s",
      syncId: "exp-1",
      range: "history",
      beforeEntryId: span.anchorEntryId,
      stopAtEntryId: span.firstEntryId,
      maxEntries: 10,
      processFold: "expand",
    });
    expect(RuntimeWireEventSchema.safeParse(partial).success).toBe(true);
    expect(partial.entries).toHaveLength(10);
    expect(partial.hasOlder).toBe(true);
    expect(partial.complete).toBe(false);
    expect(partial.foldedSpans).toHaveLength(1);
    const remaining = partial.foldedSpans![0]!;
    expect(remaining.anchorEntryId).toBe(partial.entries[0]!.entryId);
    expect(remaining.firstEntryId).toBe(span.firstEntryId);
    expect(remaining.parentEntryId).toBe(span.parentEntryId);
    expect(remaining.entryCount).toBe(28);

    // Second expansion completes the remaining 28 entries with no remainingSpan.
    const rest = selectSessionSyncSnapshot(tree, "s", leaf, {
      sessionId: "s",
      syncId: "exp-2",
      range: "history",
      beforeEntryId: remaining.anchorEntryId,
      stopAtEntryId: remaining.firstEntryId,
      maxEntries: 50,
      processFold: "expand",
    });
    expect(RuntimeWireEventSchema.safeParse(rest).success).toBe(true);
    expect(rest.entries).toHaveLength(28);
    expect(rest.entries[0]!.entryId).toBe(span.firstEntryId);
    expect(rest.entries[0]!.parentId).toBe(span.parentEntryId);
    expect(rest.hasOlder).toBe(false);
    expect(rest.complete).toBe(true);
    expect(rest.foldedSpans).toBeUndefined();
  });

  // ADR-0136 §6 / ADR-0137 alignment: pre-tool lightweight commentary must bridge inside folded process
  // spans so a 123-step turn with frequent progress notes still fits in a single 30-entry preview with its
  // user prompt, while final replies and substantive mid-turn prose stay unfolded.
  it("folds inter-tool lightweight commentary inside a single span while keeping final and substantive prose unfolded", () => {
    expect(isLightweightCommentaryText("Checking iOS Simulator logs...")).toBe(true);
    expect(isLightweightCommentaryText("line1\nline2\nline3\nline4")).toBe(true);
    expect(isLightweightCommentaryText("line1\nline2\nline3\nline4\nline5")).toBe(false);
    expect(isLightweightCommentaryText("## Heading\nsummary")).toBe(false);
    expect(isLightweightCommentaryText("```ts\nconst x = 1;\n```")).toBe(false);
    expect(isLightweightCommentaryText("| A | B |\n| --- | --- |\n| 1 | 2 |")).toBe(false);
    expect(isLightweightCommentaryText("a".repeat(201))).toBe(false);
    expect(isLightweightCommentaryText("   ")).toBe(false);

    const tree: RemoteSessionEntry[] = [];
    let parentId: string | null = null;
    const push = (entryId: string, message: Record<string, unknown>) => {
      tree.push({ entryId, parentId, type: "message", timestamp: "2026-12-30T14:00:00.000Z", data: { message } });
      parentId = entryId;
    };

    push("u-1", { messageId: "u-1", role: "user", timestamp: 1000, content: [{ type: "text", text: "优化原生模式应用上拉栏" }] });
    push("th-0", { messageId: "th-0", role: "assistant", timestamp: 1001, content: [{ type: "thinking", text: "initial analysis" }] });
    for (let step = 1; step <= 123; step++) {
      if (step % 3 === 1) {
        push(`note-${step}`, {
          messageId: `note-${step}`,
          role: "assistant",
          timestamp: 1000 + step * 10,
          content: [{ type: "text", text: `iOS Simulator step ${step} check` }],
        });
      }
      const callId = `agy-tool-${step}`;
      const failed = step === 40;
      push(`tool-${step}`, {
        messageId: callId,
        role: "tool",
        toolCallId: callId,
        toolName: step % 2 === 0 ? "run_command" : "view_file",
        ...(failed ? { isError: true } : {}),
        toolSummary: makeSummary(callId, step % 2 === 0 ? "run_command" : "view_file", failed, 100),
        content: [],
        timestamp: 1000 + step * 10 + 5,
      });
    }
    push("final-short", {
      messageId: "final-short",
      role: "assistant",
      timestamp: 5000,
      content: [{ type: "text", text: "已完成优化。" }],
    });

    const preview = selectSessionSyncSnapshot(tree, "s", tree.at(-1)!.entryId, {
      sessionId: "s", syncId: "fold-commentary-123", range: "preview", maxEntries: 30, processFold: "fold",
    });
    expect(RuntimeWireEventSchema.safeParse(preview).success).toBe(true);
    expect(preview.complete).toBe(true);
    expect(preview.hasOlder).toBe(false);
    // Entire 123-step turn with 41 inter-tool commentaries collapses to [u-1, th-0, tool-123, final-short]!
    expect(preview.entries.map(e => e.entryId)).toEqual(["u-1", "th-0", "tool-123", "final-short"]);
    expect(preview.foldedSpans).toHaveLength(1);
    const span = preview.foldedSpans![0]!;
    expect(span.parentEntryId).toBe("th-0");
    expect(span.firstEntryId).toBe("note-1");
    expect(span.anchorEntryId).toBe("tool-123");
    // 122 interior tools + 41 interior commentary notes = 163 omitted entries; bookend tool-123 is outside.
    expect(span.entryCount).toBe(122 + 41);
    expect(span.toolCount).toBe(122);
    expect(span.failed).toBe(true);
    expect(span.durationMs).toBe(122 * 100);

    // Expanding the folded span restores inter-tool commentary verbatim in chronological order.
    const expanded = selectSessionSyncSnapshot(tree, "s", tree.at(-1)!.entryId, {
      sessionId: "s",
      syncId: "exp-commentary-1",
      range: "history",
      beforeEntryId: span.anchorEntryId,
      stopAtEntryId: span.firstEntryId,
      maxEntries: 50,
      processFold: "expand",
    });
    expect(expanded.entries.some(e => e.entryId === "note-121")).toBe(true);

    // Active turn ending on trailing commentary (next thinking still in live.messages):
    // trailing commentary stays visible outside the span for capsule subtitle while all 123 prior steps fold into 1 span.
    const trailingCommentaryTree = [
      ...tree.slice(0, -1),
      {
        entryId: "note-tail",
        parentId: "tool-123",
        type: "message",
        timestamp: "2026-12-30T14:05:00.000Z",
        data: { message: { messageId: "note-tail", role: "assistant", timestamp: 5000, content: [{ type: "text", text: "iOS Simulator 正在核对" }] } },
      },
    ];
    const activePreview = selectSessionSyncSnapshot(trailingCommentaryTree, "s", "note-tail", {
      sessionId: "s", syncId: "fold-active-tail", range: "preview", maxEntries: 30, processFold: "fold",
    });
    expect(activePreview.entries.map(e => e.entryId)).toEqual(["u-1", "th-0", "tool-123", "note-tail"]);
    expect(activePreview.foldedSpans).toHaveLength(1);
    expect(activePreview.foldedSpans![0]!.toolCount).toBe(122);
  });

  it("keeps substantive mid-turn prose and mixed trailing answers unfolded while folding pre-tool mixed commentary", () => {
    const tree: RemoteSessionEntry[] = [];
    let parentId: string | null = null;
    const push = (entryId: string, message: Record<string, unknown>) => {
      tree.push({ entryId, parentId, type: "message", timestamp: "2026-12-30T14:00:00.000Z", data: { message } });
      parentId = entryId;
    };

    push("u-1", { messageId: "u-1", role: "user", timestamp: 1000, content: [{ type: "text", text: "audit" }] });
    for (let i = 1; i <= 5; i++) {
      push(`mixed-pre-${i}`, {
        messageId: `mixed-pre-${i}`,
        role: "assistant",
        timestamp: 1000 + i * 2,
        content: [
          { type: "text", text: `Reading file ${i}` },
          { type: "tool_call", toolCallId: `c-${i}`, toolName: "read_file", summary: makeSummary(`c-${i}`, "read_file", false, 50) },
        ],
      });
    }
    push("mid-prose", {
      messageId: "mid-prose",
      role: "assistant",
      timestamp: 1500,
      content: [{ type: "text", text: "## Findings\nSubstantive section header" }],
    });
    for (let i = 6; i <= 10; i++) {
      push(`tool-${i}`, {
        messageId: `c-${i}`,
        role: "tool",
        toolCallId: `c-${i}`,
        toolName: "run_command",
        toolSummary: makeSummary(`c-${i}`, "run_command", false, 50),
        content: [],
        timestamp: 1500 + i * 2,
      });
    }
    push("mixed-final", {
      messageId: "mixed-final",
      role: "assistant",
      timestamp: 2000,
      content: [
        { type: "tool_call", toolCallId: "c-11", toolName: "run_command", summary: makeSummary("c-11", "run_command", false, 50) },
        { type: "text", text: "Done." },
      ],
    });

    const preview = selectSessionSyncSnapshot(tree, "s", "mixed-final", {
      sessionId: "s", syncId: "fold-mixed", range: "preview", maxEntries: 30, processFold: "fold",
    });
    expect(preview.entries.map(e => e.entryId)).toEqual([
      "u-1", "mixed-pre-1", "mixed-pre-5", "mid-prose", "tool-6", "tool-10", "mixed-final",
    ]);
    expect(preview.foldedSpans).toHaveLength(2);
    expect(preview.foldedSpans![0]!.toolCount).toBe(3); // c-2..c-4
    expect(preview.foldedSpans![1]!.toolCount).toBe(3); // c-7..c-9
  });
});

