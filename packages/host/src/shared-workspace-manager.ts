import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import {
  SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES,
  SHARED_WORKSPACE_DEFAULT_LIST_LIMIT,
  SHARED_WORKSPACE_DEFAULT_TEXT_MAX_BYTES,
  SHARED_WORKSPACE_MAX_WRITE_BYTES,
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
  type SharedWorkspaceContentEncoding,
  type SharedWorkspaceEntry,
  type SharedWorkspaceListResultMessage,
  type SharedWorkspacePreviewKind,
  type SharedWorkspaceReadFileResultMessage,
  type SharedWorkspaceRenameResultMessage,
  type SharedWorkspaceRoot,
  type SharedWorkspaceRootsResultMessage,
  type SharedWorkspaceWriteFileResultMessage,
} from "@orbis/protocol";

const execFileAsync = promisify(execFile);

export const SHARED_WORKSPACES_FILE = "shared-workspaces.json";

/** Max symlinks probed per directory listing so pathological symlink farms cannot stall Host I/O. */
const MAX_SYMLINK_PROBES_PER_LIST = 256;
/** Batch concurrency when stat-ing visible page entries. */
const STAT_BATCH_CONCURRENCY = 32;
/** Max source file size eligible for Host-side thumbnail downsampling (16 MB). */
const MAX_THUMBNAIL_SOURCE_BYTES = 16 * 1024 * 1024;
/** Small raster images below 96 KB are already tiny enough to send without spawning a resizer. */
const DIRECT_THUMBNAIL_PASSTHROUGH_BYTES = 96 * 1024;
/** Fallback ceiling when no OS thumbnailer (`sips`) is available on non-macOS hosts. */
const FALLBACK_THUMBNAIL_MAX_BYTES = 256 * 1024;
/** Bounded in-memory LRU for generated thumbnails (~12-25 KB each). */
const MAX_CACHED_THUMBNAILS = 128;
/** Max concurrent Host thumbnail resize subprocesses. */
const MAX_CONCURRENT_THUMBNAIL_JOBS = 2;
/** Head/tail excerpt sizes when previewing oversized UTF-8 text/log files without loading the whole file. */
const LARGE_TEXT_HEAD_BYTES = 64 * 1024;
const LARGE_TEXT_TAIL_BYTES = 32 * 1024;

type PersistedRoot = {
  id: string;
  name: string;
  path: string;
  enabled: boolean;
  readOnly: boolean;
};

type PersistedState = {
  version: 1;
  roots: PersistedRoot[];
};

export type SharedWorkspaceRootPatch = {
  name?: string;
  enabled?: boolean;
  readOnly?: boolean;
};

type CachedThumbnail = {
  mimeType: string;
  base64: string;
  byteLength: number;
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
};

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".json5", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".swift", ".kt", ".kts", ".java", ".cpp", ".cc", ".c", ".h", ".hpp",
  ".py", ".rb", ".go", ".rs", ".sh", ".bash", ".zsh", ".css", ".scss", ".less", ".xml", ".sql", ".csv", ".log",
  ".qml", ".gradle", ".properties", ".env", ".gitignore", ".dockerfile",
]);

function classifyFile(fileName: string): { mimeType?: string; previewKind: SharedWorkspacePreviewKind } {
  const ext = extname(fileName).toLowerCase();
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime !== undefined) {
    return { mimeType: imageMime, previewKind: "image" };
  }
  if (ext === ".pdf") {
    return { mimeType: "application/pdf", previewKind: "pdf" };
  }
  if (ext === ".html" || ext === ".htm") {
    return { mimeType: "text/html; charset=utf-8", previewKind: "html" };
  }
  if (TEXT_EXTENSIONS.has(ext) || fileName.toLowerCase() === "dockerfile" || fileName.toLowerCase() === "makefile") {
    return { mimeType: "text/plain; charset=utf-8", previewKind: "text" };
  }
  return { previewKind: "none" };
}

function isInsideOrSame(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function normalizeRelPathSegments(relPath: string): string[] | null {
  const trimmed = relPath.trim();
  if (trimmed === "" || trimmed === "/") return [];
  if (trimmed.includes("\0") || trimmed.includes("\\")) return null;
  const rawSegments = trimmed.replace(/^\/+|\/+$/gu, "").split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === "." || segment === "..") return null;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/u.test(segment)) return null;
    segments.push(segment);
  }
  return segments;
}

function isValidSingleSegmentName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 255) return false;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return false;
  return true;
}

async function readLargeTextExcerpt(filePath: string, totalSize: number): Promise<string | null> {
  const handle = await open(filePath, "r");
  try {
    const headLen = Math.min(LARGE_TEXT_HEAD_BYTES, totalSize);
    const headBuf = Buffer.alloc(headLen);
    const headRead = await handle.read(headBuf, 0, headLen, 0);
    const headSlice = headBuf.subarray(0, headRead.bytesRead);
    if (headSlice.includes(0)) return null;

    const tailOffset = Math.max(headRead.bytesRead, totalSize - LARGE_TEXT_TAIL_BYTES);
    const tailLen = Math.max(0, totalSize - tailOffset);
    let tailSlice: Buffer = Buffer.alloc(0);
    if (tailLen > 0) {
      const tailBuf = Buffer.alloc(tailLen);
      const tailRead = await handle.read(tailBuf, 0, tailLen, tailOffset);
      tailSlice = tailBuf.subarray(0, tailRead.bytesRead);
      if (tailSlice.includes(0)) return null;
    }

    const decoder = new TextDecoder("utf-8", { fatal: false });
    const headText = decoder.decode(headSlice);
    if (tailSlice.byteLength === 0) return headText;
    const omittedKb = Math.max(1, Math.round((tailOffset - headRead.bytesRead) / 1024));
    const tailText = decoder.decode(tailSlice);
    return `${headText}\n\n… [文件较大，中间已省略约 ${omittedKb} KB，点击右上角下载可获取完整文件] …\n\n${tailText}`;
  } finally {
    await handle.close();
  }
}

export class SharedWorkspaceManager {
  readonly #stateFile: string;
  #roots: PersistedRoot[] = [];
  #loaded = false;
  #loadPromise: Promise<void> | undefined;
  readonly #listeners = new Set<(roots: SharedWorkspaceRoot[]) => void>();
  readonly #thumbnailCache = new Map<string, CachedThumbnail>();
  #activeThumbJobs = 0;
  readonly #thumbWaiters: Array<() => void> = [];

  constructor(stateDir: string) {
    this.#stateFile = join(stateDir, SHARED_WORKSPACES_FILE);
  }

  subscribe(listener: (roots: SharedWorkspaceRoot[]) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async #withThumbSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.#activeThumbJobs >= MAX_CONCURRENT_THUMBNAIL_JOBS) {
      await new Promise<void>(resolve => {
        this.#thumbWaiters.push(resolve);
      });
    }
    this.#activeThumbJobs += 1;
    try {
      return await work();
    } finally {
      this.#activeThumbJobs -= 1;
      const next = this.#thumbWaiters.shift();
      next?.();
    }
  }

  #rememberThumbnail(key: string, value: CachedThumbnail): void {
    if (this.#thumbnailCache.has(key)) {
      this.#thumbnailCache.delete(key);
    }
    this.#thumbnailCache.set(key, value);
    while (this.#thumbnailCache.size > MAX_CACHED_THUMBNAILS) {
      const oldest = this.#thumbnailCache.keys().next();
      if (oldest.done) break;
      this.#thumbnailCache.delete(oldest.value);
    }
  }

  async #notifyChanged(): Promise<void> {
    if (this.#listeners.size === 0) return;
    const enabledRoots = await this.listRoots({ includeDisabled: false });
    for (const listener of this.#listeners) {
      try {
        listener(enabledRoots);
      } catch {
        // Listener errors must not break persistence callers.
      }
    }
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loadPromise) {
      this.#loadPromise = (async () => {
        try {
          const raw = await readFile(this.#stateFile, "utf8");
          const parsed = JSON.parse(raw) as { roots?: unknown };
          if (Array.isArray(parsed.roots)) {
            this.#roots = parsed.roots
              .filter(
                (item): item is { id: string; name: string; path: string; enabled?: boolean; readOnly: boolean } => {
                  if (!item || typeof item !== "object") return false;
                  const rec = item as Record<string, unknown>;
                  return (
                    typeof rec.id === "string" && rec.id.length > 0 &&
                    typeof rec.name === "string" && rec.name.length > 0 &&
                    typeof rec.path === "string" && rec.path.length > 0 &&
                    typeof rec.readOnly === "boolean"
                  );
                },
              )
              .map(item => ({
                id: item.id,
                name: item.name,
                path: item.path,
                enabled: item.enabled !== false,
                readOnly: item.readOnly,
              }));
          }
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== "ENOENT") {
            this.#roots = [];
          }
        }
        this.#loaded = true;
      })();
    }
    await this.#loadPromise;
  }

  async #persist(): Promise<void> {
    const dir = dirname(this.#stateFile);
    await mkdir(dir, { recursive: true });
    const tmpFile = `${this.#stateFile}.${process.pid}.${Date.now()}.tmp`;
    const payload: PersistedState = { version: 1, roots: this.#roots };
    await writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpFile, this.#stateFile);
  }

  async listRoots(options?: { includeDisabled?: boolean }): Promise<SharedWorkspaceRoot[]> {
    await this.#ensureLoaded();
    const includeDisabled = options?.includeDisabled === true;
    const results: SharedWorkspaceRoot[] = [];
    for (const root of this.#roots) {
      if (!includeDisabled && !root.enabled) continue;
      let available = false;
      try {
        const info = await stat(root.path);
        available = info.isDirectory();
      } catch {
        available = false;
      }
      results.push({
        id: root.id,
        name: root.name,
        path: root.path,
        enabled: root.enabled,
        readOnly: root.readOnly,
        available,
      });
    }
    return results;
  }

  async addRoot(folderPath: string, customName?: string, readOnly = true): Promise<SharedWorkspaceRoot> {
    await this.#ensureLoaded();
    const trimmedPath = folderPath.trim();
    if (!trimmedPath) {
      throw new Error("文件夹路径不能为空");
    }
    const canonicalPath = await realpath(trimmedPath);
    const info = await stat(canonicalPath);
    if (!info.isDirectory()) {
      throw new Error("只能将文件夹添加为共享工作区");
    }

    const existing = this.#roots.find(r => r.path === canonicalPath);
    if (existing) {
      let mutated = false;
      if (!existing.enabled) {
        existing.enabled = true;
        mutated = true;
      }
      if (customName && customName.trim() && existing.name !== customName.trim()) {
        existing.name = customName.trim().slice(0, 256);
        mutated = true;
      }
      if (mutated) {
        await this.#persist();
        await this.#notifyChanged();
      }
      return { ...existing, available: true };
    }

    const derivedName = (customName?.trim() || basename(canonicalPath) || canonicalPath).slice(0, 256);
    const root: PersistedRoot = {
      id: `ws-${randomBytes(6).toString("hex")}`,
      name: derivedName,
      path: canonicalPath,
      enabled: true,
      readOnly,
    };
    this.#roots.push(root);
    await this.#persist();
    await this.#notifyChanged();
    return { ...root, available: true };
  }

  async updateRoot(rootId: string, patch: SharedWorkspaceRootPatch): Promise<SharedWorkspaceRoot> {
    await this.#ensureLoaded();
    const target = this.#roots.find(r => r.id === rootId);
    if (!target) {
      throw new Error("未找到对应的共享目录");
    }
    let changed = false;
    if (typeof patch.name === "string" && patch.name.trim()) {
      const nextName = patch.name.trim().slice(0, 256);
      if (target.name !== nextName) {
        target.name = nextName;
        changed = true;
      }
    }
    if (typeof patch.enabled === "boolean" && target.enabled !== patch.enabled) {
      target.enabled = patch.enabled;
      changed = true;
    }
    if (typeof patch.readOnly === "boolean" && target.readOnly !== patch.readOnly) {
      target.readOnly = patch.readOnly;
      changed = true;
    }
    if (changed) {
      await this.#persist();
      await this.#notifyChanged();
    }
    let available = false;
    try {
      available = (await stat(target.path)).isDirectory();
    } catch {
      available = false;
    }
    return { ...target, available };
  }

  async removeRoot(rootId: string): Promise<boolean> {
    await this.#ensureLoaded();
    const before = this.#roots.length;
    this.#roots = this.#roots.filter(r => r.id !== rootId);
    if (this.#roots.length === before) return false;
    await this.#persist();
    await this.#notifyChanged();
    return true;
  }

  async handleRootsRead(requestId: string): Promise<SharedWorkspaceRootsResultMessage> {
    try {
      const roots = await this.listRoots({ includeDisabled: false });
      return {
        type: "host.shared_workspace.roots.result",
        requestId,
        ok: true,
        roots,
      };
    } catch (error) {
      return {
        type: "host.shared_workspace.roots.result",
        requestId,
        ok: false,
        roots: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async handleList(
    requestId: string,
    rootId: string,
    relPath: string,
    query?: string,
  ): Promise<SharedWorkspaceListResultMessage> {
    await this.#ensureLoaded();
    const trimmedQuery = query?.trim().slice(0, 256) ?? "";
    const lowerQuery = trimmedQuery.toLowerCase();
    const queryEcho = trimmedQuery ? { query: trimmedQuery } : {};

    const root = this.#roots.find(r => r.id === rootId && r.enabled);
    if (!root) {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        ...queryEcho,
        entries: [],
        error: "未找到对应的共享目录",
      };
    }

    const segments = normalizeRelPathSegments(relPath);
    if (segments === null) {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        ...queryEcho,
        entries: [],
        error: "路径不合法",
      };
    }

    try {
      const rootReal = await realpath(root.path);
      const targetReal = await realpath(join(rootReal, ...segments));
      if (!isInsideOrSame(rootReal, targetReal)) {
        return {
          type: "host.shared_workspace.list.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          ...queryEcho,
          entries: [],
          error: "路径超出共享目录范围",
        };
      }

      const targetStat = await stat(targetReal);
      if (!targetStat.isDirectory()) {
        return {
          type: "host.shared_workspace.list.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          ...queryEcho,
          entries: [],
          error: "目标不是文件夹",
        };
      }

      const dirents = await readdir(targetReal, { withFileTypes: true });

      type Candidate = {
        name: string;
        kind: "directory" | "file";
        statTarget: string;
        preStat?: import("node:fs").Stats;
      };

      const candidates: Candidate[] = [];
      let symlinkProbes = 0;

      for (const dirent of dirents) {
        if (lowerQuery && !dirent.name.toLowerCase().includes(lowerQuery)) {
          continue;
        }
        const entryFull = join(targetReal, dirent.name);
        if (dirent.isDirectory()) {
          candidates.push({ name: dirent.name, kind: "directory", statTarget: entryFull });
        } else if (dirent.isFile()) {
          candidates.push({ name: dirent.name, kind: "file", statTarget: entryFull });
        } else if (dirent.isSymbolicLink() && symlinkProbes < MAX_SYMLINK_PROBES_PER_LIST) {
          symlinkProbes += 1;
          try {
            const symReal = await realpath(entryFull);
            if (!isInsideOrSame(rootReal, symReal)) continue;
            const symStat = await stat(symReal);
            if (symStat.isDirectory()) {
              candidates.push({ name: dirent.name, kind: "directory", statTarget: symReal, preStat: symStat });
            } else if (symStat.isFile()) {
              candidates.push({ name: dirent.name, kind: "file", statTarget: symReal, preStat: symStat });
            }
          } catch {
            continue;
          }
        }
      }

      candidates.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      });

      const totalEntries = candidates.length;
      const truncated = totalEntries > SHARED_WORKSPACE_DEFAULT_LIST_LIMIT;
      const pageCandidates = truncated ? candidates.slice(0, SHARED_WORKSPACE_DEFAULT_LIST_LIMIT) : candidates;

      // Stat only the visible slice (at most 200 items) in bounded parallel batches, never child directories.
      const entries: SharedWorkspaceEntry[] = [];
      for (let offset = 0; offset < pageCandidates.length; offset += STAT_BATCH_CONCURRENCY) {
        const chunk = pageCandidates.slice(offset, offset + STAT_BATCH_CONCURRENCY);
        const resolved = await Promise.all(
          chunk.map(async (candidate): Promise<SharedWorkspaceEntry | null> => {
            try {
              const entryStat = candidate.preStat ?? await stat(candidate.statTarget);
              const entryRel = [...segments, candidate.name].join("/");
              if (candidate.kind === "directory") {
                return {
                  name: candidate.name,
                  relPath: entryRel,
                  kind: "directory",
                  sizeBytes: 0,
                  modifiedAtMs: Math.max(0, Math.round(entryStat.mtimeMs)),
                  previewKind: "none",
                };
              }
              const { mimeType, previewKind } = classifyFile(candidate.name);
              return {
                name: candidate.name,
                relPath: entryRel,
                kind: "file",
                sizeBytes: Math.max(0, entryStat.size),
                modifiedAtMs: Math.max(0, Math.round(entryStat.mtimeMs)),
                ...(mimeType ? { mimeType } : {}),
                previewKind,
              };
            } catch {
              return null;
            }
          }),
        );
        for (const item of resolved) {
          if (item !== null) entries.push(item);
        }
      }

      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: true,
        rootId,
        relPath: segments.join("/"),
        ...queryEcho,
        entries,
        totalEntries,
        ...(truncated ? { truncated: true } : {}),
      };
    } catch {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        ...queryEcho,
        entries: [],
        error: "目录不可读或已移除",
      };
    }
  }

  async #readThumbnail(
    requestId: string,
    rootId: string,
    normalizedRel: string,
    targetReal: string,
    name: string,
    mimeType: string | undefined,
    infoSize: number,
    modifiedAtMs: number,
    maxPx: number,
  ): Promise<SharedWorkspaceReadFileResultMessage> {
    if (infoSize <= 0 || infoSize > MAX_THUMBNAIL_SOURCE_BYTES) {
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: false,
        rootId,
        relPath: normalizedRel,
        name,
        ...(mimeType ? { mimeType } : {}),
        previewKind: "image",
        sizeBytes: infoSize,
        modifiedAtMs,
        tooLarge: true,
        error: "原图较大，点开可查看完整图片",
      };
    }

    const clampedPx = Math.max(64, Math.min(512, Math.round(maxPx)));
    const cacheKey = `${targetReal}:${modifiedAtMs}:${clampedPx}`;
    const cached = this.#thumbnailCache.get(cacheKey);
    if (cached !== undefined) {
      this.#rememberThumbnail(cacheKey, cached);
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: true,
        rootId,
        relPath: normalizedRel,
        name,
        mimeType: cached.mimeType,
        previewKind: "image",
        sizeBytes: cached.byteLength,
        modifiedAtMs,
        encoding: "base64",
        content: cached.base64,
      };
    }

    const ext = extname(name).toLowerCase();
    // Already compact raster image: return directly with zero subprocess overhead.
    if (ext !== ".svg" && infoSize <= DIRECT_THUMBNAIL_PASSTHROUGH_BYTES) {
      const raw = await readFile(targetReal);
      const resolvedMime = mimeType ?? "image/png";
      const entry: CachedThumbnail = {
        mimeType: resolvedMime,
        base64: raw.toString("base64"),
        byteLength: raw.byteLength,
      };
      this.#rememberThumbnail(cacheKey, entry);
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: true,
        rootId,
        relPath: normalizedRel,
        name,
        mimeType: resolvedMime,
        previewKind: "image",
        sizeBytes: entry.byteLength,
        modifiedAtMs,
        encoding: "base64",
        content: entry.base64,
      };
    }

    // macOS built-in `sips` turns multi-MB screenshots/photos into ~12-25 KB JPEGs in ~20ms.
    if (process.platform === "darwin" && ext !== ".svg") {
      const tmpOut = join(tmpdir(), `orbis-sw-thumb-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.jpg`);
      try {
        const generated = await this.#withThumbSlot(async () => {
          await execFileAsync(
            "/usr/bin/sips",
            ["-Z", String(clampedPx), "-s", "format", "jpeg", "-s", "formatOptions", "72", targetReal, "--out", tmpOut],
            { timeout: 4_000 },
          );
          return await readFile(tmpOut);
        });
        if (generated.byteLength > 0 && generated.byteLength <= SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES) {
          const entry: CachedThumbnail = {
            mimeType: "image/jpeg",
            base64: generated.toString("base64"),
            byteLength: generated.byteLength,
          };
          this.#rememberThumbnail(cacheKey, entry);
          return {
            type: "host.shared_workspace.read_file.result",
            requestId,
            ok: true,
            rootId,
            relPath: normalizedRel,
            name,
            mimeType: entry.mimeType,
            previewKind: "image",
            sizeBytes: entry.byteLength,
            modifiedAtMs,
            encoding: "base64",
            content: entry.base64,
          };
        }
      } catch {
        // Fall through to compact-file check below.
      } finally {
        await rm(tmpOut, { force: true }).catch(() => undefined);
      }
    }

    // Non-macOS or unsupported format: only send inline if reasonably small so weak links never clog.
    if (ext !== ".svg" && infoSize <= FALLBACK_THUMBNAIL_MAX_BYTES) {
      const raw = await readFile(targetReal);
      const resolvedMime = mimeType ?? "image/png";
      const entry: CachedThumbnail = {
        mimeType: resolvedMime,
        base64: raw.toString("base64"),
        byteLength: raw.byteLength,
      };
      this.#rememberThumbnail(cacheKey, entry);
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: true,
        rootId,
        relPath: normalizedRel,
        name,
        mimeType: resolvedMime,
        previewKind: "image",
        sizeBytes: entry.byteLength,
        modifiedAtMs,
        encoding: "base64",
        content: entry.base64,
      };
    }

    return {
      type: "host.shared_workspace.read_file.result",
      requestId,
      ok: false,
      rootId,
      relPath: normalizedRel,
      name,
      ...(mimeType ? { mimeType } : {}),
      previewKind: "image",
      sizeBytes: infoSize,
      modifiedAtMs,
      tooLarge: true,
      error: "原图较大，点开可查看完整图片",
    };
  }

  async handleReadFile(
    requestId: string,
    rootId: string,
    relPath: string,
    requestedMaxBytes?: number,
    thumbnailMaxPx?: number,
  ): Promise<SharedWorkspaceReadFileResultMessage> {
    await this.#ensureLoaded();
    const root = this.#roots.find(r => r.id === rootId && r.enabled);
    if (!root) {
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "未找到对应的共享目录",
      };
    }

    const segments = normalizeRelPathSegments(relPath);
    if (segments === null || segments.length === 0) {
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "文件路径不合法",
      };
    }

    try {
      const rootReal = await realpath(root.path);
      const targetReal = await realpath(join(rootReal, ...segments));
      if (!isInsideOrSame(rootReal, targetReal)) {
        return {
          type: "host.shared_workspace.read_file.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "文件路径超出共享目录范围",
        };
      }

      const info = await stat(targetReal);
      if (!info.isFile()) {
        return {
          type: "host.shared_workspace.read_file.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "目标不是文件",
        };
      }

      const name = segments.at(-1)!;
      const normalizedRel = segments.join("/");
      const modifiedAtMs = Math.max(0, Math.round(info.mtimeMs));
      const { mimeType, previewKind } = classifyFile(name);

      if (thumbnailMaxPx !== undefined && previewKind === "image") {
        return await this.#readThumbnail(
          requestId,
          rootId,
          normalizedRel,
          targetReal,
          name,
          mimeType,
          info.size,
          modifiedAtMs,
          thumbnailMaxPx,
        );
      }

      const isTextLike = previewKind === "text" || previewKind === "html";
      const defaultLimit = isTextLike ? SHARED_WORKSPACE_DEFAULT_TEXT_MAX_BYTES : SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES;
      const limit = Math.min(requestedMaxBytes ?? defaultLimit, SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES);

      if (info.size > limit) {
        // Oversized UTF-8 text/log files: stream only a 96 KB head+tail excerpt so logs open instantly without full download.
        if (isTextLike && requestedMaxBytes === undefined) {
          const excerpt = await readLargeTextExcerpt(targetReal, info.size).catch(() => null);
          if (excerpt !== null) {
            return {
              type: "host.shared_workspace.read_file.result",
              requestId,
              ok: true,
              rootId,
              relPath: normalizedRel,
              name,
              ...(mimeType ? { mimeType } : {}),
              previewKind,
              sizeBytes: info.size,
              modifiedAtMs,
              encoding: "utf8",
              content: excerpt,
              truncated: true,
            };
          }
        }

        return {
          type: "host.shared_workspace.read_file.result",
          requestId,
          ok: false,
          rootId,
          relPath: normalizedRel,
          name,
          ...(mimeType ? { mimeType } : {}),
          previewKind,
          sizeBytes: info.size,
          modifiedAtMs,
          tooLarge: true,
          error: "文件较大，可通过分片通道加载预览",
        };
      }

      const buffer = await readFile(targetReal);
      const sha256 = createHash("sha256").update(buffer).digest("hex");

      let encoding: "utf8" | "base64" = "base64";
      let content: string;
      if (isTextLike && !buffer.includes(0)) {
        try {
          content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
          encoding = "utf8";
        } catch {
          content = buffer.toString("base64");
          encoding = "base64";
        }
      } else {
        content = buffer.toString("base64");
        encoding = "base64";
      }

      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: true,
        rootId,
        relPath: normalizedRel,
        name,
        ...(mimeType ? { mimeType } : {}),
        previewKind,
        sizeBytes: buffer.byteLength,
        modifiedAtMs,
        encoding,
        content,
        sha256,
      };
    } catch {
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "文件不可读或已移除",
      };
    }
  }

  async handleWriteFile(
    requestId: string,
    rootId: string,
    relPath: string,
    encoding: SharedWorkspaceContentEncoding,
    content: string,
    overwrite = false,
  ): Promise<SharedWorkspaceWriteFileResultMessage> {
    await this.#ensureLoaded();
    const root = this.#roots.find(r => r.id === rootId && r.enabled);
    if (!root) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "未找到对应的共享目录",
      };
    }
    if (root.readOnly) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "当前共享目录为仅查看模式",
      };
    }

    const segments = normalizeRelPathSegments(relPath);
    if (segments === null || segments.length === 0) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "文件路径不合法",
      };
    }

    const fileName = segments.at(-1)!;
    if (!isValidSingleSegmentName(fileName)) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "文件名不合法",
      };
    }

    let buffer: Buffer;
    try {
      buffer = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
    } catch {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "文件内容编码无效",
      };
    }

    if (buffer.byteLength > SHARED_WORKSPACE_MAX_WRITE_BYTES) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "上传文件超过单文件大小上限（8 MB）",
      };
    }

    try {
      const rootReal = await realpath(root.path);
      const parentSegments = segments.slice(0, -1);
      const parentReal = await realpath(join(rootReal, ...parentSegments));
      if (!isInsideOrSame(rootReal, parentReal)) {
        return {
          type: "host.shared_workspace.write_file.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "目标目录超出共享目录范围",
        };
      }
      const parentInfo = await stat(parentReal);
      if (!parentInfo.isDirectory()) {
        return {
          type: "host.shared_workspace.write_file.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "目标父路径不是文件夹",
        };
      }

      const targetPath = join(parentReal, fileName);
      const existingStat = await stat(targetPath).catch(() => undefined);
      if (existingStat) {
        if (existingStat.isDirectory()) {
          return {
            type: "host.shared_workspace.write_file.result",
            requestId,
            ok: false,
            rootId,
            relPath,
            error: "已存在同名文件夹",
          };
        }
        if (!overwrite) {
          return {
            type: "host.shared_workspace.write_file.result",
            requestId,
            ok: false,
            rootId,
            relPath,
            error: "已存在同名文件",
          };
        }
        const existingReal = await realpath(targetPath);
        if (!isInsideOrSame(rootReal, existingReal)) {
          return {
            type: "host.shared_workspace.write_file.result",
            requestId,
            ok: false,
            rootId,
            relPath,
            error: "目标文件超出共享目录范围",
          };
        }
      }

      const tmpPath = join(parentReal, `.orbis-upload-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`);
      await writeFile(tmpPath, buffer);
      await rename(tmpPath, targetPath);

      const finalStat = await stat(targetPath);
      const { mimeType, previewKind } = classifyFile(fileName);
      const normalizedRel = segments.join("/");
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: true,
        rootId,
        relPath: normalizedRel,
        entry: {
          name: fileName,
          relPath: normalizedRel,
          kind: "file",
          sizeBytes: Math.max(0, finalStat.size),
          modifiedAtMs: Math.max(0, Math.round(finalStat.mtimeMs)),
          ...(mimeType ? { mimeType } : {}),
          previewKind,
        },
      };
    } catch {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "写入文件失败，请检查目录权限",
      };
    }
  }

  async handleRename(
    requestId: string,
    rootId: string,
    relPath: string,
    newNameRaw: string,
  ): Promise<SharedWorkspaceRenameResultMessage> {
    await this.#ensureLoaded();
    const root = this.#roots.find(r => r.id === rootId && r.enabled);
    if (!root) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "未找到对应的共享目录",
      };
    }
    if (root.readOnly) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "当前共享目录为仅查看模式",
      };
    }

    const segments = normalizeRelPathSegments(relPath);
    if (segments === null || segments.length === 0) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "原路径不合法",
      };
    }

    const newName = newNameRaw.trim();
    if (!isValidSingleSegmentName(newName)) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "新名称不合法",
      };
    }

    try {
      const rootReal = await realpath(root.path);
      const sourceReal = await realpath(join(rootReal, ...segments));
      if (!isInsideOrSame(rootReal, sourceReal) || sourceReal === rootReal) {
        return {
          type: "host.shared_workspace.rename.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "原路径超出共享目录范围",
        };
      }

      const parentSegments = segments.slice(0, -1);
      const parentReal = await realpath(join(rootReal, ...parentSegments));
      if (!isInsideOrSame(rootReal, parentReal)) {
        return {
          type: "host.shared_workspace.rename.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "父目录超出共享目录范围",
        };
      }

      const destPath = join(parentReal, newName);
      if (destPath !== sourceReal && await stat(destPath).then(() => true, () => false)) {
        return {
          type: "host.shared_workspace.rename.result",
          requestId,
          ok: false,
          rootId,
          relPath,
          error: "已存在同名文件或文件夹",
        };
      }

      if (destPath !== sourceReal) {
        await rename(sourceReal, destPath);
      }

      const finalStat = await stat(destPath);
      const isDir = finalStat.isDirectory();
      const newRelPath = [...parentSegments, newName].join("/");
      let entry: SharedWorkspaceEntry;
      if (isDir) {
        entry = {
          name: newName,
          relPath: newRelPath,
          kind: "directory",
          sizeBytes: 0,
          modifiedAtMs: Math.max(0, Math.round(finalStat.mtimeMs)),
          previewKind: "none",
        };
      } else {
        const { mimeType, previewKind } = classifyFile(newName);
        entry = {
          name: newName,
          relPath: newRelPath,
          kind: "file",
          sizeBytes: Math.max(0, finalStat.size),
          modifiedAtMs: Math.max(0, Math.round(finalStat.mtimeMs)),
          ...(mimeType ? { mimeType } : {}),
          previewKind,
        };
      }

      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: true,
        rootId,
        relPath: segments.join("/"),
        newRelPath,
        entry,
      };
    } catch {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        error: "重命名失败，请检查文件状态与权限",
      };
    }
  }
}
