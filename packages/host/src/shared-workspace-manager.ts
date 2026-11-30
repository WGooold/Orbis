import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import {
  SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES,
  SHARED_WORKSPACE_DEFAULT_TEXT_MAX_BYTES,
  SHARED_WORKSPACE_HARD_MAX_BYTES,
  SHARED_WORKSPACE_MAX_LIST_ENTRIES,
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

export const SHARED_WORKSPACES_FILE = "shared-workspaces.json";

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

export class SharedWorkspaceManager {
  readonly #stateFile: string;
  #roots: PersistedRoot[] = [];
  #loaded = false;
  #loadPromise: Promise<void> | undefined;
  readonly #listeners = new Set<(roots: SharedWorkspaceRoot[]) => void>();

  constructor(stateDir: string) {
    this.#stateFile = join(stateDir, SHARED_WORKSPACES_FILE);
  }

  subscribe(listener: (roots: SharedWorkspaceRoot[]) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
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

  async handleList(requestId: string, rootId: string, relPath: string): Promise<SharedWorkspaceListResultMessage> {
    await this.#ensureLoaded();
    const root = this.#roots.find(r => r.id === rootId && r.enabled);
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
          let itemCount: number | undefined;
          try {
            const subItems = await readdir(entryReal);
            itemCount = Math.min(subItems.length, 1_000_000);
          } catch {
            itemCount = undefined;
          }
          entries.push({
            name: dirent.name,
            relPath: entryRel,
            kind: "directory",
            sizeBytes: 0,
            modifiedAtMs: Math.max(0, Math.round(entryStat.mtimeMs)),
            previewKind: "none",
            ...(itemCount !== undefined ? { itemCount } : {}),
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

    if (buffer.byteLength > SHARED_WORKSPACE_DEFAULT_BINARY_MAX_BYTES) {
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
        let itemCount: number | undefined;
        try {
          itemCount = Math.min((await readdir(destPath)).length, 1_000_000);
        } catch {
          itemCount = undefined;
        }
        entry = {
          name: newName,
          relPath: newRelPath,
          kind: "directory",
          sizeBytes: 0,
          modifiedAtMs: Math.max(0, Math.round(finalStat.mtimeMs)),
          previewKind: "none",
          ...(itemCount !== undefined ? { itemCount } : {}),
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
