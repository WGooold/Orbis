import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SessionConfigurationCatalog } from "@orbis/protocol";
import { agentInvocation, stopAgentProcess, type AgentCommand } from "./agent-command.js";
import { PI_STARTUP_ENV, PI_WORKSPACE_APPROVAL_ARGS } from "./agent-startup.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BotEngineTranscriptStore,
  type BotEngineAdapter,
  type BotEngineCapabilities,
  type BotEngineCapabilityOption,
  type BotEngineEvent,
  type BotEngineInteractionOption,
  type BotEngineInteractionReply,
  type BotEngineInteractionRequest,
  type BotEnginePromptOptions,
} from "./bot-engine.js";
import { renderBotPiExtensionScript } from "./bot-pi-extension.js";
import { piSessionConfiguration } from "./session-configuration-probe.js";
import { resolvePiCommand } from "./spawner.js";

export interface PiBotEngineAdapterOptions {
  botId: string;
  botHome: string;
  stateDir: string;
  mcpToken: string;
  resolveCwd: () => string;
  initialSessionId?: string | null;
  initialModel?: string | null;
  initialThinking?: string | null;
  env?: NodeJS.ProcessEnv;
  /** Optional test seam to override CLI resolution or child process spawn. */
  resolveCli?: () => Promise<AgentCommand>;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  probeCatalog?: (cli: AgentCommand, cwd: string, env: NodeJS.ProcessEnv) => Promise<SessionConfigurationCatalog>;
}

const PI_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/;
const ALL_PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const MAX_STDOUT_LINE_CHARS = 8 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 4096;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const ABORT_FALLBACK_KILL_MS = 5_000;
const CLOSE_GRACE_MS = 2_000;
const SIGKILL_GRACE_MS = 1_000;
const POST_SIGKILL_WAIT_MS = 250;
const PROBE_CACHE_TTL_MS = 30_000;

interface PiModelRecord {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown>;
}

interface PiRpcStateData {
  model?: PiModelRecord;
  thinkingLevel?: string;
  isStreaming?: boolean;
  sessionId?: string;
  sessionFile?: string;
}

interface PendingRpc {
  command: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingInteraction {
  kind: "confirm" | "select" | "input";
}

interface TurnWaiter {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

interface ActiveTurn {
  userText: string;
  isBackground: boolean;
  startedAt: number;
  assistantText: string;
  assistantThinking: string;
  lastAssistantTextFromMessage: string;
  lastAssistantThinkingFromMessage: string;
  lastErrorMessage: string | undefined;
  aborted: boolean;
  pendingBoundaryAt: number | undefined;
  needsTurnTextSeparator: boolean;
  needsTurnThinkingSeparator: boolean;
  extraUserMessages: Array<{ text: string; timestamp: number }>;
  startedToolCalls: Map<string, string>;
  endedToolCallIds: Set<string>;
  waiters: TurnWaiter[];
  settled: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeModelPreference(value: string | null | undefined): string | null {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed || trimmed === "auto" || trimmed === "__auto__") return null;
  return trimmed;
}

function makeAbortError(message = "已中止"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isValidPiSessionId(value: string): boolean {
  return PI_SESSION_ID_RE.test(value);
}

function splitModelValue(value: string): { provider: string; modelId: string } | null {
  const trimmed = value.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slashIndex).trim();
  const modelId = trimmed.slice(slashIndex + 1).trim();
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

function parsePiModelRecord(value: unknown): PiModelRecord | undefined {
  if (!isPlainObject(value)) return undefined;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!provider || !id) return undefined;
  const name = typeof value.name === "string" && value.name.trim() ? value.name.trim() : undefined;
  const reasoning = typeof value.reasoning === "boolean" ? value.reasoning : undefined;
  const thinkingLevelMap = isPlainObject(value.thinkingLevelMap) ? value.thinkingLevelMap : undefined;
  return {
    provider,
    id,
    ...(name !== undefined ? { name } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
  };
}

function parsePiStateData(value: unknown): PiRpcStateData {
  const obj = asRecord(value);
  const model = parsePiModelRecord(obj.model);
  const thinkingLevel = typeof obj.thinkingLevel === "string" && obj.thinkingLevel.trim()
    ? obj.thinkingLevel.trim()
    : undefined;
  const isStreaming = typeof obj.isStreaming === "boolean" ? obj.isStreaming : undefined;
  const sessionId = typeof obj.sessionId === "string" && obj.sessionId.trim()
    ? obj.sessionId.trim()
    : undefined;
  const sessionFile = typeof obj.sessionFile === "string" && obj.sessionFile.trim()
    ? obj.sessionFile.trim()
    : undefined;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(isStreaming !== undefined ? { isStreaming } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(sessionFile !== undefined ? { sessionFile } : {}),
  };
}

function parsePiAvailableModels(value: unknown): PiModelRecord[] {
  const obj = asRecord(value);
  const rawModels = Array.isArray(obj.models) ? obj.models : Array.isArray(value) ? value : [];
  const out: PiModelRecord[] = [];
  for (const item of rawModels) {
    const parsed = parsePiModelRecord(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parsePiThinkingLevelsResponse(value: unknown): string[] | undefined {
  const obj = asRecord(value);
  const raw = Array.isArray(obj.levels) ? obj.levels : Array.isArray(value) ? value : undefined;
  if (!raw) return undefined;
  const levels = raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  return levels;
}

function deriveModelThinkingLevels(model: PiModelRecord | undefined): BotEngineCapabilityOption[] {
  if (!model) return [];
  const map = model.thinkingLevelMap ?? {};
  const levels: readonly string[] =
    model.reasoning === true
      ? ALL_PI_THINKING_LEVELS.filter(
          (level) =>
            map[level] !== null &&
            (!(["xhigh", "max"] as readonly string[]).includes(level) || map[level] !== undefined),
        )
      : ["off"];
  return levels.map((value) => ({ value, label: value }));
}

function formatPiModelOption(model: PiModelRecord): BotEngineCapabilityOption {
  const displayName = model.name ?? model.id;
  return {
    value: `${model.provider}/${model.id}`,
    label: `${displayName} (${model.provider})`,
    description: model.provider,
  };
}

function parseModelInfoFromValue(
  modelValue: string | null,
  explicitName?: string,
): { provider: string; id: string; name?: string } | null {
  if (!modelValue) return null;
  const split = splitModelValue(modelValue);
  if (!split) return null;
  const trimmedName = explicitName?.trim();
  return {
    provider: split.provider,
    id: split.modelId,
    ...(trimmedName ? { name: trimmedName } : {}),
  };
}

function cloneCapabilities(cap: BotEngineCapabilities): BotEngineCapabilities {
  return {
    ...(cap.models !== undefined ? { models: cap.models.map((opt) => ({ ...opt })) } : {}),
    ...(cap.thinkingLevels !== undefined ? { thinkingLevels: cap.thinkingLevels.map((opt) => ({ ...opt })) } : {}),
    ...(cap.permissionModes !== undefined ? { permissionModes: cap.permissionModes.map((opt) => ({ ...opt })) } : {}),
    ...(cap.currentModel !== undefined ? { currentModel: cap.currentModel } : {}),
    ...(cap.currentModelInfo !== undefined
      ? { currentModelInfo: cap.currentModelInfo ? { ...cap.currentModelInfo } : null }
      : {}),
    ...(cap.currentThinking !== undefined ? { currentThinking: cap.currentThinking } : {}),
    ...(cap.currentPermissionMode !== undefined ? { currentPermissionMode: cap.currentPermissionMode } : {}),
    ...(cap.modelLabel !== undefined ? { modelLabel: cap.modelLabel } : {}),
    ready: cap.ready,
    ...(cap.unavailableReason !== undefined ? { unavailableReason: cap.unavailableReason } : {}),
  };
}

function extractToolResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result.trim() || undefined;
  if (!isPlainObject(result)) return undefined;
  const content = result.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (isPlainObject(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  if (typeof result.text === "string" && result.text.trim()) {
    return result.text.trim();
  }
  return undefined;
}

function extractAssistantContent(message: unknown): {
  text: string;
  thinking: string;
  stopReason?: string;
  errorMessage?: string;
} | null {
  if (!isPlainObject(message) || message.role !== "assistant") return null;
  let text = "";
  let thinking = "";
  if (typeof message.content === "string") {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isPlainObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        text += block.text;
      } else if (block.type === "thinking") {
        if (typeof block.thinking === "string") thinking += block.thinking;
        else if (typeof block.text === "string") thinking += block.text;
      }
    }
  }
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  const errorMessage = typeof message.errorMessage === "string" && message.errorMessage.trim()
    ? message.errorMessage.trim()
    : undefined;
  return {
    text,
    thinking,
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

async function writeFileAtomic(filePath: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode });
    await chmod(tempPath, mode).catch(() => undefined);
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Strict LF-only JSONL reader for Pi `--mode rpc` stdout.
 * Avoids Node `readline`, which splits on Unicode U+2028/U+2029 inside JSON strings.
 */
function attachStrictJsonlReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let droppingOversizedLine = false;

  const emitLine = (raw: string): void => {
    const normalized = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (normalized.length > 0) onLine(normalized);
  };

  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      const segment = text.slice(start, nl);
      start = nl + 1;
      if (droppingOversizedLine) {
        droppingOversizedLine = false;
        buffer = "";
        continue;
      }
      const line = buffer + segment;
      buffer = "";
      if (line.length <= MAX_STDOUT_LINE_CHARS) {
        emitLine(line);
      }
    }
    const remainder = text.slice(start);
    if (!droppingOversizedLine) {
      if (buffer.length + remainder.length > MAX_STDOUT_LINE_CHARS) {
        buffer = "";
        droppingOversizedLine = true;
      } else {
        buffer += remainder;
      }
    }
  };

  const onEnd = (): void => {
    const tail = decoder.end();
    if (!droppingOversizedLine) {
      const line = buffer + tail;
      buffer = "";
      if (line.length > 0 && line.length <= MAX_STDOUT_LINE_CHARS) {
        emitLine(line);
      }
    } else {
      buffer = "";
      droppingOversizedLine = false;
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}

/**
 * Headless Pi BotEngineAdapter speaking directly to external `pi --mode rpc` over NDJSON stdin/stdout.
 * Complies with ADR-0112: zero runtime imports of `@earendil-works/pi-coding-agent` or `@earendil-works/pi-tui`.
 */
export class PiBotEngineAdapter implements BotEngineAdapter {
  readonly kind = "pi" as const;
  private readonly options: PiBotEngineAdapterOptions;
  private readonly transcriptStore: BotEngineTranscriptStore;
  private readonly listeners = new Set<(event: BotEngineEvent) => void>();

  private child: ChildProcess | null = null;
  private childCommand = "";
  private detachStdout: (() => void) | null = null;
  private closingChildren = new WeakSet<ChildProcess>();
  private stderrTail = "";
  private started = false;
  private startPromise: Promise<void> | null = null;
  private closed = false;
  private sessionEpoch = 0;

  private rpcSeq = 0;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();

  private engineSessionId: string | null;
  private lastBoundSessionId: string | null = null;
  private preferredModel: string | null;
  private preferredThinking: string | null;
  private piIsStreaming = false;

  private liveModels: PiModelRecord[] = [];
  private liveThinkingLevelsOverride: BotEngineCapabilityOption[] | undefined;
  private liveThinkingLevelsModelKey: string | null = null;
  private probedCatalog: SessionConfigurationCatalog | null = null;
  private probedCatalogAt = 0;
  private probePromise: Promise<BotEngineCapabilities> | null = null;
  private cachedCapabilities: BotEngineCapabilities;

  private activeTurn: ActiveTurn | null = null;
  private abortFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private abortKillPromise: Promise<void> | null = null;

  constructor(options: PiBotEngineAdapterOptions) {
    this.options = options;
    this.transcriptStore = new BotEngineTranscriptStore(options.botHome, "pi");
    const rawSessionId = normalizeOptionalString(options.initialSessionId);
    this.engineSessionId = rawSessionId && isValidPiSessionId(rawSessionId) ? rawSessionId : null;
    this.preferredModel = normalizeModelPreference(options.initialModel);
    this.preferredThinking = normalizeOptionalString(options.initialThinking);

    const modelInfo = parseModelInfoFromValue(this.preferredModel);
    this.cachedCapabilities = {
      currentModel: this.preferredModel,
      currentModelInfo: modelInfo,
      currentThinking: this.preferredThinking,
      modelLabel: modelInfo?.id ?? this.preferredModel,
      ready: false,
    };
  }

  subscribe(listener: (event: BotEngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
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
    return this.activeTurn !== null;
  }

  private isProcessAlive(): boolean {
    return (
      this.child !== null &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  getEngineSessionId(): string | null {
    return this.engineSessionId;
  }

  getCachedCapabilities(): BotEngineCapabilities {
    return cloneCapabilities(this.cachedCapabilities);
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    if (this.closed) {
      return this.getCachedCapabilities();
    }

    if (this.isProcessAlive() && this.started) {
      try {
        await this.refreshLiveCapabilities(false);
      } catch {
        // Return the latest cached snapshot on transient refresh failure.
      }
      return this.getCachedCapabilities();
    }

    if (this.probedCatalog && Date.now() - this.probedCatalogAt < PROBE_CACHE_TTL_MS) {
      this.cachedCapabilities = this.capabilitiesFromCatalog(this.probedCatalog);
      return this.getCachedCapabilities();
    }

    if (this.probePromise) {
      return this.probePromise;
    }

    const probeTask = (async (): Promise<BotEngineCapabilities> => {
      try {
        const baseEnv = this.options.env ?? process.env;
        const cli = this.options.resolveCli
          ? await this.options.resolveCli()
          : await resolvePiCommand(baseEnv);
        const probeEnv: NodeJS.ProcessEnv = { ...baseEnv, ...PI_STARTUP_ENV };
        const probeFn = this.options.probeCatalog ?? piSessionConfiguration;
        const catalog = await probeFn(cli, this.options.resolveCwd(), probeEnv);
        this.probedCatalog = catalog;
        this.probedCatalogAt = Date.now();
        this.cachedCapabilities = this.capabilitiesFromCatalog(catalog);
        return this.getCachedCapabilities();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const modelInfo = parseModelInfoFromValue(this.preferredModel);
        this.cachedCapabilities = {
          currentModel: this.preferredModel,
          currentModelInfo: modelInfo,
          currentThinking: this.preferredThinking,
          modelLabel: modelInfo?.id ?? this.preferredModel,
          ready: false,
          unavailableReason: reason || "Pi CLI unavailable",
        };
        return this.getCachedCapabilities();
      }
    })();

    this.probePromise = probeTask;
    try {
      return await probeTask;
    } finally {
      if (this.probePromise === probeTask) {
        this.probePromise = null;
      }
    }
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.transcriptStore.read();
  }

  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    if (this.closed) {
      throw new Error("Pi bot engine adapter is closed");
    }

    await this.ensureStarted();

    if (this.closed || !this.isProcessAlive()) {
      throw new Error("Pi process is not running");
    }

    const isStreaming = this.piIsStreaming || this.activeTurn !== null;
    const displayUserText = options?.displayUserText ?? text;
    const isBackground = Boolean(options?.isBackground);
    const images = options?.images && options.images.length > 0 ? options.images : undefined;

    const command: Record<string, unknown> = {
      type: "prompt",
      message: text,
      ...(images !== undefined ? { images } : {}),
      ...(isStreaming ? { streamingBehavior: "followUp" } : {}),
    };

    if (this.activeTurn !== null) {
      const turn = this.activeTurn;
      if (!isBackground && displayUserText) {
        turn.extraUserMessages.push({ text: displayUserText, timestamp: Date.now() });
      }
      let waiter!: TurnWaiter;
      const waiterPromise = new Promise<string>((resolve, reject) => {
        waiter = { resolve, reject };
        turn.waiters.push(waiter);
      });
      try {
        await this.sendRpc(command);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const idx = turn.waiters.indexOf(waiter);
        if (idx >= 0) turn.waiters.splice(idx, 1);
        throw err;
      }
      return waiterPromise;
    }

    let resolveTurn!: (result: string) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<string>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandled rejection if the turn settles before turnPromise is returned.
    turnPromise.catch(() => undefined);

    const turn: ActiveTurn = {
      userText: displayUserText,
      isBackground,
      startedAt: Date.now(),
      assistantText: "",
      assistantThinking: "",
      lastAssistantTextFromMessage: "",
      lastAssistantThinkingFromMessage: "",
      lastErrorMessage: undefined,
      aborted: false,
      pendingBoundaryAt: undefined,
      needsTurnTextSeparator: false,
      needsTurnThinkingSeparator: false,
      extraUserMessages: [],
      startedToolCalls: new Map(),
      endedToolCallIds: new Set(),
      waiters: [{ resolve: resolveTurn, reject: rejectTurn }],
      settled: false,
    };

    this.activeTurn = turn;
    this.emit({ type: "turn_start" });

    try {
      const responseData = await this.sendRpc(command);
      const disposition = asRecord(responseData).disposition;
      if (disposition === "handled" && !turn.settled && !this.piIsStreaming) {
        this.finalizeTurn(turn, "completed");
      }
    } catch (error) {
      if (!turn.settled) {
        const errMessage = error instanceof Error ? error.message : String(error);
        this.finalizeTurn(turn, "error", errMessage);
      }
    }

    return turnPromise;
  }

  async abort(): Promise<void> {
    const child = this.child;
    if (!child || !this.isProcessAlive()) return;

    const turn = this.activeTurn;
    if (turn) {
      turn.aborted = true;
    }

    this.scheduleAbortFallback(child);

    try {
      await this.sendRpc({ type: "abort" }, ABORT_FALLBACK_KILL_MS);
    } catch {
      if (this.abortKillPromise) {
        await this.abortKillPromise;
      } else if (this.child === child && this.isProcessAlive()) {
        await this.forceAbortStuckChild(child);
      }
    }

    if (this.activeTurn === null) {
      this.clearAbortFallbackTimer();
    }
  }

  async setModel(modelValue: string): Promise<void> {
    const trimmed = modelValue.trim();
    if (!trimmed || trimmed === "auto" || trimmed === "__auto__") {
      this.preferredModel = null;
      this.liveThinkingLevelsOverride = undefined;
      this.liveThinkingLevelsModelKey = null;
      this.updateCachedCapabilitiesForPreferences();
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      return;
    }

    const split = splitModelValue(trimmed);
    if (!split) {
      throw new Error(`Invalid Pi model value (expected "provider/modelId"): ${modelValue}`);
    }
    const normalized = `${split.provider}/${split.modelId}`;

    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }

    if (this.isProcessAlive() && this.started) {
      await this.sendRpc({
        type: "set_model",
        provider: split.provider,
        modelId: split.modelId,
      });
      this.preferredModel = normalized;

      const [stateResult, levelsResult] = await Promise.allSettled([
        this.sendRpc({ type: "get_state" }),
        this.sendRpc({ type: "get_available_thinking_levels" }),
      ]);

      const state = stateResult.status === "fulfilled" ? parsePiStateData(stateResult.value) : undefined;
      const levels =
        levelsResult.status === "fulfilled"
          ? parsePiThinkingLevelsResponse(levelsResult.value)
          : undefined;

      this.liveThinkingLevelsOverride =
        levels !== undefined ? levels.map((value) => ({ value, label: value })) : undefined;
      this.liveThinkingLevelsModelKey =
        levels !== undefined
          ? (state?.model ? `${state.model.provider}/${state.model.id}` : normalized)
          : null;

      if (state) {
        this.applyLiveState(state, undefined, true);
      } else {
        this.updateCachedCapabilitiesForPreferences();
        this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      }
      return;
    }

    this.preferredModel = normalized;
    this.updateCachedCapabilitiesForPreferences();
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async setThinkingLevel(level: string): Promise<void> {
    const trimmed = level.trim();
    if (!trimmed) {
      throw new Error(`invalid_thinking_level: ${level}`);
    }

    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }

    if (this.isProcessAlive() && this.started) {
      await this.sendRpc({
        type: "set_thinking_level",
        level: trimmed,
      });
      this.preferredThinking = trimmed;
      this.cachedCapabilities = {
        ...this.cachedCapabilities,
        currentThinking: trimmed,
      };
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      return;
    }

    this.preferredThinking = trimmed;
    this.updateCachedCapabilitiesForPreferences();
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async respondInteraction(requestId: string, reply: BotEngineInteractionReply): Promise<boolean> {
    const pending = this.pendingInteractions.get(requestId);
    if (!pending) return false;

    const child = this.child;
    if (!child || !this.isProcessAlive() || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }

    let responsePayload: Record<string, unknown>;
    if (reply.decision === "cancel") {
      responsePayload = { type: "extension_ui_response", id: requestId, cancelled: true };
    } else if (reply.decision === "confirm") {
      responsePayload = { type: "extension_ui_response", id: requestId, confirmed: reply.confirmed };
    } else {
      responsePayload = { type: "extension_ui_response", id: requestId, value: reply.value };
    }

    this.pendingInteractions.delete(requestId);
    try {
      this.writeJsonLine(child, responsePayload);
    } catch {
      this.pendingInteractions.set(requestId, pending);
      return false;
    }

    this.emit({ type: "interaction_resolved", requestId });
    return true;
  }

  async resetSession(): Promise<void> {
    this.sessionEpoch += 1;
    this.clearAbortFallbackTimer();

    if (this.activeTurn && !this.activeTurn.settled) {
      const turn = this.activeTurn;
      turn.aborted = true;
      if (this.isProcessAlive()) {
        await this.sendRpc({ type: "abort" }, 1_000).catch(() => undefined);
      }
      if (!turn.settled) {
        this.finalizeTurn(turn, "aborted");
      }
    }

    const child = this.child;
    if (child) {
      await this.terminateChild(child, false);
    }

    this.resolveAllPendingInteractions();
    this.rejectAllPendingRpc(new Error("Pi session reset"));
    this.engineSessionId = null;
    this.lastBoundSessionId = null;
    this.piIsStreaming = false;
    this.started = false;
    this.liveModels = [];
    this.liveThinkingLevelsOverride = undefined;
    this.liveThinkingLevelsModelKey = null;

    await this.transcriptStore.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearAbortFallbackTimer();

    if (this.activeTurn && !this.activeTurn.settled) {
      const turn = this.activeTurn;
      turn.aborted = true;
      this.finalizeTurn(turn, "aborted");
    }

    this.resolveAllPendingInteractions();
    this.rejectAllPendingRpc(new Error("Pi bot engine adapter closed"));

    const child = this.child;
    this.listeners.clear();

    if (child) {
      await this.terminateChild(child, false);
    }
    this.started = false;
    this.piIsStreaming = false;
  }

  private buildSpawnEnv(): NodeJS.ProcessEnv {
    return {
      ...(this.options.env ?? process.env),
      ...PI_STARTUP_ENV,
      ORBIS_BOT_FOREMAN: "1",
      ORBIS_LOOPBACK_FILE: join(this.options.stateDir, "loopback.json"),
    };
  }

  private async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new Error("Pi bot engine adapter is closed");
    }
    if (this.isProcessAlive() && this.started) {
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }

    const startTask = this.startProcessAndHandshake();
    this.startPromise = startTask;
    try {
      await startTask;
    } finally {
      if (this.startPromise === startTask) {
        this.startPromise = null;
      }
    }
  }

  private async startProcessAndHandshake(): Promise<void> {
    const epoch = this.sessionEpoch;
    const extPath = join(this.options.botHome, "bin", "orbis-bot-pi-ext.mjs");
    const piSessionsDir = join(this.options.botHome, "engine-sessions", "pi");

    const scriptContent = renderBotPiExtensionScript({
      botId: this.options.botId,
      mcpToken: this.options.mcpToken,
      stateDir: this.options.stateDir,
    });
    await writeFileAtomic(extPath, scriptContent, 0o600);
    await mkdir(piSessionsDir, { recursive: true, mode: 0o700 });

    if (this.closed || this.sessionEpoch !== epoch) {
      throw new Error("Pi bot engine adapter startup cancelled");
    }

    const baseEnv = this.options.env ?? process.env;
    const cli = this.options.resolveCli
      ? await this.options.resolveCli()
      : await resolvePiCommand(baseEnv);

    if (this.closed || this.sessionEpoch !== epoch) {
      throw new Error("Pi bot engine adapter startup cancelled");
    }

    const spawnEnv = this.buildSpawnEnv();
    const piArgs: string[] = [
      "--mode",
      "rpc",
      "--session-dir",
      piSessionsDir,
      ...PI_WORKSPACE_APPROVAL_ARGS,
      "-e",
      extPath,
    ];
    if (this.engineSessionId && isValidPiSessionId(this.engineSessionId)) {
      piArgs.push("--session-id", this.engineSessionId);
    }
    if (this.preferredModel) {
      piArgs.push("--model", this.preferredModel);
    }
    if (this.preferredThinking) {
      piArgs.push("--thinking", this.preferredThinking);
    }

    const invocation = agentInvocation(cli, piArgs, spawnEnv);
    const spawnOptions: SpawnOptions = {
      cwd: this.options.resolveCwd(),
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };

    const child = this.options.spawnProcess
      ? this.options.spawnProcess(invocation.command, invocation.args, spawnOptions)
      : spawn(invocation.command, invocation.args, spawnOptions);
    this.child = child;
    this.childCommand = cli.command;
    this.stderrTail = "";
    this.started = false;
    this.liveThinkingLevelsOverride = undefined;
    this.liveThinkingLevelsModelKey = null;

    this.attachChildListeners(child);

    try {
      await this.refreshLiveCapabilities(true);
      if (this.closed || this.sessionEpoch !== epoch || this.child !== child) {
        throw new Error("Pi bot engine adapter closed during startup");
      }
      this.started = true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.cachedCapabilities = {
        ...this.cachedCapabilities,
        ready: false,
        unavailableReason: reason,
      };
      if (this.child === child) {
        await this.terminateChild(child, true);
      }
      throw error;
    }
  }

  private attachChildListeners(child: ChildProcess): void {
    child.stdin?.on("error", () => {
      // Pipe errors are handled by exit / RPC rejection paths.
    });

    if (child.stdout) {
      this.detachStdout = attachStrictJsonlReader(child.stdout, (line) => {
        if (this.child !== child) return;
        this.handleStdoutLine(line);
      });
    }

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (this.child !== child) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!text) return;
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
    });

    child.on("error", (error: Error) => {
      if (this.child !== child) return;
      const expected = this.closingChildren.has(child);
      this.handleProcessTerminated(child, expected, `Pi process error: ${error.message}`);
    });

    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      const expected = this.closingChildren.has(child);
      const detail = this.formatExitMessage(code, signal);
      this.handleProcessTerminated(child, expected, detail);
    });
  }

  private formatExitMessage(code: number | null, signal: NodeJS.Signals | null): string {
    const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
    const stderr = this.stderrTail.trim();
    return stderr
      ? `Pi process exited unexpectedly (${status}): ${stderr}`
      : `Pi process exited unexpectedly (${status})`;
  }

  private handleProcessTerminated(child: ChildProcess, expected: boolean, message: string): void {
    if (this.child === child) {
      this.detachStdout?.();
      this.detachStdout = null;
      this.child = null;
      this.started = false;
      this.piIsStreaming = false;
    }

    this.clearAbortFallbackTimer();
    this.rejectAllPendingRpc(new Error(message));
    this.resolveAllPendingInteractions();

    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      if (turn.aborted || expected) {
        this.finalizeTurn(turn, "aborted");
      } else {
        this.finalizeTurn(turn, "error", message);
      }
    }

    if (!expected && !this.closed) {
      this.cachedCapabilities = {
        ...this.cachedCapabilities,
        ready: false,
        unavailableReason: message,
      };
    }
  }

  private async refreshLiveCapabilities(emitEvents: boolean): Promise<void> {
    const [stateResult, modelsResult] = await Promise.allSettled([
      this.sendRpc({ type: "get_state" }),
      this.sendRpc({ type: "get_available_models" }),
    ]);

    if (stateResult.status === "rejected") {
      throw stateResult.reason instanceof Error
        ? stateResult.reason
        : new Error(String(stateResult.reason));
    }

    const state = parsePiStateData(stateResult.value);
    const models =
      modelsResult.status === "fulfilled"
        ? parsePiAvailableModels(modelsResult.value)
        : undefined;

    this.applyLiveState(state, models, emitEvents);
  }

  private applyLiveState(
    state: PiRpcStateData,
    models: PiModelRecord[] | undefined,
    emitEvents: boolean,
  ): void {
    if (models !== undefined) {
      this.liveModels = models;
    }
    if (state.isStreaming !== undefined) {
      this.piIsStreaming = state.isStreaming;
    }

    if (state.sessionId) {
      this.engineSessionId = state.sessionId;
      if (state.sessionId !== this.lastBoundSessionId) {
        this.lastBoundSessionId = state.sessionId;
        this.emit({ type: "session_bound", engineSessionId: state.sessionId });
      }
    }

    const activeFromState = state.model;
    const matchedInCatalog = activeFromState
      ? this.liveModels.find(
          (m) => m.provider === activeFromState.provider && m.id === activeFromState.id,
        )
      : undefined;
    const mergedActiveModel: PiModelRecord | undefined = activeFromState
      ? {
          ...(matchedInCatalog ?? {}),
          ...activeFromState,
        }
      : undefined;

    const currentModel = mergedActiveModel
      ? `${mergedActiveModel.provider}/${mergedActiveModel.id}`
      : this.preferredModel;
    const currentModelInfo = mergedActiveModel
      ? {
          provider: mergedActiveModel.provider,
          id: mergedActiveModel.id,
          ...(mergedActiveModel.name ? { name: mergedActiveModel.name } : {}),
        }
      : parseModelInfoFromValue(currentModel);
    const modelLabel = mergedActiveModel
      ? (mergedActiveModel.name ?? mergedActiveModel.id)
      : (currentModelInfo?.id ?? currentModel);
    const currentThinking = state.thinkingLevel ?? this.preferredThinking;
    const thinkingLevels =
      this.liveThinkingLevelsOverride !== undefined &&
      this.liveThinkingLevelsModelKey !== null &&
      this.liveThinkingLevelsModelKey === currentModel
        ? this.liveThinkingLevelsOverride
        : deriveModelThinkingLevels(mergedActiveModel);
    const modelOptions = this.liveModels.map(formatPiModelOption);

    this.cachedCapabilities = {
      models: modelOptions,
      thinkingLevels,
      currentModel,
      currentModelInfo,
      currentThinking,
      modelLabel,
      ready: true,
    };

    if (emitEvents) {
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
    }
  }

  private capabilitiesFromCatalog(catalog: SessionConfigurationCatalog): BotEngineCapabilities {
    const models: BotEngineCapabilityOption[] = catalog.models.map((m) => ({
      value: m.value,
      label: m.label,
    }));
    const effectiveModel = this.preferredModel ?? catalog.defaults.model ?? null;
    const matched = effectiveModel
      ? catalog.models.find((m) => m.value === effectiveModel)
      : undefined;
    const thinkingLevels: BotEngineCapabilityOption[] = matched
      ? matched.thinking.map((t) => ({
          value: t.value,
          label: t.label,
          ...(t.description !== undefined ? { description: t.description } : {}),
        }))
      : [];
    const currentModelInfo = parseModelInfoFromValue(effectiveModel);
    const currentThinking =
      this.preferredThinking ?? matched?.defaultThinking ?? catalog.defaults.thinking ?? null;
    const modelLabel = matched?.label ?? currentModelInfo?.id ?? effectiveModel;
    const ready = models.length > 0 || effectiveModel !== null;

    return {
      models,
      thinkingLevels,
      currentModel: effectiveModel,
      currentModelInfo,
      currentThinking,
      modelLabel,
      ready,
      ...(!ready ? { unavailableReason: "Pi 未配置可用模型" } : {}),
    };
  }

  private updateCachedCapabilitiesForPreferences(): void {
    if (this.probedCatalog && !this.isProcessAlive()) {
      this.cachedCapabilities = this.capabilitiesFromCatalog(this.probedCatalog);
      return;
    }

    const modelInfo = parseModelInfoFromValue(this.preferredModel);
    const matchedModel = this.preferredModel
      ? this.liveModels.find((m) => `${m.provider}/${m.id}` === this.preferredModel)
      : undefined;

    this.cachedCapabilities = {
      ...this.cachedCapabilities,
      currentModel: this.preferredModel,
      currentModelInfo: matchedModel
        ? {
            provider: matchedModel.provider,
            id: matchedModel.id,
            ...(matchedModel.name ? { name: matchedModel.name } : {}),
          }
        : modelInfo,
      currentThinking: this.preferredThinking,
      modelLabel: matchedModel ? (matchedModel.name ?? matchedModel.id) : (modelInfo?.id ?? this.preferredModel),
      ...(matchedModel ? { thinkingLevels: deriveModelThinkingLevels(matchedModel) } : {}),
    };
  }

  private writeJsonLine(child: ChildProcess, payload: Record<string, unknown>): void {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("Pi process stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRpc(command: Record<string, unknown>, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<unknown> {
    const child = this.child;
    if (!child || !this.isProcessAlive()) {
      return Promise.reject(new Error("Pi process is not running"));
    }

    const id = `rpc-${++this.rpcSeq}`;
    const commandType = typeof command.type === "string" ? command.type : "unknown";

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingRpc.delete(id)) return;
        reject(new Error(`Pi RPC "${commandType}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingRpc.set(id, {
        command: commandType,
        resolve,
        reject,
        timer,
      });

      try {
        this.writeJsonLine(child, { id, ...command });
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private rejectAllPendingRpc(error: Error): void {
    for (const [id, entry] of this.pendingRpc) {
      clearTimeout(entry.timer);
      this.pendingRpc.delete(id);
      entry.reject(error);
    }
  }

  private resolveAllPendingInteractions(): void {
    if (this.pendingInteractions.size === 0) return;
    const ids = [...this.pendingInteractions.keys()];
    this.pendingInteractions.clear();
    for (const requestId of ids) {
      this.emit({ type: "interaction_resolved", requestId });
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      // Ignore non-JSON startup or diagnostic lines emitted before/between RPC frames.
      return;
    }
    if (!isPlainObject(parsed)) return;

    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    if (!eventType) return;

    if (eventType === "response") {
      this.handleRpcResponse(parsed);
      return;
    }

    if (eventType === "extension_ui_request") {
      this.handleExtensionUiRequest(parsed);
      return;
    }

    if (eventType === "thinking_level_changed") {
      const level = typeof parsed.level === "string" ? parsed.level.trim() : "";
      if (level && level !== this.cachedCapabilities.currentThinking) {
        this.preferredThinking = level;
        this.cachedCapabilities = {
          ...this.cachedCapabilities,
          currentThinking: level,
        };
        this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      }
      return;
    }

    if (eventType === "agent_start") {
      this.piIsStreaming = true;
      if (this.activeTurn) {
        this.activeTurn.pendingBoundaryAt = undefined;
      }
      return;
    }

    if (eventType === "turn_start") {
      this.piIsStreaming = true;
      if (this.activeTurn) {
        this.flushPendingTurnBoundary(this.activeTurn);
        this.activeTurn.lastErrorMessage = undefined;
      }
      return;
    }

    if (eventType === "message_update") {
      this.handleMessageUpdate(parsed);
      return;
    }

    if (eventType === "message_end") {
      this.handleAssistantSnapshot(parsed.message);
      return;
    }

    if (eventType === "tool_execution_start") {
      if (this.activeTurn) {
        this.flushPendingTurnBoundary(this.activeTurn);
      }
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName : "";
      const toolCallId = typeof parsed.toolCallId === "string" ? parsed.toolCallId : "";
      const args = isPlainObject(parsed.args) ? parsed.args : undefined;
      if (toolName || toolCallId) {
        const effectiveCallId = toolCallId || `pi-tool-${randomUUID()}`;
        if (this.activeTurn && !this.activeTurn.startedToolCalls.has(effectiveCallId)) {
          this.activeTurn.startedToolCalls.set(effectiveCallId, toolName || "tool");
        }
        this.emit({
          type: "tool_start",
          toolName,
          toolCallId: effectiveCallId,
          ...(args !== undefined ? { args } : {}),
        });
      }
      return;
    }

    if (eventType === "tool_execution_end") {
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName : "";
      const toolCallId = typeof parsed.toolCallId === "string" ? parsed.toolCallId : "";
      const resultText = extractToolResultText(parsed.result);
      if (toolName || toolCallId) {
        if (this.activeTurn && toolCallId) {
          this.activeTurn.endedToolCallIds.add(toolCallId);
        }
        this.emit({
          type: "tool_end",
          toolName,
          toolCallId,
          isError: Boolean(parsed.isError),
          ...(resultText !== undefined ? { resultText } : {}),
        });
      }
      return;
    }

    if (eventType === "turn_end") {
      this.handleAssistantSnapshot(parsed.message);
      if (this.activeTurn) {
        if (this.activeTurn.pendingBoundaryAt !== undefined) {
          this.flushPendingTurnBoundary(this.activeTurn);
        }
        this.activeTurn.pendingBoundaryAt = Date.now();
      }
      return;
    }

    if (eventType === "auto_retry_end") {
      if (parsed.success === false && this.activeTurn) {
        const finalError = typeof parsed.finalError === "string" && parsed.finalError.trim()
          ? parsed.finalError.trim()
          : undefined;
        this.activeTurn.lastErrorMessage =
          finalError ?? this.activeTurn.lastErrorMessage ?? "Pi auto-retry failed";
      }
      return;
    }

    if (eventType === "agent_end") {
      if (parsed.willRetry === true) {
        if (this.activeTurn) {
          this.activeTurn.lastErrorMessage = undefined;
        }
        return;
      }
      if (Array.isArray(parsed.messages)) {
        for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
          const msg = parsed.messages[i];
          if (isPlainObject(msg) && msg.role === "assistant") {
            this.handleAssistantSnapshot(msg);
            break;
          }
        }
      }
      return;
    }

    if (eventType === "agent_settled") {
      this.piIsStreaming = false;
      this.clearAbortFallbackTimer();
      this.resolveAllPendingInteractions();

      const turn = this.activeTurn;
      if (!turn || turn.settled) return;

      turn.pendingBoundaryAt = undefined;
      const aborted = parsed.aborted === true || turn.aborted;
      if (aborted) {
        this.finalizeTurn(turn, "aborted");
      } else if (turn.lastErrorMessage) {
        this.finalizeTurn(turn, "error", turn.lastErrorMessage);
      } else {
        this.finalizeTurn(turn, "completed");
      }
    }
  }

  private handleRpcResponse(parsed: Record<string, unknown>): void {
    const id = typeof parsed.id === "string" ? parsed.id : undefined;
    const command = typeof parsed.command === "string" ? parsed.command : undefined;

    let entryKey: string | undefined;
    let entry: PendingRpc | undefined;
    if (id !== undefined) {
      entry = this.pendingRpc.get(id);
      if (entry) entryKey = id;
    } else if (command !== undefined) {
      for (const [key, candidate] of this.pendingRpc) {
        if (candidate.command === command) {
          entryKey = key;
          entry = candidate;
          break;
        }
      }
    }

    if (!entry || entryKey === undefined) return;
    clearTimeout(entry.timer);
    this.pendingRpc.delete(entryKey);

    if (parsed.success === true) {
      entry.resolve(parsed.data);
    } else {
      const errorText =
        typeof parsed.error === "string" && parsed.error.trim()
          ? parsed.error.trim()
          : `Pi RPC "${command ?? entry.command}" failed`;
      entry.reject(new Error(errorText));
    }
  }

  private handleMessageUpdate(parsed: Record<string, unknown>): void {
    const sub = asRecord(parsed.assistantMessageEvent);
    const subType = typeof sub.type === "string" ? sub.type : "";
    if (!subType) return;

    const turn = this.activeTurn;
    if (subType === "text_delta" && typeof sub.delta === "string") {
      if (turn) {
        this.flushPendingTurnBoundary(turn);
        if (
          turn.needsTurnTextSeparator &&
          sub.delta.length > 0 &&
          !turn.assistantText.endsWith("\n") &&
          !sub.delta.startsWith("\n")
        ) {
          turn.assistantText += "\n\n";
        }
        turn.needsTurnTextSeparator = false;
        turn.assistantText += sub.delta;
      }
      this.emit({ type: "text_delta", delta: sub.delta });
      return;
    }

    if (subType === "thinking_delta" && typeof sub.delta === "string") {
      if (turn) {
        this.flushPendingTurnBoundary(turn);
        if (
          turn.needsTurnThinkingSeparator &&
          sub.delta.length > 0 &&
          !turn.assistantThinking.endsWith("\n") &&
          !sub.delta.startsWith("\n")
        ) {
          turn.assistantThinking += "\n\n";
        }
        turn.needsTurnThinkingSeparator = false;
        turn.assistantThinking += sub.delta;
      }
      this.emit({ type: "thinking_delta", delta: sub.delta });
      return;
    }

    if (subType === "error" && turn) {
      if (sub.reason === "aborted") {
        turn.aborted = true;
      } else {
        const errObj = asRecord(sub.error);
        const msg =
          typeof errObj.errorMessage === "string" && errObj.errorMessage.trim()
            ? errObj.errorMessage.trim()
            : "Pi assistant stream error";
        turn.lastErrorMessage = msg;
      }
    }
  }

  private handleAssistantSnapshot(message: unknown): void {
    const turn = this.activeTurn;
    if (!turn) return;
    const extracted = extractAssistantContent(message);
    if (!extracted) return;

    if (extracted.text) {
      turn.lastAssistantTextFromMessage = extracted.text;
    }
    if (extracted.thinking) {
      turn.lastAssistantThinkingFromMessage = extracted.thinking;
    }
    if (extracted.stopReason === "aborted") {
      turn.aborted = true;
    } else if (extracted.stopReason === "error") {
      turn.lastErrorMessage = extracted.errorMessage ?? "Pi turn failed";
    } else if (extracted.stopReason) {
      turn.lastErrorMessage = undefined;
    }
  }

  private flushPendingTurnBoundary(turn: ActiveTurn): void {
    if (turn.pendingBoundaryAt === undefined) return;
    const endedAt = turn.pendingBoundaryAt;
    turn.pendingBoundaryAt = undefined;
    if (turn.assistantText.length > 0) {
      turn.needsTurnTextSeparator = true;
    }
    if (turn.assistantThinking.length > 0) {
      turn.needsTurnThinkingSeparator = true;
    }
    this.emit({ type: "turn_boundary", endedAt });
  }

  private handleExtensionUiRequest(parsed: Record<string, unknown>): void {
    const method = typeof parsed.method === "string" ? parsed.method : "";
    const id = typeof parsed.id === "string" ? parsed.id : "";

    if (method === "notify" || method === "setStatus" || method === "setWidget" || method === "setTitle" || method === "set_editor_text") {
      return;
    }

    if (method === "editor") {
      if (id && this.child && this.isProcessAlive()) {
        try {
          this.writeJsonLine(this.child, { type: "extension_ui_response", id, cancelled: true });
        } catch {
          // Ignore write failures when shutting down.
        }
      }
      return;
    }

    if (method !== "confirm" && method !== "select" && method !== "input") {
      return;
    }
    if (!id) return;

    const extensionId =
      typeof parsed.extensionId === "string" && parsed.extensionId.trim()
        ? parsed.extensionId.trim()
        : "pi";

    let request: BotEngineInteractionRequest;
    if (method === "confirm") {
      const title =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title
          : "Confirmation required";
      const description =
        typeof parsed.message === "string" && parsed.message.length > 0
          ? parsed.message
          : undefined;
      request = {
        requestId: id,
        extensionId,
        kind: "confirm",
        title,
        ...(description !== undefined ? { description } : {}),
      };
    } else if (method === "select") {
      const title =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title
          : "Select an option";
      const description =
        typeof parsed.message === "string" && parsed.message.length > 0
          ? parsed.message
          : undefined;
      const options: BotEngineInteractionOption[] = [];
      if (Array.isArray(parsed.options)) {
        for (const item of parsed.options) {
          if (typeof item === "string") {
            options.push({ value: item, label: item });
          } else if (isPlainObject(item) && typeof item.value === "string") {
            const label = typeof item.label === "string" && item.label ? item.label : item.value;
            const optDescription =
              typeof item.description === "string" && item.description
                ? item.description
                : undefined;
            options.push({
              value: item.value,
              label,
              ...(optDescription !== undefined ? { description: optDescription } : {}),
            });
          }
        }
      }
      request = {
        requestId: id,
        extensionId,
        kind: "select",
        title,
        ...(description !== undefined ? { description } : {}),
        options,
      };
    } else {
      const title =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title
          : "Input required";
      const description =
        typeof parsed.placeholder === "string" && parsed.placeholder.length > 0
          ? parsed.placeholder
          : typeof parsed.message === "string" && parsed.message.length > 0
            ? parsed.message
            : undefined;
      request = {
        requestId: id,
        extensionId,
        kind: "input",
        title,
        ...(description !== undefined ? { description } : {}),
      };
    }

    this.pendingInteractions.set(id, { kind: method });
    this.emit({ type: "interaction_request", request });
  }

  private finalizeTurn(
    turn: ActiveTurn,
    outcome: "completed" | "aborted" | "error",
    errorMessage?: string,
  ): void {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) {
      this.activeTurn = null;
    }

    const finalText = turn.assistantText || turn.lastAssistantTextFromMessage;
    const finalThinking = turn.assistantThinking || turn.lastAssistantThinkingFromMessage;
    const resolvedError =
      outcome === "error"
        ? (errorMessage?.trim() || turn.lastErrorMessage || "Pi turn failed")
        : undefined;

    const persistMessages: BotCoreTranscriptMessage[] = [];
    if (outcome !== "error" && !turn.isBackground) {
      if (turn.userText) {
        persistMessages.push({
          role: "user",
          text: turn.userText,
          timestamp: turn.startedAt,
        });
      }
      for (const extra of turn.extraUserMessages) {
        if (extra.text) {
          persistMessages.push({
            role: "user",
            text: extra.text,
            timestamp: extra.timestamp,
          });
        }
      }
      if (finalText || finalThinking) {
        persistMessages.push({
          role: "assistant",
          text: finalText,
          ...(finalThinking ? { thinking: finalThinking } : {}),
          timestamp: Date.now(),
        });
      }
    }

    const finish = (): void => {
      if (outcome === "aborted" || outcome === "error") {
        for (const [toolCallId, toolName] of turn.startedToolCalls) {
          if (turn.endedToolCallIds.has(toolCallId)) continue;
          turn.endedToolCallIds.add(toolCallId);
          this.emit({
            type: "tool_end",
            toolName,
            toolCallId,
            isError: true,
            resultText: "已中止",
          });
        }
      }
      this.emit({
        type: "turn_end",
        text: finalText,
        outcome,
        ...(resolvedError !== undefined ? { errorMessage: resolvedError } : {}),
      });
      const waiters = turn.waiters.splice(0);
      if (outcome === "aborted") {
        const err = makeAbortError("已中止");
        for (const waiter of waiters) {
          waiter.reject(err);
        }
      } else if (outcome === "error") {
        const err = new Error(resolvedError ?? "Pi turn failed");
        for (const waiter of waiters) {
          waiter.reject(err);
        }
      } else {
        for (const waiter of waiters) {
          waiter.resolve(finalText);
        }
      }
    };

    if (persistMessages.length > 0) {
      void this.transcriptStore
        .appendMany(persistMessages)
        .catch(() => undefined)
        .finally(finish);
    } else {
      finish();
    }
  }

  private scheduleAbortFallback(child: ChildProcess): void {
    this.clearAbortFallbackTimer();
    this.abortFallbackTimer = setTimeout(() => {
      this.abortFallbackTimer = null;
      if (this.child === child && this.isProcessAlive()) {
        void this.forceAbortStuckChild(child);
      }
    }, ABORT_FALLBACK_KILL_MS);
    this.abortFallbackTimer.unref?.();
  }

  private forceAbortStuckChild(child: ChildProcess): Promise<void> {
    if (this.abortKillPromise) return this.abortKillPromise;
    const task = (async () => {
      await this.terminateChild(child, true);
      this.rejectAllPendingRpc(new Error("Pi process terminated after abort timeout"));
      this.resolveAllPendingInteractions();
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        turn.aborted = true;
        this.finalizeTurn(turn, "aborted");
      }
    })();
    this.abortKillPromise = task;
    return task.finally(() => {
      if (this.abortKillPromise === task) {
        this.abortKillPromise = null;
      }
    });
  }

  private clearAbortFallbackTimer(): void {
    if (this.abortFallbackTimer !== null) {
      clearTimeout(this.abortFallbackTimer);
      this.abortFallbackTimer = null;
    }
  }

  private async terminateChild(child: ChildProcess, skipStdinGrace: boolean): Promise<void> {
    this.closingChildren.add(child);
    if (this.child === child) {
      this.detachStdout?.();
      this.detachStdout = null;
      this.child = null;
      this.started = false;
      this.piIsStreaming = false;
    }

    const waitForExit = (timeoutMs: number): Promise<boolean> => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let done = false;
        const onExit = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          child.off("exit", onExit);
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", onExit);
      });
    };

    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors on already-ended pipes.
    }

    if (!skipStdinGrace) {
      if (await waitForExit(CLOSE_GRACE_MS)) return;
    }

    if (child.exitCode !== null || child.signalCode !== null) return;

    const env = this.buildSpawnEnv();
    const useTree = process.platform !== "win32" || /\.(?:cmd|bat|ps1)$/iu.test(this.childCommand);
    await stopAgentProcess(child, env, useTree).catch(() => undefined);
    if (child.pid === undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failures.
      }
    }

    if (await waitForExit(SIGKILL_GRACE_MS)) return;

    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore SIGKILL failures.
          }
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore SIGKILL failures.
        }
      }
      await waitForExit(POST_SIGKILL_WAIT_MS);
    }
  }
}
