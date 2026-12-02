import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RemoteSessionEntry } from "@orbis/protocol";

/**
 * Claude Code's native transcript (`<config>/projects/<project>/<sessionId>.jsonl`) is the
 * persistent history authority (ADR-0033 §3). This module projects its rows into the
 * standard entry shape; it never writes the file and never infers identity from text.
 */

const TOOL_RESULT_TEXT_LIMIT = 256 * 1024;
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
    if (typeof row.cwd === "string" && row.cwd.length > 0 && row.isSidechain !== true) this.facts.cwd = row.cwd;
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
          content: [{ type: "text", text: clip(toolResultText(item.content)) }], isError: item.is_error === true, timestamp: at }));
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
          this.#toolNames.set(item.id, item.name);
          return [{ type: "toolCall", id: item.id, name: item.name, arguments: item.input ?? {} }];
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
        ...(typeof url === "string" && url.length <= 2048 ? { url } : {}),
        ...(typeof citation.title === "string" ? { title: citation.title.slice(0, 256) } : {}),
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
const sharedReadBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
let sharedReadBufferBusy = false;

function extractOversizedRowAnchors(prefix: string): { uuid?: string; parentUuid?: string } {
  const uuidMatch = /"uuid"\s*:\s*"([^"\\]{1,256})"/u.exec(prefix);
  const parentMatch = /"parentUuid"\s*:\s*"([^"\\]{1,256})"/u.exec(prefix);
  return {
    ...(uuidMatch?.[1] === undefined ? {} : { uuid: uuidMatch[1] }),
    ...(parentMatch?.[1] === undefined ? {} : { parentUuid: parentMatch[1] }),
  };
}

export class ClaudeTranscriptReader {
  readonly #path: string;
  readonly #maxPendingLineBytes: number;
  #projection = new ClaudeTranscriptProjection();
  #offset = 0;
  #pending = "";
  #decoder = new StringDecoder("utf8");
  #discardingOversizedLine = false;
  #inode: number | undefined;

  constructor(path: string, maxPendingLineBytes = DEFAULT_MAX_PENDING_LINE_BYTES) {
    this.#path = path;
    this.#maxPendingLineBytes = Math.max(4096, maxPendingLineBytes);
  }
  get path(): string { return this.#path; }
  get projection(): ClaudeTranscriptProjection { return this.#projection; }

  #pushLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) return;
    let row: unknown;
    try { row = JSON.parse(line); } catch { return; }
    const value = record(row);
    if (value !== undefined) this.#projection.push(value);
  }

  /** Returns true when previously read entries were discarded (the source must re-baseline). */
  async read(): Promise<boolean> {
    const info = await stat(this.#path);
    let reset = false;
    if (info.size < this.#offset || (this.#inode !== undefined && info.ino !== this.#inode)) {
      this.#projection = new ClaudeTranscriptProjection();
      this.#offset = 0;
      this.#pending = "";
      this.#decoder = new StringDecoder("utf8");
      this.#discardingOversizedLine = false;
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
        const toRead = Math.min(buffer.length, info.size - this.#offset);
        const { bytesRead } = await handle.read(buffer, 0, toRead, this.#offset);
        if (bytesRead <= 0) break;
        this.#offset += bytesRead;
        const decoded = this.#decoder.write(buffer.subarray(0, bytesRead));
        let cursor = 0;
        let nl = decoded.indexOf("\n", cursor);
        while (nl >= 0) {
          if (this.#discardingOversizedLine) {
            this.#discardingOversizedLine = false;
            this.#pending = "";
          } else {
            const segment = decoded.slice(cursor, nl);
            const line = this.#pending.length > 0 ? this.#pending + segment : segment;
            this.#pending = "";
            this.#pushLine(line);
          }
          cursor = nl + 1;
          nl = decoded.indexOf("\n", cursor);
        }
        if (cursor < decoded.length && !this.#discardingOversizedLine) {
          this.#pending += decoded.slice(cursor);
          if (this.#pending.length > this.#maxPendingLineBytes) {
            const anchors = extractOversizedRowAnchors(this.#pending.slice(0, 16_384));
            this.#projection.linkSkippedRow(anchors.uuid, anchors.parentUuid);
            this.#pending = "";
            this.#discardingOversizedLine = true;
          }
        }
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
    return { role: "user", content: args ? `${command} ${args}` : command };
  }
  if (tag("local-command-stdout") !== undefined || tag("local-command-stderr") !== undefined) {
    const output = joined(tag("local-command-stdout"), tag("local-command-stderr"));
    return output.length === 0 ? null : { role: "bashExecution", command: "", output };
  }
  const input = tag("bash-input")?.trim();
  if (input !== undefined) return input.length === 0 ? null : { role: "bashExecution", command: input, output: "" };
  if (tag("bash-stdout") !== undefined || tag("bash-stderr") !== undefined) {
    const output = joined(tag("bash-stdout"), tag("bash-stderr"));
    return output.length === 0 ? null : { role: "bashExecution", command: "", output: clip(output) };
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

function clip(value: string): string {
  return value.length <= TOOL_RESULT_TEXT_LIMIT ? value : `${value.slice(0, TOOL_RESULT_TEXT_LIMIT)}… [truncated]`;
}

function record(value: unknown): Row | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;
}
