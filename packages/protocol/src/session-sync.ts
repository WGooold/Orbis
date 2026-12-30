import type {
  DisplayBatch, DisplayEntry, RemoteSessionEntry, RuntimeCommand, RuntimeEvent, RuntimeTurnTiming, SessionCheckpoint,
  SessionFoldedProcessCategory, SessionFoldedProcessSpan, SessionLiveState, SessionSourceEpoch, SessionSyncRange,
  SessionSyncRangeStatus, ToolSummary,
} from "./index.js";
import { projectDisplayEntries } from "./display-entries.js";
import { WireTruncator } from "./wire-truncate.js";

export type SessionSyncRequest = Extract<RuntimeCommand, { type: "session.sync" }>;
export type SessionSyncSnapshot = Omit<Extract<RuntimeEvent, { type: "session.snapshot" }>,
  "range" | "targetLeafId" | "beforeEntryId" | "turnTimings" | "hasOlder" | "complete" | "rangeStatus"> & {
  range: SessionSyncRange;
  targetLeafId: string | null;
  beforeEntryId?: string | null;
  turnTimings: RuntimeTurnTiming[];
  hasOlder: boolean;
  complete: boolean;
  rangeStatus: SessionSyncRangeStatus;
  checkpoint?: SessionCheckpoint;
};
export const SESSION_SYNC_DEFAULT_MAX_ENTRIES = 30;
export const SESSION_SYNC_TARGET_PAGE_BYTES = 32 * 1024;
export const SESSION_SYNC_PAGE_BYTES = 64 * 1024;
/** Independent ceiling for explicit session.entry.request full-content reads. */
export const SESSION_SYNC_MAX_BYTES = 1024 * 1024;
// A runtime.event wrapper has routing fields and a runtime ID (up to 256 Unicode characters).
export const SESSION_SYNC_WRAPPER_BYTES = 4096;

const FOLDED_CATEGORY_ORDER: readonly SessionFoldedProcessCategory[] = [
  "read", "edit", "write", "search", "list", "command", "web", "subagent", "other",
];

export function classifyFoldedToolCategory(rawName: string | undefined): SessionFoldedProcessCategory {
  let base = (rawName ?? "").trim();
  const colon = base.lastIndexOf(":");
  if (colon >= 0 && colon + 1 < base.length) base = base.slice(colon + 1);
  if (base.startsWith("mcp__")) {
    const lastSep = base.lastIndexOf("__");
    if (lastSep >= 0 && lastSep + 2 < base.length) base = base.slice(lastSep + 2);
  }
  switch (base.toLowerCase()) {
    case "read": case "read_file": case "view_file": case "read_image": case "load_file": case "cat": case "head": case "tail":
      return "read";
    case "edit": case "edit_file": case "replace_file_content": case "multi_replace_file_content": case "apply_patch": case "filechange": case "patch":
      return "edit";
    case "write": case "write_file": case "write_to_file":
      return "write";
    case "search": case "search_files": case "grep": case "grep_search": case "find": case "find_by_name": case "glob":
      return "search";
    case "list_dir": case "list_directory": case "ls":
      return "list";
    case "bash": case "exec": case "commandexecution": case "run_command": case "execute_bash": case "shell": case "shell_exec": case "command_status": case "terminal":
      return "command";
    case "web_search": case "search_web": case "google_search": case "browse": case "read_url_content": case "fetch": case "webfetch": case "websearch":
      return "web";
    case "collabagenttoolcall": case "subagent": case "invoke_subagent": case "task": case "agent":
      return "subagent";
    default:
      return "other";
  }
}

function isAutonomousTurnStartEntryId(entryId: string): boolean {
  return entryId.startsWith("bot-notice:") ||
    entryId.startsWith("bot-entry:bot-notice:") ||
    entryId.startsWith("bot-turn:") ||
    entryId.includes(":bot-turn");
}

const CHAT_COMMENTARY_MAX_CODE_POINTS = 200;
const CHAT_COMMENTARY_MAX_LINES = 4;
const SPLIT_ASSISTANT_SEGMENT_REGEX = /^(agy-(?:desktop|hub)-msg:s\d+:a:)(\d+)$/u;

function isContinuationTailMessageId(messageId: string): boolean {
  const match = SPLIT_ASSISTANT_SEGMENT_REGEX.exec(messageId);
  if (!match) return false;
  const idx = Number.parseInt(match[2]!, 10);
  return Number.isInteger(idx) && idx > 0;
}

function isMarkdownHeadingLine(line: string): boolean {
  return /^#{1,6}\s/u.test(line);
}

function isMarkdownTableDelimiterLine(line: string): boolean {
  return line.includes("|") && line.includes("-") && /^[|:\- \t]+$/u.test(line);
}

/**
 * Mirrors mobile ADR-0136 §6 (`MessagePresentation.kt` / `Presentation.swift`) lightweight
 * commentary text classification so folded history spans stay aligned with the UI capsule.
 */
export function isLightweightCommentaryText(rawText: string | undefined): boolean {
  const trimmed = (rawText ?? "").trim();
  if (trimmed.length === 0) return false;
  if ([...trimmed].length > CHAT_COMMENTARY_MAX_CODE_POINTS) return false;
  if (trimmed.includes("```") || trimmed.includes("~~~")) return false;
  const nonEmptyLines = trimmed
    .split(/\r?\n|\r/u)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (nonEmptyLines.length === 0 || nonEmptyLines.length > CHAT_COMMENTARY_MAX_LINES) return false;
  if (nonEmptyLines.some(isMarkdownHeadingLine)) return false;
  if (nonEmptyLines.some(isMarkdownTableDelimiterLine)) return false;
  return true;
}

type RawFoldClassification =
  | "process"
  | "interior_meta"
  | "commentary_pure"
  | "commentary_trailing_mixed"
  | "none";

function classifyFoldableCandidate(
  entry: RemoteSessionEntry,
  displayRow: DisplayEntry | undefined,
  windowStart: string | null,
): RawFoldClassification {
  if (entry.entryId === windowStart) return "none";
  if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message") return "none";
  if (isAutonomousTurnStartEntryId(entry.entryId)) return "none";
  if (entry.data["wireTruncation"] !== undefined) return "none";
  if (!displayRow || displayRow.anchor !== undefined) return "none";
  if (displayRow.kind === "undisplayable") return "interior_meta";
  if (displayRow.kind !== "message" || !displayRow.message || entry.type !== "message") return "none";
  const msg = displayRow.message;
  if (msg.role === "tool") {
    return msg.toolSummary !== undefined && msg.content.length === 0 ? "process" : "none";
  }
  if (msg.role !== "assistant" || msg.content.length === 0) return "none";
  const pureToolCarrier = msg.content.every(block => block.type === "tool_call");
  if (msg.isError === true && !pureToolCarrier) return "none";
  if (msg.content.every(block =>
    (block.type === "thinking" && block.truncated !== true) || block.type === "tool_call",
  )) {
    return "process";
  }
  if (msg.isError === true || isContinuationTailMessageId(msg.messageId)) return "none";
  let hasProcessBlock = false;
  let hasCommentaryBlock = false;
  let lastVisibleKind: "process" | "commentary" | null = null;
  for (const block of msg.content) {
    if (block.type === "tool_call") {
      hasProcessBlock = true;
      lastVisibleKind = "process";
    } else if (block.type === "thinking") {
      if (block.truncated === true) return "none";
      if (block.text.trim().length > 0) {
        hasProcessBlock = true;
        lastVisibleKind = "process";
      }
    } else if (block.type === "text") {
      if (block.truncated === true) return "none";
      if (block.text.trim().length === 0) continue;
      if (!isLightweightCommentaryText(block.text)) return "none";
      hasCommentaryBlock = true;
      lastVisibleKind = "commentary";
    } else {
      return "none";
    }
  }
  if (!hasCommentaryBlock) return hasProcessBlock ? "process" : "none";
  if (hasProcessBlock) {
    return lastVisibleKind === "process" ? "process" : "commentary_trailing_mixed";
  }
  return "commentary_pure";
}

function resolveFoldClassifications(
  prepared: PreparedSessionSync,
  candidates: readonly RemoteSessionEntry[],
  windowStart: string | null,
  minFoldIndex: number,
): Array<"process" | "interior_meta" | "none"> {
  const raw: RawFoldClassification[] = candidates.map((entry, idx) =>
    idx < minFoldIndex
      ? "none"
      : classifyFoldableCandidate(entry, prepared.displayByEntryId.get(entry.entryId)?.entry, windowStart),
  );
  const resolved: Array<"process" | "interior_meta" | "none"> = new Array(candidates.length).fill("none");
  let nextNonCandidateIsProcess = false;
  for (let idx = candidates.length - 1; idx >= minFoldIndex; idx--) {
    const cls = raw[idx]!;
    if (cls === "process") {
      resolved[idx] = "process";
      nextNonCandidateIsProcess = true;
    } else if (cls === "commentary_pure") {
      // Pure lightweight narration before a process step becomes interior metadata:
      // inter-tool commentary folds seamlessly into the process span, while any leading
      // preamble before the first process entry is trimmed out as `p_first` stays pure process.
      resolved[idx] = nextNonCandidateIsProcess ? "interior_meta" : "none";
    } else if (cls === "commentary_trailing_mixed") {
      if (nextNonCandidateIsProcess) {
        resolved[idx] = "process";
      } else {
        resolved[idx] = "none";
        nextNonCandidateIsProcess = false;
      }
    } else if (cls === "interior_meta") {
      resolved[idx] = "interior_meta";
    } else {
      resolved[idx] = "none";
      nextNonCandidateIsProcess = false;
    }
  }
  return resolved;
}

function collectEntryTimings(
  entry: RemoteSessionEntry,
  timingsByMessage: ReadonlyMap<string, RuntimeTurnTiming[]>,
): RuntimeTurnTiming[] {
  const result: RuntimeTurnTiming[] = [];
  const message = entry.data["message"];
  const messageId = message !== null && typeof message === "object"
    ? (message as { messageId?: unknown }).messageId
    : undefined;
  for (const id of [entry.entryId, ...(typeof messageId === "string" ? [messageId] : [])]) {
    for (const timing of timingsByMessage.get(id) ?? []) result.push(timing);
  }
  return result;
}

function buildFoldedProcessSpan(
  prepared: PreparedSessionSync,
  entries: readonly RemoteSessionEntry[],
  parentIndex: number,
  anchorIndex: number,
  timingsByMessage: ReadonlyMap<string, RuntimeTurnTiming[]>,
): { span: SessionFoldedProcessSpan; boundaryTimings: RuntimeTurnTiming[] } {
  const parentEntry = entries[parentIndex]!;
  const firstEntry = entries[parentIndex + 1]!;
  const anchorEntry = entries[anchorIndex]!;
  const bookendCalls = new Map<string, { failed: boolean; durationMs: number }>();

  const recordBookend = (entry: RemoteSessionEntry): void => {
    const msg = prepared.displayByEntryId.get(entry.entryId)?.entry.message;
    if (!msg) return;
    const put = (callId: string | undefined, summary: ToolSummary | undefined, fallbackFailed: boolean): void => {
      if (!callId) return;
      const failed = summary?.isError === true || fallbackFailed;
      const durationMs = summary?.durationMs ?? 0;
      const prev = bookendCalls.get(callId);
      if (!prev) bookendCalls.set(callId, { failed, durationMs });
      else {
        prev.failed = prev.failed || failed;
        prev.durationMs = Math.max(prev.durationMs, durationMs);
      }
    };
    if (msg.role === "tool" && msg.toolSummary) {
      put(msg.toolCallId || msg.toolSummary.tool.toolCallId, msg.toolSummary, msg.isError === true);
    }
    for (const block of msg.content) {
      if (block.type === "tool_call") put(block.toolCallId, block.summary, false);
    }
  };
  recordBookend(parentEntry);
  recordBookend(anchorEntry);

  const interiorCalls = new Map<string, { category: SessionFoldedProcessCategory; failed: boolean; durationMs: number }>();
  const unkeyedCategories: SessionFoldedProcessCategory[] = [];
  let unkeyedTools = 0;
  let unkeyedFailed = false;
  let unkeyedDurationMs = 0;
  let extraBookendFailed = false;
  let extraBookendDurationMs = 0;
  let thinkingCount = 0;
  const interiorTimings = new Map<string, RuntimeTurnTiming>();

  for (let idx = parentIndex + 1; idx < anchorIndex; idx++) {
    const entry = entries[idx]!;
    for (const timing of collectEntryTimings(entry, timingsByMessage)) {
      interiorTimings.set(timing.turnId, timing);
    }
    const msg = prepared.displayByEntryId.get(entry.entryId)?.entry.message;
    if (!msg) continue;
    const visitTool = (
      callId: string | undefined,
      toolName: string | undefined,
      summary: ToolSummary | undefined,
      fallbackFailed: boolean,
    ): void => {
      const failed = summary?.isError === true || fallbackFailed;
      const durationMs = summary?.durationMs ?? 0;
      const category = classifyFoldedToolCategory(summary?.toolName ?? toolName);
      if (callId && callId.length > 0) {
        const bookend = bookendCalls.get(callId);
        if (bookend) {
          if (failed && !bookend.failed) {
            extraBookendFailed = true;
            bookend.failed = true;
          }
          if (durationMs > bookend.durationMs) {
            extraBookendDurationMs += durationMs - bookend.durationMs;
            bookend.durationMs = durationMs;
          }
          return;
        }
        const prev = interiorCalls.get(callId);
        if (!prev) {
          interiorCalls.set(callId, { category, failed, durationMs });
        } else {
          if (summary !== undefined) prev.category = category;
          prev.failed = prev.failed || failed;
          prev.durationMs = Math.max(prev.durationMs, durationMs);
        }
      } else {
        unkeyedTools += 1;
        unkeyedCategories.push(category);
        if (failed) unkeyedFailed = true;
        unkeyedDurationMs += durationMs;
      }
    };
    if (msg.role === "tool" && msg.toolSummary) {
      visitTool(msg.toolCallId || msg.toolSummary.tool.toolCallId, msg.toolName ?? msg.toolSummary.toolName, msg.toolSummary, msg.isError === true);
    }
    for (const block of msg.content) {
      if (block.type === "tool_call") {
        visitTool(block.toolCallId, block.toolName, block.summary, false);
      } else if (block.type === "thinking" && block.text.trim().length > 0) {
        thinkingCount += 1;
      }
    }
  }

  const categoryCounts = new Map<SessionFoldedProcessCategory, number>();
  for (const item of interiorCalls.values()) {
    categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
  }
  for (const cat of unkeyedCategories) {
    categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
  }
  const breakdown = FOLDED_CATEGORY_ORDER
    .filter(category => (categoryCounts.get(category) ?? 0) > 0)
    .map(category => ({ category, count: categoryCounts.get(category)! }));

  const toolCount = interiorCalls.size + unkeyedTools;
  const failed = extraBookendFailed || unkeyedFailed || [...interiorCalls.values()].some(item => item.failed);
  const durationMs = extraBookendDurationMs + unkeyedDurationMs +
    [...interiorCalls.values()].reduce((sum, item) => sum + item.durationMs, 0);

  let boundaryTimings: RuntimeTurnTiming[] = [];
  if (interiorTimings.size > 0) {
    const all = [...interiorTimings.values()];
    let earliest = all[0]!;
    let latest = all[0]!;
    for (const candidate of all) {
      if (candidate.startedAt < earliest.startedAt) earliest = candidate;
      if (candidate.startedAt + candidate.durationMs > latest.startedAt + latest.durationMs) latest = candidate;
    }
    boundaryTimings = earliest.turnId === latest.turnId ? [earliest] : [earliest, latest];
  }

  return {
    span: {
      anchorEntryId: anchorEntry.entryId,
      firstEntryId: firstEntry.entryId,
      parentEntryId: parentEntry.entryId,
      entryCount: anchorIndex - parentIndex - 1,
      toolCount,
      thinkingCount,
      failed,
      ...(durationMs > 0 ? { durationMs } : {}),
      breakdown,
      ...(boundaryTimings.length > 0 ? { turnIds: boundaryTimings.map(item => item.turnId) } : {}),
    },
    boundaryTimings,
  };
}

function branchPath(byId: ReadonlyMap<string, RemoteSessionEntry>, leaf: string | null): {
  path: RemoteSessionEntry[]; status: SessionSyncRangeStatus;
} {
  const reverse: RemoteSessionEntry[] = [];
  const visited = new Set<string>();
  let current = leaf;
  while (current !== null) {
    if (visited.has(current)) return { path: reverse.reverse(), status: "cycle_detected" };
    visited.add(current);
    const entry = byId.get(current);
    if (entry === undefined) {
      return { path: reverse.reverse(), status: reverse.length === 0 ? "leaf_not_found" : "missing_parent" };
    }
    reverse.push(entry);
    current = entry.parentId;
  }
  return { path: reverse.reverse(), status: "complete" };
}

/**
 * 会话同步的“预处理”部分：与“取哪一页”无关的工作（条目索引、分支路径、显示投影）。
 *
 * ADR-0035 §8：翻历史页时这些输入完全不变，只有页在变。拆出来之后，每页只做路径切片与
 * 页内序列化，而不是对整段历史重跑一遍显示投影。
 */
export type PreparedSessionSync = {
  sessionId: string;
  liveLeaf: string | null;
  byId: ReadonlyMap<string, RemoteSessionEntry>;
  path: readonly RemoteSessionEntry[];
  pathStatus: SessionSyncRangeStatus;
  boundedPrefix: boolean;
  display: ReturnType<typeof projectDisplayEntries>;
  /**
   * 显示条目按 entryId 的索引（含它在投影里的位置）。
   *
   * `displayBatchFromProjection` 是「过滤整份投影」，每页 O(投影条目数)；翻 400 页就是
   * O(页数 × S)。索引一次之后每页只按页内条目查表，再按投影位置排序以保持原顺序。
   */
  displayByEntryId: ReadonlyMap<string, { position: number; entry: DisplayEntry }>;
};

const TRUNCATOR = new WireTruncator();

export function prepareSessionSync(
  entries: readonly RemoteSessionEntry[],
  sessionId: string,
  liveLeaf: string | null,
  options: { historyBoundaryParentId?: string; sourceReady?: boolean } = {},
): PreparedSessionSync {
  // ADR-0038：超长文本在这条出口先按线路预算截断，再做页装配与字节判断。
  // 身份/版本字段来自原文，因此缓存键与 knownState 判断不受影响；按对象身份缓存，
  // 不可变条目只截断一次（ADR-0035 的引用复用是这里的成本前提）。
  entries = TRUNCATOR.entries(entries);
  const byId = new Map<string, RemoteSessionEntry>();
  for (const entry of entries) {
    if (byId.has(entry.entryId)) throw new Error("duplicate_entry_id");
    byId.set(entry.entryId, entry);
  }
  const branch = branchPath(byId, liveLeaf);
  let status = branch.status;
  const boundedPrefix = status === "missing_parent" && options.sourceReady === true &&
    options.historyBoundaryParentId !== undefined && branch.path[0]?.parentId === options.historyBoundaryParentId;
  if (boundedPrefix) status = "complete";
  // 显示投影只算一次，每页只挑自己那几条：分页不会把同一段历史重复归一 N 遍。
  const display = projectDisplayEntries([...byId.values()], liveLeaf, {
    boundaryParentId: boundedPrefix ? options.historyBoundaryParentId : undefined,
  });
  const displayByEntryId = new Map<string, { position: number; entry: DisplayEntry }>();
  display.entries.forEach((entry, position) => {
    if (entry.entryId !== null) displayByEntryId.set(entry.entryId, { position, entry });
  });
  return { sessionId, liveLeaf, byId, path: branch.path, pathStatus: status, boundedPrefix, display, displayByEntryId };
}

/** Selects a bounded canonical range from prepared state. It never truncates, rewrites, or skips an Entry. */
export function selectPreparedSessionSync(
  prepared: PreparedSessionSync,
  request: Omit<SessionSyncRequest, "type">,
  turnTimings: readonly RuntimeTurnTiming[] = [],
  source?: { version: SessionSourceEpoch; live: SessionLiveState; checkpoint: SessionCheckpoint },
  historyBoundaryParentId?: string,
): SessionSyncSnapshot {
  const { sessionId, byId, path, display: displayProjection } = prepared;
  if (request.sessionId !== sessionId) throw new Error("session_mismatch");
  const range = request.range;
  if (range === undefined) throw new Error("session_sync_range_required");
  if (request.knownState !== undefined && range !== "preview") throw new Error("session_known_state_range_mismatch");
  // Keep the default response bounded for first paint; callers can request a larger history page
  // explicitly, subject to the byte limits below.
  const maxEntries = request.maxEntries ?? SESSION_SYNC_DEFAULT_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 2000) throw new Error("invalid_max_entries");
  const targetLeafId = request.targetLeafId ?? prepared.liveLeaf;
  // 预处理绑定在一个 leaf 上；换 leaf 说明调用方用错了缓存，重新 prepare。
  if (targetLeafId !== prepared.liveLeaf) throw new Error("prepared_leaf_mismatch");
  const status = prepared.pathStatus;
  const boundedPrefix = prepared.boundedPrefix;  // 页内显示批次：查表 + 按投影位置排序，O(页) 而不是过滤整份投影。
  const displayFor = (page: readonly RemoteSessionEntry[]): DisplayBatch | undefined => {
    if (page.length === 0 || displayProjection.status !== "complete") return undefined;
    const hits: { position: number; entry: DisplayEntry }[] = [];
    for (const entry of page) {
      const hit = prepared.displayByEntryId.get(entry.entryId);
      if (hit !== undefined) hits.push(hit);
    }
    if (hits.length === 0) return undefined;
    hits.sort((left, right) => left.position - right.position);
    return {
      projectionVersion: displayProjection.projectionVersion,
      entries: hits.map((hit) => hit.entry),
      windowStart: displayProjection.windowStart,
    };
  };
  let candidates = path;
  let rangeStatus = status;
  let mode: SessionSyncSnapshot["mode"] = range === "history" ? "prepend" : "replace";
  let selection: SessionSyncSnapshot["selection"] = range === "preview" ? "snapshot" : undefined;
  const known = request.knownState;
  // A head ID alone is not a live-state watermark. Only a complete source checkpoint and a
  // committed same-epoch client baseline permit content suppression.
  const conditional = range === "preview" && status === "complete" && source !== undefined &&
    source.version.ready && source.checkpoint.headCompleteness === "complete" &&
    source.checkpoint.inventoryComplete && source.live.complete &&
    source.checkpoint.head.leafId === targetLeafId && known?.epoch === source.version.epoch &&
    known.seq <= source.version.seq;
  if (conditional && known !== undefined && source !== undefined) {
    if (known.head.leafId === targetLeafId && known.seq === source.version.seq) {
      return {
        type: "session.snapshot", sessionId, syncId: request.syncId,
        range, selection: "unchanged", cursor: { leafId: targetLeafId }, targetLeafId,
        mode: "append", entries: [], turnTimings: [], hasOlder: false, complete: true,
        rangeStatus: "complete", source: source.version, checkpoint: source.checkpoint,
      };
    }
    if (known.seq < source.version.seq) {
      if (known.head.leafId === targetLeafId) {
        candidates = [];
        selection = "state";
        mode = "append";
      } else {
        const index = known.head.leafId === null ? -1 : path.findIndex(entry => entry.entryId === known.head.leafId);
        if (known.head.leafId === null || index >= 0) {
          const suffix = path.slice(index + 1);
          if (suffix.length <= maxEntries) {
            candidates = suffix;
            selection = "delta";
            mode = "append";
          }
        }
      }
    }
  }
  let historyBeforeIndex = -1;
  let expandStopIndex = -1;
  const isExpand = range === "history" && request.processFold === "expand" && request.stopAtEntryId !== undefined;
  if (range === "history") {
    const boundary = request.beforeEntryId ?? null;
    const index = boundary === null ? path.length : path.findIndex((entry) => entry.entryId === boundary);
    historyBeforeIndex = index;
    if (isExpand) {
      const stopIdx = path.findIndex((entry) => entry.entryId === request.stopAtEntryId);
      expandStopIndex = stopIdx;
      if (status === "complete" && (index < 0 || stopIdx < 1 || stopIdx >= index)) {
        candidates = [];
        rangeStatus = "range_start_not_found";
      } else {
        candidates = status === "complete" ? path.slice(stopIdx, index) : [];
      }
    } else {
      candidates = status === "complete" && index >= 0 ? path.slice(0, index) : [];
      if (status === "complete" && index < 0) rangeStatus = "range_start_not_found";
    }
  } else if (range === "catchup" && request.knownLeafId != null) {
    const knownPath = branchPath(byId, request.knownLeafId).path;
    const knownIds = new Set(knownPath.map((entry) => entry.entryId));
    const common = path.reduce((index, entry, candidate) => knownIds.has(entry.entryId) ? candidate : index, -1);
    if (common >= 0) {
      mode = "append";
      candidates = path.slice(common + 1);
    }
  }
  // A malformed path cannot be evidence for canonical storage, even if its tail is renderable.
  if (rangeStatus !== "complete") candidates = [];
  const backwards = range !== "catchup";
  const foldEnabled = backwards && request.processFold === "fold" && selection !== "delta" && selection !== "state";
  const timingsByMessage = new Map<string, RuntimeTurnTiming[]>();
  const unanchored: RuntimeTurnTiming[] = [];
  for (const timing of turnTimings) {
    if (timing.messageId === undefined) unanchored.push(timing);
    else timingsByMessage.set(timing.messageId, [...(timingsByMessage.get(timing.messageId) ?? []), timing]);
  }
  let timings = new Map((selection === "state" || isExpand ? [] : unanchored).map((timing) => [timing.turnId, timing]));
  let selected: RemoteSessionEntry[] = [];
  let foldedSpans: SessionFoldedProcessSpan[] = [];
  let consumedCandidates = 0;
  const response = (
    page: RemoteSessionEntry[],
    pageTimings: ReadonlyMap<string, RuntimeTurnTiming>,
    consumed: number,
    spans: readonly SessionFoldedProcessSpan[],
  ): SessionSyncSnapshot => {
    const remaining = candidates.length > consumed;
    const olderOutsideWindow = !isExpand && boundedPrefix && range !== "catchup" && selection !== "state" && selection !== "delta";
    const display = displayFor(page);
    return {
      type: "session.snapshot", sessionId, syncId: request.syncId,
      cursor: { leafId: targetLeafId }, mode, entries: page,
      ...(display === undefined ? {} : { display }),
      ...(spans.length > 0 ? { foldedSpans: [...spans] } : {}),
      turnTimings: [...pageTimings.values()], range, targetLeafId,
      ...(range === "history" ? { beforeEntryId: request.beforeEntryId ?? null } : {}),
      hasOlder: backwards && (remaining || olderOutsideWindow),
      complete: rangeStatus === "complete" && !remaining && !olderOutsideWindow,
      rangeStatus: rangeStatus !== "complete" ? rangeStatus
        : remaining || olderOutsideWindow ? range === "history" ? "older_available" : "limit_reached" : "complete",
      ...(selection === undefined ? {} : { selection }),
      // All pages carry cache ownership. Only preview establishes head/live state.
      ...(source === undefined ? {} : { source: source.version }),
      ...(source === undefined || range !== "preview" ? {} : {
        live: source.live,
        checkpoint: source.checkpoint,
      }),
    };
  };
  const bytes = (snapshot: SessionSyncSnapshot): number =>
    Buffer.byteLength(JSON.stringify(snapshot), "utf8") + SESSION_SYNC_WRAPPER_BYTES;
  let snapshot = response(selected, timings, consumedCandidates, foldedSpans);
  if (bytes(snapshot) > SESSION_SYNC_PAGE_BYTES) throw new Error("session_metadata_too_large");

  if (foldEnabled) {
    const windowStart = displayProjection.windowStart;
    const windowStartIndex = windowStart === null ? -1 : candidates.findIndex(entry => entry.entryId === windowStart);
    const minFoldIndex = Math.max(0, windowStartIndex);
    const classifications = resolveFoldClassifications(prepared, candidates, windowStart, minFoldIndex);
    let cursor = candidates.length - 1;
    while (cursor >= 0 && selected.length < maxEntries) {
      if (classifications[cursor] === "process" && maxEntries - selected.length >= 2) {
        let runStart = cursor;
        while (runStart > minFoldIndex && classifications[runStart - 1] !== "none") {
          runStart -= 1;
        }
        while (runStart < cursor && classifications[runStart] !== "process") {
          runStart += 1;
        }
        if (cursor - runStart + 1 >= 4) {
          const parentEntry = candidates[runStart]!;
          const anchorEntry = candidates[cursor]!;
          const { span, boundaryTimings } = buildFoldedProcessSpan(prepared, candidates, runStart, cursor, timingsByMessage);
          if (span.toolCount + span.thinkingCount >= 1 || span.entryCount >= 3) {
            const next = [parentEntry, anchorEntry, ...selected];
            const nextTimings = new Map(timings);
            for (const entry of [parentEntry, anchorEntry]) {
              for (const timing of collectEntryTimings(entry, timingsByMessage)) nextTimings.set(timing.turnId, timing);
            }
            for (const timing of boundaryTimings) nextTimings.set(timing.turnId, timing);
            const nextSpans = [span, ...foldedSpans];
            const nextConsumed = consumedCandidates + (cursor - runStart + 1);
            const nextSnapshot = response(next, nextTimings, nextConsumed, nextSpans);
            const size = bytes(nextSnapshot);
            if (size <= SESSION_SYNC_PAGE_BYTES && (size <= SESSION_SYNC_TARGET_PAGE_BYTES || selected.length === 0)) {
              selected = next;
              timings = nextTimings;
              foldedSpans = nextSpans;
              consumedCandidates = nextConsumed;
              snapshot = nextSnapshot;
              cursor = runStart - 1;
              if (size > SESSION_SYNC_TARGET_PAGE_BYTES) break;
              continue;
            }
            if (selected.length > 0) break;
          }
        }
      }
      const entry = candidates[cursor]!;
      const next = [entry, ...selected];
      const nextTimings = new Map(timings);
      for (const timing of collectEntryTimings(entry, timingsByMessage)) nextTimings.set(timing.turnId, timing);
      const nextConsumed = consumedCandidates + 1;
      const nextSnapshot = response(next, nextTimings, nextConsumed, foldedSpans);
      const size = bytes(nextSnapshot);
      if (size > SESSION_SYNC_PAGE_BYTES) {
        if (selected.length > 0) break;
        throw new Error("session_entry_too_large");
      }
      if (size > SESSION_SYNC_TARGET_PAGE_BYTES && selected.length > 0) break;
      selected = next;
      timings = nextTimings;
      consumedCandidates = nextConsumed;
      snapshot = nextSnapshot;
      cursor -= 1;
      if (size > SESSION_SYNC_TARGET_PAGE_BYTES) break;
    }
  } else {
    for (let index = 0; index < Math.min(candidates.length, maxEntries); index++) {
      const entry = candidates[backwards ? candidates.length - 1 - index : index]!;
      const next = backwards ? [entry, ...selected] : [...selected, entry];
      const nextTimings = new Map(timings);
      for (const timing of collectEntryTimings(entry, timingsByMessage)) nextTimings.set(timing.turnId, timing);
      const nextConsumed = consumedCandidates + 1;
      const nextSpans = isExpand && candidates.length > nextConsumed && selected.length >= 0
        ? [buildFoldedProcessSpan(prepared, path, expandStopIndex - 1, historyBeforeIndex - nextConsumed, timingsByMessage).span]
        : [];
      const nextSnapshot = response(next, nextTimings, nextConsumed, nextSpans);
      const size = bytes(nextSnapshot);
      if (size > SESSION_SYNC_PAGE_BYTES) {
        if (selected.length > 0) break;
        throw new Error("session_entry_too_large");
      }
      if (size > SESSION_SYNC_TARGET_PAGE_BYTES && selected.length > 0) break;
      selected = next;
      timings = nextTimings;
      foldedSpans = nextSpans;
      consumedCandidates = nextConsumed;
      snapshot = nextSnapshot;
      if (size > SESSION_SYNC_TARGET_PAGE_BYTES) break;
    }
  }
  // Never label a truncated suffix as a complete incremental recovery. Existing cache-hole
  // paging can fill the ancestors of a bounded recovery snapshot without changing live state.
  if (selection === "delta" && !snapshot.complete) {
    return selectPreparedSessionSync(prepared, { ...request, knownState: undefined }, turnTimings, source, historyBoundaryParentId);
  }
  return snapshot;
}

/** 一次性调用（不做缓存的后端）：prepare + select。 */
export function selectSessionSyncSnapshot(
  entries: readonly RemoteSessionEntry[],
  sessionId: string,
  liveLeaf: string | null,
  request: Omit<SessionSyncRequest, "type">,
  turnTimings: readonly RuntimeTurnTiming[] = [],
  source?: { version: SessionSourceEpoch; live: SessionLiveState; checkpoint: SessionCheckpoint },
  historyBoundaryParentId?: string,
): SessionSyncSnapshot {
  return selectPreparedSessionSync(
    // 一次性调用：请求可以显式指定 targetLeafId（旧行为），预处理要按那个 leaf 建。
    prepareSessionSync(entries, sessionId, request.targetLeafId ?? liveLeaf, {
      ...(historyBoundaryParentId === undefined ? {} : { historyBoundaryParentId }),
      ...(source === undefined ? {} : { sourceReady: source.version.ready }),
    }),
    request, turnTimings, source, historyBoundaryParentId,
  );
}

/**
 * 每个会话一份的同步预处理缓存（ADR-0035 §10）。
 *
 * Codex / DSH 每次 `session.sync` 都会重来一遍 prepare（全量索引 + 显示投影），翻 400 页就是
 * 400 × O(S)。这里按「来源版本 + 条目数 + leaf + 调用方给的改写信号」缓存 prepare 结果，
 * 翻页只走 select。失效判据是来源事实，不是再算一遍比较。
 */
export type SessionSyncSelectionInput = {
  entries: readonly RemoteSessionEntry[];
  sessionId: string;
  leafId: string | null;
  request: Omit<SessionSyncRequest, "type">;
  turnTimings?: readonly RuntimeTurnTiming[];
  source?: { version: SessionSourceEpoch; live: SessionLiveState; checkpoint: SessionCheckpoint };
  historyBoundaryParentId?: string;
  /**
   * 条目集被**原地**改写时的额外信号（Codex 用它已有的 `sourceSeq`）。
   * 缺省时只靠来源 epoch 与条目数判断。
   */
  revision?: string | number;
};

export class SessionSyncPreparer {
  #cache: { key: string; prepared: PreparedSessionSync } | undefined;

  /** 条目集被替换/修正后调用；翻页不要调用。 */
  invalidate(): void {
    this.#cache = undefined;
  }

  select(input: SessionSyncSelectionInput): SessionSyncSnapshot {
    const target = input.request.targetLeafId ?? input.leafId;
    const key = [
      input.sessionId, target, input.leafId ?? "", input.entries.length,
      input.source?.version.epoch ?? "-", input.source?.version.ready ? 1 : 0,
      input.historyBoundaryParentId ?? "", input.revision ?? "",
    ].join("\u0000");
    if (this.#cache?.key !== key) {
      this.#cache = {
        key,
        prepared: prepareSessionSync(input.entries, input.sessionId, target, {
          ...(input.historyBoundaryParentId === undefined ? {} : { historyBoundaryParentId: input.historyBoundaryParentId }),
          ...(input.source === undefined ? {} : { sourceReady: input.source.version.ready }),
        }),
      };
    }
    return selectPreparedSessionSync(
      this.#cache.prepared, input.request, input.turnTimings ?? [], input.source, input.historyBoundaryParentId,
    );
  }
}
