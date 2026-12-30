import { appendFile, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  WIRE_LIVE_LIMIT_BYTES,
  type BotEngineKind,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
} from "@orbis/protocol";
import type { ToolContentReader, ToolContentStore } from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import type { BotCoreStreamEvent, BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  normalizeBackgroundAssistantText,
  type SessionProfile,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
} from "./session-profile.js";

export const BOT_ENGINE_LABELS: Readonly<Record<BotEngineKind, string>> = {
  orbis: "Orbis Bot",
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  pi: "Pi",
};

export interface BotEngineCapabilityOption {
  value: string;
  label: string;
  description?: string;
}

export interface BotEngineCapabilities {
  models?: BotEngineCapabilityOption[];
  thinkingLevels?: BotEngineCapabilityOption[];
  permissionModes?: BotEngineCapabilityOption[];
  currentModel?: string | null;
  currentModelInfo?: { provider: string; id: string; name?: string } | null;
  currentThinking?: string | null;
  currentPermissionMode?: string | null;
  modelLabel?: string | null;
  ready: boolean;
  unavailableReason?: string;
}

export interface BotEngineInteractionOption {
  value: string;
  label: string;
  description?: string;
}

export interface BotEngineInteractionRequest {
  requestId: string;
  extensionId: string;
  kind: "confirm" | "select" | "input";
  title: string;
  description?: string;
  options?: BotEngineInteractionOption[];
}

export type BotEngineInteractionReply =
  | { decision: "confirm"; confirmed: boolean }
  | { decision: "select"; value: string }
  | { decision: "input"; value: string }
  | { decision: "cancel" };

export type BotEngineEvent =
  | BotCoreStreamEvent
  | { type: "session_bound"; engineSessionId: string }
  | { type: "capabilities_changed"; capabilities: BotEngineCapabilities }
  | { type: "interaction_request"; request: BotEngineInteractionRequest }
  | { type: "interaction_resolved"; requestId: string };

export interface BotEnginePromptOptions {
  images?: ImageContent[];
  /** Raw user text (without internal memory delta) for transcript mirroring. */
  displayUserText?: string;
  isBackground?: boolean;
}

export interface BotManagedSessionCallbacks {
  readonly onEvent: (event: RuntimeEvent) => void;
  readonly onMetadataChange: (metadata: RuntimeMetadata) => void;
  readonly onStateChanged?: (() => void) | undefined;
  readonly getBotIdentity: () => {
    readonly botName: string;
    readonly homeDir: string;
    readonly hostname: string;
    readonly notices: readonly ChatMessage[];
  };
  readonly getSkillCommands: () => readonly RuntimeSlashCommand[];
}

/**
 * ADR-0115: Direct native-session bridge implemented by unified Bot engines (AGY in Phase 1,
 * Codex/Claude/Pi/OrbisCore in Phases 2–4). Lets `BotForemanBackend` route commands, events,
 * metadata, and entry reads straight through the standard AgentBackend state machine.
 */
export interface BotManagedSessionHost {
  readonly toolContents?: ToolContentReader | undefined;
  setToolContentStore?(store: ToolContentStore, hostId: string): void;
  attachHost(callbacks: BotManagedSessionCallbacks): void;
  detachHost(): void;
  hydrate?(): Promise<void>;
  isRunning(): boolean;
  hasPendingInteractions(): boolean;
  metadata(): RuntimeMetadata;
  readSessionEntry(entryId: string): Promise<RemoteSessionEntry | undefined>;
  dispatchCommand(commandId: string, command: RuntimeCommand): CommandDispatch;
  submitPrompt(request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome>;
  appendNotice(message: ChatMessage): void;
  announce(): void;
  syncNotifications(): void;
  setPredictionInterest?(interested: boolean): void;
  refreshIdentity(): void;
  stop(): Promise<void>;
  resetSession(): Promise<void>;
}

export interface BotEngineAdapter {
  readonly kind: BotEngineKind;
  /** Present when this engine runs directly on a standard AgentBackend via ADR-0115. */
  readonly managedSession?: BotManagedSessionHost | undefined;
  subscribe(listener: (event: BotEngineEvent) => void): () => void;
  isRunning(): boolean;
  getEngineSessionId(): string | null;
  getCapabilities(): Promise<BotEngineCapabilities>;
  getCachedCapabilities(): BotEngineCapabilities;
  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]>;
  prompt(text: string, options?: BotEnginePromptOptions): Promise<string>;
  abort(): Promise<void>;
  setModel?(modelValue: string): Promise<void>;
  setThinkingLevel?(level: string): Promise<void>;
  setPermissionMode?(mode: string): Promise<void>;
  respondInteraction?(requestId: string, reply: BotEngineInteractionReply): Promise<boolean>;
  resetSession(): Promise<void>;
  close(): Promise<void>;
}

/** Exact foreman tool names produced by `createBotForemanTools` (`bot-tools.ts`). */
export const BOT_FOREMAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_workspaces",
  "read_project_guide",
  "search_history",
  "read_session",
  "set_sessions_archived",
  "look_around",
  "query_subscription_quota",
  "switch_subscription_account",
  "list_workbench",
  "manage_workbench",
  "watch_session",
  "unwatch_session",
  "resume_session",
  "worker_launch_options",
  "worker_settings",
  "dispatch_worker",
  "retry_worker_configuration",
  "send_to_worker",
  "stop_worker",
  "cleanup_worktree",
  "list_approvals",
  "resolve_approval",
  "propose_decision",
  "withdraw_decision",
  "list_decisions",
  "wait_condition",
  "cancel_wait",
  "memory_show",
  "memory_search",
  "memory_update",
  "memory_forget",
  "memory_demote",
  "memory_retire",
  "memory_undo",
  "list_bots",
  "ask_bot",
  "read_skill",
  "list_skill_catalog",
  "install_skill",
  "toggle_skill",
  "desktop_list_displays",
  "desktop_screenshot",
  "desktop_mouse",
  "desktop_keyboard",
  "desktop_clipboard",
  "desktop_windows",
  "desktop_inspect",
  "desktop_annotate",
  "desktop_wait",
  "desktop_batch",
  "desktop_stop",
  "list_connectors",
  "connector_send_message",
  "email_list_messages",
  "email_read_message",
  "email_create_draft",
  "email_send_message",
  "feishu_read_document",
  "schedule_list",
  "schedule_create",
  "schedule_update",
  "schedule_delete",
  "schedule_run_now",
]);

const ORBIS_MCP_SERVER_NAME_RE = /^orbis[-_]bot(?:[-_][0-9a-f]{6,64})?$/i;

const ORBIS_MCP_DELIMITED_RE =
  /^(?:mcp__)?orbis[-_]bot(?:[-_][0-9a-f]{6,64})?(?:__|[:/.])(.+)$/i;

const ORBIS_MCP_TOOL_PREFIXES = [
  "mcp_orbis_bot_",
  "mcp_orbis-bot_",
  "orbis_bot_",
  "orbis-bot_",
] as const;

const AGY_MCP_FINGERPRINT_PREFIX_RE = /^[0-9a-f]{6,64}[-_](.+)$/i;

/**
 * Recognizes Orbis's own MCP server name across Claude/Codex (`orbis_bot`),
 * AGY raw (`orbis-bot`), and AGY's fingerprinted ACP assignment (`orbis-bot_<hex>`).
 * Only for structured server metadata fields, never untrusted titles.
 */
export function isOrbisBotMcpServerName(serverName: string): boolean {
  const trimmed = serverName.trim();
  return trimmed.length > 0 && ORBIS_MCP_SERVER_NAME_RE.test(trimmed);
}

/** Recognizes a structured `(serverName, toolName)` pair belonging strictly to Orbis Foreman MCP. */
export function isOrbisBotMcpServerTool(serverName: string, toolName: string): boolean {
  if (!isOrbisBotMcpServerName(serverName)) return false;
  return BOT_FOREMAN_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/**
 * Recognizes Orbis's own foreman MCP tools across Claude (`mcp__orbis_bot__*` / `mcp__orbis-bot__*`),
 * Codex, and AGY prefixes (including AGY's fingerprinted server assignments such as
 * `mcp_orbis-bot_<hex>_<tool>`), while strictly requiring the tool suffix to match an exact
 * `BOT_FOREMAN_TOOL_NAMES` member. Never matches bare server names or spoofed titles/paths.
 */
export function isOrbisBotMcpToolName(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  const delimitedMatch = ORBIS_MCP_DELIMITED_RE.exec(trimmed);
  if (delimitedMatch) {
    const candidate = delimitedMatch[1]!.trim().toLowerCase();
    if (BOT_FOREMAN_TOOL_NAMES.has(candidate)) {
      return true;
    }
  }
  const lower = trimmed.toLowerCase();
  for (const prefix of ORBIS_MCP_TOOL_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const remainder = lower.slice(prefix.length);
    if (BOT_FOREMAN_TOOL_NAMES.has(remainder)) {
      return true;
    }
    const fpMatch = AGY_MCP_FINGERPRINT_PREFIX_RE.exec(remainder);
    if (fpMatch && BOT_FOREMAN_TOOL_NAMES.has(fpMatch[1]!)) {
      return true;
    }
  }
  return false;
}

const DEFAULT_MAX_TRANSCRIPT_MESSAGES = 200;
const DEFAULT_MAX_TRANSCRIPT_READ_BYTES = 1024 * 1024;

/**
 * Lightweight JSONL transcript mirror stored at `<botHome>/engine-transcripts/<engineKind>.jsonl`.
 * Used by external engine adapters (Claude / Codex / AGY / Pi) so Host restarts immediately
 * restore 0-Token chat history without spawning external CLIs.
 */
export class BotEngineTranscriptStore {
  readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(botHome: string, engineKind: BotEngineKind) {
    this.filePath = join(botHome, "engine-transcripts", `${engineKind}.jsonl`);
  }

  append(message: BotCoreTranscriptMessage): Promise<void> {
    return this.appendMany([message]);
  }

  async appendMany(messages: readonly BotCoreTranscriptMessage[]): Promise<void> {
    const lines: string[] = [];
    for (const msg of messages) {
      const text = msg.role === "assistant" ? normalizeBackgroundAssistantText(msg.text) : msg.text;
      if (!text) continue;
      const record: BotCoreTranscriptMessage = {
        role: msg.role,
        text,
        timestamp: Number.isFinite(msg.timestamp) ? Math.floor(msg.timestamp) : Date.now(),
      };
      lines.push(JSON.stringify(record));
    }
    if (lines.length === 0) return;

    const data = `${lines.join("\n")}\n`;
    const task = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      await appendFile(this.filePath, data, { encoding: "utf8", mode: 0o600 });
    });
    this.writeChain = task.catch(() => undefined);
    await task;
  }

  async read(options?: { maxMessages?: number; maxBytes?: number }): Promise<BotCoreTranscriptMessage[]> {
    await this.writeChain;
    const maxMessages = Math.max(1, options?.maxMessages ?? DEFAULT_MAX_TRANSCRIPT_MESSAGES);
    const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_MAX_TRANSCRIPT_READ_BYTES);

    let fileSize: number;
    try {
      const info = await stat(this.filePath);
      fileSize = info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      return [];
    }
    if (fileSize === 0) return [];

    let raw: string;
    try {
      if (fileSize > maxBytes) {
        const fh = await open(this.filePath, "r");
        try {
          const buf = Buffer.allocUnsafe(maxBytes);
          const { bytesRead } = await fh.read(buf, 0, maxBytes, fileSize - maxBytes);
          raw = buf.subarray(0, bytesRead).toString("utf8");
          const firstNewline = raw.indexOf("\n");
          raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : "";
        } finally {
          await fh.close();
        }
      } else {
        raw = await readFile(this.filePath, "utf8");
      }
    } catch {
      return [];
    }

    const out: BotCoreTranscriptMessage[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as { role?: unknown; text?: unknown; timestamp?: unknown };
      if (obj.role !== "user" && obj.role !== "assistant") continue;
      if (typeof obj.text !== "string") continue;
      const text = obj.role === "assistant" ? normalizeBackgroundAssistantText(obj.text) : obj.text;
      if (!text) continue;
      const timestamp = typeof obj.timestamp === "number" && Number.isFinite(obj.timestamp) ? obj.timestamp : Date.now();
      out.push({
        role: obj.role,
        text,
        timestamp,
      });
    }
    return out.length > maxMessages ? out.slice(-maxMessages) : out;
  }

  async clear(): Promise<void> {
    const task = this.writeChain.then(async () => {
      await rm(this.filePath, { force: true });
    });
    this.writeChain = task.catch(() => undefined);
    await task;
  }
}

const standbyEncoder = new TextEncoder();
const standbySegmentBuf = new Uint8Array(Math.floor(WIRE_LIVE_LIMIT_BYTES / 2));

function* splitStandbyAssistantBlocks(type: "text" | "thinking", text: string): Generator<ChatMessage["content"]> {
  let remaining = text;
  while (remaining.length > 0) {
    const count = standbyEncoder.encodeInto(remaining, standbySegmentBuf).read || 1;
    yield [{ type, text: remaining.slice(0, count) }];
    remaining = remaining.slice(count);
  }
}

/**
 * Builds 0-Token standby session entries from persisted Bot transcript + pending notices,
 * segmenting restored assistant text at <= 4 KiB (`WIRE_LIVE_LIMIT_BYTES / 2`)
 * without splitting UTF-8 characters or surrogate pairs (`531f4393` + ADR-0115).
 */
export function buildSegmentedStandbyEntries(
  botId: string,
  restored: readonly BotCoreTranscriptMessage[],
  initialNotices: readonly ChatMessage[],
  profile: SessionProfile = { role: "bot_foreman", features: BOT_FOREMAN_SESSION_FEATURES },
): RemoteSessionEntry[] {
  const entries: RemoteSessionEntry[] = [];
  let lastRole: ChatMessage["role"] | null = null;
  const append = (message: ChatMessage) => {
    const entryId = message.messageId.startsWith("bot-notice:")
      ? `bot-entry:${message.messageId}`
      : `bot-entry:${entries.length + 1}:${message.messageId.slice(0, 12)}`;
    entries.push({
      entryId,
      parentId: entries.at(-1)?.entryId ?? null,
      type: "message",
      timestamp: new Date(message.timestamp).toISOString(),
      data: { message },
    });
    lastRole = message.role;
  };
  const notices = [...initialNotices];
  let index = 0;
  for (const msg of restored) {
    if (msg.role === "user") {
      if (
        msg.text.trimStart().startsWith("[后台事件：") ||
        msg.text.trimStart().startsWith("[定时任务触发]")
      ) {
        continue;
      }
      while (notices.length && notices[0]!.timestamp < msg.timestamp) {
        append(notices.shift()!);
      }
      if (!msg.text) continue;
      index += 1;
      append({
        messageId: `bot-restored:${botId}:${index}`,
        role: "user",
        content: [{ type: "text", text: msg.text }],
        timestamp: msg.timestamp,
      });
      continue;
    }
    const text = profile.role === "bot_foreman" ? normalizeBackgroundAssistantText(msg.text) : msg.text;
    const autonomousTurnStart = lastRole !== "user";
    let emittedInTurn = false;
    for (const [type, raw] of [["thinking", profile.features.thinkingBlocks && msg.thinking], ["text", text]] as const) {
      if (!raw) continue;
      for (const content of splitStandbyAssistantBlocks(type, raw)) {
        index += 1;
        const prefix = autonomousTurnStart && !emittedInTurn ? "bot-turn:" : "bot-restored:";
        emittedInTurn = true;
        append({
          messageId: `${prefix}${botId}:${index}`,
          role: "assistant",
          content,
          timestamp: msg.timestamp,
        });
      }
    }
  }
  for (const notice of notices) append(notice);
  return entries;
}
