import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TOOL_SUMMARY_TEXT_MAX_BYTES, type RemoteSessionEntry } from "@orbis/protocol";
import { OversizedJsonObjectScanner } from "./jsonl-oversized-scanner.js";

/**
 * Claude Code's native transcript (`<config>/projects/<project>/<sessionId>.jsonl`) is the
 * persistent history authority (ADR-0033 §3). This module projects its rows into the
 * standard entry shape; it never writes the file and never infers identity from text.
 */

const TOOL_RESULT_PROJECTION_LIMIT = 2 * 1024;
const BASH_OUTPUT_TEXT_LIMIT = 64 * 1024;
const TOOL_INPUT_SUMMARY_FIELD_BYTES = TOOL_SUMMARY_TEXT_MAX_BYTES;
const TOOL_INPUT_SCALAR_FIELD_LIMIT = 256;
const TOOL_INPUT_MAX_KEYS = 16;
const PRIORITY_TOOL_INPUT_KEYS = ["command", "path", "file_path", "notebook_path", "pattern"] as const;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u;

type Row = Record<string, unknown>;

/** Session facts Claude keeps in metadata rows beside the conversation. */
export type ClaudeTranscriptFacts = {
  /** `/rename` beats the generated title. */
  title?: string;
  /** The Session's permission mode as of its latest `permission-mode` row. */
  permissionMode?: string;
  /** The model of the latest assistant reply. */
  model?: string;
  cwd?: string;
};

/** Incremental projection state; rows must be fed in file order. */
export class ClaudeTranscriptProjection {
  readonly entries: RemoteSessionEntry[] = [];
  readonly facts: ClaudeTranscriptFacts = {};
  /** Every row uuid (rendered or not) → nearest rendered ancestor entry id. */
  readonly #anchor = new Map<string, string | null>();
  readonly #toolNames = new Map<string, string>();
  readonly #ids = new Set<string>();
  #leaf: string | null = null;
  #customTitle = false;

  get leafId(): string | null { return this.#leaf; }
  has(uuid: string): boolean { return this.#anchor.has(uuid); }

  /** Preserves the parentUuid chain even when an extreme multi-hundred-MB row is skipped. */
  linkSkippedRow(uuid: string | undefined, parentUuid: string | undefined): void {
    if (uuid === undefined || this.#anchor.has(uuid)) return;
    const parent = parentUuid === undefined ? null : this.#anchor.get(parentUuid) ?? null;
    this.#anchor.set(uuid, parent);
  }

  push(row: Row): void {
    this.#observeFacts(row);
    const uuid = text(row.uuid);
    if (uuid === undefined || this.#anchor.has(uuid)) return;
    const parentUuid = text(row.parentUuid);
    const parent = parentUuid === undefined ? null : this.#anchor.get(parentUuid) ?? null;
    // Sidechains are subagent transcripts; they never join the main conversation path.
    if (row.isSidechain === true) { this.#anchor.set(uuid, parent); return; }
    const timestamp = text(row.timestamp) ?? new Date(0).toISOString();
    const produced = this.#project(row, uuid, timestamp);
    let previous = parent;
    for (const entry of produced) {
      if (this.#ids.has(entry.entryId)) continue;
      this.#ids.add(entry.entryId);
      this.entries.push({ ...entry, parentId: previous });
      previous = entry.entryId;
    }
    this.#anchor.set(uuid, previous);
    if (produced.length > 0) this.#leaf = previous;
  }

  #observeFacts(row: Row): void {
    const customTitle = row.type === "custom-title" ? text(row.customTitle) : undefined;
    const aiTitle = row.type === "ai-title" ? text(row.aiTitle) : undefined;
    const permissionMode = row.type === "permission-mode" ? text(row.permissionMode) : undefined;
    if (customTitle !== undefined) {
      this.facts.title = customTitle;
      this.#customTitle = true;
    } else if (aiTitle !== undefined && !this.#customTitle) this.facts.title = aiTitle;
    if (permissionMode !== undefined) this.facts.permissionMode = permissionMode;
    if (typeof row.cwd === "string" && row.cwd.length > 0 && row.isSidechain !== true) {
      this.facts.cwd = detachString(row.cwd);
    }
    const model = row.type === "assistant" && row.isSidechain !== true ? text(record(row.message)?.model) : undefined;
    // `<synthetic>` marks replies the CLI wrote itself (errors, interruptions), not a model.
    if (model !== undefined && !model.startsWith("<")) this.facts.model = model;
  }

  #project(row: Row, uuid: string, timestamp: string): Omit<RemoteSessionEntry, "parentId">[] {
    const message = record(row.message);
    if (message === undefined || row.isMeta === true) return [];
    const millis = Date.parse(timestamp);
    const at = Number.isSafeInteger(millis) && millis >= 0 ? millis : 0;
    if (row.type === "user") {
      const summary = row.isCompactSummary === true ? plainText(message.content) : undefined;
      if (summary !== undefined) return [{ entryId: uuid, type: "compaction", timestamp, data: { summary } }];
      const content = message.content;
      const tagged = taggedRow(plainText(content));
      if (tagged === null) return [];
      if (tagged !== undefined) return [messageEntry(uuid, timestamp, { ...tagged, timestamp: at })];
      if (typeof content === "string") {
        return content.trim().length === 0 ? [] : [messageEntry(uuid, timestamp, { role: "user", content, timestamp: at })];
      }
      if (!Array.isArray(content)) return [];
      const visible = content.flatMap((block): Record<string, unknown>[] => {
        const item = record(block);
        if (item?.type === "text" && typeof item.text === "string" && item.text.trim().length > 0) return [{ type: "text", text: item.text }];
        const media = visibleMedia(item);
        return media ? [media] : [];
      });
      const result: Omit<RemoteSessionEntry, "parentId">[] = [];
      if (visible.length > 0) result.push(messageEntry(uuid, timestamp, { role: "user", content: visible, timestamp: at }));
      const results = content.filter(block => record(block)?.type === "tool_result");
      results.forEach((block, index) => {
        const item = record(block)!;
        const toolCallId = text(item.tool_use_id);
        if (toolCallId === undefined) return;
        const toolName = this.#toolNames.get(toolCallId);
        const id = results.length === 1 && visible.length === 0 ? uuid : `${uuid}:result:${index}`;
        result.push(messageEntry(id, timestamp, { role: "toolResult", toolCallId, ...(toolName === undefined ? {} : { toolName }),
          content: [{ type: "text", text: clip(toolResultText(item.content), TOOL_RESULT_PROJECTION_LIMIT) }], isError: item.is_error === true, timestamp: at }));
      });
      return result;
    }
    if (row.type === "assistant") {
      if (!Array.isArray(message.content)) return [];
      const blocks = message.content.flatMap((block): Record<string, unknown>[] => {
        const item = record(block);
        if (item?.type === "text" && typeof item.text === "string" && item.text.length > 0) return [
          { type: "text", text: item.text }, ...citationBlocks(item.citations),
        ];
        // Hidden thinking is persisted as an empty string plus a signature; there is nothing to show.
        if (item?.type === "thinking" && typeof item.thinking === "string" && item.thinking.length > 0) return [{ type: "thinking", thinking: item.thinking }];
        const media = visibleMedia(item);
        if (media) return [media];
        if (item?.type === "tool_use" && typeof item.id === "string" && typeof item.name === "string") {
          const id = detachString(item.id);
          const name = detachString(item.name);
          this.#toolNames.set(id, name);
          const compacted = compactToolCallInput(item.input);
          return [{
            type: "toolCall",
            id,
            name,
            arguments: compacted.arguments,
            ...(compacted.inputOriginalBytes === undefined ? {} : { inputOriginalBytes: compacted.inputOriginalBytes }),
          }];
        }
        return [];
      });
      if (blocks.length === 0) return [];
      const model = text(message.model);
      return [messageEntry(uuid, timestamp, { role: "assistant", content: blocks, timestamp: at, ...(model === undefined ? {} : { model }) })];
    }
    return [];
  }
}

const DOCUMENT_CITATIONS = new Set(["char_location", "page_location", "content_block_location"]);
function citationBlocks(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 32).flatMap(raw => {
    const citation = record(raw);
    if (citation?.type === "web_search_result_location" || citation?.type === "search_result_location") {
      const url = citation.type === "search_result_location" ? citation.source : citation.url;
      return [{ type: "citation",
        ...(typeof url === "string" && url.length <= 2048 ? { url: detachString(url) } : {}),
        ...(typeof citation.title === "string" ? { title: clipPlain(citation.title, 256) } : {}),
      }];
    }
    // Document locations reference input available to Claude, not a downloadable Orbis file.
    return typeof citation?.type === "string" && DOCUMENT_CITATIONS.has(citation.type) ? [{ type: "citation" }] : [];
  });
}

function visibleMedia(item: Row | undefined): { type: "image" | "document" } | undefined {
  if (item?.type === "image") return { type: "image" };
  if (item?.type === "document" || item?.type === "attachment") return { type: "document" };
  return undefined;
}

/**
 * Reads appended transcript bytes. A shrunk or replaced file restarts the projection;
 * an unterminated last line waits for the next read.
 */
const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_PENDING_LINE_BYTES = 128 * 1024 * 1024;
const OVERSIZED_ROOT_KEYS = ["uuid", "parentUuid"] as const;
const sharedReadBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
let sharedReadBufferBusy = false;

function makeClaudeOversizedScanner(allowLeadingBom: boolean): OversizedJsonObjectScanner {
  return new OversizedJsonObjectScanner({ stringKeys: OVERSIZED_ROOT_KEYS, allowLeadingBom });
}

export class ClaudeTranscriptReader {
  readonly #path: string;
  readonly #maxPendingLineBytes: number;
  #projection = new ClaudeTranscriptProjection();
  #offset = 0;
  #lineStartOffset = 0;
  #pendingChunks: Buffer[] = [];
  #pendingBytes = 0;
  #discardingOversizedLine = false;
  #lineScanner: OversizedJsonObjectScanner | undefined;
  #inode: number | undefined;

  constructor(path: string, maxPendingLineBytes = DEFAULT_MAX_PENDING_LINE_BYTES) {
    this.#path = path;
    this.#maxPendingLineBytes = Math.max(4096, maxPendingLineBytes);
  }
  get path(): string { return this.#path; }
  get projection(): ClaudeTranscriptProjection { return this.#projection; }

  #pushRawLine(rawLineBuf: Buffer, allowLeadingBom: boolean): void {
    const cleanBuf = rawLineBuf.length > 0 && rawLineBuf[rawLineBuf.length - 1] === 0x0d
      ? rawLineBuf.subarray(0, rawLineBuf.length - 1)
      : rawLineBuf;
    if (cleanBuf.length === 0) return;
    const rawLine = cleanBuf.toString("utf8");
    const line = allowLeadingBom && rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine;
    if (line.trim().length === 0) return;
    let row: unknown;
    try { row = JSON.parse(line); } catch { return; }
    const value = record(row);
    if (value !== undefined) this.#projection.push(value);
  }

  #ingestRawChunk(slice: Buffer, chunkFileOffset: number): void {
    let cursor = 0;
    while (cursor < slice.length) {
      const nl = slice.indexOf(0x0a, cursor);
      const segEnd = nl >= 0 ? nl : slice.length;
      const seg = slice.subarray(cursor, segEnd);
      const segLen = seg.length;

      if (this.#discardingOversizedLine) {
        if (segLen > 0) this.#lineScanner?.push(seg);
      } else if (this.#pendingBytes + segLen > this.#maxPendingLineBytes) {
        this.#lineScanner ??= makeClaudeOversizedScanner(this.#lineStartOffset === 0);
        if (segLen > 0) this.#lineScanner.push(seg);
        this.#pendingChunks = [];
        this.#pendingBytes = 0;
        this.#discardingOversizedLine = true;
      } else if (nl >= 0) {
        const totalBytes = this.#pendingBytes + segLen;
        const lineBuf = this.#pendingChunks.length === 0
          ? seg
          : Buffer.concat([...this.#pendingChunks, seg], totalBytes);
        const allowBom = this.#lineStartOffset === 0;
        this.#pendingChunks = [];
        this.#pendingBytes = 0;
        this.#lineScanner = undefined;
        this.#lineStartOffset = chunkFileOffset + nl + 1;
        this.#pushRawLine(lineBuf, allowBom);
        cursor = nl + 1;
        continue;
      } else if (segLen > 0) {
        this.#lineScanner ??= makeClaudeOversizedScanner(this.#lineStartOffset === 0);
        this.#lineScanner.push(seg);
        this.#pendingChunks.push(Buffer.from(seg));
        this.#pendingBytes += segLen;
      }

      if (nl >= 0) {
        const scanned = this.#lineScanner?.finish();
        if (scanned?.validObject) {
          this.#projection.linkSkippedRow(scanned.strings.get("uuid"), scanned.strings.get("parentUuid"));
        }
        this.#discardingOversizedLine = false;
        this.#lineScanner = undefined;
        this.#pendingChunks = [];
        this.#pendingBytes = 0;
        this.#lineStartOffset = chunkFileOffset + nl + 1;
        cursor = nl + 1;
      } else {
        cursor = slice.length;
      }
    }
  }

  /** Returns true when previously read entries were discarded (the source must re-baseline). */
  async read(): Promise<boolean> {
    const info = await stat(this.#path);
    let reset = false;
    if (info.size < this.#offset || (this.#inode !== undefined && info.ino !== this.#inode)) {
      this.#projection = new ClaudeTranscriptProjection();
      this.#offset = 0;
      this.#lineStartOffset = 0;
      this.#pendingChunks = [];
      this.#pendingBytes = 0;
      this.#discardingOversizedLine = false;
      this.#lineScanner = undefined;
      reset = true;
    }
    this.#inode = info.ino;
    if (info.size === this.#offset) return reset;
    const handle = await open(this.#path, "r");
    const useShared = !sharedReadBufferBusy;
    if (useShared) sharedReadBufferBusy = true;
    const buffer = useShared
      ? sharedReadBuffer
      : Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, info.size - this.#offset));
    try {
      while (this.#offset < info.size) {
        const chunkStart = this.#offset;
        const toRead = Math.min(buffer.length, info.size - chunkStart);
        const { bytesRead } = await handle.read(buffer, 0, toRead, chunkStart);
        if (bytesRead <= 0) break;
        this.#offset += bytesRead;
        this.#ingestRawChunk(buffer.subarray(0, bytesRead), chunkStart);
      }
    } finally {
      if (useShared) sharedReadBufferBusy = false;
      await handle.close();
    }
    return reset;
  }
}

/** `CLAUDE_CONFIG_DIR` reported by the bridge, else the default `~/.claude`. */
export function claudeConfigDir(reported?: string): string {
  return reported !== undefined && reported.trim().length > 0 ? reported : join(homedir(), ".claude");
}

/** Locates the Session's transcript without re-deriving Claude's project-directory encoding. */
export async function findClaudeTranscript(sessionId: string, configDir: string): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const projects = join(configDir, "projects");
  let names: string[];
  try { names = await readdir(projects); } catch { return undefined; }
  for (const name of names) {
    const candidate = join(projects, name, `${sessionId}.jsonl`);
    try { if ((await stat(candidate)).isFile()) return candidate; } catch { /* not this project */ }
  }
  return undefined;
}

/**
 * Slash commands, their local output and `!` shell runs are stored as user rows wrapped in
 * Claude's own tags. Show what the person ran and what it printed, not the markup.
 * `null` is a recognised row with nothing to show.
 */
function taggedRow(value: string | undefined): Record<string, unknown> | null | undefined {
  if (value === undefined || !value.trimStart().startsWith("<")) return undefined;
  const tag = (name: string): string | undefined => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(value)?.[1];
  const joined = (...parts: (string | undefined)[]): string =>
    parts.flatMap(part => part === undefined ? [] : [part.replace(ANSI, "").trim()]).filter(part => part.length > 0).join("\n");
  const name = tag("command-name")?.trim();
  if (name !== undefined && name.length > 0) {
    const args = tag("command-args")?.trim();
    const command = name.startsWith("/") ? name : `/${name}`;
    return { role: "user", content: clip(args ? `${command} ${args}` : command, BASH_OUTPUT_TEXT_LIMIT) };
  }
  if (tag("local-command-stdout") !== undefined || tag("local-command-stderr") !== undefined) {
    const output = joined(tag("local-command-stdout"), tag("local-command-stderr"));
    return output.length === 0 ? null : { role: "bashExecution", command: "", output: clip(output, BASH_OUTPUT_TEXT_LIMIT) };
  }
  const input = tag("bash-input")?.trim();
  if (input !== undefined) return input.length === 0 ? null : { role: "bashExecution", command: clip(input, BASH_OUTPUT_TEXT_LIMIT), output: "" };
  if (tag("bash-stdout") !== undefined || tag("bash-stderr") !== undefined) {
    const output = joined(tag("bash-stdout"), tag("bash-stderr"));
    return output.length === 0 ? null : { role: "bashExecution", command: "", output: clip(output, BASH_OUTPUT_TEXT_LIMIT) };
  }
  return undefined;
}

// eslint-disable-next-line no-control-regex -- Claude stores colored command output verbatim.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/gu;

function messageEntry(entryId: string, timestamp: string, message: Record<string, unknown>): Omit<RemoteSessionEntry, "parentId"> {
  return { entryId, type: "message", timestamp, data: { message } };
}

function plainText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value.flatMap(block => {
    const item = record(block);
    return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
  });
  return parts.length === 0 ? undefined : parts.join("\n");
}

/** Only known display blocks enter tool details; never serialize their media payloads. */
function toolResultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap(block => {
    const item = record(block);
    if (item?.type === "text" && typeof item.text === "string") return [item.text];
    switch (item?.type) {
      case "image": return ["图片内容暂不可显示"];
      case "audio": return ["音频内容暂不可显示"];
      case "document": case "attachment": return ["附件内容暂不可显示"];
      default: return [];
    }
  }).join("\n");
}

/** Materializes a standalone V8 string so substring slices never pin oversized JSONL parent buffers. */
function detachString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

function safePrefixEnd(value: string, maxUnits: number): number {
  if (value.length <= maxUnits) return value.length;
  const prev = value.charCodeAt(maxUnits - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? Math.max(0, maxUnits - 1) : maxUnits;
}

function clipPlain(value: string, limit: number): string {
  return detachString(value.length <= limit ? value : value.slice(0, safePrefixEnd(value, limit)));
}

function clip(value: string, limit = TOOL_RESULT_PROJECTION_LIMIT): string {
  if (value.length <= limit) return detachString(value);
  return detachString(`${value.slice(0, safePrefixEnd(value, limit))}… [truncated]`);
}

function clipUtf8Bytes(value: string, maxBytes: number): { text: string; originalBytes: number } {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) {
    return { text: bytes.toString("utf8"), originalBytes: bytes.length };
  }
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), originalBytes: bytes.length };
}

/**
 * ADR-0045 / ADR-0104: full tool_use inputs are served from disk on demand by ClaudeSessionHistory.#nativeTool.
 * Keep only bounded scalar fields in the resident transcript projection so multi-MB Write/Edit payloads never pin RAM,
 * while recording true original UTF-8 byte counts for priority summary fields so ToolSummary.omitted stays exact.
 */
function compactToolCallInput(raw: unknown): {
  arguments: unknown;
  inputOriginalBytes?: Record<string, number>;
} {
  if (raw === null || raw === undefined) return { arguments: {} };
  if (typeof raw === "string") return { arguments: clip(raw, TOOL_INPUT_SCALAR_FIELD_LIMIT) };
  if (typeof raw === "number" || typeof raw === "boolean") return { arguments: raw };
  if (typeof raw !== "object" || Array.isArray(raw)) return { arguments: {} };
  const input = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const originalBytesMap: Record<string, number> = {};
  let hasOriginalBytes = false;
  let count = 0;

  for (const key of PRIORITY_TOOL_INPUT_KEYS) {
    if (!Object.hasOwn(input, key)) continue;
    const val = input[key];
    if (typeof val === "string") {
      const clipped = clipUtf8Bytes(val, TOOL_INPUT_SUMMARY_FIELD_BYTES);
      out[key] = clipped.text;
      if (clipped.originalBytes > Buffer.byteLength(clipped.text, "utf8")) {
        originalBytesMap[key] = clipped.originalBytes;
        hasOriginalBytes = true;
      }
      count++;
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[key] = val;
      count++;
    }
  }
  for (const [key, val] of Object.entries(input)) {
    if (count >= TOOL_INPUT_MAX_KEYS) break;
    if (Object.hasOwn(out, key) || key.length > 128) continue;
    if (typeof val === "string") {
      out[detachString(key)] = clip(val, TOOL_INPUT_SCALAR_FIELD_LIMIT);
      count++;
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      out[detachString(key)] = val;
      count++;
    }
  }
  return {
    arguments: out,
    ...(hasOriginalBytes ? { inputOriginalBytes: originalBytesMap } : {}),
  };
}

function record(value: unknown): Row | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? detachString(value) : undefined;
}
