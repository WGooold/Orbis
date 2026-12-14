import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SessionConfigurationCatalog } from "@orbis/protocol";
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
  type BotEngineInteractionReply,
  type BotEnginePromptOptions,
} from "./bot-engine.js";
import { renderBotMcpBridgeScript } from "./bot-mcp-server.js";
import {
  CLAUDE_MARKETPLACE,
  CLAUDE_PLUGIN,
  findClaudeExecutable,
} from "./claude-integration-install.js";
import { claudeLaunchConfig } from "./claude-workspace-trust.js";
import { claudeSessionConfiguration } from "./session-configuration-probe.js";

const ORBIS_CLAUDE_PLUGIN_ID = `${CLAUDE_PLUGIN}@${CLAUDE_MARKETPLACE}`;
const CONTROL_REQUEST_TIMEOUT_MS = 15_000;
const INTERRUPT_FALLBACK_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_MS = 2_000;
const MAX_STDERR_CHARS = 4_096;
const MAX_TOOL_PREVIEW_CHARS = 500;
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

export interface ClaudeBotEngineAdapterOptions {
  botId: string;
  botHome: string;
  stateDir: string;
  configDir: string;
  mcpToken: string;
  resolveCwd: () => string;
  resolveExtraDirs?: () => readonly string[];
  buildSystemPrompt: () => Promise<string>;
  initialSessionId?: string | null;
  initialModel?: string | null;
  initialThinking?: string | null;
  initialPermissionMode?: string | null;
  env?: NodeJS.ProcessEnv;
  nodeExecutable?: string;
  resolveCli?: () => Promise<AgentCommand>;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  probeCatalog?: (cwd: string, env: NodeJS.ProcessEnv) => Promise<SessionConfigurationCatalog>;
}

type JsonObject = Record<string, unknown>;

interface ClaudeModelEntry {
  value: string;
  label: string;
  displayName?: string;
  resolvedModel?: string;
  description?: string;
  thinking?: BotEngineCapabilityOption[];
  defaultThinking?: string;
}

interface PendingControlRequest {
  resolve: (data: JsonObject) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingInteraction {
  proc: RunningClaudeProcess;
  input: JsonObject;
}

interface TurnResolution {
  outcome: "completed" | "aborted" | "error";
  text: string;
  thinking: string;
  hasAnyOutput: boolean;
  unendedToolCalls: Array<{ toolCallId: string; toolName: string }>;
  errorMessage?: string;
  exitedUnexpectedly?: boolean;
  isResumeError?: boolean;
}

interface ActiveTurn {
  proc: RunningClaudeProcess;
  aborted: boolean;
  accumulatedText: string;
  accumulatedThinking: string;
  currentMessageId: string;
  streamedTextByMsgId: Map<string, string>;
  streamedThinkingByMsgId: Map<string, string>;
  hasAnyOutput: boolean;
  startedToolCalls: Map<string, { toolName: string }>;
  endedToolCallIds: Set<string>;
  interruptFallbackTimer: ReturnType<typeof setTimeout> | null;
  resolve: (resolution: TurnResolution) => void;
}

interface RunningClaudeProcess {
  child: ChildProcess;
  launchEnv: NodeJS.ProcessEnv;
  killProcessGroup: boolean;
  resumedFromSessionId: string | null;
  lastSystemPromptDigest: string;
  completedTurns: number;
  initialized: boolean;
  restartNeededForThinking: boolean;
  exited: boolean;
  stderrTail: string;
  stdoutBuffer: string;
  stdoutDecoder: StringDecoder;
  pendingControlRequests: Map<string, PendingControlRequest>;
}

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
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

async function writeFileAtomic(filePath: string, content: string, mode: number): Promise<void> {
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

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatToolInputPreview(toolName: string, input: JsonObject): string | undefined {
  if (Object.keys(input).length === 0) return undefined;
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (toolName === "Bash" || command.length > 0) {
    const desc = typeof input.description === "string" ? input.description.trim() : "";
    if (desc && command) return truncateText(`${desc}\n$ ${command}`, MAX_TOOL_PREVIEW_CHARS);
    if (command) return truncateText(command, MAX_TOOL_PREVIEW_CHARS);
  }
  const filePath =
    typeof input.file_path === "string" && input.file_path.trim()
      ? input.file_path.trim()
      : typeof input.path === "string" && input.path.trim()
        ? input.path.trim()
        : "";
  if (filePath) return truncateText(filePath, MAX_TOOL_PREVIEW_CHARS);

  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (url) return truncateText(url, MAX_TOOL_PREVIEW_CHARS);

  try {
    const serialized = JSON.stringify(input);
    return serialized ? truncateText(serialized, MAX_TOOL_PREVIEW_CHARS) : undefined;
  } catch {
    return undefined;
  }
}

function extractToolResultText(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isPlainObject(item) && typeof item.text === "string") {
        parts.push(item.text);
      } else if (item !== undefined && item !== null) {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          // Ignore unserializable tool result block
        }
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isPlainObject(raw) && typeof raw.text === "string") {
    return raw.text;
  }
  if (raw !== undefined && raw !== null) {
    try {
      return JSON.stringify(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseEffortLevels(raw: unknown): BotEngineCapabilityOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels: BotEngineCapabilityOption[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      const value = item.trim();
      levels.push({ value, label: value });
    } else if (isPlainObject(item) && typeof item.value === "string" && item.value.trim()) {
      const value = item.value.trim();
      const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : value;
      const description =
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
      levels.push({
        value,
        label,
        ...(description !== undefined ? { description } : {}),
      });
    }
  }
  return levels;
}

/**
 * Headless persistent Claude Code Bot engine adapter (`kind = "claude"`).
 *
 * Spawns `claude -p --input-format stream-json --output-format stream-json` directly with zero
 * terminal windows, isolates Orbis's classic TUI hook plugin via a private `--settings` file,
 * wires the Bot's foreman tools over MCP (`--mcp-config`), and forwards non-Orbis tool approvals
 * through `can_use_tool` control requests.
 */
export class ClaudeBotEngineAdapter implements BotEngineAdapter {
  readonly kind = "claude" as const;
  private readonly options: ClaudeBotEngineAdapterOptions;
  private readonly transcriptStore: BotEngineTranscriptStore;
  private readonly listeners = new Set<(event: BotEngineEvent) => void>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();

  private proc: RunningClaudeProcess | null = null;
  private activeTurn: ActiveTurn | null = null;
  private turnInProgress = false;
  private promptAborted = false;
  private closed = false;

  private engineSessionId: string | null;
  private preferredModel: string | null;
  private preferredThinking: string | null;
  private preferredPermissionMode: string | null;

  private observedModel: string | null = null;
  private observedPermissionMode: string | null = null;
  private defaultModel: string | null = null;
  private defaultThinking: string | null = null;
  private defaultPermissionMode: string | null = null;

  private modelCatalogEntries: ClaudeModelEntry[] | undefined;
  private fallbackEffortLevels: BotEngineCapabilityOption[] | undefined;
  private permissionModes: BotEngineCapabilityOption[] = [...CLAUDE_PERMISSION_MODE_OPTIONS];
  private ready = false;
  private unavailableReason: string | undefined;

  constructor(options: ClaudeBotEngineAdapterOptions) {
    this.options = options;
    this.transcriptStore = new BotEngineTranscriptStore(options.botHome, "claude");
    this.engineSessionId = normalizeOptionalString(options.initialSessionId);
    this.preferredModel = normalizeModelPreference(options.initialModel);
    this.preferredThinking = normalizeOptionalString(options.initialThinking);
    const initialMode = normalizeOptionalString(options.initialPermissionMode);
    this.preferredPermissionMode = initialMode ? fromCliPermissionMode(initialMode) : null;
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
    return this.turnInProgress;
  }

  getEngineSessionId(): string | null {
    return this.engineSessionId;
  }

  private buildLaunchEnv(): NodeJS.ProcessEnv {
    const baseEnv = this.options.env ?? process.env;
    const launchConfig = claudeLaunchConfig(this.options.configDir, baseEnv);
    const launchEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...CLAUDE_STARTUP_ENV,
      ORBIS_LOOPBACK_FILE: join(this.options.stateDir, "loopback.json"),
    };
    if (launchConfig.directory === undefined) {
      delete launchEnv.CLAUDE_CONFIG_DIR;
    } else {
      launchEnv.CLAUDE_CONFIG_DIR = launchConfig.directory;
    }
    return launchEnv;
  }

  private async resolveCliCommand(launchEnv: NodeJS.ProcessEnv): Promise<AgentCommand> {
    if (this.options.resolveCli) {
      return this.options.resolveCli();
    }
    const executable = await findClaudeExecutable(launchEnv);
    if (!executable) {
      throw new Error("没有找到 Claude Code（claude 命令），请先在电脑上安装");
    }
    return claudeCommandForEntry(executable, launchEnv);
  }

  private findMatchingModelEntry(): ClaudeModelEntry | undefined {
    const entries = this.modelCatalogEntries;
    if (!entries || entries.length === 0) return undefined;
    const active = this.preferredModel ?? this.observedModel ?? this.defaultModel;
    if (active) {
      const exact = entries.find((entry) => entry.value === active);
      if (exact) return exact;
      const byResolved = entries.find((entry) => entry.resolvedModel === active);
      if (byResolved) return byResolved;
    }
    return entries.find((entry) => entry.value === "default") ?? entries[0];
  }

  private resolveThinkingLevels(): BotEngineCapabilityOption[] {
    const matched = this.findMatchingModelEntry();
    if (matched?.thinking !== undefined) {
      return matched.thinking.map((opt) => ({ ...opt }));
    }
    if (this.fallbackEffortLevels !== undefined) {
      return this.fallbackEffortLevels.map((opt) => ({ ...opt }));
    }
    return [];
  }

  private applySessionCatalog(catalog: SessionConfigurationCatalog): void {
    this.modelCatalogEntries = catalog.models.map((model) => {
      const thinking = model.thinking.map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(opt.description !== undefined ? { description: opt.description } : {}),
      }));
      return {
        value: model.value,
        label: model.label,
        thinking,
        ...(model.defaultThinking !== undefined ? { defaultThinking: model.defaultThinking } : {}),
      };
    });

    if (typeof catalog.defaults.model === "string" && catalog.defaults.model.trim()) {
      this.defaultModel = catalog.defaults.model.trim();
    }
    if (typeof catalog.defaults.thinking === "string" && catalog.defaults.thinking.trim()) {
      this.defaultThinking = catalog.defaults.thinking.trim();
    }

    const modePerm = catalog.permissions.find((p) => p.id === "mode") ?? catalog.permissions[0];
    if (modePerm && modePerm.options.length > 0) {
      this.permissionModes = modePerm.options.map((opt) => ({
        value: fromCliPermissionMode(opt.value),
        label: opt.label,
        ...(opt.description !== undefined ? { description: opt.description } : {}),
      }));
    } else {
      this.permissionModes = [...CLAUDE_PERMISSION_MODE_OPTIONS];
    }

    const defaultModeRaw =
      catalog.defaults.permissions?.mode ?? modePerm?.currentValue;
    if (typeof defaultModeRaw === "string" && defaultModeRaw.trim()) {
      this.defaultPermissionMode = fromCliPermissionMode(defaultModeRaw);
    }

    this.ready = true;
    this.unavailableReason = undefined;
  }

  private applyInitializeResponse(data: JsonObject): void {
    if (Array.isArray(data.models)) {
      const parsedModels: ClaudeModelEntry[] = [];
      for (const raw of data.models) {
        if (!isPlainObject(raw) || typeof raw.value !== "string" || !raw.value.trim()) continue;
        const value = raw.value.trim();
        const displayName =
          typeof raw.displayName === "string" && raw.displayName.trim()
            ? raw.displayName.trim()
            : undefined;
        const resolvedModel =
          typeof raw.resolvedModel === "string" && raw.resolvedModel.trim()
            ? raw.resolvedModel.trim()
            : undefined;
        const label =
          resolvedModel !== undefined
            ? `${displayName ?? value} (${resolvedModel})`
            : (displayName ?? value);
        const description =
          typeof raw.description === "string" && raw.description.trim()
            ? raw.description.trim()
            : undefined;
        const thinking = parseEffortLevels(raw.supportedEffortLevels ?? raw.supported_effort_levels);
        const defaultThinking =
          typeof raw.defaultEffortLevel === "string" && raw.defaultEffortLevel.trim()
            ? raw.defaultEffortLevel.trim()
            : undefined;
        parsedModels.push({
          value,
          label,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(resolvedModel !== undefined ? { resolvedModel } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(thinking !== undefined ? { thinking } : {}),
          ...(defaultThinking !== undefined ? { defaultThinking } : {}),
        });
      }
      this.modelCatalogEntries = parsedModels;
    }

    const topEffort = parseEffortLevels(data.supportedEffortLevels ?? data.supported_effort_levels);
    if (topEffort !== undefined) {
      this.fallbackEffortLevels = topEffort;
    }

    const rawMode =
      typeof data.current_permission_mode === "string"
        ? data.current_permission_mode
        : typeof data.currentPermissionMode === "string"
          ? data.currentPermissionMode
          : undefined;
    if (rawMode && rawMode.trim()) {
      this.observedPermissionMode = fromCliPermissionMode(rawMode);
    }

    const rawModel =
      typeof data.current_model === "string"
        ? data.current_model
        : typeof data.model === "string"
          ? data.model
          : undefined;
    if (rawModel && rawModel.trim()) {
      this.observedModel = rawModel.trim();
    }

    this.ready = true;
    this.unavailableReason = undefined;
  }

  private async resolveClaudeProbeEntry(launchEnv: NodeJS.ProcessEnv): Promise<string | null> {
    if (!this.options.resolveCli) {
      return (await findClaudeExecutable(launchEnv)) ?? null;
    }
    const cli = await this.options.resolveCli();
    if (cli.packageEntry && cli.packageEntry.trim()) {
      return cli.packageEntry.trim();
    }
    if (cli.prefixArgs.length > 0) {
      const scriptArg = cli.prefixArgs.find(
        (arg) => !arg.startsWith("-") && /\.[cm]?js$/iu.test(arg),
      );
      if (scriptArg) {
        return scriptArg;
      }
      if (/(?:^|[\\/])(?:node|bun)(?:\.exe)?$/iu.test(cli.command)) {
        const firstPositional = cli.prefixArgs.find((arg) => !arg.startsWith("-"));
        if (firstPositional) {
          return firstPositional;
        }
        return (await findClaudeExecutable(launchEnv)) ?? null;
      }
    }
    return cli.command;
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    if (this.proc && !this.proc.exited && this.proc.initialized) {
      return this.getCachedCapabilities();
    }

    const cwd = this.options.resolveCwd();
    const launchEnv = this.buildLaunchEnv();

    try {
      let catalog: SessionConfigurationCatalog;
      if (this.options.probeCatalog) {
        catalog = await this.options.probeCatalog(cwd, launchEnv);
      } else {
        const cliEntry = await this.resolveClaudeProbeEntry(launchEnv);
        if (!cliEntry) {
          this.ready = false;
          this.unavailableReason = "没有找到 Claude Code（claude 命令），请先在电脑上安装";
          return this.getCachedCapabilities();
        }
        catalog = await claudeSessionConfiguration(cliEntry, cwd, launchEnv);
      }
      this.applySessionCatalog(catalog);
    } catch (error) {
      this.ready = false;
      this.unavailableReason = error instanceof Error ? error.message : String(error);
    }

    return this.getCachedCapabilities();
  }

  getCachedCapabilities(): BotEngineCapabilities {
    const matched = this.findMatchingModelEntry();
    const currentModel = this.preferredModel ?? this.observedModel ?? this.defaultModel ?? null;
    const resolvedId = matched?.resolvedModel ?? currentModel;
    const currentModelInfo =
      resolvedId !== null
        ? {
            provider: "claude",
            id: resolvedId,
            ...(matched?.displayName !== undefined ? { name: matched.displayName } : {}),
          }
        : null;
    const modelLabel = matched?.label ?? this.observedModel ?? this.preferredModel ?? null;
    const currentThinking =
      this.preferredThinking ?? matched?.defaultThinking ?? this.defaultThinking ?? null;
    const currentPermissionMode =
      this.preferredPermissionMode ??
      this.observedPermissionMode ??
      this.defaultPermissionMode ??
      null;

    const models: BotEngineCapabilityOption[] | undefined = this.modelCatalogEntries?.map(
      (entry) => ({
        value: entry.value,
        label: entry.label,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
      }),
    );

    return {
      ...(models !== undefined ? { models } : {}),
      thinkingLevels: this.resolveThinkingLevels(),
      permissionModes: this.permissionModes.map((opt) => ({ ...opt })),
      currentModel,
      currentModelInfo,
      currentThinking,
      currentPermissionMode,
      modelLabel,
      ready: this.ready,
      ...(!this.ready && this.unavailableReason !== undefined
        ? { unavailableReason: this.unavailableReason }
        : {}),
    };
  }

  readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return this.transcriptStore.read();
  }

  private async prepareSupportFiles(initialSystemPrompt: string): Promise<{
    settingsFilePath: string;
    mcpBridgePath: string;
    mcpConfigPath: string;
    systemPromptPath: string;
  }> {
    const binDir = join(this.options.botHome, "bin");
    await mkdir(binDir, { recursive: true, mode: 0o700 });

    const settingsFilePath = join(binDir, "claude-foreman-settings.json");
    const settingsPayload = {
      enabledPlugins: {
        [ORBIS_CLAUDE_PLUGIN_ID]: false,
      },
      skipDangerousModePermissionPrompt: true,
    };
    await writeFile(settingsFilePath, `${JSON.stringify(settingsPayload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(settingsFilePath, 0o600).catch(() => undefined);

    const systemPromptPath = join(binDir, "claude-system-prompt.txt");
    await writeFileAtomic(systemPromptPath, initialSystemPrompt, 0o600);

    const mcpBridgePath = join(binDir, "orbis-bot-mcp.cjs");
    const bridgeScript = renderBotMcpBridgeScript({
      botId: this.options.botId,
      mcpToken: this.options.mcpToken,
      stateDir: this.options.stateDir,
    });
    await writeFile(mcpBridgePath, bridgeScript, { encoding: "utf8", mode: 0o700 });
    await chmod(mcpBridgePath, 0o700).catch(() => undefined);

    const nodeExec = this.options.nodeExecutable ?? process.execPath;
    const mcpConfigPath = join(binDir, "claude-mcp-config.json");
    const mcpConfigPayload = {
      mcpServers: {
        orbis_bot: {
          command: nodeExec,
          args: [mcpBridgePath],
          env: {
            ORBIS_LOOPBACK_FILE: join(this.options.stateDir, "loopback.json"),
          },
        },
      },
    };
    await writeFile(mcpConfigPath, `${JSON.stringify(mcpConfigPayload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(mcpConfigPath, 0o600).catch(() => undefined);

    return { settingsFilePath, mcpBridgePath, mcpConfigPath, systemPromptPath };
  }

  private buildExtraDirArgs(cwd: string): string[] {
    const extraDirs = this.options.resolveExtraDirs?.() ?? [];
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

  private writeJsonLine(proc: RunningClaudeProcess, payload: JsonObject): void {
    const stdin = proc.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || proc.exited) {
      throw new Error("Claude stdin stream is closed");
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendControlRequest(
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

      proc.pendingControlRequests.set(requestId, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });

      try {
        this.writeJsonLine(proc, {
          type: "control_request",
          request_id: requestId,
          request,
        });
      } catch (error) {
        clearTimeout(timer);
        proc.pendingControlRequests.delete(requestId);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private bindSessionId(candidate: unknown): void {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    if (this.engineSessionId !== trimmed) {
      this.engineSessionId = trimmed;
      this.emit({ type: "session_bound", engineSessionId: trimmed });
    }
  }

  private async spawnAndInitialize(allowResume: boolean): Promise<{
    proc: RunningClaudeProcess;
    attemptedResume: boolean;
  }> {
    const launchEnv = this.buildLaunchEnv();
    const cli = await this.resolveCliCommand(launchEnv);
    const cwd = this.options.resolveCwd();
    const initialSystemPrompt = await this.options.buildSystemPrompt();
    const systemPromptDigest = sha256(initialSystemPrompt);
    const { settingsFilePath, mcpConfigPath, systemPromptPath } =
      await this.prepareSupportFiles(initialSystemPrompt);
    const addDirArgs = this.buildExtraDirArgs(cwd);

    const resumeSessionId = allowResume ? this.engineSessionId : null;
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
      ...(this.preferredModel ? ["--model", this.preferredModel] : []),
      ...(this.preferredThinking ? ["--effort", this.preferredThinking] : []),
      ...(this.preferredPermissionMode
        ? ["--permission-mode", toCliPermissionMode(this.preferredPermissionMode)]
        : []),
    ];

    const invocation = agentInvocation(cli, claudeArgs, launchEnv);
    const spawnOptions: SpawnOptions = {
      cwd,
      env: launchEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };

    const child = (this.options.spawnProcess ?? spawn)(
      invocation.command,
      invocation.args,
      spawnOptions,
    );

    const killProcessGroup =
      this.options.spawnProcess === undefined &&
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

    this.proc = proc;
    this.attachProcessListeners(proc);

    try {
      const initData = await this.sendControlRequest(proc, { subtype: "initialize" });
      if (this.proc !== proc || proc.exited || this.closed) {
        throw new Error("Claude process closed during initialize handshake");
      }
      proc.initialized = true;
      this.applyInitializeResponse(initData);
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
      return { proc, attemptedResume: resumeSessionId !== null };
    } catch (error) {
      await this.terminateProcess(proc);
      if (this.proc === proc) {
        this.proc = null;
      }
      const wrapped = error instanceof Error ? error : new Error(String(error));
      (wrapped as Error & { attemptedResume?: boolean }).attemptedResume =
        resumeSessionId !== null;
      throw wrapped;
    }
  }

  private attachProcessListeners(proc: RunningClaudeProcess): void {
    const { child } = proc;

    child.stdin?.on("error", () => {
      // Ignore EPIPE when the process exits concurrently with a write
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      proc.stderrTail = (proc.stderrTail + text).slice(-MAX_STDERR_CHARS);
    });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : proc.stdoutDecoder.write(chunk);
      proc.stdoutBuffer += text;
      this.drainStdoutBuffer(proc, false);
    });

    child.stdout?.on("end", () => {
      const tail = proc.stdoutDecoder.end();
      if (tail) proc.stdoutBuffer += tail;
      this.drainStdoutBuffer(proc, true);
    });

    child.on("error", (error: Error) => {
      this.handleProcessTerminated(proc, `Claude process error: ${error.message}`);
    });

    child.on("exit", (code, signal) => {
      const tail = proc.stdoutDecoder.end();
      if (tail) proc.stdoutBuffer += tail;
      this.drainStdoutBuffer(proc, true);

      const parts = [
        code !== null ? `code=${code}` : null,
        signal !== null ? `signal=${signal}` : null,
      ].filter((part): part is string => part !== null);
      const stderrSnippet = proc.stderrTail.trim().split(/\r?\n/u).slice(-3).join(" ").trim();
      const suffix = stderrSnippet ? `: ${truncateText(stderrSnippet, 300)}` : "";
      const detail = `Claude process exited${parts.length > 0 ? ` (${parts.join(", ")})` : ""}${suffix}`;
      this.handleProcessTerminated(proc, detail);
    });
  }

  /** Strict LF JSONL parser (never splits on Unicode LS/PS like Node readline). */
  private drainStdoutBuffer(proc: RunningClaudeProcess, flush: boolean): void {
    while (true) {
      const newlineIndex = proc.stdoutBuffer.indexOf("\n");
      if (newlineIndex < 0) break;
      let rawLine = proc.stdoutBuffer.slice(0, newlineIndex);
      proc.stdoutBuffer = proc.stdoutBuffer.slice(newlineIndex + 1);
      if (rawLine.endsWith("\r")) rawLine = rawLine.slice(0, -1);
      this.parseAndHandleLine(proc, rawLine);
    }
    if (flush && proc.stdoutBuffer.length > 0) {
      let tail = proc.stdoutBuffer;
      proc.stdoutBuffer = "";
      if (tail.endsWith("\r")) tail = tail.slice(0, -1);
      this.parseAndHandleLine(proc, tail);
    }
  }

  private parseAndHandleLine(proc: RunningClaudeProcess, rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    this.handleFrame(proc, parsed);
  }

  private collectUnendedToolCalls(
    turn: ActiveTurn,
  ): Array<{ toolCallId: string; toolName: string }> {
    const unended: Array<{ toolCallId: string; toolName: string }> = [];
    for (const [toolCallId, info] of turn.startedToolCalls) {
      if (turn.endedToolCallIds.has(toolCallId)) continue;
      turn.endedToolCallIds.add(toolCallId);
      unended.push({ toolCallId, toolName: info.toolName });
    }
    return unended;
  }

  private handleProcessTerminated(proc: RunningClaudeProcess, reason: string): void {
    if (proc.exited) return;
    proc.exited = true;

    if (this.proc === proc) {
      this.proc = null;
    }

    for (const [requestId, pending] of proc.pendingControlRequests) {
      clearTimeout(pending.timer);
      proc.pendingControlRequests.delete(requestId);
      pending.reject(new Error(reason));
    }

    this.cancelInteractionsForProcess(proc, false);

    if (this.activeTurn && this.activeTurn.proc === proc) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      if (turn.interruptFallbackTimer !== null) {
        clearTimeout(turn.interruptFallbackTimer);
        turn.interruptFallbackTimer = null;
      }
      turn.resolve({
        outcome: turn.aborted ? "aborted" : "error",
        text: turn.accumulatedText,
        thinking: turn.accumulatedThinking,
        hasAnyOutput: turn.hasAnyOutput,
        unendedToolCalls: this.collectUnendedToolCalls(turn),
        ...(!turn.aborted ? { errorMessage: reason } : {}),
        exitedUnexpectedly: !turn.aborted,
      });
    }
  }

  private handleFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const frameType = typeof frame.type === "string" ? frame.type : "";

    if (frameType === "control_response") {
      this.handleControlResponseFrame(proc, frame);
      return;
    }

    if (frameType === "control_request") {
      this.handleIncomingControlRequestFrame(proc, frame);
      return;
    }

    this.bindSessionId(frame.session_id);

    if (frameType === "system") {
      this.handleSystemFrame(frame);
      return;
    }

    if (frameType === "stream_event") {
      this.handleStreamEventFrame(proc, frame);
      return;
    }

    if (frameType === "assistant") {
      this.handleAssistantFrame(proc, frame);
      return;
    }

    if (frameType === "user") {
      this.handleUserFrame(proc, frame);
      return;
    }

    if (frameType === "result") {
      this.handleResultFrame(proc, frame);
    }
  }

  private handleControlResponseFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const response = asObject(frame.response);
    const requestId = typeof response.request_id === "string" ? response.request_id : "";
    if (!requestId) return;
    const pending = proc.pendingControlRequests.get(requestId);
    if (!pending) return;

    clearTimeout(pending.timer);
    proc.pendingControlRequests.delete(requestId);

    if (response.subtype === "success") {
      pending.resolve(asObject(response.response));
      return;
    }
    const errMsg =
      typeof response.error === "string" && response.error.trim()
        ? response.error.trim()
        : "Claude control request failed";
    pending.reject(new Error(errMsg));
  }

  private handleIncomingControlRequestFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const requestId = typeof frame.request_id === "string" ? frame.request_id : "";
    if (!requestId) return;

    const request = asObject(frame.request);
    const subtype = typeof request.subtype === "string" ? request.subtype : "";

    if (subtype === "can_use_tool") {
      const toolName = typeof request.tool_name === "string" ? request.tool_name : "";
      const input = isPlainObject(request.input) ? request.input : {};

      if (isOrbisBotMcpToolName(toolName)) {
        try {
          this.writeJsonLine(proc, {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: {
                behavior: "allow",
                updatedInput: input,
              },
            },
          });
        } catch {
          // Process exited before response could be written
        }
        return;
      }

      this.pendingInteractions.set(requestId, { proc, input });
      const description = formatToolInputPreview(toolName, input);
      this.emit({
        type: "interaction_request",
        request: {
          requestId,
          extensionId: "claude",
          kind: "confirm",
          title: `允许 Claude 使用 ${toolName || "工具"}`,
          ...(description !== undefined ? { description } : {}),
        },
      });
      return;
    }

    try {
      this.writeJsonLine(proc, {
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Unsupported control request subtype: ${subtype || "unknown"}`,
        },
      });
    } catch {
      // Ignore write failure on closed stdin
    }
  }

  private handleSystemFrame(frame: JsonObject): void {
    if (frame.subtype !== "init") return;
    let capabilitiesUpdated = false;

    if (typeof frame.model === "string" && frame.model.trim()) {
      const model = frame.model.trim();
      if (this.observedModel !== model) {
        this.observedModel = model;
        capabilitiesUpdated = true;
      }
    }

    const rawMode =
      typeof frame.permissionMode === "string"
        ? frame.permissionMode
        : typeof frame.permission_mode === "string"
          ? frame.permission_mode
          : undefined;
    if (rawMode && rawMode.trim()) {
      const canonical = fromCliPermissionMode(rawMode);
      if (this.observedPermissionMode !== canonical) {
        this.observedPermissionMode = canonical;
        capabilitiesUpdated = true;
      }
    }

    if (capabilitiesUpdated) {
      this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
    }
  }

  private appendStreamedText(turn: ActiveTurn, delta: string): void {
    const msgId = turn.currentMessageId;
    const prev = turn.streamedTextByMsgId.get(msgId) ?? "";
    turn.streamedTextByMsgId.set(msgId, prev + delta);
    turn.accumulatedText += delta;
    turn.hasAnyOutput = true;
    this.emit({ type: "text_delta", delta });
  }

  private appendStreamedThinking(turn: ActiveTurn, delta: string): void {
    const msgId = turn.currentMessageId;
    const prev = turn.streamedThinkingByMsgId.get(msgId) ?? "";
    turn.streamedThinkingByMsgId.set(msgId, prev + delta);
    turn.accumulatedThinking += delta;
    turn.hasAnyOutput = true;
    this.emit({ type: "thinking_delta", delta });
  }

  private handleStreamEventFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.activeTurn;
    if (!turn || turn.proc !== proc) return;

    const event = asObject(frame.event);
    const eventType = typeof event.type === "string" ? event.type : "";

    if (eventType === "message_start") {
      const msg = asObject(event.message);
      turn.currentMessageId =
        typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : DEFAULT_CLAUDE_MESSAGE_ID;
      return;
    }

    if (eventType === "content_block_start") {
      const block = asObject(event.content_block);
      const blockType = typeof block.type === "string" ? block.type : "";
      if (blockType === "tool_use") {
        const toolCallId =
          typeof block.id === "string" && block.id.trim()
            ? block.id.trim()
            : `tool-${randomUUID()}`;
        const toolName =
          typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
        if (!turn.startedToolCalls.has(toolCallId)) {
          turn.startedToolCalls.set(toolCallId, { toolName });
          turn.hasAnyOutput = true;
          const args =
            isPlainObject(block.input) && Object.keys(block.input).length > 0
              ? block.input
              : undefined;
          this.emit({
            type: "tool_start",
            toolName,
            toolCallId,
            ...(args !== undefined ? { args } : {}),
          });
        }
      } else if (blockType === "text" && typeof block.text === "string" && block.text.length > 0) {
        this.appendStreamedText(turn, block.text);
      } else if (
        blockType === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking.length > 0
      ) {
        this.appendStreamedThinking(turn, block.thinking);
      }
      return;
    }

    if (eventType === "content_block_delta") {
      const delta = asObject(event.delta);
      const deltaType = typeof delta.type === "string" ? delta.type : "";
      if (deltaType === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        this.appendStreamedText(turn, delta.text);
      } else if (
        deltaType === "thinking_delta" &&
        typeof delta.thinking === "string" &&
        delta.thinking.length > 0
      ) {
        this.appendStreamedThinking(turn, delta.thinking);
      }
    }
  }

  private handleAssistantFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.activeTurn;
    if (!turn || turn.proc !== proc) return;

    const message = asObject(frame.message);
    const rawMsgId =
      typeof message.id === "string" && message.id.trim() ? message.id.trim() : undefined;
    const msgId = rawMsgId ?? turn.currentMessageId;
    if (rawMsgId !== undefined) {
      turn.currentMessageId = rawMsgId;
    }
    const content = Array.isArray(message.content) ? message.content : [];

    let fullThinking = "";
    let fullText = "";
    const toolStarts: Array<{
      toolName: string;
      toolCallId: string;
      args: JsonObject | undefined;
    }> = [];

    for (const rawBlock of content) {
      if (!isPlainObject(rawBlock)) continue;
      const blockType = typeof rawBlock.type === "string" ? rawBlock.type : "";

      if (blockType === "tool_use") {
        const toolCallId =
          typeof rawBlock.id === "string" && rawBlock.id.trim()
            ? rawBlock.id.trim()
            : `tool-${randomUUID()}`;
        const toolName =
          typeof rawBlock.name === "string" && rawBlock.name.trim()
            ? rawBlock.name.trim()
            : "tool";
        if (!turn.startedToolCalls.has(toolCallId)) {
          turn.startedToolCalls.set(toolCallId, { toolName });
          turn.hasAnyOutput = true;
          const args = isPlainObject(rawBlock.input) ? rawBlock.input : undefined;
          toolStarts.push({ toolName, toolCallId, args });
        }
      } else if (blockType === "thinking") {
        const thinkingText =
          typeof rawBlock.thinking === "string"
            ? rawBlock.thinking
            : typeof rawBlock.text === "string"
              ? rawBlock.text
              : "";
        if (thinkingText.length > 0) {
          fullThinking += thinkingText;
        }
      } else if (blockType === "text") {
        const text = typeof rawBlock.text === "string" ? rawBlock.text : "";
        if (text.length > 0) {
          fullText += text;
        }
      }
    }

    if (fullThinking.length > 0) {
      const alreadyStreamed = turn.streamedThinkingByMsgId.get(msgId) ?? "";
      if (alreadyStreamed.length === 0) {
        turn.streamedThinkingByMsgId.set(msgId, fullThinking);
        turn.accumulatedThinking += fullThinking;
        turn.hasAnyOutput = true;
        this.emit({ type: "thinking_delta", delta: fullThinking });
      } else if (fullThinking.startsWith(alreadyStreamed)) {
        const suffix = fullThinking.slice(alreadyStreamed.length);
        if (suffix.length > 0) {
          turn.streamedThinkingByMsgId.set(msgId, fullThinking);
          turn.accumulatedThinking += suffix;
          turn.hasAnyOutput = true;
          this.emit({ type: "thinking_delta", delta: suffix });
        }
      }
    }

    if (fullText.length > 0) {
      const alreadyStreamed = turn.streamedTextByMsgId.get(msgId) ?? "";
      if (alreadyStreamed.length === 0) {
        turn.streamedTextByMsgId.set(msgId, fullText);
        turn.accumulatedText += fullText;
        turn.hasAnyOutput = true;
        this.emit({ type: "text_delta", delta: fullText });
      } else if (fullText.startsWith(alreadyStreamed)) {
        const suffix = fullText.slice(alreadyStreamed.length);
        if (suffix.length > 0) {
          turn.streamedTextByMsgId.set(msgId, fullText);
          turn.accumulatedText += suffix;
          turn.hasAnyOutput = true;
          this.emit({ type: "text_delta", delta: suffix });
        }
      }
    }

    for (const tool of toolStarts) {
      this.emit({
        type: "tool_start",
        toolName: tool.toolName,
        toolCallId: tool.toolCallId,
        ...(tool.args !== undefined ? { args: tool.args } : {}),
      });
    }
  }

  private handleUserFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.activeTurn;
    if (!turn || turn.proc !== proc) return;

    const message = asObject(frame.message);
    const content = Array.isArray(message.content) ? message.content : [];

    for (const rawBlock of content) {
      if (!isPlainObject(rawBlock) || rawBlock.type !== "tool_result") continue;
      const toolCallId =
        typeof rawBlock.tool_use_id === "string" ? rawBlock.tool_use_id.trim() : "";
      if (!toolCallId || turn.endedToolCallIds.has(toolCallId)) continue;

      turn.endedToolCallIds.add(toolCallId);
      const started = turn.startedToolCalls.get(toolCallId);
      const toolName =
        started?.toolName ??
        (typeof rawBlock.tool_name === "string" && rawBlock.tool_name.trim()
          ? rawBlock.tool_name.trim()
          : "tool");
      const isError = Boolean(rawBlock.is_error);
      const resultText = extractToolResultText(rawBlock.content);

      this.emit({
        type: "tool_end",
        toolName,
        toolCallId,
        isError,
        ...(resultText !== undefined ? { resultText } : {}),
      });
    }
  }

  private handleResultFrame(proc: RunningClaudeProcess, frame: JsonObject): void {
    const turn = this.activeTurn;
    if (!turn || turn.proc !== proc) return;

    this.activeTurn = null;
    if (turn.interruptFallbackTimer !== null) {
      clearTimeout(turn.interruptFallbackTimer);
      turn.interruptFallbackTimer = null;
    }

    const isError = Boolean(frame.is_error);
    const resultString = typeof frame.result === "string" ? frame.result : "";
    const finalText =
      turn.accumulatedText.length > 0
        ? turn.accumulatedText
        : !isError
          ? resultString
          : "";

    let errorMessage: string | undefined;
    if (isError) {
      if (resultString.trim()) {
        errorMessage = resultString.trim();
      } else if (Array.isArray(frame.errors)) {
        const joined = frame.errors
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .join("; ");
        if (joined) errorMessage = joined;
      } else if (typeof frame.error === "string" && frame.error.trim()) {
        errorMessage = frame.error.trim();
      }
      errorMessage ??= "Claude turn failed";
    }

    const outcome: TurnResolution["outcome"] = turn.aborted
      ? "aborted"
      : isError
        ? "error"
        : "completed";

    const isResumeError =
      isError &&
      !turn.aborted &&
      !turn.hasAnyOutput &&
      errorMessage !== undefined &&
      RESUME_ERROR_PATTERN.test(errorMessage);

    turn.resolve({
      outcome,
      text: finalText,
      thinking: turn.accumulatedThinking,
      hasAnyOutput: turn.hasAnyOutput,
      unendedToolCalls: outcome === "completed" ? [] : this.collectUnendedToolCalls(turn),
      ...(outcome === "error" && errorMessage !== undefined ? { errorMessage } : {}),
      ...(isResumeError ? { isResumeError: true } : {}),
    });
  }

  private cancelInteractionsForProcess(proc: RunningClaudeProcess | null, sendDeny: boolean): void {
    for (const [requestId, pending] of this.pendingInteractions) {
      if (proc !== null && pending.proc !== proc) continue;
      this.pendingInteractions.delete(requestId);
      if (sendDeny && !pending.proc.exited) {
        try {
          this.writeJsonLine(pending.proc, {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: {
                behavior: "deny",
                message: "操作已中止",
              },
            },
          });
        } catch {
          // Process stdin already closed
        }
      }
      this.emit({ type: "interaction_resolved", requestId });
    }
  }

  async respondInteraction(requestId: string, reply: BotEngineInteractionReply): Promise<boolean> {
    const pending = this.pendingInteractions.get(requestId);
    if (!pending) return false;
    if (pending.proc.exited) {
      return false;
    }

    const allowed = reply.decision === "confirm" && reply.confirmed === true;
    this.pendingInteractions.delete(requestId);
    try {
      this.writeJsonLine(pending.proc, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: allowed
            ? { behavior: "allow", updatedInput: pending.input }
            : { behavior: "deny", message: "用户拒绝了本次工具调用" },
        },
      });
    } catch {
      this.pendingInteractions.set(requestId, pending);
      return false;
    }

    this.emit({ type: "interaction_resolved", requestId });
    return true;
  }

  private async ensureProcessForTurn(allowResume: boolean): Promise<{
    proc: RunningClaudeProcess;
    freshlyBooted: boolean;
  }> {
    if (this.proc && !this.proc.exited && this.proc.restartNeededForThinking) {
      await this.stopRunningProcess();
    }
    if (this.proc && !this.proc.exited && this.proc.initialized) {
      return { proc: this.proc, freshlyBooted: false };
    }
    if (this.proc) {
      await this.stopRunningProcess();
    }

    try {
      const { proc } = await this.spawnAndInitialize(allowResume);
      return { proc, freshlyBooted: true };
    } catch (error) {
      const attemptedResume =
        allowResume &&
        Boolean((error as Error & { attemptedResume?: boolean }).attemptedResume);
      if (attemptedResume && !this.closed) {
        this.engineSessionId = null;
        const { proc } = await this.spawnAndInitialize(false);
        return { proc, freshlyBooted: true };
      }
      throw error;
    }
  }

  private buildUserContent(effectiveText: string, options?: BotEnginePromptOptions): unknown {
    const images = options?.images;
    if (images && images.length > 0) {
      return [
        { type: "text", text: effectiveText },
        ...images.map((img) => ({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mimeType,
            data: img.data,
          },
        })),
      ];
    }
    return effectiveText;
  }

  private runTurnOnProcess(
    proc: RunningClaudeProcess,
    effectiveText: string,
    options?: BotEnginePromptOptions,
  ): Promise<TurnResolution> {
    return new Promise<TurnResolution>((resolveTurn) => {
      const turn: ActiveTurn = {
        proc,
        aborted: false,
        accumulatedText: "",
        accumulatedThinking: "",
        currentMessageId: DEFAULT_CLAUDE_MESSAGE_ID,
        streamedTextByMsgId: new Map(),
        streamedThinkingByMsgId: new Map(),
        hasAnyOutput: false,
        startedToolCalls: new Map(),
        endedToolCallIds: new Set(),
        interruptFallbackTimer: null,
        resolve: resolveTurn,
      };
      this.activeTurn = turn;

      try {
        const content = this.buildUserContent(effectiveText, options);
        this.writeJsonLine(proc, {
          type: "user",
          message: {
            role: "user",
            content,
          },
        });
      } catch (error) {
        this.activeTurn = null;
        resolveTurn({
          outcome: "error",
          text: "",
          thinking: "",
          hasAnyOutput: false,
          unendedToolCalls: [],
          errorMessage: error instanceof Error ? error.message : String(error),
          exitedUnexpectedly: true,
        });
      }
    });
  }

  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    if (this.closed) {
      throw new Error("Claude Bot engine adapter is closed");
    }
    if (this.turnInProgress) {
      throw new Error("Claude Bot turn already in progress");
    }

    this.turnInProgress = true;
    this.promptAborted = false;
    const displayUserText = options?.displayUserText ?? text;
    const userTimestamp = Date.now();
    let turnStartEmitted = false;

    try {
      let allowResume = true;
      let retriedWithoutResume = false;

      while (true) {
        const { proc, freshlyBooted } = await this.ensureProcessForTurn(allowResume);

        if (this.promptAborted || this.closed) {
          if (turnStartEmitted) {
            this.emit({ type: "turn_end", text: "", outcome: "aborted" });
          }
          throw makeAbortError(this.closed ? "Claude Bot engine adapter closed" : "已中止");
        }

        let effectiveText = text;
        if (!freshlyBooted) {
          const latestSystemPrompt = await this.options.buildSystemPrompt();
          const latestDigest = sha256(latestSystemPrompt);
          if (latestDigest !== proc.lastSystemPromptDigest) {
            effectiveText = `[Orbis Bot 背景已更新]\n${latestSystemPrompt}\n[/Orbis Bot 背景已更新]\n\n${text}`;
            proc.lastSystemPromptDigest = latestDigest;
          }
        }

        if (this.promptAborted || this.closed) {
          if (turnStartEmitted) {
            this.emit({ type: "turn_end", text: "", outcome: "aborted" });
          }
          throw makeAbortError(this.closed ? "Claude Bot engine adapter closed" : "已中止");
        }

        if (!turnStartEmitted) {
          turnStartEmitted = true;
          this.emit({ type: "turn_start" });
        }

        const canRetryResume =
          !retriedWithoutResume &&
          proc.resumedFromSessionId !== null &&
          proc.completedTurns === 0;

        const resolution = await this.runTurnOnProcess(proc, effectiveText, options);

        const shouldRetryWithoutResume =
          canRetryResume &&
          !this.closed &&
          !this.promptAborted &&
          resolution.outcome === "error" &&
          !resolution.hasAnyOutput &&
          resolution.text.length === 0 &&
          resolution.thinking.length === 0 &&
          (resolution.exitedUnexpectedly === true || resolution.isResumeError === true);

        if (shouldRetryWithoutResume) {
          retriedWithoutResume = true;
          allowResume = false;
          this.engineSessionId = null;
          await this.stopRunningProcess();
          continue;
        }

        if (resolution.outcome === "completed") {
          proc.completedTurns += 1;
        }

        if (
          resolution.outcome === "completed" ||
          resolution.text.length > 0 ||
          resolution.thinking.length > 0
        ) {
          const messagesToPersist: BotCoreTranscriptMessage[] = [];
          if (displayUserText) {
            messagesToPersist.push({
              role: "user",
              text: displayUserText,
              timestamp: userTimestamp,
            });
          }
          if (resolution.text || resolution.thinking) {
            messagesToPersist.push({
              role: "assistant",
              text: resolution.text,
              ...(resolution.thinking ? { thinking: resolution.thinking } : {}),
              timestamp: Date.now(),
            });
          }
          if (messagesToPersist.length > 0) {
            await this.transcriptStore.appendMany(messagesToPersist);
          }
        }

        if (resolution.outcome === "aborted" || resolution.outcome === "error") {
          for (const tool of resolution.unendedToolCalls) {
            this.emit({
              type: "tool_end",
              toolName: tool.toolName,
              toolCallId: tool.toolCallId,
              isError: true,
              resultText: "已中止",
            });
          }
        }

        this.emit({
          type: "turn_end",
          text: resolution.text,
          outcome: resolution.outcome,
          ...(resolution.outcome === "error" && resolution.errorMessage !== undefined
            ? { errorMessage: resolution.errorMessage }
            : {}),
        });

        if (resolution.outcome === "aborted") {
          throw makeAbortError(this.closed ? "Claude Bot engine adapter closed" : "已中止");
        }
        if (resolution.outcome === "error") {
          throw new Error(resolution.errorMessage ?? "claude_engine_error");
        }
        return resolution.text;
      }
    } finally {
      this.turnInProgress = false;
    }
  }

  async abort(): Promise<void> {
    if (this.turnInProgress) {
      this.promptAborted = true;
    }
    const proc = this.proc;
    const turn = this.activeTurn;
    if (!proc || proc.exited) {
      this.cancelInteractionsForProcess(null, false);
      return;
    }

    if (turn && turn.proc === proc) {
      turn.aborted = true;
    }

    this.cancelInteractionsForProcess(proc, true);

    try {
      void this.sendControlRequest(proc, { subtype: "interrupt" }, INTERRUPT_FALLBACK_TIMEOUT_MS).catch(
        () => undefined,
      );
    } catch {
      // Ignore write failures on already-closing stdin
    }

    if (turn && turn.proc === proc && turn.interruptFallbackTimer === null) {
      turn.interruptFallbackTimer = setTimeout(() => {
        if (this.activeTurn === turn && !proc.exited) {
          void this.terminateProcess(proc);
        }
      }, INTERRUPT_FALLBACK_TIMEOUT_MS);
      turn.interruptFallbackTimer.unref?.();
    }
  }

  async setModel(modelValue: string): Promise<void> {
    const prev = this.preferredModel;
    const next = normalizeModelPreference(modelValue);
    this.preferredModel = next;

    if (this.proc && !this.proc.exited && this.proc.initialized && next !== null) {
      try {
        await this.sendControlRequest(this.proc, { subtype: "set_model", model: next });
      } catch (error) {
        this.preferredModel = prev;
        throw error;
      }
    }
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async setThinkingLevel(level: string): Promise<void> {
    const next = normalizeOptionalString(level);
    const changed = next !== this.preferredThinking;
    this.preferredThinking = next;

    if (changed && this.proc && !this.proc.exited) {
      this.proc.restartNeededForThinking = true;
    }
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async setPermissionMode(mode: string): Promise<void> {
    const prev = this.preferredPermissionMode;
    const trimmed = normalizeOptionalString(mode);
    const canonical = trimmed ? fromCliPermissionMode(trimmed) : null;
    this.preferredPermissionMode = canonical;

    if (this.proc && !this.proc.exited && this.proc.initialized && canonical !== null) {
      try {
        await this.sendControlRequest(this.proc, {
          subtype: "set_permission_mode",
          mode: toCliPermissionMode(canonical),
        });
      } catch (error) {
        this.preferredPermissionMode = prev;
        throw error;
      }
    }
    this.emit({ type: "capabilities_changed", capabilities: this.getCachedCapabilities() });
  }

  async resetSession(): Promise<void> {
    if (this.activeTurn) {
      await this.abort();
    }
    await this.stopRunningProcess();
    this.engineSessionId = null;
    this.observedModel = null;
    this.observedPermissionMode = null;
    await this.transcriptStore.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.promptAborted = true;
    if (this.activeTurn) {
      this.activeTurn.aborted = true;
    }
    this.cancelInteractionsForProcess(null, false);
    await this.stopRunningProcess();
    this.listeners.clear();
  }

  private async stopRunningProcess(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    await this.terminateProcess(proc);
  }

  private async terminateProcess(proc: RunningClaudeProcess): Promise<void> {
    const { child } = proc;

    for (const [requestId, pending] of proc.pendingControlRequests) {
      clearTimeout(pending.timer);
      proc.pendingControlRequests.delete(requestId);
      pending.reject(new Error("Claude process stopped"));
    }

    const isAlive = () =>
      !proc.exited &&
      (child.exitCode === null || child.exitCode === undefined) &&
      (child.signalCode === null || child.signalCode === undefined);
    if (!isAlive()) {
      this.handleProcessTerminated(proc, "Claude process stopped");
      return;
    }

    const waitForExit = (timeoutMs: number): Promise<boolean> =>
      new Promise<boolean>((resolveExit) => {
        if (!isAlive()) {
          resolveExit(true);
          return;
        }
        const onExit = () => {
          clearTimeout(timer);
          resolveExit(true);
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolveExit(!isAlive());
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", onExit);
      });

    // Step 1: Close stdin and allow graceful shutdown (2s grace)
    const graceWait = waitForExit(CLOSE_GRACE_MS);
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors
    }
    if (await graceWait) {
      this.handleProcessTerminated(proc, "Claude process stopped");
      return;
    }

    // Step 2: Escalate to stopAgentProcess (SIGTERM / taskkill)
    const termWait = waitForExit(CLOSE_GRACE_MS);
    if (child.pid !== undefined) {
      await stopAgentProcess(child, proc.launchEnv, proc.killProcessGroup);
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error
      }
    }
    if (await termWait) {
      this.handleProcessTerminated(proc, "Claude process stopped");
      return;
    }

    // Step 3: Force SIGKILL
    const killWait = waitForExit(500);
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore kill error
    }
    await killWait;
    this.handleProcessTerminated(proc, "Claude process stopped");
  }
}
