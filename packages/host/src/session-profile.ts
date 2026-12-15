import type { ImageContent } from "@earendil-works/pi-ai";
import {
  RUNTIME_CLOSE_CAPABILITY,
  type AgentKind,
  type ChatMessage,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
} from "@orbis/protocol";
import type { CommandDispatch } from "./agent-backend.js";

/**
 * ADR-0115: Declarative feature switches shared across standard sessions and Bot sessions.
 * Standard and Bot sessions run on the same underlying AgentBackend state machine and differ
 * only in which features are enabled, disabled, or overlaid.
 */
export interface SessionFeatureFlags {
  /** Whether the underlying session appears in standard session catalogs. */
  readonly catalogVisible: boolean;
  /** Whether single-cwd Git branch tracking is exposed. */
  readonly workingBranch: boolean;
  /** Whether session history tree / rewind is exposed. */
  readonly historyTree: boolean;
  /** Whether per-turn file change diffs are enabled. */
  readonly turnFileChanges: boolean;
  /** Whether native engine slash commands are forwarded. */
  readonly nativeSlashCommands: boolean;
  /** Optional allowlist when `nativeSlashCommands` is true (e.g. model / thinking / compact). */
  readonly allowedNativeSlashCommands?: readonly string[] | undefined;
  /** Whether clients may close this runtime via `session.close`. */
  readonly allowSessionClose: boolean;
  /** Whether `RuntimeMetadata.contextUsage` is published. */
  readonly contextUsage: boolean;
  /** Whether `execution.tasks` background task updates are forwarded. */
  readonly backgroundTasks: boolean;
  /** Whether `execution.activity` (compaction/retry) updates are forwarded. */
  readonly executionActivity: boolean;
  /** Project tool calls and results into chat and live activity. */
  readonly toolCalls: boolean;
  /** Project model reasoning into chat. */
  readonly thinkingBlocks: boolean;
  /** Whether on-demand full tool output retrieval is enabled. */
  readonly toolContentOnDemand: boolean;
  /** Whether single-turn wire segmentation (anti-truncation) is enabled. */
  readonly wireSegmentation: boolean;
  /** Whether multi-select and questionnaire interactions are forwarded. */
  readonly richInteractions: boolean;
  /** Whether structured attachment/artifact blocks and thumbnails are retained. */
  readonly artifactsAndThumbnails: boolean;
  /** Whether Orbis Foreman MCP tools are auto-approved without prompting the user. */
  readonly autoApproveOrbisMcp: boolean;
}

export const STANDARD_SESSION_FEATURES: Readonly<SessionFeatureFlags> = Object.freeze({
  catalogVisible: true,
  workingBranch: true,
  historyTree: true,
  turnFileChanges: true,
  nativeSlashCommands: true,
  allowSessionClose: true,
  contextUsage: true,
  backgroundTasks: true,
  executionActivity: true,
  toolCalls: true,
  thinkingBlocks: true,
  toolContentOnDemand: true,
  wireSegmentation: true,
  richInteractions: true,
  artifactsAndThumbnails: true,
  autoApproveOrbisMcp: false,
});

export const BOT_FOREMAN_SESSION_FEATURES: Readonly<SessionFeatureFlags> = Object.freeze({
  catalogVisible: false,
  workingBranch: false,
  historyTree: false,
  turnFileChanges: false,
  nativeSlashCommands: true,
  allowedNativeSlashCommands: Object.freeze(["model", "thinking", "compact"]),
  allowSessionClose: false,
  contextUsage: true,
  backgroundTasks: false,
  executionActivity: true,
  toolCalls: false,
  thinkingBlocks: false,
  toolContentOnDemand: false,
  wireSegmentation: true,
  richInteractions: true,
  artifactsAndThumbnails: true,
  autoApproveOrbisMcp: true,
});

export function resolveSessionFeatures(
  base: Readonly<SessionFeatureFlags>,
  overrides?: Partial<SessionFeatureFlags>,
): SessionFeatureFlags {
  if (!overrides) return { ...base };
  return { ...base, ...overrides };
}

export interface SessionToolApprovalContext {
  readonly rawName?: string | undefined;
  readonly rawTitle?: string | undefined;
  readonly trackedTitle?: string | undefined;
  readonly trackedToolName?: string | undefined;
  readonly rawInput?: unknown;
}

export interface SessionProfile {
  readonly role: "standard" | "bot_foreman" | "bot_worker";
  /** Optional stable public runtime/session ID (e.g. `orbis-bot` / `orbis-bot:<botId>`). */
  readonly publicRuntimeId?: string | undefined;
  readonly features: SessionFeatureFlags;
  /** Overlays identity or role fields onto the backend's raw RuntimeMetadata. */
  readonly metadataOverlay?: ((metadata: RuntimeMetadata) => RuntimeMetadata) | undefined;
  /** Overlays additional slash commands (e.g. Bot `skill:*`) after feature filtering. */
  readonly capabilitiesOverlay?: ((commands: readonly RuntimeSlashCommand[]) => RuntimeSlashCommand[]) | undefined;
  /** Returns true to auto-approve a tool permission request (e.g. Orbis Foreman MCP tools). */
  readonly autoApproveTool?: ((toolName: string, kind?: string, context?: SessionToolApprovalContext) => boolean) | undefined;
}

export function createStandardSessionProfile(): SessionProfile {
  return {
    role: "standard",
    features: STANDARD_SESSION_FEATURES,
  };
}

export function applySessionMetadataPolicy(
  metadata: RuntimeMetadata,
  profile: SessionProfile,
): RuntimeMetadata {
  let next: RuntimeMetadata = profile.metadataOverlay ? profile.metadataOverlay(metadata) : { ...metadata };
  if (!profile.features.contextUsage && next.contextUsage !== undefined) {
    const rest = { ...next };
    delete rest.contextUsage;
    next = rest;
  }
  return next;
}

export function applySessionCapabilitiesPolicy(
  commands: readonly RuntimeSlashCommand[],
  profile: SessionProfile,
): RuntimeSlashCommand[] {
  const allowlist = profile.features.allowedNativeSlashCommands
    ? new Set(profile.features.allowedNativeSlashCommands)
    : null;
  const filtered: RuntimeSlashCommand[] = [];
  for (const cmd of commands) {
    if (cmd.name === RUNTIME_CLOSE_CAPABILITY) {
      if (profile.features.allowSessionClose) filtered.push(cmd);
      continue;
    }
    if (cmd.name === "tree" && !profile.features.historyTree) continue;
    if (!profile.features.nativeSlashCommands) continue;
    if (allowlist !== null && !allowlist.has(cmd.name)) continue;
    filtered.push(cmd);
  }
  return profile.capabilitiesOverlay ? profile.capabilitiesOverlay(filtered) : filtered;
}

export const BOT_BACKGROUND_SILENT_TOKEN = "[[SILENT]]";

export function normalizeBackgroundAssistantText(text: string): string | null {
  return text.replaceAll(BOT_BACKGROUND_SILENT_TOKEN, "").trim() || null;
}

/** Native replay may include both private blocks and visible text or attachments. */
export function filterMessageForSessionProfile(message: ChatMessage, profile: SessionProfile): ChatMessage | null {
  const { toolCalls, thinkingBlocks } = profile.features;
  if (!toolCalls && message.role === "tool") return null;
  if (toolCalls && thinkingBlocks && profile.role !== "bot_foreman") return message;

  const content: ChatMessage["content"] = [];
  for (const block of message.content) {
    // Native histories may still use the pre-wire toolCall spelling.
    if (!toolCalls && ["tool_call", "toolCall"].includes(block.type)) continue;
    if (!thinkingBlocks && block.type === "thinking") continue;
    if (profile.role === "bot_foreman" && message.role === "assistant" && block.type === "text") {
      if (!block.text.trim()) continue;
      if (block.text.includes(BOT_BACKGROUND_SILENT_TOKEN)) {
        const text = normalizeBackgroundAssistantText(block.text);
        if (text) content.push({ ...block, text });
        continue;
      }
    }
    content.push(block);
  }
  if (!content.length && !(toolCalls && message.toolSummary)) return null;
  const filtered = { ...message, content };
  if (!toolCalls) delete filtered.toolSummary;
  return filtered;
}

export function shouldForwardSessionEvent(
  event: RuntimeEvent,
  profile: SessionProfile,
): boolean {
  if (event.type === "tool.activity" && !profile.features.toolCalls) return false;
  if (event.type === "execution.tasks" && !profile.features.backgroundTasks) return false;
  if (event.type === "execution.activity" && !profile.features.executionActivity) return false;
  if (
    !profile.features.turnFileChanges &&
    (event.type === "session.changes.summaries" ||
      event.type === "session.changes.updated" ||
      event.type === "session.changes.page" ||
      event.type === "session.change.detail.page" ||
      event.type === "session.changes.failed")
  ) {
    return false;
  }
  return true;
}

export interface ManagedSessionPreparedPrompt {
  readonly promptText: string;
  readonly images?: readonly ImageContent[] | undefined;
  readonly ok?: boolean | undefined;
  readonly errorMessage?: string | undefined;
  /** Optional scope wrapper around the underlying engine execution (preserves AsyncLocalStorage & post-turn hooks). */
  readonly runInScope?: (<T>(fn: () => Promise<T>, onTurnStart: () => void) => Promise<T>) | undefined;
}

export interface ManagedSessionPromptRequest {
  readonly commandId?: string | undefined;
  readonly messageId?: string | undefined;
  /** Plain queue preview when displayText carries a host-only attachment suffix. */
  readonly queueText?: string | undefined;
  /** Canonical user bubble, before device-specific attachment projection. */
  readonly displayText: string;
  /** Full prompt text sent to the underlying model (may include preamble/memory delta/skill expansion). */
  readonly promptText: string;
  readonly images?: readonly ImageContent[] | undefined;
  readonly attachments?: readonly string[] | undefined;
  readonly delivery?: "followUp" | "steer" | undefined;
  /** When true, suppresses adding a visible user chat bubble (used for background wakeups). */
  readonly silentUserBubble?: boolean | undefined;
  /** Invoked when the turn actually begins executing on the runtime (after any queue wait). */
  readonly onTurnStart?: (() => void) | undefined;
  /** Optional preparation hook run when the turn starts executing (after synchronous receipt/queue registration). */
  readonly prepare?: (() => Promise<ManagedSessionPreparedPrompt>) | undefined;
}

export interface ManagedSessionTurnOutcome {
  readonly ok: boolean;
  readonly text: string;
  readonly outcome: "completed" | "aborted" | "error";
  readonly errorMessage?: string | undefined;
}

/**
 * Unified live session handle returned by a standard AgentBackend when opened under a SessionProfile.
 * All session sync, segmentation, contextUsage, background tasks, approvals, and entry reads execute
 * directly inside the standard backend instead of a duplicated Bot engine adapter.
 */
export interface ManagedSessionHandle {
  readonly kind: AgentKind;
  readonly nativeSessionId: string;
  readonly publicRuntimeId: string;
  isRunning(): boolean;
  hasPendingInteractions(): boolean;
  metadata(): RuntimeMetadata;
  entries(): readonly RemoteSessionEntry[];
  readSessionEntry(entryId: string): Promise<RemoteSessionEntry | undefined>;
  dispatchCommand(commandId: string, command: RuntimeCommand): CommandDispatch;
  submitPrompt(request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome>;
  appendNotice(message: ChatMessage): void;
  announce(): void;
  syncNotifications(): void;
  stop(): Promise<void>;
  close(): Promise<void>;
}
