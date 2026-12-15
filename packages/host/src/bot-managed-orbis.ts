import {
  BotThinkingLevelSchema,
  botRuntimeId,
  type BotThinkingLevel,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
} from "@orbis/protocol";
import type { ToolContentReader, ToolContentStore } from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import type { BotCoreEngine, BotCoreStreamEvent, BotCoreTranscriptMessage } from "./bot-core-engine.js";
import type {
  BotEngineAdapter,
  BotEngineCapabilities,
  BotEngineCapabilityOption,
  BotEngineEvent,
  BotEnginePromptOptions,
  BotManagedSessionCallbacks,
  BotManagedSessionHost,
} from "./bot-engine.js";
import type { BotModelResolver } from "./bot-model-resolver.js";
import {
  ManagedSessionCore,
  managedIdentityDefaults,
  type ManagedSessionTurnDriver,
} from "./managed-session-core.js";
import { replayedBotUserText } from "./bot-user-message.js";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
} from "./session-profile.js";

const NO_MODEL_REPLY =
  "电脑端当前尚未配置可用的模型供应商凭据。请在电脑端 Orbis Host 的「供应商」页面启用任意模型供应商（如 Pi、Claude、Codex、DeepSeek、OpenCode 或 Kimi），即可直接对话调度；顶部工作台的零 Token 旁路跟踪与审批功能当前仍可正常使用。";

export interface BotManagedOrbisSessionOptions {
  readonly botId: string;
  readonly botHome: string;
  readonly engine: BotCoreEngine;
  readonly modelResolver: BotModelResolver;
  readonly getPreferredModelId?: (() => string | null | undefined) | undefined;
  readonly onConfigureModel?: ((modelId: string | null) => Promise<void>) | undefined;
  readonly onConfigureThinking?: ((thinkingLevel: BotThinkingLevel) => Promise<boolean>) | undefined;
}

/**
 * ADR-0115 Phase 4: Unified built-in `"orbis"` Bot engine hosted on `ManagedSessionCore`.
 * Upgrades in-process `BotCoreEngine` to parity with external engines: wire segmentation,
 * `contextUsage`, compaction `execution.activity`, `ToolContentStore` full tool reads,
 * `readSessionEntry`, `followUp`/`steer` queuing, and `SessionProfile` policy gating.
 */
export class BotManagedOrbisSession implements BotEngineAdapter, BotManagedSessionHost {
  readonly kind = "orbis" as const;
  readonly managedSession: BotManagedSessionHost = this;
  readonly engine: BotCoreEngine;

  readonly #options: BotManagedOrbisSessionOptions;
  readonly #publicRuntimeId: string;
  readonly #core: ManagedSessionCore;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();

  #host: BotManagedSessionCallbacks | null = null;
  #activeDriver: ManagedSessionTurnDriver | null = null;
  #unsubscribeEngine: (() => void) | null = null;
  #cachedModels: BotEngineCapabilityOption[] | undefined;
  #explicitModelOverride: string | null | undefined;
  #lastUnavailableReason: string | undefined;
  #closed = false;

  get toolContents(): ToolContentReader {
    return this.#core.toolContents;
  }

  constructor(options: BotManagedOrbisSessionOptions) {
    this.#options = options;
    this.engine = options.engine;
    this.#publicRuntimeId = botRuntimeId(options.botId);

    this.#core = new ManagedSessionCore({
      botId: options.botId,
      publicRuntimeId: this.#publicRuntimeId,
      agentKind: "pi",
      profile: () => this.#buildProfile(),
      transcript: {
        read: () => this.readPersistedTranscript(),
      },
      buildMetadata: ({ status, sessionLeafId, contextUsage }) =>
        this.#buildMetadata(status, sessionLeafId, contextUsage),
      buildSlashCommands: () => this.#buildSlashCommands(),
      executeTurn: (request, driver) => this.#executeTurn(request, driver),
      abortTurn: () => this.engine.abort(),
      handleCustomCommand: (commandId, command) => this.#handleCustomCommand(commandId, command),
    });
  }

  #ensureEngineSubscription(): void {
    if (!this.#unsubscribeEngine && !this.#closed) {
      this.#unsubscribeEngine = this.engine.subscribe((event) => this.#handleCoreEvent(event));
    }
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#core.setToolContentStore(store, hostId);
  }

  attachHost(callbacks: BotManagedSessionCallbacks): void {
    this.#host = callbacks;
    this.#ensureEngineSubscription();
    this.#core.attachHost(callbacks);
    void this.getCapabilities().then(() => {
      if (!this.#closed) {
        this.#core.publishMetadata();
        this.#core.emitCapabilities();
      }
    }).catch(() => undefined);
  }

  async hydrate(): Promise<void> {
    await this.#core.hydrate();
  }

  detachHost(): void {
    this.#host = null;
    this.#unsubscribeEngine?.();
    this.#unsubscribeEngine = null;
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
    return this.#core.isRunning() || this.engine.isRunning();
  }

  hasPendingInteractions(): boolean {
    return this.#core.hasPendingInteractions();
  }

  getEngineSessionId(): string | null {
    return this.engine.getSessionId();
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    const [candidates, probed] = await Promise.all([
      this.#options.modelResolver.listCandidates(),
      this.engine.probeModel(),
    ]);
    this.#cachedModels =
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
    this.#lastUnavailableReason = probed.ready ? undefined : probed.reason;
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const state = this.engine.getModelState();
    const modelInfo = this.engine.getActiveModelInfo();
    const preferred = this.#options.getPreferredModelId
      ? this.#options.getPreferredModelId()?.trim() || null
      : this.#explicitModelOverride ?? null;
    const thinkingLevels: BotEngineCapabilityOption[] = state.supportedThinkingLevels.map((value) => ({
      value,
      label: value,
    }));
    return {
      ...(this.#cachedModels !== undefined ? { models: this.#cachedModels } : {}),
      thinkingLevels,
      currentModel: preferred ?? "auto",
      currentModelInfo: modelInfo,
      currentThinking: state.thinkingLevel,
      modelLabel: state.modelLabel,
      ready: state.modelReady,
      ...(!state.modelReady && this.#lastUnavailableReason ? { unavailableReason: this.#lastUnavailableReason } : {}),
    };
  }

  async readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    const messages = await this.engine.readPersistedTranscript();
    return messages.map(message => message.role === "user"
      ? { ...message, text: replayedBotUserText(message.text, this.#options.botHome) }
      : message);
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
      throw new Error(outcome.errorMessage || "orbis_engine_error");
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
    void this.getCapabilities()
      .catch(() => undefined)
      .finally(() => {
        if (!this.#closed) {
          this.#core.publishMetadata();
          this.#core.announce();
        }
      });
  }

  async stop(): Promise<void> {
    await this.#core.stop();
  }

  async abort(): Promise<void> {
    await this.stop();
  }

  async setModel(modelValue: string): Promise<void> {
    const trimmed = modelValue.trim();
    const next = !trimmed || trimmed === "auto" || trimmed === "__auto__" ? null : trimmed;
    this.#explicitModelOverride = next;
    if (this.#options.onConfigureModel) {
      await this.#options.onConfigureModel(next);
    }
    const probed = await this.engine.probeModel(next);
    this.#lastUnavailableReason = probed.ready ? undefined : probed.reason;
    this.#emitAdapter({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
    this.#core.publishMetadata();
    this.#core.emitCapabilities();
  }

  async setThinkingLevel(level: string): Promise<void> {
    const parsed = BotThinkingLevelSchema.safeParse(level.trim());
    if (!parsed.success) {
      throw new Error(`invalid_thinking_level: ${level}`);
    }
    if (this.#options.onConfigureThinking) {
      const ok = await this.#options.onConfigureThinking(parsed.data);
      if (!ok) throw new Error(`invalid_thinking_level: ${level}`);
    } else {
      await this.engine.setThinkingLevel(parsed.data);
    }
    this.#emitAdapter({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
    this.#core.publishMetadata();
    this.#core.emitCapabilities();
  }

  async resetSession(): Promise<void> {
    await this.#core.reset();
    await this.engine.resetSession();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribeEngine?.();
    this.#unsubscribeEngine = null;
    this.#listeners.clear();
    await this.engine.close();
    await this.#core.close();
  }

  #buildProfile(): SessionProfile {
    return {
      role: "bot_foreman",
      publicRuntimeId: this.#publicRuntimeId,
      features: BOT_FOREMAN_SESSION_FEATURES,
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
    const model = caps.currentModelInfo ?? null;
    const thinkingLevel = caps.currentThinking?.trim() || undefined;
    const selectedModel = caps.currentModel ?? "auto";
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
      ...(model
        ? {
            model,
            ...(thinkingLevel ? { thinkingLevel } : {}),
            modelSelection: {
              model: selectedModel,
              ...(thinkingLevel ? { thinking: thinkingLevel } : {}),
            },
          }
        : {}),
      ...(contextUsage ? { contextUsage } : {}),
      currentTurnConfigurationSupported: false,
      steerSupported: true,
      botRole: "foreman",
    };
  }

  #buildSlashCommands(): RuntimeSlashCommand[] {
    const caps = this.getCachedCapabilities();
    const commands: RuntimeSlashCommand[] = [];
    const modelOptions = (caps.models ?? [])
      .filter((o) => o.value.length > 0 && o.label.length > 0)
      .slice(0, 64)
      .map((o) => ({
        value: o.value,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
      }));
    if (modelOptions.length > 0) {
      commands.push({
        name: "model",
        description: "切换 Bot 所用模型",
        source: "builtin",
        argument: { kind: "select", required: true, options: modelOptions },
      });
    }
    const thinkingOptions = (caps.thinkingLevels ?? [])
      .filter((o) => o.value.length > 0 && o.label.length > 0)
      .map((o) => ({
        value: o.value,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
      }));
    if (thinkingOptions.length > 1) {
      commands.push({
        name: "thinking",
        description: "切换 Bot 推理深度",
        source: "builtin",
        argument: { kind: "select", required: true, options: thinkingOptions },
      });
    }
    return commands;
  }

  #handleCustomCommand(commandId: string, command: RuntimeCommand): CommandDispatch | undefined {
    if (command.type !== "slash.execute") return undefined;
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
      void this.setThinkingLevel(arg)
        .then(() => this.#core.emitCommandResult(commandId, "success"))
        .catch(() => this.#core.emitCommandResult(commandId, "failure", "invalid_thinking_level"));
      return "handled";
    }
    return undefined;
  }

  #handleCoreEvent(event: BotCoreStreamEvent): void {
    this.#emitAdapter(event);
    if (event.type === "context_usage") {
      this.#core.setContextUsage({ tokens: event.tokens, contextWindow: event.contextWindow });
      return;
    }
    if (event.type === "compaction_status") {
      this.#core.setActivity({ compaction: { phase: event.phase } });
      return;
    }
    const driver = this.#activeDriver;
    if (!driver) return;
    if (event.type === "text_delta" && event.delta) driver.appendText(event.delta);
    else if (event.type === "thinking_delta" && event.delta) driver.appendThinking(event.delta);
    else if (event.type === "tool_start") driver.beginTool(event.toolCallId, event.toolName, event.args);
    else if (event.type === "tool_end") driver.finishTool(event.toolCallId, event.toolName, event.resultText, event.isError);
    else if (event.type === "turn_boundary") driver.turnBoundary(event.endedAt);
  }

  async #executeTurn(
    request: ManagedSessionPromptRequest,
    driver: ManagedSessionTurnDriver,
  ): Promise<ManagedSessionTurnOutcome> {
    this.#ensureEngineSubscription();
    const prevSessionId = this.engine.getSessionId();
    const prevLevelsKey = this.engine.getModelState().supportedThinkingLevels.join(",");
    const prevModelLabel = this.engine.getModelState().modelLabel;

    this.#activeDriver = driver;
    try {
      const result = await this.engine.prompt(
        request.promptText,
        request.images && request.images.length > 0 ? [...request.images] : undefined,
      );

      const nextSessionId = this.engine.getSessionId();
      if (nextSessionId && nextSessionId !== prevSessionId) {
        this.#emitAdapter({ type: "session_bound", engineSessionId: nextSessionId });
      }
      const nextState = this.engine.getModelState();
      if (
        nextState.supportedThinkingLevels.join(",") !== prevLevelsKey ||
        nextState.modelLabel !== prevModelLabel
      ) {
        this.#emitAdapter({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
        this.#core.emitCapabilities();
      }

      if (result.outcome === "aborted") {
        return { ok: false, outcome: "aborted", text: result.text };
      }
      if (!result.ok) {
        this.#lastUnavailableReason = result.errorMessage;
        if (result.errorMessage === "no_configured_model_credentials" && !request.silentUserBubble) {
          driver.appendText(NO_MODEL_REPLY);
          return { ok: true, outcome: "completed", text: NO_MODEL_REPLY };
        }
        return {
          ok: false,
          outcome: "error",
          text: result.text,
          errorMessage: result.errorMessage ?? "orbis_engine_error",
        };
      }
      return { ok: true, outcome: "completed", text: result.text };
    } finally {
      if (this.#activeDriver === driver) this.#activeDriver = null;
    }
  }
}
