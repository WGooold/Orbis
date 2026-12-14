import { open, readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { AgentTask, AgentTaskInventory } from "@orbis/protocol";
import type { JsonObject } from "./acp-client.js";
import { agentTaskInventory, hasActiveAgentTasks } from "./agent-tasks.js";

const MAX_TASKS = 256;
const MAX_DEPTH = 8;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const DEFAULT_POLL_MS = 1_000;
const LIVE_CLOCK_SKEW_MS = 5_000;
const SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "manage_subagents", "send_message", "swarm", "run_workflow"]);

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};

/** Strict native AGY conversation ID validation (also guards filesystem path traversal). */
export function isAgyConversationId(value: unknown): value is string {
  return typeof value === "string" && value !== "." && value !== ".." && /^[\w.-]{1,120}$/u.test(value);
}

/** Child permission/question prompts over ACP encode toolCallId as "<childConvId>:<stepToolCallId>". */
export function agyChildIdFromToolCallId(toolCallId: unknown): string | undefined {
  if (typeof toolCallId !== "string") return undefined;
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  return isAgyConversationId(prefix) ? prefix : undefined;
}

function clipLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Mobile UI classifies kind "shell" / "monitor" as background commands rather than subagents. */
function normalizeSubagentKind(value: unknown): string | undefined {
  const clipped = clipLabel(value, 48);
  if (!clipped) return undefined;
  return clipped === "shell" || clipped === "monitor" ? "subagent" : clipped;
}

/**
 * Compact AGY transcripts encode tool_call arg values as JSON strings (e.g. "\"research\""),
 * whereas transcript_full.jsonl stores direct JSON values. Support both cleanly.
 */
function unwrapString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.trim();
  if (text.length >= 2 && text.startsWith("\"") && text.endsWith("\"")) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") text = parsed.trim();
    } catch { /* Keep the original string when it is not JSON-quoted. */ }
  }
  return text || undefined;
}

function unwrapStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(unwrapString).filter((item): item is string => Boolean(item));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(unwrapString).filter((item): item is string => Boolean(item));
      } catch { /* Ignore malformed encoded arrays. */ }
    }
  }
  return [];
}

function parseTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function extractBalancedJsonValues(text: string): unknown[] {
  const values: unknown[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text[index]!)) index++;
    const opener = text[index];
    if (opener !== "{" && opener !== "[") break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let cursor = index; cursor < text.length; cursor++) {
      const ch = text[cursor]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inString = false;
        continue;
      }
      if (ch === "\"") inString = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) { end = cursor + 1; break; }
      }
    }
    if (end < 0) break;
    try { values.push(JSON.parse(text.slice(index, end))); } catch { break; }
    index = end;
  }
  return values;
}

function collectConversationIdsFromValue(value: unknown, into: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectConversationIdsFromValue(item, into);
    return;
  }
  const entry = object(value);
  if (isAgyConversationId(entry.conversationId)) into.push(entry.conversationId);
  const nested = object(entry.result);
  if (isAgyConversationId(nested.conversationId)) into.push(nested.conversationId);
}

function extractSpawnIds(content: string): { ids: string[]; matchedMarker: boolean; fallbackUsed: boolean } {
  const marker = /Created the following subagents?:/u.exec(content);
  if (!marker) return { ids: [], matchedMarker: false, fallbackUsed: false };
  const after = content.slice(marker.index + marker[0].length);
  const ids: string[] = [];
  for (const value of extractBalancedJsonValues(after)) collectConversationIdsFromValue(value, ids);
  if (ids.length > 0) return { ids: [...new Set(ids)], matchedMarker: true, fallbackUsed: false };
  // Compact transcripts can truncate long workspaceUris after conversationId.
  const regex = /"conversationId"\s*:\s*"([\w.-]{1,120})"/gu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(after)) !== null) {
    if (isAgyConversationId(match[1])) ids.push(match[1]);
  }
  return { ids: [...new Set(ids)], matchedMarker: true, fallbackUsed: ids.length > 0 };
}

function extractListedSubagents(content: string): Array<{ id: string; title?: string; kind?: string }> {
  const start = content.indexOf("[");
  if (start < 0) return [];
  const parsed = extractBalancedJsonValues(content.slice(start))[0];
  if (!Array.isArray(parsed)) return [];
  const result: Array<{ id: string; title?: string; kind?: string }> = [];
  for (const item of parsed) {
    const row = object(item);
    if (!isAgyConversationId(row.conversationId)) continue;
    const title = clipLabel(row.role, 80);
    const kind = normalizeSubagentKind(row.type);
    result.push({ id: row.conversationId, ...(title ? { title } : {}), ...(kind ? { kind } : {}) });
  }
  return result;
}

function extractCheckpointSubagents(content: string): Array<{ id: string; title?: string; kind?: string }> {
  const marker = /^# Subagents\b/mu.exec(content);
  if (!marker) return [];
  const sectionStart = marker.index + marker[0].length;
  const nextHeading = /\n# [^\n]+/u.exec(content.slice(sectionStart));
  const section = nextHeading ? content.slice(sectionStart, sectionStart + nextHeading.index) : content.slice(sectionStart);
  const result: Array<{ id: string; title?: string; kind?: string }> = [];
  let cursor = 0;
  while (cursor < section.length) {
    const brace = section.indexOf("{", cursor);
    if (brace < 0) break;
    const values = extractBalancedJsonValues(section.slice(brace));
    if (!values.length) break;
    const entry = object(values[0]);
    const spec = object(entry.spec);
    const res = object(entry.result);
    if (isAgyConversationId(res.conversationId)) {
      const title = clipLabel(spec.role, 80);
      const kind = normalizeSubagentKind(spec.typeName);
      result.push({ id: res.conversationId, ...(title ? { title } : {}), ...(kind ? { kind } : {}) });
    }
    cursor = brace + 1;
  }
  return result;
}

type PlannedCall =
  | { kind: "invoke"; role?: string; typeName?: string }
  | { kind: "kill"; ids: string[] }
  | { kind: "kill_all" }
  | { kind: "list" }
  | { kind: "swarm_add" }
  | { kind: "workflow" }
  | { kind: "other" };

type CompactStep = {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAtMs: number;
  hasToolCalls: boolean;
  plannedCalls?: PlannedCall[];
  toolCallsTruncated: boolean;
  contentTruncated: boolean;
  genericResult?: {
    spawn?: { ids: string[]; matchedMarker: boolean; fallbackUsed: boolean };
    killedSuccess: boolean;
    listed?: Array<{ id: string; title?: string; kind?: string }>;
    rawConversationIds?: string[];
  };
  checkpointSubagents?: Array<{ id: string; title?: string; kind?: string }>;
};

export type DiscoveredChild = {
  id: string;
  title?: string;
  kind?: string;
  spawnStepIndex: number;
  spawnTimeMs: number;
  killed: boolean;
};

export type ParsedAgyTranscript = {
  stepCount: number;
  maxStepIndex: number;
  lastStep?: { stepIndex: number; type: string; status: string; hasToolCalls: boolean; createdAtMs: number };
  lastActivityMs: number;
  children: DiscoveredChild[];
  hasUnparseableSpawn: boolean;
  hasUntrackedSpawns: boolean;
  needsFullTranscript: boolean;
  hadMalformedLine: boolean;
};

function parseStepLine(line: string, fallbackIndex: number): { step?: CompactStep; malformed: boolean } {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return { malformed: true }; }
  const obj = object(raw);
  const type = typeof obj.type === "string" ? obj.type : "";
  const status = typeof obj.status === "string" ? obj.status : "";
  const source = typeof obj.source === "string" ? obj.source : "";
  const stepIndex = typeof obj.step_index === "number" && Number.isFinite(obj.step_index) && obj.step_index >= 0
    ? Math.floor(obj.step_index) : fallbackIndex;
  const createdAtMs = parseTimestampMs(obj.created_at ?? obj.timestamp ?? obj.time);
  const truncatedFields = Array.isArray(obj.truncated_fields) ? obj.truncated_fields.filter((f): f is string => typeof f === "string") : [];
  const toolCallsTruncated = truncatedFields.includes("tool_calls");
  const contentTruncated = truncatedFields.includes("content");

  const toolCallsRaw = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
  const hasToolCalls = toolCallsRaw.length > 0;
  let plannedCalls: PlannedCall[] | undefined;
  if (type === "PLANNER_RESPONSE" && hasToolCalls) {
    let anyRelevant = false;
    const calls: PlannedCall[] = toolCallsRaw.map(rawCall => {
      const call = object(rawCall);
      const name = typeof call.name === "string" ? call.name : "";
      const args = object(call.args);
      if (name === "invoke_subagent") {
        anyRelevant = true;
        const role = clipLabel(unwrapString(args.Role), 80);
        const typeName = normalizeSubagentKind(unwrapString(args.TypeName));
        return { kind: "invoke", ...(role ? { role } : {}), ...(typeName ? { typeName } : {}) };
      }
      if (name === "manage_subagents") {
        anyRelevant = true;
        const action = unwrapString(args.Action);
        if (action === "kill") return { kind: "kill", ids: unwrapStringArray(args.ConversationIds).filter(isAgyConversationId) };
        if (action === "kill_all") return { kind: "kill_all" };
        if (action === "list") return { kind: "list" };
      }
      if (name === "swarm") {
        const action = unwrapString(args.action);
        if (action === "add") { anyRelevant = true; return { kind: "swarm_add" }; }
      }
      if (name === "run_workflow") {
        anyRelevant = true;
        return { kind: "workflow" };
      }
      return { kind: "other" };
    });
    if (anyRelevant) plannedCalls = calls;
  }

  let genericResult: CompactStep["genericResult"];
  const content = typeof obj.content === "string" ? obj.content : "";
  if (type === "GENERIC" && content) {
    const spawn = content.includes("Created the following subagent") ? extractSpawnIds(content) : undefined;
    const killedSuccess = content.includes("Successfully killed ");
    const listed = content.includes("\"conversationId\"") && content.includes("[") ? extractListedSubagents(content) : undefined;
    let rawConversationIds: string[] | undefined;
    if (!spawn && !listed?.length && content.includes("\"conversationId\"")) {
      const ids: string[] = [];
      const regex = /"conversationId"\s*:\s*"([\w.-]{1,120})"/gu;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) if (isAgyConversationId(match[1])) ids.push(match[1]);
      if (ids.length) rawConversationIds = [...new Set(ids)];
    }
    if (spawn || killedSuccess || (listed && listed.length > 0) || rawConversationIds) {
      genericResult = {
        ...(spawn ? { spawn } : {}),
        killedSuccess,
        ...(listed && listed.length > 0 ? { listed } : {}),
        ...(rawConversationIds ? { rawConversationIds } : {}),
      };
    }
  }

  let checkpointSubagents: CompactStep["checkpointSubagents"];
  if (type === "CHECKPOINT" && content.includes("# Subagents")) {
    const extracted = extractCheckpointSubagents(content);
    if (extracted.length > 0) checkpointSubagents = extracted;
  }

  return {
    malformed: false,
    step: {
      stepIndex, source, type, status, createdAtMs, hasToolCalls,
      ...(plannedCalls ? { plannedCalls } : {}),
      toolCallsTruncated, contentTruncated,
      ...(genericResult ? { genericResult } : {}),
      ...(checkpointSubagents ? { checkpointSubagents } : {}),
    },
  };
}

function summarizeSteps(stepMap: ReadonlyMap<number, CompactStep>, hadMalformedLine: boolean): ParsedAgyTranscript {
  const ordered = [...stepMap.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  const children = new Map<string, {
    id: string; title?: string; kind?: string; spawnStepIndex: number; spawnTimeMs: number;
    fromInvoke: boolean;
  }>();
  const killedAt = new Map<string, number>();
  const killAllPlannerSteps: number[] = [];

  let hasUnparseableSpawn = false;
  let hasUntrackedSpawns = false;
  let needsFullTranscript = false;
  let lastActivityMs = 0;

  // Map each GENERIC result step to its paired tool_call from the preceding PLANNER_RESPONSE.
  const paired = new Map<number, { plannerStepIndex: number; call: PlannedCall; toolCallsTruncated: boolean }>();
  for (let i = 0; i < ordered.length; i++) {
    const step = ordered[i]!;
    if (step.createdAtMs > lastActivityMs) lastActivityMs = step.createdAtMs;
    if (step.type !== "PLANNER_RESPONSE" || !step.plannedCalls) continue;
    if (step.toolCallsTruncated) needsFullTranscript = true;
    // Match planned calls in order to subsequent GENERIC steps up to the next PLANNER_RESPONSE.
    let callIndex = 0;
    for (let j = i + 1; j < ordered.length && callIndex < step.plannedCalls.length; j++) {
      const candidate = ordered[j]!;
      if (candidate.type === "PLANNER_RESPONSE") break;
      if (candidate.type !== "GENERIC") continue;
      paired.set(candidate.stepIndex, {
        plannerStepIndex: step.stepIndex,
        call: step.plannedCalls[callIndex]!,
        toolCallsTruncated: step.toolCallsTruncated,
      });
      callIndex++;
    }
  }

  for (const step of ordered) {
    if (step.type === "CHECKPOINT" && step.checkpointSubagents) {
      for (const item of step.checkpointSubagents) {
        const prev = children.get(item.id);
        if (!prev) {
          children.set(item.id, {
            id: item.id,
            ...(item.title ? { title: item.title } : {}),
            ...(item.kind ? { kind: item.kind } : {}),
            spawnStepIndex: step.stepIndex,
            spawnTimeMs: step.createdAtMs,
            fromInvoke: false,
          });
        } else {
          if (!prev.title && item.title) prev.title = item.title;
          if (!prev.kind && item.kind) prev.kind = item.kind;
        }
      }
      continue;
    }

    if (step.type !== "GENERIC") continue;
    const binding = paired.get(step.stepIndex);
    if (!binding) continue;
    const { call, plannerStepIndex } = binding;
    if (call.kind === "other") continue;

    if (step.contentTruncated) needsFullTranscript = true;

    if (call.kind === "invoke") {
      if (step.status !== "DONE") continue;
      const spawn = step.genericResult?.spawn;
      if (spawn && spawn.ids.length > 0) {
        if (spawn.fallbackUsed) needsFullTranscript = true;
        for (const id of spawn.ids) {
          const prev = children.get(id);
          const title = call.role ?? prev?.title;
          const kind = call.typeName ?? prev?.kind;
          children.set(id, {
            id,
            ...(title ? { title } : {}),
            ...(kind ? { kind } : {}),
            spawnStepIndex: prev?.fromInvoke ? Math.min(prev.spawnStepIndex, step.stepIndex) : step.stepIndex,
            spawnTimeMs: prev?.fromInvoke ? Math.min(prev.spawnTimeMs || step.createdAtMs, step.createdAtMs) : step.createdAtMs,
            fromInvoke: true,
          });
        }
      } else if (spawn?.matchedMarker || step.contentTruncated) {
        hasUnparseableSpawn = true;
        needsFullTranscript = true;
      }
      continue;
    }

    if (call.kind === "kill") {
      if (step.status === "DONE" && step.genericResult?.killedSuccess) {
        for (const id of call.ids) {
          const prev = killedAt.get(id);
          if (prev === undefined || step.stepIndex > prev) killedAt.set(id, step.stepIndex);
        }
      }
      continue;
    }

    if (call.kind === "kill_all") {
      if (step.status === "DONE" && step.genericResult?.killedSuccess) {
        killAllPlannerSteps.push(plannerStepIndex);
      }
      continue;
    }

    if (call.kind === "list") {
      if (step.status === "DONE" && step.genericResult?.listed) {
        for (const item of step.genericResult.listed) {
          const prev = children.get(item.id);
          if (!prev) {
            children.set(item.id, {
              id: item.id,
              ...(item.title ? { title: item.title } : {}),
              ...(item.kind ? { kind: item.kind } : {}),
              spawnStepIndex: step.stepIndex,
              spawnTimeMs: step.createdAtMs,
              fromInvoke: false,
            });
          } else {
            if (!prev.title && item.title) prev.title = item.title;
            if (!prev.kind && item.kind) prev.kind = item.kind;
          }
        }
      }
      continue;
    }

    if (call.kind === "swarm_add" || call.kind === "workflow") {
      if (step.status === "DONE" || step.status === "RUNNING") {
        const ids = step.genericResult?.spawn?.ids ?? step.genericResult?.rawConversationIds ?? [];
        if (ids.length > 0) {
          for (const id of ids) {
            if (!children.has(id)) {
              children.set(id, {
                id,
                title: call.kind === "swarm_add" ? "Swarm worker" : "Workflow agent",
                kind: call.kind === "swarm_add" ? "swarm" : "workflow",
                spawnStepIndex: step.stepIndex,
                spawnTimeMs: step.createdAtMs,
                fromInvoke: true,
              });
            }
          }
        } else {
          // A swarm or workflow call ran without exposing child conversation IDs in the transcript.
          hasUntrackedSpawns = true;
        }
      }
    }
  }

  const discovered: DiscoveredChild[] = [...children.values()].map(entry => {
    const directKill = killedAt.get(entry.id);
    const killed = (directKill !== undefined && directKill >= entry.spawnStepIndex)
      || killAllPlannerSteps.some(step => step > entry.spawnStepIndex);
    return {
      id: entry.id,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.kind ? { kind: entry.kind } : {}),
      spawnStepIndex: entry.spawnStepIndex,
      spawnTimeMs: entry.spawnTimeMs,
      killed,
    };
  });

  const last = ordered.at(-1);
  return {
    stepCount: ordered.length,
    maxStepIndex: last?.stepIndex ?? -1,
    ...(last ? {
      lastStep: {
        stepIndex: last.stepIndex,
        type: last.type,
        status: last.status,
        hasToolCalls: last.hasToolCalls,
        createdAtMs: last.createdAtMs,
      },
    } : {}),
    lastActivityMs,
    children: discovered,
    hasUnparseableSpawn,
    hasUntrackedSpawns,
    needsFullTranscript,
    hadMalformedLine,
  };
}

/** Pure parser for one AGY transcript.jsonl / transcript_full.jsonl file. */
export function parseAgyTranscriptText(text: string): ParsedAgyTranscript {
  const stepMap = new Map<number, CompactStep>();
  let hadMalformedLine = false;
  let unindexed = 1_000_000_000;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const { step, malformed } = parseStepLine(line, unindexed);
    if (malformed || !step) { hadMalformedLine = true; continue; }
    if (step.stepIndex === unindexed) unindexed++;
    stepMap.set(step.stepIndex, step);
  }
  return summarizeSteps(stepMap, hadMalformedLine);
}

/** Derive a child subagent's protocol status from its parsed transcript + parent/ACP facts. */
export function deriveAgyChildStatus(options: {
  killed: boolean;
  waitingApproval: boolean;
  transcript: ParsedAgyTranscript | "missing" | "unreadable";
  transcriptMtimeMs?: number;
  spawnTimeMs: number;
  liveDiscovered: boolean;
  connectedAtMs: number;
}): AgentTask["status"] {
  if (options.killed) return "killed";
  if (options.waitingApproval) return "waiting";
  if (options.transcript === "unreadable") return "unknown";

  const isSpawnedThisConnection = options.liveDiscovered
    || options.connectedAtMs <= 0
    || (options.spawnTimeMs > 0 && options.spawnTimeMs >= options.connectedAtMs - LIVE_CLOCK_SKEW_MS);

  if (options.transcript === "missing" || !options.transcript.lastStep) {
    return isSpawnedThisConnection ? "pending" : "unknown";
  }

  const last = options.transcript.lastStep;
  const lastActivityMs = Math.max(options.transcript.lastActivityMs, options.transcriptMtimeMs ?? 0);
  const isLiveInCurrentProcess = options.connectedAtMs <= 0
    || isSpawnedThisConnection
    || (lastActivityMs > 0 && lastActivityMs >= options.connectedAtMs - LIVE_CLOCK_SKEW_MS);

  if (last.type === "ERROR_MESSAGE" || (last.type === "PLANNER_RESPONSE" && last.status === "ERROR")) {
    return "failed";
  }
  if (["CANCELED", "CANCELLED", "HALTED", "INTERRUPTED"].includes(last.status)) {
    return "idle";
  }
  if (last.status === "WAITING") {
    return isLiveInCurrentProcess ? "waiting" : "unknown";
  }
  if (last.status === "PENDING") {
    return isLiveInCurrentProcess ? (last.type === "ASK_QUESTION" ? "waiting" : "running") : "unknown";
  }
  if (["RUNNING", "GENERATING", "QUEUED"].includes(last.status)) {
    return isLiveInCurrentProcess ? "running" : "unknown";
  }
  if (last.type === "PLANNER_RESPONSE" && last.status === "DONE") {
    if (last.hasToolCalls) return isLiveInCurrentProcess ? "running" : "unknown";
    return "idle";
  }
  if (["SYSTEM_MESSAGE", "USER_INPUT", "CHECKPOINT"].includes(last.type)
    || (last.type === "GENERIC" && (last.status === "DONE" || last.status === "ERROR"))) {
    return isLiveInCurrentProcess ? "running" : "unknown";
  }
  return "unknown";
}

type CachedFile = {
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
  offset: number;
  readIncomplete: boolean;
  stepMap: Map<number, CompactStep>;
  hadMalformedLine: boolean;
  unindexed: number;
  parsed: ParsedAgyTranscript;
};

type FileReadResult =
  | { kind: "ok"; parsed: ParsedAgyTranscript; mtimeMs: number; readIncomplete: boolean }
  | { kind: "missing" }
  | { kind: "unreadable" };

function resolveTranscriptPath(brainDir: string, conversationId: string, filename: "transcript.jsonl" | "transcript_full.jsonl"): string | undefined {
  if (!isAgyConversationId(conversationId)) return undefined;
  const root = resolve(brainDir);
  const target = resolve(root, conversationId, ".system_generated", "logs", filename);
  const rel = relative(root, target);
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/u).includes("..")) return undefined;
  return target;
}

async function readTranscriptCached(filePath: string, cache: Map<string, CachedFile>): Promise<FileReadResult> {
  let info;
  try { info = await stat(filePath); }
  catch (error) {
    cache.delete(filePath);
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  if (!info.isFile()) { cache.delete(filePath); return { kind: "unreadable" }; }

  const previous = cache.get(filePath);
  if (previous && previous.size === info.size && previous.mtimeMs === info.mtimeMs && previous.ino === info.ino) {
    return { kind: "ok", parsed: previous.parsed, mtimeMs: info.mtimeMs, readIncomplete: previous.readIncomplete };
  }

  // Oversized transcripts stay bounded; read tail only for latest step status and flag partial coverage.
  if (info.size > MAX_TRANSCRIPT_BYTES) {
    try {
      const handle = await open(filePath, "r");
      try {
        const tailBytes = Math.min(info.size, 256 * 1024);
        const buf = Buffer.allocUnsafe(tailBytes);
        const { bytesRead } = await handle.read(buf, 0, tailBytes, info.size - tailBytes);
        const chunk = buf.subarray(0, bytesRead).toString("utf8");
        const firstNewline = chunk.indexOf("\n");
        const text = firstNewline >= 0 ? chunk.slice(firstNewline + 1) : chunk;
        const parsed = parseAgyTranscriptText(text);
        cache.set(filePath, {
          path: filePath, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, offset: info.size,
          readIncomplete: true, stepMap: new Map(), hadMalformedLine: parsed.hadMalformedLine, unindexed: 1_000_000_000, parsed,
        });
        return { kind: "ok", parsed, mtimeMs: info.mtimeMs, readIncomplete: true };
      } finally { await handle.close(); }
    } catch {
      cache.delete(filePath);
      return { kind: "unreadable" };
    }
  }

  // Fast incremental read when AGY appends new steps to the same file inode.
  if (previous && !previous.readIncomplete && previous.ino === info.ino && info.size > previous.offset && previous.offset > 0) {
    try {
      const deltaSize = info.size - previous.offset;
      const handle = await open(filePath, "r");
      let chunk: string;
      try {
        const buf = Buffer.allocUnsafe(deltaSize);
        const { bytesRead } = await handle.read(buf, 0, deltaSize, previous.offset);
        chunk = buf.subarray(0, bytesRead).toString("utf8");
      } finally { await handle.close(); }

      const trimmedStart = chunk.trimStart();
      if (!trimmedStart || trimmedStart.startsWith("{")) {
        const lastNewline = chunk.lastIndexOf("\n");
        const completeText = lastNewline >= 0 ? chunk.slice(0, lastNewline + 1) : "";
        const trailing = lastNewline >= 0 ? chunk.slice(lastNewline + 1) : chunk;
        const nextMap = new Map(previous.stepMap);
        let nextUnindexed = previous.unindexed;
        let ok = true;
        let maxNewIndex = previous.parsed.maxStepIndex;
        let consumedBytes = Buffer.byteLength(completeText, "utf8");

        const feed = (rawLine: string): boolean => {
          const line = rawLine.trim();
          if (!line) return true;
          const { step, malformed } = parseStepLine(line, nextUnindexed);
          if (malformed || !step) return false;
          if (step.stepIndex < maxNewIndex) return false;
          if (step.stepIndex === nextUnindexed) nextUnindexed++;
          maxNewIndex = Math.max(maxNewIndex, step.stepIndex);
          nextMap.set(step.stepIndex, step);
          return true;
        };

        for (const rawLine of completeText.split("\n")) {
          if (!feed(rawLine)) { ok = false; break; }
        }
        if (ok && trailing.trim()) {
          if (feed(trailing)) consumedBytes += Buffer.byteLength(trailing, "utf8");
          // Otherwise hold offset before the partial trailing line until AGY finishes writing it.
        }
        if (ok) {
          const parsed = summarizeSteps(nextMap, previous.hadMalformedLine);
          cache.set(filePath, {
            path: filePath, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino,
            offset: previous.offset + consumedBytes, readIncomplete: false,
            stepMap: nextMap, hadMalformedLine: previous.hadMalformedLine, unindexed: nextUnindexed, parsed,
          });
          return { kind: "ok", parsed, mtimeMs: info.mtimeMs, readIncomplete: false };
        }
      }
    } catch { /* Fall back to a clean full read. */ }
  }

  // Full async read (first load, file rewrite, inode replacement, or failed incremental parse).
  try {
    const text = await readFile(filePath, "utf8");
    const stepMap = new Map<number, CompactStep>();
    let hadMalformedLine = false;
    let unindexed = 1_000_000_000;
    const lines = text.split("\n");
    const lastIdx = lines.length - 1;
    let heldBackTrailingBytes = 0;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i]!;
      const line = rawLine.trim();
      if (!line) continue;
      const { step, malformed } = parseStepLine(line, unindexed);
      if (malformed || !step) {
        if (i === lastIdx && !text.endsWith("\n")) {
          // Concurrent write at EOF: hold back offset without flagging permanent corruption.
          heldBackTrailingBytes = Buffer.byteLength(rawLine, "utf8");
        } else {
          hadMalformedLine = true;
        }
        continue;
      }
      if (step.stepIndex === unindexed) unindexed++;
      stepMap.set(step.stepIndex, step);
    }

    const parsed = summarizeSteps(stepMap, hadMalformedLine);
    const totalBytes = Buffer.byteLength(text, "utf8");
    cache.set(filePath, {
      path: filePath, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino,
      offset: Math.max(0, totalBytes - heldBackTrailingBytes), readIncomplete: false,
      stepMap, hadMalformedLine, unindexed, parsed,
    });
    return { kind: "ok", parsed, mtimeMs: info.mtimeMs, readIncomplete: false };
  } catch (error) {
    cache.delete(filePath);
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
}

async function readConversationTranscript(brainDir: string, conversationId: string, cache: Map<string, CachedFile>): Promise<FileReadResult> {
  const compactPath = resolveTranscriptPath(brainDir, conversationId, "transcript.jsonl");
  const fullPath = resolveTranscriptPath(brainDir, conversationId, "transcript_full.jsonl");
  if (!compactPath || !fullPath) return { kind: "unreadable" };

  const compact = await readTranscriptCached(compactPath, cache);
  if (compact.kind === "missing") return readTranscriptCached(fullPath, cache);
  if (compact.kind === "ok" && compact.parsed.needsFullTranscript) {
    const full = await readTranscriptCached(fullPath, cache);
    if (full.kind === "ok") return full;
  }
  return compact;
}

export type AgyAgentTasksOptions = {
  brainDir?: string | undefined;
  connectedAtMs?: number;
  pollMs?: number;
  onChange?: (inventory: AgentTaskInventory) => void;
};

/**
 * Observes AGY's documented per-conversation transcript.jsonl files plus live ACP child approval waits.
 * Projects only bounded ADR-0068 task metadata (id, optional parentId, title<=80, kind<=48, status).
 */
export class AgyAgentTasks {
  readonly #brainDir: string | undefined;
  readonly #connectedAtMs: number;
  readonly #pollMs: number;
  readonly #onChange: ((inventory: AgentTaskInventory) => void) | undefined;
  readonly #cache = new Map<string, CachedFile>();
  readonly #waitingChildren = new Set<string>();
  readonly #initialChildIds = new Set<string>();
  #inventory: AgentTaskInventory = agentTaskInventory([], "unknown");
  #baseItems: AgentTask[] = [];
  #baseAvailability: AgentTaskInventory["availability"] = "unknown";
  #baseTruncated = false;
  #hasCompletedScan = false;
  #turnRunning = false;
  #generation = 0;
  #disposed = false;
  #refreshing: Promise<AgentTaskInventory | undefined> | undefined;
  #rerun = false;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  #pollTimer: ReturnType<typeof setTimeout> | undefined;
  #postTurnTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly rootId: string, options: AgyAgentTasksOptions = {}) {
    this.#brainDir = options.brainDir;
    this.#connectedAtMs = options.connectedAtMs ?? 0;
    this.#pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.#onChange = options.onChange;
  }

  snapshot(): AgentTaskInventory { return structuredClone(this.#inventory); }
  has(id: string): boolean { return this.#inventory.items.some(item => item.id === id); }
  hasActiveTasks(): boolean { return hasActiveAgentTasks(this.#inventory); }

  /** Update waiting status synchronously from live ACP permission/elicitation requests. */
  setWaitingChildren(ids: ReadonlySet<string>): AgentTaskInventory | undefined {
    if (this.#disposed) return undefined;
    let changed = ids.size !== this.#waitingChildren.size;
    if (!changed) for (const id of ids) if (!this.#waitingChildren.has(id)) { changed = true; break; }
    if (!changed) return undefined;
    this.#waitingChildren.clear();
    for (const id of ids) if (isAgyConversationId(id) && id !== this.rootId) this.#waitingChildren.add(id);

    const unknownChildWaiting = [...this.#waitingChildren].some(id => !this.#baseItems.some(item => item.id === id));
    if (unknownChildWaiting) this.scheduleRefresh(0);
    return this.#reproject();
  }

  setTurnRunning(running: boolean): void {
    if (this.#disposed || this.#turnRunning === running) return;
    this.#turnRunning = running;
    clearTimeout(this.#postTurnTimer);
    this.#postTurnTimer = undefined;
    if (running) {
      this.#schedulePoll();
    } else if (this.#brainDir) {
      this.scheduleRefresh(0);
      // Catch a subagent whose transcript lands right after session/prompt settles.
      this.#postTurnTimer = setTimeout(() => {
        this.#postTurnTimer = undefined;
        if (!this.#disposed) void this.refresh();
      }, 500);
      this.#postTurnTimer.unref();
    }
  }

  noteAcpToolUpdate(update: JsonObject): void {
    if (this.#disposed || !this.#brainDir) return;
    const name = typeof update.name === "string" ? update.name : "";
    const title = typeof update.title === "string" ? update.title.toLowerCase() : "";
    const subagentTool = SUBAGENT_TOOL_NAMES.has(name)
      || title.includes("subagent")
      || title.includes("swarm")
      || title.includes("workflow");
    if (subagentTool || update.status === "completed") {
      this.scheduleRefresh(subagentTool ? 100 : 250);
    }
  }

  scheduleRefresh(delayMs = 100): void {
    if (this.#disposed || !this.#brainDir) return;
    if (delayMs <= 0) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
      void this.refresh();
      return;
    }
    if (this.#debounceTimer) return;
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      if (!this.#disposed) void this.refresh();
    }, delayMs);
    this.#debounceTimer.unref();
  }

  async refresh(): Promise<AgentTaskInventory | undefined> {
    if (this.#disposed || !this.#brainDir) return undefined;
    if (this.#refreshing) {
      this.#rerun = true;
      return this.#refreshing;
    }
    const run = (async (): Promise<AgentTaskInventory | undefined> => {
      let latest: AgentTaskInventory | undefined;
      do {
        this.#rerun = false;
        const result = await this.#scanOnce();
        if (result) latest = result;
      } while (this.#rerun && !this.#disposed);
      this.#schedulePoll();
      return latest;
    })().finally(() => { this.#refreshing = undefined; });
    this.#refreshing = run;
    return run;
  }

  stale(): AgentTaskInventory {
    ++this.#generation;
    this.#clearTimers();
    this.#waitingChildren.clear();
    this.#baseAvailability = "unknown";
    this.#baseTruncated = false;
    this.#inventory = agentTaskInventory(this.#inventory.items, "unknown", false);
    return this.snapshot();
  }

  dispose(): void {
    this.#disposed = true;
    ++this.#generation;
    this.#clearTimers();
    this.#cache.clear();
    this.#waitingChildren.clear();
  }

  #clearTimers(): void {
    clearTimeout(this.#debounceTimer);
    clearTimeout(this.#pollTimer);
    clearTimeout(this.#postTurnTimer);
    this.#debounceTimer = undefined;
    this.#pollTimer = undefined;
    this.#postTurnTimer = undefined;
  }

  #schedulePoll(): void {
    clearTimeout(this.#pollTimer);
    this.#pollTimer = undefined;
    if (this.#disposed || !this.#brainDir || this.#pollMs <= 0) return;
    const active = this.#turnRunning || this.#inventory.items.some(item => ["pending", "running", "waiting"].includes(item.status));
    if (!active) return;
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = undefined;
      if (!this.#disposed) void this.refresh();
    }, this.#pollMs);
    this.#pollTimer.unref();
  }

  async #scanOnce(): Promise<AgentTaskInventory | undefined> {
    const brainDir = this.#brainDir;
    if (!brainDir || this.#disposed) return undefined;
    const generation = this.#generation;
    const rootRead = await readConversationTranscript(brainDir, this.rootId, this.#cache);
    if (this.#disposed || generation !== this.#generation) return undefined;

    if (rootRead.kind === "missing") {
      if (this.#baseItems.length > 0) {
        this.#baseAvailability = "unknown";
        this.#baseTruncated = false;
      }
      this.#hasCompletedScan = true;
      return this.#reproject();
    }

    if (rootRead.kind === "unreadable") {
      this.#baseAvailability = "unknown";
      this.#baseTruncated = false;
      this.#hasCompletedScan = true;
      return this.#reproject();
    }

    let partial = rootRead.readIncomplete || rootRead.parsed.hasUnparseableSpawn || rootRead.parsed.hasUntrackedSpawns;
    const visited = new Set<string>([this.rootId]);
    const items: AgentTask[] = [];

    type QueueEntry = { parentId: string; depth: number; child: DiscoveredChild; ancestorKilled: boolean };
    const queue: QueueEntry[] = rootRead.parsed.children.map(child => ({
      parentId: this.rootId, depth: 1, child, ancestorKilled: false,
    }));

    while (queue.length > 0) {
      const current = queue.shift()!;
      const { parentId, depth, child, ancestorKilled } = current;
      if (visited.has(child.id)) continue;
      if (items.length >= MAX_TASKS) { partial = true; break; }
      visited.add(child.id);

      // Re-reading a child already present at attachment is not evidence of a new spawn.
      if (!this.#hasCompletedScan) this.#initialChildIds.add(child.id);
      const killed = ancestorKilled || child.killed;
      const childRead = await readConversationTranscript(brainDir, child.id, this.#cache);
      if (this.#disposed || generation !== this.#generation) return undefined;

      if (childRead.kind === "unreadable") {
        partial = true;
      } else if (childRead.kind === "ok") {
        if (childRead.readIncomplete || childRead.parsed.hasUnparseableSpawn || childRead.parsed.hasUntrackedSpawns) {
          partial = true;
        }
        if (childRead.parsed.children.length > 0) {
          if (depth >= MAX_DEPTH) {
            partial = true;
          } else {
            for (const grandChild of childRead.parsed.children) {
              if (!visited.has(grandChild.id)) {
                queue.push({ parentId: child.id, depth: depth + 1, child: grandChild, ancestorKilled: killed });
              }
            }
          }
        }
      }

      const status = deriveAgyChildStatus({
        killed,
        waitingApproval: false, // Applied in #reproject so approval changes stay synchronous.
        transcript: childRead.kind === "ok" ? childRead.parsed : childRead.kind,
        ...(childRead.kind === "ok" ? { transcriptMtimeMs: childRead.mtimeMs } : {}),
        spawnTimeMs: child.spawnTimeMs,
        liveDiscovered: !this.#initialChildIds.has(child.id),
        connectedAtMs: this.#connectedAtMs,
      });

      const kind = child.kind ?? "subagent";
      const title = child.title ?? (child.kind ?? "Subagent");
      items.push({
        id: child.id,
        ...(parentId === this.rootId ? {} : { parentId }),
        title,
        kind,
        status,
      });
    }

    // Prune stale cache entries for conversations no longer referenced by this root.
    for (const cachedPath of this.#cache.keys()) {
      const belongs = [...visited].some(id =>
        cachedPath === resolveTranscriptPath(brainDir, id, "transcript.jsonl")
        || cachedPath === resolveTranscriptPath(brainDir, id, "transcript_full.jsonl"));
      if (!belongs) this.#cache.delete(cachedPath);
    }

    this.#baseItems = items;
    this.#baseAvailability = partial ? "unknown" : "ready";
    this.#baseTruncated = partial && (items.length > 0 || rootRead.parsed.hasUnparseableSpawn || rootRead.parsed.hasUntrackedSpawns);
    this.#hasCompletedScan = true;
    return this.#reproject();
  }

  #reproject(): AgentTaskInventory | undefined {
    const projected = this.#baseItems.map(item =>
      item.status !== "killed" && this.#waitingChildren.has(item.id)
        ? { ...item, status: "waiting" as const }
        : item,
    );
    const next = agentTaskInventory(projected, this.#baseAvailability, this.#baseTruncated);
    if (JSON.stringify(next) === JSON.stringify(this.#inventory)) return undefined;
    this.#inventory = next;
    this.#onChange?.(this.snapshot());
    this.#schedulePoll();
    return this.snapshot();
  }
}
