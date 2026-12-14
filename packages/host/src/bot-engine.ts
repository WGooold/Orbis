import { appendFile, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  BotThinkingLevelSchema,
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
import type { BotCoreEngine, BotCoreStreamEvent, BotCoreTranscriptMessage } from "./bot-core-engine.js";
import type { BotModelResolver } from "./bot-model-resolver.js";
import type {
  ManagedSessionPromptRequest,
  ManagedSessionTurnOutcome,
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
  "search_history",
  "read_session",
  "set_sessions_archived",
  "look_around",
  "list_workbench",
  "manage_workbench",
  "watch_session",
  "unwatch_session",
  "resume_session",
  "worker_launch_options",
  "worker_settings",
  "confirm_worker_change",
  "dispatch_worker",
  "retry_worker_configuration",
  "send_to_worker",
  "stop_worker",
  "cleanup_worktree",
  "list_approvals",
  "resolve_approval",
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
]);

const ORBIS_MCP_UNAMBIGUOUS_PREFIXES = [
  "mcp__orbis_bot__",
  "mcp__orbis-bot__",
  "orbis_bot__",
  "orbis-bot__",
  "orbis_bot/",
  "orbis-bot/",
  "orbis_bot:",
  "orbis-bot:",
  "orbis_bot.",
  "orbis-bot.",
] as const;

const ORBIS_MCP_TOOL_PREFIXES = [
  "mcp_orbis_bot_",
  "mcp_orbis-bot_",
  "orbis_bot_",
  "orbis-bot_",
] as const;

/**
 * Recognizes Orbis's own foreman MCP tools across Claude (`mcp__orbis_bot__*` / `mcp__orbis-bot__*`),
 * Codex (`orbis_bot` server or `mcp__orbis_bot__*`), and AGY (`orbis-bot` / `orbis_bot` prefixes)
 * so engine adapters can auto-approve Orbis MCP tools while still forwarding shell/file/third-party
 * tool approvals (including bare unprefixed names) to the user.
 */
export function isOrbisBotMcpToolName(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "orbis_bot" || lower === "orbis-bot") return true;
  for (const prefix of ORBIS_MCP_UNAMBIGUOUS_PREFIXES) {
    if (lower.startsWith(prefix) && lower.length > prefix.length) {
      return true;
    }
  }
  for (const prefix of ORBIS_MCP_TOOL_PREFIXES) {
    if (lower.startsWith(prefix) && BOT_FOREMAN_TOOL_NAMES.has(trimmed.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

export interface OrbisCoreEngineAdapterOptions {
  engine: BotCoreEngine;
  modelResolver: BotModelResolver;
  getPreferredModelId?: () => string | null | undefined;
}

/**
 * Built-in `"orbis"` BotEngineAdapter backed by in-process `BotCoreEngine` + `BotModelResolver`.
 */
export class OrbisCoreEngineAdapter implements BotEngineAdapter {
  readonly kind = "orbis" as const;
  readonly engine: BotCoreEngine;
  private readonly modelResolver: BotModelResolver;
  private readonly getPreferredModelId: (() => string | null | undefined) | undefined;
  private readonly listeners = new Set<(event: BotEngineEvent) => void>();
  private unsubscribeCore: (() => void) | null = null;
  private cachedModels: BotEngineCapabilityOption[] | undefined;
  private explicitModelOverride: string | null | undefined;
  private lastUnavailableReason: string | undefined;

  constructor(options: OrbisCoreEngineAdapterOptions) {
    this.engine = options.engine;
    this.modelResolver = options.modelResolver;
    this.getPreferredModelId = options.getPreferredModelId;
  }

  subscribe(listener: (event: BotEngineEvent) => void): () => void {
    this.listeners.add(listener);
    if (!this.unsubscribeCore) {
      this.unsubscribeCore = this.engine.subscribe((event) => this.emit(event));
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.unsubscribeCore) {
        this.unsubscribeCore();
        this.unsubscribeCore = null;
      }
    };
  }

  private emit(event: BotEngineEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber exceptions
      }
    }
  }

  isRunning(): boolean {
    return this.engine.isRunning();
  }

  getEngineSessionId(): string | null {
    return this.engine.getSessionId();
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    const [candidates, probed] = await Promise.all([
      this.modelResolver.listCandidates(),
      this.engine.probeModel(),
    ]);
    this.cachedModels =
      candidates.length > 0
        ? [
            { value: "auto", label: "自动跟随默认供应商", description: "按已启用的默认供应商自动选择" },
            ...candidates.slice(0, 63).map((c) => ({
              value: `${c.provider}/${c.id}`,
              label: c.label,
              description: c.providerLabel,
            })),
          ]
        : [];
    this.lastUnavailableReason = probed.ready ? undefined : probed.reason;
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const state = this.engine.getModelState();
    const modelInfo = this.engine.getActiveModelInfo();
    const preferred = this.getPreferredModelId
      ? (this.getPreferredModelId()?.trim() || null)
      : (this.explicitModelOverride ?? null);
    const thinkingLevels: BotEngineCapabilityOption[] = state.supportedThinkingLevels.map((value) => ({
      value,
      label: value,
    }));
    return {
      ...(this.cachedModels !== undefined ? { models: this.cachedModels } : {}),
      thinkingLevels,
      currentModel: preferred ?? "auto",
      currentModelInfo: modelInfo,
      currentThinking: state.thinkingLevel,
      modelLabel: state.modelLabel,
      ready: state.modelReady,
      ...(!state.modelReady && this.lastUnavailableReason ? { unavailableReason: this.lastUnavailableReason } : {}),
    };
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.engine.readPersistedTranscript();
  }

  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    const prevSessionId = this.engine.getSessionId();
    const prevState = this.engine.getModelState();
    const prevLevelsKey = prevState.supportedThinkingLevels.join(",");
    const prevModelLabel = prevState.modelLabel;

    const result = await this.engine.prompt(text, options?.images);

    const nextSessionId = this.engine.getSessionId();
    if (nextSessionId && nextSessionId !== prevSessionId) {
      this.emit({ type: "session_bound", engineSessionId: nextSessionId });
    }

    const nextState = this.engine.getModelState();
    if (
      nextState.supportedThinkingLevels.join(",") !== prevLevelsKey ||
      nextState.modelLabel !== prevModelLabel
    ) {
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
    }

    if (!result.ok && result.outcome === "error") {
      this.lastUnavailableReason = result.errorMessage;
      throw new Error(result.errorMessage ?? "orbis_engine_error");
    }

    return result.text;
  }

  abort(): Promise<void> {
    return this.engine.abort();
  }

  async setModel(modelValue: string): Promise<void> {
    const trimmed = modelValue.trim();
    const next = !trimmed || trimmed === "auto" || trimmed === "__auto__" ? null : trimmed;
    this.explicitModelOverride = next;
    const probed = await this.engine.probeModel(next);
    this.lastUnavailableReason = probed.ready ? undefined : probed.reason;
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async setThinkingLevel(level: string): Promise<void> {
    const parsed = BotThinkingLevelSchema.safeParse(level.trim());
    if (!parsed.success) {
      throw new Error(`invalid_thinking_level: ${level}`);
    }
    await this.engine.setThinkingLevel(parsed.data);
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  resetSession(): Promise<void> {
    return this.engine.resetSession();
  }

  async close(): Promise<void> {
    this.unsubscribeCore?.();
    this.unsubscribeCore = null;
    this.listeners.clear();
    await this.engine.close();
  }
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
      if (!msg.text && !msg.thinking) continue;
      const record: BotCoreTranscriptMessage = {
        role: msg.role,
        text: msg.text,
        ...(msg.thinking ? { thinking: msg.thinking } : {}),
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
      const obj = parsed as { role?: unknown; text?: unknown; thinking?: unknown; timestamp?: unknown };
      if (obj.role !== "user" && obj.role !== "assistant") continue;
      const text = typeof obj.text === "string" ? obj.text : "";
      const thinking = typeof obj.thinking === "string" && obj.thinking.length > 0 ? obj.thinking : undefined;
      if (!text && !thinking) continue;
      const timestamp = typeof obj.timestamp === "number" && Number.isFinite(obj.timestamp) ? obj.timestamp : Date.now();
      out.push({
        role: obj.role,
        text,
        ...(thinking !== undefined ? { thinking } : {}),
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
