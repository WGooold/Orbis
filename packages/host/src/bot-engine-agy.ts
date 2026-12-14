import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { record, type JsonObject } from "./acp-client.js";
import { canAutoApproveAgyTool, isAgyApprovalMode, type AgyApprovalMode } from "./agy-permissions.js";
import type {
  AgyExternalSessionCallbacks,
  AgyExternalSessionHandle,
  AgyMcpServerSpec,
  AgyRuntime,
} from "./agy-runtime.js";
import { agyOptions, type AgyOptions } from "./agy-session-options.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BOT_FOREMAN_TOOL_NAMES,
  BotEngineTranscriptStore,
  isOrbisBotMcpServerName,
  isOrbisBotMcpToolName,
  type BotEngineAdapter,
  type BotEngineCapabilities,
  type BotEngineCapabilityOption,
  type BotEngineEvent,
  type BotEngineInteractionOption,
  type BotEngineInteractionReply,
  type BotEngineInteractionRequest,
  type BotEnginePromptOptions,
} from "./bot-engine.js";
import { renderBotMcpBridgeScript } from "./bot-mcp-server.js";
import { ActivationError } from "./spawner.js";

/** Structural slice of `AgyRuntime` used by `AgyBotEngineAdapter`. */
export type AgyBotRuntime = Pick<
  AgyRuntime,
  "isReady" | "registerHiddenSessionId" | "openExternalSession"
> & {
  readonly reason?: string | undefined;
};

export interface AgyBotEngineAdapterOptions {
  botId: string;
  botHome: string;
  stateDir: string;
  mcpToken: string;
  resolveCwd: () => string;
  buildSystemPrompt: () => Promise<string>;
  /** Ensures Host's shared AgyRuntime is started and returns it (or throws if unavailable/disabled). */
  ensureAgyRuntime: () => Promise<AgyBotRuntime>;
  /** Optional sync lookup of an already-ready AgyRuntime without waking it. */
  peekAgyRuntime?: (() => AgyBotRuntime | undefined) | undefined;
  initialSessionId?: string | null | undefined;
  initialModel?: string | null | undefined;
  initialThinking?: string | null | undefined;
  initialApprovalMode?: AgyApprovalMode | undefined;
  nodeExecutable?: string | undefined;
}

const AGY_BOT_PERMISSION_MODES: readonly BotEngineCapabilityOption[] = [
  { value: "ask", label: "每次询问" },
  { value: "auto-edit", label: "自动允许编辑" },
  { value: "auto-tools", label: "自动允许工具" },
];

const MAX_PENDING_INTERACTIONS = 16;
const MAX_PERMISSION_OPTIONS = 32;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const VALID_PERMISSION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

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

const hasAgyWarning = (meta: unknown): boolean => Object.hasOwn(record(meta), "agy.security.warning");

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
 * Recognizes AGY's lazy-loaded `call_mcp_tool` invocations for Orbis's own MCP server.
 * AGY's `stepview.KindTitleAndLocations` formats `call_mcp_tool` as `title: "MCP Tool"` (or
 * `"MCP Tool <toolName>"`) while placing `{ ServerName, ToolName, Arguments }` in `rawInput`.
 * Restricting `rawInput` strictly to `call_mcp_tool`'s schema keys prevents shell/file tools
 * from spoofing `ServerName`/`ToolName`.
 */
function extractTrustedAgyCallMcpOrbisTool(
  acpTitle: string,
  rawName: string,
  rawInput: unknown,
): { serverName: string; toolName: string; arguments?: Record<string, unknown> } | undefined {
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
  if (!BOT_FOREMAN_TOOL_NAMES.has(toolName) && !isOrbisBotMcpToolName(toolName)) {
    return undefined;
  }
  if (acpTitle.startsWith("MCP Tool ")) {
    const titleSuffix = acpTitle.slice("MCP Tool ".length).trim();
    if (titleSuffix && titleSuffix !== toolName && !isOrbisBotMcpToolName(titleSuffix)) {
      return undefined;
    }
  }

  const args = parseRawInputObject(obj.Arguments ?? obj.arguments);
  return { serverName, toolName, ...(args ? { arguments: args } : {}) };
}

function isAgyOrbisMcpSentenceTitle(acpTitle: string, rawInput: unknown): boolean {
  const match = AGY_MCP_SENTENCE_RE.exec(acpTitle.trim());
  if (!match) return false;
  const tool = (match[1] ?? match[3] ?? "").trim();
  const server = (match[2] ?? match[4] ?? "").trim();
  if (!tool || !server || !isOrbisBotMcpServerName(server)) return false;
  if (!BOT_FOREMAN_TOOL_NAMES.has(tool) && !isOrbisBotMcpToolName(tool)) return false;
  const inputObj = parseRawInputObject(rawInput);
  if (inputObj && Object.keys(inputObj).some((key) => NON_MCP_INPUT_KEYS.has(key))) {
    return false;
  }
  return true;
}

type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

interface ParsedPermissionOption {
  optionId: string;
  label: string;
  kind: PermissionOptionKind;
  meta: unknown;
}

interface PendingInteraction {
  readonly requestId: string;
  readonly toolCallId: string | undefined;
  readonly optionIds: ReadonlySet<string>;
  readonly allowOptionId: string | undefined;
  readonly rejectOptionId: string | undefined;
  readonly resolve: (result: JsonObject) => void;
}

interface TrackedTool {
  toolName: string;
  acpTitle: string;
  kind: string | undefined;
  rawInput: Record<string, unknown> | undefined;
  ended: boolean;
}

interface ActiveTurn {
  text: string;
  thinking: string;
  aborted: boolean;
  disconnectedReason: string | null;
  discardTranscript: boolean;
  readonly tools: Map<string, TrackedTool>;
  readonly rejectOnDisconnect: (reason: string) => void;
}

function clippedToolName(title: unknown): string {
  if (typeof title !== "string") return "";
  const trimmed = title.trim();
  if (!trimmed) return "";
  // Keep UTF-8 <= 256 bytes and UTF-16 <= 160 code units without splitting surrogate pairs.
  let bytes = 0;
  let chars = 0;
  let end = 0;
  for (const char of trimmed) {
    const size = Buffer.byteLength(char, "utf8");
    if (chars + char.length > 160 || bytes + size > 256) break;
    chars += char.length;
    bytes += size;
    end += char.length;
  }
  return trimmed.slice(0, end).trim();
}

function extractToolArgs(update: JsonObject): Record<string, unknown> | undefined {
  const candidates = [update.rawInput, update.input, update.arguments];
  for (const candidate of candidates) {
    if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
      const obj = candidate as Record<string, unknown>;
      if (Object.keys(obj).length > 0) return obj;
    }
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("{")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Fall through to wrap raw input string
        }
      }
      return { input: trimmed.slice(0, 2048) };
    }
  }
  return undefined;
}

function extractTextFromContentArray(items: readonly unknown[]): string | undefined {
  const parts: string[] = [];
  for (const item of items) {
    const block = record(item);
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === "content") {
      const inner = record(block.content);
      if (inner.type === "text" && typeof inner.text === "string" && inner.text.trim()) {
        parts.push(inner.text.trim());
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function extractToolResultText(update: JsonObject): string | undefined {
  const rawOutput = update.rawOutput;
  if (typeof rawOutput === "string") {
    const trimmed = rawOutput.trim();
    if (trimmed) return trimmed.slice(0, 4096);
  } else if (Array.isArray(rawOutput)) {
    const extracted = extractTextFromContentArray(rawOutput);
    if (extracted) return extracted.slice(0, 4096);
  } else if (rawOutput !== null && typeof rawOutput === "object") {
    const obj = record(rawOutput);
    if (Array.isArray(obj.content)) {
      const extracted = extractTextFromContentArray(obj.content);
      if (extracted) return extracted.slice(0, 4096);
    }
    if (typeof obj.text === "string" && obj.text.trim()) {
      return obj.text.trim().slice(0, 4096);
    }
    if (typeof obj.output === "string" && obj.output.trim()) {
      return obj.output.trim().slice(0, 4096);
    }
    try {
      const serialized = JSON.stringify(rawOutput);
      if (serialized && serialized !== "{}") return serialized.slice(0, 4096);
    } catch {
      // Ignore unserializable output
    }
  }

  if (Array.isArray(update.content)) {
    const extracted = extractTextFromContentArray(update.content);
    if (extracted) return extracted.slice(0, 4096);
  }
  return undefined;
}

function defaultPermissionOptionLabel(kind: PermissionOptionKind): string {
  switch (kind) {
    case "allow_once":
      return "允许一次";
    case "allow_always":
      return "始终允许";
    case "reject_once":
      return "拒绝一次";
    case "reject_always":
      return "始终拒绝";
  }
}

function parsePermissionOptions(rawOptions: unknown): ParsedPermissionOption[] | undefined {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0 || rawOptions.length > MAX_PERMISSION_OPTIONS) {
    return undefined;
  }
  const seenIds = new Set<string>();
  const parsed: ParsedPermissionOption[] = [];
  for (const item of rawOptions) {
    const row = record(item);
    const optionId = row.optionId;
    const kind = row.kind;
    if (typeof optionId !== "string" || !optionId.trim() || optionId.length > 512 || seenIds.has(optionId)) {
      return undefined;
    }
    seenIds.add(optionId);
    if (typeof kind !== "string" || !VALID_PERMISSION_KINDS.has(kind)) {
      continue;
    }
    const typedKind = kind as PermissionOptionKind;
    const label =
      typeof row.name === "string" && row.name.trim()
        ? row.name.trim().slice(0, 120)
        : defaultPermissionOptionLabel(typedKind);
    parsed.push({
      optionId,
      label,
      kind: typedKind,
      meta: row._meta,
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function formatPermissionDescription(toolCall: JsonObject, trackedKind?: string): string | undefined {
  const rawInput = toolCall.rawInput;
  if (typeof rawInput === "string" && rawInput.trim()) {
    return rawInput.trim().slice(0, 1024);
  }
  if (rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const inputObj = record(rawInput);
    if (typeof inputObj.command === "string" && inputObj.command.trim()) {
      return inputObj.command.trim().slice(0, 1024);
    }
    if (typeof inputObj.path === "string" && inputObj.path.trim()) {
      return inputObj.path.trim().slice(0, 1024);
    }
    try {
      const serialized = JSON.stringify(rawInput);
      if (serialized && serialized !== "{}") return serialized.slice(0, 1024);
    } catch {
      // Ignore unserializable rawInput
    }
  }
  if (typeof toolCall.description === "string" && toolCall.description.trim()) {
    return toolCall.description.trim().slice(0, 1024);
  }
  const kind = typeof toolCall.kind === "string" && toolCall.kind.trim() ? toolCall.kind.trim() : trackedKind;
  return kind ? kind.slice(0, 128) : undefined;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function cancelPermissionResult(): JsonObject {
  return { outcome: { outcome: "cancelled" } };
}

function selectPermissionResult(optionId: string): JsonObject {
  return { outcome: { outcome: "selected", optionId } };
}

function makeAbortError(message = "已中止"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * Headless Antigravity (AGY) BotEngineAdapter backed by Host's shared `AgyRuntime`
 * external ACP channel and a per-Bot stdio MCP bridge script (`<botHome>/bin/orbis-bot-mcp.cjs`).
 */
export class AgyBotEngineAdapter implements BotEngineAdapter {
  readonly kind = "agy" as const;
  readonly #options: AgyBotEngineAdapterOptions;
  readonly #transcript: BotEngineTranscriptStore;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();
  readonly #pendingInteractions = new Map<string, PendingInteraction>();

  #handle: AgyExternalSessionHandle | null = null;
  #openingSession: Promise<AgyExternalSessionHandle> | null = null;
  #sessionGeneration = 0;
  #engineSessionId: string | null;
  #configOptions: AgyOptions = {};
  #preferredModel: string | null;
  #preferredThinking: string | null;
  #approvalMode: AgyApprovalMode;
  #preambleInjectedForSessionId: string | null = null;
  #lastPromptDigest: string | null = null;
  #promptInFlight = false;
  #abortRequestedBeforeTurn = false;
  #activeTurn: ActiveTurn | null = null;
  #lastError: string | undefined;
  #closed = false;

  constructor(options: AgyBotEngineAdapterOptions) {
    this.#options = options;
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

  subscribe(listener: (event: BotEngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: BotEngineEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber exceptions
      }
    }
  }

  #emitCapabilities(): void {
    this.#emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  isRunning(): boolean {
    return this.#promptInFlight;
  }

  getEngineSessionId(): string | null {
    return this.#engineSessionId;
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    // ACP exposes its catalog only on attachment. Share the hidden Bot session
    // with the first prompt; never create a throwaway conversation or send text.
    if (!this.#closed && !this.#handle) {
      const generation = this.#sessionGeneration;
      try {
        await this.#ensureSession();
      } catch (error) {
        if (!this.#closed && generation === this.#sessionGeneration) {
          this.#lastError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    if (this.#handle && !this.#configOptions.model && !this.#configOptions.thinking) {
      this.#configOptions = this.#handle.configOptions ?? this.#configOptions;
    }
    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const modelOpt = this.#configOptions.model;
    const thinkingOpt = this.#configOptions.thinking;

    const models: BotEngineCapabilityOption[] | undefined = modelOpt?.choices.map((choice) => ({
      value: choice.value,
      label: choice.label,
      ...(choice.description ? { description: choice.description } : {}),
    }));
    const thinkingLevels: BotEngineCapabilityOption[] | undefined = thinkingOpt?.choices.map((choice) => ({
      value: choice.value,
      label: choice.label,
      ...(choice.description ? { description: choice.description } : {}),
    }));

    const currentModel = modelOpt?.current ?? this.#preferredModel ?? null;
    const matchedModelChoice = modelOpt?.choices.find((choice) => choice.value === currentModel);
    const modelLabel = matchedModelChoice?.label ?? currentModel ?? null;
    const currentModelInfo =
      currentModel !== null
        ? {
            provider: "agy",
            id: currentModel,
            ...(modelLabel ? { name: modelLabel } : {}),
          }
        : null;
    const currentThinking = thinkingOpt?.current ?? this.#preferredThinking ?? null;

    const peeked = this.#options.peekAgyRuntime?.();
    const runtimeReady = peeked?.isReady() ?? false;
    let ready: boolean;
    let unavailableReason: string | undefined;
    if (this.#closed) {
      ready = false;
      unavailableReason = "engine_closed";
    } else if (this.#handle) {
      ready = true;
    } else if (this.#options.peekAgyRuntime !== undefined) {
      ready = runtimeReady && !this.#lastError;
      if (!ready) {
        unavailableReason =
          this.#lastError ?? (peeked?.reason?.trim() || undefined) ?? "Antigravity CLI 未就绪";
      }
    } else if (this.#lastError) {
      ready = false;
      unavailableReason = this.#lastError;
    } else {
      // Pending lazy init — no peekAgyRuntime probe provided.
      ready = true;
    }

    return {
      ...(models !== undefined ? { models } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      permissionModes: AGY_BOT_PERMISSION_MODES.map((mode) => ({ ...mode })),
      currentModel,
      currentModelInfo,
      currentThinking,
      currentPermissionMode: this.#approvalMode,
      modelLabel,
      ready,
      ...(!ready && unavailableReason ? { unavailableReason } : {}),
    };
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.#transcript.read();
  }

  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    if (this.#closed) throw new Error("engine_closed");
    if (this.#promptInFlight) throw new Error("agent_busy");
    this.#promptInFlight = true;
    this.#abortRequestedBeforeTurn = false;

    const userTimestamp = Date.now();
    const userTranscriptText =
      options?.isBackground && options.displayUserText === undefined
        ? ""
        : (options?.displayUserText ?? text);

    let handle: AgyExternalSessionHandle;
    try {
      handle = await this.#ensureSession();
    } catch (error) {
      this.#promptInFlight = false;
      const message = error instanceof Error ? error.message : String(error);
      this.#lastError = message || "agy_unavailable";
      if (!this.#closed) {
        this.#emitCapabilities();
      }
      throw error instanceof Error ? error : new Error(this.#lastError);
    }

    let rejectDisconnect!: (error: Error) => void;
    const disconnectRace = new Promise<never>((resolve, reject) => {
      void resolve;
      rejectDisconnect = reject;
    });
    // Prevent unhandled rejection if disconnectRace rejects before Promise.race attaches.
    disconnectRace.catch(() => {});

    const turn: ActiveTurn = {
      text: "",
      thinking: "",
      aborted: this.#abortRequestedBeforeTurn,
      disconnectedReason: null,
      discardTranscript: false,
      tools: new Map(),
      rejectOnDisconnect: (reason: string) => {
        rejectDisconnect(new Error(reason));
      },
    };
    this.#activeTurn = turn;
    this.#emit({ type: "turn_start" });

    let promptSent = false;
    let promptDigest: string | null = null;
    let turnEndEmitted = false;

    const finishAborted = async (reason = "已中止"): Promise<never> => {
      this.#cancelAllPendingInteractions();
      if (promptSent && this.#handle === handle && !turn.discardTranscript && promptDigest !== null) {
        this.#preambleInjectedForSessionId = handle.sessionId;
        this.#lastPromptDigest = promptDigest;
      }
      if (!turn.discardTranscript && !this.#closed && (turn.text.length > 0 || turn.thinking.length > 0)) {
        await this.#persistTurnTranscript(userTranscriptText, userTimestamp, turn.text, turn.thinking);
      }
      if (!turnEndEmitted) {
        turnEndEmitted = true;
        this.#emitUnendedToolEnds(turn);
        this.#emit({ type: "turn_end", text: turn.text, outcome: "aborted" });
      }
      throw makeAbortError(reason);
    };

    try {
      if (turn.aborted) {
        return await finishAborted();
      }

      const systemPrompt = (await this.#options.buildSystemPrompt()).trim();
      promptDigest = sha256Hex(systemPrompt);

      if (turn.aborted) {
        return await finishAborted();
      }
      if (turn.disconnectedReason !== null) {
        throw new Error(turn.disconnectedReason);
      }

      let effectivePrompt = text;
      if (systemPrompt.length > 0) {
        if (this.#preambleInjectedForSessionId !== handle.sessionId) {
          effectivePrompt = `[Orbis Bot 系统背景]\n${systemPrompt}\n[/Orbis Bot 系统背景]\n\n${text}`;
        } else if (promptDigest !== this.#lastPromptDigest) {
          effectivePrompt = `[Orbis Bot 背景已更新]\n${systemPrompt}\n[/Orbis Bot 背景已更新]\n\n${text}`;
        }
      }

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text", text: effectivePrompt }];
      if (options?.images && options.images.length > 0) {
        for (const img of options.images) {
          content.push({
            type: "image",
            data: img.data,
            mimeType: img.mimeType,
          });
        }
      }

      promptSent = true;
      const promptPromise = handle.prompt(content);
      // Avoid unhandled rejection if disconnectRace settles first.
      promptPromise.catch(() => {});
      const result = record(await Promise.race([promptPromise, disconnectRace]));

      if (this.#handle === handle && !turn.discardTranscript) {
        this.#preambleInjectedForSessionId = handle.sessionId;
        this.#lastPromptDigest = promptDigest;
      }

      this.#cancelAllPendingInteractions();

      const stopReason = typeof result.stopReason === "string" ? result.stopReason : "end_turn";
      if (turn.aborted || stopReason === "cancelled") {
        return await finishAborted();
      }

      if (!turn.discardTranscript && !this.#closed) {
        await this.#persistTurnTranscript(userTranscriptText, userTimestamp, turn.text, turn.thinking);
      }
      turnEndEmitted = true;
      this.#emit({ type: "turn_end", text: turn.text, outcome: "completed" });
      return turn.text;
    } catch (error) {
      if (turnEndEmitted) {
        throw error;
      }
      this.#cancelAllPendingInteractions();
      if (turn.aborted) {
        return await finishAborted(turn.disconnectedReason ?? "已中止");
      }

      const errorMessage =
        turn.disconnectedReason ?? (error instanceof Error ? error.message : String(error));
      const normalizedError = errorMessage.trim() || "agy_prompt_failed";
      turnEndEmitted = true;
      this.#emitUnendedToolEnds(turn);
      this.#emit({ type: "turn_end", text: turn.text, outcome: "error", errorMessage: normalizedError });
      throw error instanceof Error ? error : new Error(normalizedError);
    } finally {
      this.#cancelAllPendingInteractions();
      if (this.#activeTurn === turn) {
        this.#activeTurn = null;
      }
      this.#promptInFlight = false;
      this.#abortRequestedBeforeTurn = false;
    }
  }

  async abort(): Promise<void> {
    const turn = this.#activeTurn;
    if (turn) {
      turn.aborted = true;
    } else if (this.#promptInFlight) {
      this.#abortRequestedBeforeTurn = true;
    }
    this.#cancelAllPendingInteractions();
    try {
      this.#handle?.cancel();
    } catch {
      // Ignore cancel errors if transport is already closed
    }
  }

  async setModel(modelValue: string): Promise<void> {
    if (this.#closed) throw new Error("engine_closed");
    const trimmed = modelValue.trim();
    if (!trimmed) {
      this.#preferredModel = null;
      this.#emitCapabilities();
      return;
    }
    const handle = this.#handle;
    if (!handle) {
      this.#preferredModel = trimmed;
      this.#emitCapabilities();
      return;
    }
    const modelOpt = this.#configOptions.model ?? handle.configOptions.model;
    if (!modelOpt) {
      throw new Error("AGY session does not expose a model selector");
    }
    if (modelOpt.current !== trimmed) {
      const updated = await handle.setConfigOption(modelOpt.id, trimmed);
      if (this.#handle !== handle) return;
      this.#configOptions = updated ?? handle.configOptions ?? this.#configOptions;
    }
    this.#preferredModel = this.#configOptions.model?.current ?? trimmed;
    this.#emitCapabilities();
  }

  async setThinkingLevel(level: string): Promise<void> {
    if (this.#closed) throw new Error("engine_closed");
    const trimmed = level.trim();
    if (!trimmed) {
      this.#preferredThinking = null;
      this.#emitCapabilities();
      return;
    }
    const handle = this.#handle;
    if (!handle) {
      this.#preferredThinking = trimmed;
      this.#emitCapabilities();
      return;
    }
    const thinkingOpt = this.#configOptions.thinking ?? handle.configOptions.thinking;
    if (!thinkingOpt) {
      throw new Error("AGY session does not expose a thinking selector");
    }
    if (thinkingOpt.current !== trimmed) {
      const updated = await handle.setConfigOption(thinkingOpt.id, trimmed);
      if (this.#handle !== handle) return;
      this.#configOptions = updated ?? handle.configOptions ?? this.#configOptions;
    }
    this.#preferredThinking = this.#configOptions.thinking?.current ?? trimmed;
    this.#emitCapabilities();
  }

  async setPermissionMode(mode: string): Promise<void> {
    if (this.#closed) throw new Error("engine_closed");
    const trimmed = mode.trim();
    if (!isAgyApprovalMode(trimmed)) {
      throw new Error(`invalid_agy_approval_mode: ${mode}`);
    }
    this.#approvalMode = trimmed;
    this.#emitCapabilities();
  }

  async respondInteraction(requestId: string, reply: BotEngineInteractionReply): Promise<boolean> {
    const pending = this.#pendingInteractions.get(requestId);
    if (!pending) return false;

    let outcome: JsonObject;
    if (reply.decision === "cancel") {
      outcome = cancelPermissionResult();
    } else if (reply.decision === "select") {
      if (!pending.optionIds.has(reply.value)) return false;
      outcome = selectPermissionResult(reply.value);
    } else if (reply.decision === "confirm") {
      const chosen = reply.confirmed ? pending.allowOptionId : pending.rejectOptionId;
      outcome = chosen ? selectPermissionResult(chosen) : cancelPermissionResult();
    } else {
      return false;
    }

    this.#pendingInteractions.delete(requestId);
    pending.resolve(outcome);
    this.#emit({ type: "interaction_resolved", requestId });
    return true;
  }

  async resetSession(): Promise<void> {
    this.#sessionGeneration += 1;
    const turn = this.#activeTurn;
    if (turn) {
      turn.aborted = true;
      turn.discardTranscript = true;
    }
    this.#cancelAllPendingInteractions();
    const handle = this.#handle;
    this.#handle = null;
    this.#openingSession = null;
    this.#engineSessionId = null;
    this.#preambleInjectedForSessionId = null;
    this.#lastPromptDigest = null;
    this.#configOptions = {};
    this.#lastError = undefined;
    if (handle) {
      if (turn) {
        try {
          handle.cancel();
        } catch {
          // Ignore cancel errors during reset
        }
      }
      await handle.close().catch(() => {});
    }
    if (turn) {
      turn.rejectOnDisconnect("session_reset");
    }
    await this.#transcript.clear();
    if (!this.#closed) {
      this.#emitCapabilities();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#sessionGeneration += 1;
    const turn = this.#activeTurn;
    if (turn) {
      turn.aborted = true;
      turn.discardTranscript = true;
    }
    this.#cancelAllPendingInteractions();
    const handle = this.#handle;
    this.#handle = null;
    this.#openingSession = null;
    this.#listeners.clear();
    if (handle) {
      if (turn) {
        try {
          handle.cancel();
        } catch {
          // Ignore cancel errors during close
        }
      }
      await handle.close().catch(() => {});
    }
    if (turn) {
      turn.rejectOnDisconnect("engine_closed");
    }
  }

  async #ensureSession(): Promise<AgyExternalSessionHandle> {
    if (this.#closed) throw new Error("engine_closed");
    if (this.#openingSession) return this.#openingSession;
    if (this.#handle) return this.#handle;

    const openTask = this.#openSession();
    this.#openingSession = openTask;
    try {
      return await openTask;
    } finally {
      if (this.#openingSession === openTask) {
        this.#openingSession = null;
      }
    }
  }

  async #openSession(): Promise<AgyExternalSessionHandle> {
    const generation = this.#sessionGeneration;
    const assertCurrent = (): void => {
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

    const cwd = this.#options.resolveCwd();
    const openAttempt = async (sessionId?: string): Promise<AgyExternalSessionHandle> => {
      let boundHandle: AgyExternalSessionHandle | null = null;
      let stale = false;
      // ACP can invoke callbacks before openExternalSession returns its handle.
      const obsolete = () => this.#closed || this.#sessionGeneration !== generation ||
        stale || (boundHandle !== null && this.#handle !== boundHandle);
      const callbacks: AgyExternalSessionCallbacks = {
        onUpdate: (update) => {
          if (obsolete()) return;
          this.#handleUpdate(update);
        },
        onRequest: (method, params) => {
          if (obsolete()) {
            return Promise.resolve(
              method === "session/request_permission" ? cancelPermissionResult() : { action: "cancel" },
            );
          }
          return this.#handleRequest(method, params);
        },
        onDisconnect: (reason) => {
          if (obsolete()) return;
          this.#handleDisconnect(reason);
        },
      };

      try {
        const opened = await runtime.openExternalSession({
          cwd,
          ...(sessionId ? { sessionId } : {}),
          mcpServers,
          suppressLoadReplay: true,
          callbacks,
        });
        if (this.#closed || this.#sessionGeneration !== generation) {
          stale = true;
          await opened.close().catch(() => {});
          assertCurrent();
        }
        boundHandle = opened;
        return opened;
      } catch (error) {
        stale = true;
        throw error;
      }
    };

    let handle: AgyExternalSessionHandle;
    const savedSessionId = this.#engineSessionId;
    if (savedSessionId) {
      runtime.registerHiddenSessionId(savedSessionId);
      try {
        handle = await openAttempt(savedSessionId);
      } catch (error) {
        if (
          this.#closed ||
          this.#sessionGeneration !== generation ||
          (error instanceof ActivationError && error.code === "cwd_missing") ||
          !runtime.isReady()
        ) {
          throw error;
        }
        // Saved session is stale or unavailable in AGY; cleanly fall back to a fresh session.
        this.#preambleInjectedForSessionId = null;
        this.#lastPromptDigest = null;
        handle = await openAttempt(undefined);
      }
    } else {
      handle = await openAttempt(undefined);
    }

    assertCurrent();
    this.#handle = handle;
    this.#engineSessionId = handle.sessionId;
    this.#configOptions = handle.configOptions ?? {};
    this.#lastError = undefined;
    runtime.registerHiddenSessionId(handle.sessionId);

    this.#emit({ type: "session_bound", engineSessionId: handle.sessionId });
    await this.#applyInitialPreferences(handle);
    if (this.#handle === handle && !this.#closed) {
      this.#emitCapabilities();
    }
    return handle;
  }

  async #applyInitialPreferences(handle: AgyExternalSessionHandle): Promise<void> {
    if (this.#preferredModel && this.#configOptions.model) {
      const modelOpt = this.#configOptions.model;
      if (
        modelOpt.current !== this.#preferredModel &&
        modelOpt.choices.some((choice) => choice.value === this.#preferredModel)
      ) {
        try {
          const updated = await handle.setConfigOption(modelOpt.id, this.#preferredModel);
          if (this.#handle !== handle) return;
          this.#configOptions = updated ?? handle.configOptions ?? this.#configOptions;
        } catch {
          // Ignore stale/rejected saved model preference on session open
        }
      }
    }

    if (this.#preferredThinking && this.#configOptions.thinking) {
      const thinkingOpt = this.#configOptions.thinking;
      if (
        thinkingOpt.current !== this.#preferredThinking &&
        thinkingOpt.choices.some((choice) => choice.value === this.#preferredThinking)
      ) {
        try {
          const updated = await handle.setConfigOption(thinkingOpt.id, this.#preferredThinking);
          if (this.#handle !== handle) return;
          this.#configOptions = updated ?? handle.configOptions ?? this.#configOptions;
        } catch {
          // Ignore stale/rejected saved thinking preference on session open
        }
      }
    }
  }

  async #writeMcpBridgeScript(): Promise<string> {
    const mcpBridgePath = join(this.#options.botHome, "bin", "orbis-bot-mcp.cjs");
    const script = renderBotMcpBridgeScript({
      botId: this.#options.botId,
      mcpToken: this.#options.mcpToken,
      stateDir: this.#options.stateDir,
    });
    await mkdir(dirname(mcpBridgePath), { recursive: true, mode: 0o700 });
    await writeFile(mcpBridgePath, script, { encoding: "utf8", mode: 0o700 });
    await chmod(mcpBridgePath, 0o700).catch(() => {});
    return mcpBridgePath;
  }

  async #persistTurnTranscript(
    userText: string,
    userTimestamp: number,
    assistantText: string,
    assistantThinking: string,
  ): Promise<void> {
    const records: BotCoreTranscriptMessage[] = [];
    if (userText) {
      records.push({ role: "user", text: userText, timestamp: userTimestamp });
    }
    if (assistantText || assistantThinking) {
      records.push({
        role: "assistant",
        text: assistantText,
        ...(assistantThinking ? { thinking: assistantThinking } : {}),
        timestamp: Date.now(),
      });
    }
    if (records.length > 0) {
      await this.#transcript.appendMany(records).catch(() => {});
    }
  }

  #handleUpdate(update: JsonObject): void {
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      const parsed = agyOptions(update.configOptions);
      if (parsed) {
        this.#configOptions = parsed;
        this.#emitCapabilities();
      }
      return;
    }

    const turn = this.#activeTurn;
    if (!turn) return;

    if (kind === "agent_message_chunk") {
      const content = record(update.content);
      if (content.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        turn.text += content.text;
        this.#emit({ type: "text_delta", delta: content.text });
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = record(update.content);
      if (content.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        turn.thinking += content.text;
        this.#emit({ type: "thinking_delta", delta: content.text });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.#handleToolUpdate(turn, update, kind);
    }
  }

  #emitUnendedToolEnds(turn: ActiveTurn): void {
    for (const [toolCallId, tracked] of turn.tools) {
      if (tracked.ended) continue;
      tracked.ended = true;
      this.#emit({
        type: "tool_end",
        toolName: tracked.toolName,
        toolCallId,
        isError: true,
        resultText: "已中止",
      });
    }
  }

  #handleToolUpdate(turn: ActiveTurn, update: JsonObject, kind: "tool_call" | "tool_call_update"): void {
    if (typeof update.toolCallId !== "string" || !update.toolCallId || update.toolCallId.length > 512) {
      return;
    }
    const toolCallId = update.toolCallId;
    const clipped = clippedToolName(update.title);
    const updateKind =
      typeof update.kind === "string" && update.kind.length > 0 && update.kind.length <= 32
        ? update.kind
        : undefined;
    const status = typeof update.status === "string" ? update.status : undefined;
    const isTerminal = status !== undefined && TERMINAL_TOOL_STATUSES.has(status);
    const rawInputObj = parseRawInputObject(update.rawInput ?? update.input ?? update.arguments);
    const orbisMcpCall = extractTrustedAgyCallMcpOrbisTool(clipped, "", rawInputObj);

    let tracked = turn.tools.get(toolCallId);
    if (kind === "tool_call" && !tracked) {
      const toolName =
        orbisMcpCall?.toolName || clipped || (updateKind ? clippedToolName(updateKind) : "") || "Antigravity CLI";
      tracked = { toolName, acpTitle: clipped, kind: updateKind, rawInput: rawInputObj, ended: false };
      turn.tools.set(toolCallId, tracked);
      const args = orbisMcpCall?.arguments ?? extractToolArgs(update);
      this.#emit({
        type: "tool_start",
        toolName,
        toolCallId,
        ...(args ? { args } : {}),
      });
    } else if (tracked) {
      if (clipped) {
        tracked.acpTitle = clipped;
        tracked.toolName = orbisMcpCall?.toolName || clipped;
      } else if (orbisMcpCall?.toolName) {
        tracked.toolName = orbisMcpCall.toolName;
      }
      if (updateKind !== undefined) tracked.kind = updateKind;
      if (rawInputObj !== undefined) tracked.rawInput = rawInputObj;
    } else if (isTerminal) {
      const toolName =
        orbisMcpCall?.toolName || clipped || (updateKind ? clippedToolName(updateKind) : "") || "Antigravity CLI";
      tracked = { toolName, acpTitle: clipped, kind: updateKind, rawInput: rawInputObj, ended: false };
      turn.tools.set(toolCallId, tracked);
      const args = orbisMcpCall?.arguments ?? extractToolArgs(update);
      this.#emit({
        type: "tool_start",
        toolName,
        toolCallId,
        ...(args ? { args } : {}),
      });
    }

    if (isTerminal) {
      this.#cancelPendingInteractionsForToolCall(toolCallId);
    }

    if (isTerminal && tracked && !tracked.ended) {
      tracked.ended = true;
      const resultText = extractToolResultText(update);
      this.#emit({
        type: "tool_end",
        toolName: tracked.toolName,
        toolCallId,
        isError: status !== "completed",
        ...(resultText ? { resultText } : {}),
      });
    }
  }

  #handleRequest(method: string, params: JsonObject): Promise<unknown> {
    if (method !== "session/request_permission") {
      return Promise.resolve({ action: "cancel" });
    }
    return this.#handlePermissionRequest(params);
  }

  #handlePermissionRequest(params: JsonObject): Promise<JsonObject> {
    if (this.#closed) {
      return Promise.resolve(cancelPermissionResult());
    }

    const parsedOptions = parsePermissionOptions(params.options);
    if (!parsedOptions) {
      return Promise.resolve(cancelPermissionResult());
    }

    const toolCall = record(params.toolCall);
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
    const tracked = toolCallId ? this.#activeTurn?.tools.get(toolCallId) : undefined;

    // Inspect trusted ACP toolCall title/name, plus strictly validated AGY `call_mcp_tool`
    // payloads (`title: "MCP Tool"` with schema-exact `{ ServerName, ToolName, Arguments }`).
    const rawTitle = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
    const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
    const effectiveTitle = rawTitle || tracked?.acpTitle || "";
    const effectiveRawInput = toolCall.rawInput !== undefined ? toolCall.rawInput : tracked?.rawInput;
    const candidateNames = [rawTitle, rawName, tracked?.acpTitle ?? "", tracked?.toolName ?? ""];
    const isOrbisMcpTool =
      !toolCallId?.startsWith("interaction_") &&
      (candidateNames.some((name) => name.length > 0 && isOrbisBotMcpToolName(name)) ||
        extractTrustedAgyCallMcpOrbisTool(effectiveTitle, rawName, effectiveRawInput) !== undefined ||
        isAgyOrbisMcpSentenceTitle(effectiveTitle, effectiveRawInput));

    const allowOnceOptions = parsedOptions.filter((opt) => opt.kind === "allow_once");
    const firstAllowOnce = allowOnceOptions[0];
    const hasSecurityWarning =
      hasAgyWarning(params._meta) ||
      hasAgyWarning(toolCall._meta) ||
      (firstAllowOnce !== undefined && hasAgyWarning(firstAllowOnce.meta));

    // Never auto-select persistent allow_always (if no allow_once exists, forward to the user).
    if (isOrbisMcpTool && firstAllowOnce !== undefined && !hasSecurityWarning) {
      return Promise.resolve(selectPermissionResult(firstAllowOnce.optionId));
    }

    if (
      allowOnceOptions.length === 1 &&
      firstAllowOnce !== undefined &&
      canAutoApproveAgyTool(this.#approvalMode, params, firstAllowOnce.meta, tracked?.kind)
    ) {
      return Promise.resolve(selectPermissionResult(firstAllowOnce.optionId));
    }

    if (this.#pendingInteractions.size >= MAX_PENDING_INTERACTIONS) {
      return Promise.resolve(cancelPermissionResult());
    }

    // Prefer one-shot options (matching agy-approval.ts) so users are not steered into permanent grants.
    const oneShotOptions = parsedOptions.filter(
      (opt) => opt.kind === "allow_once" || opt.kind === "reject_once",
    );
    const visibleOptions = oneShotOptions.length > 0 ? oneShotOptions : parsedOptions;
    const visibleAllowOption =
      visibleOptions.find((opt) => opt.kind === "allow_once") ??
      visibleOptions.find((opt) => opt.kind === "allow_always");
    const visibleRejectOption =
      visibleOptions.find((opt) => opt.kind === "reject_once") ??
      visibleOptions.find((opt) => opt.kind === "reject_always");

    const requestId = randomUUID();
    const rawKind = typeof toolCall.kind === "string" && toolCall.kind.trim() ? toolCall.kind.trim() : tracked?.kind;
    const title = (rawTitle || rawName || tracked?.toolName || (rawKind ? `Antigravity (${rawKind})` : "Antigravity CLI")).slice(
      0,
      512,
    );
    const description = formatPermissionDescription(toolCall, tracked?.kind);
    const interactionOptions: BotEngineInteractionOption[] = visibleOptions.map((opt) => ({
      value: opt.optionId,
      label: opt.label,
    }));

    const request: BotEngineInteractionRequest = {
      requestId,
      extensionId: "agy",
      kind: "select",
      title,
      ...(description ? { description } : {}),
      options: interactionOptions,
    };

    return new Promise<JsonObject>((resolve) => {
      this.#pendingInteractions.set(requestId, {
        requestId,
        toolCallId,
        optionIds: new Set(visibleOptions.map((opt) => opt.optionId)),
        allowOptionId: visibleAllowOption?.optionId,
        rejectOptionId: visibleRejectOption?.optionId,
        resolve,
      });
      this.#emit({ type: "interaction_request", request });
    });
  }

  #cancelPendingInteractionsForToolCall(toolCallId: string): void {
    if (this.#pendingInteractions.size === 0) return;
    const matching: PendingInteraction[] = [];
    for (const [requestId, entry] of this.#pendingInteractions) {
      if (entry.toolCallId !== toolCallId) continue;
      this.#pendingInteractions.delete(requestId);
      matching.push(entry);
    }
    for (const entry of matching) {
      entry.resolve(cancelPermissionResult());
      this.#emit({ type: "interaction_resolved", requestId: entry.requestId });
    }
  }

  #cancelAllPendingInteractions(): void {
    if (this.#pendingInteractions.size === 0) return;
    const entries = [...this.#pendingInteractions.values()];
    this.#pendingInteractions.clear();
    for (const entry of entries) {
      entry.resolve(cancelPermissionResult());
      this.#emit({ type: "interaction_resolved", requestId: entry.requestId });
    }
  }

  #handleDisconnect(reason: string): void {
    const message = reason.trim() || "Antigravity CLI 已断开";
    this.#handle = null;
    this.#lastError = message;
    this.#cancelAllPendingInteractions();
    const turn = this.#activeTurn;
    if (turn) {
      turn.disconnectedReason = message;
      turn.rejectOnDisconnect(message);
    }
    if (!this.#closed) {
      this.#emitCapabilities();
    }
  }
}
