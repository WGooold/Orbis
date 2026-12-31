/**
 * Shared ADR-0131 session projection, UTF-8 message segmentation, bounded entry window,
 * tool-call capture, and `session.sync` reconciliation for `ExtAgentBridge` and `ExtAcpBackend`.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  RecoverableSessionSource,
  SessionSyncPreparer,
  WIRE_LIVE_LIMIT_BYTES,
  createToolSummary,
  type ChatMessage,
  type ExtAgentKind,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type ToolContentLocator,
  type ToolSummary,
} from "@orbis/protocol";
import type { ToolContentCapture } from "./tool-content-capture.js";

const SEGMENT_BUDGET_BYTES = Math.floor(WIRE_LIVE_LIMIT_BYTES / 2);
const encoder = new TextEncoder();
const segmentScratch = new Uint8Array(SEGMENT_BUDGET_BYTES);
const ENTRY_BYTES = new WeakMap<RemoteSessionEntry, number>();

export function formatExtPublicId(kind: ExtAgentKind, nativeId: string): { publicId: string; shortToken?: string } {
  const direct = `${kind}:${nativeId}`;
  if (direct.length <= 128 && !nativeId.startsWith("h~")) return { publicId: direct };
  const shortToken = `h~${createHash("sha256").update(nativeId).digest("hex").slice(0, 48)}`;
  return { publicId: `${kind}:${shortToken}`, shortToken };
}

export function clampUtf8Text(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return "";
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  const buf = new Uint8Array(maxBytes);
  return text.slice(0, encoder.encodeInto(text, buf).read);
}

function contentItemBytes(item: ChatMessage["content"][number]): number {
  return item.type === "text" || item.type === "thinking" ? encoder.encode(item.text).byteLength : 256;
}

export function estimateChatMessageBytes(message: ChatMessage): number {
  let bytes = 128 + message.messageId.length;
  for (const item of message.content) bytes += contentItemBytes(item);
  if (message.toolSummary) {
    bytes += 256 + message.toolSummary.toolName.length
      + (message.toolSummary.resultSummary?.text.length ?? 0)
      + (message.toolSummary.errorSummary?.text.length ?? 0);
  }
  return bytes;
}

export function clampChatMessageToBudget(message: ChatMessage, maxBytes: number): ChatMessage {
  if (estimateChatMessageBytes(message) <= maxBytes) return message;
  let remaining = Math.max(256, maxBytes - (384 + message.messageId.length));
  const clamped: ChatMessage["content"] = [];
  for (const item of message.content) {
    if (item.type === "text" || item.type === "thinking") {
      if (remaining <= 0) continue;
      const sliced = clampUtf8Text(item.text, remaining);
      remaining = Math.max(0, remaining - encoder.encode(sliced).byteLength);
      clamped.push({ ...item, text: sliced });
    } else if (remaining >= 256) {
      remaining -= 256;
      clamped.push(item);
    }
  }
  return { ...message, content: clamped.length > 0 ? clamped : [{ type: "text", text: "" }] };
}

export function* segmentAssistantContent(
  current: ChatMessage | undefined,
  type: "text" | "thinking",
  delta: string,
): Generator<{ start: boolean; delta: string; content: ChatMessage["content"] }> {
  const last = current?.content.at(-1);
  let prefix = last?.type === type ? last.text : "";
  const prior = last?.type === type ? current!.content.slice(0, -1) : [...(current?.content ?? [])];
  let priorBytes = prior.reduce((sum, item) => sum + contentItemBytes(item), 0);
  let remaining = delta;
  while (remaining.length > 0) {
    const room = SEGMENT_BUDGET_BYTES - (priorBytes + encoder.encode(prefix).byteLength);
    if (room > 0) {
      const count = encoder.encodeInto(remaining, segmentScratch.subarray(0, room)).read;
      if (count > 0) {
        const piece = remaining.slice(0, count);
        const start = !current || (prefix === "" && prior.length === 0);
        const nextText = prefix + piece;
        const content: ChatMessage["content"] = [...prior, { type, text: nextText }];
        yield { start, delta: piece, content };
        remaining = remaining.slice(count);
        current = { messageId: current?.messageId ?? "", role: "assistant", timestamp: 0, content };
        prefix = nextText;
        continue;
      }
    }
    const minUnits = (remaining.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
    const count = encoder.encodeInto(remaining, segmentScratch).read || minUnits;
    const piece = remaining.slice(0, count);
    const content: ChatMessage["content"] = [{ type, text: piece }];
    yield { start: true, delta: piece, content };
    remaining = remaining.slice(count);
    current = { messageId: "", role: "assistant", timestamp: 0, content };
    prefix = piece;
    prior.length = 0;
    priorBytes = 0;
  }
}

export interface ExtTurnProjection {
  readonly id: string;
  readonly startedAt: number;
  assistant?: ChatMessage | undefined;
  readonly persistedMessages: Array<{ messageId: string; entryId: string }>;
  readonly tools: Map<string, ToolSummary>;
}

export interface ExtSessionJournalOptions {
  readonly publicId: string;
  readonly kind: ExtAgentKind;
  readonly emitLive: (event: RuntimeEvent) => void;
  readonly emitSource?: (event: RuntimeEvent) => void;
  readonly coalesceMs?: number;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly clampEntryToBudget?: boolean;
}

export interface ExtToolCallUpsert {
  readonly hostId: string;
  readonly rawToolCallId: string;
  readonly toolName: string;
  readonly phase: "running" | "finished";
  readonly isError?: boolean;
  readonly argsJson?: string;
  readonly outputText?: string;
  readonly toolCapture?: ToolContentCapture;
  readonly maxTools?: number;
  readonly skipIfFinished?: boolean;
  readonly live?: boolean;
}

export class ExtSessionJournal {
  readonly entries: RemoteSessionEntry[] = [];
  readonly source: RecoverableSessionSource;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly #publicId: string;
  readonly #kind: ExtAgentKind;
  readonly #emitLive: (event: RuntimeEvent) => void;
  readonly #preparer = new SessionSyncPreparer();
  readonly #clampEntryToBudget: boolean;
  #entryBytes = 0;

  constructor(options: ExtSessionJournalOptions) {
    this.#publicId = options.publicId;
    this.#kind = options.kind;
    this.#emitLive = options.emitLive;
    this.maxEntries = Math.max(2, options.maxEntries ?? 2_000);
    this.maxBytes = Math.max(4_096, options.maxBytes ?? 16 * 1024 * 1024);
    this.#clampEntryToBudget = options.clampEntryToBudget === true;
    const emitSource = options.emitSource ?? options.emitLive;
    this.source = new RecoverableSessionSource(this.#publicId, emitSource, { coalesceMs: options.coalesceMs ?? 25 });
  }

  get leafId(): string | null { return this.entries.at(-1)?.entryId ?? null; }

  announceOnline(): void {
    if (this.source.version.seq > 0) this.source.reestablish();
    this.source.transaction(() => {
      this.source.reconcile(this.entries, this.leafId);
      this.source.setAvailability(true, true);
    });
    this.source.flushPending();
  }

  setOffline(): void { this.source.setAvailability(false, false); }

  selectSync(request: Extract<RuntimeCommand, { type: "session.sync" }>): RuntimeEvent {
    this.source.flushPending();
    const published = this.source.published();
    return this.#preparer.select({
      entries: this.entries,
      sessionId: this.#publicId,
      leafId: this.leafId,
      request: { ...request, range: request.range ?? "preview" },
      ...(published ? { source: published } : {}),
    });
  }

  findEntry(entryId: string): RemoteSessionEntry | undefined {
    return this.entries.find((item) => item.entryId === entryId);
  }

  readTranscript(limit: number): {
    availability: "partial" | "verified";
    messages: Array<{ role: "user" | "assistant"; text: string }>;
    firstMessage?: string;
    truncated: boolean;
  } {
    const allMessages = this.entries.flatMap((entry) => {
      const msg = (entry.data as { message?: ChatMessage } | undefined)?.message;
      if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return [];
      const text = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim();
      return text ? [{ role: msg.role, text }] : [];
    });
    const bounded = allMessages.slice(-Math.max(1, limit));
    const truncated = bounded.length < allMessages.length;
    const firstUser = allMessages.find((m) => m.role === "user")?.text;
    return {
      availability: truncated ? "partial" : "verified",
      messages: bounded,
      ...(firstUser ? { firstMessage: firstUser.slice(0, 500) } : {}),
      truncated,
    };
  }

  #trimToBudget(): void {
    let trimmed = false;
    while (this.entries.length > 1 && (this.entries.length > this.maxEntries || this.#entryBytes > this.maxBytes)) {
      const evicted = this.entries.shift()!;
      this.#entryBytes = Math.max(0, this.#entryBytes - (ENTRY_BYTES.get(evicted) ?? 0));
      trimmed = true;
    }
    if (trimmed && this.entries[0] && this.entries[0].parentId !== null) {
      const headSize = ENTRY_BYTES.get(this.entries[0]) ?? 0;
      const rerooted: RemoteSessionEntry = { ...this.entries[0], parentId: null };
      ENTRY_BYTES.set(rerooted, headSize);
      this.entries[0] = rerooted;
    }
  }

  commitMessage(
    rawMessage: ChatMessage,
    persistedMessages?: Array<{ messageId: string; entryId: string }>,
    live = true,
  ): RemoteSessionEntry {
    const message = this.#clampEntryToBudget ? clampChatMessageToBudget(rawMessage, this.maxBytes) : rawMessage;
    const size = estimateChatMessageBytes(message);
    const entry: RemoteSessionEntry = {
      entryId: `entry:${message.messageId}`,
      parentId: this.leafId,
      type: "message",
      timestamp: new Date(message.timestamp).toISOString(),
      data: { message },
    };
    ENTRY_BYTES.set(entry, size);
    this.entries.push(entry);
    this.#entryBytes += size;
    this.#trimToBudget();
    if (live) this.source.reconcile(this.entries, this.leafId, persistedMessages);
    return entry;
  }

  upsertUserMessage(
    turn: ExtTurnProjection,
    current: ChatMessage | undefined,
    text: string,
    clientMessageId: string | undefined,
    live = true,
  ): ChatMessage {
    if (!current) {
      const userMessage: ChatMessage = {
        messageId: clientMessageId ?? randomUUID(),
        ...(clientMessageId ? { clientMessageId } : {}),
        role: "user",
        content: [{ type: "text", text }],
        timestamp: turn.startedAt,
      };
      const entry = this.commitMessage(userMessage, turn.persistedMessages, live);
      turn.persistedMessages.push({ messageId: userMessage.messageId, entryId: entry.entryId });
      if (live) {
        this.#emitLive({ type: "message.started", message: userMessage });
        this.#emitLive({ type: "message.finished", message: userMessage });
      }
      return userMessage;
    }
    const candidateUpdated: ChatMessage = { ...current, content: [{ type: "text", text }] };
    const updated = this.#clampEntryToBudget ? clampChatMessageToBudget(candidateUpdated, this.maxBytes) : candidateUpdated;
    const idx = this.entries.findIndex((e) => e.entryId === `entry:${updated.messageId}`);
    if (idx >= 0) {
      const prev = this.entries[idx]!;
      const prevSize = ENTRY_BYTES.get(prev) ?? 0;
      const nextSize = estimateChatMessageBytes(updated);
      const nextEntry: RemoteSessionEntry = { ...prev, data: { message: updated } };
      ENTRY_BYTES.set(nextEntry, nextSize);
      this.entries[idx] = nextEntry;
      this.#entryBytes = Math.max(0, this.#entryBytes - prevSize) + nextSize;
      this.#trimToBudget();
    }
    if (live) {
      this.source.reconcile(this.entries, this.leafId, turn.persistedMessages);
      this.#emitLive({ type: "message.finished", message: updated });
    }
    return updated;
  }

  emitTurnStarted(turnId: string, startedAt: number): void {
    const ev: RuntimeEvent = { type: "turn.started", turnId, startedAt };
    this.source.observe(ev);
    this.source.flushPending();
    this.#emitLive(ev);
  }

  flushAssistant(turn: ExtTurnProjection, live = true): void {
    const assistant = turn.assistant;
    if (!assistant) return;
    delete turn.assistant;
    const entry = this.commitMessage(assistant, turn.persistedMessages, live);
    turn.persistedMessages.push({ messageId: assistant.messageId, entryId: entry.entryId });
    if (live) {
      this.source.discardLiveMessage(assistant.messageId);
      this.#emitLive({ type: "message.finished", message: assistant });
    }
  }

  appendAssistantDelta(turn: ExtTurnProjection, type: "text" | "thinking", delta: string, live = true): void {
    for (const part of segmentAssistantContent(turn.assistant, type, delta)) {
      if (part.start) {
        this.flushAssistant(turn, live);
        turn.assistant = { messageId: randomUUID(), role: "assistant", content: part.content, timestamp: Date.now() };
        if (live) this.#emitLive({ type: "message.started", message: { ...turn.assistant, content: [] } });
      } else if (turn.assistant) {
        turn.assistant.content = part.content;
      }
      if (live && turn.assistant) {
        this.#emitLive({
          type: "message.delta",
          messageId: turn.assistant.messageId,
          contentType: type,
          contentIndex: turn.assistant.content.length - 1,
          delta: part.delta,
        });
        this.source.upsertMessage({ message: turn.assistant, finished: false, contentComplete: false });
      }
    }
  }

  upsertToolCall(turn: ExtTurnProjection, opts: ExtToolCallUpsert): void {
    const live = opts.live !== false;
    const prev = turn.tools.get(opts.rawToolCallId);
    if (opts.skipIfFinished && prev?.phase === "finished") return;
    if (!prev && turn.tools.size >= (opts.maxTools ?? 256)) return;
    if (!prev) this.flushAssistant(turn, live);
    const wireId = prev?.tool.toolCallId
      ?? `ext-tool:${createHash("sha256").update(`${this.#publicId}:${turn.id}:${opts.rawToolCallId}`).digest("hex").slice(0, 32)}`;
    const agentRef = { hostId: opts.hostId, agentKind: this.#kind, sessionId: this.#publicId };
    const contents: NonNullable<ToolSummary["contents"]> = [...(prev?.contents ?? [])];
    const locator = (part: ToolContentLocator["part"]): ToolContentLocator => ({
      projectionVersion: 1,
      tool: { agent: agentRef, toolCallId: wireId },
      part,
    });
    if (opts.toolCapture && opts.argsJson) {
      const argLoc = locator("arguments");
      opts.toolCapture.replace(argLoc, "json", opts.argsJson, true);
      if (opts.toolCapture.has(argLoc) && !contents.some((c) => c.part === "arguments")) {
        contents.push({ part: "arguments", format: "json", availability: "readable", readCapability: "whole-source" });
      }
    }
    const isFinished = opts.phase === "finished";
    const isError = Boolean(opts.isError);
    if (opts.toolCapture) {
      const outLoc = locator("output");
      if (opts.outputText) {
        opts.toolCapture.replace(outLoc, "text", opts.outputText, isFinished);
        if (opts.toolCapture.has(outLoc) && !contents.some((c) => c.part === "output")) {
          contents.push({ part: "output", format: "text", availability: "readable", readCapability: "whole-source" });
        }
      } else if (isFinished) {
        opts.toolCapture.finish(outLoc);
      }
    }
    const concise = opts.outputText ? opts.outputText.replace(/\s+/gu, " ").trim().slice(0, 200) : "";
    const safeToolName = clampUtf8Text((opts.toolName || prev?.toolName || "tool").slice(0, 160), 250) || "tool";
    const summary = createToolSummary({
      tool: { agent: agentRef, toolCallId: wireId },
      toolName: safeToolName,
      phase: opts.phase,
      ...(isFinished ? { isError } : {}),
      turnId: prev?.turnId ?? turn.id,
      order: prev?.order ?? turn.tools.size,
      contents,
      ...(concise && isFinished ? (isError ? { errorSummary: concise } : { resultSummary: concise }) : {}),
    });
    turn.tools.set(opts.rawToolCallId, summary);
    const toolMsg: ChatMessage = { messageId: wireId, role: "tool", timestamp: Date.now(), content: [], toolSummary: summary };
    if (!live) {
      if (isFinished) {
        const entry = this.commitMessage(toolMsg, turn.persistedMessages, false);
        turn.persistedMessages.push({ messageId: wireId, entryId: entry.entryId });
      }
      return;
    }
    if (!prev) this.#emitLive({ type: "message.started", message: toolMsg });
    if (isFinished) {
      const entry = this.commitMessage(toolMsg, turn.persistedMessages, true);
      turn.persistedMessages.push({ messageId: wireId, entryId: entry.entryId });
      this.source.discardLiveMessage(wireId);
      this.#emitLive({ type: "message.finished", message: toolMsg });
    } else {
      this.source.upsertMessage({ message: toolMsg, finished: false, contentComplete: false });
    }
  }

  finishTurn(turn: ExtTurnProjection, outcome: "completed" | "failed" | "cancelled", live = true): void {
    this.flushAssistant(turn, live);
    if (!live) {
      for (const summary of turn.tools.values()) this.source.discardLiveMessage(summary.tool.toolCallId);
      return;
    }
    const finishedEv: RuntimeEvent = {
      type: "turn.finished",
      turnId: turn.id,
      startedAt: turn.startedAt,
      durationMs: Math.max(0, Date.now() - turn.startedAt),
      outcome,
      persistedMessages: turn.persistedMessages,
    };
    this.source.transaction(() => {
      this.source.observe(finishedEv);
      for (const summary of turn.tools.values()) this.source.discardLiveMessage(summary.tool.toolCallId);
      this.source.reconcile(this.entries, this.leafId, turn.persistedMessages);
    });
    this.source.flushPending();
    this.#emitLive(finishedEv);
  }
}
