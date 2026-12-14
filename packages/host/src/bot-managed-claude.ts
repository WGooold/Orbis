import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  botRuntimeId,
  type ChatMessage,
  type InteractionResponse,
  type PermissionManagement,
  type QuestionnaireQuestion,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type SessionConfigurationCatalog,
} from "@orbis/protocol";
import type { ToolContentReader, ToolContentStore } from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import {
  agentInvocation,
  claudeCommandForEntry,
  stopAgentProcess,
  type AgentCommand,
} from "./agent-command.js";
import { CLAUDE_STARTUP_ENV } from "./agent-startup.js";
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
import { CLAUDE_MARKETPLACE, CLAUDE_PLUGIN, findClaudeExecutable } from "./claude-integration-install.js";
import { claudeLaunchConfig } from "./claude-workspace-trust.js";
import {
  ManagedSessionCore,
  managedIdentityDefaults,
  type ManagedSessionTurnDriver,
} from "./managed-session-core.js";
import { claudeSessionConfiguration } from "./session-configuration-probe.js";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
} from "./session-profile.js";

const ORBIS_CLAUDE_PLUGIN_ID = `${CLAUDE_PLUGIN}@${CLAUDE_MARKETPLACE}`;
const CONTROL_REQUEST_TIMEOUT_MS = 15_000;
const INTERRUPT_FALLBACK_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_MS = 2_000;
const MAX_STDERR_CHARS = 4_096;
const DEFAULT_CLAUDE_MESSAGE_ID = "__default__";

const RESUME_ERROR_PATTERN =
  /no conversation found|session(?:\s+id)?\s+.*not found|could not resume|failed to resume|invalid session/iu;

export const CLAUDE_PERMISSION_MODE_OPTIONS: readonly BotEngineCapabilityOption[] = [
  { value: "default", label: "手动审批" },
  { value: "acceptEdits", label: "允许编辑" },
  { value: "plan", label: "计划模式" },
  { value: "auto", label: "自动审查" },
  { value: "dontAsk", label: "不询问" },
  { value: "bypassPermissions", label: "跳过权限检查" },
];

export function toCliPermissionMode(mode: string): string {
  const trimmed = mode.trim();
  return trimmed === "default" ? "manual" : trimmed;
}

export function fromCliPermissionMode(mode: string): string {
  const trimmed = mode.trim();
  return trimmed === "manual" ? "default" : trimmed;
}

type JsonObject = Record<string, unknown>;

interface ClaudeModelEntry {
  value: string;
  label: string;
  displayName?: string;
  thinking?: BotEngineCapabilityOption[];
  defaultThinking?: string;
}

interface PendingControlRequest {
  resolve: (data: JsonObject) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RunningClaudeProcess {
  readonly child: ChildProcess;
  readonly launchEnv: NodeJS.ProcessEnv;
  readonly killProcessGroup: boolean;
  readonly resumedFromSessionId: string | null;
  lastSystemPromptDigest: string;
  completedTurns: number;
  initialized: boolean;
  restartNeededForThinking: boolean;
  exited: boolean;
  stderrTail: string;
  stdoutBuffer: string;
  readonly stdoutDecoder: StringDecoder;
  readonly pendingControlRequests: Map<string, PendingControlRequest>;
}

interface ActiveClaudeTurn {
  readonly proc: RunningClaudeProcess;
  readonly driver: ManagedSessionTurnDriver;
  aborted: boolean;
  hasAnyOutput: boolean;
  currentMessageId: string;
  readonly streamedTextByMsgId: Map<string, string>;
  readonly streamedThinkingByMsgId: Map<string, string>;
  accumulatedText: string;
  pendingBoundaryAt: number | null;
  readonly startedToolCalls: Map<string, { toolName: string }>;
  readonly endedToolCallIds: Set<string>;
  interruptFallbackTimer: ReturnType<typeof setTimeout> | null;
  resolve: (result: {
    outcome: "completed" | "aborted" | "error";
    text: string;
    hasAnyOutput: boolean;
    errorMessage?: string;
    isResumeError?: boolean;
  }) => void;
}

export interface BotManagedClaudeSessionOptions {
  readonly botId: string;
  readonly botHome: string;
  readonly stateDir: string;
  readonly configDir: string;
  readonly mcpToken: string;
  readonly resolveCwd: () => string;
  readonly resolveExtraDirs?: (() => readonly string[]) | undefined;
  readonly buildSystemPrompt: () => Promise<string>;
  readonly initialSessionId?: string | null | undefined;
  readonly initialModel?: string | null | undefined;
  readonly initialThinking?: string | null | undefined;
  readonly initialPermissionMode?: string | null | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly nodeExecutable?: string | undefined;
  readonly resolveCli?: (() => Promise<AgentCommand>) | undefined;
  readonly spawnProcess?: ((command: string, args: string[], options: SpawnOptions) => ChildProcess) | undefined;
  readonly probeCatalog?: ((cwd: string, env: NodeJS.ProcessEnv) => Promise<SessionConfigurationCatalog>) | undefined;
  readonly onSessionBound?: ((nativeSessionId: string) => void) | undefined;
  readonly onPreferencesChanged?: ((prefs: {
    model?: string | undefined;
    thinking?: string | undefined;
    permissionMode?: string | undefined;
  }) => void) | undefined;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
  return isPlainObject(value) ? value : {};
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function defaultContextWindowForModel(model: string | null | undefined): number {
  if (model && /\[1m\]/iu.test(model)) return 1_000_000;
  return 200_000;
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() || undefined;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (isPlainObject(block)) {
        if (typeof block.text === "string") parts.push(block.text);
        else if (typeof block.content === "string") parts.push(block.content);
      }
    }
    const joined = parts.join("\n").trim();
    return joined || undefined;
  }
  if (isPlainObject(content)) {
    if (typeof content.text === "string") return content.text.trim() || undefined;
    try {
      return JSON.stringify(content);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function formatToolInputPreview(toolName: string, input: JsonObject): string | undefined {
  if (typeof input.command === "string" && input.command.trim()) return input.command.trim().slice(0, 500);
  if (typeof input.file_path === "string" && input.file_path.trim()) return input.file_path.trim().slice(0, 500);
  if (typeof input.path === "string" && input.path.trim()) return input.path.trim().slice(0, 500);
  if (Object.keys(input).length === 0) return undefined;
  try {
    return `${toolName}: ${JSON.stringify(input).slice(0, 480)}`;
  } catch {
    return undefined;
  }
}

interface ParsedAskUserQuestion {
  readonly questions: QuestionnaireQuestion[];
  readonly keyById: Map<string, string>;
  readonly optionLabelByIdAndValue: Map<string, Map<string, string>>;
}

function parseAskUserQuestion(input: JsonObject): ParsedAskUserQuestion | null {
  const rawQuestions = input.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
  const parsed: QuestionnaireQuestion[] = [];
  const keyById = new Map<string, string>();
  const optionLabelByIdAndValue = new Map<string, Map<string, string>>();
  const usedQuestionIds = new Set<string>();

  for (let i = 0; i < rawQuestions.length && parsed.length < 16; i++) {
    const q = asObject(rawQuestions[i]);
    const prompt = typeof q.question === "string" ? q.question.trim() : "";
    if (!prompt) continue;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const usedOptionValues = new Set<string>();
    const labelByValue = new Map<string, string>();
    const options: Array<{ value: string; label: string; description?: string }> = [];
    for (const opt of rawOpts) {
      if (options.length >= 32) break;
      const o = asObject(opt);
      const rawLabel = typeof o.label === "string" ? o.label.trim() : "";
      if (!rawLabel) continue;
      const baseValue = rawLabel.slice(0, 256);
      let value = baseValue;
      let dup = 2;
      while (usedOptionValues.has(value)) {
        const suffix = `#${dup++}`;
        value = `${baseValue.slice(0, 256 - suffix.length)}${suffix}`;
      }
      usedOptionValues.add(value);
      labelByValue.set(value, rawLabel);
      const description =
        typeof o.description === "string" && o.description.trim()
          ? o.description.trim().slice(0, 4_000)
          : undefined;
      options.push({
        value,
        label: rawLabel.slice(0, 512),
        ...(description ? { description } : {}),
      });
    }
    const header =
      typeof q.header === "string" && q.header.trim() ? q.header.trim().slice(0, 100) : undefined;
    const rawBaseId = (header ?? `q${i + 1}`).slice(0, 240);
    let id = rawBaseId;
    let suffix = 2;
    while (usedQuestionIds.has(id)) {
      id = `${rawBaseId}_${suffix++}`.slice(0, 256);
    }
    usedQuestionIds.add(id);
    keyById.set(id, prompt);
    optionLabelByIdAndValue.set(id, labelByValue);
    parsed.push({
      id,
      ...(header ? { header } : {}),
      question: prompt.slice(0, 4_000),
      options,
      multiSelect: q.multiSelect === true,
      allowOther: true,
    });
  }
  return parsed.length > 0 ? { questions: parsed, keyById, optionLabelByIdAndValue } : null;
}

async function writeFileAtomic(targetPath: string, content: string, mode = 0o600): Promise<void> {
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  await writeFile(tempPath, content, { encoding: "utf8", mode });
  try {
    await rename(tempPath, targetPath);
    await chmod(targetPath, mode).catch(() => undefined);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * ADR-0115 Phase 3: Unified headless Claude Code Bot session powered by `ManagedSessionCore`.
 * Delivers standard session capabilities (wire segmentation, contextUsage, compaction activity,
 * ToolContentStore full tool reads, rich AskUserQuestion questionnaires, SessionProfile policy
 * filtering, and 0-Token standby) over Claude's `stream-json` stdio channel.
 */
export class BotManagedClaudeSession implements BotEngineAdapter, BotManagedSessionHost {
  readonly kind = "claude" as const;
  readonly managedSession: BotManagedSessionHost = this;

  readonly #options: BotManagedClaudeSessionOptions;
  readonly #publicRuntimeId: string;
  readonly #transcript: BotEngineTranscriptStore;
  readonly #core: ManagedSessionCore;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();

  #host: BotManagedSessionCallbacks | null = null;
  #proc: RunningClaudeProcess | null = null;
  #activeTurn: ActiveClaudeTurn | null = null;
  #engineSessionId: string | null;
  #preferredModel: string | null;
  #preferredThinking: string | null;
  #preferredPermissionMode: string | null;
  #observedModel: string | null = null;
  #observedPermissionMode: string | null = null;
  #models: ClaudeModelEntry[] = [];
  #contextWindowOverride: number | null = null;
  #lastStepContextTokens: number | null = null;
  #abortingStartup = false;
  #catalogProbed = false;
  #closed = false;

  get toolContents(): ToolContentReader {
    return this.#core.toolContents;
  }

  constructor(options: BotManagedClaudeSessionOptions) {
    this.#options = options;
    this.#publicRuntimeId = botRuntimeId(options.botId);
    this.#transcript = new BotEngineTranscriptStore(options.botHome, "claude");
    this.#engineSessionId = options.initialSessionId?.trim() || null;
    this.#preferredModel = options.initialModel?.trim() || null;
    this.#preferredThinking = options.initialThinking?.trim() || null;
    this.#preferredPermissionMode = options.initialPermissionMode?.trim()
      ? fromCliPermissionMode(options.initialPermissionMode)
      : "default";

    this.#core = new ManagedSessionCore({
      botId: options.botId,
      publicRuntimeId: this.#publicRuntimeId,
      agentKind: "claude",
      profile: () => this.#buildProfile(),
      transcript: this.#transcript,
      buildMetadata: ({ status, sessionLeafId, contextUsage }) => this.#buildMetadata(status, sessionLeafId, contextUsage),
      buildSlashCommands: () => this.#buildSlashCommands(),
      executeTurn: (request, driver) => this.#executeTurn(request, driver),
      abortTurn: () => this.#abortCurrentTurn(),
      handleCustomCommand: (commandId, command) => this.#handleCustomCommand(commandId, command),
    });
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#core.setToolContentStore(store, hostId);
  }

  attachHost(callbacks: BotManagedSessionCallbacks): void {
    this.#host = callbacks;
    this.#core.attachHost(callbacks);
  }

  detachHost(): void {
    this.#host = null;
    this.#core.detachHost();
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
    return this.#core.isRunning();
  }

  hasPendingInteractions(): boolean {
    return this.#core.hasPendingInteractions();
  }

  getEngineSessionId(): string | null {
    return this.#engineSessionId;
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    if (!this.#catalogProbed && this.#models.length === 0) {
      await this.#probeCatalog().catch(() => undefined);
    }
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const currentModel = this.#observedModel ?? this.#preferredModel ?? null;
    const matched = currentModel
      ? this.#models.find((m) => m.value === currentModel || m.label === currentModel)
      : undefined;
    const thinkingLevels = matched?.thinking ?? [
      { value: "low", label: "低" },
      { value: "medium", label: "中" },
      { value: "high", label: "高" },
    ];
    const currentMode = this.#observedPermissionMode ?? this.#preferredPermissionMode ?? "default";
    return {
      models: this.#models.map((m) => ({ value: m.value, label: m.label })),
      thinkingLevels,
      permissionModes: CLAUDE_PERMISSION_MODE_OPTIONS.map((o) => ({ ...o })),
      currentModel,
      currentModelInfo: currentModel
        ? { provider: "anthropic", id: currentModel, name: matched?.displayName ?? matched?.label ?? currentModel }
        : null,
      currentThinking: this.#preferredThinking ?? matched?.defaultThinking ?? null,
      currentPermissionMode: currentMode,
      modelLabel: matched?.displayName ?? matched?.label ?? currentModel,
      ready: !this.#closed,
      ...(this.#closed ? { unavailableReason: "engine_closed" } : {}),
    };
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.#transcript.read();
  }

  metadata(): RuntimeMetadata {
    return this.#core.metadata();
  }

  readSessionEntry(entryId: string): Promise<RemoteSessionEntry | undefined> {
    return this.#core.readSessionEntry(entryId);
  }

  dispatchCommand(commandId: string, command: RuntimeCommand): CommandDispatch {
    return this.#core.dispatchCommand(commandId, command);
  }

  submitPrompt(request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> {
    return this.#core.submitPrompt(request);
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
      throw new Error(outcome.errorMessage || "claude_prompt_failed");
    }
    return outcome.text;
  }

  appendNotice(message: ChatMessage): void {
    this.#core.appendNotice(message);
  }

  announce(): void {
    this.#core.announce();
  }

  syncNotifications(): void {
    this.#core.syncNotifications();
  }

  refreshIdentity(): void {
    this.#core.publishMetadata();
    this.#core.announce();
  }

  async hydrate(): Promise<void> {
    await this.#core.hydrate();
  }

  async stop(): Promise<void> {
    await this.#core.stop();
  }

  async abort(): Promise<void> {
    await this.stop();
  }

  async setModel(modelValue: string): Promise<void> {
    const trimmed = modelValue.trim();
    this.#preferredModel = !trimmed || trimmed === "auto" || trimmed === "__auto__" ? null : trimmed;
    this.#options.onPreferencesChanged?.({ model: this.#preferredModel ?? undefined });
    if (this.#proc && !this.#proc.exited && this.#proc.initialized && this.#preferredModel) {
      await this.#sendControlRequest(this.#proc, {
        subtype: "set_model",
        model: this.#preferredModel,
      }).catch(() => undefined);
      this.#observedModel = this.#preferredModel;
    }
    this.#core.publishMetadata();
    this.#core.emitCapabilities();
  }

  async setThinkingLevel(level: string): Promise<void> {
    const trimmed = level.trim();
    this.#preferredThinking = !trimmed || trimmed === "auto" || trimmed === "default" ? null : trimmed;
    this.#options.onPreferencesChanged?.({ thinking: this.#preferredThinking ?? undefined });
    if (this.#proc && !this.#proc.exited) {
      this.#proc.restartNeededForThinking = true;
    }
    this.#core.publishMetadata();
  }

  async setPermissionMode(mode: string): Promise<void> {
    const canonical = fromCliPermissionMode(mode);
    const valid = CLAUDE_PERMISSION_MODE_OPTIONS.some((o) => o.value === canonical);
    if (!valid) throw new Error(`invalid_claude_permission_mode: ${mode}`);
    if (this.#proc && !this.#proc.exited && this.#proc.initialized) {
      await this.#sendControlRequest(this.#proc, {
        subtype: "set_permission_mode",
        mode: toCliPermissionMode(canonical),
      });
      this.#observedPermissionMode = canonical;
    }
    this.#preferredPermissionMode = canonical;
    this.#options.onPreferencesChanged?.({ permissionMode: canonical });
    this.#core.publishMetadata();
  }

  async resetSession(): Promise<void> {
    await this.#terminateCurrentProcess();
    this.#engineSessionId = null;
    this.#observedModel = null;
    this.#observedPermissionMode = null;
    this.#contextWindowOverride = null;
    this.#lastStepContextTokens = null;
    await this.#core.reset();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    await this.#terminateCurrentProcess();
    await this.#core.close();
  }

  #buildProfile(): SessionProfile {
    return {
      role: "bot_foreman",
      publicRuntimeId: this.#publicRuntimeId,
      features: BOT_FOREMAN_SESSION_FEATURES,
      autoApproveTool: (toolName) => isOrbisBotMcpToolName(toolName),
      capabilitiesOverlay: (commands) => {
        const skills = this.#host?.getSkillCommands() ?? [];
        const existing = new Set(commands.map((c) => c.name));
        return [...commands, ...skills.filter((s) => !existing.has(s.name))];
      },
    };
  }

  #buildMetadata(
    status: RuntimeMetadata["status"],
    sessionLeafId: string | null,
    contextUsage: RuntimeMetadata["contextUsage"],
  ): RuntimeMetadata {
    const { botName, homeDir, hostname } = managedIdentityDefaults(this.#host, this.#options.botHome);
    const caps = this.getCachedCapabilities();
    const currentMode = caps.currentPermissionMode ?? "default";
    const currentOpt = CLAUDE_PERMISSION_MODE_OPTIONS.find((o) => o.value === currentMode);
    const permissionManagement: PermissionManagement = {
      summary: currentOpt?.label ?? currentMode,
      details: "Claude Code Bot 权限模式",
      tone: currentMode === "bypassPermissions" ? "full" : "restricted",
      settings: [
        {
          id: "mode",
          label: "权限模式",
          currentValue: currentMode,
          options: CLAUDE_PERMISSION_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label })),
        },
      ],
    };
    return {
      runtimeId: this.#publicRuntimeId,
      sessionId: this.#publicRuntimeId,
      name: botName,
      sessionName: botName,
      cwd: homeDir,
      hostname,
      status,
      sessionGraphSync: true,
      sessionLeafId,
      ...(caps.currentModelInfo ? { model: caps.currentModelInfo } : {}),
      ...(caps.currentThinking ? { thinkingLevel: caps.currentThinking } : {}),
      ...(caps.currentModel || caps.currentThinking
        ? {
            modelSelection: {
              ...(caps.currentModel ? { model: caps.currentModel } : {}),
              ...(caps.currentThinking ? { thinking: caps.currentThinking } : {}),
            },
          }
        : {}),
      ...(contextUsage ? { contextUsage } : {}),
      permissions: { sandbox: "unknown", approvalPolicy: currentMode },
      permissionManagement,
      currentTurnConfigurationSupported: false,
      steerSupported: true,
      botRole: "foreman",
    };
  }

  #buildSlashCommands(): RuntimeSlashCommand[] {
    const caps = this.getCachedCapabilities();
    const commands: RuntimeSlashCommand[] = [];
    if (caps.models && caps.models.length > 0) {
      commands.push({
        name: "model",
        description: "切换 Claude 模型",
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: caps.models.map((m) => ({ value: m.value, label: m.label })),
        },
      });
    } else {
      commands.push({
        name: "model",
        description: "切换 Claude 模型",
        source: "builtin",
        argument: { kind: "text", required: true, hint: "<model>" },
      });
    }
    if (caps.thinkingLevels && caps.thinkingLevels.length > 1) {
      commands.push({
        name: "thinking",
        description: "切换推理深度",
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: caps.thinkingLevels.map((t) => ({ value: t.value, label: t.label })),
        },
      });
    }
    return commands;
  }

  #handleCustomCommand(commandId: string, command: RuntimeCommand): CommandDispatch | undefined {
    if (command.type === "permissions.update") {
      if (command.settingId !== "mode" && command.settingId !== "permissionMode") {
        this.#core.emitCommandResult(commandId, "failure", "unsupported_permission_setting");
        return "handled";
      }
      void this.setPermissionMode(command.value)
        .then(() => this.#core.emitCommandResult(commandId, "success"))
        .catch(() => this.#core.emitCommandResult(commandId, "failure", "invalid_permission_mode"));
      return "handled";
    }
    if (command.type === "slash.execute") {
      if (command.name === "model") {
        const arg = command.args.trim();
        if (!arg) {
          this.#core.emitCommandResult(commandId, "failure", "missing_model_id");
          return "handled";
        }
        void this.setModel(arg)
          .then(() => this.#core.emitCommandResult(commandId, "success"))
          .catch(() => this.#core.emitCommandResult(commandId, "failure", "configure_failed"));
        return "handled";
      }
      if (command.name === "thinking") {
        const arg = command.args.trim();
        if (!arg) {
          this.#core.emitCommandResult(commandId, "failure", "invalid_thinking_level");
          return "handled";
        }
        void this.setThinkingLevel(arg)
          .then(() => this.#core.emitCommandResult(commandId, "success"))
          .catch(() => this.#core.emitCommandResult(commandId, "failure", "invalid_thinking_level"));
        return "handled";
      }
      if (command.name === "permission") {
        void this.setPermissionMode(command.args.trim())
          .then(() => this.#core.emitCommandResult(commandId, "success"))
          .catch(() => this.#core.emitCommandResult(commandId, "failure", "invalid_permission_mode"));
        return "handled";
      }
    }
    return undefined;
  }

  async #probeCatalog(): Promise<void> {
    this.#catalogProbed = true;
    const launchEnv = this.#buildLaunchEnv();
    const cwd = this.#options.resolveCwd();
    const catalog = this.#options.probeCatalog
      ? await this.#options.probeCatalog(cwd, launchEnv)
      : await (async () => {
          const executable = await findClaudeExecutable(launchEnv);
          if (!executable) throw new Error("未找到 Claude Code CLI");
          return claudeSessionConfiguration(executable, cwd, launchEnv);
        })();
    if (catalog.models.length > 0) {
      this.#models = catalog.models.map((m) => ({
        value: m.value,
        label: m.label,
        displayName: m.label,
        ...(m.thinking ? { thinking: m.thinking.map((t) => ({ value: t.value, label: t.label })) } : {}),
        ...(m.defaultThinking ? { defaultThinking: m.defaultThinking } : {}),
      }));
    }
  }

  #buildLaunchEnv(): NodeJS.ProcessEnv {
    const base: NodeJS.ProcessEnv = { ...(this.#options.env ?? process.env), ...CLAUDE_STARTUP_ENV };
    const cfg = claudeLaunchConfig(this.#options.configDir, base);
    if (cfg.directory) {
      base.CLAUDE_CONFIG_DIR = cfg.directory;
    }
    return {
      ...base,
      ORBIS_LOOPBACK_FILE: join(this.#options.stateDir, "loopback.json"),
    };
  }

  async #resolveCliCommand(env: NodeJS.ProcessEnv): Promise<AgentCommand> {
    if (this.#options.resolveCli) return this.#options.resolveCli();
    const executable = await findClaudeExecutable(env);
    if (!executable) throw new Error("未找到 Claude Code CLI");
    return claudeCommandForEntry(executable, env);
  }

  async #prepareSupportFiles(systemPrompt: string): Promise<{
    settingsFilePath: string;
    mcpConfigPath: string;
    systemPromptPath: string;
  }> {
    const binDir = join(this.#options.botHome, "bin");
    await mkdir(binDir, { recursive: true, mode: 0o700 });

    const settingsFilePath = join(binDir, "claude-settings.json");
    const settingsPayload = {
      enabledPlugins: { [ORBIS_CLAUDE_PLUGIN_ID]: false },
      skipDangerousModePermissionPrompt: true,
    };
    await writeFileAtomic(settingsFilePath, `${JSON.stringify(settingsPayload, null, 2)}\n`, 0o600);

    const systemPromptPath = join(binDir, "claude-system-prompt.txt");
    await writeFileAtomic(systemPromptPath, systemPrompt, 0o600);

    const mcpBridgePath = join(binDir, "orbis-bot-mcp.cjs");
    const bridgeScript = renderBotMcpBridgeScript({
      botId: this.#options.botId,
      mcpToken: this.#options.mcpToken,
      stateDir: this.#options.stateDir,
    });
    await writeFile(mcpBridgePath, bridgeScript, { encoding: "utf8", mode: 0o700 });
    await chmod(mcpBridgePath, 0o700).catch(() => undefined);

    const nodeExec = this.#options.nodeExecutable ?? process.execPath;
    const mcpConfigPath = join(binDir, "claude-mcp-config.json");
    const mcpConfigPayload = {
      mcpServers: {
        orbis_bot: {
          command: nodeExec,
          args: [mcpBridgePath],
          env: { ORBIS_LOOPBACK_FILE: join(this.#options.stateDir, "loopback.json") },
        },
      },
    };
    await writeFileAtomic(mcpConfigPath, `${JSON.stringify(mcpConfigPayload, null, 2)}\n`, 0o600);

    return { settingsFilePath, mcpConfigPath, systemPromptPath };
  }

  #buildExtraDirArgs(cwd: string): string[] {
    const extraDirs = this.#options.resolveExtraDirs?.() ?? [];
    const seen = new Set<string>([resolve(cwd)]);
    const args: string[] = [];
    for (const dir of extraDirs) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      const normalized = resolve(trimmed);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      args.push("--add-dir", trimmed);
    }
    return args;
  }

  #writeJsonLine(proc: RunningClaudeProcess, payload: JsonObject): void {
    const stdin = proc.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || proc.exited) {
      throw new Error("Claude stdin stream is closed");
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #sendControlRequest(
    proc: RunningClaudeProcess,
    request: JsonObject,
    timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
  ): Promise<JsonObject> {
    const requestId = `ctrl-${randomUUID()}`;
    return new Promise<JsonObject>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        proc.pendingControlRequests.delete(requestId);
        rejectPromise(new Error(`Claude control request timed out (${String(request.subtype ?? "unknown")})`));
      }, timeoutMs);
      timer.unref?.();
      proc.pendingControlRequests.set(requestId, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.#writeJsonLine(proc, { type: "control_request", request_id: requestId, request });
      } catch (error) {
        clearTimeout(timer);
        proc.pendingControlRequests.delete(requestId);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async #spawnAndInitialize(allowResume: boolean): Promise<{ proc: RunningClaudeProcess; attemptedResume: boolean }> {
    const launchEnv = this.#buildLaunchEnv();
    const cli = await this.#resolveCliCommand(launchEnv);
    const cwd = this.#options.resolveCwd();
    const systemPrompt = await this.#options.buildSystemPrompt();
    const systemPromptDigest = sha256(systemPrompt);
    const { settingsFilePath, mcpConfigPath, systemPromptPath } = await this.#prepareSupportFiles(systemPrompt);
    const addDirArgs = this.#buildExtraDirArgs(cwd);

    const resumeSessionId = allowResume ? this.#engineSessionId : null;
    const claudeArgs: string[] = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--mcp-config",
      mcpConfigPath,
      "--settings",
      settingsFilePath,
      "--append-system-prompt-file",
      systemPromptPath,
      ...addDirArgs,
      ...(resumeSessionId ? ["--resume", resumeSessionId] : []),
      ...(this.#preferredModel ? ["--model", this.#preferredModel] : []),
      ...(this.#preferredThinking ? ["--effort", this.#preferredThinking] : []),
      ...(this.#preferredPermissionMode
        ? ["--permission-mode", toCliPermissionMode(this.#preferredPermissionMode)]
        : []),
    ];

    const invocation = agentInvocation(cli, claudeArgs, launchEnv);
    const child = (this.#options.spawnProcess ?? spawn)(invocation.command, invocation.args, {
      cwd,
      env: launchEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const killProcessGroup =
      this.#options.spawnProcess === undefined &&
      (process.platform !== "win32" || /\.(?:cmd|bat|ps1)$/iu.test(cli.command));

    const proc: RunningClaudeProcess = {
      child,
      launchEnv,
      killProcessGroup,
      resumedFromSessionId: resumeSessionId,
      lastSystemPromptDigest: systemPromptDigest,
      completedTurns: 0,
      initialized: false,
      restartNeededForThinking: false,
      exited: false,
      stderrTail: "",
      stdoutBuffer: "",
      stdoutDecoder: new StringDecoder("utf8"),
      pendingControlRequests: new Map(),
    };
    this.#proc = proc;
    this.#attachProcessListeners(proc);

    try {
      const initData = await this.#sendControlRequest(proc, { subtype: "initialize" });
      if (this.#proc !== proc || proc.exited || this.#closed) {
        throw new Error("Claude process closed during initialize handshake");
      }
      proc.initialized = true;
      this.#applyInitializeResponse(initData);
      this.#core.publishMetadata();
      this.#core.emitCapabilities();
      return { proc, attemptedResume: resumeSessionId !== null };
    } catch (error) {
      await this.#terminateProcess(proc);
      if (this.#proc === proc) this.#proc = null;
      throw error;
    }
  }

  #applyInitializeResponse(data: JsonObject): void {
    const rawModels = Array.isArray(data.models) ? data.models : [];
    const parsed: ClaudeModelEntry[] = [];
    for (const item of rawModels) {
      const rec = asObject(item);
      const value = typeof rec.value === "string" && rec.value.trim()
        ? rec.value.trim()
        : typeof rec.id === "string" && rec.id.trim()
          ? rec.id.trim()
          : "";
      if (!value) continue;
      const label = typeof rec.displayName === "string" && rec.displayName.trim()
        ? rec.displayName.trim()
        : value;
      const efforts = Array.isArray(rec.supportedEffortLevels)
        ? rec.supportedEffortLevels
            .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
            .map((e) => ({ value: e, label: e }))
        : undefined;
      parsed.push({
        value,
        label,
        displayName: label,
        ...(efforts && efforts.length > 0 ? { thinking: efforts } : {}),
      });
    }
    if (parsed.length > 0) {
      this.#models = parsed;
    }
  }

  #attachProcessListeners(proc: RunningClaudeProcess): void {
    const { child } = proc;
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      proc.stderrTail = (proc.stderrTail + text).slice(-MAX_STDERR_CHARS);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : proc.stdoutDecoder.write(chunk);
      proc.stdoutBuffer += text;
      this.#drainStdout(proc, false);
    });
    child.stdout?.on("end", () => {
      const tail = proc.stdoutDecoder.end();
      if (tail) proc.stdoutBuffer += tail;
      this.#drainStdout(proc, true);
    });
    child.on("error", (err: Error) => this.#onProcessExit(proc, `Claude process error: ${err.message}`));
    child.on("close", (code, signal) => {
      const tail = proc.stdoutDecoder.end();
      if (tail) proc.stdoutBuffer += tail;
      this.#drainStdout(proc, true);
      const parts = [code !== null ? `code=${code}` : null, signal !== null ? `signal=${signal}` : null].filter(Boolean);
      const stderrSnippet = proc.stderrTail.trim().split(/\r?\n/u).slice(-3).join(" ").trim();
      const detail = `Claude process exited${parts.length ? ` (${parts.join(", ")})` : ""}${stderrSnippet ? `: ${stderrSnippet.slice(0, 300)}` : ""}`;
      this.#onProcessExit(proc, detail);
    });
  }

  #drainStdout(proc: RunningClaudeProcess, flush: boolean): void {
    while (true) {
      const nl = proc.stdoutBuffer.indexOf("\n");
      if (nl < 0) break;
      let line = proc.stdoutBuffer.slice(0, nl);
      proc.stdoutBuffer = proc.stdoutBuffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.#parseLine(proc, line);
    }
    if (flush && proc.stdoutBuffer.length > 0) {
      let tail = proc.stdoutBuffer;
      proc.stdoutBuffer = "";
      if (tail.endsWith("\r")) tail = tail.slice(0, -1);
      this.#parseLine(proc, tail);
    }
  }

  #parseLine(proc: RunningClaudeProcess, rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    this.#handleFrame(proc, parsed);
  }

  #onProcessExit(proc: RunningClaudeProcess, reason: string): void {
    if (proc.exited) return;
    proc.exited = true;
    if (this.#proc === proc) this.#proc = null;

    for (const [id, pending] of proc.pendingControlRequests) {
      clearTimeout(pending.timer);
      proc.pendingControlRequests.delete(id);
      pending.reject(new Error(reason));
    }
    this.#core.clearInteractions("disconnected");

    if (this.#activeTurn && this.#activeTurn.proc === proc) {
      const turn = this.#activeTurn;
      this.#activeTurn = null;
      if (turn.interruptFallbackTimer) clearTimeout(turn.interruptFallbackTimer);
      turn.resolve({
        outcome: turn.aborted ? "aborted" : "error",
        text: turn.accumulatedText,
        hasAnyOutput: turn.hasAnyOutput,
        ...(!turn.aborted ? { errorMessage: reason } : {}),
      });
    }
  }

  #bindSessionId(candidate: unknown): void {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    if (this.#engineSessionId !== trimmed) {
      this.#engineSessionId = trimmed;
      this.#options.onSessionBound?.(trimmed);
      this.#emitAdapter({ type: "session_bound", engineSessionId: trimmed });
    }
  }

  #updateUsage(usageObj: unknown, modelHint?: string | null): void {
    const u = asObject(usageObj);
    const input = typeof u.input_tokens === "number" && Number.isFinite(u.input_tokens) ? u.input_tokens : 0;
    const cacheCreate =
      typeof u.cache_creation_input_tokens === "number" && Number.isFinite(u.cache_creation_input_tokens)
        ? u.cache_creation_input_tokens
        : 0;
    const cacheRead =
      typeof u.cache_read_input_tokens === "number" && Number.isFinite(u.cache_read_input_tokens)
        ? u.cache_read_input_tokens
        : 0;
    const totalContext = input + cacheCreate + cacheRead;
    if (totalContext <= 0) return;
    this.#lastStepContextTokens = totalContext;
    const window =
      this.#contextWindowOverride ?? defaultContextWindowForModel(modelHint ?? this.#observedModel ?? this.#preferredModel);
    this.#core.setContextUsage({ tokens: totalContext, contextWindow: window });
  }

  #handleFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const frameType = typeof frame.type === "string" ? frame.type : "";

    if (frameType === "control_response") {
      const resp = asObject(frame.response);
      const reqId = typeof resp.request_id === "string" ? resp.request_id : "";
      const pending = reqId ? proc.pendingControlRequests.get(reqId) : undefined;
      if (!pending) return;
      clearTimeout(pending.timer);
      proc.pendingControlRequests.delete(reqId);
      if (resp.subtype === "success") pending.resolve(asObject(resp.response));
      else pending.reject(new Error(typeof resp.error === "string" ? resp.error : "Claude control request failed"));
      return;
    }

    if (frameType === "control_request") {
      this.#handleIncomingControlRequest(proc, frame);
      return;
    }

    this.#bindSessionId(frame.session_id);

    if (frameType === "system") {
      this.#handleSystemFrame(frame);
      return;
    }
    if (frameType === "stream_event") {
      this.#handleStreamEvent(proc, frame);
      return;
    }
    if (frameType === "assistant") {
      this.#handleAssistantFrame(proc, frame);
      return;
    }
    if (frameType === "user") {
      this.#handleUserFrame(proc, frame);
      return;
    }
    if (frameType === "result") {
      this.#handleResultFrame(proc, frame);
    }
  }

  #handleIncomingControlRequest(proc: RunningClaudeProcess, frame: JsonObject): void {
    const requestId = typeof frame.request_id === "string" ? frame.request_id : "";
    if (!requestId) return;
    const request = asObject(frame.request);
    const subtype = typeof request.subtype === "string" ? request.subtype : "";

    if (subtype === "can_use_tool") {
      const toolName = typeof request.tool_name === "string" ? request.tool_name : "";
      const input = isPlainObject(request.input) ? request.input : {};

      if (this.#buildProfile().autoApproveTool?.(toolName)) {
        try {
          this.#writeJsonLine(proc, {
            type: "control_response",
            response: { subtype: "success", request_id: requestId, response: { behavior: "allow", updatedInput: input } },
          });
        } catch {
          // Process exited
        }
        return;
      }

      // Rich AskUserQuestion -> native questionnaire InteractionRequest (ADR-0115).
      const parsedAsk =
        toolName === "AskUserQuestion" && this.#buildProfile().features.richInteractions
          ? parseAskUserQuestion(input)
          : null;
      if (parsedAsk) {
        const { questions, keyById, optionLabelByIdAndValue } = parsedAsk;
        this.#core.addInteraction(
          {
            requestId,
            extensionId: "claude",
            kind: "questionnaire",
            title: "Claude 需要你的回答",
            questions,
          },
          (response: InteractionResponse) => {
            if (proc.exited) return false;
            if (response.kind === "questionnaire") {
              const answers: Record<string, string> = {};
              const byId = new Map(response.answers.map((a) => [a.id, a]));
              for (const q of questions) {
                const key = keyById.get(q.id) ?? q.question;
                const ans = byId.get(q.id);
                if (!ans) continue;
                const labelMap = optionLabelByIdAndValue.get(q.id);
                const selectedLabels = ans.values.map((v) => labelMap?.get(v) ?? v);
                const mainParts = [
                  ...selectedLabels,
                  ...(ans.other?.trim() ? [ans.other.trim()] : []),
                ];
                const main = mainParts.join(", ");
                const notes = ans.notes?.trim() ?? "";
                const joined = main && notes ? `${main} (${notes})` : main || notes;
                if (joined) answers[key] = joined;
              }
              this.#writeJsonLine(proc, {
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: requestId,
                  response: { behavior: "allow", updatedInput: { ...input, answers } },
                },
              });
              return true;
            }
            this.#writeJsonLine(proc, {
              type: "control_response",
              response: {
                subtype: "success",
                request_id: requestId,
                response: { behavior: "deny", message: "用户取消了提问" },
              },
            });
            return true;
          },
        );
        return;
      }

      const description = formatToolInputPreview(toolName, input);
      this.#core.addInteraction(
        {
          requestId,
          extensionId: "claude",
          kind: "confirm",
          title: `允许 Claude 使用 ${toolName || "工具"}`,
          ...(description ? { description } : {}),
        },
        (response: InteractionResponse) => {
          if (proc.exited) return false;
          const allowed = response.kind === "confirm" && response.value === true;
          this.#writeJsonLine(proc, {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: allowed
                ? { behavior: "allow", updatedInput: input }
                : { behavior: "deny", message: "用户拒绝了本次工具调用" },
            },
          });
          return true;
        },
      );
      return;
    }

    try {
      this.#writeJsonLine(proc, {
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Unsupported control request subtype: ${subtype || "unknown"}`,
        },
      });
    } catch {
      // Ignore closed stdin
    }
  }

  #handleSystemFrame(frame: JsonObject): void {
    if (frame.subtype === "status") {
      if (frame.status === "compacting") {
        this.#core.setActivity({ compaction: { phase: "running" } });
      } else {
        this.#core.setActivity({ compaction: { phase: "idle" } });
      }
      return;
    }
    if (frame.subtype === "compact_boundary") {
      this.#core.setActivity({ compaction: { phase: "idle" } });
      return;
    }
    if (frame.subtype !== "init") return;
    let changed = false;
    if (typeof frame.model === "string" && frame.model.trim()) {
      const model = frame.model.trim();
      if (this.#observedModel !== model) {
        this.#observedModel = model;
        changed = true;
      }
    }
    const rawMode =
      typeof frame.permissionMode === "string"
        ? frame.permissionMode
        : typeof frame.permission_mode === "string"
          ? frame.permission_mode
          : undefined;
    if (rawMode?.trim()) {
      const canonical = fromCliPermissionMode(rawMode);
      if (this.#observedPermissionMode !== canonical) {
        this.#observedPermissionMode = canonical;
        changed = true;
      }
    }
    if (changed) {
      this.#core.publishMetadata();
      this.#core.emitCapabilities();
    }
  }

  #handleStreamEvent(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.#activeTurn;
    if (!turn || turn.proc !== proc) return;
    const event = asObject(frame.event);
    const eventType = typeof event.type === "string" ? event.type : "";

    if (eventType === "message_start") {
      const msg = asObject(event.message);
      turn.currentMessageId =
        typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : DEFAULT_CLAUDE_MESSAGE_ID;
      if (msg.usage) this.#updateUsage(msg.usage, typeof msg.model === "string" ? msg.model : undefined);
      return;
    }
    if (eventType === "content_block_start") {
      const block = asObject(event.content_block);
      const blockType = typeof block.type === "string" ? block.type : "";
      if (blockType === "tool_use") {
        this.#flushPendingTurnBoundary(turn);
        const toolCallId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : `tool-${randomUUID()}`;
        const toolName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
        if (!turn.startedToolCalls.has(toolCallId)) {
          turn.startedToolCalls.set(toolCallId, { toolName });
          turn.hasAnyOutput = true;
          const args = isPlainObject(block.input) && Object.keys(block.input).length > 0 ? block.input : undefined;
          turn.driver.beginTool(toolCallId, toolName, args);
        }
      } else if (blockType === "text" && typeof block.text === "string" && block.text) {
        this.#appendStreamed(turn, "text", block.text);
      } else if (blockType === "thinking" && typeof block.thinking === "string" && block.thinking) {
        this.#appendStreamed(turn, "thinking", block.thinking);
      }
      return;
    }
    if (eventType === "content_block_delta") {
      const delta = asObject(event.delta);
      const deltaType = typeof delta.type === "string" ? delta.type : "";
      if (deltaType === "text_delta" && typeof delta.text === "string" && delta.text) {
        this.#appendStreamed(turn, "text", delta.text);
      } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
        this.#appendStreamed(turn, "thinking", delta.thinking);
      }
    }
  }

  #flushPendingTurnBoundary(turn: ActiveClaudeTurn): void {
    if (turn.pendingBoundaryAt === null) return;
    const at = turn.pendingBoundaryAt;
    turn.pendingBoundaryAt = null;
    turn.driver.turnBoundary(at);
  }

  #appendStreamed(turn: ActiveClaudeTurn, kind: "text" | "thinking", delta: string): void {
    this.#flushPendingTurnBoundary(turn);
    const msgId = turn.currentMessageId;
    const map = kind === "text" ? turn.streamedTextByMsgId : turn.streamedThinkingByMsgId;
    map.set(msgId, (map.get(msgId) ?? "") + delta);
    turn.hasAnyOutput = true;
    if (kind === "text") {
      turn.accumulatedText += delta;
      turn.driver.appendText(delta);
    } else {
      turn.driver.appendThinking(delta);
    }
  }

  #handleAssistantFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.#activeTurn;
    if (!turn || turn.proc !== proc) return;
    const message = asObject(frame.message);
    if (message.usage) {
      this.#updateUsage(message.usage, typeof message.model === "string" ? message.model : undefined);
    }
    const msgId =
      typeof message.id === "string" && message.id.trim() ? message.id.trim() : turn.currentMessageId;
    turn.currentMessageId = msgId;
    const content = Array.isArray(message.content) ? message.content : [];

    let fullThinking = "";
    let fullText = "";
    for (const rawBlock of content) {
      if (!isPlainObject(rawBlock)) continue;
      const blockType = typeof rawBlock.type === "string" ? rawBlock.type : "";
      if (blockType === "tool_use") {
        this.#flushPendingTurnBoundary(turn);
        const toolCallId = typeof rawBlock.id === "string" && rawBlock.id.trim() ? rawBlock.id.trim() : `tool-${randomUUID()}`;
        const toolName = typeof rawBlock.name === "string" && rawBlock.name.trim() ? rawBlock.name.trim() : "tool";
        const args = isPlainObject(rawBlock.input) ? rawBlock.input : undefined;
        if (!turn.startedToolCalls.has(toolCallId)) {
          turn.startedToolCalls.set(toolCallId, { toolName });
          turn.hasAnyOutput = true;
        }
        // Re-record with full parsed JSON input so ToolContentStore has complete args.
        turn.driver.beginTool(toolCallId, toolName, args);
      } else if (blockType === "thinking") {
        const t = typeof rawBlock.thinking === "string" ? rawBlock.thinking : typeof rawBlock.text === "string" ? rawBlock.text : "";
        if (t) fullThinking += t;
      } else if (blockType === "text" && typeof rawBlock.text === "string" && rawBlock.text) {
        fullText += rawBlock.text;
      }
    }

    if (fullThinking) {
      const prev = turn.streamedThinkingByMsgId.get(msgId) ?? "";
      if (!prev) this.#appendStreamed(turn, "thinking", fullThinking);
      else if (fullThinking.startsWith(prev) && fullThinking.length > prev.length) {
        this.#appendStreamed(turn, "thinking", fullThinking.slice(prev.length));
      }
    }
    if (fullText) {
      const prev = turn.streamedTextByMsgId.get(msgId) ?? "";
      if (!prev) this.#appendStreamed(turn, "text", fullText);
      else if (fullText.startsWith(prev) && fullText.length > prev.length) {
        this.#appendStreamed(turn, "text", fullText.slice(prev.length));
      }
    }
  }

  #handleUserFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.#activeTurn;
    if (!turn || turn.proc !== proc) return;
    const message = asObject(frame.message);
    const content = Array.isArray(message.content) ? message.content : [];
    let sawToolResult = false;
    for (const rawBlock of content) {
      if (!isPlainObject(rawBlock) || rawBlock.type !== "tool_result") continue;
      const toolCallId = typeof rawBlock.tool_use_id === "string" ? rawBlock.tool_use_id.trim() : "";
      if (!toolCallId || turn.endedToolCallIds.has(toolCallId)) continue;
      turn.endedToolCallIds.add(toolCallId);
      const started = turn.startedToolCalls.get(toolCallId);
      const toolName =
        started?.toolName ??
        (typeof rawBlock.tool_name === "string" && rawBlock.tool_name.trim() ? rawBlock.tool_name.trim() : "tool");
      const isError = Boolean(rawBlock.is_error);
      const resultText = extractToolResultText(rawBlock.content);
      turn.driver.finishTool(toolCallId, toolName, resultText, isError);
      sawToolResult = true;
    }
    if (sawToolResult) {
      turn.pendingBoundaryAt = Date.now();
    }
  }

  #handleResultFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.#activeTurn;
    if (!turn || turn.proc !== proc) return;
    this.#activeTurn = null;
    if (turn.interruptFallbackTimer) {
      clearTimeout(turn.interruptFallbackTimer);
      turn.interruptFallbackTimer = null;
    }

    // Extract authoritative model contextWindow from result.modelUsage when available.
    // Never feed cumulative `frame.usage` into contextUsage (it sums tokens across all tool steps);
    // instead recompute contextUsage from the latest per-step context tokens with the authoritative window.
    const modelUsage = asObject(frame.modelUsage);
    const observedEntry = this.#observedModel ? asObject(modelUsage[this.#observedModel]) : {};
    let discoveredWindow: number | null =
      typeof observedEntry.contextWindow === "number" && Number.isFinite(observedEntry.contextWindow) && observedEntry.contextWindow > 0
        ? observedEntry.contextWindow
        : null;
    if (discoveredWindow === null) {
      for (const rawEntry of Object.values(modelUsage)) {
        const entry = asObject(rawEntry);
        if (typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0) {
          discoveredWindow = entry.contextWindow;
          break;
        }
      }
    }
    if (discoveredWindow !== null) {
      this.#contextWindowOverride = discoveredWindow;
      if (this.#lastStepContextTokens !== null && this.#lastStepContextTokens > 0) {
        this.#core.setContextUsage({ tokens: this.#lastStepContextTokens, contextWindow: discoveredWindow });
      }
    }

    const isError = Boolean(frame.is_error);
    const resultString = typeof frame.result === "string" ? frame.result : "";
    const finalText = turn.accumulatedText.length > 0 ? turn.accumulatedText : !isError ? resultString : "";

    let errorMessage: string | undefined;
    if (isError) {
      if (resultString.trim()) errorMessage = resultString.trim();
      else if (Array.isArray(frame.errors)) {
        const joined = frame.errors.filter((i): i is string => typeof i === "string" && i.trim().length > 0).join("; ");
        if (joined) errorMessage = joined;
      } else if (typeof frame.error === "string" && frame.error.trim()) {
        errorMessage = frame.error.trim();
      }
      errorMessage ??= "Claude turn failed";
    }

    const outcome = turn.aborted ? "aborted" : isError ? "error" : "completed";
    const isResumeError =
      isError && !turn.aborted && !turn.hasAnyOutput && errorMessage !== undefined && RESUME_ERROR_PATTERN.test(errorMessage);

    turn.resolve({
      outcome,
      text: finalText,
      hasAnyOutput: turn.hasAnyOutput,
      ...(outcome === "error" && errorMessage ? { errorMessage } : {}),
      ...(isResumeError ? { isResumeError: true } : {}),
    });
  }

  async #ensureProcess(allowResume: boolean): Promise<{ proc: RunningClaudeProcess; freshlyBooted: boolean }> {
    if (this.#proc && !this.#proc.exited && this.#proc.restartNeededForThinking) {
      await this.#terminateCurrentProcess();
    }
    if (this.#proc && !this.#proc.exited && this.#proc.initialized) {
      return { proc: this.#proc, freshlyBooted: false };
    }
    const { proc } = await this.#spawnAndInitialize(allowResume);
    return { proc, freshlyBooted: true };
  }

  async #executeTurn(
    request: ManagedSessionPromptRequest,
    driver: ManagedSessionTurnDriver,
  ): Promise<ManagedSessionTurnOutcome> {
    if (this.#closed) {
      return { ok: false, outcome: "error", text: "", errorMessage: "engine_closed" };
    }

    this.#abortingStartup = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allowResume = attempt === 0;
      let proc: RunningClaudeProcess;
      try {
        ({ proc } = await this.#ensureProcess(allowResume));
      } catch (error) {
        if (this.#abortingStartup) {
          this.#abortingStartup = false;
          return { ok: false, outcome: "aborted", text: "" };
        }
        const errMsg = error instanceof Error ? error.message : String(error);
        if (allowResume && this.#engineSessionId && RESUME_ERROR_PATTERN.test(errMsg)) {
          this.#engineSessionId = null;
          continue;
        }
        return {
          ok: false,
          outcome: "error",
          text: "",
          errorMessage: errMsg,
        };
      }
      if (this.#abortingStartup) {
        this.#abortingStartup = false;
        return { ok: false, outcome: "aborted", text: "" };
      }

      const currentPrompt = await this.#options.buildSystemPrompt();
      const digest = sha256(currentPrompt);
      let effectiveText = request.promptText;
      if (currentPrompt.trim() && proc.lastSystemPromptDigest !== digest) {
        effectiveText = `[Orbis Bot 背景已更新]\n${currentPrompt.trim()}\n[/Orbis Bot 背景已更新]\n\n${request.promptText}`;
      }

      const contentBlocks: Array<JsonObject> = [];
      for (const img of request.images ?? []) {
        contentBlocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.data },
        });
      }
      contentBlocks.push({ type: "text", text: effectiveText });

      const resolution = await new Promise<Parameters<ActiveClaudeTurn["resolve"]>[0]>((resolveTurn) => {
        const turn: ActiveClaudeTurn = {
          proc,
          driver,
          aborted: false,
          hasAnyOutput: false,
          currentMessageId: DEFAULT_CLAUDE_MESSAGE_ID,
          streamedTextByMsgId: new Map(),
          streamedThinkingByMsgId: new Map(),
          accumulatedText: "",
          pendingBoundaryAt: null,
          startedToolCalls: new Map(),
          endedToolCallIds: new Set(),
          interruptFallbackTimer: null,
          resolve: resolveTurn,
        };
        this.#activeTurn = turn;
        try {
          this.#writeJsonLine(proc, {
            type: "user",
            message: { role: "user", content: contentBlocks },
          });
        } catch (error) {
          this.#activeTurn = null;
          resolveTurn({
            outcome: "error",
            text: "",
            hasAnyOutput: false,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      });

      if (resolution.isResumeError && allowResume && proc.resumedFromSessionId !== null) {
        this.#engineSessionId = null;
        await this.#terminateProcess(proc);
        if (this.#proc === proc) this.#proc = null;
        continue;
      }

      if (resolution.outcome === "completed") {
        proc.completedTurns += 1;
        proc.lastSystemPromptDigest = digest;
      }

      return {
        ok: resolution.outcome === "completed",
        outcome: resolution.outcome,
        text: resolution.text,
        ...(resolution.errorMessage ? { errorMessage: resolution.errorMessage } : {}),
      };
    }

    return { ok: false, outcome: "error", text: "", errorMessage: "claude_turn_failed" };
  }

  async #abortCurrentTurn(): Promise<void> {
    const turn = this.#activeTurn;
    if (!turn) {
      // Stop arrived during #ensureProcess startup before #activeTurn was registered.
      this.#abortingStartup = true;
      this.#core.clearInteractions("cancelled");
      await this.#terminateCurrentProcess();
      return;
    }
    turn.aborted = true;
    this.#core.clearInteractions("cancelled");
    if (!turn.proc.exited) {
      void this.#sendControlRequest(turn.proc, { subtype: "interrupt" }, INTERRUPT_FALLBACK_TIMEOUT_MS).catch(() => undefined);
      if (turn.interruptFallbackTimer) {
        clearTimeout(turn.interruptFallbackTimer);
        turn.interruptFallbackTimer = null;
      }
      turn.interruptFallbackTimer = setTimeout(() => {
        if (this.#activeTurn === turn) {
          void this.#terminateProcess(turn.proc);
        }
      }, INTERRUPT_FALLBACK_TIMEOUT_MS);
      turn.interruptFallbackTimer.unref?.();
    }
  }

  async #terminateCurrentProcess(): Promise<void> {
    const proc = this.#proc;
    this.#proc = null;
    if (proc) await this.#terminateProcess(proc);
  }

  async #terminateProcess(proc: RunningClaudeProcess): Promise<void> {
    if (proc.exited) return;
    try {
      proc.child.stdin?.end();
    } catch {
      // Ignore
    }
    await stopAgentProcess(proc.child, proc.launchEnv, proc.killProcessGroup).catch(() => undefined);
    if (!proc.exited) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, CLOSE_GRACE_MS);
        timer.unref?.();
        proc.child.once("close", () => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }
  }
}
