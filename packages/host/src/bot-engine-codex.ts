import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { agentInvocation, stopAgentProcess, type AgentCommand } from "./agent-command.js";
import { CODEX_STARTUP_ARGS, codexWorkspaceApprovalArgs } from "./agent-startup.js";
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
import { renderBotMcpBridgeScript } from "./bot-mcp-server.js";
import { resolveCodexCommand } from "./codex-daemon.js";
import { codexTerminalEnvironment } from "./codex-terminal-environment.js";

export type CodexBotPermissionMode = "workspace-write" | "read-only" | "full-access";

interface CodexPermissionPreset {
  readonly value: CodexBotPermissionMode;
  readonly label: string;
  readonly description: string;
  readonly sandbox: "workspace-write" | "read-only" | "danger-full-access";
  readonly sandboxPolicyType: "workspaceWrite" | "readOnly" | "dangerFullAccess";
  readonly approvalPolicy: "on-request" | "never";
}

const CODEX_PERMISSION_PRESETS: readonly CodexPermissionPreset[] = [
  {
    value: "workspace-write",
    label: "工作区写入",
    description: "允许修改工作目录内文件，越界或敏感操作需确认",
    sandbox: "workspace-write",
    sandboxPolicyType: "workspaceWrite",
    approvalPolicy: "on-request",
  },
  {
    value: "read-only",
    label: "只读",
    description: "允许读取文件，写入或执行受限操作需确认",
    sandbox: "read-only",
    sandboxPolicyType: "readOnly",
    approvalPolicy: "on-request",
  },
  {
    value: "full-access",
    label: "完全访问",
    description: "不受 Codex 沙箱限制，直接执行命令与文件修改",
    sandbox: "danger-full-access",
    sandboxPolicyType: "dangerFullAccess",
    approvalPolicy: "never",
  },
];

const DEFAULT_PERMISSION_MODE: CodexBotPermissionMode = "workspace-write";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ABORT_FALLBACK_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_TIMEOUT_MS = 500;
const MAX_STDERR_TAIL_CHARS = 2_048;
const RESUMED_PROMPT_NEEDS_SYNC_SENTINEL = "__resumed_needs_sync__";

const APPROVAL_DECISION_LABELS: Readonly<
  Record<"accept" | "acceptForSession" | "decline" | "cancel", string>
> = {
  accept: "允许一次",
  acceptForSession: "本次会话允许",
  decline: "拒绝",
  cancel: "取消",
};
const DEFAULT_APPROVAL_DECISIONS: readonly ("accept" | "acceptForSession" | "decline" | "cancel")[] = [
  "accept",
  "acceptForSession",
  "decline",
];

export interface CodexBotEngineAdapterOptions {
  botId: string;
  botHome: string;
  stateDir: string;
  mcpToken: string;
  resolveCwd: () => string;
  buildSystemPrompt: () => Promise<string>;
  initialSessionId?: string | null;
  initialModel?: string | null;
  initialThinking?: string | null;
  initialPermissionMode?: string | null;
  env?: NodeJS.ProcessEnv;
  nodeExecutable?: string;
  resolveCli?: () => Promise<AgentCommand>;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

interface PendingRpcRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout | undefined;
}

interface CodexProcessHandle {
  readonly child: ChildProcess;
  readonly env: NodeJS.ProcessEnv;
  readonly cliCommand: string;
  readonly pendingRequests: Map<string | number, PendingRpcRequest>;
  modelListRequest?: Promise<void>;
  nextRequestId: number;
  closed: boolean;
  exited: boolean;
  stderrTail: string;
}

interface CachedModelEntry {
  readonly provider: string;
  readonly displayName: string | undefined;
  readonly defaultReasoningEffort: string | undefined;
}

interface CodexModelListCache {
  readonly defaultId: string | undefined;
  readonly byId: Map<string, CachedModelEntry>;
  readonly models: BotEngineCapabilityOption[];
  readonly effortsByModel: Map<string, BotEngineCapabilityOption[]>;
}

interface ActiveTurnState {
  turnId: string | null;
  readonly displayUserText: string;
  readonly userTimestamp: number;
  accumulatedText: string;
  accumulatedThinking: string;
  readonly streamedAgentItems: Set<string>;
  readonly streamedReasoningItems: Set<string>;
  sawAnonymousAgentDelta: boolean;
  sawAnonymousReasoningDelta: boolean;
  readonly startedToolCalls: Map<string, string>;
  lastErrorMessage: string | undefined;
  aborted: boolean;
  interruptSent: boolean;
  settled: boolean;
  abortTimer: NodeJS.Timeout | undefined;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  readonly donePromise: Promise<string>;
}

interface PendingInteractionEntry {
  readonly requestId: string;
  readonly rpcId: string | number;
  readonly proc: CodexProcessHandle;
  readonly respond: (reply: BotEngineInteractionReply) => void;
  readonly decline: () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePermissionMode(raw: string | null | undefined): CodexBotPermissionMode | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim()) {
    case "workspace-write":
    case "workspaceWrite":
      return "workspace-write";
    case "read-only":
    case "readOnly":
      return "read-only";
    case "full-access":
    case "danger-full-access":
    case "dangerFullAccess":
      return "full-access";
    default:
      return undefined;
  }
}

function getPermissionPreset(mode: CodexBotPermissionMode): CodexPermissionPreset {
  return CODEX_PERMISSION_PRESETS.find((preset) => preset.value === mode) ?? CODEX_PERMISSION_PRESETS[0]!;
}

function buildSandboxPolicy(preset: CodexPermissionPreset): Record<string, unknown> {
  if (preset.sandboxPolicyType === "dangerFullAccess") {
    return { type: "dangerFullAccess" };
  }
  if (preset.sandboxPolicyType === "workspaceWrite") {
    return {
      type: "workspaceWrite",
      networkAccess: true,
      writableRoots: [],
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }
  return { type: "readOnly", networkAccess: false };
}

function makeAbortError(message = "已中止"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function parseQuestionOptions(raw: unknown): BotEngineInteractionOption[] {
  if (!Array.isArray(raw)) return [];
  const options: BotEngineInteractionOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      options.push({ value: trimmed, label: trimmed });
      continue;
    }
    const obj = asOptionalRecord(entry);
    if (!obj) continue;
    const label = asNonEmptyString(obj.label) ?? asNonEmptyString(obj.value);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const description = asNonEmptyString(obj.description);
    options.push({
      value: label,
      label,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return options;
}

function parseSafeJsonObject(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  const obj = asOptionalRecord(parsed);
  if (!obj) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    clean[key] = value;
  }
  return clean;
}

function digestText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function describeJsonRpcError(error: unknown): string {
  const record = asOptionalRecord(error);
  if (record) {
    const message = asNonEmptyString(record.message);
    if (message) {
      return typeof record.code === "number" ? `${message} (code=${record.code})` : message;
    }
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}

function isWindowsScriptCommand(command: string): boolean {
  return /\.(?:cmd|bat|ps1)$/iu.test(command);
}

function readReasoningEfforts(model: Record<string, unknown>): BotEngineCapabilityOption[] {
  const raw = model.supportedReasoningEfforts;
  if (!Array.isArray(raw)) return [];
  const options: BotEngineCapabilityOption[] = [];
  for (const entry of raw) {
    const record = asOptionalRecord(entry);
    if (!record) continue;
    const value = asNonEmptyString(record.reasoningEffort) ?? asNonEmptyString(record.effort);
    if (!value) continue;
    const description = asNonEmptyString(record.description);
    options.push({
      value,
      label: value,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return options;
}

function parseModelListResponse(raw: unknown): CodexModelListCache {
  const record = asRecord(raw);
  const list = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];
  const byId = new Map<string, CachedModelEntry>();
  const models: BotEngineCapabilityOption[] = [];
  const effortsByModel = new Map<string, BotEngineCapabilityOption[]>();
  let defaultId: string | undefined;

  for (const entry of list) {
    const model = asOptionalRecord(entry);
    if (!model) continue;
    const id = asNonEmptyString(model.id) ?? asNonEmptyString(model.model);
    if (!id) continue;
    const displayName = asNonEmptyString(model.displayName);
    const provider =
      asNonEmptyString(model.modelProvider) ??
      asNonEmptyString(model.provider) ??
      "openai";
    const defaultReasoningEffort = asNonEmptyString(model.defaultReasoningEffort);
    byId.set(id, { provider, displayName, defaultReasoningEffort });
    if (model.isDefault === true && defaultId === undefined) {
      defaultId = id;
    }
    if (model.hidden !== true) {
      const description = asNonEmptyString(model.description);
      models.push({
        value: id,
        label: displayName ?? id,
        ...(description !== undefined ? { description } : {}),
      });
    }
    effortsByModel.set(id, readReasoningEfforts(model));
  }

  return {
    defaultId: defaultId ?? byId.keys().next().value,
    byId,
    models,
    effortsByModel,
  };
}

function extractContentText(item: Record<string, unknown>): string {
  const content = item.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const rawPart of content) {
      const part = asOptionalRecord(rawPart);
      if (!part) continue;
      const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
      if ((type === "text" || type === "output_text") && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return typeof item.text === "string" ? item.text : "";
}

function extractReasoningText(item: Record<string, unknown>): string {
  const summary = item.summary_text ?? item.summary;
  if (Array.isArray(summary)) {
    const joined = summary.filter((entry): entry is string => typeof entry === "string").join("\n");
    if (joined.length > 0) return joined;
  }
  return extractContentText(item);
}

function isHandledToolItemType(type: unknown): type is "commandExecution" | "fileChange" | "mcpToolCall" {
  return type === "commandExecution" || type === "fileChange" || type === "mcpToolCall";
}

function extractToolName(item: Record<string, unknown>): string {
  if (item.type === "mcpToolCall") {
    return asNonEmptyString(item.tool) ?? asNonEmptyString(item.server) ?? "mcpToolCall";
  }
  return typeof item.type === "string" ? item.type : "tool";
}

function extractToolArgs(item: Record<string, unknown>): Record<string, unknown> | undefined {
  switch (item.type) {
    case "commandExecution": {
      const args: Record<string, unknown> = {};
      if (item.command !== undefined && item.command !== null) args.command = item.command;
      if (item.cwd !== undefined && item.cwd !== null) args.cwd = item.cwd;
      return Object.keys(args).length > 0 ? args : undefined;
    }
    case "fileChange": {
      if (item.changes !== undefined && item.changes !== null) {
        return { changes: item.changes };
      }
      return undefined;
    }
    case "mcpToolCall": {
      const args: Record<string, unknown> = {};
      if (item.server !== undefined && item.server !== null) args.server = item.server;
      if (item.tool !== undefined && item.tool !== null) args.tool = item.tool;
      const callArgs = item.arguments ?? item.input;
      if (callArgs !== undefined && callArgs !== null) args.arguments = callArgs;
      return Object.keys(args).length > 0 ? args : undefined;
    }
    default:
      return undefined;
  }
}

function extractToolIsError(item: Record<string, unknown>): boolean {
  const resultObj = asOptionalRecord(item.result);
  return (
    item.status === "failed" ||
    item.status === "error" ||
    item.status === "declined" ||
    (item.error !== undefined && item.error !== null) ||
    item.isError === true ||
    item.success === false ||
    resultObj?.isError === true ||
    (typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode) && item.exitCode !== 0)
  );
}

function extractToolResultText(item: Record<string, unknown>): string | undefined {
  for (const key of ["aggregatedOutput", "output", "outputText", "stdout"] as const) {
    const val = item[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  if (typeof item.result === "string" && item.result.length > 0) {
    return item.result;
  }
  const resultObj = asOptionalRecord(item.result);
  if (resultObj) {
    const fromContent = extractContentText(resultObj);
    if (fromContent.length > 0) return fromContent;
    try {
      return JSON.stringify(resultObj);
    } catch {
      // ignore
    }
  }
  const directContent = extractContentText(item);
  if (directContent.length > 0) return directContent;
  if (typeof item.error === "string" && item.error.length > 0) return item.error;
  const errObj = asOptionalRecord(item.error);
  if (errObj) {
    const msg = asNonEmptyString(errObj.message);
    if (msg) return msg;
    try {
      return JSON.stringify(errObj);
    } catch {
      // ignore
    }
  }
  if (typeof item.stderr === "string" && item.stderr.length > 0) return item.stderr;
  if (item.type === "fileChange" && Array.isArray(item.changes)) {
    const paths = item.changes
      .map((entry) => asNonEmptyString(asRecord(entry).path))
      .filter((p): p is string => p !== undefined);
    if (paths.length > 0) return paths.join("\n");
    return `${item.changes.length} files`;
  }
  if (typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)) {
    return `exit code ${item.exitCode}`;
  }
  return undefined;
}

function formatPermissionsDescription(rawPermissions: unknown, reason: string | undefined): string {
  const lines: string[] = [];
  if (reason) lines.push(reason);
  const permissions = asRecord(rawPermissions);
  const network = asOptionalRecord(permissions.network);
  if (network && typeof network.enabled === "boolean") {
    lines.push(`网络访问：${network.enabled ? "允许" : "不允许"}`);
  }
  const fs = asOptionalRecord(permissions.fileSystem);
  if (fs) {
    if (Array.isArray(fs.read) && fs.read.length > 0) {
      lines.push(`读取：${fs.read.map(String).join(", ")}`);
    }
    if (Array.isArray(fs.write) && fs.write.length > 0) {
      lines.push(`写入：${fs.write.map(String).join(", ")}`);
    }
  }
  if (lines.length === 0 && Object.keys(permissions).length > 0) {
    try {
      lines.push(JSON.stringify(permissions, null, 2));
    } catch {
      // ignore
    }
  }
  return lines.join("\n") || "Codex 请求额外权限";
}

function formatApprovalDescription(
  isCommand: boolean,
  params: Record<string, unknown>,
): string | undefined {
  const lines: string[] = [];
  if (isCommand) {
    const cmd = typeof params.command === "string"
      ? params.command
      : Array.isArray(params.command)
        ? params.command.map(String).join(" ")
        : undefined;
    if (cmd) lines.push(`命令：${cmd}`);
  } else {
    const grantRoot = asNonEmptyString(params.grantRoot);
    if (grantRoot) lines.push(`写入范围：${grantRoot}`);
    if (Array.isArray(params.changes) && params.changes.length > 0) {
      const paths = params.changes
        .map((c) => asNonEmptyString(asRecord(c).path))
        .filter((p): p is string => p !== undefined);
      if (paths.length > 0) lines.push(`文件：${paths.join(", ")}`);
    }
  }
  const cwd = asNonEmptyString(params.cwd);
  if (cwd) lines.push(`工作目录：${cwd}`);
  const reason = asNonEmptyString(params.reason);
  if (reason) lines.push(reason);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/**
 * Headless Codex Bot engine adapter (`kind = "codex"`).
 *
 * Launches a dedicated `codex app-server` over stdio (no TCP port, no terminal window) with
 * process-scoped `-c mcp_servers.orbis_bot.*` TOML overrides pointing at a stdio MCP bridge
 * script, preserving the user's `~/.codex/auth.json` and `~/.codex/config.toml` without ever
 * mutating them.
 */
export class CodexBotEngineAdapter implements BotEngineAdapter {
  readonly kind = "codex" as const;

  private readonly options: CodexBotEngineAdapterOptions;
  private readonly transcriptStore: BotEngineTranscriptStore;
  private readonly listeners = new Set<(event: BotEngineEvent) => void>();
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>();

  private proc: CodexProcessHandle | null = null;
  private bootingProc: CodexProcessHandle | null = null;
  private startPromise: Promise<{ startedNewThread: boolean }> | null = null;
  private activeTurn: ActiveTurnState | null = null;

  private engineSessionId: string | null;
  private threadId: string | null = null;
  private preferredModel: string | null;
  private preferredThinking: string | null;
  private preferredPermissionMode: CodexBotPermissionMode;
  private appliedPermissionMode: CodexBotPermissionMode | null = null;

  private effectiveModel: string | null = null;
  private effectiveModelProvider: string | null = null;
  private effectiveThinking: string | null = null;
  private catalogProbe: Promise<void> | undefined;
  private catalogProc: CodexProcessHandle | null = null;
  private catalogGeneration = 0;
  private modelListCache: CodexModelListCache | undefined;
  private cliUnavailableReason: string | undefined;
  private lastSystemPromptDigest: string | null = null;
  private closed = false;

  constructor(options: CodexBotEngineAdapterOptions) {
    this.options = options;
    this.transcriptStore = new BotEngineTranscriptStore(options.botHome, "codex");
    this.engineSessionId = normalizeOptionalString(options.initialSessionId);
    this.preferredModel = normalizeOptionalString(options.initialModel);
    this.preferredThinking = normalizeOptionalString(options.initialThinking);
    this.preferredPermissionMode = normalizePermissionMode(options.initialPermissionMode) ?? DEFAULT_PERMISSION_MODE;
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

  getEngineSessionId(): string | null {
    return this.engineSessionId;
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    if (!this.closed && (!this.modelListCache || this.cliUnavailableReason !== undefined)) {
      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      } else {
        if (!this.catalogProbe) {
          const generation = this.catalogGeneration;
          this.catalogProbe = this.probeCatalog(generation).finally(() => {
            if (generation === this.catalogGeneration) this.catalogProbe = undefined;
          });
        }
        await this.catalogProbe;
      }
    }
    return this.getCachedCapabilities();
  }

  // Ask for model/list only. No MCP bridge, thread/start, resume or turn is
  // appropriate just because a phone opened the composer.
  private async probeCatalog(generation: number): Promise<void> {
    if (this.proc && !this.proc.closed) {
      await this.loadModelList(this.proc);
      return;
    }
    let cli: AgentCommand;
    try {
      cli = await this.resolveCodexCli();
    } catch (error) {
      if (generation === this.catalogGeneration) this.cliUnavailableReason = describeError(error);
      return;
    }
    if (this.closed || generation !== this.catalogGeneration) return;
    // CLI discovery is authoritative for readiness. An optional probe can fail
    // during spawn or initialize even when the actual Bot launch will work.
    this.cliUnavailableReason = undefined;
    if (this.modelListCache) return;
    let proc: CodexProcessHandle;
    try {
      proc = await this.openServer(cli, this.options.resolveCwd());
    } catch {
      return; // No cached catalog: the next menu read may retry.
    }
    if (!proc.closed) await this.loadModelList(proc);
    if (this.catalogProc === proc) {
      this.catalogProc = null;
      await this.terminateProcessHandle(proc);
    }
  }

  private async cancelCatalogProbe(): Promise<void> {
    this.catalogGeneration++;
    this.catalogProbe = undefined;
    const proc = this.catalogProc;
    this.catalogProc = null;
    if (proc) await this.terminateProcessHandle(proc);
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const cache = this.modelListCache;
    const currentModel = this.preferredModel ?? this.effectiveModel ?? cache?.defaultId ?? null;
    const cachedEntry = currentModel !== null ? cache?.byId.get(currentModel) : undefined;
    const provider = this.effectiveModelProvider ?? cachedEntry?.provider ?? "openai";
    const currentModelInfo =
      currentModel !== null
        ? {
            provider,
            id: currentModel,
            ...(cachedEntry?.displayName !== undefined ? { name: cachedEntry.displayName } : {}),
          }
        : null;
    const modelLabel = cachedEntry?.displayName ?? currentModel;
    const effortsModelId = currentModel ?? cache?.defaultId;
    const thinkingLevels =
      cache !== undefined
        ? (effortsModelId !== undefined ? cache.effortsByModel.get(effortsModelId) ?? [] : [])
        : undefined;
    const currentThinking =
      this.preferredThinking ??
      this.effectiveThinking ??
      cachedEntry?.defaultReasoningEffort ??
      null;

    return {
      ...(cache !== undefined ? { models: cache.models } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      permissionModes: CODEX_PERMISSION_PRESETS.map((preset) => ({
        value: preset.value,
        label: preset.label,
        description: preset.description,
      })),
      currentModel,
      currentModelInfo,
      currentThinking,
      currentPermissionMode: this.preferredPermissionMode,
      modelLabel,
      ready: this.cliUnavailableReason === undefined,
      ...(this.cliUnavailableReason !== undefined ? { unavailableReason: this.cliUnavailableReason } : {}),
    };
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.transcriptStore.read();
  }

  async setModel(modelValue: string): Promise<void> {
    const trimmed = modelValue.trim();
    const next = !trimmed || trimmed === "auto" || trimmed === "__auto__" ? null : trimmed;
    this.preferredModel = next;

    if (next !== null && this.modelListCache !== undefined) {
      const efforts = this.modelListCache.effortsByModel.get(next);
      if (
        this.preferredThinking !== null &&
        efforts !== undefined &&
        efforts.length > 0 &&
        !efforts.some((option) => option.value === this.preferredThinking)
      ) {
        const fallbackEffort = this.modelListCache.byId.get(next)?.defaultReasoningEffort ?? efforts[0]?.value ?? null;
        this.preferredThinking = fallbackEffort;
      }
    }

    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async setThinkingLevel(level: string): Promise<void> {
    const trimmed = level.trim();
    const next = !trimmed || trimmed === "auto" || trimmed === "default" ? null : trimmed;
    this.preferredThinking = next;
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async setPermissionMode(mode: string): Promise<void> {
    const normalized = normalizePermissionMode(mode);
    if (normalized === undefined) {
      throw new Error(`invalid_permission_mode: ${mode}`);
    }
    this.preferredPermissionMode = normalized;
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });

    const proc = this.proc;
    const threadId = this.threadId;
    if (proc && !proc.closed && threadId && this.appliedPermissionMode !== normalized) {
      const preset = getPermissionPreset(normalized);
      const sandboxPolicy = buildSandboxPolicy(preset);
      try {
        await this.requestOnProcess(
          proc,
          "thread/settings/update",
          {
            threadId,
            sandboxPolicy,
            approvalPolicy: preset.approvalPolicy,
          },
          3_000,
        );
        if (this.proc === proc && this.preferredPermissionMode === normalized) {
          this.appliedPermissionMode = normalized;
        }
      } catch {
        // Unsupported or transient error: approvalPolicy / sandboxPolicy will be applied on next turn/start.
      }
    }
  }

  async respondInteraction(requestId: string, reply: BotEngineInteractionReply): Promise<boolean> {
    const entry = this.pendingInteractions.get(requestId);
    if (!entry) return false;
    if (entry.proc.closed) return false;
    this.pendingInteractions.delete(requestId);
    try {
      entry.respond(reply);
    } finally {
      this.emit({ type: "interaction_resolved", requestId });
    }
    return true;
  }

  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    if (this.closed) {
      throw new Error("codex_bot_adapter_closed");
    }
    if (this.activeTurn !== null) {
      throw new Error("codex_bot_turn_already_in_progress");
    }

    const { startedNewThread } = await this.ensureStarted();
    const proc = this.proc;
    const threadId = this.threadId;
    if (!proc || proc.closed || !threadId) {
      throw new Error("codex_bot_not_started");
    }

    let effectivePrompt = text;
    if (!startedNewThread) {
      const latestSystemPrompt = await this.options.buildSystemPrompt();
      const latestDigest = digestText(latestSystemPrompt);
      if (this.lastSystemPromptDigest !== null && latestDigest !== this.lastSystemPromptDigest) {
        effectivePrompt = `[Orbis Bot 背景已更新]\n${latestSystemPrompt}\n[/Orbis Bot 背景已更新]\n\n${text}`;
      }
      this.lastSystemPromptDigest = latestDigest;
    }

    const input: Array<Record<string, unknown>> = [{ type: "text", text: effectivePrompt }];
    if (options?.images && options.images.length > 0) {
      for (const img of options.images) {
        input.push({
          type: "image",
          url: `data:${img.mimeType};base64,${img.data}`,
        });
      }
    }

    let resolveTurn!: (result: string) => void;
    let rejectTurn!: (error: Error) => void;
    const donePromise = new Promise<string>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandled rejection if the turn fails before donePromise is awaited.
    donePromise.catch(() => undefined);

    const turn: ActiveTurnState = {
      turnId: null,
      displayUserText: options?.displayUserText ?? text,
      userTimestamp: Date.now(),
      accumulatedText: "",
      accumulatedThinking: "",
      streamedAgentItems: new Set(),
      streamedReasoningItems: new Set(),
      sawAnonymousAgentDelta: false,
      sawAnonymousReasoningDelta: false,
      startedToolCalls: new Map(),
      lastErrorMessage: undefined,
      aborted: false,
      interruptSent: false,
      settled: false,
      abortTimer: undefined,
      resolve: resolveTurn,
      reject: rejectTurn,
      donePromise,
    };

    this.activeTurn = turn;
    this.emit({ type: "turn_start" });

    try {
      const preset = getPermissionPreset(this.preferredPermissionMode);
      const turnStartParams: Record<string, unknown> = {
        threadId,
        input,
        approvalPolicy: preset.approvalPolicy,
        sandboxPolicy: buildSandboxPolicy(preset),
        ...(this.preferredModel ? { model: this.preferredModel } : {}),
        ...(this.preferredThinking ? { effort: this.preferredThinking } : {}),
      };
      const result = asRecord(await this.requestOnProcess(proc, "turn/start", turnStartParams));
      const startedTurnId =
        asNonEmptyString(asRecord(result.turn).id) ??
        asNonEmptyString(result.turnId);
      if (startedTurnId && turn.turnId === null) {
        turn.turnId = startedTurnId;
      }
      if (turn.aborted && !turn.settled && !turn.interruptSent && turn.turnId) {
        this.sendTurnInterrupt(proc, threadId, turn);
      }
    } catch (error) {
      if (!turn.settled) {
        const message = describeError(error);
        await this.settleTurn(turn, "error", message, error instanceof Error ? error : new Error(message));
      }
    }

    return await turn.donePromise;
  }

  async abort(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    turn.aborted = true;

    this.cancelPendingInteractions();

    const proc = this.proc;
    const threadId = this.threadId;

    if (turn.abortTimer === undefined) {
      turn.abortTimer = setTimeout(() => {
        if (!turn.settled) {
          void this.settleTurn(turn, "aborted");
        }
      }, ABORT_FALLBACK_TIMEOUT_MS);
      turn.abortTimer.unref?.();
    }

    if (proc && !proc.closed && threadId && turn.turnId && !turn.interruptSent) {
      const interruptPromise = this.sendTurnInterrupt(proc, threadId, turn);
      await Promise.race([
        interruptPromise,
        turn.donePromise.catch(() => undefined),
      ]);
    }
  }

  async resetSession(): Promise<void> {
    if (this.activeTurn && !this.activeTurn.settled) {
      const turn = this.activeTurn;
      await this.abort();
      if (!turn.settled) {
        await this.settleTurn(turn, "aborted");
      }
    }
    await this.stopProcess();
    this.engineSessionId = null;
    this.threadId = null;
    this.lastSystemPromptDigest = null;
    this.effectiveModel = null;
    this.effectiveModelProvider = null;
    this.effectiveThinking = null;
    this.appliedPermissionMode = null;
    await this.transcriptStore.clear();
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelPendingInteractions();
    if (this.activeTurn && !this.activeTurn.settled) {
      await this.settleTurn(
        this.activeTurn,
        "aborted",
        undefined,
        makeAbortError("codex_bot_adapter_closed"),
      );
    }
    await this.stopProcess();
    this.listeners.clear();
  }

  private async resolveCodexCli(): Promise<AgentCommand> {
    if (this.options.resolveCli) {
      return this.options.resolveCli();
    }
    if (this.options.env !== undefined) {
      return resolveCodexCommand(this.options.env);
    }
    return resolveCodexCommand();
  }

  private async ensureStarted(): Promise<{ startedNewThread: boolean }> {
    if (this.proc && !this.proc.closed && this.threadId) {
      return { startedNewThread: false };
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    const starting = this.startInternal().finally(() => {
      if (this.startPromise === starting) {
        this.startPromise = null;
      }
    });
    this.startPromise = starting;
    return starting;
  }

  private async openServer(cli: AgentCommand, cwd: string, mcpBridgePath?: string): Promise<CodexProcessHandle> {
    if (this.closed) throw new Error("codex_bot_adapter_closed");
    const loopbackFile = join(this.options.stateDir, "loopback.json");
    const nodeExec = this.options.nodeExecutable ?? process.execPath;
    const env: NodeJS.ProcessEnv = {
      ...codexTerminalEnvironment(this.options.env ?? process.env),
      ...(mcpBridgePath ? { ORBIS_LOOPBACK_FILE: loopbackFile } : {}),
    };

    let workspaceApprovalArgs: string[] = [];
    try {
      workspaceApprovalArgs = codexWorkspaceApprovalArgs(cwd);
    } catch {
      // Homedir or root cannot be written as projects.<cwd>.trust_level.
    }

    const subArgs = [
      "app-server",
      ...CODEX_STARTUP_ARGS,
      "-c",
      "thread_unload_delay_secs=0",
      ...(mcpBridgePath ? [
        ...workspaceApprovalArgs,
        "-c",
        `mcp_servers.orbis_bot.command=${JSON.stringify(nodeExec)}`,
        "-c",
        `mcp_servers.orbis_bot.args=${JSON.stringify([mcpBridgePath])}`,
        "-c",
        `mcp_servers.orbis_bot.env.ORBIS_LOOPBACK_FILE=${JSON.stringify(loopbackFile)}`,
      ] : []),
    ];

    const invocation = agentInvocation(cli, subArgs, env);
    const spawnFn =
      this.options.spawnProcess ??
      ((command: string, args: string[], opts: SpawnOptions) => spawn(command, args, opts));

    const child = spawnFn(invocation.command, invocation.args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    const proc: CodexProcessHandle = {
      child,
      env,
      cliCommand: cli.command,
      pendingRequests: new Map(),
      nextRequestId: 0,
      closed: false,
      exited: false,
      stderrTail: "",
    };

    if (!child.stdin || !child.stdout) {
      await this.terminateProcessHandle(proc);
      throw new Error("codex app-server stdio pipes unavailable");
    }

    if (mcpBridgePath) this.bootingProc = proc;
    else this.catalogProc = proc;
    this.attachProcessIO(proc);

    try {
      await this.requestOnProcess(proc, "initialize", {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "orbis-bot", title: "Orbis Bot", version: "0.1.0" },
      });
      this.notifyOnProcess(proc, "initialized");

      return proc;
    } catch (error) {
      if (this.bootingProc === proc) this.bootingProc = null;
      if (this.catalogProc === proc) this.catalogProc = null;
      if (!proc.closed) await this.terminateProcessHandle(proc);
      throw error;
    }
  }

  private async startInternal(): Promise<{ startedNewThread: boolean }> {
    // Foreground sends never wait for a speculative RPC or its process exit.
    void this.cancelCatalogProbe().catch(() => undefined);
    if (this.closed) {
      throw new Error("codex_bot_adapter_closed");
    }

    const binDir = join(this.options.botHome, "bin");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    const mcpBridgePath = join(binDir, "orbis-bot-mcp.cjs");
    const bridgeScript = renderBotMcpBridgeScript({
      botId: this.options.botId,
      mcpToken: this.options.mcpToken,
      stateDir: this.options.stateDir,
    });
    await writeFile(mcpBridgePath, bridgeScript, { encoding: "utf8", mode: 0o700 });
    await chmod(mcpBridgePath, 0o700).catch(() => undefined);

    let cli: AgentCommand;
    try {
      cli = await this.resolveCodexCli();
      this.cliUnavailableReason = undefined;
    } catch (error) {
      this.cliUnavailableReason = describeError(error);
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      throw error;
    }

    const cwd = this.options.resolveCwd();
    const proc = await this.openServer(cli, cwd, mcpBridgePath);
    // The catalog is optional even on the real server. Start/resume the thread
    // in parallel, then publish a late list to the already attached composer.
    void this.loadModelList(proc);
    try {
      let threadResult: Record<string, unknown> | undefined;
      let startedNewThread = false;

      if (this.engineSessionId) {
        try {
          const resumePreset = getPermissionPreset(this.preferredPermissionMode);
          const resumed = asRecord(
            await this.requestOnProcess(proc, "thread/resume", {
              threadId: this.engineSessionId,
              approvalPolicy: resumePreset.approvalPolicy,
              sandboxPolicy: buildSandboxPolicy(resumePreset),
            }),
          );
          const resumedId =
            asNonEmptyString(asRecord(resumed.thread).id) ??
            asNonEmptyString(resumed.threadId);
          if (resumedId) {
            threadResult = resumed;
            this.appliedPermissionMode = this.preferredPermissionMode;
            if (this.lastSystemPromptDigest === null) {
              // Force one background refresh on the first turn after Host restart so offline SOUL/MEMORY edits take effect.
              this.lastSystemPromptDigest = RESUMED_PROMPT_NEEDS_SYNC_SENTINEL;
            }
          }
        } catch {
          // Fall back cleanly to thread/start if resume fails.
        }
      }

      if (!threadResult) {
        const systemPrompt = await this.options.buildSystemPrompt();
        const preset = getPermissionPreset(this.preferredPermissionMode);
        const startParams: Record<string, unknown> = {
          cwd,
          sandbox: preset.sandbox,
          approvalPolicy: preset.approvalPolicy,
          developerInstructions: systemPrompt,
          ...(this.preferredModel ? { model: this.preferredModel } : {}),
          config: {
            ...(this.preferredThinking ? { model_reasoning_effort: this.preferredThinking } : {}),
          },
        };
        threadResult = asRecord(await this.requestOnProcess(proc, "thread/start", startParams));
        this.lastSystemPromptDigest = digestText(systemPrompt);
        this.appliedPermissionMode = this.preferredPermissionMode;
        startedNewThread = true;
      }

      const threadObj = asRecord(threadResult.thread);
      const threadId = asNonEmptyString(threadObj.id) ?? asNonEmptyString(threadResult.threadId);
      if (!threadId) {
        throw new Error("codex app-server thread response missing thread.id");
      }

      const effectiveModel = asNonEmptyString(threadResult.model) ?? asNonEmptyString(threadObj.model);
      if (effectiveModel) this.effectiveModel = effectiveModel;
      const effectiveProvider =
        asNonEmptyString(threadResult.modelProvider) ??
        asNonEmptyString(threadObj.modelProvider);
      if (effectiveProvider) this.effectiveModelProvider = effectiveProvider;
      const effectiveEffort =
        asNonEmptyString(threadResult.effort) ??
        asNonEmptyString(threadResult.reasoningEffort);
      if (effectiveEffort) this.effectiveThinking = effectiveEffort;

      if (this.closed || proc.closed) {
        await this.terminateProcessHandle(proc);
        throw new Error("codex_bot_adapter_closed");
      }

      this.proc = proc;
      if (this.bootingProc === proc) this.bootingProc = null;
      this.threadId = threadId;
      this.engineSessionId = threadId;
      this.cliUnavailableReason = undefined;

      this.emit({ type: "session_bound", engineSessionId: threadId });
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });

      return { startedNewThread };
    } catch (error) {
      if (this.bootingProc === proc) this.bootingProc = null;
      await this.terminateProcessHandle(proc);
      throw error;
    }
  }

  private loadModelList(proc: CodexProcessHandle): Promise<void> {
    return proc.modelListRequest ??= this.requestOnProcess(proc, "model/list", {}).then((response) => {
      if (proc.closed || this.closed) return;
      this.modelListCache = parseModelListResponse(response);
      if (this.proc === proc) this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
    }).catch(() => {
      // A missing catalog must not prevent starting a turn.
    }).finally(() => { delete proc.modelListRequest; });
  }

  private attachProcessIO(proc: CodexProcessHandle): void {
    const { child } = proc;
    const decoder = new StringDecoder("utf8");
    let lineBuffer = "";

    const dispatchLine = (rawLine: string): void => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        return;
      }
      const message = asOptionalRecord(parsed);
      if (!message) return;
      this.handleIncomingFrame(proc, message);
    };

    const drainLines = (flush: boolean): void => {
      while (true) {
        const newlineIndex = lineBuffer.indexOf("\n");
        if (newlineIndex < 0) break;
        const rawLine = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        dispatchLine(rawLine);
      }
      if (flush) {
        const remaining = lineBuffer;
        lineBuffer = "";
        if (remaining.trim()) {
          dispatchLine(remaining);
        }
      }
    };

    child.stdin?.on("error", () => undefined);
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      lineBuffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      drainLines(false);
    });

    child.stdout?.on("end", () => {
      lineBuffer += decoder.end();
      drainLines(true);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!text) return;
      proc.stderrTail = (proc.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
    });

    child.on("error", (error) => {
      this.handleProcessClosed(proc, null, null, error.message);
    });

    child.on("exit", (code, signal) => {
      proc.exited = true;
      lineBuffer += decoder.end();
      drainLines(true);
      this.handleProcessClosed(proc, code, signal);
    });
  }

  private handleProcessClosed(
    proc: CodexProcessHandle,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: string,
  ): void {
    if (proc.closed) return;
    proc.closed = true;

    const detail = spawnError
      ? `codex app-server error: ${spawnError}`
      : `codex app-server exited (code=${code ?? signal ?? "unknown"})`;
    const stderrHint = proc.stderrTail.trim();
    const errorMessage = stderrHint ? `${detail}: ${stderrHint}` : detail;
    const exitError = new Error(errorMessage);

    for (const pending of proc.pendingRequests.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(exitError);
    }
    proc.pendingRequests.clear();

    if (this.proc === proc) {
      this.proc = null;
      this.threadId = null;
      this.appliedPermissionMode = null;
    }

    for (const [requestId, entry] of this.pendingInteractions) {
      if (entry.proc !== proc) continue;
      this.pendingInteractions.delete(requestId);
      this.emit({ type: "interaction_resolved", requestId });
    }

    if (this.activeTurn && !this.activeTurn.settled) {
      if (this.activeTurn.aborted) {
        void this.settleTurn(this.activeTurn, "aborted");
      } else {
        void this.settleTurn(this.activeTurn, "error", errorMessage, exitError);
      }
    }
  }

  private sendFrame(proc: CodexProcessHandle, frame: Record<string, unknown>): void {
    if (proc.closed) {
      throw new Error("codex app-server is closed");
    }
    const stdin = proc.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error("codex app-server stdin is closed");
    }
    stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private notifyOnProcess(proc: CodexProcessHandle, method: string, params?: unknown): void {
    this.sendFrame(proc, {
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  private requestOnProcess(
    proc: CodexProcessHandle,
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (proc.closed) {
      return Promise.reject(new Error("codex app-server is closed"));
    }
    const id = ++proc.nextRequestId;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              proc.pendingRequests.delete(id);
              reject(new Error(`codex app-server request ${method} timed out (${timeoutMs}ms)`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      proc.pendingRequests.set(id, { resolve, reject, timer });
      try {
        this.sendFrame(proc, {
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (error) {
        if (timer !== undefined) clearTimeout(timer);
        proc.pendingRequests.delete(id);
        reject(error instanceof Error ? error : new Error(describeError(error)));
      }
    });
  }

  private sendTurnInterrupt(
    proc: CodexProcessHandle,
    threadId: string,
    turn: ActiveTurnState,
  ): Promise<unknown> {
    if (!turn.turnId || turn.interruptSent) return Promise.resolve();
    turn.interruptSent = true;
    return this.requestOnProcess(
      proc,
      "turn/interrupt",
      { threadId, turnId: turn.turnId },
      5_000,
    ).catch(() => undefined);
  }

  private handleIncomingFrame(proc: CodexProcessHandle, message: Record<string, unknown>): void {
    if (proc.closed || (this.catalogProc === proc && typeof message.method === "string")) return;
    const id = message.id;

    if (typeof id === "string" || typeof id === "number") {
      if (typeof message.method === "string") {
        this.handleServerRequest(proc, id, message.method, message.params);
        return;
      }
      const pending = proc.pendingRequests.get(id);
      if (!pending) return;
      proc.pendingRequests.delete(id);
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      if (message.error !== undefined && message.error !== null) {
        pending.reject(new Error(describeJsonRpcError(message.error)));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === "string") {
      this.handleNotification(message.method, message.params);
    }
  }

  private handleNotification(method: string, rawParams: unknown): void {
    const params = asRecord(rawParams);
    const notifThreadId = asNonEmptyString(params.threadId);
    if (notifThreadId !== undefined && this.threadId !== null && notifThreadId !== this.threadId) {
      return;
    }

    if (method === "serverRequest/resolved") {
      const resolvedId = params.requestId;
      for (const [requestId, entry] of this.pendingInteractions) {
        if (entry.rpcId === resolvedId) {
          this.pendingInteractions.delete(requestId);
          this.emit({ type: "interaction_resolved", requestId });
        }
      }
      return;
    }

    if (method === "model/rerouted") {
      const toModel = asNonEmptyString(params.toModel) ?? asNonEmptyString(params.model);
      if (toModel) {
        this.effectiveModel = toModel;
        this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      }
      return;
    }

    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    switch (method) {
      case "turn/started": {
        const startedId =
          asNonEmptyString(asRecord(params.turn).id) ??
          asNonEmptyString(params.turnId);
        if (startedId) {
          turn.turnId = startedId;
          if (turn.aborted && !turn.interruptSent && this.proc && !this.proc.closed && this.threadId) {
            void this.sendTurnInterrupt(this.proc, this.threadId, turn);
          }
        }
        return;
      }

      case "item/agentMessage/delta": {
        const delta = params.delta;
        if (typeof delta === "string" && delta.length > 0) {
          const itemId = asNonEmptyString(params.itemId);
          if (itemId) turn.streamedAgentItems.add(itemId);
          else turn.sawAnonymousAgentDelta = true;
          turn.accumulatedText += delta;
          this.emit({ type: "text_delta", delta });
        }
        return;
      }

      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        const delta = params.delta;
        if (typeof delta === "string" && delta.length > 0) {
          const itemId = asNonEmptyString(params.itemId);
          if (itemId) turn.streamedReasoningItems.add(itemId);
          else turn.sawAnonymousReasoningDelta = true;
          turn.accumulatedThinking += delta;
          this.emit({ type: "thinking_delta", delta });
        }
        return;
      }

      case "item/started": {
        const item = asOptionalRecord(params.item);
        if (!item || !isHandledToolItemType(item.type)) return;
        const toolCallId = asNonEmptyString(item.id) ?? `codex-tool-${randomUUID()}`;
        const toolName = extractToolName(item);
        const args = extractToolArgs(item);
        turn.startedToolCalls.set(toolCallId, toolName);
        this.emit({
          type: "tool_start",
          toolName,
          toolCallId,
          ...(args !== undefined ? { args } : {}),
        });
        return;
      }

      case "item/completed": {
        const item = asOptionalRecord(params.item);
        if (!item) return;

        if (item.type === "agentMessage") {
          const itemId = asNonEmptyString(item.id);
          const alreadyStreamed =
            itemId !== undefined
              ? turn.streamedAgentItems.has(itemId) ||
                (turn.sawAnonymousAgentDelta && turn.accumulatedText.length > 0)
              : turn.accumulatedText.length > 0;
          if (!alreadyStreamed) {
            const fullText = extractContentText(item);
            if (fullText.length > 0) {
              turn.accumulatedText += fullText;
              this.emit({ type: "text_delta", delta: fullText });
            }
          }
          return;
        }

        if (item.type === "reasoning") {
          const itemId = asNonEmptyString(item.id);
          const alreadyStreamed =
            itemId !== undefined
              ? turn.streamedReasoningItems.has(itemId) ||
                (turn.sawAnonymousReasoningDelta && turn.accumulatedThinking.length > 0)
              : turn.accumulatedThinking.length > 0;
          if (!alreadyStreamed) {
            const reasoning = extractReasoningText(item);
            if (reasoning.length > 0) {
              turn.accumulatedThinking += reasoning;
              this.emit({ type: "thinking_delta", delta: reasoning });
            }
          }
          return;
        }

        if (isHandledToolItemType(item.type)) {
          const toolCallId = asNonEmptyString(item.id) ?? `codex-tool-${randomUUID()}`;
          const toolName = turn.startedToolCalls.get(toolCallId) ?? extractToolName(item);
          turn.startedToolCalls.delete(toolCallId);
          const isError = extractToolIsError(item);
          const resultText = extractToolResultText(item);
          this.emit({
            type: "tool_end",
            toolName,
            toolCallId,
            isError,
            ...(resultText !== undefined ? { resultText } : {}),
          });
        }
        return;
      }

      case "error": {
        if (params.willRetry === true) return;
        const msg = describeJsonRpcError(params.error ?? params);
        if (msg) turn.lastErrorMessage = msg;
        return;
      }

      case "turn/completed": {
        const turnObj = asRecord(params.turn);
        const completedTurnId = asNonEmptyString(turnObj.id) ?? asNonEmptyString(params.turnId);
        if (turn.turnId !== null && completedTurnId !== undefined && completedTurnId !== turn.turnId) {
          return;
        }
        const status = asNonEmptyString(turnObj.status) ?? asNonEmptyString(params.status) ?? "completed";
        const outcome: "completed" | "aborted" | "error" =
          status === "interrupted"
            ? "aborted"
            : status === "failed"
              ? "error"
              : "completed";
        let errorMessage: string | undefined;
        if (outcome === "error") {
          const rawErr = turnObj.error ?? params.error;
          errorMessage =
            rawErr !== undefined && rawErr !== null
              ? describeJsonRpcError(rawErr)
              : turn.lastErrorMessage ?? "Codex turn failed";
        }
        void this.settleTurn(
          turn,
          outcome,
          errorMessage,
          outcome === "error" ? new Error(errorMessage ?? "Codex turn failed") : undefined,
        );
        return;
      }

      default:
        return;
    }
  }

  private handleServerRequest(
    proc: CodexProcessHandle,
    rpcId: string | number,
    method: string,
    rawParams: unknown,
  ): void {
    const params = asRecord(rawParams);
    let answered = false;

    const sendResult = (result: unknown): void => {
      if (answered || proc.closed) return;
      answered = true;
      try {
        this.sendFrame(proc, { id: rpcId, result });
      } catch {
        // Process closed mid-reply
      }
    };

    const sendError = (code: number, message: string): void => {
      if (answered || proc.closed) return;
      answered = true;
      try {
        this.sendFrame(proc, { id: rpcId, error: { code, message } });
      } catch {
        // Process closed mid-reply
      }
    };

    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval"
    ) {
      const isCommand = method === "item/commandExecution/requestApproval";
      const requestId = `codex-int-${randomUUID()}`;
      const description = formatApprovalDescription(isCommand, params);

      const rawDecisions = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined;
      const filteredDecisions = rawDecisions
        ? [
            ...new Set(
              rawDecisions.filter(
                (entry): entry is "accept" | "acceptForSession" | "decline" | "cancel" =>
                  typeof entry === "string" && Object.hasOwn(APPROVAL_DECISION_LABELS, entry),
              ),
            ),
          ]
        : [];
      const allowedDecisions =
        filteredDecisions.length > 0 ? filteredDecisions : [...DEFAULT_APPROVAL_DECISIONS];
      const allowedDecisionSet = new Set<string>(allowedDecisions);
      const fallbackDecision = allowedDecisionSet.has("decline")
        ? "decline"
        : allowedDecisionSet.has("cancel")
          ? "cancel"
          : "decline";

      const request: BotEngineInteractionRequest = {
        requestId,
        extensionId: "codex",
        kind: "select",
        title: isCommand ? "允许执行命令" : "允许修改文件",
        ...(description !== undefined ? { description } : {}),
        options: allowedDecisions.map((decision) => ({
          value: decision,
          label: APPROVAL_DECISION_LABELS[decision],
        })),
      };

      const decline = (): void => sendResult({ decision: fallbackDecision });
      this.pendingInteractions.set(requestId, {
        requestId,
        rpcId,
        proc,
        decline,
        respond: (reply) => {
          if (reply.decision === "select") {
            const chosen = allowedDecisionSet.has(reply.value) ? reply.value : fallbackDecision;
            sendResult({ decision: chosen });
          } else if (reply.decision === "confirm") {
            sendResult({
              decision: reply.confirmed && allowedDecisionSet.has("accept") ? "accept" : fallbackDecision,
            });
          } else {
            decline();
          }
        },
      });
      this.emit({ type: "interaction_request", request });
      return;
    }

    if (method === "item/permissions/requestApproval") {
      const requestId = `codex-int-${randomUUID()}`;
      const requestedPermissions = asRecord(params.permissions);
      const description = formatPermissionsDescription(
        requestedPermissions,
        asNonEmptyString(params.reason),
      );
      const request: BotEngineInteractionRequest = {
        requestId,
        extensionId: "codex",
        kind: "confirm",
        title: "允许额外权限",
        description,
      };
      const decline = (): void => sendResult({ permissions: {}, scope: "turn" });
      this.pendingInteractions.set(requestId, {
        requestId,
        rpcId,
        proc,
        decline,
        respond: (reply) => {
          const confirmed = reply.decision === "confirm" && reply.confirmed;
          sendResult({
            permissions: confirmed ? requestedPermissions : {},
            scope: "turn",
          });
        },
      });
      this.emit({ type: "interaction_request", request });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      // Strictly trust only Codex's top-level `serverName === "orbis_bot"` (never _meta or toolName).
      if (params.serverName === "orbis_bot") {
        sendResult({ action: "accept", content: {} });
        return;
      }

      const decline = (): void => sendResult({ action: "decline", content: null });
      const cancel = (): void => sendResult({ action: "cancel", content: null });
      const serverName = asNonEmptyString(params.serverName) ?? "MCP";
      const message = asNonEmptyString(params.message);
      const mode = asNonEmptyString(params.mode);
      const url = asNonEmptyString(params.url);

      // URL elicitation
      if (mode === "url" || url !== undefined) {
        const requestId = `codex-int-${randomUUID()}`;
        const descParts = [`MCP 服务：${serverName}`];
        if (message) descParts.push(message);
        if (url) descParts.push(`网址：${url}`);
        const request: BotEngineInteractionRequest = {
          requestId,
          extensionId: "codex",
          kind: "confirm",
          title: "完成网页操作",
          description: descParts.join("\n\n"),
        };
        this.pendingInteractions.set(requestId, {
          requestId,
          rpcId,
          proc,
          decline,
          respond: (reply) => {
            if (reply.decision === "cancel") {
              cancel();
              return;
            }
            const confirmed = reply.decision === "confirm" && reply.confirmed;
            sendResult({
              action: confirmed ? "accept" : "decline",
              content: null,
            });
          },
        });
        this.emit({ type: "interaction_request", request });
        return;
      }

      if (mode !== undefined && mode !== "form") {
        decline();
        return;
      }

      const schema = asOptionalRecord(params.requestedSchema);
      const rawProperties = schema ? asOptionalRecord(schema.properties) : undefined;
      const propEntries = rawProperties ? Object.entries(rawProperties) : [];
      const requiredFields = Array.isArray(schema?.required)
        ? schema.required.filter((entry): entry is string => typeof entry === "string")
        : [];

      // Empty-property form / confirmation
      if (propEntries.length === 0) {
        if (requiredFields.length > 0) {
          decline();
          return;
        }
        const requestId = `codex-int-${randomUUID()}`;
        const description = message ? `MCP 服务：${serverName}\n\n${message}` : `MCP 服务：${serverName}`;
        const acceptContent = schema !== undefined || mode === "form" ? {} : null;
        const request: BotEngineInteractionRequest = {
          requestId,
          extensionId: "codex",
          kind: "confirm",
          title: "MCP 请求确认",
          description,
        };
        this.pendingInteractions.set(requestId, {
          requestId,
          rpcId,
          proc,
          decline,
          respond: (reply) => {
            if (reply.decision === "cancel") {
              cancel();
              return;
            }
            const confirmed = reply.decision === "confirm" && reply.confirmed;
            sendResult({
              action: confirmed ? "accept" : "decline",
              content: confirmed ? acceptContent : null,
            });
          },
        });
        this.emit({ type: "interaction_request", request });
        return;
      }

      // Single-field form elicitation
      if (propEntries.length === 1) {
        const [fieldKey, rawFieldSpec] = propEntries[0]!;
        const field = asRecord(rawFieldSpec);
        const isRequired = requiredFields.includes(fieldKey);
        const fieldTitle = asNonEmptyString(field.title) ?? fieldKey;
        const fieldDesc = asNonEmptyString(field.description);
        const baseDescParts = [`MCP 服务：${serverName}`];
        if (message) baseDescParts.push(message);
        const fieldHintParts = [fieldTitle];
        if (fieldDesc) fieldHintParts.push(fieldDesc);
        if (field.type === "integer") fieldHintParts.push("请输入整数");
        else if (field.type === "number") fieldHintParts.push("请输入数字");
        baseDescParts.push(fieldHintParts.join("\n"));

        const enumValues = Array.isArray(field.enum) ? field.enum : undefined;
        const titled = Array.isArray(field.oneOf)
          ? field.oneOf
          : Array.isArray(field.anyOf)
            ? field.anyOf
            : undefined;
        let choiceValues: unknown[] | undefined =
          enumValues ?? titled?.map((entry) => asRecord(entry).const);
        if (field.type === "boolean") {
          choiceValues = [true, false];
        }

        const requestId = `codex-int-${randomUUID()}`;
        if (
          choiceValues &&
          choiceValues.length > 0 &&
          choiceValues.every((v): v is string | boolean => typeof v === "string" || typeof v === "boolean")
        ) {
          const valueMap = new Map<string, string | boolean>();
          const selectOptions: BotEngineInteractionOption[] = [];
          const enumNames = Array.isArray(field.enumNames) ? field.enumNames : [];
          choiceValues.forEach((choice, idx) => {
            const optionValue = typeof choice === "boolean" ? (choice ? "true" : "false") : choice;
            if (valueMap.has(optionValue)) return;
            valueMap.set(optionValue, choice);
            const label =
              typeof choice === "boolean"
                ? choice
                  ? "是"
                  : "否"
                : (asNonEmptyString(asRecord(titled?.[idx]).title) ??
                  asNonEmptyString(enumNames[idx]) ??
                  choice);
            selectOptions.push({ value: optionValue, label });
          });

          const request: BotEngineInteractionRequest = {
            requestId,
            extensionId: "codex",
            kind: "select",
            title: fieldTitle,
            description: baseDescParts.join("\n\n"),
            options: selectOptions,
          };
          this.pendingInteractions.set(requestId, {
            requestId,
            rpcId,
            proc,
            decline,
            respond: (reply) => {
              if (reply.decision === "cancel") {
                cancel();
                return;
              }
              if (reply.decision !== "select" || !valueMap.has(reply.value)) {
                decline();
                return;
              }
              sendResult({ action: "accept", content: { [fieldKey]: valueMap.get(reply.value) } });
            },
          });
          this.emit({ type: "interaction_request", request });
          return;
        }

        const request: BotEngineInteractionRequest = {
          requestId,
          extensionId: "codex",
          kind: "input",
          title: fieldTitle,
          description: baseDescParts.join("\n\n"),
        };
        this.pendingInteractions.set(requestId, {
          requestId,
          rpcId,
          proc,
          decline,
          respond: (reply) => {
            if (reply.decision === "cancel") {
              cancel();
              return;
            }
            if (reply.decision !== "input") {
              decline();
              return;
            }
            const trimmed = reply.value.trim();
            if (!trimmed) {
              if (isRequired) {
                decline();
              } else {
                sendResult({ action: "accept", content: {} });
              }
              return;
            }
            if (field.type === "number" || field.type === "integer") {
              const num = Number(trimmed);
              if (!Number.isFinite(num) || (field.type === "integer" && !Number.isInteger(num))) {
                decline();
                return;
              }
              sendResult({ action: "accept", content: { [fieldKey]: num } });
              return;
            }
            sendResult({ action: "accept", content: { [fieldKey]: reply.value } });
          },
        });
        this.emit({ type: "interaction_request", request });
        return;
      }

      // Multi-field form elicitation: request JSON object input and validate required fields
      const requestId = `codex-int-${randomUUID()}`;
      const fieldSummaries = propEntries.map(([key, rawSpec]) => {
        const spec = asRecord(rawSpec);
        const typeStr = asNonEmptyString(spec.type) ?? "string";
        const reqTag = requiredFields.includes(key) ? "（必填）" : "（可选）";
        const desc = asNonEmptyString(spec.title) ?? asNonEmptyString(spec.description);
        return desc ? `- ${key} (${typeStr})${reqTag}：${desc}` : `- ${key} (${typeStr})${reqTag}`;
      });
      const descParts = [`MCP 服务：${serverName}`];
      if (message) descParts.push(message);
      descParts.push(`请以 JSON 对象格式填写以下字段：\n${fieldSummaries.join("\n")}`);

      const allowedKeys = new Set(propEntries.map(([key]) => key));
      const request: BotEngineInteractionRequest = {
        requestId,
        extensionId: "codex",
        kind: "input",
        title: "填写 MCP 表单",
        description: descParts.join("\n\n"),
      };
      this.pendingInteractions.set(requestId, {
        requestId,
        rpcId,
        proc,
        decline,
        respond: (reply) => {
          if (reply.decision === "cancel") {
            cancel();
            return;
          }
          if (reply.decision !== "input") {
            decline();
            return;
          }
          const parsed = parseSafeJsonObject(reply.value.trim());
          if (!parsed) {
            decline();
            return;
          }
          const content: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(parsed)) {
            if (allowedKeys.has(key)) {
              content[key] = value;
            }
          }
          for (const reqKey of requiredFields) {
            const val = content[reqKey];
            if (val === undefined || val === null || val === "") {
              decline();
              return;
            }
          }
          sendResult({ action: "accept", content });
        },
      });
      this.emit({ type: "interaction_request", request });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      const requestId = `codex-int-${randomUUID()}`;
      const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
      const questions = rawQuestions
        .map((q) => asOptionalRecord(q))
        .filter((q): q is Record<string, unknown> => q !== undefined);
      const firstQuestion = questions[0];
      const decline = (): void => sendResult({ answers: {} });

      // Single question with explicit options -> present as select
      if (questions.length === 1 && firstQuestion !== undefined) {
        const options = parseQuestionOptions(firstQuestion.options);
        if (options.length > 0) {
          const title =
            asNonEmptyString(firstQuestion.header) ??
            asNonEmptyString(firstQuestion.question) ??
            "Codex 需要你的选择";
          const questionText = asNonEmptyString(firstQuestion.question);
          const description = questionText && questionText !== title ? questionText : undefined;
          const qId = asNonEmptyString(firstQuestion.id) ?? "default";
          const optionValues = new Set(options.map((opt) => opt.value));

          const request: BotEngineInteractionRequest = {
            requestId,
            extensionId: "codex",
            kind: "select",
            title,
            ...(description !== undefined ? { description } : {}),
            options,
          };
          this.pendingInteractions.set(requestId, {
            requestId,
            rpcId,
            proc,
            decline,
            respond: (reply) => {
              if (reply.decision === "select" && optionValues.has(reply.value)) {
                sendResult({ answers: { [qId]: { answers: [reply.value] } } });
              } else if (reply.decision === "input" && reply.value.trim().length > 0) {
                sendResult({ answers: { [qId]: { answers: [reply.value.trim()] } } });
              } else {
                decline();
              }
            },
          });
          this.emit({ type: "interaction_request", request });
          return;
        }
      }

      // Single free-text question or multi-question form
      const title =
        questions.length === 1
          ? (asNonEmptyString(firstQuestion?.header) ??
            asNonEmptyString(firstQuestion?.question) ??
            "Codex 需要你的输入")
          : "Codex 需要你的输入";

      const descLines =
        questions.length > 1
          ? questions.map((q, index) => {
              const qId = asNonEmptyString(q.id) ?? `q${index + 1}`;
              const text = asNonEmptyString(q.question) ?? asNonEmptyString(q.header) ?? qId;
              const opts = parseQuestionOptions(q.options);
              const optSuffix = opts.length > 0 ? `（选项：${opts.map((o) => o.label).join(" / ")}）` : "";
              return `${index + 1}. [${qId}] ${text}${optSuffix}`;
            })
          : questions
              .map((q) => asNonEmptyString(q.question) ?? asNonEmptyString(q.header))
              .filter((line): line is string => line !== undefined);
      const description =
        questions.length > 1
          ? `${descLines.join("\n")}\n\n请按行依次回答，或提交 JSON 对象（键为方括号内的问题标识）。`
          : descLines.length > 0
            ? descLines.join("\n")
            : undefined;

      const request: BotEngineInteractionRequest = {
        requestId,
        extensionId: "codex",
        kind: "input",
        title,
        ...(description !== undefined ? { description } : {}),
      };
      this.pendingInteractions.set(requestId, {
        requestId,
        rpcId,
        proc,
        decline,
        respond: (reply) => {
          if (reply.decision !== "input") {
            decline();
            return;
          }
          if (questions.length <= 1) {
            const qId = asNonEmptyString(firstQuestion?.id);
            if (!qId) {
              sendResult({ answers: reply.value ? { default: { answers: [reply.value] } } : {} });
            } else {
              sendResult({ answers: { [qId]: { answers: [reply.value] } } });
            }
            return;
          }

          const answers: Record<string, { answers: string[] }> = {};
          const trimmed = reply.value.trim();
          const validateAnswer = (q: Record<string, unknown>, candidate: string): string | undefined => {
            const cleaned = candidate.trim();
            if (!cleaned) return undefined;
            const opts = parseQuestionOptions(q.options);
            if (opts.length > 0 && q.isOther !== true) {
              return opts.some((opt) => opt.value === cleaned) ? cleaned : undefined;
            }
            return cleaned;
          };

          const jsonObj = trimmed.startsWith("{") ? parseSafeJsonObject(trimmed) : undefined;
          if (jsonObj) {
            for (const q of questions) {
              const qId = asNonEmptyString(q.id);
              if (!qId || !Object.hasOwn(jsonObj, qId)) continue;
              const rawVal = jsonObj[qId];
              const rawList = Array.isArray(rawVal)
                ? rawVal.filter((entry): entry is string => typeof entry === "string")
                : typeof rawVal === "string"
                  ? [rawVal]
                  : [];
              const validList = rawList
                .map((entry) => validateAnswer(q, entry))
                .filter((entry): entry is string => entry !== undefined);
              if (validList.length > 0) {
                answers[qId] = { answers: validList };
              }
            }
            sendResult({ answers });
            return;
          }

          const lines = reply.value
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          if (lines.length === questions.length) {
            questions.forEach((q, idx) => {
              const qId = asNonEmptyString(q.id);
              const line = lines[idx];
              if (!qId || line === undefined) return;
              const valid = validateAnswer(q, line);
              if (valid !== undefined) {
                answers[qId] = { answers: [valid] };
              }
            });
          } else if (lines.length === 1 && firstQuestion !== undefined) {
            const firstId = asNonEmptyString(firstQuestion.id);
            const valid = firstId ? validateAnswer(firstQuestion, lines[0]!) : undefined;
            if (firstId && valid !== undefined) {
              answers[firstId] = { answers: [valid] };
            }
          }
          sendResult({ answers });
        },
      });
      this.emit({ type: "interaction_request", request });
      return;
    }

    // Never leave an unknown server request unanswered or Codex will hang the turn.
    sendError(-32601, "Unsupported server request");
  }

  private cancelPendingInteractions(): void {
    const entries = [...this.pendingInteractions.values()];
    this.pendingInteractions.clear();
    for (const entry of entries) {
      try {
        entry.decline();
      } catch {
        // ignore
      }
      this.emit({ type: "interaction_resolved", requestId: entry.requestId });
    }
  }

  private async settleTurn(
    turn: ActiveTurnState,
    outcome: "completed" | "aborted" | "error",
    errorMessage?: string,
    rejectError?: Error,
  ): Promise<void> {
    if (turn.settled) return;
    turn.settled = true;
    if (turn.abortTimer !== undefined) {
      clearTimeout(turn.abortTimer);
      turn.abortTimer = undefined;
    }
    if (this.activeTurn === turn) {
      this.activeTurn = null;
    }

    this.cancelPendingInteractions();

    if (outcome === "completed" || outcome === "aborted") {
      const toPersist: BotCoreTranscriptMessage[] = [];
      if (turn.displayUserText.length > 0) {
        toPersist.push({
          role: "user",
          text: turn.displayUserText,
          timestamp: turn.userTimestamp,
        });
      }
      if (turn.accumulatedText.length > 0 || turn.accumulatedThinking.length > 0) {
        toPersist.push({
          role: "assistant",
          text: turn.accumulatedText,
          ...(turn.accumulatedThinking.length > 0 ? { thinking: turn.accumulatedThinking } : {}),
          timestamp: Date.now(),
        });
      }
      if (toPersist.length > 0) {
        await this.transcriptStore.appendMany(toPersist).catch(() => undefined);
      }
    }

    if (outcome === "aborted" || outcome === "error") {
      for (const [toolCallId, toolName] of turn.startedToolCalls) {
        this.emit({
          type: "tool_end",
          toolName,
          toolCallId,
          isError: true,
          resultText: "已中止",
        });
      }
      turn.startedToolCalls.clear();
    }

    this.emit({
      type: "turn_end",
      text: turn.accumulatedText,
      outcome,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });

    if (rejectError) {
      turn.reject(rejectError);
    } else if (outcome === "aborted") {
      turn.reject(makeAbortError("已中止"));
    } else if (outcome === "error") {
      turn.reject(new Error(errorMessage ?? "Codex turn failed"));
    } else {
      turn.resolve(turn.accumulatedText);
    }
  }

  private async stopProcess(): Promise<void> {
    await this.cancelCatalogProbe();
    const proc = this.proc;
    const booting = this.bootingProc;
    this.proc = null;
    this.bootingProc = null;
    this.threadId = null;
    this.appliedPermissionMode = null;
    const handles = new Set<CodexProcessHandle>();
    if (proc) handles.add(proc);
    if (booting) handles.add(booting);
    for (const handle of handles) {
      await this.terminateProcessHandle(handle);
    }
  }

  private async terminateProcessHandle(proc: CodexProcessHandle): Promise<void> {
    const { child } = proc;
    proc.closed = true;

    const closeError = new Error("codex app-server stopped");
    for (const pending of proc.pendingRequests.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(closeError);
    }
    proc.pendingRequests.clear();

    try {
      child.stdin?.end();
    } catch {
      // ignore
    }

    if (proc.exited || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    const waitExit = (timeoutMs: number): Promise<boolean> =>
      new Promise((resolve) => {
        if (proc.exited || child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const onExit = (): void => {
          clearTimeout(timer);
          child.off("exit", onExit);
          child.off("close", onExit);
          resolve(true);
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          child.off("close", onExit);
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", onExit);
        child.once("close", onExit);
      });

    const gracefulWait = waitExit(CLOSE_GRACE_TIMEOUT_MS);
    const tree = process.platform === "win32" && isWindowsScriptCommand(proc.cliCommand);
    if (child.pid !== undefined) {
      void stopAgentProcess(child, proc.env, tree).catch(() => undefined);
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }

    const exitedGracefully = await gracefulWait;
    if (!exitedGracefully && !proc.exited && child.exitCode === null && child.signalCode === null) {
      const killWait = waitExit(CLOSE_GRACE_TIMEOUT_MS);
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await killWait;
    }
  }
}
