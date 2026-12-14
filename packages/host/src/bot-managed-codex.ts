import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import {
  RecoverableSessionSource,
  SessionSyncPreparer,
  botRuntimeId,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimePermissions,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import type { AgentCommand } from "./agent-command.js";
import { CODEX_STARTUP_ARGS, codexWorkspaceApprovalArgs } from "./agent-startup.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BotEngineTranscriptStore,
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
import { CodexAppServer, type CodexAppServerOptions, type CodexCommand } from "./codex-daemon.js";
import { CodexRuntime } from "./codex-runtime.js";
import { codexTerminalEnvironment } from "./codex-terminal-environment.js";
import { codexPermissionManagement } from "./permission-management.js";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  applySessionCapabilitiesPolicy,
  applySessionMetadataPolicy,
  type ManagedSessionHandle,
  type ManagedSessionPreparedPrompt,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
} from "./session-profile.js";
import { localHostname } from "./sessions.js";

export type CodexBotPermissionMode = "workspace-write" | "read-only" | "full-access";

interface CodexPermissionPreset {
  readonly value: CodexBotPermissionMode;
  readonly label: string;
  readonly description: string;
  readonly sandbox: "workspace-write" | "read-only" | "danger-full-access";
  readonly runtimeSandbox: "workspaceWrite" | "readOnly" | "dangerFullAccess";
  readonly approvalPolicy: "on-request" | "never";
}

const CODEX_PERMISSION_PRESETS: readonly CodexPermissionPreset[] = [
  {
    value: "workspace-write",
    label: "工作区写入",
    description: "允许修改工作目录内文件，越界或敏感操作需确认",
    sandbox: "workspace-write",
    runtimeSandbox: "workspaceWrite",
    approvalPolicy: "on-request",
  },
  {
    value: "read-only",
    label: "只读",
    description: "允许读取文件，写入或执行受限操作需确认",
    sandbox: "read-only",
    runtimeSandbox: "readOnly",
    approvalPolicy: "on-request",
  },
  {
    value: "full-access",
    label: "完全访问",
    description: "不受 Codex 沙箱限制，直接执行命令与文件修改",
    sandbox: "danger-full-access",
    runtimeSandbox: "dangerFullAccess",
    approvalPolicy: "never",
  },
];

const RESUMED_PROMPT_NEEDS_SYNC_SENTINEL = "__resumed_needs_sync__";
const CODEX_PREAMBLE_RE = /^\[Orbis Bot (?:系统背景|背景已更新)\]\n[\s\S]*?\n\[\/Orbis Bot (?:系统背景|背景已更新)\]\n\n/;
const CODEX_MEMORY_DELTA_RE = /^\[(?:记忆更新|Orbis Bot 记忆更新)[^\]]*\]\n[\s\S]*?\n\[\/(?:记忆更新|Orbis Bot 记忆更新)[^\]]*\]\n\n/;
const CODEX_ATTACHMENT_SUFFIX_RE = /\n\n\[用户附带的本机文件绝对路径（可在 dispatch_worker \/ send_to_worker 的 attachments 参数中透传）：[\s\S]*\]$/;

function stripCodexBotDecorations(text: string): string {
  return text
    .replace(CODEX_PREAMBLE_RE, "")
    .replace(CODEX_MEMORY_DELTA_RE, "")
    .replace(CODEX_ATTACHMENT_SUFFIX_RE, "")
    .trim();
}

export function normalizeBotCodexMessage(message: ChatMessage): ChatMessage | null {
  if (message.role !== "user") return message;
  const nextContent: ChatMessage["content"] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      const cleaned = stripCodexBotDecorations(block.text);
      if (cleaned.startsWith("[后台事件：")) return null;
      if (cleaned) nextContent.push({ ...block, text: cleaned });
    } else {
      nextContent.push(block);
    }
  }
  if (nextContent.length === 0) return null;
  return { ...message, content: nextContent };
}

function tryResolveCodexPreset(mode: string | null | undefined): CodexPermissionPreset | undefined {
  const normalized = mode?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "workspace-write" || normalized === "workspacewrite") return CODEX_PERMISSION_PRESETS[0]!;
  if (normalized === "read-only" || normalized === "readonly") return CODEX_PERMISSION_PRESETS[1]!;
  if (normalized === "full-access" || normalized === "danger-full-access" || normalized === "dangerfullaccess") {
    return CODEX_PERMISSION_PRESETS[2]!;
  }
  return undefined;
}

function resolveCodexPreset(mode: string | null | undefined): CodexPermissionPreset {
  return tryResolveCodexPreset(mode) ?? CODEX_PERMISSION_PRESETS[0]!;
}

function presetModeFromRuntimePermissions(perms: RuntimePermissions | undefined): CodexBotPermissionMode | undefined {
  if (!perms) return undefined;
  if (perms.sandbox === "dangerFullAccess") return "full-access";
  if (perms.sandbox === "readOnly") return "read-only";
  if (perms.sandbox === "workspaceWrite") return "workspace-write";
  return undefined;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

export interface BotManagedCodexSessionOptions {
  readonly botId: string;
  readonly botHome: string;
  readonly stateDir: string;
  readonly mcpToken: string;
  readonly resolveCwd: () => string;
  readonly buildSystemPrompt: () => Promise<string>;
  readonly initialSessionId?: string | null | undefined;
  readonly initialModel?: string | null | undefined;
  readonly initialThinking?: string | null | undefined;
  readonly initialPermissionMode?: string | null | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly nodeExecutable?: string | undefined;
  readonly resolveCli?: (() => Promise<AgentCommand>) | undefined;
  readonly spawnProcess?: ((command: string, args: readonly string[], options?: SpawnOptions) => ChildProcess) | undefined;
  /** Optional test seam to inject a prebuilt CodexAppServer (e.g. with fake transport). */
  readonly createAppServer?: ((options: CodexAppServerOptions) => Promise<CodexAppServer>) | undefined;
  readonly onSessionBound?: ((nativeSessionId: string) => void) | undefined;
  readonly onPreferencesChanged?: ((prefs: {
    model?: string | undefined;
    thinking?: string | undefined;
    permissionMode?: string | undefined;
  }) => void) | undefined;
}

/**
 * ADR-0115 Phase 2: Thin policy bridge hosting a Codex Bot directly on standard `CodexAppServer`
 * and `CodexRuntime`. Contains zero JSON-RPC frame/item/approval parsing—every standard Codex
 * feature (contextUsage, tool content on demand, execution.activity, execution.tasks, rich
 * interactions/questionnaires, native steer/followUp, readSessionEntry) executes natively inside
 * `CodexRuntime` under `BOT_FOREMAN_SESSION_FEATURES`.
 */
export class BotManagedCodexSession implements BotEngineAdapter, BotManagedSessionHost {
  readonly kind = "codex" as const;
  readonly managedSession: BotManagedSessionHost = this;

  readonly #options: BotManagedCodexSessionOptions;
  readonly #publicRuntimeId: string;
  readonly #transcript: BotEngineTranscriptStore;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();
  readonly #standbyPreparer = new SessionSyncPreparer();

  #host: BotManagedSessionCallbacks | null = null;
  #toolStore: ToolContentStore | undefined;
  #toolHostId = "local";

  #standbySource: RecoverableSessionSource | null = null;
  #standbyEntries: RemoteSessionEntry[] = [];
  #standbyHydrating: Promise<void> | null = null;
  #standbyLoaded = false;

  #server: CodexAppServer | null = null;
  #runtime: CodexRuntime | null = null;
  #handle: ManagedSessionHandle | null = null;
  #opening: Promise<ManagedSessionHandle> | null = null;
  #sessionGeneration = 0;
  #admissionQueue: Promise<void> = Promise.resolve();
  #admissionPending = 0;

  #engineSessionId: string | null;
  #preferredModel: string | null;
  #preferredThinking: string | null;
  #permissionMode: CodexBotPermissionMode;
  #lastPromptDigest: string | null = null;
  #lastLiveMetadata: RuntimeMetadata | null = null;
  #closed = false;

  readonly toolContents: ToolContentReader = {
    read: async (owner, request, signal) => {
      if (!this.#runtime) throw new ToolContentReadError("content_unavailable");
      return this.#runtime.toolContents.read(owner, request, signal);
    },
    cancel: async (owner, readId) => {
      await this.#runtime?.toolContents.cancel(owner, readId);
    },
  };

  constructor(options: BotManagedCodexSessionOptions) {
    this.#options = options;
    this.#publicRuntimeId = botRuntimeId(options.botId);
    this.#transcript = new BotEngineTranscriptStore(options.botHome, "codex");
    this.#engineSessionId = options.initialSessionId?.trim() || null;
    this.#preferredModel = options.initialModel?.trim() || null;
    this.#preferredThinking = options.initialThinking?.trim() || null;
    this.#permissionMode = resolveCodexPreset(options.initialPermissionMode).value;
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
    if (this.#runtime) {
      try {
        this.#runtime.setToolContentStore(store, hostId);
      } catch {
        // Ignore if store already attached on this runtime instance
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
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const live = this.#handle?.metadata() ?? this.#lastLiveMetadata;
    const currentModel = live?.model?.id ?? this.#preferredModel ?? null;
    const currentThinking = live?.thinkingLevel ?? this.#preferredThinking ?? null;
    const modelInfo = live?.model
      ? { provider: live.model.provider, id: live.model.id, ...(live.model.name ? { name: live.model.name } : {}) }
      : currentModel
        ? { provider: "openai", id: currentModel, name: currentModel }
        : null;
    const permissionModes: BotEngineCapabilityOption[] = CODEX_PERMISSION_PRESETS.map((p) => ({
      value: p.value,
      label: p.label,
      description: p.description,
    }));
    return {
      permissionModes,
      currentModel,
      currentModelInfo: modelInfo,
      currentThinking,
      currentPermissionMode: this.#permissionMode,
      modelLabel: modelInfo?.name ?? currentModel,
      ready: !this.#closed,
      ...(this.#closed ? { unavailableReason: "engine_closed" } : {}),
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
      autoApproveTool: (toolName) => isOrbisBotMcpToolName(toolName),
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
    const preset = resolveCodexPreset(this.#permissionMode);
    const permissions: RuntimePermissions = {
      sandbox: preset.runtimeSandbox,
      approvalPolicy: preset.approvalPolicy,
    };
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
        ? { model: { provider: "openai", id: this.#preferredModel, name: this.#preferredModel } }
        : {}),
      ...(this.#preferredThinking ? { thinkingLevel: this.#preferredThinking } : {}),
      permissions,
      permissionManagement: codexPermissionManagement(permissions, false),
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
    // Support legacy Bot preset permission updates ("mode" / "/permission <preset>") alongside
    // standard Codex permission settings ("sandbox", "approvals", "network", "approval-reviewer") (ADR-0064).
    if (
      (command.type === "permissions.update" && command.settingId === "mode") ||
      (command.type === "slash.execute" && command.name === "permission")
    ) {
      const value = command.type === "permissions.update" ? command.value.trim() : command.args.trim();
      const preset = tryResolveCodexPreset(value);
      if (!preset) {
        this.#emitCommandResult(commandId, "failure", "configuration_unavailable");
        return "handled";
      }
      this.#permissionMode = preset.value;
      this.#options.onPreferencesChanged?.({ permissionMode: preset.value });
      if (this.#runtime && this.#handle) {
        void this.#runtime.updateManagedPermissions(
          this.#publicRuntimeId,
          [
            { name: "sandbox", value: preset.runtimeSandbox },
            { name: "approvals", value: preset.approvalPolicy },
          ],
          commandId,
        );
        return "handled";
      }
      this.#host?.onMetadataChange(this.metadata());
      this.#emitCommandResult(commandId, "success");
      return "handled";
    }

    if (this.#handle) {
      return this.#handle.dispatchCommand(commandId, command);
    }

    // 0-Token standby mode before Codex app-server is spawned.
    if (command.type === "session.sync") {
      if (command.sessionId !== this.#publicRuntimeId) {
        this.#emitCommandResult(commandId, "failure", "session_mismatch");
        return "handled";
      }
      void this.#hydrateStandbyEntries().then(() => {
        if (this.#handle) {
          this.#handle.dispatchCommand(commandId, command);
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
            request: command,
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

    if (command.type === "permissions.update") {
      if (command.settingId === "sandbox") {
        const nextPreset = tryResolveCodexPreset(command.value);
        if (!nextPreset) {
          this.#emitCommandResult(commandId, "failure", "configuration_unavailable");
          return "handled";
        }
        this.#permissionMode = nextPreset.value;
        this.#options.onPreferencesChanged?.({ permissionMode: nextPreset.value });
        this.#host?.onMetadataChange(this.metadata());
        this.#emitCommandResult(commandId, "success");
        return "handled";
      }
      if (command.settingId === "approvals") {
        if (!["on-request", "untrusted", "never"].includes(command.value)) {
          this.#emitCommandResult(commandId, "failure", "configuration_unavailable");
          return "handled";
        }
        if (command.value === "never") this.#permissionMode = "full-access";
        else if (this.#permissionMode === "full-access") this.#permissionMode = "workspace-write";
        this.#options.onPreferencesChanged?.({ permissionMode: this.#permissionMode });
        this.#host?.onMetadataChange(this.metadata());
        this.#emitCommandResult(commandId, "success");
        return "handled";
      }
      this.#emitCommandResult(commandId, "failure", "configuration_unavailable");
      return "handled";
    }

    if (command.type === "slash.execute" && (command.name === "model" || command.name === "thinking")) {
      const value = command.args.trim();
      if (command.name === "model") {
        this.#preferredModel = !value || value === "auto" || value === "__auto__" ? null : value;
        this.#options.onPreferencesChanged?.({ model: this.#preferredModel ?? undefined });
      } else {
        this.#preferredThinking = !value || value === "auto" || value === "default" ? null : value;
        this.#options.onPreferencesChanged?.({ thinking: this.#preferredThinking ?? undefined });
      }
      this.#host?.onMetadataChange(this.metadata());
      this.#emitCommandResult(commandId, "success");
      return "handled";
    }

    if (command.type === "stop" || command.type === "user_message.cancel") {
      this.#emitCommandResult(commandId, "not_cancelable");
      return "handled";
    }

    return "unsupported";
  }

  async submitPrompt(request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> {
    if (this.#closed) {
      if (request.commandId) this.#emitCommandResult(request.commandId, "failure", "engine_closed");
      return { ok: false, outcome: "error", text: "", errorMessage: "engine_closed" };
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
        if (systemPrompt.length > 0 && this.#lastPromptDigest !== null && this.#lastPromptDigest !== digest) {
          effectivePrompt = `[Orbis Bot 背景已更新]\n${systemPrompt}\n[/Orbis Bot 背景已更新]\n\n${basePromptText}`;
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
          return { ok: false, outcome: "error", text: "", errorMessage: "engine_closed" };
        }
        const handle = this.#handle ?? (await this.#ensureHandle());
        turnPromise = dispatchToHandle(handle);
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)) || "Codex CLI 未就绪";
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
        return { ok: false, outcome: "error", text: "", errorMessage: message };
      } finally {
        this.#admissionPending -= 1;
        releaseAdmission();
      }
    }

    const outcome = await turnPromise;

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
      throw new Error(outcome.errorMessage || "codex_prompt_failed");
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
    this.#preferredModel = !trimmed || trimmed === "auto" || trimmed === "__auto__" ? null : trimmed;
    this.#options.onPreferencesChanged?.({ model: this.#preferredModel ?? undefined });
    if (this.#handle && this.#preferredModel) {
      this.#handle.dispatchCommand(`managed-codex-model:${Date.now()}`, {
        type: "slash.execute",
        name: "model",
        args: this.#preferredModel,
      });
    } else {
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  async setThinkingLevel(level: string): Promise<void> {
    const trimmed = level.trim();
    this.#preferredThinking = !trimmed || trimmed === "auto" || trimmed === "default" ? null : trimmed;
    this.#options.onPreferencesChanged?.({ thinking: this.#preferredThinking ?? undefined });
    if (this.#handle && this.#preferredThinking) {
      this.#handle.dispatchCommand(`managed-codex-thinking:${Date.now()}`, {
        type: "slash.execute",
        name: "thinking",
        args: this.#preferredThinking,
      });
    } else {
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    const preset = resolveCodexPreset(mode);
    this.#permissionMode = preset.value;
    this.#options.onPreferencesChanged?.({ permissionMode: preset.value });
    if (this.#runtime && this.#handle) {
      await this.#runtime.updateManagedPermissions(this.#publicRuntimeId, [
        { name: "sandbox", value: preset.runtimeSandbox },
        { name: "approvals", value: preset.approvalPolicy },
      ]);
    } else {
      this.#host?.onMetadataChange(this.metadata());
    }
  }

  async resetSession(): Promise<void> {
    this.#sessionGeneration += 1;
    await this.#teardownLive();
    this.#engineSessionId = null;
    this.#lastPromptDigest = null;
    this.#lastLiveMetadata = null;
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
    this.#listeners.clear();
    this.detachHost();
    await this.#teardownLive();
  }

  async #teardownLive(): Promise<void> {
    const handle = this.#handle;
    const runtime = this.#runtime;
    const server = this.#server;
    this.#handle = null;
    this.#runtime = null;
    this.#server = null;
    this.#opening = null;
    if (handle) await handle.close().catch(() => undefined);
    if (runtime) await runtime.stop().catch(() => undefined);
    else if (server) await server.stop().catch(() => undefined);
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

    const systemPrompt = (await this.#options.buildSystemPrompt()).trim();
    const digest = sha256Hex(systemPrompt);
    assertCurrent();

    const cwd = this.#options.resolveCwd();
    const mcpBridgePath = await this.#writeMcpBridgeScript();
    assertCurrent();

    const loopbackFile = join(this.#options.stateDir, "loopback.json");
    const nodeExec = this.#options.nodeExecutable ?? process.execPath;
    const env: NodeJS.ProcessEnv = {
      ...codexTerminalEnvironment(this.#options.env ?? process.env),
      ORBIS_LOOPBACK_FILE: loopbackFile,
    };
    let workspaceApprovalArgs: string[] = [];
    try {
      workspaceApprovalArgs = codexWorkspaceApprovalArgs(cwd);
    } catch {
      // Root/homedir cannot be written as projects.<cwd>.trust_level.
    }
    const extraArgs = [
      ...CODEX_STARTUP_ARGS,
      ...workspaceApprovalArgs,
      "-c",
      `mcp_servers.orbis_bot.command=${JSON.stringify(nodeExec)}`,
      "-c",
      `mcp_servers.orbis_bot.args=${JSON.stringify([mcpBridgePath])}`,
      "-c",
      `mcp_servers.orbis_bot.env.ORBIS_LOOPBACK_FILE=${JSON.stringify(loopbackFile)}`,
    ];

    const serverOptions: CodexAppServerOptions = {
      mode: "stdio",
      cwd,
      env,
      extraArgs,
      clientName: "orbis-bot",
      ...(this.#options.resolveCli
        ? {
            resolveCli: async (): Promise<CodexCommand> => {
              const cli = await this.#options.resolveCli!();
              return { command: cli.command, prefixArgs: [...cli.prefixArgs] };
            },
          }
        : {}),
      ...(this.#options.spawnProcess ? { spawnImpl: this.#options.spawnProcess } : {}),
    };

    const server = this.#options.createAppServer
      ? await this.#options.createAppServer(serverOptions)
      : await CodexAppServer.create(serverOptions);

    if (this.#closed || this.#sessionGeneration !== generation) {
      await server.stop().catch(() => undefined);
      assertCurrent();
    }

    const runtime = new CodexRuntime({
      server,
      headless: true,
      profile: this.#buildProfile(),
      ...(this.#toolStore ? { toolContentStore: this.#toolStore } : {}),
      onEvent: (event) => {
        if (this.#closed || this.#sessionGeneration !== generation) return;
        if (event.type === "runtime.metadata") {
          this.#lastLiveMetadata = event.metadata;
          this.#host?.onMetadataChange(event.metadata);
          this.#host?.onStateChanged?.();
          return;
        }
        this.#host?.onEvent(event);
      },
    });
    if (this.#toolStore) {
      try {
        runtime.setToolContentStore(this.#toolStore, this.#toolHostId);
      } catch {
        // Already attached via constructor
      }
    }
    runtime.markStarted();

    const preset = resolveCodexPreset(this.#permissionMode);
    const identity = this.#host?.getBotIdentity();
    const resumedSessionId = this.#engineSessionId;

    let handle: ManagedSessionHandle;
    try {
      handle = await runtime.openManagedSession({
        cwd,
        sessionId: resumedSessionId,
        developerInstructions: systemPrompt,
        initialModel: this.#preferredModel,
        initialThinking: this.#preferredThinking,
        initialSandbox: preset.sandbox,
        initialApprovalPolicy: preset.approvalPolicy,
        initialNotices: identity?.notices,
        normalizeMessage: normalizeBotCodexMessage,
        onPreferencesChanged: (prefs) => {
          if (prefs.model !== undefined) this.#preferredModel = prefs.model;
          if (prefs.thinking !== undefined) this.#preferredThinking = prefs.thinking;
          const mappedMode = presetModeFromRuntimePermissions(prefs.permissions);
          if (mappedMode) this.#permissionMode = mappedMode;
          this.#options.onPreferencesChanged?.({
            ...(prefs.model !== undefined ? { model: prefs.model } : {}),
            ...(prefs.thinking !== undefined ? { thinking: prefs.thinking } : {}),
            ...(mappedMode ? { permissionMode: mappedMode } : {}),
          });
        },
        onDisconnect: () => {
          if (this.#sessionGeneration !== generation) return;
          const previousEntries = this.#handle ? [...this.#handle.entries()] : [];
          this.#handle = null;
          this.#runtime = null;
          this.#server = null;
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
      });
    } catch (error) {
      await runtime.stop().catch(() => undefined);
      throw error;
    }

    if (this.#closed || this.#sessionGeneration !== generation) {
      await handle.close().catch(() => undefined);
      await runtime.stop().catch(() => undefined);
      assertCurrent();
    }

    this.#server = server;
    this.#runtime = runtime;
    this.#handle = handle;

    if (resumedSessionId && handle.nativeSessionId === resumedSessionId) {
      if (this.#lastPromptDigest === null) {
        this.#lastPromptDigest = RESUMED_PROMPT_NEEDS_SYNC_SENTINEL;
      }
    } else {
      this.#lastPromptDigest = digest;
    }

    if (this.#engineSessionId !== handle.nativeSessionId) {
      this.#engineSessionId = handle.nativeSessionId;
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
      const entries: RemoteSessionEntry[] = [];
      const notices = [...(this.#host?.getBotIdentity().notices ?? [])];
      let index = 0;
      for (const msg of restored) {
        if (msg.role === "user") {
          if (msg.text.trimStart().startsWith("[后台事件：")) continue;
          while (notices.length && notices[0]!.timestamp < msg.timestamp) {
            appendStandbyEntry(entries, notices.shift()!);
          }
        }
        index += 1;
        const content: ChatMessage["content"] = [];
        if (msg.thinking) content.push({ type: "thinking", text: msg.thinking });
        if (msg.text) content.push({ type: "text", text: msg.text });
        if (content.length === 0) continue;
        appendStandbyEntry(entries, {
          messageId: `bot-restored:${this.#options.botId}:${index}`,
          role: msg.role,
          content,
          timestamp: msg.timestamp,
        });
      }
      for (const notice of notices) appendStandbyEntry(entries, notice);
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
