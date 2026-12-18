import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { clipTranscriptText, matchesTranscriptRow, resolveTranscriptPath, sameTranscriptFile, transcriptFileVersion, type TranscriptFileVersion } from "./bot-transcript.js";

/**
 * Claude Code Session directory read from the native transcripts
 * (`<config>/projects/<project>/<sessionId>.jsonl`). Subagent transcripts live one level
 * deeper and are not Sessions of their own. Only a bounded head and tail of each file are
 * read; a file whose size and mtime are unchanged is not read again.
 */

const SESSION_FILE = /^([A-Za-z0-9][A-Za-z0-9-]{0,127})\.jsonl$/u;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 32 * 1024;
const MAX_SESSIONS = 2_000;
const FIRST_MESSAGE_LIMIT = 500;

export type ClaudeSessionFile = {
  sessionId: string;
  path: string;
  cwd: string;
  name?: string;
  firstMessage?: string;
  createdAt: number;
  modifiedAt: number;
  version: TranscriptFileVersion;
};
type Candidate = { path: string; sessionId: string; projects: string; version: TranscriptFileVersion };
type Cached = { version: TranscriptFileVersion; file: ClaudeSessionFile | undefined };

export class ClaudeSessionCatalog {
  readonly #cache = new Map<string, Cached>();

  /** Newest first, at most 2000; a missing config or projects directory is an empty list. */
  async scan(configDirs: readonly string[], uniqueId?: string): Promise<ClaudeSessionFile[]> {
    const candidates: Candidate[] = [];
    for (const configDir of new Set(configDirs)) {
      const projects = join(configDir, "projects");
      let names: string[];
      try { names = await readdir(projects); } catch (error) {
        if (uniqueId !== undefined && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        continue;
      }
      for (const name of names) {
        let files: string[];
        try { files = await readdir(join(projects, name)); } catch (error) {
          if (uniqueId !== undefined && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
          continue;
        }
        for (const file of files) {
          const sessionId = SESSION_FILE.exec(file)?.[1];
          if (sessionId === undefined || (uniqueId !== undefined && sessionId !== uniqueId)) continue;
          const path = join(projects, name, file);
          try {
            const info = await stat(path);
            if (info.isFile()) candidates.push({ path, sessionId, projects, version: transcriptFileVersion(info) });
          } catch (error) { if (uniqueId !== undefined) throw error; }
        }
      }
    }
    // The display catalog deduplicates IDs. A Bot write affects every copy of an ID,
    // so require one native transcript and re-read its ownership without the display cache.
    if (uniqueId !== undefined) {
      const entry = candidates[0];
      if (!entry || candidates.length !== 1) return [];
      const file = await readSessionFile(entry);
      return file ? [file] : [];
    }
    candidates.sort((a, b) => b.version.mtimeMs - a.version.mtimeMs);
    const sessions: ClaudeSessionFile[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (sessions.length >= MAX_SESSIONS) break;
      if (seen.has(candidate.sessionId)) continue;
      const file = await this.#read(candidate);
      if (file === undefined) continue;
      seen.add(candidate.sessionId);
      sessions.push(file);
    }
    const live = new Set(candidates.map(candidate => candidate.path));
    for (const path of this.#cache.keys()) if (!live.has(path)) this.#cache.delete(path);
    return sessions;
  }

  async find(sessionId: string, configDirs: readonly string[]): Promise<ClaudeSessionFile | undefined> {
    return (await this.scan(configDirs)).find(file => file.sessionId === sessionId);
  }

  async #read(candidate: Candidate): Promise<ClaudeSessionFile | undefined> {
    const cached = this.#cache.get(candidate.path);
    if (cached !== undefined && sameTranscriptFile(cached.version, candidate.version)) return cached.file;
    let file: ClaudeSessionFile | undefined;
    try { file = await readSessionFile(candidate); }
    catch { file = undefined; }
    this.#cache.set(candidate.path, { version: candidate.version, file });
    return file;
  }
}

const sharedHeadBuffer = Buffer.allocUnsafe(HEAD_BYTES);
const sharedTailBuffer = Buffer.allocUnsafe(TAIL_BYTES);
let sharedCatalogBuffersBusy = false;

async function readSessionFile(candidate: Candidate): Promise<ClaudeSessionFile | undefined> {
  const { sessionId, version } = candidate;
  const { size, mtimeMs } = version;
  const path = await resolveTranscriptPath(candidate.path, candidate.projects).catch(() => undefined);
  if (!path || basename(path) !== `${sessionId}.jsonl`) return;
  const handle = await open(path, "r");
  const useShared = !sharedCatalogBuffersBusy;
  if (useShared) sharedCatalogBuffersBusy = true;
  let head: string;
  let tail = "";
  try {
    if (!sameTranscriptFile(version, await handle.stat())) return;
    const headLen = Math.min(size, HEAD_BYTES);
    const headBuffer = useShared ? sharedHeadBuffer : Buffer.allocUnsafe(headLen);
    const { bytesRead } = await handle.read(headBuffer, 0, headLen, 0);
    head = headBuffer.toString("utf8", 0, bytesRead);
    if (size > HEAD_BYTES) {
      const length = Math.min(TAIL_BYTES, size - HEAD_BYTES);
      const tailBuffer = useShared ? sharedTailBuffer : Buffer.allocUnsafe(length);
      const read = await handle.read(tailBuffer, 0, length, size - length);
      tail = tailBuffer.toString("utf8", 0, read.bytesRead);
    }
    if (!sameTranscriptFile(version, await handle.stat())) return;
  } finally {
    if (useShared) sharedCatalogBuffersBusy = false;
    await handle.close();
  }
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let firstMessage: string | undefined;
  let aiTitle: string | undefined;
  let customTitle: string | undefined;
  let conversation = false, mismatch = false;
  const visitRow = (row: Record<string, unknown>): void => {
    if (row.isSidechain === true) return;
    if (cwd === undefined && typeof row.cwd === "string" && row.cwd.length > 0) cwd = row.cwd;
    if (!matchesTranscriptRow(row, { sessionId, cwd: cwd ?? "" })) { mismatch = true; return; }
    if (row.type === "custom-title" && typeof row.customTitle === "string" && row.customTitle.trim()) customTitle = row.customTitle.trim();
    if (row.type === "ai-title" && typeof row.aiTitle === "string" && row.aiTitle.trim()) aiTitle = row.aiTitle.trim();
    if (createdAt === undefined && typeof row.timestamp === "string") {
      const parsed = Date.parse(row.timestamp);
      if (Number.isSafeInteger(parsed) && parsed > 0) createdAt = parsed;
    }
    if (row.type === "user" || row.type === "assistant") conversation = true;
    if (firstMessage === undefined && row.type === "user" && row.isMeta !== true && row.isCompactSummary !== true) {
      firstMessage = userText(row.message);
    }
  };
  // A cut-off first or last line is not JSON and is skipped by the parser below.
  visitRows(head, visitRow);
  if (tail.length > 0) visitRows(tail, visitRow);
  if (cwd === undefined || !conversation || mismatch) return undefined;
  const name = (customTitle ?? aiTitle)?.slice(0, 256);
  return {
    sessionId, path: candidate.path, cwd, version,
    ...(name === undefined ? {} : { name }),
    ...(firstMessage === undefined ? {} : { firstMessage }),
    createdAt: Math.round(createdAt ?? mtimeMs),
    // Integer milliseconds: Windows mtimes carry fractions the apps' Long decoders reject.
    modifiedAt: Math.round(mtimeMs),
  };
}

function visitRows(text: string, visitor: (row: Record<string, unknown>) => void): void {
  let cursor = 0;
  while (cursor <= text.length) {
    const nl = text.indexOf("\n", cursor);
    const line = nl < 0 ? text.slice(cursor) : text.slice(cursor, nl);
    if (line.trim().length > 0) {
      try {
        const value: unknown = JSON.parse(line);
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          visitor(value as Record<string, unknown>);
        }
      } catch { /* ignore truncated or invalid line */ }
    }
    if (nl < 0) break;
    cursor = nl + 1;
  }
}

/** Plain prompt text; tool results and Claude's tagged command rows are not a first message. */
function userText(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const content = (message as Record<string, unknown>).content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(block => typeof block === "object" && block !== null && (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string" ? [(block as Record<string, unknown>).text as string] : []).join("\n")
    : "";
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith("<")) {
    const command = /<command-name>([\s\S]*?)<\/command-name>/u.exec(trimmed)?.[1]?.trim();
    if (command === undefined || command.length === 0) return undefined;
    const args = /<command-args>([\s\S]*?)<\/command-args>/u.exec(trimmed)?.[1]?.trim();
    return clipTranscriptText(`${command.startsWith("/") ? command : `/${command}`}${args ? ` ${args}` : ""}`, FIRST_MESSAGE_LIMIT);
  }
  return clipTranscriptText(trimmed, FIRST_MESSAGE_LIMIT);
}

/**
 * Claude Code has no archive of its own. Orbis keeps the archived Session ids beside its
 * other Host state; the transcripts are never moved or rewritten.
 */
export class ClaudeArchiveStore {
  readonly #path: string;
  #write: Promise<void> = Promise.resolve();

  constructor(path: string) { this.#path = path; }

  async archived(): Promise<ReadonlySet<string>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#path, "utf8"));
      const list = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).sessionIds : undefined;
      if (!Array.isArray(list) || !list.every(id => typeof id === "string" && SESSION_FILE.test(`${id}.jsonl`))) {
        throw new Error("Claude 归档索引无法核对");
      }
      return new Set<string>(list);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
      throw error;
    }
  }

  async set(sessionId: string, archived: boolean, requireCurrent?: () => void | Promise<void>): Promise<void> {
    // A failed write must not appear as a confirmed change in the next catalog read.
    const write = this.#write.then(async () => {
      const ids = new Set(await this.archived());
      if (archived === ids.has(sessionId)) return;
      if (archived) ids.add(sessionId); else ids.delete(sessionId);
      const content = `${JSON.stringify({ version: 1, sessionIds: [...ids].sort() })}\n`;
      await mkdir(dirname(this.#path), { recursive: true });
      const temporary = `${this.#path}.${process.pid}.tmp`;
      await writeFile(temporary, content, { mode: 0o600 });
      await requireCurrent?.();
      await rename(temporary, this.#path);
    });
    this.#write = write.catch(() => undefined);
    await write;
  }
}
