import { createHash, randomUUID } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  WIRE_ENTRY_LIMIT_BYTES,
  createToolSummary,
  toolSummaryText,
  type AgentKey,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeContextUsage,
  type RuntimeModelInfo,
  type ToolContentLocator,
  type ToolSummary,
  type ToolSummaryText,
} from "@orbis/protocol";
import { AGY_DESKTOP_KIND } from "./agy-desktop-catalog.js";
import { OversizedJsonObjectScanner } from "./jsonl-oversized-scanner.js";

const DEFAULT_AGY_CONTEXT_WINDOW = 1_048_576;
// Persisted RemoteSessionEntry records use WIRE_ENTRY_LIMIT_BYTES (24 KiB), not the 8 KiB live-delta budget.
// Keeping each text segment <= 18 KiB raw UTF-8 and <= 22 KiB JSON-encoded leaves headroom for entry metadata
// so normal multi-thousand-character replies never split mid-sentence across multiple cards.
const SEGMENT_MAX_BYTES = 18 * 1024;
const SEGMENT_JSON_OVERHEAD_BYTES = 2 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const ON_DEMAND_READ_CHUNK_BYTES = 64 * 1024;
const MAX_PENDING_LINE_BYTES = 64 * 1024 * 1024;
const ANCHOR_WINDOW_BYTES = 8 * 1024;
const MIN_FALLBACK_BUFFER_BYTES = ANCHOR_WINDOW_BYTES;
const OVERSIZED_STEP_STRING_KEYS = ["type", "status"] as const;
const OVERSIZED_STEP_NUMBER_KEYS = ["step_index", "stepIndex"] as const;

const encoder = new TextEncoder();
const sharedReadBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
let sharedReadBufferBusy = false;

export type AgyLineTrailingDelimiter = "none" | "lf" | "crlf";

export interface AgyCommittedLineSpan {
  readonly transcriptPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly trailingDelimiter: AgyLineTrailingDelimiter;
  readonly lineSha256: string;
}

export class AgyTranscriptStaleSpanError extends Error {
  constructor(message = "agy_transcript_span_stale") {
    super(message);
    this.name = "AgyTranscriptStaleSpanError";
  }
}

export interface AgyDesktopToolRecord {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly order: number;
  readonly phase: ToolSummary["phase"];
  readonly isError?: boolean | undefined;
  readonly stepIndex?: number | undefined;
  readonly callIndex?: number | undefined;
  readonly outputStepIndex?: number | undefined;
  readonly transcriptEpoch?: string | undefined;
  readonly argumentsRevision?: number | undefined;
  readonly outputRevision?: number | undefined;
  readonly argumentsSpan?: AgyCommittedLineSpan | undefined;
  readonly outputSpan?: AgyCommittedLineSpan | undefined;
  readonly hasArguments?: boolean | undefined;
  readonly hasOutput?: boolean | undefined;
  readonly outputOversized?: boolean | undefined;
  readonly argumentsJson?: string | undefined;
  readonly outputText?: string | undefined;
  readonly errorText?: string | undefined;
  readonly summary: ToolSummary;
}

export interface AgyDesktopProjectedTranscript {
  readonly entries: RemoteSessionEntry[];
  /**
   * Unsettled trailing tool calls / in-progress planner output kept in `live.messages`
   * until their paired `GENERIC` result step arrives (or the turn settles), so canonical
   * entries remain strictly append-only and never churn `sourceEpoch`.
   */
  readonly liveMessages: ChatMessage[];
  readonly tools: Map<string, AgyDesktopToolRecord>;
  readonly model?: RuntimeModelInfo | undefined;
  readonly contextUsage?: RuntimeContextUsage | undefined;
  readonly title?: string | undefined;
  readonly maxStepIndex: number;
  readonly lastStepType?: string | undefined;
  readonly lastStepStatus?: string | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Materializes a standalone V8 string so substring slices never pin multi-MB JSONL parent buffers. */
function detachString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

function clipDetached(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return detachString(value);
  const prev = value.charCodeAt(maxUnits - 1);
  const end = prev >= 0xd800 && prev <= 0xdbff ? Math.max(0, maxUnits - 1) : maxUnits;
  return detachString(value.slice(0, end));
}

function parseStepTimestamp(value: unknown, fallbackMs: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function parseExplicitStepIndex(parsed: Record<string, unknown>): number | undefined {
  if (typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index) && parsed.step_index >= 0) {
    return Math.floor(parsed.step_index);
  }
  if (typeof parsed.stepIndex === "number" && Number.isFinite(parsed.stepIndex) && parsed.stepIndex >= 0) {
    return Math.floor(parsed.stepIndex);
  }
  return undefined;
}

/**
 * Unwraps Antigravity's `<USER_REQUEST>...</USER_REQUEST>` envelope while discarding
 * ambient `<ADDITIONAL_METADATA>` / `<SYSTEM_MESSAGE>` blocks so user bubbles match
 * what the user actually typed in Desktop or on mobile.
 */
export function extractAgyUserRequestText(rawContent: string): string | undefined {
  if (!rawContent) return undefined;
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/iu.exec(rawContent);
  if (match) {
    const inner = (match[1] ?? "").trim();
    return inner ? detachString(inner) : undefined;
  }
  const stripped = rawContent
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/giu, "")
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/giu, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/giu, "")
    .trim();
  return stripped ? detachString(stripped) : undefined;
}

export function normalizeUserMatchText(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

function isInsideOpenCodeFence(text: string): boolean {
  let open = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/u.test(line)) open = !open;
  }
  return open;
}

function chooseCleanBreakIndex(window: string, minBreak: number): number | undefined {
  const safeMin = Math.max(1, minBreak);
  // 1. Prefer paragraph breaks (\n\n) outside fenced code blocks.
  let pos = window.length;
  while (pos > safeMin) {
    const idx = window.lastIndexOf("\n\n", pos - 1);
    if (idx < safeMin) break;
    const cut = idx + 2;
    if (!isInsideOpenCodeFence(window.slice(0, cut))) return cut;
    pos = idx;
  }
  // 2. Prefer single line breaks (\n) outside fenced code blocks, then any line break.
  let anyLineBreak: number | undefined;
  pos = window.length;
  while (pos > safeMin) {
    const idx = window.lastIndexOf("\n", pos - 1);
    if (idx < safeMin) break;
    const cut = idx + 1;
    if (anyLineBreak === undefined) anyLineBreak = cut;
    if (!isInsideOpenCodeFence(window.slice(0, cut))) return cut;
    pos = idx;
  }
  if (anyLineBreak !== undefined) return anyLineBreak;

  // 3. Fall back to sentence boundaries (skipping inside unclosed markdown link brackets).
  for (let i = window.length - 1; i >= safeMin; i--) {
    const ch = window[i]!;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "." || ch === "!" || ch === "?") {
      const cut = i + 1;
      const prefix = window.slice(0, cut);
      const lastOpenBracket = prefix.lastIndexOf("[");
      const lastCloseParen = prefix.lastIndexOf(")");
      if (lastOpenBracket > lastCloseParen) continue;
      return cut;
    }
  }
  return undefined;
}

export function splitUtf8Segments(text: string, maxBytes = SEGMENT_MAX_BYTES): string[] {
  if (!text) return [];
  const effectiveMaxBytes = Math.max(64, maxBytes);
  const maxJsonBytes =
    maxBytes === SEGMENT_MAX_BYTES
      ? Math.max(effectiveMaxBytes, WIRE_ENTRY_LIMIT_BYTES - SEGMENT_JSON_OVERHEAD_BYTES)
      : Number.POSITIVE_INFINITY;
  if (
    Buffer.byteLength(text, "utf8") <= effectiveMaxBytes &&
    Buffer.byteLength(JSON.stringify(text), "utf8") <= maxJsonBytes
  ) {
    return [detachString(text)];
  }
  const segments: string[] = [];
  const scratch = new Uint8Array(effectiveMaxBytes);
  let remaining = text;
  while (remaining.length > 0) {
    if (
      Buffer.byteLength(remaining, "utf8") <= effectiveMaxBytes &&
      Buffer.byteLength(JSON.stringify(remaining), "utf8") <= maxJsonBytes
    ) {
      segments.push(detachString(remaining));
      break;
    }
    const { read } = encoder.encodeInto(remaining, scratch);
    let maxTake = Math.max(1, read);
    // Avoid splitting a UTF-16 surrogate pair if encodeInto landed mid-pair (defensive).
    if (maxTake < remaining.length) {
      const lastCode = remaining.charCodeAt(maxTake - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && maxTake > 1) maxTake -= 1;
    }
    // Shrink maxTake when heavy JSON escaping pushes serialized payload past WIRE_ENTRY_LIMIT_BYTES.
    if (
      Number.isFinite(maxJsonBytes) &&
      Buffer.byteLength(JSON.stringify(remaining.slice(0, maxTake)), "utf8") > maxJsonBytes
    ) {
      let lo = 1;
      let hi = maxTake;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (Buffer.byteLength(JSON.stringify(remaining.slice(0, mid)), "utf8") <= maxJsonBytes) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      maxTake = Math.max(1, lo);
      if (maxTake < remaining.length) {
        const lastCode = remaining.charCodeAt(maxTake - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff && maxTake > 1) maxTake -= 1;
      }
    }
    const cleanBreak = maxTake < remaining.length
      ? chooseCleanBreakIndex(remaining.slice(0, maxTake), Math.floor(maxTake * 0.5))
      : undefined;
    const take = cleanBreak ?? maxTake;
    segments.push(detachString(remaining.slice(0, take)));
    remaining = remaining.slice(take);
  }
  return segments;
}

function clipToolIdentityName(rawName: unknown): string {
  const fallback = "tool";
  if (typeof rawName !== "string") return fallback;
  const trimmed = rawName.trim();
  if (!trimmed) return fallback;
  let bytes = 0;
  let chars = 0;
  let end = 0;
  for (const ch of trimmed) {
    const b = Buffer.byteLength(ch, "utf8");
    if (chars + ch.length > 160 || bytes + b > 240) break;
    chars += ch.length;
    bytes += b;
    end += ch.length;
  }
  const clipped = trimmed.slice(0, end).trim();
  return clipped ? detachString(clipped) : fallback;
}

const TOOL_SUMMARY_INPUT_KEYS = [
  "command",
  "CommandLine",
  "path",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "file_path",
  "DirectoryPath",
  "SearchPath",
  "query",
  "Query",
  "Pattern",
  "url",
] as const;

function summarizeToolInput(toolName: string, rawArgs: unknown): ToolSummaryText | undefined {
  if (!isObject(rawArgs)) return undefined;
  for (const key of TOOL_SUMMARY_INPUT_KEYS) {
    const val = rawArgs[key];
    if (typeof val === "string" && val.trim()) {
      return toolSummaryText(val.trim());
    }
  }
  if (toolName === "ask_question" && Array.isArray(rawArgs.questions) && isObject(rawArgs.questions[0])) {
    const q = rawArgs.questions[0].question;
    if (typeof q === "string" && q.trim()) return toolSummaryText(q.trim());
  }
  if (toolName === "invoke_subagent") {
    const role = rawArgs.Role ?? rawArgs.role ?? rawArgs.Task ?? rawArgs.description;
    if (typeof role === "string" && role.trim()) return toolSummaryText(role.trim());
  }
  return undefined;
}

function formatModelDisplayName(rawModel: string): RuntimeModelInfo {
  const trimmed = clipDetached(rawModel.trim(), 256);
  const placeholder = /^MODEL_PLACEHOLDER_([A-Z0-9_]+)$/iu.exec(trimmed);
  if (placeholder) {
    return {
      provider: "Antigravity",
      id: trimmed,
      name: detachString(`Antigravity (${placeholder[1]})`),
    };
  }
  return { provider: "Antigravity", id: trimmed, name: trimmed };
}

function unwrapPossiblyQuotedArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeToolArgs(rawArgs: unknown): unknown {
  if (!isObject(rawArgs)) return rawArgs;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    out[k] = unwrapPossiblyQuotedArgValue(v);
  }
  return out;
}

export function resolveAgyTranscriptPath(options: {
  antigravityDataDir: string;
  nativeId?: string | undefined;
  explicitTranscriptPath?: string | undefined;
}): string | undefined {
  if (options.explicitTranscriptPath && existsSync(options.explicitTranscriptPath)) {
    return options.explicitTranscriptPath;
  }
  if (!options.nativeId) return undefined;
  const logsDir = join(options.antigravityDataDir, "brain", options.nativeId, ".system_generated", "logs");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) return fullPath;
  const compactPath = join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) return compactPath;
  return undefined;
}

async function statTranscriptCandidate(options: {
  antigravityDataDir: string;
  nativeId?: string | undefined;
  explicitTranscriptPath?: string | undefined;
}): Promise<{ path: string; info: Stats } | undefined> {
  const candidates: string[] = [];
  if (options.explicitTranscriptPath) candidates.push(options.explicitTranscriptPath);
  if (options.nativeId) {
    const logsDir = join(options.antigravityDataDir, "brain", options.nativeId, ".system_generated", "logs");
    candidates.push(join(logsDir, "transcript_full.jsonl"), join(logsDir, "transcript.jsonl"));
  }
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(error => {
      if (isMissingFileError(error)) return undefined;
      throw error;
    });
    if (info && info.isFile()) {
      return { path: candidate, info };
    }
  }
  return undefined;
}

export interface ReconcileUserMessageHook {
  /**
   * Optional callback allowing `AgyDesktopRuntime` to match a newly observed
   * transcript `USER_INPUT` step back to an optimistic mobile `user_message`
   * (`messageId` / `clientMessageId`) so mobile bubbles reconcile without flicker.
   */
  (stepIndex: number, cleanText: string): { messageId: string; clientMessageId?: string | undefined } | undefined;
}

interface CompactToolCall {
  readonly callIndex: number;
  readonly rawNativeCallId: string;
  readonly toolName: string;
  readonly hasArguments: boolean;
  readonly inputSummary?: ToolSummaryText | undefined;
  readonly argumentsJson?: string | undefined;
}

interface CompactTranscriptStep {
  readonly stepIndex: number;
  readonly revision: number;
  readonly type: string;
  readonly status: string;
  readonly createdAtMs: number;
  readonly oversizedSkipped?: boolean | undefined;
  readonly span?: AgyCommittedLineSpan | undefined;
  readonly cleanUserText?: string | undefined;
  readonly model?: RuntimeModelInfo | undefined;
  readonly usedTokens?: number | undefined;
  readonly thinkingText?: string | undefined;
  readonly contentText?: string | undefined;
  readonly toolCalls?: readonly CompactToolCall[] | undefined;
  readonly genericIsError?: boolean | undefined;
  readonly genericHasOutput?: boolean | undefined;
  readonly genericResultSummary?: ToolSummaryText | undefined;
  readonly genericErrorSummary?: ToolSummaryText | undefined;
  readonly genericOutputText?: string | undefined;
  readonly genericErrorText?: string | undefined;
}

/**
 * Shared JSONL record framing normalizer across live projection, on-demand Span hydration,
 * and RFC 8259 oversized scanning: strips an optional file-level UTF-8 BOM (`U+FEFF` at byte
 * offset 0 only) and outer RFC 8259 whitespace (`0x20`, `0x09`, `0x0D`, `0x0A`) without ever
 * altering `U+FEFF` inside JSON string values or accepting non-JSON Unicode whitespace.
 */
function stripJsonlRecordFraming(rawText: string, allowLeadingBom: boolean): string {
  const withoutBom = allowLeadingBom && rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let start = 0;
  let end = withoutBom.length;
  while (start < end) {
    const c = withoutBom.charCodeAt(start);
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) start++;
    else break;
  }
  while (end > start) {
    const c = withoutBom.charCodeAt(end - 1);
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) end--;
    else break;
  }
  return start === 0 && end === withoutBom.length ? withoutBom : withoutBom.slice(start, end);
}

function parseCompactStepLine(
  rawLine: string,
  fallbackIndex: number,
  revision: number,
  retainToolBodies: boolean,
  lineSource?: {
    transcriptPath: string;
    dev: number;
    ino: number;
    byteOffset: number;
    rawCleanBytes: Buffer;
    trailingDelimiter: AgyLineTrailingDelimiter;
  },
  allowLeadingBom = lineSource ? lineSource.byteOffset === 0 : false,
): { step?: CompactTranscriptStep; nextFallbackIndex: number } {
  const line = stripJsonlRecordFraming(rawLine, allowLeadingBom);
  if (!line) return { nextFallbackIndex: fallbackIndex };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { nextFallbackIndex: fallbackIndex };
  }
  if (!isObject(parsed)) return { nextFallbackIndex: fallbackIndex };

  const explicitIndex = parseExplicitStepIndex(parsed);
  const stepIndex = explicitIndex ?? fallbackIndex;
  const nextFallbackIndex = Math.max(fallbackIndex + 1, stepIndex + 1);
  const type = typeof parsed.type === "string" ? detachString(parsed.type) : "";
  const status = typeof parsed.status === "string" ? detachString(parsed.status) : "DONE";
  const createdAtMs = parseStepTimestamp(
    parsed.created_at ?? parsed.createdAt ?? parsed.timestamp ?? parsed.time,
    0,
  );

  if (type === "USER_INPUT") {
    const rawContent = typeof parsed.content === "string" ? parsed.content : "";
    const cleanUserText = extractAgyUserRequestText(rawContent);
    return {
      step: {
        stepIndex,
        revision,
        type,
        status,
        createdAtMs,
        ...(cleanUserText ? { cleanUserText } : {}),
      },
      nextFallbackIndex,
    };
  }

  if (type === "PLANNER_RESPONSE") {
    const model = typeof parsed.model === "string" && parsed.model.trim()
      ? formatModelDisplayName(parsed.model)
      : undefined;
    const inputTokens = typeof parsed.input_tokens === "number" && Number.isFinite(parsed.input_tokens)
      ? Math.max(0, Math.floor(parsed.input_tokens))
      : 0;
    const cacheReadTokens = typeof parsed.cache_read_tokens === "number" && Number.isFinite(parsed.cache_read_tokens)
      ? Math.max(0, Math.floor(parsed.cache_read_tokens))
      : 0;
    const outputTokens = typeof parsed.output_tokens === "number" && Number.isFinite(parsed.output_tokens)
      ? Math.max(0, Math.floor(parsed.output_tokens))
      : 0;
    const usedTokens = inputTokens + cacheReadTokens + outputTokens;
    const thinkingText = typeof parsed.thinking === "string" && parsed.thinking.trim()
      ? detachString(parsed.thinking.trim())
      : undefined;
    const contentText = typeof parsed.content === "string" && parsed.content.trim()
      ? detachString(parsed.content.trim())
      : undefined;

    const rawCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
    const toolCalls: CompactToolCall[] = [];
    for (let callIdx = 0; callIdx < rawCalls.length; callIdx++) {
      const rawCall = isObject(rawCalls[callIdx]) ? (rawCalls[callIdx] as Record<string, unknown>) : {};
      const toolName = clipToolIdentityName(rawCall.name);
      const rawNativeCallId = typeof rawCall.id === "string" && rawCall.id.trim()
        ? clipDetached(rawCall.id.trim(), 256)
        : `step-${stepIndex}-call-${callIdx}`;
      const normalizedArgs = normalizeToolArgs(rawCall.args);
      const argumentsJson = retainToolBodies && normalizedArgs !== undefined
        ? detachString(JSON.stringify(normalizedArgs, null, 2))
        : undefined;
      const hasArguments = retainToolBodies
        ? argumentsJson !== undefined
        : normalizedArgs !== undefined;
      const inputSummary = summarizeToolInput(toolName, normalizedArgs);
      toolCalls.push({
        callIndex: callIdx,
        rawNativeCallId,
        toolName,
        hasArguments,
        ...(inputSummary ? { inputSummary } : {}),
        ...(argumentsJson !== undefined ? { argumentsJson } : {}),
      });
    }

    return {
      step: {
        stepIndex,
        revision,
        type,
        status,
        createdAtMs,
      ...(toolCalls.length > 0 && lineSource
        ? {
            span: {
              transcriptPath: lineSource.transcriptPath,
              dev: lineSource.dev,
              ino: lineSource.ino,
              byteOffset: lineSource.byteOffset,
              byteLength: lineSource.rawCleanBytes.length,
              trailingDelimiter: lineSource.trailingDelimiter,
              lineSha256: createHash("sha256").update(lineSource.rawCleanBytes).digest("hex"),
            },
          }
        : {}),
        ...(model ? { model } : {}),
        ...(usedTokens > 0 ? { usedTokens } : {}),
        ...(thinkingText ? { thinkingText } : {}),
        ...(contentText ? { contentText } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      },
      nextFallbackIndex,
    };
  }

  if (type === "GENERIC") {
    const rawOutput = typeof parsed.content === "string" ? parsed.content : undefined;
    const rawError = parsed.error !== undefined
      ? (typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error))
      : undefined;
    const genericIsError = status === "ERROR" || Boolean(rawError);
    const outputBody = rawOutput || rawError;
    const genericHasOutput = outputBody !== undefined && outputBody.length > 0;
    const genericResultSummary = rawOutput && !genericIsError
      ? toolSummaryText(rawOutput)
      : undefined;
    const genericErrorSummary = rawError
      ? toolSummaryText(rawError)
      : undefined;
    return {
      step: {
        stepIndex,
        revision,
        type,
        status,
        createdAtMs,
        genericIsError,
        genericHasOutput,
        ...(genericHasOutput && lineSource
          ? {
              span: {
                transcriptPath: lineSource.transcriptPath,
                dev: lineSource.dev,
                ino: lineSource.ino,
                byteOffset: lineSource.byteOffset,
                byteLength: lineSource.rawCleanBytes.length,
                trailingDelimiter: lineSource.trailingDelimiter,
                lineSha256: createHash("sha256").update(lineSource.rawCleanBytes).digest("hex"),
              },
            }
          : {}),
        ...(genericResultSummary ? { genericResultSummary } : {}),
        ...(genericErrorSummary ? { genericErrorSummary } : {}),
        ...(retainToolBodies && outputBody !== undefined ? { genericOutputText: detachString(outputBody) } : {}),
        ...(retainToolBodies && rawError !== undefined ? { genericErrorText: detachString(rawError) } : {}),
      },
      nextFallbackIndex,
    };
  }

  return {
    step: { stepIndex, revision, type, status, createdAtMs },
    nextFallbackIndex,
  };
}

function projectCompactSteps(options: {
  stepMap: ReadonlyMap<number, CompactTranscriptStep>;
  sessionId: string;
  hostId: string;
  toolContentReadable: boolean;
  transcriptEpoch?: string | undefined;
  holdPendingTools?: boolean | undefined;
  reconcileUserMessage?: ReconcileUserMessageHook | undefined;
}): AgyDesktopProjectedTranscript {
  const ordered = [...options.stepMap.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  const agent: AgentKey = {
    hostId: options.hostId,
    agentKind: AGY_DESKTOP_KIND,
    sessionId: options.sessionId,
  };

  // Pair each PLANNER_RESPONSE tool_call sequentially with following GENERIC steps up to the next non-GENERIC boundary.
  const pairedGenericByCallKey = new Map<string, CompactTranscriptStep>();
  for (let i = 0; i < ordered.length; i++) {
    const step = ordered[i]!;
    if (step.type !== "PLANNER_RESPONSE") continue;
    const calls = step.toolCalls ?? [];
    if (calls.length === 0) continue;
    let callIdx = 0;
    for (let j = i + 1; j < ordered.length && callIdx < calls.length; j++) {
      const next = ordered[j]!;
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT") break;
      if (next.type !== "GENERIC") continue;
      pairedGenericByCallKey.set(`${step.stepIndex}:${callIdx}`, next);
      callIdx++;
    }
  }

  const entries: RemoteSessionEntry[] = [];
  const liveMessages: ChatMessage[] = [];
  const tools = new Map<string, AgyDesktopToolRecord>();
  let latestModel: RuntimeModelInfo | undefined;
  let latestContextUsage: RuntimeContextUsage | undefined;
  let derivedTitle: string | undefined;
  let toolOrder = 0;

  let lastBoundaryStepPos = -1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const t = ordered[i]!.type;
    if (t === "PLANNER_RESPONSE" || t === "USER_INPUT") {
      lastBoundaryStepPos = i;
      break;
    }
  }

  const pushEntry = (entryId: string, message: ChatMessage) => {
    entries.push({
      entryId,
      parentId: entries.at(-1)?.entryId ?? null,
      type: "message",
      timestamp: new Date(message.timestamp || 0).toISOString(),
      data: { message },
    });
  };

  for (let stepPos = 0; stepPos < ordered.length; stepPos++) {
    const step = ordered[stepPos]!;
    const ts = step.createdAtMs;

    if (step.type === "USER_INPUT") {
      const cleanText = step.cleanUserText;
      if (!cleanText) continue;
      if (!derivedTitle) {
        derivedTitle = clipDetached(cleanText.replace(/\s+/gu, " ").trim(), 120);
      }
      const matched = options.reconcileUserMessage?.(step.stepIndex, cleanText);
      const segments = splitUtf8Segments(cleanText);
      segments.forEach((seg, segIdx) => {
        const entryId = segIdx === 0
          ? `agy-desktop-entry:s${step.stepIndex}:u`
          : `agy-desktop-entry:s${step.stepIndex}:u:${segIdx}`;
        const messageId = segIdx === 0 && matched
          ? matched.messageId
          : `agy-desktop-msg:s${step.stepIndex}:u:${segIdx}`;
        const message: ChatMessage = {
          messageId,
          ...(segIdx === 0 && matched?.clientMessageId ? { clientMessageId: matched.clientMessageId } : {}),
          role: "user",
          content: [{ type: "text", text: seg }],
          timestamp: ts,
        };
        pushEntry(entryId, message);
      });
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const isTrailingActiveStep = options.holdPendingTools === true && stepPos === lastBoundaryStepPos;
      const stepInProgress = isTrailingActiveStep && step.status === "RUNNING";
      let hasPendingTool = stepInProgress;

      if (step.model) {
        latestModel = step.model;
      }
      if (step.usedTokens && step.usedTokens > 0) {
        const windowSize = Math.max(DEFAULT_AGY_CONTEXT_WINDOW, step.usedTokens);
        latestContextUsage = {
          tokens: step.usedTokens,
          contextWindow: windowSize,
          percent: Math.min(100, Number(((step.usedTokens * 100) / windowSize).toFixed(2))),
        };
      }

      if (step.thinkingText) {
        const segments = splitUtf8Segments(step.thinkingText);
        segments.forEach((seg, segIdx) => {
          const entryId = `agy-desktop-entry:s${step.stepIndex}:th:${segIdx}`;
          const messageId = `agy-desktop-msg:s${step.stepIndex}:th:${segIdx}`;
          const message: ChatMessage = {
            messageId,
            role: "assistant",
            content: [{ type: "thinking", text: seg }],
            timestamp: ts,
          };
          if (stepInProgress) liveMessages.push(message);
          else pushEntry(entryId, message);
        });
      }

      const calls = step.toolCalls ?? [];
      for (const call of calls) {
        const callIdx = call.callIndex;
        const toolCallId = `agy-desktop-tool:${createHash("sha256")
          .update(JSON.stringify([options.sessionId, step.stepIndex, callIdx, call.rawNativeCallId]))
          .digest("hex")
          .slice(0, 32)}`;

        const genericResult = pairedGenericByCallKey.get(`${step.stepIndex}:${callIdx}`);
        const deferToLive = stepInProgress || (isTrailingActiveStep && genericResult === undefined);
        if (deferToLive) hasPendingTool = true;

        const phase: ToolSummary["phase"] = !genericResult
          ? "running"
          : genericResult.status === "RUNNING"
            ? "running"
            : genericResult.status === "CANCELLED"
              ? "cancelled"
              : "finished";

        const isError = genericResult ? Boolean(genericResult.genericIsError) : undefined;
        const outputOversized = genericResult?.oversizedSkipped === true;
        const hasOutput = Boolean(genericResult?.genericHasOutput) && !outputOversized;
        const entryId = `agy-desktop-entry:s${step.stepIndex}:tc:${callIdx}`;
        const capability = options.toolContentReadable ? "range" : "none";
        const availability = options.toolContentReadable ? "readable" : "temporarily-unavailable";

        const contents: ToolSummary["contents"] = [];
        if (call.hasArguments) {
          contents.push({
            part: "arguments",
            format: "json",
            availability,
            readCapability: capability,
          });
        }
        if (outputOversized) {
          contents.push({
            part: "output",
            format: "text",
            availability: "unrecoverable",
            readCapability: "none",
          });
        } else if (hasOutput) {
          contents.push({
            part: "output",
            format: "text",
            availability,
            readCapability: capability,
          });
        }

        const currentOrder = toolOrder++;
        const summary = createToolSummary({
          tool: { agent, toolCallId },
          toolName: call.toolName,
          phase,
          order: currentOrder,
          ...(deferToLive ? {} : { entryId }),
          messageId: toolCallId,
          ...(isError !== undefined ? { isError } : {}),
          ...(call.inputSummary ? { inputSummary: call.inputSummary } : {}),
          ...(genericResult?.genericResultSummary ? { resultSummary: genericResult.genericResultSummary } : {}),
          ...(genericResult?.genericErrorSummary ? { errorSummary: genericResult.genericErrorSummary } : {}),
          contents,
        });

        tools.set(toolCallId, {
          toolCallId,
          toolName: call.toolName,
          order: currentOrder,
          phase,
          ...(isError !== undefined ? { isError } : {}),
          stepIndex: step.stepIndex,
          callIndex: callIdx,
          ...(genericResult ? { outputStepIndex: genericResult.stepIndex } : {}),
          ...(options.transcriptEpoch ? { transcriptEpoch: options.transcriptEpoch } : {}),
          argumentsRevision: step.revision,
          ...(genericResult ? { outputRevision: genericResult.revision } : {}),
          ...(step.span ? { argumentsSpan: step.span } : {}),
          ...(genericResult?.span && !outputOversized ? { outputSpan: genericResult.span } : {}),
          hasArguments: call.hasArguments,
          hasOutput,
          ...(outputOversized ? { outputOversized: true } : {}),
          ...(call.argumentsJson !== undefined ? { argumentsJson: call.argumentsJson } : {}),
          ...(genericResult?.genericOutputText !== undefined ? { outputText: genericResult.genericOutputText } : {}),
          ...(genericResult?.genericErrorText !== undefined ? { errorText: genericResult.genericErrorText } : {}),
          summary,
        });

        const message: ChatMessage = {
          messageId: toolCallId,
          role: "tool",
          toolCallId,
          toolName: call.toolName,
          ...(isError !== undefined ? { isError } : {}),
          content: [],
          toolSummary: summary,
          timestamp: genericResult?.createdAtMs || ts,
        };
        if (deferToLive) liveMessages.push(message);
        else pushEntry(entryId, message);
      }

      if (step.contentText) {
        const segments = splitUtf8Segments(step.contentText);
        segments.forEach((seg, segIdx) => {
          const entryId = `agy-desktop-entry:s${step.stepIndex}:a:${segIdx}`;
          const messageId = `agy-desktop-msg:s${step.stepIndex}:a:${segIdx}`;
          const message: ChatMessage = {
            messageId,
            role: "assistant",
            content: [{ type: "text", text: seg }],
            timestamp: ts,
          };
          if (hasPendingTool) liveMessages.push(message);
          else pushEntry(entryId, message);
        });
      }
    }
  }

  const last = ordered.at(-1);
  return {
    entries,
    liveMessages,
    tools,
    ...(latestModel ? { model: latestModel } : {}),
    ...(latestContextUsage ? { contextUsage: latestContextUsage } : {}),
    ...(derivedTitle ? { title: derivedTitle } : {}),
    maxStepIndex: last?.stepIndex ?? -1,
    ...(last ? { lastStepType: last.type, lastStepStatus: last.status } : {}),
  };
}

export function projectAgyDesktopTranscriptText(options: {
  text: string;
  sessionId: string;
  hostId: string;
  toolContentReadable: boolean;
  retainToolBodies?: boolean | undefined;
  holdPendingTools?: boolean | undefined;
  reconcileUserMessage?: ReconcileUserMessageHook | undefined;
}): AgyDesktopProjectedTranscript {
  const retainToolBodies = options.retainToolBodies ?? options.toolContentReadable;
  const stepMap = new Map<number, CompactTranscriptStep>();
  let fallbackIndex = 0;
  let revision = 0;

  const lines = options.text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    const parsed = parseCompactStepLine(rawLine, fallbackIndex, ++revision, retainToolBodies, undefined, idx === 0);
    fallbackIndex = parsed.nextFallbackIndex;
    if (parsed.step) {
      stepMap.set(parsed.step.stepIndex, parsed.step);
    }
  }

  return projectCompactSteps({
    stepMap,
    sessionId: options.sessionId,
    hostId: options.hostId,
    toolContentReadable: options.toolContentReadable,
    holdPendingTools: options.holdPendingTools,
    reconcileUserMessage: options.reconcileUserMessage,
  });
}

function makeAgyOversizedScanner(allowLeadingBom: boolean): OversizedJsonObjectScanner {
  return new OversizedJsonObjectScanner({
    stringKeys: OVERSIZED_STEP_STRING_KEYS,
    numberKeys: OVERSIZED_STEP_NUMBER_KEYS,
    allowLeadingBom,
  });
}

/**
 * Raw-byte framed, fixed-chunk (`256 KiB`) JSONL reader for active Antigravity Desktop sessions (ADR-0104).
 * Enforces `64 MiB` per-line byte budgets before string allocation, verifies $O(1)$ head/tail boundary anchors
 * (`<= 16 KiB` total) on incremental appends so active turns read only newly appended tail bytes $O(\Delta)$,
 * preserves structural tombstones only for valid closed oversized JSON objects so positional `GENERIC` pairing
 * never shifts, and records `(byteOffset, byteLength, trailingDelimiter, lineSha256)` spans for $O(1)$ on-demand
 * tool reads (self-healing via `markPrefixDirty()` if any span hash mismatches).
 */
export class AgyDesktopTranscriptReader {
  #path: string | undefined;
  #dev: number | undefined;
  #inode: number | undefined;
  #mtimeMs = -1;
  #ctimeMs = -1;
  #offset = 0;
  #lineStartOffset = 0;
  #headAnchor: Buffer = Buffer.alloc(0);
  #tailAnchor: Buffer = Buffer.alloc(0);
  #prefixDirty = false;
  #pendingChunks: Buffer[] = [];
  #pendingBytes = 0;
  #discardingOversizedLine = false;
  #lineScanner: OversizedJsonObjectScanner | undefined;
  #fallbackIndex = 0;
  #revision = 0;
  #transcriptEpoch = randomUUID();
  readonly #stepMap = new Map<number, CompactTranscriptStep>();
  readonly #maxPendingLineBytes: number;
  #cachedProjection: AgyDesktopProjectedTranscript | undefined;
  #lastHoldPendingTools: boolean | undefined;
  #lastToolContentReadable: boolean | undefined;
  #lastUnmatchedOptimisticCount = -1;

  constructor(maxPendingLineBytes = MAX_PENDING_LINE_BYTES) {
    this.#maxPendingLineBytes = Math.max(4096, maxPendingLineBytes);
  }

  get path(): string | undefined {
    return this.#path;
  }

  /** True when trailing bytes without a terminating `\n` remain buffered on disk. */
  get hasPendingTail(): boolean {
    return this.#pendingBytes > 0 || this.#discardingOversizedLine;
  }

  /** Forces the next `readAndProject` call to re-baseline from byte 0 if an on-demand read observed a mutated span. */
  markPrefixDirty(): void {
    this.#prefixDirty = true;
  }

  #reset(nextPath?: string, dev?: number, ino?: number): void {
    this.#path = nextPath;
    this.#dev = dev;
    this.#inode = ino;
    this.#mtimeMs = -1;
    this.#ctimeMs = -1;
    this.#offset = 0;
    this.#lineStartOffset = 0;
    this.#headAnchor = Buffer.alloc(0);
    this.#tailAnchor = Buffer.alloc(0);
    this.#prefixDirty = false;
    this.#pendingChunks = [];
    this.#pendingBytes = 0;
    this.#discardingOversizedLine = false;
    this.#lineScanner = undefined;
    this.#fallbackIndex = 0;
    this.#revision = 0;
    this.#transcriptEpoch = randomUUID();
    this.#stepMap.clear();
    this.#cachedProjection = undefined;
  }

  #commitRawLine(
    rawLineBuf: Buffer,
    lineStartOffset: number,
    retainToolBodies: boolean,
    hasTerminatingLf: boolean,
  ): void {
    const hadCr = rawLineBuf.length > 0 && rawLineBuf[rawLineBuf.length - 1] === 0x0d;
    const cleanBuf = hadCr ? rawLineBuf.subarray(0, rawLineBuf.length - 1) : rawLineBuf;
    if (cleanBuf.length === 0) return;
    const rawText = cleanBuf.toString("utf8");
    if (!stripJsonlRecordFraming(rawText, lineStartOffset === 0)) return;
    const trailingDelimiter: AgyLineTrailingDelimiter = !hasTerminatingLf
      ? "none"
      : hadCr
        ? "crlf"
        : "lf";
    const lineSource = this.#path !== undefined && this.#dev !== undefined && this.#inode !== undefined
      ? {
          transcriptPath: this.#path,
          dev: this.#dev,
          ino: this.#inode,
          byteOffset: lineStartOffset,
          rawCleanBytes: cleanBuf,
          trailingDelimiter,
        }
      : undefined;
    const parsed = parseCompactStepLine(
      rawText,
      this.#fallbackIndex,
      ++this.#revision,
      retainToolBodies,
      lineSource,
    );
    this.#fallbackIndex = parsed.nextFallbackIndex;
    if (parsed.step) {
      this.#stepMap.set(parsed.step.stepIndex, parsed.step);
    }
  }

  #commitOversizedLine(scanner: OversizedJsonObjectScanner | undefined): void {
    const scanned = scanner?.finish();
    if (!scanned?.validObject) return;
    const explicitIndex = scanned.numbers.get("step_index") ?? scanned.numbers.get("stepIndex");
    const stepIndex = explicitIndex ?? this.#fallbackIndex;
    this.#fallbackIndex = Math.max(this.#fallbackIndex + 1, stepIndex + 1);
    const rawType = scanned.strings.get("type");
    const rawStatus = scanned.strings.get("status");
    const type = rawType && rawType.length > 0 ? rawType : "OVERSIZED_STEP";
    const status = rawStatus && rawStatus.length > 0 ? rawStatus : "DONE";
    const isGeneric = type === "GENERIC";
    this.#stepMap.set(stepIndex, {
      stepIndex,
      revision: ++this.#revision,
      type,
      status,
      createdAtMs: 0,
      oversizedSkipped: true,
      ...(isGeneric
        ? {
            genericHasOutput: true,
            genericIsError: status === "ERROR",
          }
        : {}),
    });
  }

  #ingestRawChunk(slice: Buffer, chunkFileOffset: number, retainToolBodies: boolean): void {
    let cursor = 0;
    while (cursor < slice.length) {
      const nl = slice.indexOf(0x0a, cursor);
      const segEnd = nl >= 0 ? nl : slice.length;
      const seg = slice.subarray(cursor, segEnd);
      const segLen = seg.length;

      if (this.#discardingOversizedLine) {
        if (segLen > 0) this.#lineScanner?.push(seg);
      } else if (this.#pendingBytes + segLen > this.#maxPendingLineBytes) {
        this.#lineScanner ??= makeAgyOversizedScanner(this.#lineStartOffset === 0);
        if (segLen > 0) this.#lineScanner.push(seg);
        this.#pendingChunks = [];
        this.#pendingBytes = 0;
        this.#discardingOversizedLine = true;
      } else if (nl >= 0) {
        const totalBytes = this.#pendingBytes + segLen;
        const lineBuf = this.#pendingChunks.length === 0
          ? seg
          : Buffer.concat([...this.#pendingChunks, seg], totalBytes);
        const lineStart = this.#lineStartOffset;
        this.#pendingChunks = [];
        this.#pendingBytes = 0;
        this.#lineScanner = undefined;
        this.#lineStartOffset = chunkFileOffset + nl + 1;
        this.#commitRawLine(lineBuf, lineStart, retainToolBodies, true);
        cursor = nl + 1;
        continue;
      } else if (segLen > 0) {
        this.#lineScanner ??= makeAgyOversizedScanner(this.#lineStartOffset === 0);
        this.#lineScanner.push(seg);
        this.#pendingChunks.push(Buffer.from(seg));
        this.#pendingBytes += segLen;
      }

      if (nl >= 0) {
        const scanner = this.#lineScanner;
        this.#discardingOversizedLine = false;
        this.#lineScanner = undefined;
        this.#pendingChunks = [];
        this.#pendingBytes = 0;
        this.#lineStartOffset = chunkFileOffset + nl + 1;
        this.#commitOversizedLine(scanner);
        cursor = nl + 1;
      } else {
        cursor = slice.length;
      }
    }
  }

  #recordAnchorChunk(slice: Buffer): void {
    if (this.#headAnchor.length < ANCHOR_WINDOW_BYTES) {
      const take = Math.min(ANCHOR_WINDOW_BYTES - this.#headAnchor.length, slice.length);
      this.#headAnchor = this.#headAnchor.length === 0
        ? Buffer.from(slice.subarray(0, take))
        : Buffer.concat([this.#headAnchor, slice.subarray(0, take)], this.#headAnchor.length + take);
    }
    if (slice.length >= ANCHOR_WINDOW_BYTES) {
      this.#tailAnchor = Buffer.from(slice.subarray(slice.length - ANCHOR_WINDOW_BYTES));
    } else if (this.#tailAnchor.length + slice.length <= ANCHOR_WINDOW_BYTES) {
      this.#tailAnchor = this.#tailAnchor.length === 0
        ? Buffer.from(slice)
        : Buffer.concat([this.#tailAnchor, slice], this.#tailAnchor.length + slice.length);
    } else {
      const keepPrev = ANCHOR_WINDOW_BYTES - slice.length;
      this.#tailAnchor = Buffer.concat(
        [this.#tailAnchor.subarray(this.#tailAnchor.length - keepPrev), slice],
        ANCHOR_WINDOW_BYTES,
      );
    }
  }

  async #verifyCommittedAnchors(handle: FileHandle, scratch: Buffer): Promise<boolean> {
    if (this.#prefixDirty) return false;
    if (this.#offset === 0) return true;
    const readExact = async (fileOffset: number, length: number): Promise<boolean> => {
      let got = 0;
      while (got < length) {
        const { bytesRead } = await handle.read(scratch, got, length - got, fileOffset + got);
        if (bytesRead <= 0) return false;
        got += bytesRead;
      }
      return true;
    };
    if (this.#headAnchor.length > 0) {
      if (!(await readExact(0, this.#headAnchor.length))) return false;
      if (!scratch.subarray(0, this.#headAnchor.length).equals(this.#headAnchor)) return false;
    }
    if (this.#offset > this.#headAnchor.length && this.#tailAnchor.length > 0) {
      const tailOffset = this.#offset - this.#tailAnchor.length;
      if (!(await readExact(tailOffset, this.#tailAnchor.length))) return false;
      if (!scratch.subarray(0, this.#tailAnchor.length).equals(this.#tailAnchor)) return false;
    }
    return true;
  }

  async readAndProject(options: {
    antigravityDataDir: string;
    nativeId?: string | undefined;
    sessionId: string;
    hostId: string;
    toolContentReadable: boolean;
    retainToolBodies?: boolean | undefined;
    flushTrailingOnEof?: boolean | undefined;
    unmatchedOptimisticCount?: number | undefined;
    holdPendingTools?: boolean | undefined;
    explicitTranscriptPath?: string | undefined;
    reconcileUserMessage?: ReconcileUserMessageHook | undefined;
  }): Promise<{ projection: AgyDesktopProjectedTranscript; changed: boolean }> {
    const retainToolBodies = options.retainToolBodies ?? false;
    const holdPendingTools = options.holdPendingTools === true;
    const unmatchedCount = options.unmatchedOptimisticCount ?? 0;

    const emptyResult = (): { projection: AgyDesktopProjectedTranscript; changed: boolean } => {
      const hadState = this.#path !== undefined || this.#stepMap.size > 0 || this.#cachedProjection === undefined;
      if (this.#path !== undefined || this.#stepMap.size > 0) {
        this.#reset();
      }
      if (!hadState && this.#cachedProjection) {
        return { projection: this.#cachedProjection, changed: false };
      }
      const empty: AgyDesktopProjectedTranscript = {
        entries: [],
        liveMessages: [],
        tools: new Map(),
        maxStepIndex: -1,
      };
      this.#cachedProjection = empty;
      this.#lastHoldPendingTools = holdPendingTools;
      this.#lastToolContentReadable = options.toolContentReadable;
      this.#lastUnmatchedOptimisticCount = unmatchedCount;
      return { projection: empty, changed: true };
    };

    const located = await statTranscriptCandidate({
      antigravityDataDir: options.antigravityDataDir,
      nativeId: options.nativeId,
      explicitTranscriptPath: options.explicitTranscriptPath,
    });
    if (!located) {
      return emptyResult();
    }
    const { path: resolvedPath, info } = located;

    let diskChanged = false;
    let stateMutated = false;
    let committed = false;
    try {
      if (
        resolvedPath !== this.#path ||
        this.#inode === undefined ||
        info.ino !== this.#inode ||
        info.dev !== this.#dev ||
        info.size < this.#offset ||
        this.#prefixDirty
      ) {
        stateMutated = true;
        this.#reset(resolvedPath, info.dev, info.ino);
        diskChanged = true;
      }

      const needsDiskSync =
        diskChanged ||
        info.size !== this.#offset ||
        info.mtimeMs !== this.#mtimeMs ||
        info.ctimeMs !== this.#ctimeMs;

      if (needsDiskSync) {
        const handle = await open(resolvedPath, "r").catch(error => {
          if (isMissingFileError(error)) return undefined;
          throw error;
        });
        if (!handle) {
          const res = emptyResult();
          committed = true;
          return res;
        }
        const useShared = !sharedReadBufferBusy;
        if (useShared) sharedReadBufferBusy = true;
        const buffer = useShared
          ? sharedReadBuffer
          : Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(MIN_FALLBACK_BUFFER_BYTES, info.size)));
        try {
          if (this.#offset > 0) {
            const prefixIntact = await this.#verifyCommittedAnchors(handle, buffer);
            if (!prefixIntact) {
              stateMutated = true;
              this.#reset(resolvedPath, info.dev, info.ino);
              diskChanged = true;
            }
          }
          while (this.#offset < info.size) {
            const chunkStart = this.#offset;
            const toRead = Math.min(buffer.length, info.size - chunkStart);
            const { bytesRead } = await handle.read(buffer, 0, toRead, chunkStart);
            if (bytesRead <= 0) break;
            const slice = buffer.subarray(0, bytesRead);
            stateMutated = true;
            this.#offset += bytesRead;
            this.#recordAnchorChunk(slice);
            this.#ingestRawChunk(slice, chunkStart, retainToolBodies);
            diskChanged = true;
          }
          if (options.flushTrailingOnEof) {
            if (this.#discardingOversizedLine) {
              stateMutated = true;
              const scanner = this.#lineScanner;
              this.#discardingOversizedLine = false;
              this.#lineScanner = undefined;
              this.#pendingChunks = [];
              this.#pendingBytes = 0;
              this.#lineStartOffset = this.#offset;
              this.#commitOversizedLine(scanner);
              diskChanged = true;
            } else if (this.#pendingBytes > 0) {
              stateMutated = true;
              const trailingBuf = Buffer.concat(this.#pendingChunks, this.#pendingBytes);
              const lineStart = this.#lineStartOffset;
              this.#pendingChunks = [];
              this.#pendingBytes = 0;
              this.#lineScanner = undefined;
              this.#lineStartOffset = this.#offset;
              this.#commitRawLine(trailingBuf, lineStart, retainToolBodies, false);
              diskChanged = true;
            }
          }
        } finally {
          if (useShared) sharedReadBufferBusy = false;
          await handle.close();
        }
      }

      const projectionInputsChanged =
        diskChanged ||
        this.#cachedProjection === undefined ||
        holdPendingTools !== this.#lastHoldPendingTools ||
        options.toolContentReadable !== this.#lastToolContentReadable ||
        unmatchedCount !== this.#lastUnmatchedOptimisticCount;

      if (!projectionInputsChanged && this.#cachedProjection) {
        if (needsDiskSync) {
          this.#mtimeMs = info.mtimeMs;
          this.#ctimeMs = info.ctimeMs;
        }
        committed = true;
        return { projection: this.#cachedProjection, changed: false };
      }

      const projection = projectCompactSteps({
        stepMap: this.#stepMap,
        sessionId: options.sessionId,
        hostId: options.hostId,
        toolContentReadable: options.toolContentReadable,
        transcriptEpoch: this.#transcriptEpoch,
        holdPendingTools,
        reconcileUserMessage: options.reconcileUserMessage,
      });
      this.#cachedProjection = projection;
      this.#lastHoldPendingTools = holdPendingTools;
      this.#lastToolContentReadable = options.toolContentReadable;
      this.#lastUnmatchedOptimisticCount = unmatchedCount;
      this.#mtimeMs = info.mtimeMs;
      this.#ctimeMs = info.ctimeMs;
      committed = true;
      return { projection, changed: true };
    } finally {
      if (stateMutated && !committed) {
        this.#prefixDirty = true;
        this.#mtimeMs = -1;
        this.#ctimeMs = -1;
      }
    }
  }
}

export async function readAndProjectAgyDesktopTranscript(options: {
  antigravityDataDir: string;
  nativeId: string;
  sessionId: string;
  hostId: string;
  toolContentReadable: boolean;
  retainToolBodies?: boolean | undefined;
  holdPendingTools?: boolean | undefined;
  explicitTranscriptPath?: string | undefined;
  reconcileUserMessage?: ReconcileUserMessageHook | undefined;
}): Promise<AgyDesktopProjectedTranscript> {
  const reader = new AgyDesktopTranscriptReader();
  const { projection } = await reader.readAndProject({
    ...options,
    retainToolBodies: options.retainToolBodies ?? options.toolContentReadable,
    flushTrailingOnEof: true,
  });
  return projection;
}

export function agyDesktopToolPartContent(
  record: AgyDesktopToolRecord,
  locator: ToolContentLocator,
): { format: "json" | "text"; body: string } | undefined {
  if (locator.part === "arguments" && record.argumentsJson !== undefined) {
    return { format: "json", body: record.argumentsJson };
  }
  if ((locator.part === "output" || locator.part === "result") && record.outputText !== undefined) {
    return { format: "text", body: record.outputText };
  }
  return undefined;
}

export function agyDesktopToolPartRevisionToken(
  record: AgyDesktopToolRecord,
  locator: ToolContentLocator,
): string | undefined {
  const epoch = record.transcriptEpoch ?? "static";
  if (locator.part === "arguments") {
    if (record.hasArguments === false || record.stepIndex === undefined || record.callIndex === undefined) {
      return undefined;
    }
    return `disk:args:${epoch}:${record.stepIndex}:${record.callIndex}:${record.argumentsRevision ?? 0}:${record.argumentsSpan?.lineSha256 ?? "nospan"}`;
  }
  if (locator.part === "output" || locator.part === "result") {
    if (record.hasOutput === false || record.outputStepIndex === undefined) {
      return undefined;
    }
    return `disk:out:${epoch}:${record.outputStepIndex}:${record.outputRevision ?? 0}:${record.outputSpan?.lineSha256 ?? "nospan"}`;
  }
  return undefined;
}

function extractToolPartFromParsedRow(
  matchedRow: Record<string, unknown>,
  isArgs: boolean,
  callIndex: number | undefined,
): { format: "json" | "text"; body: string } | undefined {
  if (isArgs) {
    if (callIndex === undefined) return undefined;
    const rawCalls = Array.isArray(matchedRow.tool_calls) ? matchedRow.tool_calls : [];
    const targetCall = rawCalls[callIndex];
    if (!isObject(targetCall)) return undefined;
    const normalizedArgs = normalizeToolArgs(targetCall.args);
    if (normalizedArgs === undefined) return undefined;
    return { format: "json", body: detachString(JSON.stringify(normalizedArgs, null, 2)) };
  }
  const rawOutput = typeof matchedRow.content === "string" ? matchedRow.content : undefined;
  const rawError = matchedRow.error !== undefined
    ? (typeof matchedRow.error === "string" ? matchedRow.error : JSON.stringify(matchedRow.error))
    : undefined;
  const outputBody = rawOutput || rawError;
  if (outputBody === undefined || outputBody.length === 0) return undefined;
  return { format: "text", body: detachString(outputBody) };
}

/**
 * Reads a committed tool part directly from its indexed `(byteOffset, byteLength, lineSha256)` disk span
 * (`ADR-0045` / `ADR-0104`), independent of total transcript file size and cryptographically verified
 * against in-place mutations (`AgyTranscriptStaleSpanError`).
 */
export async function readAgyDesktopToolPartFromTranscript(options: {
  antigravityDataDir: string;
  nativeId?: string | undefined;
  explicitTranscriptPath?: string | undefined;
  record: AgyDesktopToolRecord;
  locator: ToolContentLocator;
  signal?: AbortSignal | undefined;
  maxLineBytes?: number | undefined;
}): Promise<{ format: "json" | "text"; body: string } | undefined> {
  const isArgs = options.locator.part === "arguments";
  const isOutput = options.locator.part === "output" || options.locator.part === "result";
  if (!isArgs && !isOutput) return undefined;
  if (isOutput && options.record.outputOversized) return undefined;

  if (options.signal?.aborted) return undefined;
  const maxLineBytes = options.maxLineBytes ?? MAX_PENDING_LINE_BYTES;
  const span = isArgs ? options.record.argumentsSpan : options.record.outputSpan;
  if (!span) return undefined;
  if (span.byteLength <= 0 || span.byteLength > maxLineBytes) return undefined;

  const expectedDelimLen =
    span.trailingDelimiter === "crlf" ? 2 : span.trailingDelimiter === "lf" ? 1 : 0;
  const minRequiredFileSize = span.byteOffset + span.byteLength + expectedDelimLen;

  const handle = await open(span.transcriptPath, "r").catch(error => {
    if (isMissingFileError(error)) return undefined;
    throw error;
  });
  if (!handle) {
    throw new AgyTranscriptStaleSpanError("transcript_missing");
  }

  let rawLineBuf: Buffer;
  try {
    if (options.signal?.aborted) return undefined;
    const st = await handle.stat();
    if (!st.isFile() || st.dev !== span.dev || st.ino !== span.ino || st.size < minRequiredFileSize) {
      throw new AgyTranscriptStaleSpanError("transcript_identity_or_size_changed");
    }
    if (span.byteOffset > 0) {
      const prevByte = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(prevByte, 0, 1, span.byteOffset - 1);
      if (bytesRead !== 1 || prevByte[0] !== 0x0a) {
        throw new AgyTranscriptStaleSpanError("transcript_span_boundary_invalid");
      }
    }
    rawLineBuf = Buffer.allocUnsafe(span.byteLength);
    let readOffset = 0;
    while (readOffset < span.byteLength) {
      if (options.signal?.aborted) return undefined;
      const chunkLen = Math.min(ON_DEMAND_READ_CHUNK_BYTES, span.byteLength - readOffset);
      const { bytesRead } = await handle.read(rawLineBuf, readOffset, chunkLen, span.byteOffset + readOffset);
      if (bytesRead <= 0) {
        throw new AgyTranscriptStaleSpanError("transcript_short_read");
      }
      readOffset += bytesRead;
    }
    const spanEnd = span.byteOffset + span.byteLength;
    if (expectedDelimLen > 0 || st.size > spanEnd) {
      const tailDelim = Buffer.allocUnsafe(Math.min(2, st.size - spanEnd));
      const { bytesRead } = await handle.read(tailDelim, 0, tailDelim.length, spanEnd);
      if (span.trailingDelimiter === "crlf") {
        if (bytesRead < 2 || tailDelim[0] !== 0x0d || tailDelim[1] !== 0x0a) {
          throw new AgyTranscriptStaleSpanError("transcript_span_trailing_delimiter_invalid");
        }
      } else if (span.trailingDelimiter === "lf") {
        if (bytesRead < 1 || tailDelim[0] !== 0x0a) {
          throw new AgyTranscriptStaleSpanError("transcript_span_trailing_delimiter_invalid");
        }
      } else {
        const validLf = bytesRead >= 1 && tailDelim[0] === 0x0a;
        const validCrlf = bytesRead >= 2 && tailDelim[0] === 0x0d && tailDelim[1] === 0x0a;
        if (!validLf && !validCrlf) {
          throw new AgyTranscriptStaleSpanError("transcript_span_trailing_delimiter_invalid");
        }
      }
    }
  } finally {
    await handle.close();
  }

  if (options.signal?.aborted) return undefined;
  const actualSha256 = createHash("sha256").update(rawLineBuf).digest("hex");
  if (actualSha256 !== span.lineSha256) {
    throw new AgyTranscriptStaleSpanError("transcript_span_hash_mismatch");
  }
  if (options.signal?.aborted) return undefined;

  let parsed: unknown;
  try {
    const rawText = rawLineBuf.toString("utf8");
    const framed = stripJsonlRecordFraming(rawText, span.byteOffset === 0);
    if (!framed) return undefined;
    parsed = JSON.parse(framed);
  } catch {
    return undefined;
  }
  if (!isObject(parsed)) return undefined;
  return extractToolPartFromParsedRow(parsed, isArgs, options.record.callIndex);
}

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
