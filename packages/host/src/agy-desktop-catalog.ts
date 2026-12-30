import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { AgentSessionSummary } from "@orbis/protocol";
import { isAgyConversationId } from "./agy-agent-tasks.js";
import { localHostname } from "./sessions.js";
import { normalizeWorkspaceCwd, uppercaseWindowsDriveLetter } from "./workspace-path.js";

export const AGY_DESKTOP_KIND = "agyDesktop" as const;
export const AGY_DESKTOP_PREFIX = "agy-desktop:" as const;

export function publicAgyDesktopId(nativeId: string): string {
  return `${AGY_DESKTOP_PREFIX}${nativeId}`;
}

export function isAgyDesktopId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(AGY_DESKTOP_PREFIX) &&
    isAgyConversationId(value.slice(AGY_DESKTOP_PREFIX.length))
  );
}

export function nativeAgyDesktopId(sessionId: string): string | undefined {
  if (!isAgyDesktopId(sessionId)) return undefined;
  return sessionId.slice(AGY_DESKTOP_PREFIX.length);
}

export interface AgyConversationAnnotation {
  readonly archived: boolean;
  readonly title?: string | undefined;
  readonly permissionPreset?: string | undefined;
}

export interface AgyDesktopCatalogRecord {
  readonly nativeId: string;
  readonly summary: AgentSessionSummary;
  readonly archived: boolean;
  readonly status: string;
  readonly notFullyIdle: boolean;
  readonly projectId?: string | undefined;
  readonly hasExplicitWorkspace: boolean;
}

export interface AgyDesktopCatalogReadResult {
  readonly records: AgyDesktopCatalogRecord[];
  readonly complete: boolean;
}

interface PbtxtFieldToken {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly stringLiterals?: readonly string[] | undefined;
}

function isPbtxtWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c;
}

function skipPbtxtTrivia(raw: string, index: number): number {
  let cursor = index;
  while (cursor < raw.length) {
    const code = raw.charCodeAt(cursor);
    if (isPbtxtWhitespace(code) || code === 0x3b /* ; */ || code === 0x2c /* , */) {
      cursor += 1;
      continue;
    }
    if (code === 0x23 /* # */) {
      cursor += 1;
      while (cursor < raw.length && raw.charCodeAt(cursor) !== 0x0a) cursor += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function scanPbtxtQuotedLiteral(raw: string, start: number): number {
  const quote = raw.charCodeAt(start);
  let cursor = start + 1;
  while (cursor < raw.length) {
    const ch = raw.charCodeAt(cursor);
    if (ch === 0x5c /* \ */) {
      cursor += 2;
      continue;
    }
    if (ch === quote) {
      return cursor + 1;
    }
    cursor += 1;
  }
  return raw.length;
}

function scanPbtxtBalancedBlock(raw: string, start: number, openCode: number, closeCode: number): number {
  let cursor = start + 1;
  let depth = 1;
  while (cursor < raw.length && depth > 0) {
    const ch = raw.charCodeAt(cursor);
    if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
      cursor = scanPbtxtQuotedLiteral(raw, cursor);
      continue;
    }
    if (ch === 0x23 /* # */) {
      cursor += 1;
      while (cursor < raw.length && raw.charCodeAt(cursor) !== 0x0a) cursor += 1;
      continue;
    }
    if (ch === openCode) {
      depth += 1;
    } else if (ch === closeCode) {
      depth -= 1;
    }
    cursor += 1;
  }
  return cursor;
}

function unescapePbtxtQuotedLiteral(literal: string): string {
  if (literal.length < 2) return literal;
  const inner = literal.slice(1, -1);
  if (!inner.includes("\\")) return inner;

  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner.charCodeAt(i);
    if (ch !== 0x5c /* \ */ || i + 1 >= inner.length) {
      const slice = Buffer.from(inner[i]!, "utf8");
      for (const b of slice) bytes.push(b);
      i += 1;
      continue;
    }
    const next = inner[i + 1]!;
    if (next >= "0" && next <= "7") {
      let oct = next;
      let step = 2;
      while (step < 4 && i + step < inner.length) {
        const c = inner[i + step]!;
        if (c < "0" || c > "7") break;
        oct += c;
        step += 1;
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += step;
      continue;
    }
    if ((next === "x" || next === "X") && i + 2 < inner.length) {
      const hexMatch = /^[0-9a-fA-F]{1,2}/u.exec(inner.slice(i + 2));
      if (hexMatch?.[0]) {
        bytes.push(Number.parseInt(hexMatch[0], 16) & 0xff);
        i += 2 + hexMatch[0].length;
        continue;
      }
    }
    if (next === "u" && i + 6 <= inner.length) {
      const hex = inner.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
        const encoded = Buffer.from(String.fromCodePoint(Number.parseInt(hex, 16)), "utf8");
        for (const b of encoded) bytes.push(b);
        i += 6;
        continue;
      }
    }
    if (next === "U" && i + 10 <= inner.length) {
      const hex = inner.slice(i + 2, i + 10);
      if (/^[0-9a-fA-F]{8}$/u.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        if (cp <= 0x10ffff) {
          const encoded = Buffer.from(String.fromCodePoint(cp), "utf8");
          for (const b of encoded) bytes.push(b);
          i += 10;
          continue;
        }
      }
    }
    const singleEscape: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      f: 0x0c,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      v: 0x0b,
      "\\": 0x5c,
      "'": 0x27,
      "\"": 0x22,
      "?": 0x3f,
    };
    if (singleEscape[next] !== undefined) {
      bytes.push(singleEscape[next]!);
    } else {
      const slice = Buffer.from(next, "utf8");
      for (const b of slice) bytes.push(b);
    }
    i += 2;
  }
  return Buffer.from(bytes).toString("utf8");
}

function parsePbtxtTopLevelFields(raw: string): PbtxtFieldToken[] {
  const fields: PbtxtFieldToken[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    cursor = skipPbtxtTrivia(raw, cursor);
    if (cursor >= raw.length) break;

    const fieldStart = cursor;
    let name: string;
    if (raw.charCodeAt(cursor) === 0x5b /* [ */) {
      const extEnd = scanPbtxtBalancedBlock(raw, cursor, 0x5b, 0x5d);
      name = raw.slice(cursor, extEnd).trim();
      cursor = extEnd;
    } else {
      const idStart = cursor;
      while (cursor < raw.length) {
        const ch = raw.charCodeAt(cursor);
        const isIdent =
          (ch >= 0x41 && ch <= 0x5a) ||
          (ch >= 0x61 && ch <= 0x7a) ||
          (ch >= 0x30 && ch <= 0x39) ||
          ch === 0x5f;
        if (!isIdent) break;
        cursor += 1;
      }
      if (cursor === idStart) {
        // Malformed character; advance past it safely to guarantee forward progress.
        cursor += 1;
        continue;
      }
      name = raw.slice(idStart, cursor);
    }

    cursor = skipPbtxtTrivia(raw, cursor);
    if (cursor < raw.length && raw.charCodeAt(cursor) === 0x3a /* : */) {
      cursor += 1;
    }
    cursor = skipPbtxtTrivia(raw, cursor);
    const valueStart = cursor;
    if (cursor >= raw.length) break;

    const valueChar = raw.charCodeAt(cursor);
    let stringLiterals: string[] | undefined;
    if (valueChar === 0x7b /* { */) {
      cursor = scanPbtxtBalancedBlock(raw, cursor, 0x7b, 0x7d);
    } else if (valueChar === 0x3c /* < */) {
      cursor = scanPbtxtBalancedBlock(raw, cursor, 0x3c, 0x3e);
    } else if (valueChar === 0x5b /* [ */) {
      cursor = scanPbtxtBalancedBlock(raw, cursor, 0x5b, 0x5d);
    } else if (valueChar === 0x22 /* " */ || valueChar === 0x27 /* ' */) {
      stringLiterals = [];
      while (cursor < raw.length) {
        const q = raw.charCodeAt(cursor);
        if (q !== 0x22 && q !== 0x27) break;
        const litEnd = scanPbtxtQuotedLiteral(raw, cursor);
        stringLiterals.push(raw.slice(cursor, litEnd));
        const afterLit = skipPbtxtTrivia(raw, litEnd);
        if (afterLit < raw.length && (raw.charCodeAt(afterLit) === 0x22 || raw.charCodeAt(afterLit) === 0x27)) {
          cursor = afterLit;
          continue;
        }
        cursor = litEnd;
        break;
      }
    } else {
      while (cursor < raw.length) {
        const ch = raw.charCodeAt(cursor);
        if (
          isPbtxtWhitespace(ch) ||
          ch === 0x3b /* ; */ ||
          ch === 0x2c /* , */ ||
          ch === 0x23 /* # */ ||
          ch === 0x7b /* { */ ||
          ch === 0x7d /* } */ ||
          ch === 0x22 /* " */ ||
          ch === 0x27 /* ' */
        ) {
          break;
        }
        cursor += 1;
      }
    }

    const valueEnd = cursor;
    fields.push({
      name,
      start: fieldStart,
      end: valueEnd,
      valueStart,
      valueEnd,
      ...(stringLiterals ? { stringLiterals } : {}),
    });
  }

  return fields;
}

export function parseAgyConversationAnnotationText(raw: string): AgyConversationAnnotation {
  if (!raw.trim()) return { archived: false };
  const fields = parsePbtxtTopLevelFields(raw);
  let archived = false;
  let title: string | undefined;
  let permissionPreset: string | undefined;

  for (const field of fields) {
    if (field.name === "archived") {
      const val = raw.slice(field.valueStart, field.valueEnd).trim().toLowerCase();
      if (val === "true" || val === "t" || val === "1") archived = true;
      else if (val === "false" || val === "f" || val === "0") archived = false;
    } else if (field.name === "title" && field.stringLiterals && field.stringLiterals.length > 0) {
      const decoded = field.stringLiterals.map(unescapePbtxtQuotedLiteral).join("").trim();
      if (decoded) title = decoded;
    } else if (field.name === "permission_preset") {
      const decoded = field.stringLiterals && field.stringLiterals.length > 0
        ? field.stringLiterals.map(unescapePbtxtQuotedLiteral).join("").trim()
        : raw.slice(field.valueStart, field.valueEnd).trim();
      if (decoded) permissionPreset = decoded;
    }
  }

  return {
    archived,
    ...(title ? { title } : {}),
    ...(permissionPreset ? { permissionPreset } : {}),
  };
}

export function patchAgyConversationAnnotationText(
  raw: string,
  update: {
    readonly archived: boolean;
    readonly nowMs?: number | undefined;
    readonly fallbackTitle?: string | undefined;
  },
): string {
  const nowMs = typeof update.nowMs === "number" && Number.isFinite(update.nowMs) && update.nowMs > 0
    ? update.nowMs
    : Date.now();
  const seconds = Math.floor(nowMs / 1000);
  const nanos = Math.max(0, Math.floor((nowMs % 1000) * 1_000_000));
  const archivedText = `archived:${update.archived ? "true" : "false"}`;
  const timestampText = `archival_status_timestamp:{seconds:${seconds}  nanos:${nanos}}`;

  const fields = parsePbtxtTopLevelFields(raw);
  const hasTitle = fields.some(f => f.name === "title");
  const archivedFields = fields.filter(f => f.name === "archived");
  const tsFields = fields.filter(f => f.name === "archival_status_timestamp");

  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  if (archivedFields.length > 0) {
    edits.push({ start: archivedFields[0]!.start, end: archivedFields[0]!.end, replacement: archivedText });
    for (let i = 1; i < archivedFields.length; i++) {
      edits.push({ start: archivedFields[i]!.start, end: archivedFields[i]!.end, replacement: "" });
    }
  }
  if (tsFields.length > 0) {
    edits.push({ start: tsFields[0]!.start, end: tsFields[0]!.end, replacement: timestampText });
    for (let i = 1; i < tsFields.length; i++) {
      edits.push({ start: tsFields[i]!.start, end: tsFields[i]!.end, replacement: "" });
    }
  }

  edits.sort((a, b) => b.start - a.start);
  let patched = raw;
  for (const edit of edits) {
    patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  }
  patched = patched.trim();

  const prefixParts: string[] = [];
  if (!hasTitle && update.fallbackTitle?.trim()) {
    prefixParts.push(`title:${JSON.stringify(update.fallbackTitle.trim())}`);
  }
  const suffixParts: string[] = [];
  if (archivedFields.length === 0) suffixParts.push(archivedText);
  if (tsFields.length === 0) suffixParts.push(timestampText);

  const prefixText = prefixParts.join("  ");
  const suffixText = suffixParts.join("  ");
  let out = prefixText;
  if (patched) {
    out = out ? `${out}  ${patched}` : patched;
  }
  if (suffixText) {
    if (!out) {
      out = suffixText;
    } else {
      const lastLine = out.slice(out.lastIndexOf("\n") + 1);
      const separator = lastLine.includes("#") ? "\n" : "  ";
      out = `${out}${separator}${suffixText}`;
    }
  }
  return out;
}

export function readAgyConversationAnnotation(
  antigravityDataDir: string,
  nativeId: string,
): AgyConversationAnnotation {
  if (!isAgyConversationId(nativeId)) return { archived: false };
  const annotPath = join(antigravityDataDir, "annotations", `${nativeId}.pbtxt`);
  if (!existsSync(annotPath)) return { archived: false };
  try {
    return parseAgyConversationAnnotationText(readFileSync(annotPath, "utf8"));
  } catch {
    return { archived: false };
  }
}

export function readAllAgyConversationAnnotations(
  antigravityDataDir: string,
): Map<string, AgyConversationAnnotation> {
  const map = new Map<string, AgyConversationAnnotation>();
  const dir = join(antigravityDataDir, "annotations");
  if (!existsSync(dir)) return map;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".pbtxt")) continue;
      const nativeId = file.slice(0, -".pbtxt".length);
      if (!isAgyConversationId(nativeId)) continue;
      try {
        const parsed = parseAgyConversationAnnotationText(readFileSync(join(dir, file), "utf8"));
        map.set(nativeId, parsed);
      } catch {
        // Ignore unreadable single annotation files.
      }
    }
  } catch {
    // Ignore unreadable annotations directory.
  }
  return map;
}

export async function writeAgyConversationAnnotationArchived(options: {
  antigravityDataDir: string;
  nativeId: string;
  archived: boolean;
  nowMs?: number | undefined;
  fallbackTitle?: string | undefined;
}): Promise<void> {
  if (!isAgyConversationId(options.nativeId)) {
    throw new Error("无效的 Antigravity 会话 ID");
  }
  const dir = join(options.antigravityDataDir, "annotations");
  const targetPath = join(dir, `${options.nativeId}.pbtxt`);
  let existing = "";
  try {
    existing = await readFile(targetPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const nextContent = patchAgyConversationAnnotationText(existing, {
    archived: options.archived,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.fallbackTitle ? { fallbackTitle: options.fallbackTitle } : {}),
  });

  await mkdir(dir, { recursive: true });
  const tempPath = `${targetPath}.orbis-tmp-${process.pid}-${randomUUID()}`;
  await writeFile(tempPath, nextContent, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(tempPath, 0o600).catch(() => {});
  }
  await rename(tempPath, targetPath);
}

function stripUserRequestWrapper(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/iu.exec(trimmed);
  if (match && match[1]) return match[1].trim();
  return trimmed;
}

function clipSessionTitle(title: unknown, preview: unknown): string | undefined {
  const primary = typeof title === "string" ? stripUserRequestWrapper(title).replace(/\s+/gu, " ").trim() : "";
  if (primary) return primary.slice(0, 256);
  const secondary = typeof preview === "string" ? stripUserRequestWrapper(preview).replace(/\s+/gu, " ").trim() : "";
  if (secondary && !secondary.startsWith("<SYSTEM_MESSAGE>")) return secondary.slice(0, 256);
  return undefined;
}

function parseSqliteTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const raw = value.trim();
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 10_000_000_000 ? Math.floor(numeric * 1000) : Math.floor(numeric);
    }
    const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/u.test(raw) && !/[zZ]|[+-]\d{2}:?\d{2}$/u.test(raw)
      ? raw.replace(" ", "T") + "Z"
      : raw;
    const parsed = Date.parse(isoCandidate);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function decodeAgyWorkspaceUri(uriOrPath: string): string | undefined {
  const trimmed = uriOrPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("file://")) {
    const normalizedUri = trimmed
      .replace(/^file:\/\/\/([a-zA-Z])%3[aA](?=\/|$)/u, "file:///$1:")
      .replace(/^file:\/\/([a-zA-Z])%3[aA](?=\/|$)/u, "file:///$1:");
    try {
      const converted = fileURLToPath(normalizedUri);
      const winDriveMatch = /^\/([a-zA-Z]:(?:\/.*)?)$/u.exec(converted);
      if (winDriveMatch?.[1]) return normalizeWorkspaceCwd(uppercaseWindowsDriveLetter(winDriveMatch[1]));
      if (isAbsolute(converted)) return normalizeWorkspaceCwd(resolve(converted));
    } catch {
      try {
        const parsedUrl = new URL(normalizedUri);
        if (parsedUrl.protocol === "file:" && parsedUrl.pathname.startsWith("/")) {
          const decoded = decodeURIComponent(parsedUrl.pathname);
          const winDriveMatch = /^\/([a-zA-Z]:(?:\/.*)?)$/u.exec(decoded);
          if (winDriveMatch?.[1]) return normalizeWorkspaceCwd(uppercaseWindowsDriveLetter(winDriveMatch[1]));
          return normalizeWorkspaceCwd(decoded);
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
  }
  if (/^[a-zA-Z]:[\\/]/u.test(trimmed)) return normalizeWorkspaceCwd(uppercaseWindowsDriveLetter(trimmed));
  if (isAbsolute(trimmed)) return normalizeWorkspaceCwd(resolve(trimmed));
  return undefined;
}

function extractAgyWorkspaceUriString(item: unknown): string | undefined {
  if (typeof item === "string") return item;
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>;
    if (typeof rec.workspaceFolderAbsoluteUri === "string" && rec.workspaceFolderAbsoluteUri.trim()) {
      return rec.workspaceFolderAbsoluteUri;
    }
    if (typeof rec.gitRootAbsoluteUri === "string" && rec.gitRootAbsoluteUri.trim()) {
      return rec.gitRootAbsoluteUri;
    }
    if (typeof rec.folderUri === "string" && rec.folderUri.trim()) {
      return rec.folderUri;
    }
    if (typeof rec.uri === "string" && rec.uri.trim()) {
      return rec.uri;
    }
  }
  return undefined;
}

export function parseAgyWorkspaceUris(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map(extractAgyWorkspaceUriString)
      .filter((item): item is string => typeof item === "string")
      .map(decodeAgyWorkspaceUri)
      .filter((item): item is string => Boolean(item));
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map(extractAgyWorkspaceUriString)
          .filter((item): item is string => typeof item === "string")
          .map(decodeAgyWorkspaceUri)
          .filter((item): item is string => Boolean(item));
      }
    } catch {
      return [];
    }
  }
  const single = decodeAgyWorkspaceUri(trimmed);
  return single ? [single] : [];
}

function readProjectWorkspaceMap(geminiConfigDir?: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!geminiConfigDir) return map;
  const projectsDir = join(geminiConfigDir, "projects");
  if (!existsSync(projectsDir)) return map;
  try {
    for (const file of readdirSync(projectsDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const proj = JSON.parse(readFileSync(join(projectsDir, file), "utf8")) as Record<string, unknown>;
        if (!proj || proj.sidecar) continue;
        const id = typeof proj.id === "string" ? proj.id.trim() : "";
        if (!id || id === "default-cli-project") continue;
        const projectResources = proj.projectResources as { resources?: Array<Record<string, unknown>> } | undefined;
        const resources = Array.isArray(projectResources?.resources) ? projectResources.resources : [];
        for (const res of resources) {
          const gitFolder = res?.gitFolder as { folderUri?: unknown } | undefined;
          const rawUri = typeof res?.folderUri === "string"
            ? res.folderUri
            : typeof gitFolder?.folderUri === "string"
              ? gitFolder.folderUri
              : "";
          const decoded = rawUri ? decodeAgyWorkspaceUri(rawUri) : undefined;
          if (decoded) {
            map.set(id, decoded);
            break;
          }
        }
      } catch {
        // Ignore malformed project records.
      }
    }
  } catch {
    // Ignore unreadable project directory.
  }
  return map;
}

const SUMMARY_COLUMNS_SQL = `
  conversation_id,
  title,
  preview,
  step_count,
  last_modified_time,
  workspace_uris,
  status,
  source,
  project_id,
  parent_conversation_id,
  nesting_depth,
  not_fully_idle,
  killed,
  last_user_input_time
`;

function projectRowToCatalogRecord(
  row: Record<string, unknown>,
  options: {
    fallbackCwd: string;
    hostname: string;
    projectWorkspaces: ReadonlyMap<string, string>;
    annotation?: AgyConversationAnnotation | undefined;
  },
): AgyDesktopCatalogRecord | undefined {
  const nativeId = row.conversation_id;
  if (!isAgyConversationId(nativeId)) return undefined;

  const source = typeof row.source === "string" ? row.source.trim() : "";
  if (source === "CORTEX_TRAJECTORY_SOURCE_CLI") return undefined;

  const parentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
  if (parentId) return undefined;

  const nestingDepth = typeof row.nesting_depth === "number" ? row.nesting_depth : Number(row.nesting_depth || 0);
  if (Number.isFinite(nestingDepth) && nestingDepth > 0) return undefined;

  const killed = typeof row.killed === "number" ? row.killed : Number(row.killed || 0);
  if (killed === 1) return undefined;

  const archived = options.annotation?.archived === true;
  const projectId = typeof row.project_id === "string" && row.project_id.trim() ? row.project_id.trim() : undefined;
  const workspaces = parseAgyWorkspaceUris(row.workspace_uris);
  const projectCwd = projectId ? options.projectWorkspaces.get(projectId) : undefined;
  const cwd = workspaces[0] ?? projectCwd ?? options.fallbackCwd;
  const modifiedAt = parseSqliteTimestamp(row.last_modified_time) || parseSqliteTimestamp(row.last_user_input_time);
  const createdAt = parseSqliteTimestamp(row.last_user_input_time) || modifiedAt;
  const stepCount = typeof row.step_count === "number" && Number.isFinite(row.step_count)
    ? Math.max(0, Math.floor(row.step_count))
    : 0;
  const name = clipSessionTitle(options.annotation?.title || row.title, row.preview);
  const status = typeof row.status === "string" ? row.status : "";
  const notFullyIdle = Number(row.not_fully_idle || 0) === 1 || status === "CASCADE_RUN_STATUS_RUNNING";

  return {
    nativeId,
    archived,
    summary: {
      sessionId: publicAgyDesktopId(nativeId),
      cwd,
      agentKind: AGY_DESKTOP_KIND,
      hostname: options.hostname,
      ...(name ? { name } : {}),
      createdAt,
      modifiedAt,
      messageCount: stepCount,
      archived,
    },
    status,
    notFullyIdle,
    ...(projectId ? { projectId } : {}),
    hasExplicitWorkspace: workspaces.length > 0 || Boolean(projectCwd),
  };
}

export function isAgyCliConversationInDb(options: {
  antigravityDataDir: string;
  nativeId: string;
}): boolean {
  if (!isAgyConversationId(options.nativeId)) return false;
  const dbPath = join(options.antigravityDataDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2_000 });
    const stmt = db.prepare(`
      SELECT source
      FROM conversation_summaries
      WHERE conversation_id = ?
      LIMIT 1
    `);
    const row = stmt.get(options.nativeId) as Record<string, unknown> | undefined;
    const source = typeof row?.source === "string" ? row.source.trim() : "";
    return source === "CORTEX_TRAJECTORY_SOURCE_CLI";
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore read-only handle close errors.
    }
  }
}

export function findAgyDesktopCatalogRecordFromDb(options: {
  antigravityDataDir: string;
  nativeId: string;
  geminiConfigDir?: string | undefined;
  fallbackCwd?: string | undefined;
  hostname?: string | undefined;
}): { record?: AgyDesktopCatalogRecord | undefined; dbReadable: boolean } {
  const dbPath = join(options.antigravityDataDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) {
    return { dbReadable: true };
  }
  const fallbackCwd = normalizeWorkspaceCwd(
    options.fallbackCwd && isAbsolute(options.fallbackCwd)
      ? resolve(options.fallbackCwd)
      : homedir(),
  );
  const hostname = options.hostname ?? localHostname();
  const projectWorkspaces = readProjectWorkspaceMap(options.geminiConfigDir);
  const annotation = readAgyConversationAnnotation(options.antigravityDataDir, options.nativeId);

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2_000 });
    const stmt = db.prepare(`
      SELECT ${SUMMARY_COLUMNS_SQL}
      FROM conversation_summaries
      WHERE conversation_id = ?
      LIMIT 1
    `);
    const row = stmt.get(options.nativeId) as Record<string, unknown> | undefined;
    if (!row) return { dbReadable: true };
    const record = projectRowToCatalogRecord(row, { fallbackCwd, hostname, projectWorkspaces, annotation });
    return { ...(record ? { record } : {}), dbReadable: true };
  } catch {
    return { dbReadable: false };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore read-only handle close errors.
    }
  }
}

export function readAgyDesktopCatalogFromDb(options: {
  antigravityDataDir: string;
  geminiConfigDir?: string | undefined;
  fallbackCwd?: string | undefined;
  hostname?: string | undefined;
  limit?: number | undefined;
  archived?: boolean | undefined;
}): AgyDesktopCatalogReadResult {
  const dbPath = join(options.antigravityDataDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) {
    return { records: [], complete: true };
  }
  const annotations = readAllAgyConversationAnnotations(options.antigravityDataDir);
  const archivedIds: string[] = [];
  for (const [id, annot] of annotations) {
    if (annot.archived) archivedIds.push(id);
  }
  if (options.archived === true && archivedIds.length === 0) {
    return { records: [], complete: true };
  }

  const fallbackCwd = normalizeWorkspaceCwd(
    options.fallbackCwd && isAbsolute(options.fallbackCwd)
      ? resolve(options.fallbackCwd)
      : homedir(),
  );
  const hostname = options.hostname ?? localHostname();
  const limit = Math.max(1, Math.min(5_000, options.limit ?? 2_000));
  const projectWorkspaces = readProjectWorkspaceMap(options.geminiConfigDir);

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2_000 });

    if (options.archived === true) {
      const matched: AgyDesktopCatalogRecord[] = [];
      const chunkSize = 400;
      for (let offset = 0; offset < archivedIds.length; offset += chunkSize) {
        const chunk = archivedIds.slice(offset, offset + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const stmt = db.prepare(`
          SELECT ${SUMMARY_COLUMNS_SQL}
          FROM conversation_summaries
          WHERE conversation_id IN (${placeholders})
        `);
        const rows = stmt.all(...chunk) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const nativeId = typeof row.conversation_id === "string" ? row.conversation_id : "";
          const record = projectRowToCatalogRecord(row, {
            fallbackCwd,
            hostname,
            projectWorkspaces,
            annotation: annotations.get(nativeId),
          });
          if (record && record.archived) matched.push(record);
        }
      }
      matched.sort((a, b) => b.summary.modifiedAt - a.summary.modifiedAt);
      return {
        records: matched.slice(0, limit),
        complete: matched.length <= limit,
      };
    }

    const sqlLimit = options.archived === false
      ? Math.min(10_000, limit + archivedIds.length + 64)
      : limit;
    const stmt = db.prepare(`
      SELECT ${SUMMARY_COLUMNS_SQL}
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
      LIMIT ?
    `);
    const rows = stmt.all(sqlLimit) as Array<Record<string, unknown>>;
    const records: AgyDesktopCatalogRecord[] = [];
    let truncatedByLimit = false;

    for (const row of rows) {
      const nativeId = typeof row.conversation_id === "string" ? row.conversation_id : "";
      const record = projectRowToCatalogRecord(row, {
        fallbackCwd,
        hostname,
        projectWorkspaces,
        annotation: annotations.get(nativeId),
      });
      if (!record) continue;
      if (options.archived !== undefined && record.archived !== options.archived) continue;
      if (records.length >= limit) {
        truncatedByLimit = true;
        break;
      }
      records.push(record);
    }

    return {
      records,
      complete: rows.length < sqlLimit && !truncatedByLimit,
    };
  } catch {
    return { records: [], complete: false };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore read-only handle close errors.
    }
  }
}
