import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked, type Token } from "marked";
import {
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
  type SharedWorkspaceDependency,
  type SharedWorkspaceDependencyKind,
} from "@orbis/protocol";

const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_DEPENDENCIES = 128;
const MAX_RECURSION_DEPTH = 3;
const MAX_RECURSIVE_FILES = 64;
const MAX_HTML_TAG_SCAN_CHARS = 65_536;

const markdownLexer = new Marked({ gfm: true });

const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
const SKIP_LINK_RELS = new Set(["canonical", "alternate", "preconnect", "dns-prefetch"]);

const DEPENDENCY_MIME_BY_EXT: Record<string, string> = {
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
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".markdown": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
};

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".heic", ".ico", ".avif", ".tif", ".tiff"]);
const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".wasm"]);
const FONT_EXTS = new Set([".woff", ".woff2", ".ttf", ".otf", ".eot"]);
const DATA_EXTS = new Set([".json", ".json5", ".jsonl", ".xml", ".csv", ".tsv", ".yaml", ".yml", ".toml", ".sql", ".geojson"]);
const DOCUMENT_EXTS = new Set([".html", ".htm", ".md", ".markdown", ".pdf", ".txt", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".rtf"]);
const MEDIA_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".vtt", ".srt"]);

const IGNORED_SCHEME_PREFIX = /^(?:https?:|data:|blob:|javascript:|mailto:|tel:|about:|orbis-message-file:|ftp:|wss?:|sms:|cid:|urn:)/iu;

function classifyDependency(fileName: string): { kind: SharedWorkspaceDependencyKind; mimeType?: string } {
  const ext = extname(fileName).toLowerCase();
  const mimeType = DEPENDENCY_MIME_BY_EXT[ext];
  let kind: SharedWorkspaceDependencyKind = "other";
  if (IMAGE_EXTS.has(ext)) kind = "image";
  else if (STYLE_EXTS.has(ext)) kind = "style";
  else if (SCRIPT_EXTS.has(ext)) kind = "script";
  else if (FONT_EXTS.has(ext)) kind = "font";
  else if (DATA_EXTS.has(ext)) kind = "data";
  else if (DOCUMENT_EXTS.has(ext)) kind = "document";
  else if (MEDIA_EXTS.has(ext)) kind = "media";
  return mimeType ? { kind, mimeType } : { kind };
}

function normalizePathKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#39|#x27);/giu, match => {
    switch (match.toLowerCase()) {
      case "&amp;": return "&";
      case "&lt;": return "<";
      case "&gt;": return ">";
      case "&quot;": return '"';
      case "&apos;":
      case "&#39;":
      case "&#x27;": return "'";
      default: return match;
    }
  });
}

function hasControlChars(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function parseSrcset(value: string): string[] {
  const urls: string[] = [];
  let i = 0;
  const len = value.length;
  while (i < len) {
    while (i < len && (value[i] === "," || /\s/u.test(value[i]!))) i += 1;
    if (i >= len) break;
    const start = i;
    const isDataUri = value.slice(i, i + 5).toLowerCase() === "data:";
    while (i < len) {
      const ch = value[i]!;
      if (/\s/u.test(ch)) break;
      if (!isDataUri && ch === ",") break;
      i += 1;
    }
    const url = value.slice(start, i).trim();
    if (url) urls.push(url);
    // Advance past optional width/density descriptor (e.g. "480w", "2x") up to the next comma.
    while (i < len && value[i] !== ",") i += 1;
    if (i < len && value[i] === ",") i += 1;
  }
  return urls;
}

function parseHtmlAttributes(rawAttrs: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrPattern = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of rawAttrs.matchAll(attrPattern)) {
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    if (!attrs.has(name)) {
      attrs.set(name, decodeHtmlEntities(rawVal));
    }
  }
  return attrs;
}

function extractCssReferences(css: string): string[] {
  const withoutComments = css.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//gu,
    match => (match.startsWith("/*") ? " " : match),
  );
  const refs: string[] = [];
  const pattern = /@import\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')|\burl\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)"']+?))\s*\)/giu;
  for (const match of withoutComments.matchAll(pattern)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (!raw) continue;
    const cleaned = raw.trim().replace(/\\(["'\\ ])/gu, "$1");
    if (cleaned) refs.push(cleaned);
  }
  return refs;
}

type ExtractedRef = {
  raw: string;
  stripLineSuffix: boolean;
  baseMode: "self" | "document";
};

function isRelativeJsModuleSpecifier(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || /^file:\/\//iu.test(spec);
}

function isRelativeFetchTarget(target: string): boolean {
  if (target.startsWith("./") || target.startsWith("../") || /^file:\/\//iu.test(target)) {
    return true;
  }
  if (target.startsWith("/") || target.startsWith("#") || target.startsWith("//") || IGNORED_SCHEME_PREFIX.test(target)) {
    return false;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(target)) {
    return false;
  }
  // Allow relative filename targets like `data.json` or `assets/chart.csv?v=1`.
  const withoutQuery = target.split(/[?#]/u, 1)[0] ?? "";
  return /\.[a-z0-9]{1,10}$/iu.test(withoutQuery);
}

function extractJsReferences(js: string): ExtractedRef[] {
  const withoutComments = js.replace(
    /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
    match => (match.startsWith("//") || match.startsWith("/*") ? " " : match),
  );
  const refs: ExtractedRef[] = [];

  // Match static ESM import/export ... from "...", side-effect import "...", dynamic import("..."), and fetch("...").
  const pattern = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*,\s]+|\{[^};]*\}|[\w$*,\s]*\{[^};]*\})\s*from\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')|\bimport\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')|\bimport\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`${}\r\n]+)`)\s*[,)]|\bfetch\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`${}\r\n]+)`)\s*[,)]/gu;

  for (const match of withoutComments.matchAll(pattern)) {
    const moduleSpec = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7];
    if (moduleSpec !== undefined) {
      const trimmed = moduleSpec.trim();
      if (isRelativeJsModuleSpecifier(trimmed)) {
        refs.push({ raw: trimmed, stripLineSuffix: false, baseMode: "self" });
      }
      continue;
    }
    const fetchTarget = match[8] ?? match[9] ?? match[10];
    if (fetchTarget !== undefined) {
      const trimmed = fetchTarget.trim();
      if (isRelativeFetchTarget(trimmed)) {
        refs.push({ raw: trimmed, stripLineSuffix: false, baseMode: "document" });
      }
    }
  }
  return refs;
}

function findTagEnd(html: string, start: number): number {
  const limit = Math.min(html.length, start + MAX_HTML_TAG_SCAN_CHARS);
  let quote: string | undefined;
  for (let i = start; i < limit; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function findClosingTag(html: string, start: number, tagName: string): { contentEnd: number; nextIndex: number } | null {
  const lower = html.toLowerCase();
  const needle = `</${tagName}`;
  let searchFrom = start;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx < 0) return null;
    const after = lower[idx + needle.length];
    if (after === ">" || after === undefined || /\s/u.test(after)) {
      const gt = lower.indexOf(">", idx + needle.length);
      return { contentEnd: idx, nextIndex: gt >= 0 ? gt + 1 : lower.length };
    }
    searchFrom = idx + needle.length;
  }
  return null;
}

function isJsScriptType(typeAttr: string | undefined): boolean {
  if (typeAttr === undefined) return true;
  const normalized = typeAttr.trim().toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (normalized === "") return true;
  return normalized === "module"
    || normalized === "text/javascript"
    || normalized === "application/javascript"
    || normalized === "text/ecmascript"
    || normalized === "application/ecmascript";
}

function extractHtmlReferences(html: string, mode: "html" | "markdown"): ExtractedRef[] {
  const refs: ExtractedRef[] = [];
  let i = 0;
  const len = html.length;
  const stripLineSuffix = mode === "markdown";

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      if (commentEnd < 0) break;
      i = commentEnd + 3;
      continue;
    }

    const nextCh = html[lt + 1];
    if (!nextCh || !/[a-zA-Z]/u.test(nextCh)) {
      i = lt + 1;
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < len && /[a-zA-Z0-9:-]/u.test(html[nameEnd]!)) nameEnd += 1;
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase();

    const gt = findTagEnd(html, nameEnd);
    if (gt < 0) {
      i = nameEnd;
      continue;
    }

    const rawAttrs = html.slice(nameEnd, gt);
    const selfClosing = /\/\s*$/u.test(rawAttrs);
    const attrs = parseHtmlAttributes(rawAttrs);
    i = gt + 1;

    if (mode === "markdown" && (tagName === "code" || tagName === "pre") && !selfClosing) {
      const closed = findClosingTag(html, i, tagName);
      if (closed) {
        i = closed.nextIndex;
      }
      continue;
    }

    if (tagName === "script") {
      const src = attrs.get("src");
      if (src) refs.push({ raw: src, stripLineSuffix: false, baseMode: "self" });
      if (!selfClosing) {
        const closed = findClosingTag(html, i, "script");
        const body = closed ? html.slice(i, closed.contentEnd) : html.slice(i);
        i = closed ? closed.nextIndex : len;
        if (mode === "html" && body.trim() && isJsScriptType(attrs.get("type"))) {
          refs.push(...extractJsReferences(body));
        }
      }
      continue;
    }

    if (tagName === "style") {
      if (!selfClosing) {
        const closed = findClosingTag(html, i, "style");
        const body = closed ? html.slice(i, closed.contentEnd) : html.slice(i);
        i = closed ? closed.nextIndex : len;
        if (mode === "html" && body.trim()) {
          for (const cssRef of extractCssReferences(body)) {
            refs.push({ raw: cssRef, stripLineSuffix: false, baseMode: "self" });
          }
        }
      }
      continue;
    }

    const inlineStyle = attrs.get("style");
    if (inlineStyle) {
      for (const cssRef of extractCssReferences(inlineStyle)) {
        refs.push({ raw: cssRef, stripLineSuffix: false, baseMode: "self" });
      }
    }

    if (tagName === "img") {
      const src = attrs.get("src");
      if (src) refs.push({ raw: src, stripLineSuffix: false, baseMode: "self" });
      const srcset = attrs.get("srcset");
      if (srcset) {
        for (const item of parseSrcset(srcset)) {
          refs.push({ raw: item, stripLineSuffix: false, baseMode: "self" });
        }
      }
    } else if (tagName === "source") {
      const src = attrs.get("src");
      if (src) refs.push({ raw: src, stripLineSuffix: false, baseMode: "self" });
      const srcset = attrs.get("srcset");
      if (srcset) {
        for (const item of parseSrcset(srcset)) {
          refs.push({ raw: item, stripLineSuffix: false, baseMode: "self" });
        }
      }
    } else if (tagName === "video") {
      const src = attrs.get("src");
      if (src) refs.push({ raw: src, stripLineSuffix: false, baseMode: "self" });
      const poster = attrs.get("poster");
      if (poster) refs.push({ raw: poster, stripLineSuffix: false, baseMode: "self" });
    } else if (tagName === "audio") {
      const src = attrs.get("src");
      if (src) refs.push({ raw: src, stripLineSuffix: false, baseMode: "self" });
    } else if (mode === "html" && tagName === "link") {
      const relTokens = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
      const shouldSkip = relTokens.some(r => SKIP_LINK_RELS.has(r))
        && !relTokens.includes("stylesheet")
        && !relTokens.includes("icon")
        && !relTokens.includes("preload")
        && !relTokens.includes("modulepreload");
      if (!shouldSkip) {
        const href = attrs.get("href");
        if (href) refs.push({ raw: href, stripLineSuffix: false, baseMode: "self" });
        const imageSrcset = attrs.get("imagesrcset");
        if (imageSrcset) {
          for (const item of parseSrcset(imageSrcset)) {
            refs.push({ raw: item, stripLineSuffix: false, baseMode: "self" });
          }
        }
      }
    } else if (mode === "html" && (tagName === "iframe" || tagName === "embed" || tagName === "track")) {
      const src = attrs.get("src");
      if (src) refs.push({ raw: src, stripLineSuffix: false, baseMode: "self" });
    } else if (mode === "html" && tagName === "object") {
      const data = attrs.get("data");
      if (data) refs.push({ raw: data, stripLineSuffix: false, baseMode: "self" });
    } else if (mode === "markdown" && tagName === "a") {
      const href = attrs.get("href");
      if (href) refs.push({ raw: href, stripLineSuffix, baseMode: "self" });
    }
  }

  return refs;
}

function extractMarkdownReferences(source: string): ExtractedRef[] {
  let tokens: Token[];
  try {
    tokens = markdownLexer.lexer(source);
  } catch {
    return [];
  }

  const refs: ExtractedRef[] = [];
  const visit = (list: readonly Token[]): void => {
    let codeHtmlDepth = 0;
    for (const token of list) {
      if (token.type === "code" || token.type === "codespan") continue;
      if (token.type === "html") {
        const raw = token.raw;
        const inlineTag = /^<(\/?)(code|pre)\b[^>]*>$/iu.exec(raw.trim());
        if (inlineTag) {
          if (inlineTag[1] === "/") {
            codeHtmlDepth = Math.max(0, codeHtmlDepth - 1);
          } else if (!/\/>$/u.test(raw.trim())) {
            codeHtmlDepth += 1;
          }
          continue;
        }
        if (codeHtmlDepth === 0) {
          refs.push(...extractHtmlReferences(raw, "markdown"));
        }
        continue;
      }
      if (codeHtmlDepth > 0) continue;

      if (token.type === "image") {
        if (token.href) {
          refs.push({ raw: token.href, stripLineSuffix: false, baseMode: "self" });
        }
        continue;
      }
      if (token.type === "link") {
        if (token.href) {
          refs.push({ raw: token.href, stripLineSuffix: true, baseMode: "self" });
        }
        if (Array.isArray(token.tokens)) {
          visit(token.tokens);
        }
        continue;
      }
      if (token.type === "list") {
        for (const item of token.items) visit(item.tokens);
      } else if (token.type === "table") {
        for (const row of [token.header, ...token.rows]) {
          for (const cell of row) visit(cell.tokens);
        }
      } else if ("tokens" in token && Array.isArray(token.tokens)) {
        visit(token.tokens);
      }
    }
  };

  visit(tokens);
  return refs;
}

function stripTrailingLineSuffix(candidate: string): string {
  const match = /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/u.exec(candidate);
  if (!match) return candidate;
  if (match.index === 1 && /^[a-zA-Z]:/u.test(candidate)) return candidate;
  return candidate.slice(0, match.index);
}

function normalizeLocalReference(
  rawRef: string,
  baseDir: string,
  stripLineSuffix: boolean,
): { reference: string; resolvedPath: string } | null {
  let trimmed = rawRef.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">") && trimmed.length > 2) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || trimmed.length > 2048 || hasControlChars(trimmed)) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("//") || IGNORED_SCHEME_PREFIX.test(trimmed)) {
    return null;
  }

  let localTarget: string;
  if (/^file:\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      url.search = "";
      url.hash = "";
      localTarget = fileURLToPath(url);
    } catch {
      return null;
    }
    if (stripLineSuffix) {
      localTarget = stripTrailingLineSuffix(localTarget);
    }
  } else {
    let cleaned = trimmed;
    const hashIdx = cleaned.indexOf("#");
    if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
    const queryIdx = cleaned.indexOf("?");
    if (queryIdx >= 0) cleaned = cleaned.slice(0, queryIdx);
    if (!cleaned) return null;

    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Preserve literal filenames containing unescaped '%' signs.
    }

    if (stripLineSuffix) {
      cleaned = stripTrailingLineSuffix(cleaned);
    }
    if (!cleaned) return null;

    // Reject unknown URI schemes (e.g. vscode://, custom:foo) while keeping Windows drive roots (C:\ or C:/).
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(cleaned) && !/^[a-zA-Z]:[\\/]/u.test(cleaned)) {
      return null;
    }
    localTarget = cleaned;
  }

  if (!localTarget || hasControlChars(localTarget)) return null;
  // Directory references end with a separator or are explicit dot segments.
  if (localTarget === "." || localTarget === ".." || localTarget.endsWith("/") || localTarget.endsWith("\\")) {
    return null;
  }
  // Ignore Windows absolute paths when running on POSIX so they aren't joined onto POSIX cwd.
  if (process.platform !== "win32" && /^[a-zA-Z]:[\\/]/u.test(localTarget)) {
    return null;
  }

  const resolvedPath = isAbsolute(localTarget) ? resolve(localTarget) : resolve(baseDir, localTarget);
  if (!resolvedPath || resolvedPath.length > 4096) return null;
  return { reference: trimmed, resolvedPath };
}

async function readBoundedUtf8(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0) return "";
    const toRead = Math.min(info.size, MAX_SOURCE_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const { bytesRead } = await handle.read(buf, totalRead, toRead - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    const slice = buf.subarray(0, totalRead);
    if (slice.includes(0)) return null;
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type WorkspaceDependencyScanResult = {
  dependencies: SharedWorkspaceDependency[];
  totalBytes: number;
  truncated: boolean;
};

/**
 * Scan local file dependencies referenced by an HTML or Markdown document.
 * HTML scans asset tags, srcset, inline CSS/JS, and recursively scans local CSS/JS up to depth 3.
 * Markdown walks marked tokens (skipping code/codespan) plus embedded HTML media/anchor tags.
 */
export async function scanWorkspaceFileDependencies(filePath: string): Promise<WorkspaceDependencyScanResult> {
  const rootPath = resolve(filePath);
  const rootExt = extname(rootPath).toLowerCase();
  const isHtml = HTML_EXTENSIONS.has(rootExt);
  const isMarkdown = MARKDOWN_EXTENSIONS.has(rootExt);

  if (!isHtml && !isMarkdown) {
    return { dependencies: [], totalBytes: 0, truncated: false };
  }

  const rootDir = dirname(rootPath);
  const rootNormalizedKey = normalizePathKey(rootPath);
  const rootRealpathKey = normalizePathKey(await realpath(rootPath).catch(() => rootPath));

  const visitedRealpaths = new Set<string>([rootRealpathKey]);
  const seenDepKeys = new Set<string>();
  const dependencies: SharedWorkspaceDependency[] = [];
  let totalBytes = 0;
  let truncated = false;
  let recursiveFilesQueued = 0;

  type ScanItem = {
    filePath: string;
    kind: "html" | "markdown" | "css" | "js";
    depth: number;
  };

  const queue: ScanItem[] = [
    { filePath: rootPath, kind: isHtml ? "html" : "markdown", depth: 0 },
  ];

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    const source = await readBoundedUtf8(current.filePath);
    if (!source) continue;

    let extracted: ExtractedRef[];
    if (current.kind === "html") {
      extracted = extractHtmlReferences(source, "html");
    } else if (current.kind === "markdown") {
      extracted = extractMarkdownReferences(source);
    } else if (current.kind === "css") {
      extracted = extractCssReferences(source).map(raw => ({ raw, stripLineSuffix: false, baseMode: "self" as const }));
    } else {
      extracted = extractJsReferences(source);
    }

    const currentDir = dirname(current.filePath);

    for (const item of extracted) {
      const primaryBaseDir = item.baseMode === "document" ? rootDir : currentDir;
      let normalized = normalizeLocalReference(item.raw, primaryBaseDir, item.stripLineSuffix);
      if (!normalized) continue;

      let targetStat = await stat(normalized.resolvedPath).catch(() => undefined);
      // For `fetch("./...")` inside external scripts in a subdirectory, fall back to script-relative if doc-relative misses.
      if (!targetStat && item.baseMode === "document" && primaryBaseDir !== currentDir) {
        const fallback = normalizeLocalReference(item.raw, currentDir, item.stripLineSuffix);
        if (fallback) {
          const fallbackStat = await stat(fallback.resolvedPath).catch(() => undefined);
          if (fallbackStat) {
            normalized = fallback;
            targetStat = fallbackStat;
          }
        }
      }

      const depKey = normalizePathKey(normalized.resolvedPath);
      if (depKey === rootNormalizedKey) continue;
      if (seenDepKeys.has(depKey)) continue;

      if (targetStat) {
        if (targetStat.isDirectory() || !targetStat.isFile()) {
          continue;
        }
        const depRealKey = normalizePathKey(await realpath(normalized.resolvedPath).catch(() => normalized.resolvedPath));
        if (depRealKey === rootRealpathKey) {
          continue;
        }

        seenDepKeys.add(depKey);
        if (dependencies.length >= MAX_DEPENDENCIES) {
          truncated = true;
          break;
        }

        const name = (basename(normalized.resolvedPath) || normalized.resolvedPath).slice(0, 512);
        const { kind, mimeType } = classifyDependency(name);
        const sizeBytes = Math.max(0, targetStat.size);
        const modifiedAtMs = Math.max(0, Math.round(targetStat.mtimeMs));
        const tooLargeForInline = sizeBytes > SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES;

        dependencies.push({
          reference: normalized.reference,
          path: normalized.resolvedPath,
          name,
          kind,
          ...(mimeType ? { mimeType } : {}),
          sizeBytes,
          modifiedAtMs,
          exists: true,
          ...(tooLargeForInline ? { tooLargeForInline: true } : {}),
        });
        totalBytes = Math.min(Number.MAX_SAFE_INTEGER, totalBytes + sizeBytes);

        if (isHtml && current.depth < MAX_RECURSION_DEPTH && recursiveFilesQueued < MAX_RECURSIVE_FILES) {
          const depExt = extname(normalized.resolvedPath).toLowerCase();
          if ((depExt === ".css" || depExt === ".js" || depExt === ".mjs") && !visitedRealpaths.has(depRealKey)) {
            visitedRealpaths.add(depRealKey);
            recursiveFilesQueued += 1;
            queue.push({
              filePath: normalized.resolvedPath,
              kind: depExt === ".css" ? "css" : "js",
              depth: current.depth + 1,
            });
          }
        }
      } else {
        seenDepKeys.add(depKey);
        if (dependencies.length >= MAX_DEPENDENCIES) {
          truncated = true;
          break;
        }

        const name = (basename(normalized.resolvedPath) || normalized.resolvedPath).slice(0, 512);
        const { kind, mimeType } = classifyDependency(name);
        dependencies.push({
          reference: normalized.reference,
          path: normalized.resolvedPath,
          name,
          kind,
          ...(mimeType ? { mimeType } : {}),
          sizeBytes: 0,
          modifiedAtMs: 0,
          exists: false,
        });
      }
    }
  }

  return { dependencies, totalBytes, truncated };
}
