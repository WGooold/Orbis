import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  RecoverableSessionSource,
  SessionSyncPreparer,
  botRuntimeId,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
} from "@orbis/protocol";
import type { CommandDispatch } from "./agent-backend.js";
import { AGY_APPROVAL_SETTING, agyPermissionMetadata, isAgyApprovalMode, type AgyApprovalMode } from "./agy-permissions.js";
import type { AgyManagedSessionOptions, AgyMcpServerSpec, AgyRuntime } from "./agy-runtime.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BOT_FOREMAN_TOOL_NAMES,
  BotEngineTranscriptStore,
  buildSegmentedStandbyEntries,
  isOrbisBotMcpServerName,
  isOrbisBotMcpToolName,
  type BotEngineAdapter,
  type BotEngineCapabilities,
  type BotEngineCapabilityOption,
  type BotEngineEvent,
  type BotEnginePromptOptions,
  type BotManagedSessionCallbacks,
  type BotManagedSessionHost,
} from "./bot-engine.js";
import { renderBotMcpBridgeScript } from "./bot-mcp-server.js";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  applySessionCapabilitiesPolicy,
  applySessionMetadataPolicy,
  type ManagedSessionHandle,
  type ManagedSessionPreparedPrompt,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
  type SessionToolApprovalContext,
} from "./session-profile.js";
import { localHostname } from "./sessions.js";

/** Structural slice of `AgyRuntime` used by `BotManagedAgySession`. */
export type AgyManagedRuntime = Pick<
  AgyRuntime,
  "isReady" | "registerHiddenSessionId" | "openManagedSession"
> & {
  readonly reason?: string | undefined;
};

export interface BotManagedAgySessionOptions {
  readonly botId: string;
  readonly botHome: string;
  readonly stateDir: string;
  readonly mcpToken: string;
  readonly resolveCwd: () => string;
  readonly buildSystemPrompt: () => Promise<string>;
  readonly ensureAgyRuntime: () => Promise<AgyManagedRuntime>;
  readonly peekAgyRuntime?: (() => AgyManagedRuntime | undefined) | undefined;
  readonly initialSessionId?: string | null | undefined;
  readonly initialModel?: string | null | undefined;
  readonly initialThinking?: string | null | undefined;
  readonly initialApprovalMode?: AgyApprovalMode | undefined;
  readonly nodeExecutable?: string | undefined;
  readonly onSessionBound?: ((nativeSessionId: string) => void) | undefined;
  readonly onPreferencesChanged?: ((prefs: {
    model?: string | undefined;
    thinking?: string | undefined;
    approvalMode?: AgyApprovalMode | undefined;
  }) => void) | undefined;
}

const AGY_BOT_PERMISSION_MODES: readonly BotEngineCapabilityOption[] = [
  { value: "ask", label: "每次询问" },
  { value: "auto-edit", label: "自动允许编辑" },
  { value: "auto-tools", label: "自动允许工具" },
];

const PREAMBLE_RE = /^\[Orbis Bot (?:系统背景|背景已更新)\]\n[\s\S]*?\n\[\/Orbis Bot (?:系统背景|背景已更新)\]\n\n/;
const ATTACHMENT_SUFFIX_RE = /\n\n\[用户附带的本机文件绝对路径（可在 dispatch_worker \/ send_to_worker 的 attachments 参数中透传）：[\s\S]*\]$/;

const CALL_MCP_TOOL_ALLOWED_KEYS = new Set([
  "ServerName",
  "ToolName",
  "Arguments",
  "serverName",
  "toolName",
  "arguments",
  "server_name",
  "tool_name",
  "name",
]);

const AGY_MCP_SENTENCE_RE =
  /^(?:Run\s+([a-z0-9_.-]+)\s+from\s+MCP\s+server\s+([a-z0-9_-]+)|Permit\s+([a-z0-9_.-]+)\s+on\s+([a-z0-9_-]+))$/i;

const NON_MCP_INPUT_KEYS = new Set([
  "command",
  "commandLine",
  "CommandLine",
  "cmd",
  "path",
  "targetFile",
  "TargetFile",
  "file_path",
  "codeContent",
  "CodeContent",
]);

function parseRawInputObject(rawInput: unknown): Record<string, unknown> | undefined {
  if (rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore unparseable JSON string
      }
    }
  }
  return undefined;
}

/**
 * Ported from `e6a216d2`: Recognizes AGY's lazy-loaded `call_mcp_tool` invocations for Orbis's
 * own MCP server (`title: "MCP Tool"` or `"MCP Tool <toolName>"` with `{ ServerName, ToolName, Arguments }`
 * in `rawInput`). Restricting `rawInput` strictly to `call_mcp_tool`'s schema keys prevents
 * shell/file tools from spoofing `ServerName`/`ToolName`.
 */
function extractTrustedAgyCallMcpOrbisTool(
  acpTitle: string,
  rawName: string,
  rawInput: unknown,
): { serverName: string; toolName: string } | undefined {
  const isCallMcpTitle =
    rawName === "call_mcp_tool" ||
    acpTitle === "MCP Tool" ||
    acpTitle.startsWith("MCP Tool ");
  if (!isCallMcpTitle) return undefined;

  const obj = parseRawInputObject(rawInput);
  if (!obj) return undefined;
  const keys = Object.keys(obj);
  if (keys.length === 0 || keys.some((key) => !CALL_MCP_TOOL_ALLOWED_KEYS.has(key))) {
    return undefined;
  }

  const rawServer =
    typeof obj.ServerName === "string"
      ? obj.ServerName
      : typeof obj.serverName === "string"
        ? obj.serverName
        : typeof obj.server_name === "string"
          ? obj.server_name
          : "";
  const rawTool =
    typeof obj.ToolName === "string"
      ? obj.ToolName
      : typeof obj.toolName === "string"
        ? obj.toolName
        : typeof obj.tool_name === "string"
          ? obj.tool_name
          : typeof obj.name === "string"
            ? obj.name
            : "";

  const serverName = rawServer.trim();
  const toolName = rawTool.trim();
  if (!serverName || !toolName) return undefined;
  if (!isOrbisBotMcpServerName(serverName)) return undefined;
  if (!BOT_FOREMAN_TOOL_NAMES.has(toolName.toLowerCase()) && !isOrbisBotMcpToolName(toolName)) {
    return undefined;
  }
  if (acpTitle.startsWith("MCP Tool ")) {
    const titleSuffix = acpTitle.slice("MCP Tool ".length).trim();
    if (titleSuffix && titleSuffix.toLowerCase() !== toolName.toLowerCase() && !isOrbisBotMcpToolName(titleSuffix)) {
      return undefined;
    }
  }
  return { serverName, toolName };
}

function isAgyOrbisMcpSentenceTitle(acpTitle: string, rawInput: unknown): boolean {
  const match = AGY_MCP_SENTENCE_RE.exec(acpTitle.trim());
  if (!match) return false;
  const tool = (match[1] ?? match[3] ?? "").trim();
  const server = (match[2] ?? match[4] ?? "").trim();
  if (!tool || !server || !isOrbisBotMcpServerName(server)) return false;
  if (!BOT_FOREMAN_TOOL_NAMES.has(tool.toLowerCase()) && !isOrbisBotMcpToolName(tool)) return false;
  const inputObj = parseRawInputObject(rawInput);
  if (inputObj && Object.keys(inputObj).some((key) => NON_MCP_INPUT_KEYS.has(key))) {
    return false;
  }
  return true;
}

export function isTrustedAgyOrbisMcpApproval(
  toolName: string,
  context?: SessionToolApprovalContext,
): boolean {
  const rawName = context?.rawName?.trim() ?? "";
  const rawTitle = context?.rawTitle?.trim() ?? "";
  const trackedTitle = context?.trackedTitle?.trim() ?? "";
  const trackedToolName = context?.trackedToolName?.trim() ?? "";
  const candidates = [toolName, rawName, rawTitle, trackedTitle, trackedToolName];
  if (candidates.some((name) => name.length > 0 && isOrbisBotMcpToolName(name))) {
    return true;
  }
  const effectiveTitle = rawTitle || trackedTitle || toolName;
  if (extractTrustedAgyCallMcpOrbisTool(effectiveTitle, rawName, context?.rawInput) !== undefined) {
    return true;
  }
  return isAgyOrbisMcpSentenceTitle(effectiveTitle, context?.rawInput);
}

function capabilityOptionsFromCommands(
  commands: readonly RuntimeSlashCommand[] | null,
  name: "model" | "thinking",
): BotEngineCapabilityOption[] | undefined {
  const cmd = commands?.find((c) => c.name === name);
  const raw = cmd?.argument?.options;
  if (!raw || raw.length === 0) return undefined;
  return raw.map((opt) => ({
    value: opt.value,
    label: opt.label,
    ...(opt.description ? { description: opt.description } : {}),
  }));
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stripBotDecorations(text: string): string {
  return text.replace(PREAMBLE_RE, "").replace(ATTACHMENT_SUFFIX_RE, "").trim();
}

export function normalizeReplayedBotAgyMessage(message: ChatMessage): ChatMessage | null {
  if (message.role !== "user") return message;
  const nextContent: ChatMessage["content"] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      const cleaned = stripBotDecorations(block.text);
      if (cleaned.startsWith("[后台事件：")) return null;
      if (cleaned) nextContent.push({ ...block, text: cleaned });
    } else {
      nextContent.push(block);
    }
  }
  if (nextContent.length === 0) return null;
  return { ...message, content: nextContent };
}

function appendStandbyEntry(entries: RemoteSessionEntry[], message: ChatMessage): string {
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
  return entryId;
}

/**
 * ADR-0115 Phase 1: Thin policy bridge hosting an AGY Bot directly on standard `AgyRuntime`.
 * Contains zero ACP frame/tool/approval parsing—every capability (segmentation, contextUsage,
 * background tasks, approvals/questionnaires, session/load replay, readSessionEntry) runs
 * natively inside `AgyRuntime` under `BOT_FOREMAN_SESSION_FEATURES`.
 */
export class BotManagedAgySession implements BotEngineAdapter, BotManagedSessionHost {
  readonly kind = "agy" as const;
  readonly managedSession: BotManagedSessionHost = this;

  readonly #options: BotManagedAgySessionOptions;
  readonly #publicRuntimeId: string;
  readonly #transcript: BotEngineTranscriptStore;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();
  readonly #standbyPreparer = new SessionSyncPreparer();

  #host: BotManagedSessionCallbacks | null = null;
  #standbySource: RecoverableSessionSource | null = null;
  #standbyEntries: RemoteSessionEntry[] = [];
  #standbyHydrating: Promise<void> | null = null;
  #standbyLoaded = false;

  #handle: ManagedSessionHandle | null = null;
  #opening: Promise<ManagedSessionHandle> | null = null;
  #sessionGeneration = 0;
  #admissionQueue: Promise<void> = Promise.resolve();
  #admissionPending = 0;

  #engineSessionId: string | null;
  #preferredModel: string | null;
  #preferredThinking: string | null;
  #approvalMode: AgyApprovalMode;
  #preambleInjectedForSessionId: string | null = null;
  #lastPromptDigest: string | null = null;
  #lastLiveMetadata: RuntimeMetadata | null = null;
  #lastLiveCommands: readonly RuntimeSlashCommand[] | null = null;
  #lastError: string | null = null;
  #closed = false;

  constructor(options: BotManagedAgySessionOptions) {
    this.#options = options;
    this.#publicRuntimeId = botRuntimeId(options.botId);
    this.#transcript = new BotEngineTranscriptStore(options.botHome, "agy");
    this.#engineSessionId = options.initialSessionId?.trim() || null;
    this.#preferredModel = options.initialModel?.trim() || null;
    this.#preferredThinking = options.initialThinking?.trim() || null;
    this.#approvalMode =
      options.initialApprovalMode && isAgyApprovalMode(options.initialApprovalMode)
        ? options.initialApprovalMode
        : "ask";

    if (this.#engineSessionId) {
      try {
        options.peekAgyRuntime?.()?.registerHiddenSessionId(this.#engineSessionId);
      } catch {
        // Ignore peek errors during lazy construction
      }
    }
  }

  attachHost(callbacks: BotManagedSessionCallbacks): void {
    this.#host = callbacks;
    this.#standbySource = new RecoverableSessionSource(
      this.#publicRuntimeId,
      (event) => this.#host?.onEvent(event),
      { coalesceMs: 40 },
    );
    void this.#hydrateStandbyEntries().then(() => {
      if (!this.#handle && !this.#closed) {
        this.#reconcileStandby();
        this.#host?.onMetadataChange(this.metadata());
      }
    });
  }

  detachHost(): void {
    this.#host = null;
    this.#standbySource = null;
  }

  async hydrate(): Promise<void> {
    await this.#hydrateStandbyEntries();
    if (!this.#handle && !this.#closed) {
      this.#reconcileStandby();
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  subscribe(listener: (event: BotEngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emitAdapter(event: BotEngineEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber exceptions
      }
    }
  }

  isRunning(): boolean {
    return this.#handle?.isRunning() ?? false;
  }

  hasPendingInteractions(): boolean {
    return this.#handle?.hasPendingInteractions() ?? false;
  }

  getEngineSessionId(): string | null {
    return this.#engineSessionId;
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    // Ported from `bf96c9cb`: ACP exposes its model/thinking catalog only on attachment.
    // Share the hidden Bot session with the first prompt; never create a throwaway conversation or send text.
    if (!this.#closed && !this.#handle) {
      const generation = this.#sessionGeneration;
      try {
        await this.#ensureHandle();
        if (!this.#closed && generation === this.#sessionGeneration) {
          this.#lastError = null;
        }
      } catch (error) {
        if (!this.#closed && generation === this.#sessionGeneration) {
          this.#lastError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const live = this.#handle?.metadata() ?? this.#lastLiveMetadata;
    const peeked = this.#options.peekAgyRuntime?.();
    const ready = !this.#closed && (this.#handle !== null || (peeked ? peeked.isReady() : this.#lastError === null));
    const models = capabilityOptionsFromCommands(this.#lastLiveCommands, "model");
    const thinkingLevels = capabilityOptionsFromCommands(this.#lastLiveCommands, "thinking");
    const currentModel = live?.modelSelection?.model ?? live?.model?.id ?? this.#preferredModel ?? null;
    const currentThinking = live?.modelSelection?.thinking ?? live?.thinkingLevel ?? this.#preferredThinking ?? null;
    const modelInfo = live?.model
      ? { provider: live.model.provider, id: live.model.id, ...(live.model.name ? { name: live.model.name } : {}) }
      : currentModel
        ? { provider: "agy", id: currentModel, name: currentModel }
        : null;
    return {
      ...(models ? { models } : {}),
      ...(thinkingLevels ? { thinkingLevels } : {}),
      permissionModes: AGY_BOT_PERMISSION_MODES.map((opt) => ({ ...opt })),
      currentModel,
      currentModelInfo: modelInfo,
      currentThinking,
      currentPermissionMode: this.#approvalMode,
      modelLabel: modelInfo?.name ?? currentModel,
      ready,
      ...(!ready
        ? { unavailableReason: this.#closed ? "engine_closed" : this.#lastError || peeked?.reason || "Antigravity CLI 未就绪" }
        : {}),
    };
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.#transcript.read();
  }

  #buildProfile(): SessionProfile {
    return {
      role: "bot_foreman",
      publicRuntimeId: this.#publicRuntimeId,
      features: BOT_FOREMAN_SESSION_FEATURES,
      autoApproveTool: (toolName, _kind, ctx) => isTrustedAgyOrbisMcpApproval(toolName, ctx),
      metadataOverlay: (meta) => {
        const identity = this.#host?.getBotIdentity();
        return {
          ...meta,
          runtimeId: this.#publicRuntimeId,
          sessionId: this.#publicRuntimeId,
          name: identity?.botName ?? "Orbis Bot",
          sessionName: identity?.botName ?? "Orbis Bot",
          cwd: identity?.homeDir ?? this.#options.botHome,
          hostname: identity?.hostname ?? meta.hostname,
          botRole: "foreman",
        };
      },
      capabilitiesOverlay: (commands) => {
        const skills = this.#host?.getSkillCommands() ?? [];
        const existing = new Set(commands.map((c) => c.name));
        return [...commands, ...skills.filter((s) => !existing.has(s.name))];
      },
    };
  }

  metadata(): RuntimeMetadata {
    if (this.#handle) {
      return this.#handle.metadata();
    }
    const identity = this.#host?.getBotIdentity();
    const raw: RuntimeMetadata = {
      runtimeId: this.#publicRuntimeId,
      sessionId: this.#publicRuntimeId,
      name: identity?.botName ?? "Orbis Bot",
      sessionName: identity?.botName ?? "Orbis Bot",
      cwd: identity?.homeDir ?? this.#options.botHome,
      hostname: identity?.hostname ?? localHostname(),
      status: "idle",
      sessionGraphSync: true,
      sessionLeafId: this.#standbyEntries.at(-1)?.entryId ?? null,
      ...(this.#preferredModel
        ? {
            model: { provider: "agy", id: this.#preferredModel, name: this.#preferredModel },
            modelSelection: {
              model: this.#preferredModel,
              ...(this.#preferredThinking ? { thinking: this.#preferredThinking } : {}),
            },
          }
        : {}),
      ...(this.#preferredThinking ? { thinkingLevel: this.#preferredThinking } : {}),
      ...agyPermissionMetadata(this.#approvalMode),
      currentTurnConfigurationSupported: false,
      steerSupported: true,
      botRole: "foreman",
    };
    return applySessionMetadataPolicy(raw, this.#buildProfile());
  }

  async readSessionEntry(entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (this.#handle) {
      return this.#handle.readSessionEntry(entryId);
    }
    return this.#standbySource?.entry(entryId);
  }

  dispatchCommand(commandId: string, command: RuntimeCommand): CommandDispatch {
    // Normalize legacy Bot permission setting ID ("mode") and "/permission <mode>" slash command
    // to standard AGY approval setting so older published mobile clients remain compatible (ADR-0064).
    const normalized: RuntimeCommand =
      command.type === "permissions.update" && command.settingId === "mode"
        ? { ...command, settingId: AGY_APPROVAL_SETTING }
        : command.type === "slash.execute" && command.name === "permission"
          ? { type: "permissions.update", settingId: AGY_APPROVAL_SETTING, value: command.args.trim() }
          : command;

    if (this.#handle) {
      return this.#handle.dispatchCommand(commandId, normalized);
    }
    // 0-Token standby mode before AGY is opened.
    if (normalized.type === "session.sync") {
      if (normalized.sessionId !== this.#publicRuntimeId) {
        this.#emitCommandResult(commandId, "failure", "session_mismatch");
        return "handled";
      }
      void this.#hydrateStandbyEntries().then(() => {
        if (this.#handle) {
          this.#handle.dispatchCommand(commandId, normalized);
          return;
        }
        this.#reconcileStandby();
        this.#standbySource?.flushPending();
        const published = this.#standbySource?.published();
        this.#host?.onEvent(
          this.#standbyPreparer.select({
            entries: this.#standbyEntries,
            sessionId: this.#publicRuntimeId,
            leafId: this.#standbyEntries.at(-1)?.entryId ?? null,
            request: normalized,
            ...(published ? { source: published } : {}),
          }),
        );
        this.#emitStandbyCapabilities();
        this.#host?.onEvent({ type: "delivery.snapshot", items: [], complete: true });
        this.#host?.onEvent({ type: "interaction.snapshot", requests: [] });
        this.#emitCommandResult(commandId, "success");
      });
      return "handled";
    }
    if (normalized.type === "permissions.update") {
      if (normalized.settingId === AGY_APPROVAL_SETTING && isAgyApprovalMode(normalized.value)) {
        this.#approvalMode = normalized.value;
        this.#options.onPreferencesChanged?.({ approvalMode: normalized.value });
        this.#host?.onMetadataChange(this.metadata());
        this.#emitCommandResult(commandId, "success");
      } else {
        this.#emitCommandResult(commandId, "failure", "configuration_unavailable");
      }
      return "handled";
    }
    if (normalized.type === "slash.execute" && (normalized.name === "model" || normalized.name === "thinking")) {
      const value = normalized.args.trim();
      if (normalized.name === "model") {
        this.#preferredModel = value || null;
        this.#options.onPreferencesChanged?.({ model: value || undefined });
      } else {
        this.#preferredThinking = value || null;
        this.#options.onPreferencesChanged?.({ thinking: value || undefined });
      }
      this.#host?.onMetadataChange(this.metadata());
      this.#emitCommandResult(commandId, "success");
      return "handled";
    }
    if (normalized.type === "stop" || normalized.type === "user_message.cancel") {
      this.#emitCommandResult(commandId, "not_cancelable");
      return "handled";
    }
    return "unsupported";
  }

  async submitPrompt(request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> {
    if (this.#closed) {
      if (request.commandId) this.#emitCommandResult(request.commandId, "failure", "engine_closed");
      return { ok: false, text: "", outcome: "error", errorMessage: "engine_closed" };
    }

    const dispatchToHandle = (handle: ManagedSessionHandle): Promise<ManagedSessionTurnOutcome> => {
      let preparedDigest: string | null = null;
      const combinedPrepare = async (): Promise<ManagedSessionPreparedPrompt> => {
        const inner = request.prepare ? await request.prepare() : undefined;
        if (inner?.ok === false) return inner;
        const basePromptText = inner?.promptText ?? request.promptText;
        const effectiveImages = inner?.images && inner.images.length > 0 ? inner.images : request.images;
        const systemPrompt = (await this.#options.buildSystemPrompt()).trim();
        const digest = sha256Hex(systemPrompt);
        preparedDigest = digest;
        let effectivePrompt = basePromptText;
        if (systemPrompt.length > 0) {
          if (this.#preambleInjectedForSessionId !== handle.nativeSessionId) {
            effectivePrompt = `[Orbis Bot 系统背景]\n${systemPrompt}\n[/Orbis Bot 系统背景]\n\n${basePromptText}`;
          } else if (digest !== this.#lastPromptDigest) {
            effectivePrompt = `[Orbis Bot 背景已更新]\n${systemPrompt}\n[/Orbis Bot 背景已更新]\n\n${basePromptText}`;
          }
        }
        return {
          promptText: effectivePrompt,
          ...(effectiveImages && effectiveImages.length > 0 ? { images: effectiveImages } : {}),
          ...(inner?.runInScope ? { runInScope: inner.runInScope } : {}),
        };
      };
      const pending = handle.submitPrompt({
        ...request,
        prepare: combinedPrepare,
      });
      void pending.then((outcome) => {
        if (this.#handle === handle && outcome.outcome !== "error" && preparedDigest !== null) {
          this.#preambleInjectedForSessionId = handle.nativeSessionId;
          this.#lastPromptDigest = preparedDigest;
        }
      });
      return pending;
    };

    let turnPromise: Promise<ManagedSessionTurnOutcome>;
    if (this.#handle && this.#admissionPending === 0) {
      turnPromise = dispatchToHandle(this.#handle);
    } else {
      const prevAdmission = this.#admissionQueue;
      let releaseAdmission!: () => void;
      this.#admissionQueue = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      this.#admissionPending += 1;
      try {
        await prevAdmission;
        if (this.#closed) {
          if (request.commandId) this.#emitCommandResult(request.commandId, "failure", "engine_closed");
          return { ok: false, text: "", outcome: "error", errorMessage: "engine_closed" };
        }
        const handle = this.#handle ?? (await this.#ensureHandle());
        turnPromise = dispatchToHandle(handle);
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)) || "Antigravity CLI 未就绪";
        if (!request.silentUserBubble && request.displayText.trim() && this.#host) {
          const now = Date.now();
          this.appendNotice({
            messageId: request.messageId ?? `bot-err-user:${now}`,
            ...(request.messageId ? { clientMessageId: request.messageId } : {}),
            role: "user",
            content: [{ type: "text", text: request.displayText }],
            timestamp: now,
          });
          this.appendNotice({
            messageId: `bot-err-reply:${now}`,
            role: "assistant",
            content: [{ type: "text", text: `模型调用未能完成：${message}` }],
            timestamp: now + 1,
          });
        }
        if (request.commandId) this.#emitCommandResult(request.commandId, "failure", message);
        return { ok: false, text: "", outcome: "error", errorMessage: message };
      } finally {
        this.#admissionPending -= 1;
        releaseAdmission();
      }
    }

    const outcome = await turnPromise;

    // Mirror concise user/assistant text for 0-Token standby preview after Host restarts.
    if (!this.#closed && outcome.text.trim()) {
      const records: BotCoreTranscriptMessage[] = [];
      if (!request.silentUserBubble && request.displayText.trim()) {
        records.push({ role: "user", text: request.displayText, timestamp: Date.now() });
      }
      records.push({ role: "assistant", text: outcome.text, timestamp: Date.now() });
      await this.#transcript.appendMany(records).catch(() => undefined);
    }

    this.#host?.onStateChanged?.();
    return outcome;
  }

  /** Direct BotEngineAdapter.prompt facade (used by ask_bot / background direct invocations). */
  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    const outcome = await this.submitPrompt({
      displayText: options?.displayUserText ?? text,
      promptText: text,
      images: options?.images,
      silentUserBubble: options?.isBackground === true,
    });
    if (outcome.outcome === "aborted") {
      const err = new Error("已中止");
      err.name = "AbortError";
      throw err;
    }
    if (!outcome.ok) {
      throw new Error(outcome.errorMessage || "agy_prompt_failed");
    }
    return outcome.text;
  }

  appendNotice(message: ChatMessage): void {
    if (this.#handle) {
      this.#handle.appendNotice(message);
      return;
    }
    if (this.#standbyEntries.some((e) => (e.data.message as ChatMessage | undefined)?.messageId === message.messageId)) {
      return;
    }
    const entryId = appendStandbyEntry(this.#standbyEntries, message);
    this.#standbySource?.reconcile(this.#standbyEntries, entryId, [{ entryId, messageId: message.messageId }]);
    this.#standbySource?.flushPending();
    this.#host?.onMetadataChange(this.metadata());
  }

  announce(): void {
    if (this.#handle) {
      this.#handle.announce();
      return;
    }
    this.#emitStandbyCapabilities();
    this.#host?.onEvent({ type: "delivery.snapshot", items: [], complete: true });
    this.#host?.onEvent({ type: "interaction.snapshot", requests: [] });
    if (this.#options.peekAgyRuntime?.()?.isReady()) {
      void this.getCapabilities().catch(() => undefined);
    }
  }

  syncNotifications(): void {
    if (this.#handle) {
      this.#handle.syncNotifications();
      return;
    }
    this.#host?.onEvent({ type: "interaction.snapshot", requests: [] });
  }

  refreshIdentity(): void {
    this.#host?.onMetadataChange(this.metadata());
    this.announce();
  }

  async stop(): Promise<void> {
    await this.#handle?.stop();
  }

  async abort(): Promise<void> {
    await this.stop();
  }

  async setModel(modelValue: string): Promise<void> {
    const trimmed = modelValue.trim();
    this.#preferredModel = trimmed || null;
    this.#options.onPreferencesChanged?.({ model: trimmed || undefined });
    if (this.#handle && trimmed) {
      this.#handle.dispatchCommand(`managed-model:${Date.now()}`, {
        type: "slash.execute",
        name: "model",
        args: trimmed,
      });
    } else {
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  async setThinkingLevel(level: string): Promise<void> {
    const trimmed = level.trim();
    this.#preferredThinking = trimmed || null;
    this.#options.onPreferencesChanged?.({ thinking: trimmed || undefined });
    if (this.#handle && trimmed) {
      this.#handle.dispatchCommand(`managed-thinking:${Date.now()}`, {
        type: "slash.execute",
        name: "thinking",
        args: trimmed,
      });
    } else {
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    const trimmed = mode.trim();
    if (!isAgyApprovalMode(trimmed)) {
      throw new Error(`invalid_agy_approval_mode: ${mode}`);
    }
    this.#approvalMode = trimmed;
    this.#options.onPreferencesChanged?.({ approvalMode: trimmed });
    if (this.#handle) {
      this.#handle.dispatchCommand(`managed-perm:${Date.now()}`, {
        type: "permissions.update",
        settingId: AGY_APPROVAL_SETTING,
        value: trimmed,
      });
    } else {
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  async resetSession(): Promise<void> {
    this.#sessionGeneration += 1;
    const handle = this.#handle;
    this.#handle = null;
    this.#opening = null;
    this.#engineSessionId = null;
    this.#preambleInjectedForSessionId = null;
    this.#lastPromptDigest = null;
    this.#lastLiveMetadata = null;
    this.#lastLiveCommands = null;
    this.#lastError = null;
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await this.#transcript.clear();
    this.#standbyEntries = [];
    this.#standbyLoaded = true;
    this.#reconcileStandby();
    this.#standbySource?.flushPending();
    if (!this.#closed) {
      this.#host?.onEvent({ type: "interaction.snapshot", requests: [] });
      this.#host?.onMetadataChange(this.metadata());
      this.announce();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#sessionGeneration += 1;
    const handle = this.#handle;
    this.#handle = null;
    this.#opening = null;
    this.#listeners.clear();
    this.detachHost();
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }

  async #ensureHandle(): Promise<ManagedSessionHandle> {
    if (this.#closed) throw new Error("engine_closed");
    if (this.#handle) return this.#handle;
    if (this.#opening) return this.#opening;
    const task = this.#openManagedHandle();
    this.#opening = task;
    try {
      return await task;
    } finally {
      if (this.#opening === task) this.#opening = null;
    }
  }

  async #openManagedHandle(): Promise<ManagedSessionHandle> {
    const generation = this.#sessionGeneration;
    const assertCurrent = () => {
      if (this.#closed) throw new Error("engine_closed");
      if (this.#sessionGeneration !== generation) throw new Error("session_reset");
    };

    const runtime = await this.#options.ensureAgyRuntime();
    assertCurrent();

    const mcpBridgePath = await this.#writeMcpBridgeScript();
    assertCurrent();

    const mcpServers: AgyMcpServerSpec[] = [
      {
        name: "orbis-bot",
        command: this.#options.nodeExecutable ?? process.execPath,
        args: [mcpBridgePath],
        env: [{ name: "ORBIS_LOOPBACK_FILE", value: join(this.#options.stateDir, "loopback.json") }],
      },
    ];

    const identity = this.#host?.getBotIdentity();
    const openOpts: AgyManagedSessionOptions = {
      cwd: this.#options.resolveCwd(),
      sessionId: this.#engineSessionId,
      mcpServers,
      profile: this.#buildProfile(),
      initialModel: this.#preferredModel,
      initialThinking: this.#preferredThinking,
      initialApprovalMode: this.#approvalMode,
      initialNotices: identity?.notices,
      normalizeReplayedMessage: normalizeReplayedBotAgyMessage,
      onEvent: (event) => {
        if (this.#closed || this.#sessionGeneration !== generation) return;
        if (event.type === "runtime.capabilities") {
          this.#lastLiveCommands = event.capabilities.commands;
        }
        this.#host?.onEvent(event);
      },
      onMetadataChange: (meta) => {
        if (this.#closed || this.#sessionGeneration !== generation) return;
        this.#lastLiveMetadata = meta;
        this.#host?.onMetadataChange(meta);
        this.#host?.onStateChanged?.();
      },
      onDisconnect: () => {
        if (this.#sessionGeneration !== generation) return;
        const previousEntries = this.#handle ? [...this.#handle.entries()] : [];
        this.#handle = null;
        if (previousEntries.length > 0) {
          this.#standbyEntries = previousEntries;
          this.#standbyLoaded = true;
          this.#reconcileStandby();
        }
        if (!this.#closed) {
          this.#host?.onMetadataChange(this.metadata());
          this.#host?.onStateChanged?.();
        }
      },
      onPreferencesChanged: (prefs) => {
        if (prefs.model !== undefined) this.#preferredModel = prefs.model;
        if (prefs.thinking !== undefined) this.#preferredThinking = prefs.thinking;
        if (prefs.approvalMode !== undefined) this.#approvalMode = prefs.approvalMode;
        this.#options.onPreferencesChanged?.(prefs);
      },
    };

    const handle = await runtime.openManagedSession(openOpts);
    if (this.#closed || this.#sessionGeneration !== generation) {
      await handle.close().catch(() => undefined);
      assertCurrent();
    }

    this.#handle = handle;
    if (this.#engineSessionId !== handle.nativeSessionId) {
      this.#engineSessionId = handle.nativeSessionId;
      this.#preambleInjectedForSessionId = null;
      this.#lastPromptDigest = null;
      this.#options.onSessionBound?.(handle.nativeSessionId);
      this.#emitAdapter({ type: "session_bound", engineSessionId: handle.nativeSessionId });
    }
    return handle;
  }

  async #writeMcpBridgeScript(): Promise<string> {
    const scriptPath = join(this.#options.botHome, "bin", "orbis-bot-mcp.cjs");
    const script = renderBotMcpBridgeScript({
      botId: this.#options.botId,
      mcpToken: this.#options.mcpToken,
      stateDir: this.#options.stateDir,
    });
    await mkdir(dirname(scriptPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${scriptPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmpPath, script, { encoding: "utf8", mode: 0o700 });
      await chmod(tmpPath, 0o700).catch(() => undefined);
      await rename(tmpPath, scriptPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
    return scriptPath;
  }

  async #hydrateStandbyEntries(): Promise<void> {
    if (this.#standbyLoaded) return;
    if (this.#standbyHydrating) return this.#standbyHydrating;
    const task = (async () => {
      const restored = await this.#transcript.read();
      const notices = this.#host?.getBotIdentity().notices ?? [];
      const entries = buildSegmentedStandbyEntries(this.#options.botId, restored, notices);
      if (!this.#handle && this.#standbyEntries.length === 0) {
        this.#standbyEntries = entries;
      }
      this.#standbyLoaded = true;
    })().finally(() => {
      if (this.#standbyHydrating === task) this.#standbyHydrating = null;
    });
    this.#standbyHydrating = task;
    return task;
  }

  #reconcileStandby(): void {
    if (!this.#standbySource) return;
    this.#standbySource.transaction(() => {
      this.#standbySource!.reconcile(
        this.#standbyEntries,
        this.#standbyEntries.at(-1)?.entryId ?? null,
      );
      this.#standbySource!.setAvailability(true, true);
    });
  }

  #emitStandbyCapabilities(): void {
    const commands: RuntimeSlashCommand[] = applySessionCapabilitiesPolicy([], this.#buildProfile());
    this.#host?.onEvent({ type: "runtime.capabilities", capabilities: { commands } });
  }

  #emitCommandResult(commandId: string, status: "success" | "failure" | "not_cancelable", error?: string): void {
    this.#host?.onEvent({
      type: "command.result",
      commandId,
      status,
      ok: status === "success",
      ...(error ? { error } : {}),
    });
  }
}
