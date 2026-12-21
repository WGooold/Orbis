import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { createTwoFilesPatch } from "diff";
import Type from "typebox";

export interface BotCodingToolsOptions {
  /** Bot's private home directory (always allowed for reading/writing bot files). */
  botHomeDir: string;
  /** Returns currently bound project directories (empty means unrestricted host workspace). */
  getProjectDirs: () => readonly string[];
  /** Optional extra authorized directories (e.g. active managed worktrees derived from bound repos). */
  getExtraAllowedRoots?: () => readonly string[];
  /** Optional fallback directory when no projectDirs are bound (defaults to os.homedir()). */
  getDefaultCwd?: () => string | null | undefined;
  /** Optional Host-protected files/directories that must never be accessed by Bot tools. */
  getForbiddenPaths?: () => readonly string[];
  /** Optional predicate returning true during non-Owner collaborator or external event turns. */
  isRestrictedNonOwnerTurn?: () => boolean;
}

const DEFAULT_READ_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_LS_LIMIT = 500;
const DEFAULT_FIND_LIMIT = 1000;
const DEFAULT_GREP_LIMIT = 100;
const MAX_GREP_LINE_CHARS = 500;
const MAX_FALLBACK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const IGNORED_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".turbo",
]);

function expandHomePrefix(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function normalizePathForCompare(rawPath: string): string {
  const resolved = path.resolve(expandHomePrefix(rawPath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Builds an isolated child-process environment for Orbis Bot built-in tools:
 * - Strips all `PI_*` environment variables (e.g. `PI_CODING_AGENT_DIR`, `PI_SESSION_ID`, `PI_OFFLINE`).
 * - Removes `~/.pi/agent/bin` and any `$PI_CODING_AGENT_DIR/bin` entries from `PATH` so Bot never
 *   accidentally picks up or collides with standalone Pi CLI binaries/state.
 * - Exposes `ORBIS_BOT_PROJECT_DIRS` when project directories are bound.
 */
export function buildIsolatedBotToolEnv(
  boundDirs: readonly string[] = [],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const blockedBinDirs = new Set<string>([
    normalizePathForCompare(path.join(os.homedir(), ".pi", "agent", "bin")),
  ]);
  for (const key of ["PI_CODING_AGENT_DIR", "PI_MANAGED_INSTALL_ROOT"] as const) {
    const raw = sourceEnv[key]?.trim();
    if (raw) {
      blockedBinDirs.add(normalizePathForCompare(path.join(expandHomePrefix(raw), "bin")));
    }
  }

  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (k.startsWith("PI_") || (process.platform === "win32" && k.toUpperCase().startsWith("PI_"))) {
      continue;
    }
    if (k.toLowerCase() === "path") {
      const filtered = v
        .split(path.delimiter)
        .filter((entry) => {
          const trimmed = entry.trim();
          if (!trimmed) return false;
          return !blockedBinDirs.has(normalizePathForCompare(trimmed));
        })
        .join(path.delimiter);
      env[k] = filtered;
      continue;
    }
    env[k] = v;
  }

  const normalizedBoundDirs = boundDirs.map((d) => d.trim()).filter(Boolean);
  if (normalizedBoundDirs.length > 0) {
    env.ORBIS_BOT_PROJECT_DIRS = normalizedBoundDirs.join(path.delimiter);
  }
  return env;
}

const fileMutationQueues = new Map<string, Promise<void>>();

async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = canonicalizePath(filePath);
  const previous = fileMutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  fileMutationQueues.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileMutationQueues.get(key) === chained) {
      fileMutationQueues.delete(key);
    }
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked parents are still resolved.
    const trailing: string[] = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.unshift(path.basename(cursor));
      cursor = parent;
      try {
        return path.join((fs.realpathSync.native ?? fs.realpathSync)(cursor), ...trailing);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const canonicalTarget = canonicalizePath(targetPath);
  const canonicalRoot = canonicalizePath(rootDir);
  if (canonicalTarget === canonicalRoot) return true;
  const rel = path.relative(canonicalRoot, canonicalTarget);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveEffectiveCwd(options: BotCodingToolsOptions): string {
  const boundDirs = options.getProjectDirs().map((d) => d.trim()).filter(Boolean);
  for (const dir of boundDirs) {
    if (fs.existsSync(dir)) return path.resolve(dir);
  }
  const fallback = options.getDefaultCwd?.()?.trim();
  if (fallback && fs.existsSync(fallback)) return path.resolve(fallback);
  return os.homedir() || path.resolve(options.botHomeDir);
}

function resolveUserPath(rawPath: unknown, cwd: string): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) return cwd;
  let cleaned = rawPath.trim();
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1).trim();
  if (cleaned === "~") return os.homedir();
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  return path.resolve(cwd, cleaned);
}

const PROTECTED_HOST_BASENAMES = new Set([
  "connector-secrets.json",
  "connectors.json",
  "orbis-bot.json",
  "bots-registry.json",
  "internal-state.json",
]);

function assertPathInScope(
  rawPath: unknown,
  cwd: string,
  options: BotCodingToolsOptions,
  accessMode: "read" | "write" | "exec" = "read",
): string {
  const target = resolveUserPath(rawPath, cwd);
  const canonicalTarget = canonicalizePath(target);
  const targetBase = path.basename(canonicalTarget);

  const forbiddenPaths = (options.getForbiddenPaths?.() ?? []).map((p) => p.trim()).filter(Boolean);
  for (const forbidden of forbiddenPaths) {
    if (isWithinDir(canonicalTarget, forbidden)) {
      throw new Error(`权限拒绝：路径 "${target}" 属于 Host 受保护凭据或内部状态区域。`);
    }
  }
  if (PROTECTED_HOST_BASENAMES.has(targetBase) && isWithinDir(canonicalTarget, path.dirname(options.botHomeDir))) {
    throw new Error(`权限拒绝：禁止通过文件工具直接读写受保护配置 "${targetBase}"。`);
  }

  const restrictedNonOwner = options.isRestrictedNonOwnerTurn?.() === true;
  const uploadsDir = path.join(options.botHomeDir, "uploads");
  if (
    restrictedNonOwner &&
    accessMode === "write" &&
    isWithinDir(canonicalTarget, options.botHomeDir) &&
    !isWithinDir(canonicalTarget, uploadsDir)
  ) {
    throw new Error(
      `权限拒绝：协作者或外部事件轮次禁止修改 Bot 长期记忆与主目录配置（SOUL.md / MEMORY.md / skills）。`,
    );
  }

  const boundDirs = options.getProjectDirs().map((d) => d.trim()).filter(Boolean);
  const extraRoots = (options.getExtraAllowedRoots?.() ?? []).map((d) => d.trim()).filter(Boolean);

  if (boundDirs.length === 0) {
    if (restrictedNonOwner) {
      const nonOwnerAllowed = [...extraRoots, options.botHomeDir];
      if (nonOwnerAllowed.some((root) => isWithinDir(canonicalTarget, root))) {
        return target;
      }
      throw new Error(
        `权限拒绝：当前 Bot 未绑定 projectDirs，协作者或外部事件轮次禁止访问受管工作树以外的主机目录。`,
      );
    }
    return target;
  }

  const allowedRoots = [...boundDirs, ...extraRoots, options.botHomeDir];
  if (allowedRoots.some((root) => isWithinDir(canonicalTarget, root))) return target;

  throw new Error(
    `路径 "${target}" 超出当前项目 Bot 的管辖目录边界（已绑定：${boundDirs.join("、")}）。`,
  );
}

function textResult(text: string, details?: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text }],
    details,
  };
}

function truncateHeadBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        kept.push(Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8"));
      }
      return { text: kept.join("\n"), truncated: true };
    }
    kept.push(line);
    bytes += lineBytes;
  }
  return { text: kept.join("\n"), truncated: false };
}

function truncateTailLinesAndBytes(
  text: string,
  maxLines: number,
  maxBytes: number,
): { text: string; truncated: boolean; totalLines: number; keptLines: number } {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const kept: string[] = [];
  let bytes = 0;
  let truncated = false;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (kept.length >= maxLines) {
      truncated = true;
      break;
    }
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        const buf = Buffer.from(line, "utf8");
        kept.unshift(buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8"));
      }
      truncated = true;
      break;
    }
    kept.unshift(line);
    bytes += lineBytes;
  }

  return { text: kept.join("\n"), truncated, totalLines, keptLines: kept.length };
}

function findExecutableOnPath(names: readonly string[]): string | null {
  const locator = process.platform === "win32" ? "where" : "which";
  const isolatedEnv = buildIsolatedBotToolEnv();
  for (const name of names) {
    try {
      const res = spawnSync(locator, [name], {
        encoding: "utf8",
        env: isolatedEnv,
        timeout: 3000,
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout) {
        const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (first && fs.existsSync(first)) return first;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

const cachedSystemBinaries = new Map<string, string | null>();

function resolveSystemBinary(key: string, candidates: readonly string[]): string | null {
  if (cachedSystemBinaries.has(key)) return cachedSystemBinaries.get(key) ?? null;
  const found = findExecutableOnPath(candidates);
  cachedSystemBinaries.set(key, found);
  return found;
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replaceAll("\\", "/");
  let out = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = normalized.indexOf("}", i + 1);
      if (close > i + 1) {
        const parts = normalized
          .slice(i + 1, close)
          .split(",")
          .map((p) => p.replace(/[.+^$|()[\]\\]/g, "\\$&"));
        out += `(?:${parts.join("|")})`;
        i = close + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

function matchesGlob(relPath: string, pattern: string): boolean {
  const posixRel = relPath.replaceAll("\\", "/");
  const hasSlash = pattern.includes("/") || pattern.includes("\\");
  const re = globToRegExp(pattern);
  if (re.test(posixRel)) return true;
  if (!hasSlash) {
    return re.test(path.posix.basename(posixRel));
  }
  return false;
}

async function walkFiles(
  rootDir: string,
  onFile: (fullPath: string, relPath: string) => Promise<boolean | void> | boolean | void,
  signal?: AbortSignal,
): Promise<void> {
  const stack: Array<{ dir: string; rel: string }> = [{ dir: rootDir, rel: "" }];
  while (stack.length > 0) {
    if (signal?.aborted) throw new Error("aborted");
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: Array<{ dir: string; rel: string }> = [];
    for (const entry of entries) {
      if (signal?.aborted) throw new Error("aborted");
      const fullPath = path.join(current.dir, entry.name);
      const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_WALK_DIRS.has(entry.name)) continue;
        subdirs.push({ dir: fullPath, rel: relPath });
      } else if (entry.isFile()) {
        const stop = await onFile(fullPath, relPath);
        if (stop === true) return;
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i -= 1) {
      stack.push(subdirs[i]!);
    }
  }
}

function runSubprocessCapture(
  executable: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const child = spawn(executable, args, {
      cwd,
      env: buildIsolatedBotToolEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    const maxCapture = 2 * 1024 * 1024;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      finish(() => reject(new Error("aborted")));
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore.
            }
            finish(() => reject(new Error(`命令超时（>${Math.round(timeoutMs / 1000)}s）`)));
          }, timeoutMs)
        : null;

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < maxCapture) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errChunks.length < 32) errChunks.push(chunk);
    });
    child.on("error", (err) => finish(() => reject(err)));
    child.on("close", (code) => {
      finish(() =>
        resolve({
          code,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        }),
      );
    });
  });
}

function resolveShell(): { shell: string; args: string[] } {
  if (process.platform === "win32") {
    const candidates = [
      process.env.ProgramFiles ? `${process.env.ProgramFiles}\\Git\\bin\\bash.exe` : "",
      process.env["ProgramFiles(x86)"] ? `${process.env["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe` : "",
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return { shell: candidate, args: ["-c"] };
    }
    const bash = findExecutableOnPath(["bash.exe"]);
    if (bash) return { shell: bash, args: ["-c"] };
    const ps = findExecutableOnPath(["pwsh.exe", "powershell.exe"]);
    if (ps) return { shell: ps, args: ["-NoProfile", "-NonInteractive", "-Command"] };
    return { shell: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c"] };
  }
  if (fs.existsSync("/bin/bash")) return { shell: "/bin/bash", args: ["-c"] };
  const bash = findExecutableOnPath(["bash"]);
  if (bash) return { shell: bash, args: ["-c"] };
  return { shell: "/bin/sh", args: ["-c"] };
}

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
    } catch {
      // Ignore.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

function createReadBotTool(options: BotCodingToolsOptions): AgentTool {
  const parameters = Type.Object({
    path: Type.String({ description: "Path to the file to read (relative or absolute)." }),
    offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed line number to start reading from." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
  });

  return {
    name: "read",
    label: "read",
    description:
      "Read a file's contents. Supports optional 1-indexed line offset and limit for large text files, and returns image attachments for common image formats.",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as { path?: string; offset?: number; limit?: number };
      if (!params.path || !params.path.trim()) throw new Error("缺少 path 参数。");

      const cwd = resolveEffectiveCwd(options);
      const target = assertPathInScope(params.path, cwd, options);
      const stat = await fsp.stat(target);
      if (stat.isDirectory()) {
        throw new Error(`"${target}" 是目录，请使用 ls 查看目录内容。`);
      }

      const ext = path.extname(target).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      if (mimeType && stat.size <= MAX_IMAGE_BYTES) {
        const buf = await fsp.readFile(target);
        return {
          content: [
            { type: "text", text: `Read image file [${mimeType}, ${buf.byteLength} bytes]: ${target}` },
            { type: "image", data: buf.toString("base64"), mimeType },
          ],
          details: { path: target, mimeType, bytes: buf.byteLength },
        };
      }

      const content = await fsp.readFile(target, "utf8");
      const allLines = content.split("\n");
      const totalLines = allLines.length;
      const startLine = Math.max(1, Math.floor(params.offset ?? 1));
      if (startLine > totalLines && totalLines > 0) {
        throw new Error(`offset ${startLine} 超出文件总行数（${totalLines} 行）。`);
      }
      const maxLines = Math.max(1, Math.min(params.limit ?? DEFAULT_READ_MAX_LINES, DEFAULT_READ_MAX_LINES));
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
      const joined = slice.join("\n");
      const { text: bounded, truncated: byteTruncated } = truncateHeadBytes(joined, DEFAULT_MAX_BYTES);
      const shownLines = bounded === "" && slice.length === 0 ? 0 : bounded.split("\n").length;
      const endLine = startLine + Math.max(0, shownLines - 1);
      const hasMore = endLine < totalLines || byteTruncated;

      const output = hasMore
        ? `${bounded}\n\n[Showing lines ${startLine}-${endLine} of ${totalLines}. Use offset=${endLine + 1} to continue.]`
        : bounded;

      return textResult(output, { path: target, startLine, endLine, totalLines, truncated: hasMore });
    },
  };
}

function createWriteBotTool(options: BotCodingToolsOptions): AgentTool {
  const parameters = Type.Object({
    path: Type.String({ description: "Path to the file to write (relative or absolute)." }),
    content: Type.String({ description: "Complete text content to write to the file." }),
  });

  return {
    name: "write",
    label: "write",
    description:
      "Create or overwrite a file with the given content, automatically creating parent directories.",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as { path?: string; content?: string };
      if (!params.path || !params.path.trim()) throw new Error("缺少 path 参数。");
      const content = typeof params.content === "string" ? params.content : "";

      const cwd = resolveEffectiveCwd(options);
      const target = assertPathInScope(params.path, cwd, options, "write");

      return withFileMutationQueue(target, async () => {
        if (signal?.aborted) throw new Error("aborted");
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, content, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        const lines = content.length === 0 ? 0 : content.split("\n").length;
        return textResult(`Successfully wrote ${bytes} bytes (${lines} lines) to ${params.path}.`, {
          path: target,
          bytes,
          lines,
        });
      });
    },
  };
}

function createEditBotTool(options: BotCodingToolsOptions): AgentTool {
  const editItemSchema = Type.Object({
    oldText: Type.String({ description: "Exact existing text to locate and replace (must match uniquely)." }),
    newText: Type.String({ description: "Replacement text." }),
  });

  const parameters = Type.Object({
    path: Type.String({ description: "Path to the file to edit (relative or absolute)." }),
    edits: Type.Optional(
      Type.Array(editItemSchema, {
        minItems: 1,
        description: "One or more exact, non-overlapping text replacements to apply atomically.",
      }),
    ),
    oldText: Type.Optional(Type.String({ description: "Single-edit shorthand: exact text to replace." })),
    newText: Type.Optional(Type.String({ description: "Single-edit shorthand: replacement text." })),
  });

  return {
    name: "edit",
    label: "edit",
    description:
      "Apply surgical, exact text replacements to an existing file. Each oldText must match uniquely; all edits apply atomically.",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as {
        path?: string;
        edits?: Array<{ oldText: string; newText: string }>;
        oldText?: string;
        newText?: string;
      };
      if (!params.path || !params.path.trim()) throw new Error("缺少 path 参数。");

      const editList =
        Array.isArray(params.edits) && params.edits.length > 0
          ? params.edits
          : typeof params.oldText === "string" && typeof params.newText === "string"
            ? [{ oldText: params.oldText, newText: params.newText }]
            : [];
      if (editList.length === 0) {
        throw new Error("edit 需要提供非空的 edits 列表（或 oldText/newText）。");
      }

      const displayPath = params.path;
      const cwd = resolveEffectiveCwd(options);
      const target = assertPathInScope(displayPath, cwd, options, "write");

      return withFileMutationQueue(target, async () => {
        if (signal?.aborted) throw new Error("aborted");
        const raw = await fsp.readFile(target, "utf8");
        const hasBom = raw.startsWith("\uFEFF");
        const withoutBom = hasBom ? raw.slice(1) : raw;
        const usesCrlf = withoutBom.includes("\r\n");
        const normalized = withoutBom.replaceAll("\r\n", "\n");

        const located: Array<{ start: number; end: number; newText: string }> = [];
        for (let idx = 0; idx < editList.length; idx += 1) {
          const item = editList[idx]!;
          const oldNorm = item.oldText.replaceAll("\r\n", "\n");
          const newNorm = item.newText.replaceAll("\r\n", "\n");
          if (!oldNorm) {
            throw new Error(`edits[${idx}].oldText 不能为空。`);
          }
          const first = normalized.indexOf(oldNorm);
          if (first < 0) {
            throw new Error(`在 ${displayPath} 中找不到 edits[${idx}].oldText 对应的精确文本。`);
          }
          const second = normalized.indexOf(oldNorm, first + 1);
          if (second >= 0) {
            throw new Error(
              `edits[${idx}].oldText 在 ${displayPath} 中匹配到多处，请补充更多上下文以确保唯一匹配。`,
            );
          }
          located.push({ start: first, end: first + oldNorm.length, newText: newNorm });
        }

        located.sort((a, b) => a.start - b.start);
        for (let i = 1; i < located.length; i += 1) {
          if (located[i]!.start < located[i - 1]!.end) {
            throw new Error(`edits 中存在重叠的替换区间，无法原子应用。`);
          }
        }

        let updated = normalized;
        for (let i = located.length - 1; i >= 0; i -= 1) {
          const { start, end, newText } = located[i]!;
          updated = updated.slice(0, start) + newText + updated.slice(end);
        }

        if (updated === normalized) {
          throw new Error(`编辑后 ${displayPath} 内容无变化。`);
        }

        const restored = (hasBom ? "\uFEFF" : "") + (usesCrlf ? updated.replaceAll("\n", "\r\n") : updated);
        await fsp.writeFile(target, restored, "utf8");

        const patch = createTwoFilesPatch(displayPath, displayPath, normalized, updated, "", "", { context: 3 });
        const { text: boundedPatch, truncated } = truncateHeadBytes(patch, DEFAULT_MAX_BYTES);
        return textResult(
          truncated ? `${boundedPatch}\n\n[Diff truncated]` : boundedPatch,
          { path: target, editsApplied: located.length },
        );
      });
    },
  };
}

function createLsBotTool(options: BotCodingToolsOptions): AgentTool {
  const parameters = Type.Object({
    path: Type.Optional(Type.String({ description: "Directory path to list (defaults to current workspace)." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of entries to return." })),
  });

  return {
    name: "ls",
    label: "ls",
    description: "List files and directories in a directory (directories end with '/').",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as { path?: string; limit?: number };
      const cwd = resolveEffectiveCwd(options);
      const target = assertPathInScope(params.path, cwd, options);
      const stat = await fsp.stat(target);
      if (!stat.isDirectory()) {
        throw new Error(`"${target}" 不是目录。`);
      }

      const entries = await fsp.readdir(target, { withFileTypes: true });
      entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

      const limit = Math.max(1, params.limit ?? DEFAULT_LS_LIMIT);
      const lines: string[] = [];
      for (const entry of entries) {
        if (lines.length >= limit) break;
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            isDir = (await fsp.stat(path.join(target, entry.name))).isDirectory();
          } catch {
            isDir = false;
          }
        }
        lines.push(isDir ? `${entry.name}/` : entry.name);
      }

      if (lines.length === 0) {
        return textResult("(empty directory)", { path: target, count: 0 });
      }
      const { text: bounded, truncated: byteTruncated } = truncateHeadBytes(lines.join("\n"), DEFAULT_MAX_BYTES);
      const truncated = entries.length > limit || byteTruncated;
      const output = truncated
        ? `${bounded}\n\n[Showing ${lines.length} of ${entries.length} entries.]`
        : bounded;
      return textResult(output, { path: target, count: lines.length, total: entries.length, truncated });
    },
  };
}

function createFindBotTool(options: BotCodingToolsOptions): AgentTool {
  const parameters = Type.Object({
    pattern: Type.String({ description: "Glob pattern to match files (e.g. '*.ts', '**/*.json')." }),
    path: Type.Optional(Type.String({ description: "Directory to search in (defaults to current workspace)." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of results to return." })),
  });

  return {
    name: "find",
    label: "find",
    description: "Find files matching a glob pattern inside the workspace.",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as { pattern?: string; path?: string; limit?: number };
      if (!params.pattern || !params.pattern.trim()) throw new Error("缺少 pattern 参数。");
      const pattern = params.pattern.trim();
      const limit = Math.max(1, params.limit ?? DEFAULT_FIND_LIMIT);
      const cwd = resolveEffectiveCwd(options);
      const searchRoot = assertPathInScope(params.path, cwd, options);

      const stat = await fsp.stat(searchRoot);
      if (!stat.isDirectory()) {
        throw new Error(`"${searchRoot}" 不是目录。`);
      }

      let matches: string[] = [];
      let truncated = false;

      const fdBin = resolveSystemBinary("fd", ["fd", "fdfind"]);
      if (fdBin) {
        const args = [
          "--glob",
          "--color=never",
          "--hidden",
          "--exclude",
          ".git",
          "--exclude",
          "node_modules",
          "--max-results",
          String(limit + 1),
          pattern,
          searchRoot,
        ];
        const res = await runSubprocessCapture(fdBin, args, searchRoot, signal);
        if (res.code === 0 || res.code === 1) {
          const rawLines = res.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .map((abs) => path.relative(searchRoot, abs).replaceAll("\\", "/"))
            .filter((rel) => rel.length > 0 && !rel.startsWith(".."));
          if (rawLines.length > limit) {
            truncated = true;
            matches = rawLines.slice(0, limit);
          } else {
            matches = rawLines;
          }
        }
      }

      if (!fdBin) {
        await walkFiles(
          searchRoot,
          (_full, rel) => {
            if (!matchesGlob(rel, pattern)) return;
            if (matches.length >= limit) {
              truncated = true;
              return true;
            }
            matches.push(rel);
          },
          signal,
        );
      }

      if (matches.length === 0) {
        return textResult("No files found matching pattern.", { path: searchRoot, pattern, count: 0 });
      }
      const { text: bounded, truncated: byteTruncated } = truncateHeadBytes(matches.join("\n"), DEFAULT_MAX_BYTES);
      const isTruncated = truncated || byteTruncated;
      const output = isTruncated
        ? `${bounded}\n\n[Results truncated at ${matches.length} matches. Narrow pattern or path for more.]`
        : bounded;
      return textResult(output, { path: searchRoot, pattern, count: matches.length, truncated: isTruncated });
    },
  };
}

function createGrepBotTool(options: BotCodingToolsOptions): AgentTool {
  const parameters = Type.Object({
    pattern: Type.String({ description: "Search pattern (regex by default, or literal when literal=true)." }),
    path: Type.Optional(Type.String({ description: "File or directory to search (defaults to current workspace)." })),
    glob: Type.Optional(Type.String({ description: "Optional file glob filter (e.g. '*.ts')." })),
    ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search." })),
    literal: Type.Optional(Type.Boolean({ description: "Treat pattern as a literal string rather than regex." })),
    context: Type.Optional(Type.Integer({ minimum: 0, maximum: 20, description: "Number of context lines around matches." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of matching lines to return." })),
  });

  return {
    name: "grep",
    label: "grep",
    description: "Search file contents for a regex or literal pattern.",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as {
        pattern?: string;
        path?: string;
        glob?: string;
        ignoreCase?: boolean;
        literal?: boolean;
        context?: number;
        limit?: number;
      };
      if (!params.pattern || !params.pattern.length) throw new Error("缺少 pattern 参数。");

      const cwd = resolveEffectiveCwd(options);
      const target = assertPathInScope(params.path, cwd, options);
      const stat = await fsp.stat(target);
      const limit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
      const contextLines = Math.max(0, Math.min(params.context ?? 0, 20));

      const rgBin = resolveSystemBinary("rg", ["rg"]);
      if (rgBin) {
        const args = [
          "--line-number",
          "--no-heading",
          "--color=never",
          "--hidden",
          "--glob",
          "!.git/**",
          "--glob",
          "!node_modules/**",
        ];
        if (params.ignoreCase) args.push("--ignore-case");
        if (params.literal) args.push("--fixed-strings");
        if (params.glob?.trim()) args.push("--glob", params.glob.trim());
        if (contextLines > 0) args.push("-C", String(contextLines));
        args.push("-e", params.pattern, target);

        const res = await runSubprocessCapture(rgBin, args, stat.isDirectory() ? target : path.dirname(target), signal);
        if (res.code === 2) {
          throw new Error(res.stderr.trim() || `grep 搜索失败（pattern: ${params.pattern}）。`);
        }
        const rawLines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
        if (rawLines.length === 0) {
          return textResult("No matches found.", { path: target, pattern: params.pattern, count: 0 });
        }

        const baseDir = stat.isDirectory() ? target : path.dirname(target);
        const formatted: string[] = [];
        let matchCount = 0;
        let truncated = false;
        for (const rawLine of rawLines) {
          let line = rawLine;
          if (stat.isDirectory() && line.startsWith(baseDir + path.sep)) {
            line = line.slice(baseDir.length + 1);
          }
          if (line.length > MAX_GREP_LINE_CHARS) {
            line = `${line.slice(0, MAX_GREP_LINE_CHARS)}... [truncated]`;
          }
          formatted.push(line);
          matchCount += 1;
          if (matchCount >= limit && contextLines === 0) {
            truncated = rawLines.length > formatted.length;
            break;
          }
          if (formatted.length >= limit * (contextLines * 2 + 2)) {
            truncated = true;
            break;
          }
        }
        const { text: bounded, truncated: byteTruncated } = truncateHeadBytes(formatted.join("\n"), DEFAULT_MAX_BYTES);
        const isTruncated = truncated || byteTruncated;
        return textResult(
          isTruncated ? `${bounded}\n\n[Output truncated. Narrow pattern or path for more.]` : bounded,
          { path: target, pattern: params.pattern, count: formatted.length, truncated: isTruncated },
        );
      }

      // Pure Node.js fallback when system `rg` is unavailable.
      const regex = params.literal
        ? new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), params.ignoreCase ? "i" : "")
        : new RegExp(params.pattern, params.ignoreCase ? "i" : "");

      const outputLines: string[] = [];
      let matchCount = 0;
      let truncated = false;

      const scanFile = async (fullPath: string, displayPath: string): Promise<boolean> => {
        try {
          const st = await fsp.stat(fullPath);
          if (st.size > MAX_FALLBACK_FILE_BYTES) return false;
          const buf = await fsp.readFile(fullPath);
          if (buf.includes(0)) return false; // Skip binary files.
          const lines = buf.toString("utf8").split("\n");
          const emittedLineIndices = new Set<number>();
          for (let i = 0; i < lines.length; i += 1) {
            if (!regex.test(lines[i]!)) continue;
            matchCount += 1;
            const start = Math.max(0, i - contextLines);
            const end = Math.min(lines.length - 1, i + contextLines);
            for (let j = start; j <= end; j += 1) {
              if (emittedLineIndices.has(j)) continue;
              emittedLineIndices.add(j);
              const sep = j === i ? ":" : "-";
              let lineText = lines[j]!;
              if (lineText.length > MAX_GREP_LINE_CHARS) {
                lineText = `${lineText.slice(0, MAX_GREP_LINE_CHARS)}... [truncated]`;
              }
              outputLines.push(`${displayPath}${sep}${j + 1}${sep}${lineText}`);
            }
            if (matchCount >= limit) {
              truncated = true;
              return true;
            }
          }
        } catch {
          // Ignore unreadable files.
        }
        return false;
      };

      if (stat.isFile()) {
        await scanFile(target, path.basename(target));
      } else {
        await walkFiles(
          target,
          async (full, rel) => {
            if (params.glob?.trim() && !matchesGlob(rel, params.glob.trim())) return false;
            return scanFile(full, rel);
          },
          signal,
        );
      }

      if (outputLines.length === 0) {
        return textResult("No matches found.", { path: target, pattern: params.pattern, count: 0 });
      }
      const { text: bounded, truncated: byteTruncated } = truncateHeadBytes(outputLines.join("\n"), DEFAULT_MAX_BYTES);
      const isTruncated = truncated || byteTruncated;
      return textResult(
        isTruncated ? `${bounded}\n\n[Output truncated at ${matchCount} matches.]` : bounded,
        { path: target, pattern: params.pattern, count: matchCount, truncated: isTruncated },
      );
    },
  };
}

function createBashBotTool(options: BotCodingToolsOptions): AgentTool {
  const parameters = Type.Object({
    command: Type.String({ description: "Shell command to execute in the workspace directory." }),
    cwd: Type.Optional(Type.String({ description: "Optional working directory within bound project directories or active worker worktrees." })),
    timeout: Type.Optional(Type.Number({ minimum: 1, description: "Optional timeout in seconds." })),
  });

  return {
    name: "bash",
    label: "bash",
    description: "Execute a shell command in the active workspace directory (or a specified cwd within project/worktree scope) and return combined stdout/stderr.",
    parameters: parameters as unknown as AgentTool["parameters"],
    async execute(_toolCallId, rawParams, signal, onUpdate) {
      if (signal?.aborted) throw new Error("aborted");
      const params = (rawParams ?? {}) as { command?: string; cwd?: string; timeout?: number };
      if (!params.command || !params.command.trim()) throw new Error("缺少 command 参数。");

      const defaultCwd = resolveEffectiveCwd(options);
      const cwd = params.cwd?.trim()
        ? assertPathInScope(params.cwd, defaultCwd, options, "exec")
        : assertPathInScope(defaultCwd, defaultCwd, options, "exec");
      if (params.cwd?.trim() && (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) {
        throw new Error(`工作目录不存在: ${cwd}`);
      }
      const boundDirs = options.getProjectDirs().map((d) => d.trim()).filter(Boolean);
      const { shell, args } = resolveShell();
      const timeoutMs =
        typeof params.timeout === "number" && Number.isFinite(params.timeout) && params.timeout > 0
          ? Math.floor(params.timeout * 1000)
          : undefined;

      const env = buildIsolatedBotToolEnv(boundDirs);

      return new Promise<AgentToolResult<unknown>>((resolve, reject) => {
        const child = spawn(shell, [...args, params.command!], {
          cwd,
          env,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const maxBufferBytes = 4 * 1024 * 1024;
        let timedOut = false;
        let aborted = false;

        const onData = (chunk: Buffer) => {
          totalBytes += chunk.length;
          chunks.push(chunk);
          while (totalBytes > maxBufferBytes && chunks.length > 1) {
            const dropped = chunks.shift()!;
            totalBytes -= dropped.length;
          }
          if (onUpdate) {
            const tail = truncateTailLinesAndBytes(
              Buffer.concat(chunks).toString("utf8"),
              DEFAULT_READ_MAX_LINES,
              DEFAULT_MAX_BYTES,
            );
            onUpdate({ content: [{ type: "text", text: tail.text }], details: undefined });
          }
        };

        const onAbort = () => {
          aborted = true;
          if (child.pid) killProcessTree(child.pid);
        };

        // Node turns an overflowing setTimeout delay into 1 ms. Schedule long
        // explicit budgets in chunks instead of shortening them.
        let timer: NodeJS.Timeout | undefined;
        const schedule = (remaining: number) => {
          const delay = Math.min(remaining, 2_147_483_647);
          timer = setTimeout(() => {
            if (remaining > delay) return schedule(remaining - delay);
            timedOut = true;
            if (child.pid) killProcessTree(child.pid);
          }, delay);
        };
        if (timeoutMs !== undefined) schedule(timeoutMs);

        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);

        child.on("error", (err) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        });

        child.on("close", (code) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);

          const rawOutput = Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n");
          const tail = truncateTailLinesAndBytes(rawOutput, DEFAULT_READ_MAX_LINES, DEFAULT_MAX_BYTES);
          let text = tail.text || "(no output)";
          if (tail.truncated) {
            text = `[Showing last ${tail.keptLines} of ${tail.totalLines} lines]\n${text}`;
          }

          if (aborted) {
            reject(new Error(text ? `${text}\n\nCommand aborted` : "Command aborted"));
            return;
          }
          if (timedOut) {
            reject(new Error(`${text}\n\nCommand timed out after ${params.timeout} seconds`));
            return;
          }
          if (code !== 0 && code !== null) {
            reject(new Error(`${text}\n\nCommand exited with code ${code}`));
            return;
          }
          resolve(textResult(text, { exitCode: code ?? 0, truncated: tail.truncated }));
        });
      });
    },
  };
}

/**
 * Orbis-native coding tools for Orbis Bot (`read`, `edit`, `write`, `grep`, `find`, `ls`, `bash`).
 * Completely decoupled from `@earendil-works/pi-coding-agent` and `~/.pi/agent/*`, with dynamic cwd
 * resolution and ADR-0111 project directory boundary enforcement.
 */
export function createBotCodingTools(options: BotCodingToolsOptions): AgentTool[] {
  return [
    createReadBotTool(options),
    createEditBotTool(options),
    createWriteBotTool(options),
    createGrepBotTool(options),
    createFindBotTool(options),
    createLsBotTool(options),
    createBashBotTool(options),
  ];
}
