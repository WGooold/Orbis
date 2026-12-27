import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WIRE_ENTRY_LIMIT_BYTES,
  createToolSummary,
  type AgentKey,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeContextUsage,
  type RuntimeModelInfo,
  type ToolContentLocator,
  type ToolSummary,
} from "@orbis/protocol";
import { AGY_DESKTOP_KIND } from "./agy-desktop-catalog.js";

const DEFAULT_AGY_CONTEXT_WINDOW = 1_048_576;
// Persisted RemoteSessionEntry records use WIRE_ENTRY_LIMIT_BYTES (24 KiB), not the 8 KiB live-delta budget.
// Keeping each text segment <= 18 KiB raw UTF-8 and <= 22 KiB JSON-encoded leaves headroom for entry metadata
// so normal multi-thousand-character replies never split mid-sentence across multiple cards.
const SEGMENT_MAX_BYTES = 18 * 1024;
const SEGMENT_JSON_OVERHEAD_BYTES = 2 * 1024;
const encoder = new TextEncoder();

export interface AgyDesktopToolRecord {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly order: number;
  readonly phase: ToolSummary["phase"];
  readonly isError?: boolean | undefined;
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
    return inner || undefined;
  }
  const stripped = rawContent
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/giu, "")
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/giu, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/giu, "")
    .trim();
  return stripped || undefined;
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
    return [text];
  }
  const segments: string[] = [];
  const scratch = new Uint8Array(effectiveMaxBytes);
  let remaining = text;
  while (remaining.length > 0) {
    if (
      Buffer.byteLength(remaining, "utf8") <= effectiveMaxBytes &&
      Buffer.byteLength(JSON.stringify(remaining), "utf8") <= maxJsonBytes
    ) {
      segments.push(remaining);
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
    if (Number.isFinite(maxJsonBytes) && Buffer.byteLength(JSON.stringify(remaining.slice(0, maxTake)), "utf8") > maxJsonBytes) {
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
    segments.push(remaining.slice(0, take));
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
  return trimmed.slice(0, end).trim() || fallback;
}

function summarizeToolInput(toolName: string, rawArgs: unknown): string | undefined {
  if (!isObject(rawArgs)) return undefined;
  for (const key of ["command", "CommandLine", "path", "AbsolutePath", "TargetFile", "file_path", "DirectoryPath", "SearchPath", "query", "Query", "Pattern", "url"]) {
    const val = rawArgs[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().slice(0, 512);
    }
  }
  if (toolName === "ask_question" && Array.isArray(rawArgs.questions) && isObject(rawArgs.questions[0])) {
    const q = rawArgs.questions[0].question;
    if (typeof q === "string" && q.trim()) return q.trim().slice(0, 512);
  }
  if (toolName === "invoke_subagent") {
    const role = rawArgs.Role ?? rawArgs.role ?? rawArgs.Task ?? rawArgs.description;
    if (typeof role === "string" && role.trim()) return role.trim().slice(0, 512);
  }
  return undefined;
}

function formatModelDisplayName(rawModel: string): RuntimeModelInfo {
  const trimmed = rawModel.trim().slice(0, 256);
  const placeholder = /^MODEL_PLACEHOLDER_([A-Z0-9_]+)$/iu.exec(trimmed);
  if (placeholder) {
    return {
      provider: "Antigravity",
      id: trimmed,
      name: `Antigravity (${placeholder[1]})`,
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
  nativeId: string;
  explicitTranscriptPath?: string | undefined;
}): string | undefined {
  if (options.explicitTranscriptPath && existsSync(options.explicitTranscriptPath)) {
    return options.explicitTranscriptPath;
  }
  const logsDir = join(options.antigravityDataDir, "brain", options.nativeId, ".system_generated", "logs");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) return fullPath;
  const compactPath = join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) return compactPath;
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

interface ParsedTranscriptStep {
  readonly stepIndex: number;
  readonly source: string;
  readonly type: string;
  readonly status: string;
  readonly createdAtMs: number;
  readonly raw: Record<string, unknown>;
}

export function projectAgyDesktopTranscriptText(options: {
  text: string;
  sessionId: string;
  hostId: string;
  toolContentReadable: boolean;
  holdPendingTools?: boolean | undefined;
  reconcileUserMessage?: ReconcileUserMessageHook | undefined;
}): AgyDesktopProjectedTranscript {
  const stepMap = new Map<number, ParsedTranscriptStep>();
  let fallbackIndex = 0;

  for (const rawLine of options.text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(parsed)) continue;
    const stepIndex =
      typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index) && parsed.step_index >= 0
        ? Math.floor(parsed.step_index)
        : fallbackIndex;
    fallbackIndex = Math.max(fallbackIndex + 1, stepIndex + 1);
    const source = typeof parsed.source === "string" ? parsed.source : "";
    const type = typeof parsed.type === "string" ? parsed.type : "";
    const status = typeof parsed.status === "string" ? parsed.status : "DONE";
    const createdAtMs = parseStepTimestamp(parsed.created_at ?? parsed.timestamp ?? parsed.time, 0);
    stepMap.set(stepIndex, { stepIndex, source, type, status, createdAtMs, raw: parsed });
  }

  const ordered = [...stepMap.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  const agent: AgentKey = {
    hostId: options.hostId,
    agentKind: AGY_DESKTOP_KIND,
    sessionId: options.sessionId,
  };

  // Pair each PLANNER_RESPONSE tool_call sequentially with following GENERIC steps up to the next non-GENERIC boundary.
  const pairedGenericByCallKey = new Map<string, ParsedTranscriptStep>();
  const claimedGenericStepIndices = new Set<number>();

  for (let i = 0; i < ordered.length; i++) {
    const step = ordered[i]!;
    if (step.type !== "PLANNER_RESPONSE") continue;
    const rawCalls = Array.isArray(step.raw.tool_calls) ? step.raw.tool_calls : [];
    if (rawCalls.length === 0) continue;
    let callIdx = 0;
    for (let j = i + 1; j < ordered.length && callIdx < rawCalls.length; j++) {
      const next = ordered[j]!;
      if (next.type === "PLANNER_RESPONSE" || next.type === "USER_INPUT") break;
      if (next.type !== "GENERIC") continue;
      pairedGenericByCallKey.set(`${step.stepIndex}:${callIdx}`, next);
      claimedGenericStepIndices.add(next.stepIndex);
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
      const rawContent = typeof step.raw.content === "string" ? step.raw.content : "";
      const cleanText = extractAgyUserRequestText(rawContent);
      if (!cleanText) continue;
      if (!derivedTitle) {
        derivedTitle = cleanText.replace(/\s+/gu, " ").trim().slice(0, 120);
      }
      const matched = options.reconcileUserMessage?.(step.stepIndex, cleanText);
      const segments = splitUtf8Segments(cleanText);
      segments.forEach((seg, segIdx) => {
        const entryId = segIdx === 0 ? `agy-desktop-entry:s${step.stepIndex}:u` : `agy-desktop-entry:s${step.stepIndex}:u:${segIdx}`;
        const messageId = segIdx === 0 && matched ? matched.messageId : `agy-desktop-msg:s${step.stepIndex}:u:${segIdx}`;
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

      if (typeof step.raw.model === "string" && step.raw.model.trim()) {
        latestModel = formatModelDisplayName(step.raw.model);
      }
      const inputTokens = typeof step.raw.input_tokens === "number" && Number.isFinite(step.raw.input_tokens) ? Math.max(0, Math.floor(step.raw.input_tokens)) : 0;
      const cacheReadTokens = typeof step.raw.cache_read_tokens === "number" && Number.isFinite(step.raw.cache_read_tokens) ? Math.max(0, Math.floor(step.raw.cache_read_tokens)) : 0;
      const outputTokens = typeof step.raw.output_tokens === "number" && Number.isFinite(step.raw.output_tokens) ? Math.max(0, Math.floor(step.raw.output_tokens)) : 0;
      const usedTokens = inputTokens + cacheReadTokens + outputTokens;
      if (usedTokens > 0) {
        const windowSize = Math.max(DEFAULT_AGY_CONTEXT_WINDOW, usedTokens);
        latestContextUsage = {
          tokens: usedTokens,
          contextWindow: windowSize,
          percent: Math.min(100, Number(((usedTokens * 100) / windowSize).toFixed(2))),
        };
      }

      // 1. Thinking blocks
      const thinkingText = typeof step.raw.thinking === "string" ? step.raw.thinking.trim() : "";
      if (thinkingText) {
        const segments = splitUtf8Segments(thinkingText);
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

      // 2. Tool calls paired with GENERIC tool outputs
      const rawCalls = Array.isArray(step.raw.tool_calls) ? step.raw.tool_calls : [];
      for (let callIdx = 0; callIdx < rawCalls.length; callIdx++) {
        const rawCall = isObject(rawCalls[callIdx]) ? (rawCalls[callIdx] as Record<string, unknown>) : {};
        const toolName = clipToolIdentityName(rawCall.name);
        const rawNativeCallId = typeof rawCall.id === "string" && rawCall.id.trim()
          ? rawCall.id.trim()
          : `step-${step.stepIndex}-call-${callIdx}`;
        const toolCallId = `agy-desktop-tool:${createHash("sha256")
          .update(JSON.stringify([options.sessionId, step.stepIndex, callIdx, rawNativeCallId]))
          .digest("hex")
          .slice(0, 32)}`;

        const normalizedArgs = normalizeToolArgs(rawCall.args);
        const argumentsJson = normalizedArgs !== undefined ? JSON.stringify(normalizedArgs, null, 2) : undefined;
        const inputSummary = summarizeToolInput(toolName, normalizedArgs);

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

        const rawOutput = genericResult && typeof genericResult.raw.content === "string"
          ? genericResult.raw.content
          : undefined;
        const rawError = genericResult && genericResult.raw.error !== undefined
          ? (typeof genericResult.raw.error === "string"
              ? genericResult.raw.error
              : JSON.stringify(genericResult.raw.error))
          : undefined;
        const isError = genericResult
          ? genericResult.status === "ERROR" || Boolean(rawError)
          : undefined;

        const entryId = `agy-desktop-entry:s${step.stepIndex}:tc:${callIdx}`;
        const capability = options.toolContentReadable ? "range" : "none";
        const availability = options.toolContentReadable ? "readable" : "temporarily-unavailable";

        const contents: ToolSummary["contents"] = [];
        if (argumentsJson !== undefined) {
          contents.push({
            part: "arguments",
            format: "json",
            availability,
            readCapability: capability,
          });
        }
        const outputBody = rawOutput || rawError;
        if (outputBody !== undefined && outputBody.length > 0) {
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
          toolName,
          phase,
          order: currentOrder,
          ...(deferToLive ? {} : { entryId }),
          messageId: toolCallId,
          ...(isError !== undefined ? { isError } : {}),
          ...(inputSummary ? { inputSummary } : {}),
          ...(rawOutput && !isError ? { resultSummary: rawOutput.slice(0, 1024) } : {}),
          ...(rawError ? { errorSummary: rawError.slice(0, 1024) } : {}),
          contents,
        });

        tools.set(toolCallId, {
          toolCallId,
          toolName,
          order: currentOrder,
          phase,
          ...(isError !== undefined ? { isError } : {}),
          ...(argumentsJson !== undefined ? { argumentsJson } : {}),
          ...(outputBody !== undefined ? { outputText: outputBody } : {}),
          ...(rawError !== undefined ? { errorText: rawError } : {}),
          summary,
        });

        const message: ChatMessage = {
          messageId: toolCallId,
          role: "tool",
          toolCallId,
          toolName,
          ...(isError !== undefined ? { isError } : {}),
          content: [],
          toolSummary: summary,
          timestamp: genericResult?.createdAtMs || ts,
        };
        if (deferToLive) liveMessages.push(message);
        else pushEntry(entryId, message);
      }

      // 3. Assistant visible reply text
      const contentText = typeof step.raw.content === "string" ? step.raw.content.trim() : "";
      if (contentText) {
        const segments = splitUtf8Segments(contentText);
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

export async function readAndProjectAgyDesktopTranscript(options: {
  antigravityDataDir: string;
  nativeId: string;
  sessionId: string;
  hostId: string;
  toolContentReadable: boolean;
  holdPendingTools?: boolean | undefined;
  explicitTranscriptPath?: string | undefined;
  reconcileUserMessage?: ReconcileUserMessageHook | undefined;
}): Promise<AgyDesktopProjectedTranscript> {
  const transcriptPath = resolveAgyTranscriptPath({
    antigravityDataDir: options.antigravityDataDir,
    nativeId: options.nativeId,
    explicitTranscriptPath: options.explicitTranscriptPath,
  });
  if (!transcriptPath) {
    return {
      entries: [],
      liveMessages: [],
      tools: new Map(),
      maxStepIndex: -1,
    };
  }
  const text = await readFile(transcriptPath, "utf8").catch(() => "");
  return projectAgyDesktopTranscriptText({
    text,
    sessionId: options.sessionId,
    hostId: options.hostId,
    toolContentReadable: options.toolContentReadable,
    holdPendingTools: options.holdPendingTools,
    reconcileUserMessage: options.reconcileUserMessage,
  });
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
