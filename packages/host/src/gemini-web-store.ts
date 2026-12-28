import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { AgentSessionSummarySchema, ChatMessageSchema, RemoteSessionEntrySchema, type AgentSessionSummary, type ChatMessage, type RemoteContent, type RemoteSessionEntry } from "@orbis/protocol";
import type { NativeTranscript } from "./bot-transcript.js";
import {
  normalizeGeminiAccount,
  normalizeGeminiWebModelId,
  normalizeGeminiWebThinkingLevel,
  type GeminiWebMode,
} from "./gemini-web-types.js";

export const GEMINI_WEB_SESSION_PREFIX = "gemini-web:";
export const SHARED_GEMINI_AGENT_CHAT_ID = "agent";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export const GEMINI_BOUND_URL_RE = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:app\/[A-Za-z0-9_-]+|agent(?:\/[A-Za-z0-9_-]+)?)(?:[/?#].*)?$/u;
const MAX_ENTRIES = 100_000;

export type GeminiWebSession = {
  readonly sessionId: string;
  readonly runtimeId: string;
  cwd: string;
  readonly createdAt: number;
  modifiedAt: number;
  entries: RemoteSessionEntry[];
  archived: boolean;
  chatUrl?: string | undefined;
  geminiChatId?: string | undefined;
  boundChatMode?: GeminiWebMode | undefined;
  account?: string | undefined;
  pendingHandoff?: boolean | undefined;
  model: string;
  thinking: string;
  mode: GeminiWebMode;
  mcpAttachment: string;
  workspacePromptCwd?: string | undefined;
  name?: string | undefined;
};

type StoredSession = {
  version: 1;
  sessionId: string;
  runtimeId: string;
  cwd: string;
  createdAt: number;
  modifiedAt: number;
  archived: boolean;
  chatUrl?: string;
  geminiChatId?: string;
  boundChatMode?: GeminiWebMode;
  account?: string;
  pendingHandoff?: boolean;
  model: string;
  thinking: string;
  mode?: GeminiWebMode;
  mcpAttachment?: string;
  workspacePromptCwd?: string;
  name?: string;
  entries: RemoteSessionEntry[];
};

type JsonRecord = Record<string, unknown>;
function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function sessionUuid(sessionId: string): string | undefined {
  const uuid = sessionId.startsWith(GEMINI_WEB_SESSION_PREFIX) ? sessionId.slice(GEMINI_WEB_SESSION_PREFIX.length) : "";
  return UUID.test(uuid) ? uuid : undefined;
}
export function geminiChatIdFromUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "gemini.google.com") return undefined;
    const appMatch = /^\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]+)(?:\/|$)/u.exec(url.pathname);
    if (appMatch?.[1]) return appMatch[1];
    const agentSubMatch = /^\/(?:u\/\d+\/)?agent\/([A-Za-z0-9_-]+)(?:\/|$)/u.exec(url.pathname);
    if (agentSubMatch?.[1]) return `agent:${agentSubMatch[1]}`;
    if (/^\/(?:u\/\d+\/)?agent\/?$/u.test(url.pathname)) return SHARED_GEMINI_AGENT_CHAT_ID;
    return undefined;
  } catch { return undefined; }
}
export function isSharedGeminiAgentChatId(chatId: string | undefined): boolean {
  return chatId === SHARED_GEMINI_AGENT_CHAT_ID;
}
function stringField(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length <= maximum ? value : undefined;
}
function parseStored(value: unknown): GeminiWebSession | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.sessionId !== "string" || typeof value.runtimeId !== "string" ||
      sessionUuid(value.sessionId) === undefined || value.runtimeId !== value.sessionId || typeof value.cwd !== "string" ||
      value.cwd.length > 4096 || typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt) ||
      typeof value.modifiedAt !== "number" || !Number.isSafeInteger(value.modifiedAt) || typeof value.archived !== "boolean" ||
      !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES || typeof value.model !== "string" || typeof value.thinking !== "string") return undefined;
  const entries: RemoteSessionEntry[] = [];
  try {
    for (const rawEntry of value.entries) {
      const entry = RemoteSessionEntrySchema.parse(rawEntry);
      if (entry.data.message !== undefined) ChatMessageSchema.parse(entry.data.message);
      entries.push(entry);
    }
  } catch { return undefined; }
  const chatUrl = stringField(value.chatUrl, 4096);
  const geminiChatId = stringField(value.geminiChatId, 256);
  if (chatUrl !== undefined && (!GEMINI_BOUND_URL_RE.test(chatUrl) || geminiChatIdFromUrl(chatUrl) !== geminiChatId)) return undefined;
  if (chatUrl === undefined && geminiChatId !== undefined) return undefined;
  const name = stringField(value.name, 256);
  const workspacePromptCwd = stringField(value.workspacePromptCwd, 4096);
  const mode: GeminiWebMode = value.mode === "chat" ? "chat" : "task";
  const boundChatMode: GeminiWebMode | undefined =
    value.boundChatMode === "chat" || value.boundChatMode === "task" ? value.boundChatMode : undefined;
  const account = normalizeGeminiAccount(stringField(value.account, 256));
  const pendingHandoff = value.pendingHandoff === true ? true : undefined;
  const rawMcp = stringField(value.mcpAttachment, 512)?.trim();
  const mcpAttachment = rawMcp && rawMcp.length > 0 ? rawMcp : "current";
  return {
    sessionId: value.sessionId,
    runtimeId: value.runtimeId,
    cwd: value.cwd,
    createdAt: value.createdAt,
    modifiedAt: value.modifiedAt,
    archived: value.archived,
    entries,
    model: normalizeGeminiWebModelId(value.model.slice(0, 1024)),
    thinking: normalizeGeminiWebThinkingLevel(value.thinking.slice(0, 64)),
    mode,
    mcpAttachment,
    ...(chatUrl === undefined ? {} : { chatUrl, geminiChatId, ...(boundChatMode ? { boundChatMode } : {}) }),
    ...(account === undefined ? {} : { account }),
    ...(pendingHandoff ? { pendingHandoff: true } : {}),
    ...(name === undefined ? {} : { name }),
    ...(workspacePromptCwd === undefined ? {} : { workspacePromptCwd }),
  };
}
function toStored(session: GeminiWebSession): StoredSession {
  return {
    version: 1,
    sessionId: session.sessionId,
    runtimeId: session.runtimeId,
    cwd: session.cwd,
    createdAt: session.createdAt,
    modifiedAt: session.modifiedAt,
    archived: session.archived,
    ...(session.chatUrl ? { chatUrl: session.chatUrl } : {}),
    ...(session.geminiChatId ? { geminiChatId: session.geminiChatId } : {}),
    ...(session.chatUrl && session.boundChatMode ? { boundChatMode: session.boundChatMode } : {}),
    ...(session.account ? { account: session.account } : {}),
    ...(session.pendingHandoff ? { pendingHandoff: true } : {}),
    model: session.model,
    thinking: session.thinking,
    mode: session.mode,
    mcpAttachment: session.mcpAttachment,
    ...(session.workspacePromptCwd ? { workspacePromptCwd: session.workspacePromptCwd } : {}),
    ...(session.name ? { name: session.name } : {}),
    entries: session.entries,
  };
}
function messageText(message: ChatMessage): string {
  return message.content.filter((item): item is Extract<RemoteContent, { type: "text" }> => item.type === "text").map(item => item.text).join("\n");
}

function sameWorkspacePath(left: string, right: string): boolean {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

async function renameAtomically(temporary: string, target: string): Promise<void> {
  const retryCodes = new Set(["EPERM", "EACCES", "EBUSY"]);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
        if (!retryCodes.has(code) || attempt >= 4) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 20 * (attempt + 1)));
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Atomic, permission-restricted local authority for Gemini Web session identity and history. */
export class GeminiWebSessionStore {
  readonly #directory: string;
  #tail: Promise<void> = Promise.resolve();

  constructor(stateDir: string) {
    this.#directory = join(stateDir, "gemini-web", "sessions");
  }

  get directory(): string { return this.#directory; }

  async initialize(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await chmod(join(this.#directory, ".."), 0o700).catch(() => undefined);
    await chmod(this.#directory, 0o700);
  }

  #serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(action);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  #file(sessionId: string): string {
    const uuid = sessionUuid(sessionId);
    if (!uuid) throw new Error("invalid_gemini_web_session_id");
    return join(this.#directory, `${uuid}.json`);
  }

  async #readFile(path: string): Promise<GeminiWebSession | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      return parseStored(parsed);
    } catch { return undefined; }
  }

  async #listUnsafe(): Promise<GeminiWebSession[]> {
    let names: string[];
    try { names = await readdir(this.#directory); } catch { return []; }
    const result: GeminiWebSession[] = [];
    for (const name of names) {
      if (!/^[0-9a-f-]{36}\.json$/iu.test(name)) continue;
      const session = await this.#readFile(join(this.#directory, name));
      if (session && `${sessionUuid(session.sessionId)}.json`.toLowerCase() === name.toLowerCase()) result.push(session);
    }
    return result.sort((left, right) => right.modifiedAt - left.modifiedAt);
  }

  async #write(session: GeminiWebSession): Promise<void> {
    await this.initialize();
    const path = this.#file(session.sessionId);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(toStored(session))}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600).catch(() => undefined);
    await renameAtomically(temporary, path);
  }

  async list(archived?: boolean): Promise<GeminiWebSession[]> {
    return this.#serialize(async () => (await this.#listUnsafe()).filter(session => archived === undefined || session.archived === archived));
  }

  async get(sessionId: string): Promise<GeminiWebSession | undefined> {
    return this.#serialize(async () => this.#readFile(this.#file(sessionId)));
  }

  async create(
    cwd: string,
    configuration?: {
      model?: string | undefined;
      thinking?: string | undefined;
      mode?: GeminiWebMode | undefined;
      mcpAttachment?: string | undefined;
    },
  ): Promise<GeminiWebSession> {
    if (!isAbsolute(cwd) || cwd.length > 4096) throw new Error("cwd_missing");
    return this.#serialize(async () => {
      const now = Date.now();
      const sessionId = `${GEMINI_WEB_SESSION_PREFIX}${randomUUID()}`;
      const session: GeminiWebSession = {
        sessionId,
        runtimeId: sessionId,
        cwd: resolve(cwd),
        createdAt: now,
        modifiedAt: now,
        entries: [],
        archived: false,
        model: normalizeGeminiWebModelId(configuration?.model),
        thinking: normalizeGeminiWebThinkingLevel(configuration?.thinking),
        mode: configuration?.mode === "chat" ? "chat" : "task",
        mcpAttachment: configuration?.mcpAttachment?.trim() || "current",
      };
      await this.#write(session);
      return session;
    });
  }

  async update(sessionId: string, change: (session: GeminiWebSession) => void): Promise<GeminiWebSession> {
    return this.#serialize(async () => {
      const session = await this.#readFile(this.#file(sessionId));
      if (!session) throw new Error("gemini_web_session_not_found");
      change(session);
      session.modifiedAt = Date.now();
      await this.#write(session);
      return session;
    });
  }

  async updateCwd(sessionId: string, nextCwd: string): Promise<GeminiWebSession> {
    if (!isAbsolute(nextCwd) || nextCwd.length > 4096) throw new Error("cwd_missing");
    const resolved = resolve(nextCwd);
    return this.update(sessionId, session => {
      if (!sameWorkspacePath(session.cwd, resolved)) {
        session.cwd = resolved;
        delete session.workspacePromptCwd;
      }
    });
  }

  async recentWorkspaces(limit = 12): Promise<string[]> {
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      const ordered = [
        ...all.filter(item => !item.archived),
        ...all.filter(item => item.archived),
      ];
      const seen = new Set<string>();
      const result: string[] = [];
      for (const session of ordered) {
        if (!session.cwd || !isAbsolute(session.cwd)) continue;
        const resolved = resolve(session.cwd);
        const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(resolved);
        if (result.length >= limit) break;
      }
      return result;
    });
  }

  async setArchived(sessionId: string, archived: boolean): Promise<void> {
    await this.update(sessionId, session => { session.archived = archived; });
  }

  async bindChat(
    sessionId: string,
    chatUrl: string | undefined,
    boundMode?: GeminiWebMode,
    account?: string,
  ): Promise<GeminiWebSession> {
    return this.#serialize(async () => {
      const session = await this.#readFile(this.#file(sessionId));
      if (!session) throw new Error("gemini_web_session_not_found");
      if (chatUrl === undefined || chatUrl === "") {
        delete session.chatUrl;
        delete session.geminiChatId;
        delete session.boundChatMode;
        delete session.account;
        delete session.workspacePromptCwd;
      } else {
        const chatId = geminiChatIdFromUrl(chatUrl);
        if (!chatId || !GEMINI_BOUND_URL_RE.test(chatUrl)) throw new Error("invalid_gemini_chat_url");
        if (!isSharedGeminiAgentChatId(chatId)) {
          const owner = (await this.#listUnsafe()).find(candidate => !candidate.archived && candidate.sessionId !== sessionId && candidate.geminiChatId === chatId);
          if (owner) throw new Error("gemini_chat_already_bound");
        }
        session.chatUrl = chatUrl;
        session.geminiChatId = chatId;
        session.boundChatMode = boundMode ?? session.mode;
        const normalizedAccount = normalizeGeminiAccount(account);
        if (normalizedAccount) {
          session.account = normalizedAccount;
        }
        delete session.pendingHandoff;
      }
      session.modifiedAt = Date.now();
      await this.#write(session);
      return session;
    });
  }

  async markPendingHandoff(sessionId: string): Promise<GeminiWebSession> {
    return this.#serialize(async () => {
      const session = await this.#readFile(this.#file(sessionId));
      if (!session) throw new Error("gemini_web_session_not_found");
      delete session.chatUrl;
      delete session.geminiChatId;
      delete session.boundChatMode;
      delete session.account;
      delete session.workspacePromptCwd;
      session.pendingHandoff = true;
      session.modifiedAt = Date.now();
      await this.#write(session);
      return session;
    });
  }

  async findByChatUrl(chatUrl: string, preferredSessionId?: string): Promise<GeminiWebSession | undefined> {
    const chatId = geminiChatIdFromUrl(chatUrl);
    if (!chatId) return undefined;
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      if (isSharedGeminiAgentChatId(chatId)) {
        if (preferredSessionId) {
          const preferred = all.find(session =>
            session.sessionId === preferredSessionId &&
            !session.archived &&
            (session.geminiChatId === chatId || session.mode === "task"),
          );
          if (preferred) return preferred;
        }
        return all.find(session => !session.archived && session.geminiChatId === chatId);
      }
      return all.find(session => !session.archived && session.geminiChatId === chatId);
    });
  }

  async hasArchivedOwner(chatUrl: string): Promise<boolean> {
    const chatId = geminiChatIdFromUrl(chatUrl);
    if (!chatId || isSharedGeminiAgentChatId(chatId)) return false;
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      if (all.some(session => !session.archived && session.geminiChatId === chatId)) return false;
      return all.some(session => session.archived && session.geminiChatId === chatId);
    });
  }

  async findArchivedByChatUrl(chatUrl: string): Promise<GeminiWebSession | undefined> {
    const chatId = geminiChatIdFromUrl(chatUrl);
    if (!chatId || isSharedGeminiAgentChatId(chatId)) return undefined;
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      if (all.some(session => !session.archived && session.geminiChatId === chatId)) return undefined;
      return all.find(session => session.archived && session.geminiChatId === chatId);
    });
  }

  async knownChatIds(limit = 500): Promise<string[]> {
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      const seen = new Set<string>();
      const result: string[] = [];
      for (const session of all) {
        const chatId = session.geminiChatId;
        if (!chatId || isSharedGeminiAgentChatId(chatId) || seen.has(chatId)) continue;
        seen.add(chatId);
        result.push(chatId);
        if (result.length >= limit) break;
      }
      return result;
    });
  }

  async deleteByChatIds(chatIds: readonly string[], currentAccount?: string): Promise<GeminiWebSession[]> {
    const wanted = new Set(
      chatIds
        .map(id => id.trim())
        .filter(id => id.length > 0 && !isSharedGeminiAgentChatId(id)),
    );
    if (wanted.size === 0) return [];
    const normalizedCurrent = normalizeGeminiAccount(currentAccount);
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      const matched = all.filter(session => {
        if (session.geminiChatId === undefined || !wanted.has(session.geminiChatId)) return false;
        if (normalizedCurrent && session.account && session.account !== normalizedCurrent) return false;
        return true;
      });
      for (const session of matched) {
        await rm(this.#file(session.sessionId), { force: true }).catch(() => undefined);
      }
      return matched;
    });
  }

  async findLatestForWorkspace(cwd: string, mode?: GeminiWebMode): Promise<GeminiWebSession | undefined> {
    if (!isAbsolute(cwd) || cwd.length > 4096) return undefined;
    return this.#serialize(async () => {
      const all = await this.#listUnsafe();
      return all.find(session =>
        !session.archived &&
        sameWorkspacePath(session.cwd, cwd) &&
        (mode === undefined || session.mode === mode),
      );
    });
  }

  async appendMessages(sessionId: string, messages: readonly ChatMessage[]): Promise<GeminiWebSession> {
    return this.update(sessionId, session => {
      let parentId = session.entries.at(-1)?.entryId ?? null;
      for (const message of messages) {
        const entryId = randomUUID();
        const entry = RemoteSessionEntrySchema.parse({
          entryId,
          parentId,
          type: "message",
          timestamp: new Date(message.timestamp).toISOString(),
          data: { message },
        });
        session.entries.push(entry);
        parentId = entryId;
      }
      if (session.entries.length > MAX_ENTRIES) session.entries.splice(0, session.entries.length - MAX_ENTRIES);
    });
  }

  async addMessage(sessionId: string, message: ChatMessage): Promise<RemoteSessionEntry> {
    const session = await this.update(sessionId, current => {
      const entryId = randomUUID();
      const entry = RemoteSessionEntrySchema.parse({
        entryId,
        parentId: current.entries.at(-1)?.entryId ?? null,
        type: "message",
        timestamp: new Date(message.timestamp).toISOString(),
        data: { message },
      });
      current.entries.push(entry);
    });
    return session.entries.at(-1)!;
  }

  async readEntry(sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    const session = await this.get(sessionId);
    return session?.entries.find(entry => entry.entryId === entryId);
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const sessions = await this.list(archived);
    let localHost = "unknown";
    try { localHost = hostname().trim() || "unknown"; } catch { /* use explicit unknown identity */ }
    return sessions.map(session => AgentSessionSummarySchema.parse({
      sessionId: session.sessionId,
      agentKind: "geminiWeb",
      cwd: session.cwd,
      hostname: localHost,
      ...(session.name ? { name: session.name } : {}),
      createdAt: session.createdAt,
      modifiedAt: session.modifiedAt,
      messageCount: session.entries.filter(entry => isRecord(entry.data.message)).length,
      archived: session.archived,
    }));
  }

  async readTranscript(sessionId: string, cwd: string, limit: number): Promise<NativeTranscript | undefined> {
    if (!Number.isInteger(limit) || limit < 1) return undefined;
    const session = await this.get(sessionId);
    if (!session || !sameWorkspacePath(cwd, session.cwd)) return undefined;
    const messages = session.entries.flatMap(entry => {
      const raw = entry.data.message;
      if (!isRecord(raw) || (raw.role !== "user" && raw.role !== "assistant")) return [];
      const parsed = ChatMessageSchema.safeParse(raw);
      if (!parsed.success) return [];
      const role = parsed.data.role;
      if (role !== "user" && role !== "assistant") return [];
      const projected = messageText(parsed.data);
      return projected ? [{ role, text: projected }] : [];
    });
    return {
      availability: "verified",
      messages: messages.slice(-limit),
      firstMessage: messages.find(message => message.role === "user")?.text ?? null,
      truncated: messages.length > limit,
    };
  }
}
