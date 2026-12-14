import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES,
  SHARED_WORKSPACE_DEFAULT_LIST_LIMIT,
  SHARED_WORKSPACE_DEFAULT_TEXT_MAX_BYTES,
  SHARED_WORKSPACE_DRIVES_PATH,
  SHARED_WORKSPACE_MAX_LIST_ENTRIES,
  SHARED_WORKSPACE_MAX_WRITE_BYTES,
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
  type SharedWorkspaceContentEncoding,
  type SharedWorkspaceDependenciesResultMessage,
  type SharedWorkspaceEntry,
  type SharedWorkspaceListResultMessage,
  type SharedWorkspaceLocateResultMessage,
  type SharedWorkspacePreviewKind,
  type SharedWorkspaceReadFileResultMessage,
  type SharedWorkspaceRenameResultMessage,
  type SharedWorkspaceRoot,
  type SharedWorkspaceRootsResultMessage,
  type SharedWorkspaceSort,
  type SharedWorkspaceWriteFileResultMessage,
} from "@orbis/protocol";
import { scanWorkspaceFileDependencies } from "./workspace-dependencies.js";

const execFileAsync = promisify(execFile);
const NATURAL_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Max symlinks probed per directory listing so pathological symlink farms cannot stall Host I/O. */
const MAX_SYMLINK_PROBES_PER_LIST = 256;
/** Batch concurrency when stat-ing visible page entries. */
const STAT_BATCH_CONCURRENCY = 32;
/** Max candidates stat-ed up-front when sorting by modified time so massive directories stay fast. */
const MAX_MODIFIED_SORT_STATS = 2_000;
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

type CachedThumbnail = {
  mimeType: string;
  base64: string;
  byteLength: number;
};

export type SharedWorkspaceManagerOptions = {
  homeDir?: string;
  platform?: NodeJS.Platform;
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
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

const BINARY_MIME_BY_EXT: Record<string, string> = {
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".json5", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".swift", ".kt", ".kts", ".java", ".cpp", ".cc", ".c", ".h", ".hpp",
  ".py", ".rb", ".go", ".rs", ".sh", ".bash", ".zsh", ".css", ".scss", ".less", ".xml", ".sql", ".csv", ".log",
  ".qml", ".gradle", ".properties", ".env", ".gitignore", ".dockerfile",
]);

export function classifyFile(fileName: string): { mimeType?: string; previewKind: SharedWorkspacePreviewKind } {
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
    return { mimeType: TEXT_MIME_BY_EXT[ext] ?? "text/plain; charset=utf-8", previewKind: "text" };
  }
  const binaryMime = BINARY_MIME_BY_EXT[ext];
  if (binaryMime !== undefined) {
    return { mimeType: binaryMime, previewKind: "none" };
  }
  return { previewKind: "none" };
}

function hasControlChars(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function isPlatformAbsolutePath(candidate: string, isWindows: boolean): boolean {
  if (isWindows) {
    return /^[a-zA-Z]:[\\/]/u.test(candidate) || /^\\\\[^\\]+\\[^\\]+/u.test(candidate);
  }
  return candidate.startsWith("/");
}

function parseFileUrlPath(raw: string, isWindows: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  url.search = "";
  url.hash = "";
  try {
    if (isWindows) {
      if (process.platform === "win32") {
        return fileURLToPath(url);
      }
      const decodedPathname = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") {
        return `\\\\${url.hostname}${decodedPathname.replace(/\//gu, "\\")}`;
      }
      if (/^\/[a-zA-Z]:(?:\/|$)/u.test(decodedPathname)) {
        return decodedPathname.slice(1).replace(/\//gu, "\\");
      }
      return null;
    }
    if (process.platform !== "win32") {
      return fileURLToPath(url);
    }
    return decodeURIComponent(url.pathname) || "/";
  } catch {
    return null;
  }
}

export function normalizeLocatePath(
  rawPath: string,
  options: { cwd?: string; homeDir: string; platform: NodeJS.Platform },
): string | null {
  if (!rawPath || hasControlChars(rawPath)) return null;
  let candidate = rawPath.trim();
  if (!candidate) return null;

  const isWindows = options.platform === "win32";
  const pathApi = isWindows ? win32 : posix;

  // Reject non-file URI schemes and protocol-relative URLs.
  if (candidate.startsWith("//")) return null;
  if (/^(?:https?|data|blob|javascript|mailto|tel|about|ftp|wss?|orbis-message-file):/iu.test(candidate)) {
    return null;
  }

  if (/^file:\/\//iu.test(candidate)) {
    const parsed = parseFileUrlPath(candidate, isWindows);
    if (!parsed || hasControlChars(parsed)) return null;
    candidate = parsed;
  } else {
    const hashIdx = candidate.indexOf("#");
    if (hashIdx >= 0) candidate = candidate.slice(0, hashIdx);
    const queryIdx = candidate.indexOf("?");
    if (queryIdx >= 0) candidate = candidate.slice(0, queryIdx);
    if (!candidate) return null;
  }

  // Strip trailing `:line`, `:line:col`, `:line-end`, or `:line:col-end:col` while preserving Windows drive letters.
  const lineMatch = /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/u.exec(candidate);
  if (lineMatch && !(lineMatch.index === 1 && /^[a-zA-Z]:/u.test(candidate))) {
    candidate = candidate.slice(0, lineMatch.index);
  }
  if (!candidate || hasControlChars(candidate)) return null;

  // Reject foreign/unknown URI schemes after suffix cleanup.
  if (isWindows) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(candidate) && !/^[a-zA-Z]:[\\/]/u.test(candidate)) {
      return null;
    }
  } else {
    if (/^[a-zA-Z]:[\\/]/u.test(candidate) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(candidate)) {
      return null;
    }
  }

  if (candidate === "~") {
    const normalizedHome = pathApi.resolve(options.homeDir);
    return normalizedHome.length <= 4096 ? normalizedHome : null;
  }
  if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    const expanded = pathApi.resolve(options.homeDir, candidate.slice(2));
    return expanded.length <= 4096 ? expanded : null;
  }

  if (isPlatformAbsolutePath(candidate, isWindows)) {
    const normalized = pathApi.resolve(candidate);
    return normalized.length <= 4096 ? normalized : null;
  }

  const trimmedCwd = options.cwd?.trim();
  if (!trimmedCwd || hasControlChars(trimmedCwd) || !isPlatformAbsolutePath(trimmedCwd, isWindows)) {
    return null;
  }
  const resolved = pathApi.resolve(trimmedCwd, candidate);
  return resolved.length <= 4096 ? resolved : null;
}

function isValidSingleSegmentName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 255) return false;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return false;
  return true;
}

async function listWindowsDrives(): Promise<string[]> {
  const drives: string[] = [];
  await Promise.all(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(async letter => {
      const root = `${letter}:\\`;
      try {
        await access(root);
        drives.push(root);
      } catch {
        // Drive letter not mounted.
      }
    }),
  );
  drives.sort((a, b) => a.localeCompare(b));
  return drives;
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
  readonly #homeDir: string;
  readonly #platform: NodeJS.Platform;
  readonly #thumbnailCache = new Map<string, CachedThumbnail>();
  #activeThumbJobs = 0;
  readonly #thumbWaiters: Array<() => void> = [];

  constructor(options?: SharedWorkspaceManagerOptions) {
    this.#homeDir = options?.homeDir ? resolve(options.homeDir) : homedir();
    this.#platform = options?.platform ?? process.platform;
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

  #resolveInputPath(rawPath: string, allowEmptyAsHome: boolean): string | null {
    if (rawPath.includes("\0")) return null;
    const trimmed = rawPath.trim();
    if (trimmed === "") {
      return allowEmptyAsHome ? this.#homeDir : null;
    }
    if (trimmed === SHARED_WORKSPACE_DRIVES_PATH) {
      return this.#platform === "win32" ? SHARED_WORKSPACE_DRIVES_PATH : "/";
    }
    if (trimmed === "~") {
      return this.#homeDir;
    }
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return resolve(this.#homeDir, trimmed.slice(2));
    }
    return resolve(trimmed);
  }

  #computeParentPath(dirPath: string): string | undefined {
    if (dirPath === SHARED_WORKSPACE_DRIVES_PATH) return undefined;
    const parent = dirname(dirPath);
    if (parent !== dirPath) return parent;
    return this.#platform === "win32" ? SHARED_WORKSPACE_DRIVES_PATH : undefined;
  }

  async listRoots(): Promise<SharedWorkspaceRoot[]> {
    const roots: SharedWorkspaceRoot[] = [];
    const seen = new Set<string>();
    const addIfDirectory = async (kind: SharedWorkspaceRoot["kind"], name: string, candidatePath: string) => {
      const normalized = this.#platform === "win32" ? candidatePath.toUpperCase() : candidatePath;
      if (seen.has(normalized)) return;
      try {
        const info = await stat(candidatePath);
        if (!info.isDirectory()) return;
        seen.add(normalized);
        roots.push({ kind, name, path: candidatePath });
      } catch {
        // Skip unavailable system directories.
      }
    };

    await addIfDirectory("home", "主目录", this.#homeDir);
    await addIfDirectory("desktop", "桌面", join(this.#homeDir, "Desktop"));
    await addIfDirectory("downloads", "下载", join(this.#homeDir, "Downloads"));
    await addIfDirectory("documents", "文稿", join(this.#homeDir, "Documents"));

    if (this.#platform === "win32") {
      for (const drive of await listWindowsDrives()) {
        const key = drive.toUpperCase();
        if (!seen.has(key)) {
          seen.add(key);
          roots.push({ kind: "drive", name: drive, path: drive });
        }
      }
    } else {
      await addIfDirectory("root", "/", "/");
    }

    return roots;
  }

  async handleRootsRead(requestId: string): Promise<SharedWorkspaceRootsResultMessage> {
    try {
      const roots = await this.listRoots();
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
    rawPath: string,
    query?: string,
    rawOffset?: number,
    sort?: SharedWorkspaceSort,
  ): Promise<SharedWorkspaceListResultMessage> {
    const trimmedQuery = query?.trim().slice(0, 256) ?? "";
    const lowerQuery = trimmedQuery.toLowerCase();
    const queryEcho = trimmedQuery ? { query: trimmedQuery } : {};
    const requestedOffset = rawOffset !== undefined && Number.isFinite(rawOffset)
      ? Math.max(0, Math.min(10_000_000, Math.floor(rawOffset)))
      : 0;
    const offsetEcho = requestedOffset > 0 ? { offset: requestedOffset } : {};
    const effectiveSort: SharedWorkspaceSort = sort === "modified" ? "modified" : "name";
    const sortEcho = sort !== undefined ? { sort: effectiveSort } : {};

    const resolvedPath = this.#resolveInputPath(rawPath, true);
    if (resolvedPath === null) {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        path: rawPath,
        ...queryEcho,
        ...offsetEcho,
        ...sortEcho,
        entries: [],
        error: "路径不合法",
      };
    }

    if (resolvedPath === SHARED_WORKSPACE_DRIVES_PATH) {
      const drives = (await listWindowsDrives()).filter(d => !lowerQuery || d.toLowerCase().includes(lowerQuery));
      const totalEntries = drives.length;
      const pageDrives = drives.slice(requestedOffset, requestedOffset + SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);
      const truncated = requestedOffset + pageDrives.length < totalEntries;
      const entries: SharedWorkspaceEntry[] = pageDrives.map(drive => ({
        name: drive,
        path: drive,
        kind: "directory",
        sizeBytes: 0,
        modifiedAtMs: 0,
        previewKind: "none",
      }));
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: true,
        path: SHARED_WORKSPACE_DRIVES_PATH,
        ...queryEcho,
        ...offsetEcho,
        ...sortEcho,
        entries,
        totalEntries,
        ...(truncated ? { truncated: true } : {}),
      };
    }

    const parentPath = this.#computeParentPath(resolvedPath);

    try {
      const targetStat = await stat(resolvedPath);
      if (!targetStat.isDirectory()) {
        return {
          type: "host.shared_workspace.list.result",
          requestId,
          ok: false,
          path: resolvedPath,
          ...(parentPath ? { parentPath } : {}),
          ...queryEcho,
          ...offsetEcho,
          ...sortEcho,
          entries: [],
          error: "目标不是文件夹",
        };
      }

      const dirents = await readdir(resolvedPath, { withFileTypes: true });

      type Candidate = {
        name: string;
        entryPath: string;
        kind: "directory" | "file";
        statTarget: string;
        preStat?: import("node:fs").Stats;
        mtimeMs?: number;
      };

      const candidates: Candidate[] = [];
      let symlinkProbes = 0;

      for (const dirent of dirents) {
        if (lowerQuery && !dirent.name.toLowerCase().includes(lowerQuery)) {
          continue;
        }
        const entryFull = join(resolvedPath, dirent.name);
        if (dirent.isDirectory()) {
          candidates.push({ name: dirent.name, entryPath: entryFull, kind: "directory", statTarget: entryFull });
        } else if (dirent.isFile()) {
          candidates.push({ name: dirent.name, entryPath: entryFull, kind: "file", statTarget: entryFull });
        } else if (dirent.isSymbolicLink() && symlinkProbes < MAX_SYMLINK_PROBES_PER_LIST) {
          symlinkProbes += 1;
          try {
            const symStat = await stat(entryFull);
            if (symStat.isDirectory()) {
              candidates.push({ name: dirent.name, entryPath: entryFull, kind: "directory", statTarget: entryFull, preStat: symStat });
            } else if (symStat.isFile()) {
              candidates.push({ name: dirent.name, entryPath: entryFull, kind: "file", statTarget: entryFull, preStat: symStat });
            }
          } catch {
            continue;
          }
        }
      }

      if (effectiveSort === "modified") {
        const toStat = candidates.slice(0, MAX_MODIFIED_SORT_STATS);
        const overflow = candidates.slice(MAX_MODIFIED_SORT_STATS);

        for (let offset = 0; offset < toStat.length; offset += STAT_BATCH_CONCURRENCY) {
          const chunk = toStat.slice(offset, offset + STAT_BATCH_CONCURRENCY);
          await Promise.all(
            chunk.map(async candidate => {
              try {
                const entryStat = candidate.preStat ?? await stat(candidate.statTarget);
                candidate.preStat = entryStat;
                candidate.mtimeMs = Math.max(0, Math.round(entryStat.mtimeMs));
              } catch {
                candidate.mtimeMs = -1;
              }
            }),
          );
        }

        toStat.sort((a, b) => {
          const aMtime = a.mtimeMs ?? -1;
          const bMtime = b.mtimeMs ?? -1;
          if (bMtime !== aMtime) return bMtime - aMtime;
          if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
          return NATURAL_NAME_COLLATOR.compare(a.name, b.name);
        });

        if (overflow.length > 0) {
          overflow.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
            return NATURAL_NAME_COLLATOR.compare(a.name, b.name);
          });
          candidates.length = 0;
          candidates.push(...toStat, ...overflow);
        } else {
          candidates.length = 0;
          candidates.push(...toStat);
        }
      } else {
        candidates.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
          return NATURAL_NAME_COLLATOR.compare(a.name, b.name);
        });
      }

      const totalEntries = candidates.length;
      const pageCandidates = candidates.slice(requestedOffset, requestedOffset + SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);
      const truncated = requestedOffset + pageCandidates.length < totalEntries;

      // Stat only the visible slice (at most 200 items) in bounded parallel batches, never child directories.
      const entries: SharedWorkspaceEntry[] = [];
      for (let offset = 0; offset < pageCandidates.length; offset += STAT_BATCH_CONCURRENCY) {
        const chunk = pageCandidates.slice(offset, offset + STAT_BATCH_CONCURRENCY);
        const resolved = await Promise.all(
          chunk.map(async (candidate): Promise<SharedWorkspaceEntry | null> => {
            try {
              const entryStat = candidate.preStat ?? await stat(candidate.statTarget);
              if (candidate.kind === "directory") {
                return {
                  name: candidate.name,
                  path: candidate.entryPath,
                  kind: "directory",
                  sizeBytes: 0,
                  modifiedAtMs: Math.max(0, Math.round(entryStat.mtimeMs)),
                  previewKind: "none",
                };
              }
              const { mimeType, previewKind } = classifyFile(candidate.name);
              return {
                name: candidate.name,
                path: candidate.entryPath,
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
        path: resolvedPath,
        ...(parentPath ? { parentPath } : {}),
        ...queryEcho,
        ...offsetEcho,
        ...sortEcho,
        entries,
        totalEntries,
        ...(truncated ? { truncated: true } : {}),
      };
    } catch {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        path: resolvedPath,
        ...(parentPath ? { parentPath } : {}),
        ...queryEcho,
        ...offsetEcho,
        ...sortEcho,
        entries: [],
        error: "目录不存在或无访问权限",
      };
    }
  }

  async #readThumbnail(
    requestId: string,
    targetPath: string,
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
        path: targetPath,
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
    const cacheKey = `${targetPath}:${modifiedAtMs}:${clampedPx}`;
    const cached = this.#thumbnailCache.get(cacheKey);
    if (cached !== undefined) {
      this.#rememberThumbnail(cacheKey, cached);
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: true,
        path: targetPath,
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
      const raw = await readFile(targetPath);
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
        path: targetPath,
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
    if (this.#platform === "darwin" && ext !== ".svg") {
      const tmpOut = join(tmpdir(), `orbis-sw-thumb-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.jpg`);
      try {
        const generated = await this.#withThumbSlot(async () => {
          await execFileAsync(
            "/usr/bin/sips",
            ["-Z", String(clampedPx), "-s", "format", "jpeg", "-s", "formatOptions", "72", targetPath, "--out", tmpOut],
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
            path: targetPath,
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
      const raw = await readFile(targetPath);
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
        path: targetPath,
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
      path: targetPath,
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
    rawPath: string,
    requestedMaxBytes?: number,
    thumbnailMaxPx?: number,
  ): Promise<SharedWorkspaceReadFileResultMessage> {
    const targetPath = this.#resolveInputPath(rawPath, false);
    if (targetPath === null || targetPath === SHARED_WORKSPACE_DRIVES_PATH) {
      return {
        type: "host.shared_workspace.read_file.result",
        requestId,
        ok: false,
        path: rawPath || "/",
        error: "文件路径不合法",
      };
    }

    try {
      const info = await stat(targetPath);
      if (!info.isFile()) {
        return {
          type: "host.shared_workspace.read_file.result",
          requestId,
          ok: false,
          path: targetPath,
          error: "目标不是文件",
        };
      }

      const name = basename(targetPath) || targetPath;
      const modifiedAtMs = Math.max(0, Math.round(info.mtimeMs));
      const { mimeType, previewKind } = classifyFile(name);

      if (thumbnailMaxPx !== undefined && previewKind === "image") {
        return await this.#readThumbnail(
          requestId,
          targetPath,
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
          const excerpt = await readLargeTextExcerpt(targetPath, info.size).catch(() => null);
          if (excerpt !== null) {
            return {
              type: "host.shared_workspace.read_file.result",
              requestId,
              ok: true,
              path: targetPath,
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
          path: targetPath,
          name,
          ...(mimeType ? { mimeType } : {}),
          previewKind,
          sizeBytes: info.size,
          modifiedAtMs,
          tooLarge: true,
          error: "文件较大，可通过分片通道加载预览",
        };
      }

      const buffer = await readFile(targetPath);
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
        path: targetPath,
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
        path: targetPath,
        error: "文件不可读或已移除",
      };
    }
  }

  async handleWriteFile(
    requestId: string,
    rawDirectoryPath: string,
    rawFileName: string,
    encoding: SharedWorkspaceContentEncoding,
    content: string,
    overwrite = false,
  ): Promise<SharedWorkspaceWriteFileResultMessage> {
    const dirPath = this.#resolveInputPath(rawDirectoryPath, false);
    if (dirPath === null || dirPath === SHARED_WORKSPACE_DRIVES_PATH) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        directoryPath: rawDirectoryPath || "/",
        error: "目标目录路径不合法",
      };
    }

    const fileName = rawFileName.trim();
    if (!isValidSingleSegmentName(fileName)) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        directoryPath: dirPath,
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
        directoryPath: dirPath,
        error: "文件内容编码无效",
      };
    }

    if (buffer.byteLength > SHARED_WORKSPACE_MAX_WRITE_BYTES) {
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: false,
        directoryPath: dirPath,
        error: "上传文件超过单文件大小上限（8 MB）",
      };
    }

    try {
      const parentInfo = await stat(dirPath);
      if (!parentInfo.isDirectory()) {
        return {
          type: "host.shared_workspace.write_file.result",
          requestId,
          ok: false,
          directoryPath: dirPath,
          error: "目标路径不是文件夹",
        };
      }

      const targetPath = join(dirPath, fileName);
      const existingStat = await stat(targetPath).catch(() => undefined);
      if (existingStat) {
        if (existingStat.isDirectory()) {
          return {
            type: "host.shared_workspace.write_file.result",
            requestId,
            ok: false,
            directoryPath: dirPath,
            error: "已存在同名文件夹",
          };
        }
        if (!overwrite) {
          return {
            type: "host.shared_workspace.write_file.result",
            requestId,
            ok: false,
            directoryPath: dirPath,
            error: "已存在同名文件",
          };
        }
      }

      const tmpPath = join(dirPath, `.orbis-upload-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`);
      await writeFile(tmpPath, buffer);
      await rename(tmpPath, targetPath);

      const finalStat = await stat(targetPath);
      const { mimeType, previewKind } = classifyFile(fileName);
      return {
        type: "host.shared_workspace.write_file.result",
        requestId,
        ok: true,
        directoryPath: dirPath,
        path: targetPath,
        entry: {
          name: fileName,
          path: targetPath,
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
        directoryPath: dirPath,
        error: "写入文件失败，请检查系统目录权限",
      };
    }
  }

  async handleRename(
    requestId: string,
    rawPath: string,
    newNameRaw: string,
  ): Promise<SharedWorkspaceRenameResultMessage> {
    const sourcePath = this.#resolveInputPath(rawPath, false);
    if (sourcePath === null || sourcePath === SHARED_WORKSPACE_DRIVES_PATH) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        path: rawPath || "/",
        error: "原路径不合法",
      };
    }

    const parentDir = dirname(sourcePath);
    if (parentDir === sourcePath) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        path: sourcePath,
        error: "根目录不支持重命名",
      };
    }

    const newName = newNameRaw.trim();
    if (!isValidSingleSegmentName(newName)) {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        path: sourcePath,
        error: "新名称不合法",
      };
    }

    try {
      await stat(sourcePath);
      const destPath = join(parentDir, newName);
      if (destPath !== sourcePath && await stat(destPath).then(() => true, () => false)) {
        return {
          type: "host.shared_workspace.rename.result",
          requestId,
          ok: false,
          path: sourcePath,
          error: "已存在同名文件或文件夹",
        };
      }

      if (destPath !== sourcePath) {
        await rename(sourcePath, destPath);
      }

      const finalStat = await stat(destPath);
      const isDir = finalStat.isDirectory();
      let entry: SharedWorkspaceEntry;
      if (isDir) {
        entry = {
          name: newName,
          path: destPath,
          kind: "directory",
          sizeBytes: 0,
          modifiedAtMs: Math.max(0, Math.round(finalStat.mtimeMs)),
          previewKind: "none",
        };
      } else {
        const { mimeType, previewKind } = classifyFile(newName);
        entry = {
          name: newName,
          path: destPath,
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
        path: sourcePath,
        newPath: destPath,
        entry,
      };
    } catch {
      return {
        type: "host.shared_workspace.rename.result",
        requestId,
        ok: false,
        path: sourcePath,
        error: "重命名失败，请检查文件状态与系统权限",
      };
    }
  }

  async handleLocate(
    requestId: string,
    rawPath: string,
    cwd?: string,
    sort?: SharedWorkspaceSort,
  ): Promise<SharedWorkspaceLocateResultMessage> {
    const resolved = normalizeLocatePath(rawPath, {
      ...(cwd === undefined ? {} : { cwd }),
      homeDir: this.#homeDir,
      platform: this.#platform,
    });
    if (resolved === null) {
      return {
        type: "host.shared_workspace.locate.result",
        requestId,
        ok: false,
        entries: [],
        error: "路径不合法",
      };
    }

    const pathApi = this.#platform === "win32" ? win32 : posix;

    try {
      const targetStat = await stat(resolved);

      if (targetStat.isDirectory()) {
        const list = await this.handleList(requestId, resolved, undefined, 0, sort);
        if (!list.ok) {
          return {
            type: "host.shared_workspace.locate.result",
            requestId,
            ok: false,
            resolvedPath: resolved,
            entries: [],
            ...(list.sort ? { sort: list.sort } : {}),
            error: list.error ?? "目录不存在或无访问权限",
          };
        }
        return {
          type: "host.shared_workspace.locate.result",
          requestId,
          ok: true,
          kind: "directory",
          resolvedPath: resolved,
          directoryPath: resolved,
          ...(list.parentPath ? { parentPath: list.parentPath } : {}),
          entries: list.entries,
          ...(list.totalEntries !== undefined ? { totalEntries: list.totalEntries } : {}),
          ...(list.truncated ? { truncated: true } : {}),
          ...(list.sort ? { sort: list.sort } : {}),
        };
      }

      if (targetStat.isFile()) {
        const directoryPath = pathApi.dirname(resolved);
        const name = (pathApi.basename(resolved) || resolved).slice(0, 512);
        const { mimeType, previewKind } = classifyFile(name);
        const entry: SharedWorkspaceEntry = {
          name,
          path: resolved,
          kind: "file",
          sizeBytes: Math.max(0, targetStat.size),
          modifiedAtMs: Math.max(0, Math.round(targetStat.mtimeMs)),
          ...(mimeType ? { mimeType } : {}),
          previewKind,
        };

        const list = await this.handleList(requestId, directoryPath, undefined, 0, sort);
        const entryKey = this.#platform === "win32" ? entry.path.toLowerCase() : entry.path;
        const alreadyPresent = list.entries.some(
          item => (this.#platform === "win32" ? item.path.toLowerCase() : item.path) === entryKey,
        );
        const entries = alreadyPresent
          ? list.entries
          : [entry, ...list.entries.slice(0, SHARED_WORKSPACE_MAX_LIST_ENTRIES - 1)];
        const parentPath = list.parentPath ?? this.#computeParentPath(directoryPath);

        return {
          type: "host.shared_workspace.locate.result",
          requestId,
          ok: true,
          kind: "file",
          resolvedPath: resolved,
          directoryPath,
          ...(parentPath ? { parentPath } : {}),
          entry,
          entries,
          ...(list.totalEntries !== undefined ? { totalEntries: list.totalEntries } : {}),
          ...(list.truncated ? { truncated: true } : {}),
          ...(list.sort ? { sort: list.sort } : {}),
        };
      }

      return {
        type: "host.shared_workspace.locate.result",
        requestId,
        ok: false,
        resolvedPath: resolved,
        entries: [],
        error: "目标路径不是文件或文件夹",
      };
    } catch {
      const parentDir = pathApi.dirname(resolved);
      if (parentDir !== resolved) {
        const parentStat = await stat(parentDir).catch(() => undefined);
        if (parentStat?.isDirectory()) {
          return {
            type: "host.shared_workspace.locate.result",
            requestId,
            ok: false,
            resolvedPath: resolved,
            directoryPath: parentDir,
            entries: [],
            error: "目标文件不存在",
          };
        }
      }
      return {
        type: "host.shared_workspace.locate.result",
        requestId,
        ok: false,
        entries: [],
        error: "目标路径不存在或无访问权限",
      };
    }
  }

  async handleDependencies(
    requestId: string,
    rawPath: string,
  ): Promise<SharedWorkspaceDependenciesResultMessage> {
    const targetPath = normalizeLocatePath(rawPath, {
      homeDir: this.#homeDir,
      platform: this.#platform,
    });
    if (targetPath === null || targetPath === SHARED_WORKSPACE_DRIVES_PATH) {
      return {
        type: "host.shared_workspace.dependencies.result",
        requestId,
        ok: false,
        path: rawPath.slice(0, 4096) || "/",
        dependencies: [],
        totalBytes: 0,
        error: "文件路径不合法",
      };
    }

    try {
      const info = await stat(targetPath);
      if (!info.isFile()) {
        return {
          type: "host.shared_workspace.dependencies.result",
          requestId,
          ok: false,
          path: targetPath,
          dependencies: [],
          totalBytes: 0,
          error: "目标不是文件",
        };
      }

      const { dependencies, totalBytes, truncated } = await scanWorkspaceFileDependencies(targetPath);
      return {
        type: "host.shared_workspace.dependencies.result",
        requestId,
        ok: true,
        path: targetPath,
        dependencies,
        totalBytes,
        ...(truncated ? { truncated: true } : {}),
      };
    } catch {
      return {
        type: "host.shared_workspace.dependencies.result",
        requestId,
        ok: false,
        path: targetPath,
        dependencies: [],
        totalBytes: 0,
        error: "文件不可读或已移除",
      };
    }
  }
}
