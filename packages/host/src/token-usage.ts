import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { openSync, readSync, closeSync, readdirSync, readFileSync, statSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, extname } from "node:path";
import * as zlib from "node:zlib";
import { estimateTokenCost } from "./token-usage-pricing.js";

export const SUPPORTED_USAGE_AGENTS = [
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
  claudeDir?: string;
  codexDir?: string;
  piDir?: string;
  dshDir?: string;
  opencodeDbPath?: string;
  kimiDir?: string;
  agyDir?: string;
}

export interface TokenUsageReadOptions {
  range?: string;
  agent?: string;
  model?: string;
  sync?: boolean;
  forceSync?: boolean;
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

const MAX_SESSION_FILE_BYTES = 128 * 1024 * 1024; // 128 MB safety cap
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

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatLocalHourBucket(ms: number): { bucket: string; label: string } {
  const d = new Date(ms);
  const date = formatLocalDate(ms);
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
      if (entry.name.startsWith(".") && entry.name !== ".dsh") continue;
      collectFilesRecursive(full, predicate, maxDepth - 1, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function readUtf8Slice(filePath: string, startOffset: number, fileSize: number): { text: string; nextOffset: number } {
  if (fileSize <= startOffset) return { text: "", nextOffset: startOffset };
  const length = Math.min(fileSize - startOffset, MAX_SESSION_FILE_BYTES);
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, length, startOffset);
  } finally {
    closeSync(fd);
  }
  const slice = buf.subarray(0, bytesRead);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline >= 0) {
    return {
      text: slice.subarray(0, lastNewline + 1).toString("utf8"),
      nextOffset: startOffset + lastNewline + 1,
    };
  }
  // Single line without trailing newline: parse it if it looks like complete JSON, otherwise keep offset at startOffset
  const candidate = slice.toString("utf8").trim();
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    return { text: candidate, nextOffset: startOffset + bytesRead };
  }
  return { text: "", nextOffset: startOffset };
}

/**
 * Decompresses concatenated independent zstd frames (used by DSH session.v4.jsonl.zstd),
 * tolerating an incomplete trailing frame.
 */
export function decompressConcatenatedZstd(buffer: Buffer): string {
  if (!zstdDecompressSync || buffer.length < 4) return "";
  const offsets: number[] = [];
  let pos = 0;
  while (pos <= buffer.length - 4) {
    const idx = buffer.indexOf(ZSTD_MAGIC, pos);
    if (idx < 0) break;
    offsets.push(idx);
    pos = idx + 4;
  }
  if (offsets.length === 0) return "";
  const chunks: Buffer[] = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]!;
    const end = i + 1 < offsets.length ? offsets[i + 1]! : buffer.length;
    const frame = buffer.subarray(start, end);
    try {
      chunks.push(zstdDecompressSync(frame));
    } catch {
      // Tolerate a partially written trailing frame or false magic occurrence inside payload
      if (i + 1 < offsets.length) {
        // Try merging with next segment if false magic inside frame
        continue;
      }
    }
  }
  return Buffer.concat(chunks).toString("utf8");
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
  };
}

// ---------------------------------------------------------------------------
// Per-Agent Session Log Parsers
// ---------------------------------------------------------------------------

function parseClaudeLines(text: string, filePath: string, fallbackMs: number): ParsedUsageRecord[] {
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
        : `${sha1Hex(filePath)}:${idx}`;
    const model = typeof message.model === "string" ? message.model : "unknown";
    const inputTokens = safeInt(usage.input_tokens);
    const outputTokens = safeInt(usage.output_tokens);
    const cacheReadTokens = safeInt(usage.cache_read_input_tokens);
    const cacheCreationTokens = safeInt(usage.cache_creation_input_tokens);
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
    );
    if (!rec) continue;

    const existing = byMessageId.get(msgId);
    if (
      !existing ||
      (hasStopReason && !existing.hasStopReason) ||
      (hasStopReason === existing.hasStopReason && rec.outputTokens > existing.rec.outputTokens)
    ) {
      byMessageId.set(msgId, { rec, hasStopReason });
    }
  }

  return Array.from(byMessageId.values(), (entry) => entry.rec);
}

function parseCodexFile(text: string, filePath: string, fallbackMs: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  let sessionId = basename(filePath, ".jsonl");
  let currentModel = "unknown";
  let prevTotal: { input: number; cached: number; output: number } | null = null;
  let seq = 0;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      !line.includes('"turn_context"') &&
      !line.includes('"session_meta"') &&
      !line.includes('"token_count"') &&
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
    if (!payload || typeof payload !== "object") continue;

    if (type === "session_meta" && typeof payload.id === "string" && payload.id) {
      sessionId = payload.id;
      continue;
    }
    if (type === "turn_context") {
      if (typeof payload.model === "string" && payload.model.trim()) {
        currentModel = payload.model.trim();
      }
      continue;
    }
    if (type !== "event_msg") continue;

    const payloadType = payload.type;
    const timestampMs = parseTimestampMs(obj.timestamp, fallbackMs);

    if (payloadType === "token_count") {
      const info = payload.info as Record<string, unknown> | undefined;
      if (!info || typeof info !== "object") continue;
      const totalUsage = info.total_token_usage as Record<string, unknown> | undefined;
      const lastUsage = info.last_token_usage as Record<string, unknown> | undefined;

      let deltaInputRaw = 0;
      let deltaCached = 0;
      let deltaOutput = 0;

      if (totalUsage && typeof totalUsage === "object") {
        const curInput = safeInt(totalUsage.input_tokens);
        const curCached = safeInt(totalUsage.cached_input_tokens);
        const curOutput = safeInt(totalUsage.output_tokens);
        if (prevTotal) {
          deltaInputRaw = Math.max(0, curInput - prevTotal.input);
          deltaCached = Math.max(0, curCached - prevTotal.cached);
          deltaOutput = Math.max(0, curOutput - prevTotal.output);
        } else if (lastUsage && typeof lastUsage === "object") {
          deltaInputRaw = safeInt(lastUsage.input_tokens);
          deltaCached = safeInt(lastUsage.cached_input_tokens);
          deltaOutput = safeInt(lastUsage.output_tokens);
        } else {
          deltaInputRaw = curInput;
          deltaCached = curCached;
          deltaOutput = curOutput;
        }
        prevTotal = { input: curInput, cached: curCached, output: curOutput };
      } else if (lastUsage && typeof lastUsage === "object") {
        deltaInputRaw = safeInt(lastUsage.input_tokens);
        deltaCached = safeInt(lastUsage.cached_input_tokens);
        deltaOutput = safeInt(lastUsage.output_tokens);
      } else {
        continue;
      }

      // Codex reports input_tokens inclusive of cached_input_tokens -> normalize to fresh input
      const freshInput = Math.max(0, deltaInputRaw - deltaCached);
      const rec = makeRecord(
        `codex:${fileKey}:${seq}`,
        "codex",
        currentModel,
        sessionId,
        timestampMs,
        freshInput,
        deltaOutput,
        deltaCached,
        0,
      );
      seq++;
      if (rec) records.push(rec);
    } else if (payloadType === "token_usage_record") {
      const usage = payload.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== "object") continue;
      // Only record standalone usage_record when total_token_usage has not been seen yet
      if (prevTotal) continue;
      const inputRaw = safeInt(usage.input_tokens);
      const cached = safeInt(usage.cached_input_tokens);
      const output = safeInt(usage.output_tokens);
      const freshInput = Math.max(0, inputRaw - cached);
      const rec = makeRecord(
        `codex:${fileKey}:ur:${seq}`,
        "codex",
        currentModel,
        sessionId,
        timestampMs,
        freshInput,
        output,
        cached,
        0,
      );
      seq++;
      if (rec) records.push(rec);
    }
  }

  return records;
}

function parsePiLines(text: string, filePath: string, fallbackMs: number, startOffset: number): ParsedUsageRecord[] {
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
      `pi:${fileKey}:${entryId}`,
      "pi",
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

function parseDshText(text: string, filePath: string, fallbackMs: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const sessionId = basename(join(filePath, ".."));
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
    const model = typeof source?.model === "string" ? source.model : "deepseek-chat";
    const msgId =
      typeof message?.id === "string" && message.id
        ? message.id
        : `${data.turn ?? 0}:${data.step ?? idx}`;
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

function parseKimiLines(text: string, filePath: string, fallbackMs: number, startOffset: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const sessionId = basename(join(filePath, "..", ".."));
  const isMain = basename(join(filePath, "..")) === "main" || filePath.includes("/main/wire.jsonl");
  const lines = text.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line || !line.includes('"usage"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    let usage: Record<string, unknown> | undefined;
    let model = "kimi-for-coding";
    let msgId = `${startOffset}:${idx}`;

    if (isMain) {
      if (obj.type !== "agent.message.appended" && obj.type !== "human.agent.message.appended") continue;
      const outerMsg = obj.message as Record<string, unknown> | undefined;
      const innerMsg = outerMsg?.message as Record<string, unknown> | undefined;
      if (innerMsg?.role !== "assistant") continue;
      const meta = outerMsg?.meta as Record<string, unknown> | undefined;
      usage = meta?.usage as Record<string, unknown> | undefined;
      const modelObj = meta?.model as Record<string, unknown> | undefined;
      if (typeof modelObj?.model === "string" && modelObj.model) model = modelObj.model;
      else if (typeof modelObj?.id === "string" && modelObj.id) model = modelObj.id;
      if (typeof meta?.messageId === "string" && meta.messageId) msgId = meta.messageId;
    } else {
      const event = obj.event as Record<string, unknown> | undefined;
      if (obj.type !== "context.append_loop_event" || event?.type !== "step.end") continue;
      usage = event.usage as Record<string, unknown> | undefined;
      if (typeof event.messageId === "string" && event.messageId) msgId = event.messageId;
      if (typeof event.model === "string" && event.model) model = event.model;
    }

    if (!usage || typeof usage !== "object") continue;
    const inputTokens = safeInt(usage.inputOther ?? usage.input_tokens);
    const outputTokens = safeInt(usage.output ?? usage.output_tokens);
    const cacheReadTokens = safeInt(usage.inputCacheRead ?? usage.cache_read_tokens);
    const cacheCreationTokens = safeInt(usage.inputCacheCreation ?? usage.cache_creation_tokens);
    const timestampMs = parseTimestampMs(obj.time ?? obj.timestamp, fallbackMs);

    const rec = makeRecord(
      `kimi:${fileKey}:${msgId}`,
      "kimiCode",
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

function parseAgyLines(text: string, filePath: string, fallbackMs: number, startOffset: number): ParsedUsageRecord[] {
  const records: ParsedUsageRecord[] = [];
  const fileKey = sha1Hex(filePath);
  const sessionId = basename(filePath, extname(filePath));
  const lines = text.split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]?.trim();
    if (!line || !line.includes("tokens")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const usage =
      (obj.usage as Record<string, unknown> | undefined) ??
      ((obj.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined) ??
      obj;
    if (!usage || typeof usage !== "object") continue;

    const inputTokens = safeInt(usage.input_tokens ?? usage.inputTokens);
    const outputTokens = safeInt(usage.output_tokens ?? usage.outputTokens);
    const cacheReadTokens = safeInt(usage.cache_read_tokens ?? usage.cacheReadTokens);
    const cacheCreationTokens = safeInt(usage.cache_creation_tokens ?? usage.cacheCreationTokens);
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) continue;

    const model =
      (typeof obj.model === "string" && obj.model) ||
      (typeof (obj.message as Record<string, unknown> | undefined)?.model === "string"
        ? String((obj.message as Record<string, unknown>).model)
        : "") ||
      "gemini-4-hydrogen";
    const entryId =
      (typeof obj.id === "string" && obj.id) ||
      (typeof obj.request_id === "string" && obj.request_id) ||
      `${startOffset}:${idx}`;
    const timestampMs = parseTimestampMs(obj.timestamp ?? obj.time ?? obj.created_at, fallbackMs);

    const rec = makeRecord(
      `agy:${fileKey}:${entryId}`,
      "agy",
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

function parseOpenCodeDb(dbPath: string): ParsedUsageRecord[] {
  if (!existsSync(dbPath)) return [];
  const records: ParsedUsageRecord[] = [];
  let ocDb: SqliteDatabaseLike | null = null;
  try {
    ocDb = openSqlite(dbPath, true);
    const tables = new Set(
      ocDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name ?? "")),
    );

    const queries: string[] = [];
    if (tables.has("message")) {
      queries.push("SELECT id, session_id, data, time_created FROM message");
    }
    if (tables.has("session_message")) {
      queries.push("SELECT id, session_id, data, time_created FROM session_message");
    }

    for (const sql of queries) {
      let rows: Record<string, unknown>[];
      try {
        rows = ocDb.prepare(sql).all();
      } catch {
        continue;
      }
      for (const row of rows) {
        const rawData = typeof row.data === "string" ? row.data : "";
        if (!rawData || !rawData.includes('"tokens"')) continue;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          continue;
        }
        const role = data.role;
        if (role !== "assistant" && role !== "compaction") continue;
        const tokens = data.tokens as Record<string, unknown> | undefined;
        if (!tokens || typeof tokens !== "object") continue;

        const inputTokens = safeInt(tokens.input);
        const outputTokens = safeInt(tokens.output) + safeInt(tokens.reasoning);
        const cacheObj = tokens.cache as Record<string, unknown> | undefined;
        const cacheReadTokens = safeInt(cacheObj?.read);
        const cacheCreationTokens = safeInt(cacheObj?.write);

        let model = "unknown";
        if (typeof data.modelID === "string" && data.modelID) {
          model = data.modelID;
        } else if (typeof data.model === "string" && data.model) {
          model = data.model;
        } else if (data.model && typeof data.model === "object") {
          const id = (data.model as Record<string, unknown>).id;
          if (typeof id === "string" && id) model = id;
        }

        const timeObj = data.time as Record<string, unknown> | undefined;
        const timestampMs = parseTimestampMs(timeObj?.created ?? row.time_created, Date.now());
        const reportedCost = typeof data.cost === "number" ? data.cost : null;
        const msgId = String(row.id ?? sha1Hex(rawData));
        const sessionId = String(row.session_id ?? "opencode");

        const rec = makeRecord(
          `opencode:${msgId}`,
          "opencode",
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
    }
  } catch {
    return records;
  } finally {
    try {
      ocDb?.close();
    } catch {
      // ignore close errors
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// TokenUsageStore (SQLite + Incremental Sync + Aggregation)
// ---------------------------------------------------------------------------

export class TokenUsageStore {
  readonly #dbPath: string;
  readonly #roots: Required<TokenUsageSourceRoots>;
  #db: SqliteDatabaseLike | null = null;
  #syncInFlight: Promise<UsageSyncResult> | null = null;
  #lastSyncedAt = 0;
  #lastSyncDurationMs = 0;
  #lastFilesScanned = 0;
  #lastRecordsImported = 0;

  constructor(stateDir: string, roots?: TokenUsageSourceRoots) {
    mkdirSync(stateDir, { recursive: true });
    this.#dbPath = join(stateDir, "token-usage.db");
    const home = homedir();
    this.#roots = {
      claudeDir: roots?.claudeDir ?? join(home, ".claude", "projects"),
      codexDir: roots?.codexDir ?? (process.env.CODEX_HOME || join(home, ".codex")),
      piDir:
        roots?.piDir ??
        (process.env.PI_CODING_AGENT_DIR
          ? join(process.env.PI_CODING_AGENT_DIR, "sessions")
          : join(home, ".pi", "agent", "sessions")),
      dshDir: roots?.dshDir ?? join(process.env.DSH_HOME || join(home, ".dsh"), "sessions"),
      opencodeDbPath: roots?.opencodeDbPath ?? join(home, ".local", "share", "opencode", "opencode.db"),
      kimiDir: roots?.kimiDir ?? join(process.env.KIMI_SHARE_DIR || join(home, ".kimi"), "sessions"),
      agyDir: roots?.agyDir ?? join(home, ".gemini", "antigravity"),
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
        priced INTEGER NOT NULL DEFAULT 1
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
    `);
    this.#db = db;
    return db;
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
    if (this.#syncInFlight) return this.#syncInFlight;
    const task = Promise.resolve().then(() => this.#syncInternal(force));
    this.#syncInFlight = task;
    try {
      return await task;
    } finally {
      if (this.#syncInFlight === task) {
        this.#syncInFlight = null;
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

    const upsertRecord = db.prepare(`
      INSERT INTO usage_records (
        request_id, agent_kind, model, session_id, timestamp_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, priced
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        cost_usd = excluded.cost_usd,
        priced = excluded.priced
      WHERE
        usage_records.output_tokens < excluded.output_tokens
        OR usage_records.input_tokens != excluded.input_tokens
        OR usage_records.cache_read_tokens != excluded.cache_read_tokens
        OR usage_records.cache_creation_tokens != excluded.cache_creation_tokens
        OR usage_records.model != excluded.model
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
      byteOffset: number,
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
          );
          if (res.changes > 0) recordsImported++;
        }
        upsertCursor.run(filePath, agentKind, mtimeMs, fileSize, byteOffset, Date.now());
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
        if (!st.isFile() || st.size === 0 || st.size > MAX_SESSION_FILE_BYTES) continue;
        const mtimeMs = Math.floor(st.mtimeMs);
        const fileSize = st.size;
        const prev = cursors.get(filePath);
        if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize) {
          continue;
        }
        filesScanned++;
        const startOffset = !force && prev && fileSize >= prev.byteOffset ? prev.byteOffset : 0;
        try {
          const { text, nextOffset } = readUtf8Slice(filePath, startOffset, fileSize);
          const records = text ? parser(text, filePath, mtimeMs, startOffset) : [];
          commitRecords(filePath, agentKind, mtimeMs, fileSize, nextOffset, records);
        } catch {
          // Skip unreadable individual file
        }
      }
    };

    // 1. Claude Code (~/.claude/projects/**/*.jsonl)
    const claudeFiles = collectFilesRecursive(this.#roots.claudeDir, (_p, name) => name.endsWith(".jsonl"), 4);
    scanAppendOnlyJsonl("claude", claudeFiles, (text, fp, fallback) => parseClaudeLines(text, fp, fallback));

    // 2. Codex (~/.codex/sessions & archived_sessions *.jsonl) - full file scan when modified for cumulative delta accuracy
    const codexFiles = [
      ...collectFilesRecursive(join(this.#roots.codexDir, "sessions"), (_p, name) => name.endsWith(".jsonl"), 5),
      ...collectFilesRecursive(join(this.#roots.codexDir, "archived_sessions"), (_p, name) => name.endsWith(".jsonl"), 5),
    ];
    for (const filePath of codexFiles) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_SESSION_FILE_BYTES) continue;
      const mtimeMs = Math.floor(st.mtimeMs);
      const fileSize = st.size;
      const prev = cursors.get(filePath);
      if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize) continue;
      filesScanned++;
      try {
        const text = readFileSync(filePath, "utf8");
        const records = parseCodexFile(text, filePath, mtimeMs);
        commitRecords(filePath, "codex", mtimeMs, fileSize, fileSize, records);
      } catch {
        // ignore
      }
    }

    // 3. Pi (~/.pi/agent/sessions/**/*.jsonl)
    const piFiles = collectFilesRecursive(this.#roots.piDir, (_p, name) => name.endsWith(".jsonl"), 4);
    scanAppendOnlyJsonl("pi", piFiles, parsePiLines);

    // 4. DeepSeek Harness ($DSH_HOME/sessions/*/*/session.v4.jsonl[.zstd])
    const dshFiles = collectFilesRecursive(
      this.#roots.dshDir,
      (_p, name) => name === "session.v4.jsonl" || name === "session.v4.jsonl.zstd",
      4,
    );
    for (const filePath of dshFiles) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > MAX_SESSION_FILE_BYTES) continue;
      const mtimeMs = Math.floor(st.mtimeMs);
      const fileSize = st.size;
      const prev = cursors.get(filePath);
      if (!force && prev && prev.mtimeMs === mtimeMs && prev.fileSize === fileSize) continue;
      filesScanned++;
      try {
        const text = filePath.endsWith(".zstd")
          ? decompressConcatenatedZstd(readFileSync(filePath))
          : readFileSync(filePath, "utf8");
        const records = text ? parseDshText(text, filePath, mtimeMs) : [];
        commitRecords(filePath, "dsh", mtimeMs, fileSize, fileSize, records);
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
          const records = parseOpenCodeDb(this.#roots.opencodeDbPath);
          commitRecords(this.#roots.opencodeDbPath, "opencode", effectiveMtime, effectiveSize, effectiveSize, records);
        }
      } catch {
        // ignore
      }
    }

    // 6. Kimi Code (~/.kimi/sessions/*/*/*/wire.jsonl)
    const kimiFiles = collectFilesRecursive(this.#roots.kimiDir, (_p, name) => name === "wire.jsonl", 5);
    scanAppendOnlyJsonl("kimiCode", kimiFiles, parseKimiLines);

    // 7. Antigravity (~/.gemini/antigravity/**/*.jsonl)
    const agyFiles = collectFilesRecursive(this.#roots.agyDir, (_p, name) => name.endsWith(".jsonl"), 5);
    scanAppendOnlyJsonl("agy", agyFiles, parseAgyLines);

    const syncedAt = Date.now();
    const durationMs = syncedAt - startedAt;
    this.#lastSyncedAt = syncedAt;
    this.#lastSyncDurationMs = durationMs;
    this.#lastFilesScanned = filesScanned;
    this.#lastRecordsImported = recordsImported;

    return { filesScanned, recordsImported, durationMs, syncedAt };
  }

  async readSnapshot(options: TokenUsageReadOptions = {}): Promise<TokenUsageSnapshot> {
    if (options.forceSync || options.sync || this.#lastSyncedAt === 0) {
      await this.sync(Boolean(options.forceSync));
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

    // 2. Trend
    const trendGranularity: "hour" | "day" = range === "today" || range === "24h" ? "hour" : "day";
    const trendRows = db
      .prepare(
        `SELECT timestamp_ms, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd
         FROM usage_records ${whereSql} ORDER BY timestamp_ms ASC`,
      )
      .all(...filterParams);

    const trend = this.#buildTrend(range, trendGranularity, startMs, nowMs, trendRows);

    // 3. Heatmap (last 24 weeks = 168 days ending today, respecting agent & model filters)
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
          COALESCE(SUM(cost_usd), 0) AS cost_usd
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
        return {
          agentKind: String(r.agent_kind),
          requestCount: Number(r.req_count ?? 0),
          totalTokens: inp + out + cr + cc,
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cr,
          cacheCreationTokens: cc,
          cacheHitRate: computeCacheHitRate(inp, cc, cr),
          costUsd: Number(r.cost_usd ?? 0),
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
      const d = new Date(nowMs);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    const hoursMap: Record<Exclude<TokenUsageRange, "today" | "all">, number> = {
      "24h": 24,
      "7d": 7 * 24,
      "14d": 14 * 24,
      "30d": 30 * 24,
    };
    return nowMs - hoursMap[range] * 3_600_000;
  }

  #buildTrend(
    range: TokenUsageRange,
    granularity: "hour" | "day",
    startMs: number,
    nowMs: number,
    rows: Record<string, unknown>[],
  ): TokenUsageTrendPoint[] {
    const map = new Map<string, TokenUsageTrendPoint>();

    // Seed empty buckets so charts have continuous axes
    if (granularity === "hour") {
      const startHour = new Date(startMs);
      startHour.setMinutes(0, 0, 0);
      const endHour = new Date(nowMs);
      endHour.setMinutes(0, 0, 0);
      for (let t = startHour.getTime(); t <= endHour.getTime(); t += 3_600_000) {
        const { bucket, label } = formatLocalHourBucket(t);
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
    } else if (range !== "all") {
      const days = range === "7d" ? 7 : range === "14d" ? 14 : 30;
      const today = new Date(nowMs);
      today.setHours(0, 0, 0, 0);
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(today.getTime() - i * 86_400_000);
        const bucket = formatLocalDate(d.getTime());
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
      point.inputTokens += inp;
      point.outputTokens += out;
      point.cacheReadTokens += cr;
      point.cacheCreationTokens += cc;
      point.totalTokens += inp + out + cr + cc;
      point.requestCount += 1;
      point.costUsd += cost;
    }

    return Array.from(map.values()).sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  #buildHeatmap(db: SqliteDatabaseLike, agent: string, model: string, nowMs: number): TokenUsageHeatmapCell[] {
    const totalDays = 24 * 7; // 24 weeks = 168 days
    const today = new Date(nowMs);
    today.setHours(0, 0, 0, 0);
    const startDayMs = today.getTime() - (totalDays - 1) * 86_400_000;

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
        `SELECT timestamp_ms, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd
         FROM usage_records WHERE ${where.join(" AND ")}`,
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
      const cur = byDate.get(date) ?? { totalTokens: 0, requestCount: 0, costUsd: 0 };
      cur.totalTokens += tokens;
      cur.requestCount += 1;
      cur.costUsd += cost;
      byDate.set(date, cur);
    }

    const nonZero = Array.from(byDate.values())
      .map((v) => v.totalTokens)
      .filter((v) => v > 0)
      .sort((a, b) => a - b);

    const q = (p: number) => (nonZero.length > 0 ? nonZero[Math.min(nonZero.length - 1, Math.floor((nonZero.length - 1) * p))]! : 0);
    const t1 = q(0.25);
    const t2 = q(0.5);
    const t3 = q(0.75);

    const cells: TokenUsageHeatmapCell[] = [];
    for (let i = 0; i < totalDays; i++) {
      const date = formatLocalDate(startDayMs + i * 86_400_000);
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
