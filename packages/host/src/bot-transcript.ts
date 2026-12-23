import type { Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { sameWorkspaceCwd } from "./workspace-path.js";

export type TranscriptMessage = { role: "user" | "assistant"; text: string };
export type TranscriptAvailability = "verified" | "partial" | "unavailable";
export type NativeTranscript = {
  availability: TranscriptAvailability;
  messages: TranscriptMessage[];
  /** Null clears a stale catalog preview; undefined means the reader has no first-message evidence. */
  firstMessage?: string | null;
  truncated?: boolean;
};

export function transcriptText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content.trim();
  const parts = Array.isArray(content) ? content.flatMap(part => {
    const block = record(part);
    return typeof block.text === "string" && ["text", "Text", "input_text", "output_text"].includes(String(block.type))
      ? [block.text] : [];
  }) : [];
  return (parts.length ? parts.join("\n") : typeof message.text === "string" ? message.text : "").trim();
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function transcriptMessage(value: unknown): TranscriptMessage | undefined {
  const message = record(value);
  if (message.role !== "user" && message.role !== "assistant") return;
  const text = transcriptText(message);
  if (text) return { role: message.role, text };
}

/** Honor existing UTF-16 field limits without splitting a supplementary character. */
export function clipTranscriptText(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  const last = text.charCodeAt(maxUnits - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxUnits - 1 : maxUnits);
}

/** A suffix capped in UTF-8 bytes, including the case of a single oversized reply. */
export function limitTranscript<T extends { text: string }>(messages: readonly T[], limit: number, maxBytes: number) {
  const tail: T[] = [];
  let used = 0;
  let clipped = false;
  for (let i = messages.length - 1; i >= 0 && tail.length < limit; i--) {
    const entry = messages[i]!;
    const size = Buffer.byteLength(entry.text);
    if (used + size > maxBytes) {
      if (tail.length === 0) {
        const bytes = Buffer.from(entry.text);
        let end = maxBytes;
        while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
        tail.push({ ...entry, text: bytes.toString("utf8", 0, end) });
        clipped = true;
      }
      break;
    }
    tail.push(entry);
    used += size;
  }
  return { messages: tail.reverse(), truncated: clipped || tail.length < messages.length };
}

export type TranscriptFileVersion = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;
export const transcriptFileVersion = ({ dev, ino, size, mtimeMs, ctimeMs }: TranscriptFileVersion): TranscriptFileVersion =>
  ({ dev, ino, size, mtimeMs, ctimeMs });
export const sameTranscriptFile = (a: TranscriptFileVersion, b: TranscriptFileVersion): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 16 * 1024 * 1024;

export async function resolveTranscriptPath(file: string, root: string): Promise<string | undefined> {
  const [path, parent] = await Promise.all([realpath(file), realpath(root)]);
  const child = relative(parent, path);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return;
  return path;
}

/** Read bounded regions of one unchanged catalog-selected file; never trust a path from chat. */
export async function readBotJsonl(file: string, root: string, expected?: TranscriptFileVersion): Promise<{
  head: string; tail: string; partial: boolean; version: TranscriptFileVersion; path: string;
} | undefined> {
  const path = await resolveTranscriptPath(file, root);
  if (!path) return;
  const handle = await open(path, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || !before.size || (expected && !sameTranscriptFile(expected, before))) return;
    const read = async (start: number, len: number) => {
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await handle.read(buf, 0, len, start);
      if (bytesRead === len) return buf;
    };
    const start = Math.max(0, before.size - TAIL_BYTES);
    const tail = await read(start, before.size - start);
    const head = start === 0 ? tail?.subarray(0, HEAD_BYTES) : await read(0, Math.min(before.size, HEAD_BYTES));
    if (!head || !tail || !sameTranscriptFile(before, await handle.stat()) ||
        path !== await realpath(file) || !sameTranscriptFile(before, await stat(path))) return;
    const boundary = start > 0 ? tail.indexOf(0x0a) : -1;
    return { head: head.toString("utf8"), tail: tail.subarray(start > 0 && boundary < 0 ? tail.length : boundary + 1).toString("utf8"),
      partial: start > 0, path, version: transcriptFileVersion(before) };
  } finally {
    await handle.close();
  }
}

export function parseTranscriptRow(line: string): Record<string, unknown> | undefined {
  if (!line.trim()) return;
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : undefined;
  } catch { return; }
}

/** Old transcripts may omit embedded identity. An explicit conflicting identity is never ignored. */
export function matchesTranscriptRow(row: Record<string, unknown>, target: { sessionId: string; cwd: string }): boolean {
  return [row.sessionId, row.session_id].every(id => id === undefined || id === target.sessionId) &&
    (row.cwd === undefined || sameWorkspaceCwd(row.cwd, target.cwd));
}
