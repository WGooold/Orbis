import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  botRuntimeId,
  type ChatMessage,
  type InteractionResponse,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type SessionConfigurationCatalog,
} from "@orbis/protocol";
import type { ToolContentReader, ToolContentStore } from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import { agentInvocation, stopAgentProcess, type AgentCommand } from "./agent-command.js";
import { PI_STARTUP_ENV, PI_WORKSPACE_APPROVAL_ARGS } from "./agent-startup.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BotEngineTranscriptStore,
  type BotEngineAdapter,
  type BotEngineCapabilities,
  type BotEngineCapabilityOption,
  type BotEngineEvent,
  type BotEnginePromptOptions,
  type BotManagedSessionCallbacks,
  type BotManagedSessionHost,
} from "./bot-engine.js";
import { renderBotPiExtensionScript } from "./bot-pi-extension.js";
import {
  ManagedSessionCore,
  managedIdentityDefaults,
  type ManagedSessionTurnDriver,
} from "./managed-session-core.js";
import { piSessionConfiguration } from "./session-configuration-probe.js";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
} from "./session-profile.js";
import { resolvePiCommand } from "./spawner.js";

const PI_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/;
const ALL_PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const COMPACT_RPC_TIMEOUT_MS = 120_000;
const ABORT_FALLBACK_KILL_MS = 5_000;
const CLOSE_GRACE_MS = 2_000;
const MAX_STDERR_TAIL_CHARS = 4096;

interface PiModelRecord {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
}

interface PendingRpc {
  command: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActivePiTurn {
  readonly driver: ManagedSessionTurnDriver;
  aborted: boolean;
  assistantText: string;
  lastSnapshotText: string;
  lastSnapshotThinking: string;
  pendingBoundaryAt?: number | undefined;
  lastErrorMessage?: string | undefined;
  settled: boolean;
  resolve: (outcome: ManagedSessionTurnOutcome) => void;
}

export interface BotManagedPiSessionOptions {
  readonly botId: string;
  readonly botHome: string;
  readonly stateDir: string;
  readonly mcpToken: string;
  readonly resolveCwd: () => string;
  readonly initialSessionId?: string | null | undefined;
  readonly initialModel?: string | null | undefined;
  readonly initialThinking?: string | null | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly resolveCli?: (() => Promise<AgentCommand>) | undefined;
  readonly spawnProcess?: ((command: string, args: string[], options: SpawnOptions) => ChildProcess) | undefined;
  readonly probeCatalog?: ((cli: AgentCommand, cwd: string, env: NodeJS.ProcessEnv) => Promise<SessionConfigurationCatalog>) | undefined;
  readonly onSessionBound?: ((nativeSessionId: string) => void) | undefined;
  readonly onPreferencesChanged?: ((prefs: {
    model?: string | undefined;
    thinking?: string | undefined;
  }) => void) | undefined;
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): JsonObject {
  return isPlainObject(value) ? value : {};
}

function isValidPiSessionId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && PI_SESSION_ID_RE.test(value);
}

function splitModelKey(modelKey: string): { provider: string; modelId: string } | null {
  const idx = modelKey.indexOf("/");
  if (idx <= 0 || idx >= modelKey.length - 1) return null;
  return { provider: modelKey.slice(0, idx), modelId: modelKey.slice(idx + 1) };
}

function extractToolResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result.trim() || undefined;
  if (!isPlainObject(result)) return undefined;
  if (Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const block of result.content) {
      if (isPlainObject(block) && typeof block.text === "string") parts.push(block.text);
    }
    const joined = parts.join("\n").trim();
    if (joined) return joined;
  }
  if (typeof result.text === "string" && result.text.trim()) return result.text.trim();
  try {
    return JSON.stringify(result);
  } catch {
    return undefined;
  }
}

function extractAssistantTextAndThinking(message: unknown): { text: string; thinking: string } {
  const msg = asRecord(message);
  const content = msg.content;
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };
  let text = "";
  let thinking = "";
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    else if (block.type === "thinking" && typeof block.thinking === "string") thinking += block.thinking;
  }
  return { text, thinking };
}

async function writeFileAtomic(filePath: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, content, { encoding: "utf8", mode });
  try {
    await rename(tempPath, filePath);
    await chmod(filePath, mode).catch(() => undefined);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * ADR-0115 Phase 4: Unified headless Pi Bot session powered by `ManagedSessionCore`.
 * Delivers wire segmentation, contextUsage, compaction/retry execution.activity,
 * ToolContentStore full tool reads, native in-flight steer, /compact, extension UI
 * interactions, SessionProfile policy filtering, and 0-Token standby over `pi --mode rpc`.
 */
export class BotManagedPiSession implements BotEngineAdapter, BotManagedSessionHost {
  readonly kind = "pi" as const;
  readonly managedSession: BotManagedSessionHost = this;

  readonly #options: BotManagedPiSessionOptions;
  readonly #publicRuntimeId: string;
  readonly #transcript: BotEngineTranscriptStore;
  readonly #core: ManagedSessionCore;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();
  readonly #pendingRpc = new Map<string, PendingRpc>();

  #host: BotManagedSessionCallbacks | null = null;
  #child: ChildProcess | null = null;
  #childCommand = "";
  #started = false;
  #startPromise: Promise<void> | null = null;
  #stdoutBuffer = "";
  #stdoutDecoder = new StringDecoder("utf8");
  #stderrTail = "";
  #sessionEpoch = 0;

  #engineSessionId: string | null;
  #preferredModel: string | null;
  #preferredThinking: string | null;
  #liveModels: PiModelRecord[] = [];
  #currentModelRecord: PiModelRecord | null = null;
  #currentThinking: string | null = null;
  #activeTurn: ActivePiTurn | null = null;
  #abortTimer: ReturnType<typeof setTimeout> | null = null;
  #probedCatalog = false;
  #closed = false;

  get toolContents(): ToolContentReader {
    return this.#core.toolContents;
  }

  constructor(options: BotManagedPiSessionOptions) {
    this.#options = options;
    this.#publicRuntimeId = botRuntimeId(options.botId);
    this.#transcript = new BotEngineTranscriptStore(options.botHome, "pi");
    this.#engineSessionId = options.initialSessionId?.trim() || null;
    this.#preferredModel = options.initialModel?.trim() || null;
    this.#preferredThinking = options.initialThinking?.trim() || null;
    this.#currentThinking = this.#preferredThinking;

    this.#core = new ManagedSessionCore({
      botId: options.botId,
      publicRuntimeId: this.#publicRuntimeId,
      agentKind: "pi",
      profile: () => this.#buildProfile(),
      transcript: this.#transcript,
      buildMetadata: ({ status, sessionLeafId, contextUsage }) => this.#buildMetadata(status, sessionLeafId, contextUsage),
      buildSlashCommands: () => this.#buildSlashCommands(),
      executeTurn: (request, driver) => this.#executeTurn(request, driver),
      abortTurn: () => this.#abortCurrentTurn(),
      steerInFlight: (request) => this.#steerInFlight(request),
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
    if (!this.#probedCatalog && this.#liveModels.length === 0) {
      await this.#probeCatalog().catch(() => undefined);
    }
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const currentModelKey = this.#currentModelRecord
      ? `${this.#currentModelRecord.provider}/${this.#currentModelRecord.id}`
      : this.#preferredModel;
    const currentModelInfo = this.#currentModelRecord
      ? {
          provider: this.#currentModelRecord.provider,
          id: this.#currentModelRecord.id,
          ...(this.#currentModelRecord.name ? { name: this.#currentModelRecord.name } : {}),
        }
      : currentModelKey
        ? (() => {
            const parts = splitModelKey(currentModelKey);
            return parts
              ? { provider: parts.provider, id: parts.modelId, name: parts.modelId }
              : { provider: "pi", id: currentModelKey, name: currentModelKey };
          })()
        : null;
    const models: BotEngineCapabilityOption[] = this.#liveModels.map((m) => ({
      value: `${m.provider}/${m.id}`,
      label: m.name || m.id,
      description: m.provider,
    }));
    const thinkingLevels: BotEngineCapabilityOption[] = ALL_PI_THINKING_LEVELS.map((l) => ({
      value: l,
      label: l,
    }));
    return {
      models,
      thinkingLevels,
      currentModel: currentModelKey ?? null,
      currentModelInfo,
      currentThinking: this.#currentThinking ?? this.#preferredThinking ?? null,
      modelLabel: currentModelInfo?.name ?? currentModelKey ?? null,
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
      throw new Error(outcome.errorMessage || "pi_prompt_failed");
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
    const next = !trimmed || trimmed === "auto" || trimmed === "__auto__" ? null : trimmed;
    this.#preferredModel = next;
    this.#options.onPreferencesChanged?.({ model: next ?? undefined });
    if (this.#isAlive() && this.#started && next) {
      const parsed = splitModelKey(next);
      if (parsed) {
        const res = await this.#sendRpc({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId }).catch(() => null);
        if (isPlainObject(res) && typeof res.provider === "string" && typeof res.id === "string") {
          this.#currentModelRecord = res as unknown as PiModelRecord;
        }
      }
    }
    this.#core.publishMetadata();
    this.#core.emitCapabilities();
  }

  async setThinkingLevel(level: string): Promise<void> {
    const trimmed = level.trim();
    const next = !trimmed || trimmed === "auto" || trimmed === "default" ? null : trimmed;
    this.#preferredThinking = next;
    this.#currentThinking = next;
    this.#options.onPreferencesChanged?.({ thinking: next ?? undefined });
    if (this.#isAlive() && this.#started && next) {
      await this.#sendRpc({ type: "set_thinking_level", level: next }).catch(() => undefined);
    }
    this.#core.publishMetadata();
  }

  async resetSession(): Promise<void> {
    this.#sessionEpoch += 1;
    await this.#terminateChild();
    this.#engineSessionId = null;
    this.#currentModelRecord = null;
    this.#started = false;
    await this.#core.reset();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#sessionEpoch += 1;
    this.#listeners.clear();
    await this.#terminateChild();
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
        description: "切换 Pi 模型",
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: caps.models.map((m) => ({
            value: m.value,
            label: m.label,
            ...(m.description ? { description: m.description } : {}),
          })),
        },
      });
    } else {
      commands.push({
        name: "model",
        description: "切换 Pi 模型",
        source: "builtin",
        argument: { kind: "text", required: true, hint: "<provider/model>" },
      });
    }
    commands.push({
      name: "thinking",
      description: "切换 Pi 推理深度",
      source: "builtin",
      argument: {
        kind: "select",
        required: true,
        options: ALL_PI_THINKING_LEVELS.map((l) => ({ value: l, label: l })),
      },
    });
    commands.push({
      name: "compact",
      description: "压缩当前 Pi 会话上下文",
      source: "builtin",
    });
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
      if (!arg) {
        this.#core.emitCommandResult(commandId, "failure", "invalid_thinking_level");
        return "handled";
      }
      void this.setThinkingLevel(arg)
        .then(() => this.#core.emitCommandResult(commandId, "success"))
        .catch(() => this.#core.emitCommandResult(commandId, "failure", "invalid_thinking_level"));
      return "handled";
    }
    if (command.name === "compact") {
      if (!this.#isAlive() || !this.#started) {
        this.#core.emitCommandResult(commandId, "failure", "session_not_started");
        return "handled";
      }
      this.#core.setActivity({ compaction: { phase: "running" } });
      void this.#sendRpc({ type: "compact" }, COMPACT_RPC_TIMEOUT_MS)
        .then(() => {
          this.#core.setActivity({ compaction: { phase: "idle" } });
          this.#core.emitCommandResult(commandId, "success");
        })
        .catch(() => {
          this.#core.setActivity({ compaction: { phase: "failed" } });
          this.#core.emitCommandResult(commandId, "failure", "compact_failed");
        });
      return "handled";
    }
    return undefined;
  }

  async #probeCatalog(): Promise<void> {
    this.#probedCatalog = true;
    const baseEnv = this.#options.env ?? process.env;
    const cli = this.#options.resolveCli ? await this.#options.resolveCli() : await resolvePiCommand(baseEnv);
    const catalog = this.#options.probeCatalog
      ? await this.#options.probeCatalog(cli, this.#options.resolveCwd(), baseEnv)
      : await piSessionConfiguration(cli, this.#options.resolveCwd(), baseEnv);
    if (catalog.models.length > 0) {
      this.#liveModels = catalog.models
        .map((m): PiModelRecord | null => {
          const split = splitModelKey(m.value);
          return split ? { provider: split.provider, id: split.modelId, name: m.label } : null;
        })
        .filter((m): m is PiModelRecord => m !== null);
    }
  }

  #isAlive(): boolean {
    return this.#child !== null && this.#child.exitCode === null && !this.#child.killed;
  }

  #buildSpawnEnv(): NodeJS.ProcessEnv {
    return {
      ...(this.#options.env ?? process.env),
      ...PI_STARTUP_ENV,
      ORBIS_BOT_FOREMAN: "1",
      ORBIS_LOOPBACK_FILE: join(this.#options.stateDir, "loopback.json"),
    };
  }

  async #ensureStarted(): Promise<void> {
    if (this.#closed) throw new Error("Pi bot session is closed");
    if (this.#isAlive() && this.#started) return;
    if (this.#startPromise) {
      await this.#startPromise;
      return;
    }
    const task = this.#startProcess();
    this.#startPromise = task;
    try {
      await task;
    } finally {
      if (this.#startPromise === task) this.#startPromise = null;
    }
  }

  async #startProcess(): Promise<void> {
    const epoch = this.#sessionEpoch;
    const extPath = join(this.#options.botHome, "bin", "orbis-bot-pi-ext.mjs");
    const piSessionsDir = join(this.#options.botHome, "engine-sessions", "pi");
    const scriptContent = renderBotPiExtensionScript({
      botId: this.#options.botId,
      mcpToken: this.#options.mcpToken,
      stateDir: this.#options.stateDir,
    });
    await writeFileAtomic(extPath, scriptContent, 0o600);
    await mkdir(piSessionsDir, { recursive: true, mode: 0o700 });
    if (this.#closed || this.#sessionEpoch !== epoch) throw new Error("Pi startup cancelled");

    const baseEnv = this.#options.env ?? process.env;
    const cli = this.#options.resolveCli ? await this.#options.resolveCli() : await resolvePiCommand(baseEnv);
    if (this.#closed || this.#sessionEpoch !== epoch) throw new Error("Pi startup cancelled");

    const spawnEnv = this.#buildSpawnEnv();
    const piArgs: string[] = [
      "--mode",
      "rpc",
      "--session-dir",
      piSessionsDir,
      ...PI_WORKSPACE_APPROVAL_ARGS,
      "-e",
      extPath,
    ];
    if (this.#engineSessionId && isValidPiSessionId(this.#engineSessionId)) {
      piArgs.push("--session-id", this.#engineSessionId);
    }
    if (this.#preferredModel) piArgs.push("--model", this.#preferredModel);
    if (this.#preferredThinking) piArgs.push("--thinking", this.#preferredThinking);

    const invocation = agentInvocation(cli, piArgs, spawnEnv);
    const child = (this.#options.spawnProcess ?? spawn)(invocation.command, invocation.args, {
      cwd: this.#options.resolveCwd(),
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.#child = child;
    this.#childCommand = cli.command;
    this.#stdoutBuffer = "";
    this.#stdoutDecoder = new StringDecoder("utf8");
    this.#stderrTail = "";
    this.#attachChildListeners(child);

    try {
      const [stateRes, modelsRes] = await Promise.all([
        this.#sendRpc({ type: "get_state" }),
        this.#sendRpc({ type: "get_available_models" }).catch(() => null),
      ]);
      if (this.#closed || this.#sessionEpoch !== epoch || this.#child !== child) {
        throw new Error("Pi closed during handshake");
      }
      const state = asRecord(stateRes);
      if (isPlainObject(state.model) && typeof state.model.provider === "string" && typeof state.model.id === "string") {
        this.#currentModelRecord = state.model as unknown as PiModelRecord;
      }
      if (typeof state.thinkingLevel === "string" && state.thinkingLevel.trim()) {
        this.#currentThinking = state.thinkingLevel.trim();
      }
      if (typeof state.sessionId === "string" && state.sessionId.trim()) {
        const sid = state.sessionId.trim();
        if (this.#engineSessionId !== sid) {
          this.#engineSessionId = sid;
          this.#options.onSessionBound?.(sid);
          this.#emitAdapter({ type: "session_bound", engineSessionId: sid });
        }
      }
      const rawModels = Array.isArray(asRecord(modelsRes).models) ? (asRecord(modelsRes).models as unknown[]) : [];
      const parsedModels: PiModelRecord[] = [];
      for (const m of rawModels) {
        if (isPlainObject(m) && typeof m.provider === "string" && typeof m.id === "string") {
          parsedModels.push(m as unknown as PiModelRecord);
        }
      }
      if (parsedModels.length > 0) this.#liveModels = parsedModels;
      this.#started = true;
      this.#core.publishMetadata();
      this.#core.emitCapabilities();
    } catch (error) {
      await this.#terminateChild();
      throw error;
    }
  }

  #attachChildListeners(child: ChildProcess): void {
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.#child !== child) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.#stderrTail = (this.#stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.#child !== child) return;
      const text = typeof chunk === "string" ? chunk : this.#stdoutDecoder.write(chunk);
      this.#stdoutBuffer += text;
      this.#drainStdout(false);
    });
    child.stdout?.on("end", () => {
      if (this.#child !== child) return;
      const tail = this.#stdoutDecoder.end();
      if (tail) this.#stdoutBuffer += tail;
      this.#drainStdout(true);
    });
    child.on("error", (err: Error) => this.#onChildExit(child, `Pi process error: ${err.message}`));
    child.on("close", (code, signal) => {
      if (this.#child !== child) return;
      const tail = this.#stdoutDecoder.end();
      if (tail) this.#stdoutBuffer += tail;
      this.#drainStdout(true);
      const suffix = this.#stderrTail.trim().slice(-240);
      this.#onChildExit(child, `Pi process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix ? `: ${suffix}` : ""}`);
    });
  }

  #drainStdout(flush: boolean): void {
    while (true) {
      const nl = this.#stdoutBuffer.indexOf("\n");
      if (nl < 0) break;
      let line = this.#stdoutBuffer.slice(0, nl);
      this.#stdoutBuffer = this.#stdoutBuffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.#handleLine(line);
    }
    if (flush && this.#stdoutBuffer.length > 0) {
      let tail = this.#stdoutBuffer;
      this.#stdoutBuffer = "";
      if (tail.endsWith("\r")) tail = tail.slice(0, -1);
      this.#handleLine(tail);
    }
  }

  #onChildExit(child: ChildProcess, reason: string): void {
    if (this.#child !== child) return;
    this.#child = null;
    this.#started = false;
    this.#cleanupChildState(reason);
  }

  #cleanupChildState(reason: string): void {
    this.#clearAbortTimer();
    for (const [id, rpc] of this.#pendingRpc) {
      clearTimeout(rpc.timer);
      this.#pendingRpc.delete(id);
      rpc.reject(new Error(reason));
    }
    this.#core.clearInteractions("disconnected");
    if (this.#activeTurn && !this.#activeTurn.settled) {
      const turn = this.#activeTurn;
      this.#activeTurn = null;
      turn.settled = true;
      turn.resolve(
        turn.aborted
          ? { ok: false, outcome: "aborted", text: turn.assistantText }
          : { ok: false, outcome: "error", text: turn.assistantText, errorMessage: reason },
      );
    }
  }

  #writeJsonLine(payload: JsonObject): void {
    const stdin = this.#child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error("Pi RPC stdin stream is closed");
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #sendRpc(command: JsonObject, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<unknown> {
    if (!this.#isAlive()) return Promise.reject(new Error("Pi RPC process is not running"));
    const id = `rpc-${randomUUID()}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRpc.delete(id);
        reject(new Error(`Pi RPC timed out (${String(command.type ?? "unknown")})`));
      }, timeoutMs);
      timer.unref?.();
      this.#pendingRpc.set(id, { command: String(command.type ?? ""), resolve, reject, timer });
      try {
        this.#writeJsonLine({ id, ...command });
      } catch (error) {
        clearTimeout(timer);
        this.#pendingRpc.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #updateUsageFromMessage(message: unknown): void {
    const msg = asRecord(message);
    const usage = asRecord(msg.usage);
    const total =
      typeof usage.totalTokens === "number" && usage.totalTokens > 0
        ? usage.totalTokens
        : (typeof usage.input === "number" ? usage.input : 0) +
          (typeof usage.cacheRead === "number" ? usage.cacheRead : 0) +
          (typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0);
    if (total <= 0) return;
    const contextWindow =
      (typeof this.#currentModelRecord?.contextWindow === "number" && this.#currentModelRecord.contextWindow > 0
        ? this.#currentModelRecord.contextWindow
        : undefined) ??
      this.#liveModels.find(
        (m) =>
          this.#currentModelRecord &&
          m.provider === this.#currentModelRecord.provider &&
          m.id === this.#currentModelRecord.id &&
          typeof m.contextWindow === "number" &&
          m.contextWindow > 0,
      )?.contextWindow ??
      200_000;
    this.#core.setContextUsage({ tokens: total, contextWindow });
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    const type = typeof parsed.type === "string" ? parsed.type : "";
    if (!type) return;

    if (type === "response") {
      const id = typeof parsed.id === "string" ? parsed.id : "";
      const pending = id ? this.#pendingRpc.get(id) : undefined;
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pendingRpc.delete(id);
      if (parsed.success === true) pending.resolve(parsed.data);
      else pending.reject(new Error(typeof parsed.error === "string" ? parsed.error : `Pi RPC ${pending.command} failed`));
      return;
    }

    if (type === "extension_ui_request") {
      this.#handleExtensionUiRequest(parsed);
      return;
    }

    if (type === "thinking_level_changed") {
      const level = typeof parsed.level === "string" ? parsed.level.trim() : "";
      if (level) {
        this.#currentThinking = level;
        this.#preferredThinking = level;
        this.#core.publishMetadata();
      }
      return;
    }

    if (type === "auto_compaction_start") {
      this.#core.setActivity({ compaction: { phase: "running" } });
      return;
    }
    if (type === "auto_compaction_end") {
      this.#core.setActivity({ compaction: { phase: parsed.aborted ? "failed" : "idle" } });
      return;
    }
    if (type === "auto_retry_start") {
      const attempt =
        typeof parsed.attempt === "number" && Number.isFinite(parsed.attempt) && parsed.attempt >= 0
          ? Math.floor(parsed.attempt)
          : 1;
      const maxAttempts =
        typeof parsed.maxAttempts === "number" && Number.isFinite(parsed.maxAttempts) && parsed.maxAttempts > 0
          ? Math.floor(parsed.maxAttempts)
          : undefined;
      const errMsg = typeof parsed.errorMessage === "string" ? parsed.errorMessage.trim() : "";
      const detailParts = [
        ...(maxAttempts !== undefined ? [`${attempt}/${maxAttempts}`] : []),
        ...(errMsg ? [errMsg] : []),
      ];
      const detail = detailParts.join(": ").slice(0, 300);
      this.#core.setActivity({
        retry: {
          phase: "running",
          attempt,
          ...(detail ? { detail } : {}),
        },
      });
      return;
    }
    if (type === "auto_retry_end") {
      this.#core.setActivity({ retry: { phase: parsed.success === false ? "failed" : "idle" } });
      if (parsed.success === false && this.#activeTurn) {
        const err = typeof parsed.finalError === "string" && parsed.finalError.trim() ? parsed.finalError.trim() : "Pi auto-retry failed";
        this.#activeTurn.lastErrorMessage = err;
      }
      return;
    }

    const turn = this.#activeTurn;
    if (!turn || turn.settled) return;

    if (type === "message_update") {
      const ev = asRecord(parsed.assistantMessageEvent);
      const subType = typeof ev.type === "string" ? ev.type : "";
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      if (subType === "text_delta" && delta) {
        this.#flushPendingTurnBoundary(turn);
        turn.assistantText += delta;
        turn.lastSnapshotText += delta;
        turn.driver.appendText(delta);
      } else if (subType === "thinking_delta" && delta) {
        this.#flushPendingTurnBoundary(turn);
        turn.lastSnapshotThinking += delta;
        turn.driver.appendThinking(delta);
      }
      return;
    }

    if (type === "message_end") {
      const msg = asRecord(parsed.message);
      if (msg.role === "assistant" && turn.pendingBoundaryAt !== undefined) {
        this.#flushPendingTurnBoundary(turn);
      }
      this.#applyAssistantSnapshot(turn, parsed.message);
      this.#updateUsageFromMessage(parsed.message);
      return;
    }

    if (type === "tool_execution_start") {
      this.#flushPendingTurnBoundary(turn);
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName : "tool";
      const toolCallId = typeof parsed.toolCallId === "string" && parsed.toolCallId ? parsed.toolCallId : `pi-tool-${randomUUID()}`;
      const args = isPlainObject(parsed.args) ? parsed.args : undefined;
      turn.driver.beginTool(toolCallId, toolName, args);
      return;
    }

    if (type === "tool_execution_end") {
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName : "tool";
      const toolCallId = typeof parsed.toolCallId === "string" ? parsed.toolCallId : "";
      const resultText = extractToolResultText(parsed.result);
      if (toolCallId) {
        turn.driver.finishTool(toolCallId, toolName, resultText, Boolean(parsed.isError));
      }
      return;
    }

    if (type === "turn_end") {
      this.#applyAssistantSnapshot(turn, parsed.message);
      this.#updateUsageFromMessage(parsed.message);
      // Defer emitting turn_boundary and clearing snapshot state until a subsequent sub-turn
      // actually starts producing output, so a trailing agent_end(messages) never duplicates text.
      if (turn.pendingBoundaryAt !== undefined) {
        this.#flushPendingTurnBoundary(turn);
      }
      turn.pendingBoundaryAt = Date.now();
      return;
    }

    if (type === "agent_end") {
      if (parsed.willRetry === true) {
        turn.lastErrorMessage = undefined;
        return;
      }
      if (parsed.aborted === true) {
        turn.aborted = true;
      }
      this.#applyTrailingMessages(turn, parsed.messages);
      // Wait for agent_settled before concluding the turn (Pi may still run follow-ups or compaction).
      return;
    }

    if (type === "agent_settled") {
      this.#applyTrailingMessages(turn, parsed.messages);
      turn.pendingBoundaryAt = undefined;
      this.#clearAbortTimer();
      this.#core.clearInteractions("cancelled");
      this.#activeTurn = null;
      turn.settled = true;
      const aborted = parsed.aborted === true || turn.aborted;
      if (aborted) {
        turn.resolve({ ok: false, outcome: "aborted", text: turn.assistantText });
      } else if (turn.lastErrorMessage) {
        turn.resolve({ ok: false, outcome: "error", text: turn.assistantText, errorMessage: turn.lastErrorMessage });
      } else {
        turn.resolve({ ok: true, outcome: "completed", text: turn.assistantText });
      }
    }
  }

  #flushPendingTurnBoundary(turn: ActivePiTurn): void {
    if (turn.pendingBoundaryAt === undefined) return;
    const at = turn.pendingBoundaryAt;
    turn.pendingBoundaryAt = undefined;
    turn.driver.turnBoundary(at);
    turn.lastSnapshotText = "";
    turn.lastSnapshotThinking = "";
  }

  #applyTrailingMessages(turn: ActivePiTurn, messages: unknown): void {
    if (!Array.isArray(messages)) return;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (isPlainObject(msg) && msg.role === "assistant") {
        this.#applyAssistantSnapshot(turn, msg);
        this.#updateUsageFromMessage(msg);
        break;
      }
    }
  }

  #applyAssistantSnapshot(turn: ActivePiTurn, message: unknown): void {
    const msg = asRecord(message);
    if (msg.role !== "assistant") return;
    if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
      turn.lastErrorMessage = msg.errorMessage.trim();
    }
    const { text, thinking } = extractAssistantTextAndThinking(msg);
    if (thinking && thinking.length > turn.lastSnapshotThinking.length && thinking.startsWith(turn.lastSnapshotThinking)) {
      const suffix = thinking.slice(turn.lastSnapshotThinking.length);
      turn.lastSnapshotThinking = thinking;
      turn.driver.appendThinking(suffix);
    }
    if (text && text.length > turn.lastSnapshotText.length && text.startsWith(turn.lastSnapshotText)) {
      const suffix = text.slice(turn.lastSnapshotText.length);
      turn.lastSnapshotText = text;
      turn.assistantText += suffix;
      turn.driver.appendText(suffix);
    }
  }

  #handleExtensionUiRequest(frame: JsonObject): void {
    const method = typeof frame.method === "string" ? frame.method : "";
    // Non-blocking UI notifications do not expect a response and must never become blocking cards.
    if (
      method === "notify" ||
      method === "setStatus" ||
      method === "setWidget" ||
      method === "setTitle" ||
      method === "set_editor_text" ||
      method === "setWorkingMessage"
    ) {
      return;
    }

    const requestId = typeof frame.id === "string" && frame.id.trim() ? frame.id.trim() : "";
    if (!requestId) return;
    const title = typeof frame.title === "string" && frame.title.trim() ? frame.title.trim() : "Pi 扩展请求确认";
    const description = typeof frame.message === "string" && frame.message.trim() ? frame.message.trim() : undefined;

    const sendCancel = (): void => {
      if (!this.#isAlive()) return;
      try {
        this.#writeJsonLine({ type: "extension_ui_response", id: requestId, cancelled: true });
      } catch {
        // Ignore closed stdin
      }
    };

    const sendResponse = (response: InteractionResponse): boolean => {
      if (!this.#isAlive()) return false;
      try {
        if (response.kind === "cancel") {
          this.#writeJsonLine({ type: "extension_ui_response", id: requestId, cancelled: true });
        } else if (response.kind === "confirm") {
          this.#writeJsonLine({ type: "extension_ui_response", id: requestId, confirmed: response.value });
        } else if (response.kind === "select" || response.kind === "input") {
          this.#writeJsonLine({ type: "extension_ui_response", id: requestId, value: response.value });
        } else {
          this.#writeJsonLine({ type: "extension_ui_response", id: requestId, cancelled: true });
        }
        return true;
      } catch {
        return false;
      }
    };

    if (method === "select") {
      const rawOpts = Array.isArray(frame.options) ? frame.options : [];
      const options: Array<{ value: string; label: string; description?: string }> = [];
      for (const opt of rawOpts) {
        if (typeof opt === "string" && opt.length > 0) {
          options.push({ value: opt, label: opt });
        } else if (isPlainObject(opt)) {
          const value =
            typeof opt.value === "string" && opt.value.length > 0
              ? opt.value
              : typeof opt.label === "string" && opt.label.length > 0
                ? opt.label
                : "";
          const label =
            typeof opt.label === "string" && opt.label.length > 0 ? opt.label : value;
          const optDesc =
            typeof opt.description === "string" && opt.description.trim()
              ? opt.description.trim()
              : undefined;
          if (value && label) {
            options.push({ value, label, ...(optDesc ? { description: optDesc } : {}) });
          }
        }
      }
      if (options.length === 0) {
        sendCancel();
        return;
      }
      this.#core.addInteraction(
        { requestId, extensionId: "pi", kind: "select", title, ...(description ? { description } : {}), options },
        sendResponse,
      );
      return;
    }

    if (method === "input") {
      this.#core.addInteraction(
        { requestId, extensionId: "pi", kind: "input", title, ...(description ? { description } : {}) },
        sendResponse,
      );
      return;
    }

    if (method === "confirm") {
      this.#core.addInteraction(
        { requestId, extensionId: "pi", kind: "confirm", title, ...(description ? { description } : {}) },
        sendResponse,
      );
      return;
    }

    // Unsupported interactive methods (e.g. `editor`): cancel immediately rather than showing a spurious confirm card.
    sendCancel();
  }

  async #steerInFlight(request: ManagedSessionPromptRequest): Promise<boolean> {
    if (!this.#isAlive() || !this.#started || !this.#activeTurn) return false;
    try {
      await this.#sendRpc({
        type: "steer",
        message: request.promptText,
        ...(request.images && request.images.length > 0
          ? { images: request.images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType })) }
          : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  async #executeTurn(
    request: ManagedSessionPromptRequest,
    driver: ManagedSessionTurnDriver,
  ): Promise<ManagedSessionTurnOutcome> {
    try {
      await this.#ensureStarted();
    } catch (error) {
      return {
        ok: false,
        outcome: "error",
        text: "",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }

    return new Promise<ManagedSessionTurnOutcome>((resolveTurn) => {
      const turn: ActivePiTurn = {
        driver,
        aborted: false,
        assistantText: "",
        lastSnapshotText: "",
        lastSnapshotThinking: "",
        settled: false,
        resolve: resolveTurn,
      };
      this.#activeTurn = turn;
      const rpcCmd: JsonObject = {
        type: "prompt",
        message: request.promptText,
        ...(request.images && request.images.length > 0
          ? { images: request.images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType })) }
          : {}),
      };
      void this.#sendRpc(rpcCmd).catch((error) => {
        if (this.#activeTurn === turn && !turn.settled) {
          this.#activeTurn = null;
          turn.settled = true;
          resolveTurn({
            ok: false,
            outcome: turn.aborted ? "aborted" : "error",
            text: turn.assistantText,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      });
    });
  }

  async #abortCurrentTurn(): Promise<void> {
    const turn = this.#activeTurn;
    if (!turn || turn.settled) return;
    turn.aborted = true;
    this.#core.clearInteractions("cancelled");
    if (this.#isAlive()) {
      void this.#sendRpc({ type: "abort" }, 2_000).catch(() => undefined);
      this.#clearAbortTimer();
      this.#abortTimer = setTimeout(() => {
        if (this.#activeTurn === turn && !turn.settled) {
          void this.#terminateChild();
        }
      }, ABORT_FALLBACK_KILL_MS);
      this.#abortTimer.unref?.();
    }
  }

  #clearAbortTimer(): void {
    if (this.#abortTimer) {
      clearTimeout(this.#abortTimer);
      this.#abortTimer = null;
    }
  }

  async #terminateChild(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    this.#started = false;
    this.#cleanupChildState("Pi process terminated");
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // Ignore
    }
    const killGroup =
      this.#options.spawnProcess === undefined &&
      (process.platform !== "win32" || /\.(?:cmd|bat|ps1)$/iu.test(this.#childCommand));
    await stopAgentProcess(child, this.#options.env ?? process.env, killGroup).catch(() => undefined);
    if (child.exitCode === null) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, CLOSE_GRACE_MS);
        timer.unref?.();
        child.once("close", () => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }
  }
}
