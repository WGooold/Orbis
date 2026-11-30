import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import {
  SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES,
  SHARED_WORKSPACE_DEFAULT_TEXT_MAX_BYTES,
  SHARED_WORKSPACE_HARD_MAX_BYTES,
  SHARED_WORKSPACE_MAX_LIST_ENTRIES,
  type SharedWorkspaceEntry,
  type SharedWorkspaceListResultMessage,
  type SharedWorkspacePreviewKind,
  type SharedWorkspaceReadFileResultMessage,
  type SharedWorkspaceRoot,
  type SharedWorkspaceRootsResultMessage,
} from "@orbis/protocol";

export const SHARED_WORKSPACES_FILE = "shared-workspaces.json";

type PersistedRoot = {
  id: string;
  name: string;
  path: string;
  readOnly: boolean;
};

type PersistedState = {
  version: 1;
  roots: PersistedRoot[];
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

export class SharedWorkspaceManager {
  readonly #stateFile: string;
  #roots: PersistedRoot[] = [];
  #loaded = false;
  #loadPromise: Promise<void> | undefined;

  constructor(stateDir: string) {
    this.#stateFile = join(stateDir, SHARED_WORKSPACES_FILE);
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loadPromise) {
      this.#loadPromise = (async () => {
        try {
          const raw = await readFile(this.#stateFile, "utf8");
          const parsed = JSON.parse(raw) as Partial<PersistedState>;
          if (Array.isArray(parsed.roots)) {
            this.#roots = parsed.roots.filter(
              (item): item is PersistedRoot =>
                Boolean(item) &&
                typeof item.id === "string" && item.id.length > 0 &&
                typeof item.name === "string" && item.name.length > 0 &&
                typeof item.path === "string" && item.path.length > 0 &&
                typeof item.readOnly === "boolean",
            );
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
    const dir = join(this.#stateFile, "..");
    await mkdir(dir, { recursive: true });
    const tmpFile = `${this.#stateFile}.${process.pid}.${Date.now()}.tmp`;
    const payload: PersistedState = { version: 1, roots: this.#roots };
    await writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpFile, this.#stateFile);
  }

  async listRoots(): Promise<SharedWorkspaceRoot[]> {
    await this.#ensureLoaded();
    const results: SharedWorkspaceRoot[] = [];
    for (const root of this.#roots) {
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
      if (customName && customName.trim()) {
        existing.name = customName.trim();
        await this.#persist();
      }
      return { ...existing, available: true };
    }

    const derivedName = (customName?.trim() || basename(canonicalPath) || canonicalPath).slice(0, 256);
    const root: PersistedRoot = {
      id: `ws-${randomBytes(6).toString("hex")}`,
      name: derivedName,
      path: canonicalPath,
      readOnly,
    };
    this.#roots.push(root);
    await this.#persist();
    return { ...root, available: true };
  }

  async removeRoot(rootId: string): Promise<boolean> {
    await this.#ensureLoaded();
    const before = this.#roots.length;
    this.#roots = this.#roots.filter(r => r.id !== rootId);
    if (this.#roots.length === before) return false;
    await this.#persist();
    return true;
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

  async handleList(requestId: string, rootId: string, relPath: string): Promise<SharedWorkspaceListResultMessage> {
    await this.#ensureLoaded();
    const root = this.#roots.find(r => r.id === rootId);
    if (!root) {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        rootId,
        relPath,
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
          entries: [],
          error: "目标不是文件夹",
        };
      }

      const dirents = await readdir(targetReal, { withFileTypes: true });
      const entries: SharedWorkspaceEntry[] = [];

      for (const dirent of dirents) {
        const entryFull = join(targetReal, dirent.name);
        let entryReal: string;
        let entryStat;
        try {
          entryReal = await realpath(entryFull);
          if (!isInsideOrSame(rootReal, entryReal)) continue;
          entryStat = await stat(entryReal);
        } catch {
          continue;
        }

        const isDir = entryStat.isDirectory();
        if (!isDir && !entryStat.isFile()) continue;

        const entryRel = [...segments, dirent.name].join("/");
        if (isDir) {
          entries.push({
            name: dirent.name,
            relPath: entryRel,
            kind: "directory",
            sizeBytes: 0,
            modifiedAtMs: Math.max(0, Math.round(entryStat.mtimeMs)),
            previewKind: "none",
          });
        } else {
          const { mimeType, previewKind } = classifyFile(dirent.name);
          entries.push({
            name: dirent.name,
            relPath: entryRel,
            kind: "file",
            sizeBytes: Math.max(0, entryStat.size),
            modifiedAtMs: Math.max(0, Math.round(entryStat.mtimeMs)),
            ...(mimeType ? { mimeType } : {}),
            previewKind,
          });
        }
      }

      entries.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      });

      const truncated = entries.length > SHARED_WORKSPACE_MAX_LIST_ENTRIES;
      const bounded = truncated ? entries.slice(0, SHARED_WORKSPACE_MAX_LIST_ENTRIES) : entries;

      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: true,
        rootId,
        relPath: segments.join("/"),
        entries: bounded,
        ...(truncated ? { truncated: true } : {}),
      };
    } catch {
      return {
        type: "host.shared_workspace.list.result",
        requestId,
        ok: false,
        rootId,
        relPath,
        entries: [],
        error: "目录不可读或已移除",
      };
    }
  }

  async handleReadFile(
    requestId: string,
    rootId: string,
    relPath: string,
    requestedMaxBytes?: number,
  ): Promise<SharedWorkspaceReadFileResultMessage> {
    await this.#ensureLoaded();
    const root = this.#roots.find(r => r.id === rootId);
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
      const { mimeType, previewKind } = classifyFile(name);
      const isTextLike = previewKind === "text" || previewKind === "html";
      const defaultLimit = isTextLike ? SHARED_WORKSPACE_DEFAULT_TEXT_MAX_BYTES : SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES;
      const limit = Math.min(requestedMaxBytes ?? defaultLimit, SHARED_WORKSPACE_HARD_MAX_BYTES);

      if (info.size > limit) {
        return {
          type: "host.shared_workspace.read_file.result",
          requestId,
          ok: false,
          rootId,
          relPath: segments.join("/"),
          name,
          ...(mimeType ? { mimeType } : {}),
          previewKind,
          sizeBytes: info.size,
          modifiedAtMs: Math.max(0, Math.round(info.mtimeMs)),
          error: "文件过大，暂不支持直接预览",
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
        relPath: segments.join("/"),
        name,
        ...(mimeType ? { mimeType } : {}),
        previewKind,
        sizeBytes: buffer.byteLength,
        modifiedAtMs: Math.max(0, Math.round(info.mtimeMs)),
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
}
