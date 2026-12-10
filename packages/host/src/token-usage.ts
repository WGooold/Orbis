import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { openSync, readSync, closeSync, readdirSync, readFileSync, statSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, dirname, extname, isAbsolute } from "node:path";
import * as zlib from "node:zlib";
import { estimateTokenCost, lookupModelPricing } from "./token-usage-pricing.js";

export const SUPPORTED_USAGE_AGENTS = [
  "orbisBot",
  "claude",
  "codex",
  "pi",
  "dsh",
  "opencode",
  "kimiCode",
  "agy",
] as const;

export const UNSUPPORTED_USAGE_AGENTS = ["openclaw", "hermes"] as const;

export type SupportedUsageAgent = (typeof SUPPORTED_USAGE_AGENTS)[number];
export type TokenUsageRange = "today" | "24h" | "7d" | "14d" | "30d" | "all";

export interface TokenUsageSourceRoots {
  botStateDir?: string;
  botDirs?: string[];
  claudeDir?: string;
  codexDir?: string;
  piDir?: string;
  dshDir?: string;
  opencodeDbPath?: string;
  kimiDir?: string;
  agyDir?: string;
  agyDirs?: string[];
}

export interface TokenUsageReadOptions {
  range?: string;
  agent?: string;
  model?: string;
  sync?: boolean;
  forceSync?: boolean;
  minSyncIntervalMs?: number;
  nowMs?: number;
}

export interface TokenUsageSummary {
  requestCount: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheHitRate: number;
  totalCostUsd: number;
  unpricedRequests: number;
}

export interface TokenUsageTrendPoint {
  bucket: string;
  label: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  requestCount: number;
  costUsd: number;
}

export interface TokenUsageHeatmapCell {
  date: string;
  totalTokens: number;
  requestCount: number;
  costUsd: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface TokenUsageAgentRow {
  agentKind: string;
  requestCount: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheHitRate: number;
  costUsd: number;
  priced: boolean;
  unpricedRequests: number;
}

export interface TokenUsageModelRow {
  model: string;
  agentKind: string;
  requestCount: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheHitRate: number;
  costUsd: number;
  avgCostUsd: number;
  priced: boolean;
}

export interface TokenUsageRequestRow {
  requestId: string;
  timestampMs: number;
  agentKind: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number;
  priced: boolean;
}

export interface TokenUsageSnapshot {
  range: TokenUsageRange;
  agent: string;
  model: string;
  lastSyncedAt: number;
  syncDurationMs: number;
  filesScanned: number;
  recordsImported: number;
  summary: TokenUsageSummary;
  availableAgents: string[];
  availableModels: string[];
  trendGranularity: "hour" | "day";
  trend: TokenUsageTrendPoint[];
  heatmap: TokenUsageHeatmapCell[];
  byAgent: TokenUsageAgentRow[];
  byModel: TokenUsageModelRow[];
  recentRequests: TokenUsageRequestRow[];
  supportedAgents: readonly string[];
  unsupportedAgents: readonly string[];
}

export interface UsageSyncResult {
  filesScanned: number;
  recordsImported: number;
  durationMs: number;
  syncedAt: number;
}

interface ParsedUsageRecord {
  requestId: string;
  agentKind: SupportedUsageAgent;
  model: string;
  sessionId: string;
  timestampMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  priced: boolean;
  isFinal: boolean;
}

interface FileCursor {
  mtimeMs: number;
  fileSize: number;
  byteOffset: number;
}

interface SqliteStatementLike {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const requireFromHere = createRequire(import.meta.url);

function openSqlite(dbPath: string, readOnly = false): SqliteDatabaseLike {
  const mod = requireFromHere("node:sqlite") as {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike;
  };
  return readOnly ? new mod.DatabaseSync(dbPath, { readOnly: true }) : new mod.DatabaseSync(dbPath);
}

const zstdDecompressSync: ((buf: Buffer) => Buffer) | null =
  typeof (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer }).zstdDecompressSync === "function"
    ? (zlib as unknown as { zstdDecompressSync: (buf: Buffer) => Buffer }).zstdDecompressSync
    : null;

const SLICE_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB incremental read chunk
const MAX_FULL_FILE_BYTES = 256 * 1024 * 1024; // 256 MB cap for whole-file parsers
const MAX_OVERSIZED_LINE_SCAN_BYTES = 64 * 1024 * 1024;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function sha1Hex(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 20);
}

function safeInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

function parseTimestampMs(value: unknown, fallbackMs: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? Math.floor(num) : Math.floor(num * 1000);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function normalizeRange(raw?: string): TokenUsageRange {
  switch (raw) {
    case "today":
    case "24h":
    case "7d":
    case "14d":
    case "30d":
    case "all":
      return raw;
    default:
      return "7d";
  }
}

function computeCacheHitRate(inputTokens: number, cacheCreationTokens: number, cacheReadTokens: number): number {
  const denom = inputTokens + cacheCreationTokens + cacheReadTokens;
  if (denom <= 0) return 0;
  return cacheReadTokens / denom;
}

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function addLocalDays(baseDay: Date, deltaDays: number): Date {
  return new Date(baseDay.getFullYear(), baseDay.getMonth(), baseDay.getDate() + deltaDays, 0, 0, 0, 0);
}

function formatLocalDateFromDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatLocalDate(ms: number): string {
  return formatLocalDateFromDate(new Date(ms));
}

function formatLocalHourBucket(ms: number): { bucket: string; label: string } {
  const d = new Date(ms);
  const date = formatLocalDateFromDate(d);
  const hh = String(d.getHours()).padStart(2, "0");
  return { bucket: `${date} ${hh}:00`, label: `${hh}:00` };
}

function collectFilesRecursive(
  dir: string,
  predicate: (fullPath: string, name: string) => boolean,
  maxDepth = 5,
  out: string[] = [],
): string[] {
  if (maxDepth < 0 || !existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") && entry.name !== ".dsh" && entry.name !== ".system_generated") continue;
      collectFilesRecursive(full, predicate, maxDepth - 1, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function findNextNewlineOffset(fd: number, startOffset: number, fileSize: number): number {
  const probeSize = 1024 * 1024;
  const buf = Buffer.allocUnsafe(probeSize);
  let pos = startOffset;
  const limit = Math.min(fileSize, startOffset + MAX_OVERSIZED_LINE_SCAN_BYTES);
  while (pos < limit) {
    const toRead = Math.min(probeSize, limit - pos);
    const n = readSync(fd, buf, 0, toRead, pos);
    if (n <= 0) break;
    const nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl >= 0) return pos + nl + 1;
    pos += n;
  }
  return pos < fileSize ? pos : fileSize;
}

function readUtf8Chunk(
  fd: number,
  startOffset: number,
  fileSize: number,
): { text: string; nextOffset: number; done: boolean } {
  if (fileSize <= startOffset) return { text: "", nextOffset: startOffset, done: true };
  const length = Math.min(fileSize - startOffset, SLICE_CHUNK_BYTES);
  const buf = Buffer.allocUnsafe(length);
  const bytesRead = readSync(fd, buf, 0, length, startOffset);
  if (bytesRead <= 0) return { text: "", nextOffset: startOffset, done: true };

  const slice = buf.subarray(0, bytesRead);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline >= 0) {
    const nextOffset = startOffset + lastNewline + 1;
    return {
      text: slice.subarray(0, lastNewline + 1).toString("utf8"),
      nextOffset,
      done: nextOffset >= fileSize,
    };
  }

  // Reached EOF without a trailing newline: validate complete JSON line before advancing cursor.
  if (startOffset + bytesRead >= fileSize) {
    const candidate = slice.toString("utf8").trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) {
      try {
        JSON.parse(candidate);
        return { text: candidate, nextOffset: startOffset + bytesRead, done: true };
      } catch {
        return { text: "", nextOffset: startOffset, done: true };
      }
    }
    return { text: "", nextOffset: startOffset, done: true };
  }

  // Single JSONL record larger than SLICE_CHUNK_BYTES: skip past its newline so cursor never stalls.
  const skippedTo = findNextNewlineOffset(fd, startOffset + bytesRead, fileSize);
  return { text: "", nextOffset: skippedTo, done: skippedTo >= fileSize };
}

/**
 * Incrementally decompresses concatenated independent zstd frames starting at `startOffset`
 * (used by DSH `session.v4.jsonl.zstd`), tolerating an incomplete trailing frame and
 * accidental magic byte sequences inside compressed payloads.
 */
function readZstdFramesFromOffset(
  buffer: Buffer,
  startOffset = 0,
): { text: string; nextOffset: number; boundaryOk: boolean } {
  if (!zstdDecompressSync || buffer.length === 0) {
    return { text: "", nextOffset: 0, boundaryOk: startOffset === 0 };
  }
  if (startOffset < 0 || startOffset > buffer.length) {
    return { text: "", nextOffset: 0, boundaryOk: false };
  }
  if (startOffset === buffer.length) {
    return { text: "", nextOffset: startOffset, boundaryOk: true };
  }

  if (startOffset > 0) {
    const rem = buffer.length - startOffset;
    if (rem < 4) {
      const prefixMatches = buffer.subarray(startOffset, buffer.length).equals(ZSTD_MAGIC.subarray(0, rem));
      return prefixMatches
        ? { text: "", nextOffset: startOffset, boundaryOk: true }
        : { text: "", nextOffset: 0, boundaryOk: false };
    }
    if (!buffer.subarray(startOffset, startOffset + 4).equals(ZSTD_MAGIC)) {
      return { text: "", nextOffset: 0, boundaryOk: false };
    }
  }

  const offsets: number[] = [];
  let pos = startOffset;
  while (pos <= buffer.length - 4) {
    const idx = buffer.indexOf(ZSTD_MAGIC, pos);
    if (idx < 0) break;
    offsets.push(idx);
    pos = idx + 4;
  }
  if (offsets.length === 0) {
    return { text: "", nextOffset: startOffset, boundaryOk: startOffset === 0 };
  }

  const chunks: Buffer[] = [];
  let consumedOffset = startOffset;
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i]!;
    let decoded = false;
    for (let j = i; j < offsets.length; j++) {
      const end = j + 1 < offsets.length ? offsets[j + 1]! : buffer.length;
      try {
        chunks.push(zstdDecompressSync(buffer.subarray(start, end)));
        consumedOffset = end;
        i = j + 1;
        decoded = true;
        break;
      } catch {
        // Either false ZSTD_MAGIC inside frame payload (continue merging with next segment)
        // or incomplete trailing frame at EOF.
      }
    }
    if (!decoded) {
      // Stop before the incomplete trailing frame so the next sync retries from `start`.
      break;
    }
  }

  return {
    text: chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "",
    nextOffset: consumedOffset,
    boundaryOk: true,
  };
}

export function decompressConcatenatedZstd(buffer: Buffer): string {
  return readZstdFramesFromOffset(buffer, 0).text;
}

function decompressZstdFileText(filePath: string): string {
  if (!zstdDecompressSync) return "";
  const raw = readFileSync(filePath);
  if (raw.length === 0) return "";
  try {
    return zstdDecompressSync(raw).toString("utf8");
  } catch {
    return decompressConcatenatedZstd(raw);
  }
}

function makeRecord(
  requestId: string,
  agentKind: SupportedUsageAgent,
  model: string,
  sessionId: string,
  timestampMs: number,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheCreationTokens: number,
  reportedCostUsd?: number | null,
  isFinal = true,
): ParsedUsageRecord | null {
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) {
    return null;
  }
  const cleanModel = model.trim() || "unknown";
  const cost = estimateTokenCost(
    cleanModel,
    { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens },
    reportedCostUsd,
  );
  return {
    requestId,
    agentKind,
    model: cleanModel,
    sessionId,
    timestampMs,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    costUsd: cost.costUsd,
    priced: cost.priced,
    isFinal,
  };
}

// ---------------------------------------------------------------------------
// Per-Agent Session Log Parsers
// ---------------------------------------------------------------------------

function parseClaudeLines(text: string, filePath: string, fallbackMs: number, startOffset = 0): ParsedUsageRecord[] {
  const byMessageId = new Map<
    string,
    {
      rec: ParsedUsageRecord;
      hasStopReason: boolean;
    }
  >();
  let currentSessionId = basename(filePath, ".jsonl");
  const lines = text.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line || !line.includes('"assistant"') || !line.includes('"usage"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof obj.sessionId === "string" && obj.sessionId) {
      currentSessionId = obj.sessionId;
    }
    if (obj.type !== "assistant") continue;
    const message = obj.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") continue;
    const usage = message.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;

    const msgId =
      typeof message.id === "string" && message.id
        ? message.id
        : `${sha1Hex(filePath)}:${startOffset}:${idx}`;
    const model = typeof message.model === "string" ? message.model : "unknown";
    const inputTokens = safeInt(usage.input_tokens);
    const outputTokens = safeInt(usage.output_tokens);
    const cacheReadTokens = safeInt(usage.cache_read_input_tokens);
    let cacheCreationTokens = safeInt(usage.cache_creation_input_tokens);
    if (cacheCreationTokens === 0 && usage.cache_creation && typeof usage.cache_creation === "object") {
      const ccObj = usage.cache_creation as Record<string, unknown>;
      cacheCreationTokens =
        safeInt(ccObj.ephemeral_5m_input_tokens) + safeInt(ccObj.ephemeral_1h_input_tokens);
    }
    const timestampMs = parseTimestampMs(obj.timestamp, fallbackMs);
    const hasStopReason = typeof message.stop_reason === "string" && message.stop_reason.length > 0;

    const rec = makeRecord(
      `claude:${msgId}`,
      "claude",
      model,
      currentSessionId,
      timestampMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      null,
      hasStopReason,
    );
    if (!rec) continue;

    const existing = byMessageId.get(msgId);
    if (
      !existing ||
      (hasStopReason && !existing.hasStopReason) ||
      (hasStopReason === existing.hasStopReason && rec.outputTokens >= existing.rec.outputTokens)
    ) {
      byMessageId.set(msgId, { rec, hasStopReason });
    }
  }

  return Array.from(byMessageId.values(), (entry) => entry.rec);
}

interface CodexCounters {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

function parseCodexCounters(raw: unknown): CodexCounters | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    !("input_tokens" in obj) &&
    !("cached_input_tokens" in obj) &&
    !("cache_read_input_tokens" in obj) &&
    !("cache_write_input_tokens" in obj) &&
    !("output_tokens" in obj) &&
    !("reasoning_output_tokens" in obj) &&
    !("total_tokens" in obj)
  ) {
    return null;
  }
  return {
    input: safeInt(obj.input_tokens),
    cached: safeInt(obj.cached_input_tokens ?? obj.cache_read_input_tokens),
    cacheWrite: safeInt(obj.cache_write_input_tokens),
    output: safeInt(obj.output_tokens),
  };
}

function codexCountersZero(c: CodexCounters): boolean {
  return c.input === 0 && c.cached === 0 && c.cacheWrite === 0 && c.output === 0;
}

function codexCountersEqual(a: CodexCounters, b: CodexCounters): boolean {
  return (
    a.input === b.input &&
    a.cached === b.cached &&
    a.cacheWrite === b.cacheWrite &&
    a.output === b.output
  );
}

function codexSignature(total: CodexCounters | null, last: CodexCounters | null): string | null {
  if (!total && !last) return null;
  const fmt = (c: CodexCounters | null) =>
    c ? `${c.input}:${c.cached}:${c.cacheWrite}:${c.output}` : "-";
  return `${fmt(total)}|${fmt(last)}`;
}

function codexLogicalFileName(filePath: string): string {
  const name = basename(filePath);
  return name.endsWith(".jsonl.zst") ? name.slice(0, -4) : name;
}

function codexLogicalKey(filePath: string): string {
  const logical = codexLogicalFileName(filePath);
  const stem = logical.endsWith(".jsonl") ? logical.slice(0, -6) : logical;
  const uuidMatch = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(stem);
  if (uuidMatch?.[1]) {
    return uuidMatch[1].toLowerCase();
  }
  return sha1Hex(logical);
}

function dedupeCodexSiblings(files: string[]): string[] {
  const plainSet = new Set<string>();
  for (const f of files) {
    if (f.endsWith(".jsonl")) plainSet.add(f);
  }
  return files.filter((f) => {
    if (f.endsWith(".jsonl.zst")) {
      const plain = f.slice(0, -4);
      if (plainSet.has(plain)) return false;
    }
    return true;
  });
}

function parseCodexFile(text: string, filePath: string, fallbackMs: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = codexLogicalKey(filePath);
  const logicalName = codexLogicalFileName(filePath);
  let sessionId = logicalName.endsWith(".jsonl") ? logicalName.slice(0, -6) : logicalName;
  let currentModel = "unknown";
  let totalHighWater: CodexCounters | null = null;
  const lastSigBySource = new Map<string, string>();
  let prevSig: string | null = null;
  let seq = 0;
  let sawTokenCount = false;

  let pendingUsageRecord: {
    key: string;
    counters: CodexCounters;
    timestampMs: number;
    model: string;
  } | null = null;

  const emitCodexDelta = (
    reqId: string,
    model: string,
    ts: number,
    delta: CodexCounters,
  ) => {
    const cachedRead = Math.min(delta.input, delta.cached);
    const cacheWrite = Math.min(Math.max(0, delta.input - cachedRead), delta.cacheWrite);
    const freshInput = Math.max(0, delta.input - cachedRead - cacheWrite);
    const rec = makeRecord(
      reqId,
      "codex",
      model,
      sessionId,
      ts,
      freshInput,
      delta.output,
      cachedRead,
      cacheWrite,
    );
    if (rec) records.push(rec);
  };

  const lines = text.split("\n");
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]?.trim();
    if (!line) continue;
    if (
      !line.includes('"turn_context"') &&
      !line.includes('"session_meta"') &&
      !line.includes('"token_count"') &&
      !line.includes('"thread_settings_applied"') &&
      !line.includes('"token_usage_record"')
    ) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = obj.type;
    const payload = obj.payload as Record<string, unknown> | undefined;
    const timestampMs = parseTimestampMs(obj.timestamp, fallbackMs);

    if (type === "session_meta" && payload && typeof payload === "object") {
      const metaId = payload.id ?? payload.thread_id ?? payload.threadId;
      if (typeof metaId === "string" && metaId.trim()) {
        sessionId = metaId.trim();
      }
      continue;
    }

    if (type === "turn_context" && payload && typeof payload === "object") {
      const m =
        (typeof payload.model === "string" && payload.model.trim()) ||
        (payload.info && typeof payload.info === "object" && typeof (payload.info as Record<string, unknown>).model === "string"
          ? String((payload.info as Record<string, unknown>).model).trim()
          : "");
      if (m) currentModel = m;
      continue;
    }

    if (type === "token_usage_record" && payload && typeof payload === "object") {
      pendingUsageRecord = null;
      const counters = parseCodexCounters(payload.usage);
      if (counters && !codexCountersZero(counters)) {
        const respId = typeof payload.response_id === "string" && payload.response_id.trim()
          ? payload.response_id.trim()
          : `line${lineIdx + 1}`;
        pendingUsageRecord = {
          key: respId,
          counters,
          timestampMs,
          model: currentModel,
        };
      }
      continue;
    }

    if (type !== "event_msg" || !payload || typeof payload !== "object") continue;

    const payloadType = payload.type;
    if (payloadType === "thread_settings_applied") {
      const tsSettings = payload.thread_settings as Record<string, unknown> | undefined;
      if (typeof tsSettings?.model === "string" && tsSettings.model.trim()) {
        currentModel = tsSettings.model.trim();
      }
      continue;
    }

    if (payloadType === "token_usage_record") {
      const counters = parseCodexCounters(payload.usage);
      if (counters && !codexCountersZero(counters) && !totalHighWater) {
        emitCodexDelta(`codex:${fileKey}:ur:${seq}`, currentModel, timestampMs, counters);
        seq++;
      }
      continue;
    }

    if (payloadType !== "token_count") continue;

    const info = payload.info as Record<string, unknown> | undefined;
    if (!info || typeof info !== "object") continue;

    const explicitModel =
      (typeof info.model === "string" && info.model.trim()) ||
      (typeof info.model_name === "string" && info.model_name.trim()) ||
      (typeof payload.model === "string" && payload.model.trim()) ||
      "";
    if (explicitModel) currentModel = explicitModel;

    const total = parseCodexCounters(info.total_token_usage);
    const last = parseCodexCounters(info.last_token_usage);

    if (pendingUsageRecord) {
      const pending = pendingUsageRecord;
      pendingUsageRecord = null;
      const covered = last !== null && codexCountersEqual(last, pending.counters);
      if (!covered && last !== null && codexCountersZero(last)) {
        emitCodexDelta(
          `codex:${fileKey}:usage:${pending.key}`,
          pending.model,
          pending.timestampMs,
          pending.counters,
        );
      }
    }

    if (!total && !last) continue;
    sawTokenCount = true;

    const sig = codexSignature(total, last);
    const rateLimits = payload.rate_limits as Record<string, unknown> | undefined;
    const limitSource = typeof rateLimits?.limit_id === "string" && rateLimits.limit_id ? rateLimits.limit_id : "_default";
    const isDuplicateSnapshot =
      total !== null &&
      sig !== null &&
      (lastSigBySource.get(limitSource) === sig || prevSig === sig);

    if (total !== null && sig !== null) {
      lastSigBySource.set(limitSource, sig);
    }
    prevSig = sig;

    let delta: CodexCounters;
    if (isDuplicateSnapshot) {
      delta = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
    } else if (last !== null) {
      delta = last;
    } else if (total !== null) {
      if (totalHighWater) {
        delta = {
          input: Math.max(0, total.input - totalHighWater.input),
          cached: Math.max(0, total.cached - totalHighWater.cached),
          cacheWrite: Math.max(0, total.cacheWrite - totalHighWater.cacheWrite),
          output: Math.max(0, total.output - totalHighWater.output),
        };
      } else {
        delta = total;
      }
    } else {
      continue;
    }

    if (total !== null) {
      if (totalHighWater) {
        totalHighWater = {
          input: Math.max(totalHighWater.input, total.input),
          cached: Math.max(totalHighWater.cached, total.cached),
          cacheWrite: Math.max(totalHighWater.cacheWrite, total.cacheWrite),
          output: Math.max(totalHighWater.output, total.output),
        };
      } else {
        totalHighWater = { ...total };
      }
    }

    if (!codexCountersZero(delta)) {
      emitCodexDelta(`codex:${fileKey}:${seq}`, currentModel, timestampMs, delta);
      seq++;
    }
  }

  if (pendingUsageRecord && !sawTokenCount) {
    emitCodexDelta(
      `codex:${fileKey}:usage:${pendingUsageRecord.key}`,
      pendingUsageRecord.model,
      pendingUsageRecord.timestampMs,
      pendingUsageRecord.counters,
    );
  }

  return records;
}

function parsePiLines(
  text: string,
  filePath: string,
  fallbackMs: number,
  startOffset: number,
  agentKind: "pi" | "orbisBot" = "pi",
): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const sessionId = basename(filePath, ".jsonl");
  const lines = text.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line || !line.includes('"assistant"') || !line.includes('"usage"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== "message") continue;
    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue;
    const usage = msg.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;

    const entryId =
      typeof obj.id === "string" && obj.id
        ? obj.id
        : `${startOffset}:${idx}`;
    const model =
      (typeof msg.responseModel === "string" && msg.responseModel) ||
      (typeof msg.model === "string" && msg.model) ||
      "unknown";
    const inputTokens = safeInt(usage.input);
    const outputTokens = safeInt(usage.output);
    const cacheReadTokens = safeInt(usage.cacheRead);
    const cacheCreationTokens = safeInt(usage.cacheWrite);
    const costObj = usage.cost as Record<string, unknown> | undefined;
    const reportedCost = typeof costObj?.total === "number" ? costObj.total : null;
    const timestampMs = parseTimestampMs(obj.timestamp ?? msg.timestamp, fallbackMs);

    const rec = makeRecord(
      `${agentKind}:${fileKey}:${entryId}`,
      agentKind,
      model,
      sessionId,
      timestampMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      reportedCost,
    );
    if (rec) records.push(rec);
  }

  return records;
}

function parseDshText(text: string, filePath: string, fallbackMs: number, startOffset = 0): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const sessionId = basename(dirname(filePath));
  const lines = text.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line || !line.includes('"assistant/message"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== "assistant/message") continue;
    const data = obj.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") continue;
    const usage = data.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;

    const message = data.message as Record<string, unknown> | undefined;
    const source = message?.source as Record<string, unknown> | undefined;
    const model = typeof source?.model === "string" && source.model.trim() ? source.model.trim() : "deepseek-chat";
    const msgId =
      typeof message?.id === "string" && message.id
        ? message.id
        : `${data.turn ?? 0}:${data.step ?? `${startOffset}:${idx}`}`;
    const inputTokens = safeInt(usage.inputTokens);
    const outputTokens = safeInt(usage.outputTokens);
    const cacheReadTokens = safeInt(usage.cacheReadTokens);
    const cacheCreationTokens = safeInt(usage.cacheWriteTokens);
    const timestampMs = parseTimestampMs(obj.time, fallbackMs);

    const rec = makeRecord(
      `dsh:${fileKey}:${msgId}`,
      "dsh",
      model,
      sessionId,
      timestampMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
    );
    if (rec) records.push(rec);
  }

  return records;
}

function validKimiModelName(raw: unknown): string | null {
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s && s !== "agent-loop" && s !== "unknown") return s;
    return null;
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return validKimiModelName(obj.model) ?? validKimiModelName(obj.id);
  }
  return null;
}

function parseKimiFile(text: string, filePath: string, fallbackMs: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const agentName = basename(dirname(filePath));
  const parent2 = basename(join(filePath, "..", ".."));
  const sessionId = parent2 === "agents" ? basename(join(filePath, "..", "..", "..")) : parent2;
  const isMain = agentName === "main";
  const lines = text.split("\n");

  // Pass 1: Build step/request index to recover actual LLM models (human projection writes `agent-loop`).
  let activeStep: { uuid: string; turnStep?: string; model?: string; requestMs?: number } | null = null;
  let lastLoopModel: string | null = null;
  const stepByMessageId = new Map<string, { model?: string; requestMs?: number }>();

  const parsedLines: Array<{ idx: number; obj: Record<string, unknown> }> = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    parsedLines.push({ idx, obj });

    const recAgentId = typeof obj.agentId === "string" ? obj.agentId : "";
    if (recAgentId && recAgentId !== agentName) continue;

    const tp = obj.type;
    if (tp === "agent.switched" || tp === "agent.turn.started") {
      activeStep = null;
    } else if (tp === "llm.request") {
      if (typeof obj.kind === "string" && obj.kind !== "loop") continue;
      const reqModel = validKimiModelName(obj.model);
      const reqMs = parseTimestampMs(obj.time ?? obj.timestamp, 0);
      if (reqModel) lastLoopModel = reqModel;
      if (activeStep) {
        if (activeStep.turnStep && typeof obj.turnStep === "string" && obj.turnStep !== activeStep.turnStep) {
          continue;
        }
        if (reqModel) activeStep.model = reqModel;
        if (reqMs > 0) activeStep.requestMs = reqMs;
      }
    } else if (tp === "context.append_loop_event") {
      const event = obj.event as Record<string, unknown> | undefined;
      if (!event || typeof event !== "object") continue;
      if (event.type === "step.begin" && typeof event.uuid === "string") {
        const turnStep =
          typeof event.turnId === "string" && typeof event.step === "number"
            ? `${event.turnId}.${event.step}`
            : undefined;
        activeStep = {
          uuid: event.uuid,
          ...(turnStep ? { turnStep } : {}),
        };
      } else if (event.type === "step.end") {
        if (activeStep && typeof event.uuid === "string" && event.uuid !== activeStep.uuid) {
          continue;
        }
        const finished = activeStep;
        activeStep = null;
        const msgId = typeof event.messageId === "string" ? event.messageId.trim() : "";
        if (msgId) {
          const evModel = finished?.model ?? validKimiModelName(event.model) ?? undefined;
          stepByMessageId.set(msgId, {
            ...(evModel ? { model: evModel } : {}),
            ...(finished?.requestMs ? { requestMs: finished.requestMs } : {}),
          });
        }
      }
    }
  }

  // Pass 2: Extract committed usage rows using the resolved RequestIndex.
  for (const { idx, obj } of parsedLines) {
    let usage: Record<string, unknown> | undefined;
    let explicitModel: string | null = null;
    let msgId = `line:${idx}`;
    let providerTag = "unknown";

    if (isMain) {
      if (obj.type !== "agent.message.appended" && obj.type !== "human.agent.message.appended") continue;
      const outerMsg = obj.message as Record<string, unknown> | undefined;
      const innerMsg = outerMsg?.message as Record<string, unknown> | undefined;
      if (innerMsg?.role !== "assistant") continue;
      const meta = outerMsg?.meta as Record<string, unknown> | undefined;
      usage = meta?.usage as Record<string, unknown> | undefined;
      explicitModel = validKimiModelName(meta?.model);
      const modelObj = meta?.model as Record<string, unknown> | undefined;
      if (typeof modelObj?.provider === "string" && modelObj.provider.trim()) {
        providerTag = modelObj.provider.trim();
      }
      if (typeof meta?.messageId === "string" && meta.messageId.trim()) {
        msgId = meta.messageId.trim();
      }
    } else {
      const event = obj.event as Record<string, unknown> | undefined;
      if (obj.type !== "context.append_loop_event" || event?.type !== "step.end") continue;
      usage = event.usage as Record<string, unknown> | undefined;
      explicitModel = validKimiModelName(event.model);
      providerTag = "subagent";
      if (typeof event.messageId === "string" && event.messageId.trim()) {
        msgId = event.messageId.trim();
      }
    }

    if (!usage || typeof usage !== "object") continue;
    const inputTokens = safeInt(usage.inputOther ?? usage.input_tokens);
    const outputTokens = safeInt(usage.output ?? usage.output_tokens);
    const cacheReadTokens = safeInt(usage.inputCacheRead ?? usage.cache_read_tokens);
    const cacheCreationTokens = safeInt(usage.inputCacheCreation ?? usage.cache_creation_tokens);

    const indexed = stepByMessageId.get(msgId);
    const resolvedModel = indexed?.model ?? explicitModel ?? lastLoopModel ?? "kimi-for-coding";
    const timestampMs = indexed?.requestMs ?? parseTimestampMs(obj.time ?? obj.timestamp, fallbackMs);

    const requestId = msgId.startsWith("line:")
      ? `kimi:${fileKey}:${msgId}`
      : `kimi:${providerTag}:${msgId}`;

    const rec = makeRecord(
      requestId,
      "kimiCode",
      resolvedModel,
      sessionId,
      timestampMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
    );
    if (rec) records.push(rec);
  }

  return records;
}

function modelFromAgySettingsChange(content: string): string | null {
  const marker = "Model Selection";
  const start = content.indexOf(marker);
  if (start < 0) return null;
  const rest = content.slice(start);
  const toIdx = rest.indexOf(" to ");
  if (toIdx < 0) return null;
  const tail = rest.slice(toIdx + 4);
  let end = tail.length;
  for (const sep of [". ", "\n", "`"]) {
    const i = tail.indexOf(sep);
    if (i >= 0 && i < end) end = i;
  }
  const model = tail.slice(0, end).trim().replace(/^\.+|\.+$/g, "").trim();
  if (!model || model.toLowerCase() === "none") return null;
  return model;
}

function agyModelIdOf(display: string): string {
  const trimmed = display.trim();
  if (!trimmed) return "unknown";
  if (!trimmed.includes(" ")) return trimmed;
  return trimmed
    .toLowerCase()
    .replace(/ \(/g, "-")
    .replace(/[()]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .join("-");
}

function agySessionIdForPath(filePath: string): string {
  if (basename(filePath) === "transcript_full.jsonl") {
    // Layout: <root>/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl
    return basename(join(filePath, "..", "..", ".."));
  }
  return basename(filePath, extname(filePath));
}

function collectAgyFiles(roots: string[]): Array<{ sessionId: string; filePath: string }> {
  const seenTranscriptSessions = new Set<string>();
  const out: Array<{ sessionId: string; filePath: string }> = [];

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const files = collectFilesRecursive(root, (_p, name) => name.endsWith(".jsonl"), 6);
    for (const filePath of files) {
      const sessionId = agySessionIdForPath(filePath);
      if (basename(filePath) === "transcript_full.jsonl") {
        if (seenTranscriptSessions.has(sessionId)) continue;
        seenTranscriptSessions.add(sessionId);
      }
      out.push({ sessionId, filePath });
    }
  }
  return out;
}

function parseAgyFile(text: string, filePath: string, sessionId: string, fallbackMs: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const stepMap = new Map<number, Record<string, unknown>>();
  const unindexedRows: Array<{ idx: number; obj: Record<string, unknown> }> = [];
  const lines = text.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof obj.step_index === "number" && Number.isFinite(obj.step_index) && obj.step_index >= 0) {
      // Antigravity rewrites steps as they finish; the latest record for a step wins.
      stepMap.set(Math.floor(obj.step_index), obj);
    } else {
      unindexedRows.push({ idx, obj });
    }
  }

  if (stepMap.size > 0) {
    const orderedSteps = Array.from(stepMap.entries()).sort((a, b) => a[0] - b[0]);
    let currentModel: string | null = null;

    for (const [stepIndex, row] of orderedSteps) {
      if (row.type === "USER_INPUT" && typeof row.content === "string") {
        const switched = modelFromAgySettingsChange(row.content);
        if (switched) currentModel = switched;
        continue;
      }
      if (row.type !== "PLANNER_RESPONSE") continue;
      if (typeof row.status === "string" && row.status !== "DONE") continue;

      const usage =
        (row.usage && typeof row.usage === "object" ? (row.usage as Record<string, unknown>) : null) ??
        row;
      const inputTokens = safeInt(usage.input_tokens ?? usage.inputTokens);
      const outputTokens = safeInt(usage.output_tokens ?? usage.outputTokens);
      const cacheReadTokens = safeInt(usage.cache_read_tokens ?? usage.cacheReadTokens);
      const cacheCreationTokens = safeInt(
        usage.cache_write_tokens ??
          usage.cacheWriteTokens ??
          usage.cache_creation_tokens ??
          usage.cacheCreationTokens,
      );
      if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) {
        continue;
      }

      const rawDisplay =
        (typeof row.model === "string" && row.model.trim()) ||
        (typeof row.model_id === "string" && row.model_id.trim()) ||
        currentModel ||
        "unknown";
      let modelId = agyModelIdOf(rawDisplay);
      if (modelId === "gemini-flash-worker-agy") {
        modelId = "gemini-4-hydrogen";
      }

      const timestampMs = parseTimestampMs(row.timestamp ?? row.time ?? row.created_at, fallbackMs);
      const rec = makeRecord(
        `agy:${sessionId}:${stepIndex}`,
        "agy",
        modelId,
        sessionId,
        timestampMs,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
      );
      if (rec) records.push(rec);
    }
  }

  for (const { idx, obj } of unindexedRows) {
    if (obj.type === "USER_INPUT") continue;
    if (obj.type === "PLANNER_RESPONSE" && typeof obj.status === "string" && obj.status !== "DONE") {
      continue;
    }
    const usage =
      (obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : null) ??
      ((obj.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined) ??
      obj;
    if (!usage || typeof usage !== "object") continue;

    const inputTokens = safeInt(usage.input_tokens ?? usage.inputTokens);
    const outputTokens = safeInt(usage.output_tokens ?? usage.outputTokens);
    const cacheReadTokens = safeInt(usage.cache_read_tokens ?? usage.cacheReadTokens);
    const cacheCreationTokens = safeInt(
      usage.cache_write_tokens ??
        usage.cacheWriteTokens ??
        usage.cache_creation_tokens ??
        usage.cacheCreationTokens,
    );
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) continue;

    const rawModel =
      (typeof obj.model === "string" && obj.model.trim()) ||
      (typeof (obj.message as Record<string, unknown> | undefined)?.model === "string"
        ? String((obj.message as Record<string, unknown>).model).trim()
        : "") ||
      "unknown";
    let modelId = agyModelIdOf(rawModel);
    if (modelId === "gemini-flash-worker-agy") modelId = "gemini-4-hydrogen";

    const entryId =
      (typeof obj.id === "string" && obj.id) ||
      (typeof obj.request_id === "string" && obj.request_id) ||
      `line:${idx}`;
    const timestampMs = parseTimestampMs(obj.timestamp ?? obj.time ?? obj.created_at, fallbackMs);

    const rec = makeRecord(
      `agy:${fileKey}:${entryId}`,
      "agy",
      modelId,
      sessionId,
      timestampMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
    );
    if (rec) records.push(rec);
  }

  return records;
}

function resolveDefaultOpenCodeDbPath(home: string): string {
  const custom = process.env.OPENCODE_DB?.trim();
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  const dataDir = xdgData ? join(xdgData, "opencode") : join(home, ".local", "share", "opencode");
  if (custom) {
    return isAbsolute(custom) ? custom : join(dataDir, custom);
  }
  return join(dataDir, "opencode.db");
}

function resolveDefaultKimiSessionsDir(home: string): string {
  const envHome = process.env.KIMI_CODE_HOME?.trim() || process.env.KIMI_SHARE_DIR?.trim();
  if (envHome) return join(envHome, "sessions");
  const kimiCodeRoot = join(home, ".kimi-code");
  const legacyKimiRoot = join(home, ".kimi");
  if (existsSync(kimiCodeRoot) || !existsSync(legacyKimiRoot)) {
    return join(kimiCodeRoot, "sessions");
  }
  return join(legacyKimiRoot, "sessions");
}

function resolveDefaultAgyDirs(stateDir: string, home: string): string[] {
  const dirs = [
    join(home, ".gemini", "antigravity-cli"),
    join(home, ".gemini", "antigravity"),
    join(stateDir, "agy-acp"),
  ];
  const providersRoot = join(stateDir, "providers", "antigravity");
  if (existsSync(providersRoot)) {
    try {
      for (const entry of readdirSync(providersRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          dirs.push(join(providersRoot, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }
  return dirs;
}

function parseOpenCodeDb(dbPath: string): { records: ParsedUsageRecord[]; hasIncomplete: boolean } {
  if (!existsSync(dbPath)) return { records: [], hasIncomplete: false };
  const records: ParsedUsageRecord[] = [];
  let hasIncomplete = false;
  let ocDb: SqliteDatabaseLike | null = null;
  try {
    ocDb = openSqlite(dbPath, true);
    const tables = new Set(
      ocDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name ?? "")),
    );

    const tableCols = (table: string): Set<string> => {
      try {
        return new Set(
          ocDb!
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map((r) => String(r.name ?? "")),
        );
      } catch {
        return new Set();
      }
    };

    interface CandidateRow {
      id: string;
      sessionId: string;
      rawData: string;
      rowType: string | null;
      timeCreated: unknown;
      sortTs: number;
      priority: number;
    }

    const candidates: CandidateRow[] = [];

    if (tables.has("session_message")) {
      const cols = tableCols("session_message");
      const hasType = cols.has("type");
      const hasUpdated = cols.has("time_updated");
      const hasCreated = cols.has("time_created");
      const sql = `SELECT id, session_id, data, ${hasType ? "type" : "'assistant' AS type"}, ${
        hasCreated ? "time_created" : "0 AS time_created"
      }, ${hasUpdated ? "COALESCE(time_updated, 0)" : hasCreated ? "COALESCE(time_created, 0)" : "0"} AS sort_ts FROM session_message${
        hasType ? " WHERE type IN ('assistant', 'compaction')" : ""
      }`;
      try {
        for (const row of ocDb.prepare(sql).all()) {
          const rawData = typeof row.data === "string" ? row.data : "";
          if (!rawData || !rawData.includes('"tokens"')) continue;
          candidates.push({
            id: String(row.id ?? sha1Hex(rawData)),
            sessionId: String(row.session_id ?? "opencode"),
            rawData,
            rowType: typeof row.type === "string" ? row.type : null,
            timeCreated: row.time_created,
            sortTs: Number(row.sort_ts ?? 0),
            priority: 0,
          });
        }
      } catch {
        // ignore malformed table
      }
    }

    if (tables.has("message")) {
      const cols = tableCols("message");
      const hasUpdated = cols.has("time_updated");
      const hasCreated = cols.has("time_created");
      const sql = `SELECT id, session_id, data, ${hasCreated ? "time_created" : "0 AS time_created"}, ${
        hasUpdated ? "COALESCE(time_updated, 0)" : hasCreated ? "COALESCE(time_created, 0)" : "0"
      } AS sort_ts FROM message`;
      try {
        for (const row of ocDb.prepare(sql).all()) {
          const rawData = typeof row.data === "string" ? row.data : "";
          if (!rawData || !rawData.includes('"tokens"')) continue;
          candidates.push({
            id: String(row.id ?? sha1Hex(rawData)),
            sessionId: String(row.session_id ?? "opencode"),
            rawData,
            rowType: null,
            timeCreated: row.time_created,
            sortTs: Number(row.sort_ts ?? 0),
            priority: 1,
          });
        }
      } catch {
        // ignore malformed table
      }
    }

    // Deduplicate mixed V1 + V2 rows by message ID: newer sort_ts wins, V2 wins ties.
    candidates.sort((a, b) => (b.sortTs - a.sortTs) || (a.priority - b.priority));
    const seenIds = new Set<string>();

    for (const cand of candidates) {
      if (seenIds.has(cand.id)) continue;
      seenIds.add(cand.id);

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(cand.rawData) as Record<string, unknown>;
      } catch {
        continue;
      }

      const effectiveKind =
        cand.rowType === "assistant" || cand.rowType === "compaction"
          ? cand.rowType
          : data.role === "assistant" || data.role === "compaction"
            ? data.role
            : null;
      if (!effectiveKind) continue;

      const tokens = data.tokens as Record<string, unknown> | undefined;
      if (!tokens || typeof tokens !== "object") continue;

      // Skip in-progress streaming messages so partial token counters are not prematurely frozen.
      const timeObj = data.time as Record<string, unknown> | undefined;
      let isCompleted = true;
      if (effectiveKind === "compaction") {
        if (typeof data.status === "string") {
          isCompleted = data.status === "completed" || data.status === "failed";
        } else if (timeObj && typeof timeObj === "object" && "created" in timeObj) {
          isCompleted = timeObj.completed !== undefined && timeObj.completed !== null;
        }
      } else if (timeObj && typeof timeObj === "object" && "created" in timeObj) {
        isCompleted = timeObj.completed !== undefined && timeObj.completed !== null;
      }

      if (!isCompleted) {
        hasIncomplete = true;
        continue;
      }

      const inputTokens = safeInt(tokens.input);
      const outputTokens = safeInt(tokens.output) + safeInt(tokens.reasoning);
      const cacheObj = tokens.cache as Record<string, unknown> | undefined;
      const cacheReadTokens = safeInt(cacheObj?.read);
      const cacheCreationTokens = safeInt(cacheObj?.write);

      let model = "unknown";
      if (typeof data.modelID === "string" && data.modelID.trim()) {
        model = data.modelID.trim();
      } else if (typeof data.model === "string" && data.model.trim()) {
        model = data.model.trim();
      } else if (data.model && typeof data.model === "object") {
        const mObj = data.model as Record<string, unknown>;
        const id = mObj.modelID ?? mObj.id;
        if (typeof id === "string" && id.trim()) model = id.trim();
      }

      const timestampMs = parseTimestampMs(timeObj?.created ?? cand.timeCreated, Date.now());
      const reportedCost = typeof data.cost === "number" ? data.cost : null;

      const rec = makeRecord(
        `opencode:${cand.id}`,
        "opencode",
        model,
        cand.sessionId,
        timestampMs,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        reportedCost,
      );
      if (rec) records.push(rec);
    }
  } catch {
    return { records, hasIncomplete };
  } finally {
    try {
      ocDb?.close();
    } catch {
      // ignore close errors
    }
  }
  return { records, hasIncomplete };
}

// ---------------------------------------------------------------------------
// TokenUsageStore (SQLite + Incremental Sync + Aggregation)
// ---------------------------------------------------------------------------

interface ResolvedRoots {
  botStateDir: string;
  botDirs: string[] | undefined;
  claudeDir: string;
  codexDir: string;
  piDir: string;
  dshDir: string;
  opencodeDbPath: string;
  kimiDir: string;
  agyDirs: string[];
}

function resolveDynamicBotSessionDirs(botStateDir: string, explicitBotDirs?: string[]): string[] {
  if (explicitBotDirs && explicitBotDirs.length > 0) {
    return [...new Set(explicitBotDirs)];
  }
  const dirs = new Set<string>([
    join(botStateDir, "bot", "home", "sessions"),
    join(botStateDir, "bot-home", "sessions"),
  ]);
  const fleetDir = join(botStateDir, "bots");
  try {
    for (const entry of readdirSync(fleetDir, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        dirs.add(join(fleetDir, entry.name, "home", "sessions"));
      }
    }
  } catch {
    // Fleet directory not yet created
  }
  return [...dirs];
}

export class TokenUsageStore {
  readonly #dbPath: string;
  readonly #roots: ResolvedRoots;
  #db: SqliteDatabaseLike | null = null;
  #syncInFlight: Promise<UsageSyncResult> | null = null;
  #syncInFlightForce = false;
  #pendingForceSync: Promise<UsageSyncResult> | null = null;
  #lastSyncedAt = 0;
  #lastSyncDurationMs = 0;
  #lastFilesScanned = 0;
  #lastRecordsImported = 0;

  constructor(stateDir: string, roots?: TokenUsageSourceRoots) {
    mkdirSync(stateDir, { recursive: true });
    this.#dbPath = join(stateDir, "token-usage.db");
    const home = homedir();
    const agyDirs =
      roots?.agyDirs && roots.agyDirs.length > 0
        ? roots.agyDirs
        : roots?.agyDir
          ? [roots.agyDir]
          : resolveDefaultAgyDirs(stateDir, home);

    this.#roots = {
      botStateDir: roots?.botStateDir ?? stateDir,
      botDirs: roots?.botDirs && roots.botDirs.length > 0 ? roots.botDirs : undefined,
      claudeDir: roots?.claudeDir ?? join(home, ".claude", "projects"),
      codexDir: roots?.codexDir ?? (process.env.CODEX_HOME?.trim() || join(home, ".codex")),
      piDir:
        roots?.piDir ??
        (process.env.PI_CODING_AGENT_DIR?.trim()
          ? join(process.env.PI_CODING_AGENT_DIR.trim(), "sessions")
          : join(home, ".pi", "agent", "sessions")),
      dshDir:
        roots?.dshDir ??
        (process.env.ORBIS_DSH_SESSIONS_ROOT?.trim() ||
          join(process.env.DSH_HOME?.trim() || join(home, ".dsh"), "sessions")),
      opencodeDbPath: roots?.opencodeDbPath ?? resolveDefaultOpenCodeDbPath(home),
      kimiDir: roots?.kimiDir ?? resolveDefaultKimiSessionsDir(home),
      agyDirs,
    };
  }

  #ensureDb(): SqliteDatabaseLike {
    if (this.#db) return this.#db;
    const db = openSqlite(this.#dbPath, false);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS usage_records (
        request_id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL,
        model TEXT NOT NULL,
        session_id TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_creation_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        priced INTEGER NOT NULL DEFAULT 1,
        is_final INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_usage_records_ts ON usage_records(timestamp_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_records_agent_ts ON usage_records(agent_kind, timestamp_ms DESC);
      CREATE TABLE IF NOT EXISTS usage_file_cursors (
        file_path TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        file_size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Seamless schema migration for existing token-usage.db files created without `is_final`.
    const cols = new Set(
      db
        .prepare("PRAGMA table_info(usage_records)")
        .all()
        .map((r) => String(r.name ?? "")),
    );
    if (!cols.has("is_final")) {
      db.exec("ALTER TABLE usage_records ADD COLUMN is_final INTEGER NOT NULL DEFAULT 1");
    }

    // Backfill historical unpriced rows when newly added built-in pricing entries match them.
    this.#backfillUnpricedRecords(db);

    if (this.#lastSyncedAt === 0) {
      this.#restorePersistedSyncMeta(db);
    }

    this.#db = db;
    return db;
  }

  #restorePersistedSyncMeta(db: SqliteDatabaseLike): void {
    try {
      const metaRow = db.prepare("SELECT value FROM usage_meta WHERE key = 'last_synced_at'").get();
      const metaTs = safeInt(metaRow?.value);
      if (metaTs > 0) {
        this.#lastSyncedAt = metaTs;
        return;
      }
      const cursorRow = db.prepare("SELECT COALESCE(MAX(updated_at_ms), 0) AS max_ts FROM usage_file_cursors").get();
      const cursorTs = safeInt(cursorRow?.max_ts);
      if (cursorTs > 0) {
        this.#lastSyncedAt = cursorTs;
        db.prepare(
          "INSERT INTO usage_meta (key, value) VALUES ('last_synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).run(String(cursorTs));
      }
    } catch {
      // ignore non-critical metadata restore failure
    }
  }

  #backfillUnpricedRecords(db: SqliteDatabaseLike): void {
    try {
      const models = db
        .prepare("SELECT DISTINCT model FROM usage_records WHERE priced = 0")
        .all()
        .map((r) => String(r.model ?? ""));
      if (models.length === 0) return;

      const updateStmt = db.prepare(`
        UPDATE usage_records
        SET
          cost_usd = (
            input_tokens * ? +
            output_tokens * ? +
            cache_read_tokens * ? +
            cache_creation_tokens * ?
          ) / 1000000.0,
          priced = 1
        WHERE priced = 0 AND model = ?
      `);

      for (const model of models) {
        const pricing = lookupModelPricing(model);
        if (!pricing) continue;
        updateStmt.run(
          pricing.inputPerMillion,
          pricing.outputPerMillion,
          pricing.cacheReadPerMillion,
          pricing.cacheCreationPerMillion,
          model,
        );
      }
    } catch {
      // ignore non-critical backfill failure
    }
  }

  close(): void {
    if (!this.#db) return;
    try {
      this.#db.close();
    } catch {
      // ignore
    }
    this.#db = null;
  }

  async sync(force = false): Promise<UsageSyncResult> {
    if (this.#syncInFlight) {
      if (!force || this.#syncInFlightForce) {
        return this.#syncInFlight;
      }
      if (!this.#pendingForceSync) {
        const current = this.#syncInFlight;
        this.#pendingForceSync = current
          .catch(() => undefined)
          .then(() => this.#runSyncTask(true))
          .finally(() => {
            this.#pendingForceSync = null;
          });
      }
      return this.#pendingForceSync;
    }
    return this.#runSyncTask(force);
  }

  async #runSyncTask(force: boolean): Promise<UsageSyncResult> {
    const task = Promise.resolve().then(() => this.#syncInternal(force));
    this.#syncInFlight = task;
    this.#syncInFlightForce = force;
    try {
      return await task;
    } finally {
      if (this.#syncInFlight === task) {
        this.#syncInFlight = null;
        this.#syncInFlightForce = false;
      }
    }
  }

  #syncInternal(force: boolean): UsageSyncResult {
    const startedAt = Date.now();
    const db = this.#ensureDb();

    const cursors = new Map<string, FileCursor>();
    for (const row of db.prepare("SELECT file_path, mtime_ms, file_size, byte_offset FROM usage_file_cursors").all()) {
      cursors.set(String(row.file_path), {
        mtimeMs: Number(row.mtime_ms ?? 0),
        fileSize: Number(row.file_size ?? 0),
        byteOffset: Number(row.byte_offset ?? 0),
      });
    }
    if (force && cursors.size > 0) {
      const deleteStaleCursor = db.prepare("DELETE FROM usage_file_cursors WHERE file_path = ?");
      for (const trackedPath of Array.from(cursors.keys())) {
        if (!existsSync(trackedPath)) {
          deleteStaleCursor.run(trackedPath);
          cursors.delete(trackedPath);
        }
      }
    }

    const upsertRecord = db.prepare(`
      INSERT INTO usage_records (
        request_id, agent_kind, model, session_id, timestamp_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, priced, is_final
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cost_usd = excluded.cost_usd,
        priced = excluded.priced,
        is_final = excluded.is_final
      WHERE
        excluded.is_final > usage_records.is_final
        OR (
          excluded.is_final = usage_records.is_final
          AND excluded.output_tokens >= usage_records.output_tokens
          AND (
            excluded.output_tokens > usage_records.output_tokens
            OR excluded.input_tokens != usage_records.input_tokens
            OR excluded.cache_read_tokens != usage_records.cache_read_tokens
            OR excluded.cache_creation_tokens != usage_records.cache_creation_tokens
            OR excluded.model != usage_records.model
            OR excluded.priced > usage_records.priced
          )
        )
    `);

    const upsertCursor = db.prepare(`
      INSERT INTO usage_file_cursors (file_path, agent_kind, mtime_ms, file_size, byte_offset, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        mtime_ms = excluded.mtime_ms,
        file_size = excluded.file_size,
        byte_offset = excluded.byte_offset,
        updated_at_ms = excluded.updated_at_ms
    `);

    let filesScanned = 0;
    let recordsImported = 0;

    const commitRecords = (
      filePath: string,
      agentKind: SupportedUsageAgent,
      mtimeMs: number,
      fileSize: number,
      byteOffset: number | null,
      records: ParsedUsageRecord[],
    ) => {
      db.exec("BEGIN");
      try {
        for (const r of records) {
          const res = upsertRecord.run(
            r.requestId,
            r.agentKind,
            r.model,
            r.sessionId,
            r.timestampMs,
            r.inputTokens,
            r.outputTokens,
            r.cacheReadTokens,
            r.cacheCreationTokens,
            r.costUsd,
            r.priced ? 1 : 0,
            r.isFinal ? 1 : 0,
          );
          if (res.changes > 0) recordsImported++;
        }
        if (byteOffset !== null) {
          upsertCursor.run(filePath, agentKind, mtimeMs, fileSize, byteOffset, Date.now());
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
    };

    const scanAppendOnlyJsonl = (
      agentKind: SupportedUsageAgent,
      files: string[],
      parser: (text: string, filePath: string, fallbackMs: number, startOffset: number) => ParsedUsageRecord[],
    ) => {
      for (const filePath of files) {
        let st;
        try {
          st = statSync(filePath);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size === 0) continue;
        const mtimeMs = Math.floor(st.mtimeMs);
        const fileSize = st.size;
        const prev = cursors.get(filePath);
        if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize && prev.byteOffset === fileSize) {
          continue;
        }
        filesScanned++;
        let offset = !force && prev && fileSize >= prev.byteOffset ? prev.byteOffset : 0;
        let fd: number | null = null;
        try {
          fd = openSync(filePath, "r");
          while (offset < fileSize) {
            const { text, nextOffset, done } = readUtf8Chunk(fd, offset, fileSize);
            const records = text ? parser(text, filePath, mtimeMs, offset) : [];
            commitRecords(filePath, agentKind, mtimeMs, fileSize, nextOffset, records);
            if (nextOffset <= offset || done) {
              offset = nextOffset;
              break;
            }
            offset = nextOffset;
          }
        } catch {
          // Skip unreadable individual file
        } finally {
          if (fd !== null) {
            try {
              closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
      }
    };

    // 1. Claude Code (~/.claude/projects/**/*.jsonl, depth 5 covers subagents/workflows/wf_*)
    const claudeFiles = collectFilesRecursive(this.#roots.claudeDir, (_p, name) => name.endsWith(".jsonl"), 5);
    scanAppendOnlyJsonl("claude", claudeFiles, parseClaudeLines);

    // 2. Codex (~/.codex/sessions & archived_sessions *.jsonl and *.jsonl.zst)
    const isCodexRollout = (_p: string, name: string) => name.endsWith(".jsonl") || name.endsWith(".jsonl.zst");
    const codexFiles = dedupeCodexSiblings([
      ...collectFilesRecursive(join(this.#roots.codexDir, "sessions"), isCodexRollout, 5),
      ...collectFilesRecursive(join(this.#roots.codexDir, "archived_sessions"), isCodexRollout, 5),
    ]);
    for (const filePath of codexFiles) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_FULL_FILE_BYTES) continue;
      const mtimeMs = Math.floor(st.mtimeMs);
      const fileSize = st.size;
      const prev = cursors.get(filePath);
      if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize) continue;
      filesScanned++;
      try {
        const text = filePath.endsWith(".jsonl.zst")
          ? decompressZstdFileText(filePath)
          : readFileSync(filePath, "utf8");
        const records = text ? parseCodexFile(text, filePath, mtimeMs) : [];
        commitRecords(filePath, "codex", mtimeMs, fileSize, fileSize, records);
      } catch {
        // ignore
      }
    }

    // 3. Pi (~/.pi/agent/sessions/**/*.jsonl)
    const piFiles = collectFilesRecursive(this.#roots.piDir, (_p, name) => name.endsWith(".jsonl"), 4);
    scanAppendOnlyJsonl("pi", piFiles, parsePiLines);

    // 3b. Orbis Bot in-process Foreman sessions (<botStateDir>/bot/home/sessions & <botStateDir>/bots/*/home/sessions)
    const botSessionDirs = resolveDynamicBotSessionDirs(this.#roots.botStateDir, this.#roots.botDirs);
    const botFilesSet = new Set<string>();
    for (const botSessDir of botSessionDirs) {
      for (const f of collectFilesRecursive(botSessDir, (_p, name) => name.endsWith(".jsonl"), 4)) {
        botFilesSet.add(f);
      }
    }
    scanAppendOnlyJsonl("orbisBot", [...botFilesSet], (text, filePath, fallbackMs, startOffset) =>
      parsePiLines(text, filePath, fallbackMs, startOffset, "orbisBot"),
    );

    // 4. DeepSeek Harness ($DSH_HOME/sessions/*/*/session.<ver>.jsonl[.zstd])
    const dshFiles = collectFilesRecursive(
      this.#roots.dshDir,
      (_p, name) => /^session\.[^/]+\.jsonl(?:\.zstd)?$/.test(name),
      4,
    );
    const dshPlainFiles = dshFiles.filter((f) => f.endsWith(".jsonl"));
    const dshZstdFiles = dshFiles.filter((f) => f.endsWith(".jsonl.zstd"));
    scanAppendOnlyJsonl("dsh", dshPlainFiles, parseDshText);

    for (const filePath of dshZstdFiles) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_FULL_FILE_BYTES) continue;
      const mtimeMs = Math.floor(st.mtimeMs);
      const fileSize = st.size;
      const prev = cursors.get(filePath);
      if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize && prev.byteOffset === fileSize) {
        continue;
      }
      filesScanned++;
      try {
        const raw = readFileSync(filePath);
        const startOffset = !force && prev && prev.byteOffset >= 0 && prev.byteOffset <= raw.length ? prev.byteOffset : 0;
        let decoded = readZstdFramesFromOffset(raw, startOffset);
        let effectiveStart = startOffset;
        if (!decoded.boundaryOk) {
          effectiveStart = 0;
          decoded = readZstdFramesFromOffset(raw, 0);
        }
        const records = decoded.text ? parseDshText(decoded.text, filePath, mtimeMs, effectiveStart) : [];
        commitRecords(filePath, "dsh", mtimeMs, fileSize, decoded.nextOffset, records);
      } catch {
        // ignore
      }
    }

    // 5. OpenCode (~/.local/share/opencode/opencode.db)
    if (existsSync(this.#roots.opencodeDbPath)) {
      try {
        const st = statSync(this.#roots.opencodeDbPath);
        const walPath = `${this.#roots.opencodeDbPath}-wal`;
        const walSt = existsSync(walPath) ? statSync(walPath) : null;
        const effectiveMtime = Math.floor(Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0));
        const effectiveSize = st.size + (walSt?.size ?? 0);
        const prev = cursors.get(this.#roots.opencodeDbPath);
        if (force || !prev || prev.mtimeMs !== effectiveMtime || prev.fileSize !== effectiveSize) {
          filesScanned++;
          const { records, hasIncomplete } = parseOpenCodeDb(this.#roots.opencodeDbPath);
          commitRecords(
            this.#roots.opencodeDbPath,
            "opencode",
            effectiveMtime,
            effectiveSize,
            hasIncomplete ? null : effectiveSize,
            records,
          );
        }
      } catch {
        // ignore
      }
    }

    // 6. Kimi Code ($KIMI_CODE_HOME/sessions/*/*/agents/*/wire.jsonl)
    const kimiFiles = collectFilesRecursive(this.#roots.kimiDir, (_p, name) => name === "wire.jsonl", 5);
    for (const filePath of kimiFiles) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_FULL_FILE_BYTES) continue;
      const mtimeMs = Math.floor(st.mtimeMs);
      const fileSize = st.size;
      const prev = cursors.get(filePath);
      if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize) continue;
      filesScanned++;
      try {
        const text = readFileSync(filePath, "utf8");
        const records = text ? parseKimiFile(text, filePath, mtimeMs) : [];
        commitRecords(filePath, "kimiCode", mtimeMs, fileSize, fileSize, records);
      } catch {
        // ignore
      }
    }

    // 7. Antigravity (~/.gemini/antigravity-cli, ~/.gemini/antigravity, Orbis managed profiles)
    const agyEntries = collectAgyFiles(this.#roots.agyDirs);
    for (const { sessionId, filePath } of agyEntries) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_FULL_FILE_BYTES) continue;
      const mtimeMs = Math.floor(st.mtimeMs);
      const fileSize = st.size;
      const prev = cursors.get(filePath);
      if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize) continue;
      filesScanned++;
      try {
        const text = readFileSync(filePath, "utf8");
        const records = text ? parseAgyFile(text, filePath, sessionId, mtimeMs) : [];
        commitRecords(filePath, "agy", mtimeMs, fileSize, fileSize, records);
      } catch {
        // ignore
      }
    }

    const syncedAt = Date.now();
    const durationMs = syncedAt - startedAt;
    this.#lastSyncedAt = syncedAt;
    this.#lastSyncDurationMs = durationMs;
    this.#lastFilesScanned = filesScanned;
    this.#lastRecordsImported = recordsImported;
    try {
      db.prepare(
        "INSERT INTO usage_meta (key, value) VALUES ('last_synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(String(syncedAt));
    } catch {
      // ignore metadata persistence error
    }

    return { filesScanned, recordsImported, durationMs, syncedAt };
  }

  async readSnapshot(options: TokenUsageReadOptions = {}): Promise<TokenUsageSnapshot> {
    this.#ensureDb();
    if (options.forceSync) {
      await this.sync(true);
    } else if (this.#lastSyncedAt === 0) {
      await this.sync(false);
    } else if (options.sync) {
      const minInterval = safeInt(options.minSyncIntervalMs);
      if (minInterval === 0 || Date.now() - this.#lastSyncedAt >= minInterval) {
        await this.sync(false);
      }
    }
    const db = this.#ensureDb();
    const nowMs = options.nowMs ?? Date.now();
    const range = normalizeRange(options.range);
    const agent = typeof options.agent === "string" && options.agent !== "all" ? options.agent.trim() : "";
    const model = typeof options.model === "string" && options.model !== "all" ? options.model.trim() : "";

    const startMs = this.#computeRangeStartMs(range, nowMs);

    // Build filter clause
    const baseWhere: string[] = [];
    const baseParams: unknown[] = [];
    if (startMs > 0) {
      baseWhere.push("timestamp_ms >= ?");
      baseParams.push(startMs);
    }

    const availableAgents = db
      .prepare(
        `SELECT DISTINCT agent_kind FROM usage_records ${baseWhere.length ? `WHERE ${baseWhere.join(" AND ")}` : ""} ORDER BY agent_kind`,
      )
      .all(...baseParams)
      .map((r) => String(r.agent_kind));

    const modelWhere = [...baseWhere];
    const modelParams = [...baseParams];
    if (agent) {
      modelWhere.push("agent_kind = ?");
      modelParams.push(agent);
    }
    const availableModels = db
      .prepare(
        `SELECT DISTINCT model FROM usage_records ${modelWhere.length ? `WHERE ${modelWhere.join(" AND ")}` : ""} ORDER BY model`,
      )
      .all(...modelParams)
      .map((r) => String(r.model));

    const filterWhere = [...modelWhere];
    const filterParams = [...modelParams];
    if (model) {
      filterWhere.push("model = ?");
      filterParams.push(model);
    }
    const whereSql = filterWhere.length ? `WHERE ${filterWhere.join(" AND ")}` : "";

    // 1. Summary
    const sumRow = db
      .prepare(
        `SELECT
          COUNT(*) AS req_count,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
          COALESCE(SUM(CASE WHEN priced = 0 THEN 1 ELSE 0 END), 0) AS unpriced_requests
        FROM usage_records ${whereSql}`,
      )
      .get(...filterParams);

    const inputTokens = Number(sumRow?.input_tokens ?? 0);
    const outputTokens = Number(sumRow?.output_tokens ?? 0);
    const cacheReadTokens = Number(sumRow?.cache_read_tokens ?? 0);
    const cacheCreationTokens = Number(sumRow?.cache_creation_tokens ?? 0);
    const summary: TokenUsageSummary = {
      requestCount: Number(sumRow?.req_count ?? 0),
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheHitRate: computeCacheHitRate(inputTokens, cacheCreationTokens, cacheReadTokens),
      totalCostUsd: Number(sumRow?.total_cost_usd ?? 0),
      unpricedRequests: Number(sumRow?.unpriced_requests ?? 0),
    };

    // 2. Trend (pre-grouped in 15-min slices so every timezone/DST boundary stays exact while marshaling <2k rows)
    const trendGranularity: "hour" | "day" = range === "today" || range === "24h" ? "hour" : "day";
    const trendRows = db
      .prepare(
        `SELECT
           CAST(timestamp_ms / 900000 AS INTEGER) * 900000 AS timestamp_ms,
           COUNT(*) AS req_count,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_records ${whereSql}
         GROUP BY CAST(timestamp_ms / 900000 AS INTEGER)
         ORDER BY timestamp_ms ASC`,
      )
      .all(...filterParams);

    const trend = this.#buildTrend(range, trendGranularity, startMs, nowMs, trendRows);

    // 3. Heatmap (last 24 weeks = 168 calendar days ending today, respecting agent & model filters)
    const heatmap = this.#buildHeatmap(db, agent, model, nowMs);

    // 4. By Agent
    const byAgent: TokenUsageAgentRow[] = db
      .prepare(
        `SELECT
          agent_kind,
          COUNT(*) AS req_count,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          MAX(priced) AS any_priced,
          COALESCE(SUM(CASE WHEN priced = 0 THEN 1 ELSE 0 END), 0) AS unpriced_requests
        FROM usage_records ${whereSql}
        GROUP BY agent_kind
        ORDER BY (SUM(input_tokens) + SUM(output_tokens) + SUM(cache_read_tokens) + SUM(cache_creation_tokens)) DESC`,
      )
      .all(...filterParams)
      .map((r) => {
        const inp = Number(r.input_tokens ?? 0);
        const out = Number(r.output_tokens ?? 0);
        const cr = Number(r.cache_read_tokens ?? 0);
        const cc = Number(r.cache_creation_tokens ?? 0);
        const reqCount = Number(r.req_count ?? 0);
        return {
          agentKind: String(r.agent_kind),
          requestCount: reqCount,
          totalTokens: inp + out + cr + cc,
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cr,
          cacheCreationTokens: cc,
          cacheHitRate: computeCacheHitRate(inp, cc, cr),
          costUsd: Number(r.cost_usd ?? 0),
          priced: reqCount === 0 || Number(r.any_priced ?? 0) > 0,
          unpricedRequests: Number(r.unpriced_requests ?? 0),
        };
      });

    // 5. By Model
    const byModel: TokenUsageModelRow[] = db
      .prepare(
        `SELECT
          model,
          agent_kind,
          COUNT(*) AS req_count,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          MAX(priced) AS any_priced
        FROM usage_records ${whereSql}
        GROUP BY model, agent_kind
        ORDER BY (SUM(input_tokens) + SUM(output_tokens) + SUM(cache_read_tokens) + SUM(cache_creation_tokens)) DESC
        LIMIT 100`,
      )
      .all(...filterParams)
      .map((r) => {
        const inp = Number(r.input_tokens ?? 0);
        const out = Number(r.output_tokens ?? 0);
        const cr = Number(r.cache_read_tokens ?? 0);
        const cc = Number(r.cache_creation_tokens ?? 0);
        const reqCount = Number(r.req_count ?? 0);
        const costUsd = Number(r.cost_usd ?? 0);
        return {
          model: String(r.model),
          agentKind: String(r.agent_kind),
          requestCount: reqCount,
          totalTokens: inp + out + cr + cc,
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cr,
          cacheCreationTokens: cc,
          cacheHitRate: computeCacheHitRate(inp, cc, cr),
          costUsd,
          avgCostUsd: reqCount > 0 ? costUsd / reqCount : 0,
          priced: Number(r.any_priced ?? 0) > 0,
        };
      });

    // 6. Recent Requests (latest 50)
    const recentRequests: TokenUsageRequestRow[] = db
      .prepare(
        `SELECT
          request_id, timestamp_ms, agent_kind, model,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          cost_usd, priced
        FROM usage_records ${whereSql}
        ORDER BY timestamp_ms DESC
        LIMIT 50`,
      )
      .all(...filterParams)
      .map((r) => {
        const inp = Number(r.input_tokens ?? 0);
        const out = Number(r.output_tokens ?? 0);
        const cr = Number(r.cache_read_tokens ?? 0);
        const cc = Number(r.cache_creation_tokens ?? 0);
        return {
          requestId: String(r.request_id),
          timestampMs: Number(r.timestamp_ms ?? 0),
          agentKind: String(r.agent_kind),
          model: String(r.model),
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cr,
          cacheCreationTokens: cc,
          totalTokens: inp + out + cr + cc,
          costUsd: Number(r.cost_usd ?? 0),
          priced: Number(r.priced ?? 0) > 0,
        };
      });

    return {
      range,
      agent: agent || "all",
      model: model || "all",
      lastSyncedAt: this.#lastSyncedAt,
      syncDurationMs: this.#lastSyncDurationMs,
      filesScanned: this.#lastFilesScanned,
      recordsImported: this.#lastRecordsImported,
      summary,
      availableAgents,
      availableModels,
      trendGranularity,
      trend,
      heatmap,
      byAgent,
      byModel,
      recentRequests,
      supportedAgents: SUPPORTED_USAGE_AGENTS,
      unsupportedAgents: UNSUPPORTED_USAGE_AGENTS,
    };
  }

  #computeRangeStartMs(range: TokenUsageRange, nowMs: number): number {
    if (range === "all") return 0;
    if (range === "today") {
      return startOfLocalDay(nowMs).getTime();
    }
    if (range === "24h") {
      return nowMs - 24 * 3_600_000;
    }
    const dayCount = range === "7d" ? 7 : range === "14d" ? 14 : 30;
    return addLocalDays(startOfLocalDay(nowMs), -(dayCount - 1)).getTime();
  }

  #buildTrend(
    range: TokenUsageRange,
    granularity: "hour" | "day",
    startMs: number,
    nowMs: number,
    rows: Record<string, unknown>[],
  ): TokenUsageTrendPoint[] {
    const map = new Map<string, TokenUsageTrendPoint>();

    // Seed empty buckets using local calendar arithmetic so DST transitions never skip or duplicate days.
    if (granularity === "hour") {
      const startHour = new Date(startMs);
      startHour.setMinutes(0, 0, 0);
      const endHour = new Date(nowMs);
      endHour.setMinutes(0, 0, 0);
      for (let t = startHour.getTime(); t <= endHour.getTime(); t += 3_600_000) {
        const { bucket, label } = formatLocalHourBucket(t);
        if (!map.has(bucket)) {
          map.set(bucket, {
            bucket,
            label,
            totalTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            requestCount: 0,
            costUsd: 0,
          });
        }
      }
    } else if (range !== "all") {
      const days = range === "7d" ? 7 : range === "14d" ? 14 : 30;
      const today = startOfLocalDay(nowMs);
      for (let i = days - 1; i >= 0; i--) {
        const d = addLocalDays(today, -i);
        const bucket = formatLocalDateFromDate(d);
        map.set(bucket, {
          bucket,
          label: bucket.slice(5),
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          requestCount: 0,
          costUsd: 0,
        });
      }
    }

    for (const row of rows) {
      const ts = Number(row.timestamp_ms ?? 0);
      const inp = Number(row.input_tokens ?? 0);
      const out = Number(row.output_tokens ?? 0);
      const cr = Number(row.cache_read_tokens ?? 0);
      const cc = Number(row.cache_creation_tokens ?? 0);
      const cost = Number(row.cost_usd ?? 0);

      let bucket: string;
      let label: string;
      if (granularity === "hour") {
        ({ bucket, label } = formatLocalHourBucket(ts));
      } else {
        bucket = formatLocalDate(ts);
        label = bucket.slice(5);
      }

      let point = map.get(bucket);
      if (!point) {
        point = {
          bucket,
          label,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          requestCount: 0,
          costUsd: 0,
        };
        map.set(bucket, point);
      }
      const rc = Number(row.req_count ?? 1);
      point.inputTokens += inp;
      point.outputTokens += out;
      point.cacheReadTokens += cr;
      point.cacheCreationTokens += cc;
      point.totalTokens += inp + out + cr + cc;
      point.requestCount += rc;
      point.costUsd += cost;
    }

    return Array.from(map.values()).sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  #buildHeatmap(db: SqliteDatabaseLike, agent: string, model: string, nowMs: number): TokenUsageHeatmapCell[] {
    const totalDays = 24 * 7; // 24 weeks = 168 calendar days
    const today = startOfLocalDay(nowMs);
    const startDay = addLocalDays(today, -(totalDays - 1));
    const startDayMs = startDay.getTime();

    const where: string[] = ["timestamp_ms >= ?"];
    const params: unknown[] = [startDayMs];
    if (agent) {
      where.push("agent_kind = ?");
      params.push(agent);
    }
    if (model) {
      where.push("model = ?");
      params.push(model);
    }

    const rows = db
      .prepare(
        `SELECT
           CAST(timestamp_ms / 900000 AS INTEGER) * 900000 AS timestamp_ms,
           COUNT(*) AS req_count,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_records WHERE ${where.join(" AND ")}
         GROUP BY CAST(timestamp_ms / 900000 AS INTEGER)`,
      )
      .all(...params);

    const byDate = new Map<string, { totalTokens: number; requestCount: number; costUsd: number }>();
    for (const row of rows) {
      const date = formatLocalDate(Number(row.timestamp_ms ?? 0));
      const tokens =
        Number(row.input_tokens ?? 0) +
        Number(row.output_tokens ?? 0) +
        Number(row.cache_read_tokens ?? 0) +
        Number(row.cache_creation_tokens ?? 0);
      const cost = Number(row.cost_usd ?? 0);
      const rc = Number(row.req_count ?? 1);
      const cur = byDate.get(date) ?? { totalTokens: 0, requestCount: 0, costUsd: 0 };
      cur.totalTokens += tokens;
      cur.requestCount += rc;
      cur.costUsd += cost;
      byDate.set(date, cur);
    }

    const nonZero = Array.from(byDate.values())
      .map((v) => v.totalTokens)
      .filter((v) => v > 0)
      .sort((a, b) => a - b);

    const q = (p: number) =>
      nonZero.length > 0 ? nonZero[Math.min(nonZero.length - 1, Math.floor((nonZero.length - 1) * p))]! : 0;
    const t1 = q(0.25);
    const t2 = q(0.5);
    const t3 = q(0.75);

    const cells: TokenUsageHeatmapCell[] = [];
    for (let i = 0; i < totalDays; i++) {
      const date = formatLocalDateFromDate(addLocalDays(startDay, i));
      const val = byDate.get(date) ?? { totalTokens: 0, requestCount: 0, costUsd: 0 };
      let level: 0 | 1 | 2 | 3 | 4 = 0;
      if (val.totalTokens > 0) {
        if (val.totalTokens <= t1) level = 1;
        else if (val.totalTokens <= t2) level = 2;
        else if (val.totalTokens <= t3) level = 3;
        else level = 4;
      }
      cells.push({
        date,
        totalTokens: val.totalTokens,
        requestCount: val.requestCount,
        costUsd: val.costUsd,
        level,
      });
    }
    return cells;
  }
}
