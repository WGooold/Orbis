import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentKind,
  BotDeskDigest,
  BotDeskSession,
  BotDeskWorkspace,
} from "@orbis/protocol";

import { clipTranscriptText, limitTranscript, type TranscriptAvailability } from "./bot-transcript.js";

const execFileAsync = promisify(execFile);

function canonicalHistoryCwd(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export interface BotHistorySessionRecord {
  sessionId: string;
  runtimeId: string | null;
  agentKind: AgentKind;
  cwd: string;
  repoPath: string | null;
  title: string;
  firstMessage: string | null;
  modifiedAt: number;
  online: boolean;
  /** Only catalog-backed history has a confirmed archive state. */
  archived?: boolean;
  status: "running" | "idle" | "needs_you";
  transcriptPath?: string | null;
}

export interface BotHistoryMessage {
  role: "user" | "assistant" | "system";
  text: string;
  timestamp?: number;
}

export interface BotHistorySearchQuery {
  query?: string;
  repoPath?: string;
  agentKind?: AgentKind;
  archived?: boolean;
  offset?: number;
  limit?: number;
}

export type BotSessionTarget = Pick<BotHistorySessionRecord, "agentKind" | "sessionId">;
/** Caller-supplied agentKind narrows identity, not the set of supported aliases. */
export function matchesSessionId(session: { agentKind: AgentKind; sessionId: string | null; runtimeId: string | null }, id: string): boolean {
  return session.sessionId === id || session.runtimeId === id ||
    (session.agentKind === "codex" && session.sessionId !== null && id === `codex:${session.sessionId}`);
}

export type BotReadTarget = Pick<BotHistorySessionRecord, "agentKind" | "runtimeId" | "cwd" | "archived"> & {
  sessionId: string | null;
  turnId?: string;
  limit: number;
};

export type BotArchiveOutcome = {
  status: "changed" | "unchanged" | "skipped" | "failed";
  reason: string;
};

export type BotHistoryLookup = { id: string; agentKind?: AgentKind; cwd?: string; exact?: boolean };

export interface BotHistoryProvider {
  listSessions(target?: BotHistoryLookup): Promise<BotHistorySessionRecord[]> | BotHistorySessionRecord[];
  readSessionTranscript?(
    session: BotHistorySessionRecord,
    maxMessages: number,
  ): Promise<{ messages: BotHistoryMessage[]; firstMessage?: string | null; availability?: TranscriptAvailability; truncated?: boolean;
    status?: BotHistorySessionRecord["status"]; pendingPrompt?: string | null }>;
}

interface GitCacheEntry {
  branch: string | null;
  dirtyCount: number | null;
  checkedAt: number;
}

const DEFAULT_GIT_TTL_MS = 30_000;
const DEFAULT_GIT_TIMEOUT_MS = 1_200;
const DEFAULT_MAX_READ_BYTES = 64 * 1024;
const DEFAULT_MAX_READ_MESSAGES = 20;

/**
 * ADR-0107: Cross-agent workspace & offline session history reader plus two-phase
 * 0-Token desk digest synthesis with bounded Git status caching (1.2s timeout, 30s TTL).
 */
export class BotHistoryService {
  private readonly provider: BotHistoryProvider;
  private readonly gitCache = new Map<string, GitCacheEntry>();
  private readonly gitTtlMs: number;
  private readonly gitTimeoutMs: number;

  constructor(
    provider: BotHistoryProvider,
    options?: { gitTtlMs?: number; gitTimeoutMs?: number },
  ) {
    this.provider = provider;
    this.gitTtlMs = options?.gitTtlMs ?? DEFAULT_GIT_TTL_MS;
    this.gitTimeoutMs = options?.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  }

  async listWorkspaces(options?: { refreshGit?: boolean; limit?: number }): Promise<BotDeskWorkspace[]> {
    const sessions = await this.provider.listSessions();
    const byRepo = new Map<
      string,
      {
        repoPath: string;
        name: string;
        lastActiveAt: number;
        agents: Set<AgentKind>;
      }
    >();

    for (const s of sessions) {
      const repoPath = s.repoPath || s.cwd;
      if (!repoPath) continue;
      const existing = byRepo.get(repoPath);
      if (!existing) {
        byRepo.set(repoPath, {
          repoPath,
          name: path.basename(repoPath) || repoPath,
          lastActiveAt: s.modifiedAt,
          agents: new Set([s.agentKind]),
        });
      } else {
        existing.lastActiveAt = Math.max(existing.lastActiveAt, s.modifiedAt);
        existing.agents.add(s.agentKind);
      }
    }

    const sorted = [...byRepo.values()]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .slice(0, Math.min(32, Math.max(1, options?.limit ?? 16)));

    const now = Date.now();
    const workspaces: BotDeskWorkspace[] = [];
    for (const entry of sorted) {
      const cached = this.gitCache.get(entry.repoPath);
      let branch: string | null = cached?.branch ?? null;
      let dirtyCount: number | null = cached?.dirtyCount ?? null;

      if (options?.refreshGit && (!cached || now - cached.checkedAt >= this.gitTtlMs)) {
        const probed = await this.probeGitStatus(entry.repoPath);
        this.gitCache.set(entry.repoPath, { ...probed, checkedAt: Date.now() });
        branch = probed.branch;
        dirtyCount = probed.dirtyCount;
      }

      workspaces.push({
        repoPath: entry.repoPath,
        name: entry.name,
        branch,
        dirtyCount,
        lastActiveAt: entry.lastActiveAt,
        agents: [...entry.agents],
      });
    }
    return workspaces;
  }

  async searchHistory(params: BotHistorySearchQuery = {}): Promise<BotHistorySessionRecord[]> {
    const sessions = await this.provider.listSessions();
    const q = (params.query ?? "").trim().toLowerCase();
    const repoFilter = (params.repoPath ?? "").trim();
    const offset = Math.max(0, params.offset ?? 0);
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));

    return sessions
      .filter((s) => {
        if (params.agentKind && s.agentKind !== params.agentKind) return false;
        if (params.archived !== undefined && s.archived !== params.archived) return false;
        if (repoFilter && s.repoPath !== repoFilter && s.cwd !== repoFilter && !s.cwd.startsWith(repoFilter + path.sep)) {
          return false;
        }
        if (!q) return true;
        const haystack = `${s.title}\n${s.firstMessage ?? ""}\n${s.cwd}\n${s.sessionId}`.toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
      .slice(offset, offset + limit);
  }

  async readSession(
    sessionId: string,
    options?: Omit<BotHistoryLookup, "id"> & { maxMessages?: number; maxBytes?: number; displayText?: (text: string) => string },
  ): Promise<{ session: BotHistorySessionRecord | null; messages: BotHistoryMessage[]; truncated: boolean;
    availability?: TranscriptAvailability; pendingPrompt?: string | null }> {
    const targetCanonCwd = options?.cwd !== undefined ? canonicalHistoryCwd(options.cwd) : undefined;
    const sessions = (await this.provider.listSessions({ id: sessionId, ...options }))
      .filter(s => (!options?.agentKind || s.agentKind === options.agentKind) && (targetCanonCwd === undefined || canonicalHistoryCwd(s.cwd) === targetCanonCwd));
    const exact = sessions.filter(s => s.sessionId === sessionId);
    const aliases = options?.exact ? [] : sessions.filter(s => matchesSessionId(s, sessionId));
    const live = aliases.filter(s => s.online && s.runtimeId === sessionId);
    const candidates = live.length ? live : exact.length ? exact : aliases;
    const found = candidates.length === 1 ? candidates[0]! : null;
    if (!found) {
      return { session: null, messages: [], truncated: false };
    }

    const maxMessages = Math.min(50, Math.max(1, options?.maxMessages ?? DEFAULT_MAX_READ_MESSAGES));
    const maxBytes = Math.min(DEFAULT_MAX_READ_BYTES, Math.max(1024, options?.maxBytes ?? DEFAULT_MAX_READ_BYTES));

    if (this.provider.readSessionTranscript) {
      const transcript = await this.provider.readSessionTranscript(found, maxMessages + 1);
      const display = options?.displayText ?? (text => text);
      const pages = limitTranscript(transcript.messages.map(msg => ({ ...msg, text: display(msg.text) })), maxMessages, maxBytes);
      const first = transcript.firstMessage !== undefined ? transcript.firstMessage : found.firstMessage;
      const firstMessage = first?.trim() ? clipTranscriptText(display(first), 200) : null;
      // Catalog records without a name use their preview as the title. Do not expose
      // that preview after a native correction or rollback, even via another field.
      const title = found.title === found.firstMessage ? firstMessage || found.cwd : display(found.title);
      return {
        session: { ...found, title, firstMessage, status: transcript.status ?? found.status },
        ...pages, truncated: pages.truncated || transcript.truncated === true,
        ...(transcript.availability === undefined ? {} : { availability: transcript.availability }),
        ...(transcript.pendingPrompt === undefined ? {} : { pendingPrompt: transcript.pendingPrompt === null ? null : display(transcript.pendingPrompt) }),
      };
    }

    if (found.transcriptPath) {
      const msgs = await this.readJsonlTail(found.transcriptPath, maxMessages, maxBytes);
      return { session: found, messages: msgs, truncated: msgs.length >= maxMessages };
    }

    return { session: found, messages: [], truncated: false };
  }

  async buildDeskDigest(
    watchedRuntimeIds: ReadonlySet<string>,
    options?: { refreshGit?: boolean },
  ): Promise<BotDeskDigest> {
    const sessions = await this.provider.listSessions();
    const externalSessions: BotDeskSession[] = sessions
      .filter((s) => s.online && s.runtimeId)
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
      .slice(0, 64)
      .map((s) => ({
        runtimeId: s.runtimeId!,
        sessionId: s.sessionId,
        agentKind: s.agentKind,
        title: s.title,
        cwd: s.cwd,
        status: s.status,
        watched: watchedRuntimeIds.has(s.runtimeId!),
        updatedAt: s.modifiedAt,
      }));

    const recentWorkspaces = await this.listWorkspaces({
      refreshGit: options?.refreshGit ?? false,
      limit: 16,
    });

    const gitReady = recentWorkspaces.every((w) => w.dirtyCount !== null || !options?.refreshGit);
    return {
      generatedAt: Date.now(),
      gitReady,
      externalSessions,
      recentWorkspaces,
    };
  }

  private async readJsonlTail(
    filePath: string,
    maxMessages: number,
    maxBytes: number,
  ): Promise<BotHistoryMessage[]> {
    try {
      const stat = await fs.stat(filePath);
      const readSize = Math.min(stat.size, maxBytes * 2);
      const handle = await fs.open(filePath, "r");
      try {
        const buffer = Buffer.alloc(readSize);
        await handle.read(buffer, 0, readSize, Math.max(0, stat.size - readSize));
        const lines = buffer.toString("utf8").split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
        const parsed: BotHistoryMessage[] = [];
        for (const line of lines) {
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            const role = obj.role === "user" || obj.role === "assistant" ? obj.role : null;
            if (!role) continue;
            const rawContent = obj.content ?? obj.text;
            const text =
              typeof rawContent === "string"
                ? rawContent
                : Array.isArray(rawContent)
                  ? rawContent
                      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
                      .filter(Boolean)
                      .join("\n")
                  : "";
            if (!text.trim()) continue;
            const msg: BotHistoryMessage = {
              role,
              text: text.slice(0, 4096),
            };
            if (typeof obj.timestamp === "number") {
              msg.timestamp = obj.timestamp;
            }
            parsed.push(msg);
          } catch {
            // Skip partial leading line or non-message JSONL entry.
          }
        }
        return limitTranscript(parsed, maxMessages, maxBytes).messages;
      } finally {
        await handle.close();
      }
    } catch {
      return [];
    }
  }

  private async probeGitStatus(repoPath: string): Promise<{ branch: string | null; dirtyCount: number | null }> {
    try {
      const [{ stdout: branchOut }, { stdout: statusOut }] = await Promise.all([
        execFileAsync("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], {
          timeout: this.gitTimeoutMs,
          maxBuffer: 64 * 1024,
        }),
        execFileAsync("git", ["-C", repoPath, "status", "--porcelain"], {
          timeout: this.gitTimeoutMs,
          maxBuffer: 256 * 1024,
        }),
      ]);
      const branch = branchOut.trim() || null;
      const dirtyLines = statusOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
      return { branch, dirtyCount: dirtyLines.length };
    } catch {
      return { branch: null, dirtyCount: null };
    }
  }
}
