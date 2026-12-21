import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { AgentSessionSummary } from "@orbis/protocol";
import { isAgyConversationId } from "./agy-agent-tasks.js";
import { localHostname } from "./sessions.js";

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

export interface AgyDesktopCatalogRecord {
  readonly nativeId: string;
  readonly summary: AgentSessionSummary;
  readonly status: string;
  readonly notFullyIdle: boolean;
  readonly projectId?: string | undefined;
  readonly hasExplicitWorkspace: boolean;
}

export interface AgyDesktopCatalogReadResult {
  readonly records: AgyDesktopCatalogRecord[];
  readonly complete: boolean;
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
    let normalizedUri = trimmed;
    // Antigravity on Windows can percent-encode drive colons (e.g. file:///c%3A/Users/...).
    normalizedUri = normalizedUri.replace(/^file:\/\/\/([a-zA-Z])%3[aA]\//u, "file:///$1:/");
    try {
      const converted = fileURLToPath(normalizedUri);
      if (isAbsolute(converted)) return resolve(converted);
    } catch {
      try {
        const parsedUrl = new URL(normalizedUri);
        if (parsedUrl.protocol === "file:" && parsedUrl.pathname.startsWith("/")) {
          return decodeURIComponent(parsedUrl.pathname);
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
  }
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return undefined;
}

export function parseAgyWorkspaceUris(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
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

export function readAgyDesktopCatalogFromDb(options: {
  antigravityDataDir: string;
  fallbackCwd?: string | undefined;
  hostname?: string | undefined;
  limit?: number | undefined;
}): AgyDesktopCatalogReadResult {
  const dbPath = join(options.antigravityDataDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) {
    return { records: [], complete: true };
  }
  const fallbackCwd = options.fallbackCwd && isAbsolute(options.fallbackCwd)
    ? resolve(options.fallbackCwd)
    : homedir();
  const hostname = options.hostname ?? localHostname();
  const limit = Math.max(1, Math.min(5_000, options.limit ?? 2_000));

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2_000 });
    const stmt = db.prepare(`
      SELECT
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
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
      LIMIT ?
    `);
    const rows = stmt.all(limit) as Array<Record<string, unknown>>;
    const records: AgyDesktopCatalogRecord[] = [];

    for (const row of rows) {
      const nativeId = row.conversation_id;
      if (!isAgyConversationId(nativeId)) continue;

      const source = typeof row.source === "string" ? row.source.trim() : "";
      if (source === "CORTEX_TRAJECTORY_SOURCE_CLI") continue;

      const parentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
      if (parentId) continue;

      const nestingDepth = typeof row.nesting_depth === "number" ? row.nesting_depth : Number(row.nesting_depth || 0);
      if (Number.isFinite(nestingDepth) && nestingDepth > 0) continue;

      const killed = typeof row.killed === "number" ? row.killed : Number(row.killed || 0);
      if (killed === 1) continue;

      const workspaces = parseAgyWorkspaceUris(row.workspace_uris);
      const cwd = workspaces[0] ?? fallbackCwd;
      const modifiedAt = parseSqliteTimestamp(row.last_modified_time) || parseSqliteTimestamp(row.last_user_input_time);
      const createdAt = parseSqliteTimestamp(row.last_user_input_time) || modifiedAt;
      const stepCount = typeof row.step_count === "number" && Number.isFinite(row.step_count)
        ? Math.max(0, Math.floor(row.step_count))
        : 0;
      const name = clipSessionTitle(row.title, row.preview);
      const status = typeof row.status === "string" ? row.status : "";
      const notFullyIdle = Number(row.not_fully_idle || 0) === 1 || status === "CASCADE_RUN_STATUS_RUNNING";
      const projectId = typeof row.project_id === "string" && row.project_id.trim() ? row.project_id.trim() : undefined;

      records.push({
        nativeId,
        summary: {
          sessionId: publicAgyDesktopId(nativeId),
          cwd,
          agentKind: AGY_DESKTOP_KIND,
          hostname,
          ...(name ? { name } : {}),
          createdAt,
          modifiedAt,
          messageCount: stepCount,
        },
        status,
        notFullyIdle,
        ...(projectId ? { projectId } : {}),
        hasExplicitWorkspace: workspaces.length > 0,
      });
    }

    return {
      records,
      complete: rows.length < limit,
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
