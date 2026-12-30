import { randomUUID } from "node:crypto";
import { AgentTaskInventorySchema, agentTasksAllowQuit, RUNTIME_CLOSE_CAPABILITY, type AgentTaskInventory } from "@orbis/protocol";
import type { ToolContentStore } from "@orbis/runtime-bridge";
import {
  ChatMessageSchema,
  TurnConfigurationSchema,
  type TurnConfiguration,
  RuntimeEventSchema,
  type ChatMessage,
  type PermissionManagement,
  type RuntimeCapabilities,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RemoteContent,
  type RuntimeCommandStatus,
  type RuntimeSlashCommand,
  type SessionSourceEpoch,
  type ToolContentPage,
  type ToolContentReadRequest,
} from "@orbis/protocol";
import { mergeAgentTaskInventory } from "./agent-tasks.js";
import type { ClaudeQuestionAnswer, ClaudeRacedQuestion } from "./claude-hook-bridge.js";
import { ClaudeSessionHistory } from "./claude-session-history.js";
import { claudeConfigDir, type ClaudeTranscriptFacts } from "./claude-transcript.js";
import { localHostname } from "./sessions.js";
import { LocalClaudeProcessControl, type ClaudeProcessControl, type ClaudeProcessIdentity } from "./claude-process.js";
import { CLAUDE_MIN_VERSION, supportsClaudeMods } from "./claude-version.js";
export { CLAUDE_MIN_VERSION } from "./claude-version.js";

/** The bridge contract is deliberately independent of the TUI's internal API. */
export const CLAUDE_BRIDGE_VERSION = "4";
export const CLAUDE_BRIDGE_CAPABILITIES = [
  "prompt.submit", "turn.abort", "session.append", "turn.start", "turn.complete", "turn.step.delta", "tool.call", "turn.step.identity",
  "agent.list",
] as const;
export type ClaudeBridgeCapability = typeof CLAUDE_BRIDGE_CAPABILITIES[number];

/** Claude's `/effort` levels; a model that lacks one says so in the command's output. */
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ClaudeModsHello = {
  type: "hello";
  sessionId: string;
  instanceId: string;
  cwd: string;
  claudeVersion: string;
  bridgeVersion: string;
  capabilities: readonly string[];
  /** `CLAUDE_CONFIG_DIR` of the TUI process, when set; locates the native transcript. */
  configDir?: string;
  /** Set when the Host opened this TUI for a phone (`ORBIS_CLAUDE_LAUNCH_ID`). */
  launchId?: string;
  processId?: number;
  interactive: boolean;
};

export type ClaudeModsCommand =
  | { type: "user_message"; text: string; messageId?: string; delivery?: "steer" | "followUp" }
  | { type: "slash"; name: string; args: string }
  | { type: "stop" };

/** Present fields replace prior values; capable full snapshots also clear omitted effort. */
export type ClaudeSessionState = {
  currentTurnConfiguration?: TurnConfiguration | null;
  model?: string;
  /** Claude's own display name of the model (`Opus 5.5`). */
  modelName?: string;
  /** The `/config` model row: its choices and the current one. */
  modelOptions?: readonly string[];
  modelSetting?: string;
  effort?: string;
  permissionMode?: string;
  context?: { tokens?: number; window: number; percent?: number };
  commands?: readonly { name: string; description?: string; source: string }[];
};

/** Host-only receipts and bounded worker answers; never forward prompts or native error details. */
export type ClaudeWorkerEvidence =
  | { type: "submitted"; commandId: string; result: "accepted" | "rejected" | "unconfirmed" }
  | { type: "started"; commandId: string; turnId: string }
  | { type: "finished"; turnId: string; answered: boolean; summary?: string }
  | { type: "failure"; turnId?: string; authentication: boolean };

export type ClaudeModsNativeEvent =
  | { type: "session.activity"; status: "waiting" | "busy" | "idle"; waitingFor?: string }
  | { type: "turn.failure"; turnId?: string; authentication: boolean }
  | { type: "tasks.snapshot"; tasks: AgentTaskInventory }
  | { type: "task.tool.finished"; agentId: string; toolCallId: string; toolName: string; arguments: unknown }
  | { type: "task.turn.finished"; agentId: string }
  | { type: "prompt.submit"; text: string; origin: string; turnId?: string; wait?: boolean }
  | { type: "session.append"; uuid: string; door: string }
  | { type: "turn.step.row"; turnId: string; stepIndex: number; uuid: string }
  | { type: "turn.step.finished"; turnId: string; stepIndex: number; uuids: readonly string[] }
  | { type: "session.state"; state: ClaudeSessionState }
  | { type: "compaction"; phase: "running" | "idle" | "failed" }
  | { type: "interactions.local" }
  | { type: "question.requested"; toolCallId: string; agentId?: string; questions: readonly unknown[] }
  | { type: "turn.start"; turnId: string; workerCommandId?: string; startedAt?: number; turnIndex?: number }
  | { type: "turn.step.chunks"; turnId: string; stepIndex: number; chunks: readonly { blockIndex: number; contentType: "text" | "thinking"; delta: string }[] }
  | { type: "turn.complete"; turnId: string; durationMs?: number; turnIndex?: number; answer?: string; reason?: string; isAborted?: boolean }
  | { type: "tool.started"; toolCallId: string; toolName: string; arguments: unknown }
  | { type: "tool.finished"; toolCallId: string; toolName: string; result: unknown; isError?: boolean }
  | { type: "command.result"; commandId: string; ok: boolean; status?: RuntimeCommandStatus; error?: string; result?: unknown };

export type ClaudeModsPoll = {
  ok: true;
  generation: string;
  commands: readonly { commandId: string; command: ClaudeModsCommand }[];
  /** Hook interactions of this Session waiting for a phone; the TUI shows how to take them back. */
  pendingInteractions?: number;
  /** Phone answers to raced questions, repeated until the plugin reports each call finished. */
  questionAnswers?: readonly ClaudeQuestionAnswer[];
} | {
  ok: false;
  error: string;
};

export type ClaudeModsCommandResult = "accepted" | "offline" | "queue_full" | "id_conflict" | "not_cancelable";

type Session = {
  launchId?: string;
  process?: ClaudeProcessIdentity;
  closing?: Promise<void>;
  reloadingAccount?: boolean;
  runtime: RuntimeMetadata;
  instanceId: string;
  claudeVersion: string;
  bridgeVersion: string;
  capabilities: ReadonlySet<string>;
  generation: string;
  commands: Map<string, { commandId: string; command: ClaudeModsCommand; polled?: boolean }>;
  queueResults: Map<string, Extract<RuntimeEvent, { type: "message.queued" }>>;
  lastSeenAt: number;
  history: ClaudeSessionHistory;
  state: ClaudeSessionState;
  nativeWaiting: boolean;
  facts: ClaudeTranscriptFacts;
  compaction: "running" | "idle" | "failed";
  tasks: AgentTaskInventory;
  tasksCheckedAt: number;
  published: { metadata: string; capabilities: string };
  activeTurn?: {
    failed?: boolean;
    worker?: boolean;
    turnId: string;
    startedAt: number;
    messages: Map<string, { blocks: Map<number, { type: "text" | "thinking"; text: string }> }>;
    messageIds: Set<string>;
    completedSteps: Set<number>;
    /** Transcript rows announced by `session.append` during the turn. */
    announced: string[];
  };
  /** Arguments of running tools, so a finished one can be matched to a pending Hook. */
  runningTools: Map<string, { toolName: string; arguments: unknown }>;
  pendingStopId?: string;
  completedStops: Map<string, { turnId: string; event: Extract<RuntimeEvent, { type: "command.result" }> }>;
  completedTurns: Set<string>;
};

export type ClaudeModsBridgeOptions = {
  processControl?: ClaudeProcessControl;
  minClaudeVersion?: string;
  requiredCapabilities?: readonly ClaudeBridgeCapability[];
  onRuntimeOnline?: (runtime: RuntimeMetadata) => void;
  onRuntimeOffline?: (runtimeId: string, reason: string) => void;
  onWorkerEvidence?: (runtimeId: string, evidence: ClaudeWorkerEvidence) => void;
  onEvent?: (runtimeId: string, event: RuntimeEvent) => void;
  /** HTTP turn hooks await Host capture before native continuation. */
  beforeFileChangeTurn?: (runtimeId: string, turnId: string, signal?: AbortSignal) => Promise<void>;
  afterFileChangeTurn?: (runtimeId: string, turnId: string, outcome: "completed" | "cancelled" | "failed") => Promise<void>;
  onFileChangeBoundaryLost?: (runtimeId: string, turnId: string) => void;
  onFileChangeAnchor?: (runtimeId: string, turnId: string, entryId: string) => void;
  /** A hello the Host refused; the reason belongs in diagnostics, not only in the TUI. */
  onRejected?: (reason: string, hello: Partial<ClaudeModsHello>) => void;
  /** A native tool finished: any Hook asking about it was answered in the TUI. */
  onToolFinished?: (runtimeId: string, toolName: string, input: unknown, agentId?: string, toolCallId?: string) => void;
  onTaskTurnFinished?: (runtimeId: string, agentId: string) => void;
  /** A main turn ended: nothing of it can still be waiting for permission. */
  onTurnFinished?: (runtimeId: string) => void;
  /** The person at the computer asked to answer pending interactions there. */
  onLocalInteractions?: (runtimeId: string) => void;
  pendingInteractions?: (runtimeId: string) => number;
  /** The plugin keeps this native question's dialog open and asks for it on the phone too; false when it cannot be shown there. */
  onQuestionRequested?: (runtimeId: string, question: ClaudeRacedQuestion) => boolean;
  questionAnswers?: (runtimeId: string) => readonly ClaudeQuestionAnswer[];
  hostId?: () => string;
  createHistory?: (sessionId: string, configDir: string, publish: (event: Extract<RuntimeEvent, { type: "session.patch" | "session.tools.produced" }>) => void,
    onFacts: (facts: ClaudeTranscriptFacts) => void) => ClaudeSessionHistory;
};

/**
 * Host side of the Claude Code Mods bridge.
 *
 * Mods has no server or websocket primitive. The production transport therefore
 * calls `hello`, `poll`, and `receiveEvent` over the authenticated loopback HTTP
 * endpoint. This class owns connection generations and the bounded command queue;
 * a successful HTTP request is never treated as a completed native command.
 *
 * Conversation state is published through a versioned session source: the native
 * transcript is canonical history, streamed turn output is live state.
 */
export class ClaudeModsBridge {
  readonly #options: ClaudeModsBridgeOptions;
  readonly #sessions = new Map<string, Session>();
  readonly #launches = new Map<string, { expectedSessionId?: string; resolve: (runtime: RuntimeMetadata | undefined) => void; timer: ReturnType<typeof setTimeout> }>();
  #toolStore: ToolContentStore | undefined;
  readonly #processControl: ClaudeProcessControl;

  constructor(options: ClaudeModsBridgeOptions = {}) {
    this.#options = options;
    this.#processControl = options.processControl ?? new LocalClaudeProcessControl();
  }

  runtimeIds(): readonly string[] { return [...this.#sessions.keys()]; }
  isOnline(runtimeId: string): boolean { return this.#sessions.has(runtimeId); }
  supportsTurnConfiguration(runtimeId: string): boolean { return this.#sessions.get(runtimeId)?.capabilities.has("configuration.turn") === true; }
  supportsPromptSendNow(runtimeId: string): boolean { return this.#sessions.get(runtimeId)?.capabilities.has("prompt.sendNow") === true; }
  acceptEditsApprovalGeneration(runtimeId: string): string | undefined {
    const session = this.#sessions.get(runtimeId);
    // This is the first build verified to apply the classic Hook's session setMode reply.
    return session !== undefined && supportsClaudeMods(session.claudeVersion, "2.1.326") ? session.generation : undefined;
  }
  /** Only classic Hook observations, not transcript history or the CLI probe. */
  observedPermissionMode(runtimeId: string): string | undefined { return this.#sessions.get(runtimeId)?.state.permissionMode; }
  statusOf(runtimeId: string): RuntimeMetadata["status"] | undefined { return this.#sessions.get(runtimeId)?.runtime.status; }
  runtimeMetadata(): RuntimeMetadata[] { return [...this.#sessions.values()].map(session => session.runtime); }
  processIdentities(): ReadonlyMap<string, ClaudeProcessIdentity> {
    const entries: [string, ClaudeProcessIdentity][] = [];
    for (const [runtimeId, session] of this.#sessions) {
      if (session.process !== undefined) entries.push([runtimeId, session.process]);
    }
    return new Map(entries);
  }
  findLaunch(launchId: string, expectedSessionId: string): RuntimeMetadata | undefined {
    // Old plugins repeat the process environment's launchId after /clear or /resume.
    // Only the durable native identity can authorize recovering a timed-out launch.
    const session = this.#sessions.get(`claude:${expectedSessionId}`);
    return session?.launchId === launchId ? session.runtime : undefined;
  }
  configDirs(): string[] { return [...new Set([...this.#sessions.values()].map(session => session.history.configDir))]; }
  capabilities(runtimeId: string): RuntimeCapabilities | undefined {
    const session = this.#sessions.get(runtimeId);
    return session === undefined ? undefined : this.#sessionCapabilities(session);
  }
  hasCommand(runtimeId: string, name: string): boolean {
    return name !== RUNTIME_CLOSE_CAPABILITY && (this.capabilities(runtimeId)?.commands.some(command => command.name === name) ?? false);
  }
  /** Claude reports compaction through Mods; it has no visible retry state. */
  activity(runtimeId: string): Extract<RuntimeEvent, { type: "execution.activity" }> | undefined {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined) return undefined;
    const turnId = session.activeTurn?.turnId;
    return { type: "execution.activity", retry: "unavailable", compaction: { phase: session.compaction, ...(turnId === undefined ? {} : { turnId }) } };
  }

  attachToolStore(store: ToolContentStore): void {
    this.#toolStore = store;
    for (const session of this.#sessions.values()) session.history.attachToolStore(store);
  }

  readTool(owner: string, request: ToolContentReadRequest, signal?: AbortSignal): Promise<ToolContentPage> | undefined {
    return this.#sessions.get(request.runtimeId)?.history.readTool(owner, request, signal);
  }

  /** Resolves with the runtime of the TUI that reports `launchId`, or undefined on timeout. */
  cancelLaunch(launchId: string): void {
    const pending = this.#launches.get(launchId);
    if (pending) { clearTimeout(pending.timer); this.#launches.delete(launchId); pending.resolve(undefined); }
  }

  waitForLaunch(launchId: string, timeoutMs: number, expectedSessionId?: string): Promise<RuntimeMetadata | undefined> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.#launches.delete(launchId); resolve(undefined); }, timeoutMs);
      timer.unref?.();
      this.#launches.set(launchId, { ...(expectedSessionId === undefined ? {} : { expectedSessionId }),
        resolve: runtime => { clearTimeout(timer); this.#launches.delete(launchId); resolve(runtime); }, timer });
    });
  }

  hello(input: unknown): { ok: true; runtimeId: string; generation: string; capabilities: readonly string[]; resumed?: true } | { ok: false; error: string } {
    const parsed = parseClaudeModsHello(input);
    const reject = (error: string) => {
      this.#options.onRejected?.(error, parsed ?? (isRecord(input) ? input as Partial<ClaudeModsHello> : {}));
      return { ok: false as const, error };
    };
    if (parsed === undefined) return reject("invalid_hello");
    if (!parsed.interactive) return reject("non_interactive_session");
    if (parsed.bridgeVersion !== CLAUDE_BRIDGE_VERSION) return reject(`bridge_version_unsupported:${CLAUDE_BRIDGE_VERSION}`);
    const minimum = this.#options.minClaudeVersion ?? CLAUDE_MIN_VERSION;
    if (!supportsClaudeMods(parsed.claudeVersion, minimum)) return reject(`claude_version_too_old:${minimum}`);
    const required = this.#options.requiredCapabilities ?? CLAUDE_BRIDGE_CAPABILITIES;
    const capabilities = new Set(parsed.capabilities);
    const missing = required.find(capability => !capabilities.has(capability));
    if (missing !== undefined) return reject(`missing_capability:${missing}`);
    const runtimeId = `claude:${parsed.sessionId}`;
    for (const [otherRuntimeId, session] of this.#sessions) {
      if (otherRuntimeId !== runtimeId && session.instanceId === parsed.instanceId) {
        this.disconnect(otherRuntimeId, session.generation, "session_changed");
      }
    }
    const previous = this.#sessions.get(runtimeId);
    const configDir = claudeConfigDir(parsed.configDir);
    const retained = previous?.instanceId === parsed.instanceId && previous.history.configDir === configDir
      && previous.runtime.cwd === parsed.cwd ? previous : undefined;
    if (previous !== undefined) {
      this.#abandonCommands(runtimeId, previous);
      if (retained === undefined) {
        previous.history.close();
        if (!previous.reloadingAccount) {
          this.#options.onRuntimeOffline?.(runtimeId, "replaced_by_new_bridge");
        }
      }
    }
    const generation = randomUUID();
    // Source ownership follows the native writer, while HTTP requests keep generation fencing.
    // The same history can outlive several handshakes; a different writer gets a fresh source.
    let history: ClaudeSessionHistory | undefined;
    const publish = (event: Extract<RuntimeEvent, { type: "session.patch" | "session.tools.produced" }>): void => {
      if (history !== undefined && this.#sessions.get(runtimeId)?.history === history) this.#options.onEvent?.(runtimeId, event);
    };
    const onFacts = (facts: ClaudeTranscriptFacts): void => {
      const session = this.#sessions.get(runtimeId);
      if (history === undefined || session?.history !== history) return;
      session.facts = facts;
      this.#publishMetadata(runtimeId, session);
    };
    history = retained?.history ?? this.#options.createHistory?.(parsed.sessionId, configDir, publish, onFacts) ??
      new ClaudeSessionHistory(parsed.sessionId, configDir, publish, {
        onFacts, ...(this.#options.hostId === undefined ? {} : { hostId: this.#options.hostId }),
        ...(this.#toolStore === undefined ? {} : { toolStore: this.#toolStore }),
      });
    const session: Session = {
      ...(parsed.launchId === undefined ? {} : { launchId: parsed.launchId }),
      runtime: { runtimeId, name: "Claude Code", cwd: parsed.cwd, status: retained?.runtime.status ?? "idle", sessionId: parsed.sessionId, hostname: localHostname() },
      instanceId: parsed.instanceId, claudeVersion: parsed.claudeVersion, bridgeVersion: parsed.bridgeVersion,
      nativeWaiting: retained?.nativeWaiting ?? false,
      capabilities, generation, commands: new Map(), queueResults: new Map(retained?.queueResults),
      completedStops: new Map(), completedTurns: new Set(retained?.completedTurns),
      runningTools: new Map(retained?.runningTools), ...(retained?.activeTurn === undefined ? {} : { activeTurn: retained.activeTurn }),
      lastSeenAt: Date.now(), history, state: retained?.state ?? {}, facts: retained?.facts ?? {}, compaction: retained?.compaction ?? "idle",
      published: { metadata: "", capabilities: "" },
      tasks: { availability: "unknown", items: previous?.tasks.items ?? [], truncated: false }, tasksCheckedAt: 0,
    };
    this.#sessions.set(runtimeId, session);
    if (parsed.processId !== undefined) {
      void this.#processControl.capture(parsed.processId).then(identity => {
        if (identity === undefined || this.#sessions.get(runtimeId) !== session) return;
        session.process = identity;
        this.#publishCapabilities(runtimeId, session);
      }).catch(() => undefined);
    }
    session.runtime = this.#metadata(session);
    session.published.metadata = JSON.stringify(session.runtime);
    this.#options.onEvent?.(runtimeId, { type: "execution.tasks", tasks: session.tasks });
    this.#options.onRuntimeOnline?.(session.runtime);
    void history.refresh().catch(() => undefined);
    const pending = parsed.launchId === undefined ? undefined : this.#launches.get(parsed.launchId);
    if (pending && (pending.expectedSessionId === undefined || pending.expectedSessionId === parsed.sessionId)) pending.resolve(session.runtime);
    return { ok: true, runtimeId, generation, capabilities: [...capabilities], ...(retained === undefined ? {} : { resumed: true }) };
  }

  pollRequest(input: unknown): ClaudeModsPoll {
    if (!isRecord(input) || !text(input.runtimeId, 128) || !text(input.generation, 128)) return { ok: false, error: "invalid_poll" };
    return this.poll(input.runtimeId, input.generation);
  }

  receiveRequest(input: unknown): "accepted" | "invalid" | "stale" | "offline" {
    if (!isRecord(input) || !text(input.runtimeId, 128) || !text(input.generation, 128) || input.event === undefined) return "invalid";
    return this.receiveEvent(input.runtimeId, input.generation, input.event);
  }

  async receiveRequestWithBoundaries(input: unknown, signal?: AbortSignal): Promise<"accepted" | "invalid" | "stale" | "offline"> {
    if (!isRecord(input) || !text(input.runtimeId, 128) || !text(input.generation, 128)) return "invalid";
    const session = this.#sessions.get(input.runtimeId);
    if (!session) return "offline";
    if (session.generation !== input.generation) return "stale";
    const event = parseNativeEvent(input.event);
    if (!event) return this.receiveEvent(input.runtimeId, input.generation, input.event);
    if (event.type === "turn.start" && session.activeTurn?.turnId !== event.turnId && !session.completedTurns.has(event.turnId)) {
      await this.#options.beforeFileChangeTurn?.(input.runtimeId, event.turnId, signal).catch(() => undefined);
      if (this.#sessions.get(input.runtimeId) !== session) return "stale";
    }
    const failed = session.activeTurn?.failed;
    const accepted = this.receiveEvent(input.runtimeId, input.generation, input.event);
    if (accepted === "accepted" && event.type === "turn.complete") {
      const lost = (): void => this.#options.onFileChangeBoundaryLost?.(input.runtimeId as string, event.turnId);
      signal?.addEventListener("abort", lost, { once: true });
      try {
        await this.#options.afterFileChangeTurn?.(input.runtimeId, event.turnId,
          event.isAborted || event.reason === "aborted" ? "cancelled" : failed || event.reason === "error" || event.reason === "refusal" ? "failed" : "completed").catch(() => undefined);
        if (signal?.aborted) lost();
      } finally { signal?.removeEventListener("abort", lost); }
    }
    return accepted;
  }

  poll(runtimeId: string, generation: string): ClaudeModsPoll {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined) return { ok: false, error: "bridge_offline" };
    if (session.generation !== generation) return { ok: false, error: "stale_generation" };
    session.lastSeenAt = Date.now();
    // Keep commands outstanding until a native result arrives. Mods caches command IDs
    // and replays that result if the HTTP response carrying it was lost. Hold followUp
    // messages on the Host while a turn or compaction is running so the phone can still
    // withdraw them from the delivery queue before native submission begins.
    const busy = session.activeTurn !== undefined || session.compaction === "running";
    const commands: { commandId: string; command: ClaudeModsCommand }[] = [];
    for (const entry of session.commands.values()) {
      if (session.closing !== undefined) break;
      if (entry.command.type === "user_message" && entry.command.delivery === "followUp" && busy && !entry.polled) {
        continue;
      }
      entry.polled = true;
      commands.push({ commandId: entry.commandId, command: entry.command });
    }
    const pending = this.#options.pendingInteractions?.(runtimeId) ?? 0;
    const answers = this.#options.questionAnswers?.(runtimeId) ?? [];
    return { ok: true, generation, commands, ...(pending > 0 ? { pendingInteractions: pending } : {}),
      ...(answers.length > 0 ? { questionAnswers: answers } : {}) };
  }

  /** Answers a device `session.sync` from the transcript and the current live state. */
  async sync(runtimeId: string, request: Extract<RuntimeCommand, { type: "session.sync" }>): Promise<Extract<RuntimeEvent, { type: "session.snapshot" }> | undefined> {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined || request.sessionId !== session.runtime.sessionId) return undefined;
    const snapshot = await session.history.sync(request);
    return this.#sessions.get(runtimeId) === session ? snapshot : undefined;
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string) {
    const session = this.#sessions.get(runtimeId);
    if (!session || session.runtime.sessionId !== sessionId) return undefined;
    await session.history.refresh();
    return this.#sessions.get(runtimeId) === session ? session.history.source.entry(entryId) : undefined;
  }

  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    const session = this.#sessions.get(runtimeId);
    if (!session || session.closing !== undefined || session.runtime.sessionId !== sessionId) return undefined;
    return session.history.source.published().version;
  }

  sendCommand(runtimeId: string, commandId: string, command: ClaudeModsCommand): ClaudeModsCommandResult {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined || session.closing !== undefined) return "offline";
    const previous = session.commands.get(commandId);
    if (previous !== undefined) return JSON.stringify(previous.command) === JSON.stringify(command) ? "accepted" : "id_conflict";
    if (command.type === "stop" && (session.activeTurn === undefined || session.pendingStopId !== undefined)) return "not_cancelable";
    if (session.commands.size >= 64) return "queue_full";
    const busy = session.activeTurn !== undefined || session.compaction === "running"
      || [...session.commands.values()].some(item => item.command.type === "user_message");
    session.commands.set(commandId, { commandId, command, polled: false });
    if (command.type === "user_message" && command.messageId !== undefined) {
      session.history.expectPrompt(command.messageId, command.text);
      if (command.delivery === "followUp" && busy) {
        this.#queueEvent(runtimeId, session, {
          type: "message.queued",
          queueId: command.messageId,
          text: command.text,
          delivery: "followUp",
          state: "accepted",
        });
      }
    }
    if (command.type === "stop") session.pendingStopId = commandId;
    return "accepted";
  }

  cancelQueuedMessage(runtimeId: string, messageId: string): "cancelled" | "already_delivered" | "not_cancelable" | "offline" {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined) return "offline";
    const entry = [...session.commands.values()].find(
      (item): item is { commandId: string; command: Extract<ClaudeModsCommand, { type: "user_message" }>; polled?: boolean } =>
        item.command.type === "user_message" && item.command.messageId === messageId,
    );
    if (entry === undefined) return "already_delivered";
    if (entry.polled) return "not_cancelable";
    session.commands.delete(entry.commandId);
    this.#queueEvent(runtimeId, session, {
      type: "message.queued",
      queueId: messageId,
      text: entry.command.text,
      delivery: entry.command.delivery ?? "followUp",
      state: "cancelled",
    });
    return "cancelled";
  }

  deliverySnapshot(runtimeId: string): Extract<RuntimeEvent, { type: "delivery.snapshot" }> | undefined {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined) return undefined;
    const items = [...session.queueResults.values()].map(({ queueId, text, delivery, state, error }) => ({
      queueId,
      text: text.slice(0, 4096),
      delivery,
      state,
      ...(error ? { error: error.slice(0, 4000) } : {}),
    }));
    return { type: "delivery.snapshot", complete: items.length <= 256, items: items.slice(-256) };
  }

  receiveEvent(runtimeId: string, generation: string, input: unknown): "accepted" | "invalid" | "stale" | "offline" {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined) return "offline";
    if (session.generation !== generation) return "stale";
    const parsed = parseNativeEvent(input);
    if (parsed === undefined) {
      if (isRecord(input) && input.type === "tasks.snapshot") {
        session.tasks = { ...session.tasks, availability: "unknown" };
        this.#options.onEvent?.(runtimeId, { type: "execution.tasks", tasks: session.tasks });
        this.#publishCapabilities(runtimeId, session);
      }
      return "invalid";
    }
    session.lastSeenAt = Date.now();
    if (parsed.type === "task.tool.finished") {
      this.#options.onToolFinished?.(runtimeId, parsed.toolName, parsed.arguments, parsed.agentId, parsed.toolCallId);
      return "accepted";
    }
    if (parsed.type === "task.turn.finished") {
      this.#options.onTaskTurnFinished?.(runtimeId, parsed.agentId);
      return "accepted";
    }

    if (parsed.type === "turn.complete" && session.completedTurns.has(parsed.turnId)) {
      for (const completed of session.completedStops.values()) {
        if (completed.turnId === parsed.turnId) this.#options.onEvent?.(runtimeId, completed.event);
      }
      return "accepted";
    }
    if (parsed.type === "turn.step.row" || parsed.type === "turn.step.finished") {
      if (session.activeTurn?.turnId !== parsed.turnId) return "accepted";
      const messageId = `${parsed.turnId}:${parsed.stepIndex}`;
      if (session.activeTurn.completedSteps.has(parsed.stepIndex)) return "accepted";
      // Track tool-only and interrupted steps as well, so cleanup has exact turn ownership.
      session.activeTurn.messageIds.add(messageId);
      if (parsed.type === "turn.step.row") session.history.reserveStepRow(messageId, parsed.uuid);
      else {
        session.activeTurn.completedSteps.add(parsed.stepIndex);
        const message = session.activeTurn.messages.get(messageId);
        if (message !== undefined) session.history.observe(finishedMessage(messageId, message));
        session.activeTurn.messages.delete(messageId);
        void session.history.finishStep(messageId, parsed.uuids).catch(() => undefined);
      }
      return "accepted";
    }
    if (parsed.type === "session.append") {
      session.activeTurn?.announced.push(parsed.uuid);
      void session.history.refresh().catch(() => undefined);
      return "accepted";
    }
    if (parsed.type === "session.activity") {
      if (!supportsClaudeMods(session.claudeVersion, "2.1.333")) return "invalid";
      // Busy also includes background agents. Only a main-loop turn can start
      // or finish work. An idle snapshot can clear a wait, not finish a turn.
      session.nativeWaiting = parsed.status === "waiting";
      this.#status(runtimeId, session.nativeWaiting ? "waiting_local_interaction" : session.activeTurn ? "running" : "idle");
      return "accepted";
    }
    if (parsed.type === "turn.failure") {
      if (parsed.turnId !== undefined && session.activeTurn?.turnId !== parsed.turnId) return "accepted";
      if (session.activeTurn) session.activeTurn.failed = true;
      this.#options.onWorkerEvidence?.(runtimeId, { type: "failure", authentication: parsed.authentication,
        ...(parsed.turnId === undefined ? {} : { turnId: parsed.turnId }) });
      return "accepted";
    }
    if (parsed.type === "session.state") {
      const { currentTurnConfiguration, ...selected } = parsed.state;
      // SC87: a capable plugin's model + current-turn report is a full effort
      // snapshot. Its omission clears an invalidated observation; request-only
      // deltas and older plugins keep the legacy partial-update semantics.
      if (session.capabilities.has("configuration.effort.snapshot") && selected.model !== undefined
        && currentTurnConfiguration !== undefined && selected.effort === undefined) delete session.state.effort;
      session.state = { ...session.state, ...selected };
      this.#observeConfiguration(session, currentTurnConfiguration);
      this.#publishMetadata(runtimeId, session);
      this.#publishCapabilities(runtimeId, session);
      return "accepted";
    }
    if (parsed.type === "tasks.snapshot") {
      session.tasksCheckedAt = Date.now();
      const tasks = mergeAgentTaskInventory(session.tasks, parsed.tasks);
      const changed = JSON.stringify(tasks) !== JSON.stringify(session.tasks);
      session.tasks = tasks;
      if (changed) this.#options.onEvent?.(runtimeId, { type: "execution.tasks", tasks });
      this.#publishCapabilities(runtimeId, session);
      return "accepted";
    }
    if (parsed.type === "compaction") {
      session.compaction = parsed.phase;
      this.#options.onEvent?.(runtimeId, this.activity(runtimeId)!);
      return "accepted";
    }
    if (parsed.type === "interactions.local") {
      this.#options.onLocalInteractions?.(runtimeId);
      return "accepted";
    }
    if (parsed.type === "question.requested") {
      // The plugin starts the native dialog only after this acknowledgement; a refusal leaves the question to Claude Code.
      const sessionId = session.runtime.sessionId;
      if (sessionId === undefined) return "invalid";
      return this.#options.onQuestionRequested?.(runtimeId, { sessionId, cwd: session.runtime.cwd, toolCallId: parsed.toolCallId,
        ...(parsed.agentId === undefined ? {} : { agentId: parsed.agentId }), questions: parsed.questions }) === true ? "accepted" : "invalid";
    }
    if (parsed.type === "turn.start") {
      if (session.activeTurn?.turnId === parsed.turnId || session.completedTurns.has(parsed.turnId)) return "accepted";
      const startedAt = finiteTime(parsed.startedAt) ?? Date.now();
      session.activeTurn = { turnId: parsed.turnId, ...(parsed.workerCommandId ? { worker: true } : {}), startedAt, messages: new Map(), messageIds: new Set(), completedSteps: new Set(), announced: [] };
      session.state.currentTurnConfiguration = null;
      if (parsed.workerCommandId) this.#options.onWorkerEvidence?.(runtimeId, {
        type: "started", commandId: parsed.workerCommandId, turnId: parsed.turnId,
      });
      if (!session.nativeWaiting) this.#status(runtimeId, "running");
    } else if (parsed.type === "turn.complete") {
      // A completion from an older native turn cannot finish or clear the current one.
      if (session.activeTurn?.turnId !== parsed.turnId) return "accepted";
      const stopCommandId = session.pendingStopId;
      delete session.pendingStopId;
      const answered = !session.activeTurn.failed && parsed.reason === "answer" && !parsed.isAborted;
      this.#options.onWorkerEvidence?.(runtimeId, { type: "finished", turnId: parsed.turnId, answered,
        ...(answered && session.activeTurn.worker && parsed.answer ? { summary: parsed.answer.slice(0, 1024) } : {}) });
      if (stopCommandId !== undefined) {
        const stopped = parsed.isAborted === true;
        const event: RuntimeEvent = { type: "command.result", commandId: stopCommandId, ok: stopped,
          status: stopped ? "success" : "not_cancelable", ...(stopped ? {} : { error: "claude_turn_completed_before_stop" }) };
        session.commands.delete(stopCommandId);
        session.completedStops.set(stopCommandId, { turnId: parsed.turnId, event });
        while (session.completedStops.size > 64) session.completedStops.delete(session.completedStops.keys().next().value!);
        this.#options.onEvent?.(runtimeId, event);
      }
    } else if (parsed.type === "tool.started") {
      session.runningTools.set(parsed.toolCallId, { toolName: parsed.toolName, arguments: parsed.arguments });
      while (session.runningTools.size > 256) session.runningTools.delete(session.runningTools.keys().next().value!);
    } else if (parsed.type === "tool.finished") {
      const started = session.runningTools.get(parsed.toolCallId);
      session.runningTools.delete(parsed.toolCallId);
      this.#options.onToolFinished?.(runtimeId, parsed.toolName, started?.arguments, undefined, parsed.toolCallId);
    } else if (parsed.type === "command.result") {
      const pending = session.commands.get(parsed.commandId);
      // Stop completion is owned by the native turn.complete event observed above.
      // A Mods callback or an HTTP response cannot claim that the turn stopped.
      if (pending === undefined || pending.command.type === "stop") return "invalid";
      if (parsed.status !== "pending") {
        if (pending.command.type === "user_message" && parsed.commandId.startsWith("bot:")) {
          this.#options.onWorkerEvidence?.(runtimeId, { type: "submitted", commandId: parsed.commandId,
            result: parsed.status === "unconfirmed" ? "unconfirmed"
              : parsed.ok && (parsed.status === "success" || parsed.status === undefined) ? "accepted" : "rejected" });
        }
        session.commands.delete(parsed.commandId);
        if (session.pendingStopId === parsed.commandId) delete session.pendingStopId;
        if (pending.command.type === "user_message" && pending.command.messageId !== undefined) {
          const queued = session.queueResults.get(pending.command.messageId);
          if (queued !== undefined && (queued.state === "accepted" || queued.state === "unconfirmed")) {
            const nextState = parsed.ok ? "delivered" : parsed.status === "unconfirmed" ? "unconfirmed" : "rejected";
            this.#queueEvent(runtimeId, session, {
              type: "message.queued",
              queueId: queued.queueId,
              text: queued.text,
              delivery: queued.delivery,
              state: nextState,
              ...(parsed.ok || parsed.error === undefined ? {} : { error: parsed.error }),
            });
          }
        }
      }
    }
    const events = normalizeNativeEvent(parsed, session);
    if (!events.every(event => RuntimeEventSchema.safeParse(event).success)) return "invalid";
    for (const event of events) if (!session.history.observe(event)) this.#options.onEvent?.(runtimeId, event);
    if (parsed.type === "turn.complete") {
      if (session.activeTurn?.turnId === parsed.turnId) {
        const announced = [...session.activeTurn.announced];
        const messageIds = [...session.activeTurn.messageIds];
        void session.history.settleTurn(announced, messageIds).then(() => {
          const anchor = session.history.turnAnchor(announced);
          if (anchor) this.#options.onFileChangeAnchor?.(runtimeId, parsed.turnId, anchor);
        }).catch(() => undefined);
      }
      delete session.activeTurn;
      if (!session.nativeWaiting) this.#status(runtimeId, "idle");
      session.state.currentTurnConfiguration = null;
      this.#publishMetadata(runtimeId, session);
      session.runningTools.clear();
      session.completedTurns.add(parsed.turnId);
      while (session.completedTurns.size > 128) session.completedTurns.delete(session.completedTurns.values().next().value!);
      this.#options.onTurnFinished?.(runtimeId);
    }
    return "accepted";
  }

  disconnect(runtimeId: string, generation?: string, reason = "bridge_disconnected"): void {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined || (generation !== undefined && session.generation !== generation)) return;
    this.#abandonCommands(runtimeId, session);
    session.history.close();
    this.#sessions.delete(runtimeId);
    this.#options.onRuntimeOffline?.(runtimeId, reason);
  }

  generationOf(runtimeId: string): string | undefined { return this.#sessions.get(runtimeId)?.generation; }

  /**
   * Returns launch/config metadata for an online session so the Host can determine
   * whether an Orbis-launched Terminal window needs an in-place account reload.
   */
  sessionReloadInfo(runtimeId: string): {
    sessionId: string;
    cwd: string;
    configDir: string;
    launchId?: string;
    hasProcess: boolean;
    idle: boolean;
  } | undefined {
    const session = this.#sessions.get(runtimeId);
    const sessionId = session?.runtime.sessionId;
    if (!session || !sessionId) return undefined;
    const idle =
      session.runtime.status === "idle" &&
      session.activeTurn === undefined &&
      session.compaction !== "running" &&
      session.commands.size === 0 &&
      session.closing === undefined &&
      agentTasksAllowQuit(session.tasks) &&
      (this.#options.pendingInteractions?.(runtimeId) ?? 0) === 0;
    return {
      sessionId,
      cwd: session.runtime.cwd,
      configDir: session.history.configDir,
      ...(session.launchId === undefined ? {} : { launchId: session.launchId }),
      hasProcess: session.process !== undefined,
      idle,
    };
  }

  /**
   * Terminates only the inner Claude TUI process after `prepareInPlaceReload` has staged
   * the next account's reload script, suppressing transient `onRuntimeOffline` while the
   * same Terminal window immediately relaunches `claude --resume <sid>` in-place.
   */
  async reloadSessionInPlace(runtimeId: string, timeoutMs = 20_000): Promise<RuntimeMetadata | undefined> {
    const session = this.#sessions.get(runtimeId);
    const sessionId = session?.runtime.sessionId;
    if (!session || !sessionId || !session.launchId || !session.process || session.closing !== undefined) {
      return undefined;
    }
    session.reloadingAccount = true;
    const reconnected = this.waitForLaunch(session.launchId, timeoutMs, sessionId);
    try {
      await this.#processControl.terminate(session.process, () => this.#sessions.get(runtimeId) === session);
    } catch {
      session.reloadingAccount = false;
      this.cancelLaunch(session.launchId);
      return undefined;
    }
    const next = await reconnected;
    if (!next && this.#sessions.get(runtimeId) === session) {
      session.reloadingAccount = false;
      this.disconnect(runtimeId, session.generation, "account_reload_timeout");
    }
    return next;
  }

  /** Keep the row online until the exact native process exits. Confirmation waives activity, not identity. */
  async quit(runtimeId: string, request?: { closeGeneration?: string | undefined; confirmed: boolean }): Promise<void> {
    const session = this.#sessions.get(runtimeId);
    if (session?.process === undefined) throw new Error("无法核对 Claude Code 进程，请更新插件并重新打开会话。");
    if (request && request.closeGeneration !== session.generation) throw new Error("会话已变化，请重新确认关闭。");
    const tasksClear = () => agentTasksAllowQuit(session.tasks) && Date.now() - session.tasksCheckedAt <= 5_000;
    const activityAllowsClose = () => request?.confirmed === true || (tasksClear() && (request === undefined ||
      (session.runtime.status === "idle" && session.compaction !== "running" && session.commands.size === 0 &&
        (this.#options.pendingInteractions?.(runtimeId) ?? 0) === 0)));
    if (!activityAllowsClose()) {
      if (request) throw new Error("会话活动已变化，请重新确认关闭。");
      throw new Error("请先在电脑结束子任务，待状态同步后再关闭会话。");
    }
    session.closing ??= this.#processControl.terminate(session.process, () => this.#sessions.get(runtimeId) === session &&
      activityAllowsClose());
    const closing = session.closing;
    try { await closing; }
    catch (error) { if (session.closing === closing) delete session.closing; throw error; }
  }

  expireStale(now = Date.now(), leaseMs = 15_000): number {
    let expired = 0;
    for (const [runtimeId, session] of this.#sessions) {
      if (session.reloadingAccount) continue;
      if (session.tasks.availability === "ready" && now - session.tasksCheckedAt > 5_000) {
        session.tasks = { ...session.tasks, availability: "unknown" };
        this.#options.onEvent?.(runtimeId, { type: "execution.tasks", tasks: session.tasks });
        this.#publishCapabilities(runtimeId, session);
      }
      if (now - session.lastSeenAt <= leaseMs) continue;
      this.disconnect(runtimeId, session.generation, "bridge_lease_expired");
      expired++;
    }
    return expired;
  }

  close(): void {
    for (const [runtimeId, session] of this.#sessions) this.disconnect(runtimeId, session.generation, "host_shutdown");
    for (const launchId of [...this.#launches.keys()]) this.cancelLaunch(launchId);
  }

  /** Re-announces metadata and commands, e.g. after a device reconnects or syncs. */
  announce(runtimeId: string): void {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined) return;
    this.#options.onEvent?.(runtimeId, { type: "runtime.metadata", metadata: session.runtime });
    this.#options.onEvent?.(runtimeId, { type: "execution.tasks", tasks: session.tasks });
    this.#options.onEvent?.(runtimeId, { type: "runtime.capabilities", capabilities: this.#sessionCapabilities(session) });
    const delivery = this.deliverySnapshot(runtimeId);
    if (delivery !== undefined) this.#options.onEvent?.(runtimeId, delivery);
  }

  #queueEvent(runtimeId: string, session: Session, event: Extract<RuntimeEvent, { type: "message.queued" }>): void {
    session.queueResults.set(event.queueId, event);
    while (session.queueResults.size > 256) {
      const removable = [...session.queueResults].find(([, value]) => value.state !== "accepted" && value.state !== "unconfirmed");
      if (!removable) break;
      session.queueResults.delete(removable[0]);
    }
    this.#options.onEvent?.(runtimeId, event);
    const snapshot = this.deliverySnapshot(runtimeId);
    if (snapshot !== undefined) this.#options.onEvent?.(runtimeId, snapshot);
  }

  /**
   * The Mods side drops its command cache with the generation, so queued commands
   * can never report a native result. Retire them explicitly; delivery is unknown,
   * because a submit may have run before the result was lost.
   */
  #abandonCommands(runtimeId: string, session: Session): void {
    for (const { commandId, command } of session.commands.values()) {
      if (command.type === "user_message" && command.messageId !== undefined) {
        const queued = session.queueResults.get(command.messageId);
        if (queued !== undefined && queued.state === "accepted") {
          this.#queueEvent(runtimeId, session, {
            ...queued,
            state: "unconfirmed",
            error: "claude_bridge_disconnected_result_unknown",
          });
        }
      }
      if (command.type === "user_message" && commandId.startsWith("bot:")) {
        this.#options.onWorkerEvidence?.(runtimeId, { type: "submitted", commandId, result: "unconfirmed" });
      }
      this.#options.onEvent?.(runtimeId, { type: "command.result", commandId, ok: false, status: "unconfirmed",
        error: "claude_bridge_disconnected_result_unknown" });
    }
    session.commands.clear();
    delete session.pendingStopId;
  }

  #observeConfiguration(session: Session, current: TurnConfiguration | null | undefined): void {
    if (current == null) {
      if (!session.activeTurn && current === null) session.state.currentTurnConfiguration = null;
      return;
    }
    if (current.turnId !== session.activeTurn?.turnId) return;
    const previous = session.state.currentTurnConfiguration;
    if (previous?.turnId === current.turnId && (previous.requestIndex ?? -1) > (current.requestIndex ?? -1)) return;
    session.state.currentTurnConfiguration = current;
  }

  #metadata(session: Session): RuntimeMetadata {
    const { state, facts } = session;
    const model = state.model ?? facts.model;
    const context = state.context;
    const permissionMode = state.permissionMode ?? facts.permissionMode;
    const permissions = claudePermissionManagement(permissionMode);
    return {
      runtimeId: session.runtime.runtimeId, name: "Claude Code", cwd: session.runtime.cwd, status: session.runtime.status,
      sessionGraphSync: true,
      ...(session.runtime.sessionId === undefined ? {} : { sessionId: session.runtime.sessionId }), hostname: localHostname(),
      ...(facts.title === undefined ? {} : { sessionName: facts.title }),
      ...(model === undefined ? {} : { model: { provider: "claude-code", id: model.slice(0, 256),
        ...(state.modelName === undefined || state.model === undefined ? {} : { name: state.modelName.slice(0, 256) }) } }),
      ...(state.effort === undefined ? {} : { thinkingLevel: state.effort.slice(0, 64) }),
      currentTurnConfigurationSupported: session.capabilities.has("configuration.observed"),
      currentTurnConfiguration: session.activeTurn?.turnId === state.currentTurnConfiguration?.turnId
        ? state.currentTurnConfiguration ?? null : null,
      modelSelection: { ...(state.modelSetting === undefined ? {} : { model: state.modelSetting }),
        ...(state.effort === undefined ? {} : { thinking: state.effort }) },
      ...(context === undefined || !(context.window > 0) ? {} : { contextUsage: {
        tokens: context.tokens === undefined ? null : Math.max(0, Math.round(context.tokens)),
        contextWindow: Math.round(context.window),
        percent: context.percent === undefined ? null : Math.min(100, Math.max(0, context.percent)),
      } }),
      ...(permissionMode === undefined || permissions === undefined ? {} : {
        permissions: { sandbox: "unknown", approvalPolicy: permissionMode },
        permissionManagement: permissions,
      }),
      ...(session.capabilities.has("prompt.sendNow") ? { steerSupported: true } : {}),
    };
  }

  #publishMetadata(runtimeId: string, session: Session): void {
    session.runtime = this.#metadata(session);
    const encoded = JSON.stringify(session.runtime);
    if (encoded === session.published.metadata) return;
    session.published.metadata = encoded;
    this.#options.onEvent?.(runtimeId, { type: "runtime.metadata", metadata: session.runtime });
  }

  #sessionCapabilities(session: Session): RuntimeCapabilities {
    return claudeCapabilities(session.state, session.process !== undefined && agentTasksAllowQuit(session.tasks),
      session.process === undefined ? undefined : session.generation);
  }

  #publishCapabilities(runtimeId: string, session: Session): void {
    const capabilities = this.#sessionCapabilities(session);
    const encoded = JSON.stringify(capabilities);
    if (encoded === session.published.capabilities) return;
    session.published.capabilities = encoded;
    this.#options.onEvent?.(runtimeId, { type: "runtime.capabilities", capabilities });
  }

  #status(runtimeId: string, status: RuntimeMetadata["status"]): void {
    const session = this.#sessions.get(runtimeId);
    if (session === undefined || session.runtime.status === status) return;
    session.runtime = { ...session.runtime, status };
    session.published.metadata = JSON.stringify(session.runtime);
    this.#options.onEvent?.(runtimeId, { type: "runtime.status", status });
  }
}

/**
 * Built-in commands that open a TUI panel, act on the terminal or the account, leave the
 * Session, or bill a cloud run. From the phone they would only change the computer's screen.
 */
const HIDDEN_BUILTINS = new Set([
  "add-dir", "advisor", "agents", "artifacts", "autocompact", "background", "branch", "btw", "bug", "cd", "chrome", "claim-credit", "clear",
  "color", "config", "context", "copy", "design-consent", "design-login", "design-revoke", "desktop", "exit", "export", "extra-usage",
  "feedback", "focus", "fork", "heapdump", "help", "hooks", "ide", "import", "install-github-app", "install-slack-app", "keybindings",
  "limit-reset", "list-agents", "login", "logout", "low-priority", "mcp", "memory", "mobile", "output-style", "passes", "permissions",
  "plugin", "powerup", "privacy-settings", "pro-trial-expired", "radio", "rate-limit-options", "release-notes", "reload-plugins",
  "remote-control", "remote-env", "resume", "rewind", "sandbox", "scroll-speed", "setup-bedrock", "setup-vertex", "skill-doctor", "skills",
  "statusline", "status", "stickers", "tasks", "teleport", "terminal-setup", "theme", "tui", "ultrareview", "upgrade", "usage",
  "usage-credits", "voice", "web-setup", "workflow-launch-exec", "__remote-workflow",
]);

const SOURCES: Record<string, RuntimeSlashCommand["source"]> = { builtin: "builtin", plugin: "extension", user: "prompt", mcp: "mcp" };

/** The slash menu the phone can use: model and effort as choices, then what runs headless. */
export function claudeCapabilities(state: ClaudeSessionState, canQuit = false, closeGeneration?: string): RuntimeCapabilities {
  const commands: RuntimeSlashCommand[] = canQuit ? [{ name: "quit", description: "关闭这个 Claude Code 会话（保留历史）", source: "builtin" }] : [];
  if (closeGeneration !== undefined) commands.push({ name: RUNTIME_CLOSE_CAPABILITY, source: "builtin", closeGeneration });
  const models = (state.modelOptions ?? []).filter(option => text(option, 256));
  if (models.length > 0) {
    commands.push({ name: "model", description: `切换模型${state.modelName === undefined ? "" : `（当前 ${state.modelName}）`}`, source: "builtin",
      argument: { kind: "select", required: true, options: models.map(option => ({ value: option, label: option,
        ...(option === state.modelSetting ? { description: "当前设置" } : {}) })) } });
  }
  commands.push({ name: "effort", description: `设置思考强度${state.effort === undefined ? "" : `（当前 ${state.effort}）`}`, source: "builtin",
    argument: { kind: "select", required: true, options: CLAUDE_EFFORT_LEVELS.map(level => ({ value: level, label: level })) } });
  for (const command of state.commands ?? []) {
    if (command.name === "quit" || command.name === "model" || command.name === "effort" || command.name.startsWith("orbis-")) continue;
    if (command.source === "builtin" && HIDDEN_BUILTINS.has(command.name)) continue;
    if (!/^[^\s/]{1,256}$/u.test(command.name) || commands.some(item => item.name === command.name)) continue;
    commands.push({ name: command.name, ...(command.description ? { description: command.description.slice(0, 4_000) } : {}),
      source: SOURCES[command.source] ?? "prompt", argument: { kind: "text", required: false } });
  }
  return { commands: commands.slice(0, 256) };
}

const PERMISSION_MODES: Record<string, { label: string; tone: PermissionManagement["tone"]; description: string }> = {
  default: { label: "默认（需要时询问）", tone: "restricted", description: "编辑文件和运行命令前会请求权限" },
  acceptEdits: { label: "自动接受编辑", tone: "restricted", description: "文件编辑直接执行，其他操作仍会询问" },
  plan: { label: "计划模式", tone: "restricted", description: "只读分析并给出计划，不修改文件" },
  auto: { label: "自动模式", tone: "restricted", description: "由分类器批准或拒绝权限请求" },
  dontAsk: { label: "不询问", tone: "restricted", description: "未预先允许的操作直接拒绝" },
  bypassPermissions: { label: "跳过权限检查", tone: "full", description: "所有操作都不再询问" },
};

/** The Session's mode as the transcript records it; Claude offers no API to change it remotely. */
export function claudePermissionManagement(mode: string | undefined): PermissionManagement | undefined {
  if (mode === undefined) return undefined;
  const known = PERMISSION_MODES[mode];
  return {
    summary: known?.label ?? mode,
    details: known?.description ?? "Claude Code 报告的权限模式",
    tone: known?.tone ?? "unknown",
    settings: [{ id: "mode", label: "权限模式", currentValue: mode,
      disabledReason: "当前会话的权限模式只能在电脑上按 Shift+Tab 切换；计划模式也可以用 /plan 进入",
      options: Object.entries(PERMISSION_MODES).map(([value, item]) => ({ value, label: item.label, description: item.description })) }],
  };
}

export function parseClaudeModsHello(value: unknown): ClaudeModsHello | undefined {
  if (!isRecord(value) || value.type !== "hello" || !text(value.sessionId, 256) || !text(value.instanceId, 128) || !text(value.cwd, 4096) ||
      !text(value.claudeVersion, 64) || !text(value.bridgeVersion, 64) || !Array.isArray(value.capabilities) ||
      !validVersion(value.claudeVersion) || value.capabilities.length > 64 || !value.capabilities.every(item => typeof item === "string" && text(item, 128))) return undefined;
  if (value.configDir !== undefined && !text(value.configDir, 4096)) return undefined;
  if (value.launchId !== undefined && !text(value.launchId, 128)) return undefined;
  if (value.processId !== undefined && (typeof value.processId !== "number" || !Number.isSafeInteger(value.processId) || value.processId <= 1)) return undefined;
  if (typeof value.interactive !== "boolean") return undefined;
  return { type: "hello", interactive: value.interactive, sessionId: value.sessionId, instanceId: value.instanceId, cwd: value.cwd, claudeVersion: value.claudeVersion,
    bridgeVersion: value.bridgeVersion, capabilities: value.capabilities, ...(value.configDir === undefined ? {} : { configDir: value.configDir }),
    ...(value.launchId === undefined ? {} : { launchId: value.launchId }),
    ...(value.processId === undefined ? {} : { processId: value.processId as number }) };
}

function parseState(value: unknown): ClaudeSessionState | undefined {
  if (!isRecord(value)) return undefined;
  const state: ClaudeSessionState = {};
  if (value.currentTurnConfiguration !== undefined) {
    const parsed = TurnConfigurationSchema.nullable().safeParse(value.currentTurnConfiguration);
    if (!parsed.success) return undefined;
    state.currentTurnConfiguration = parsed.data;
  }
  if (value.model !== undefined) { if (!text(value.model, 256)) return undefined; state.model = value.model; }
  if (value.modelName !== undefined) { if (!text(value.modelName, 256)) return undefined; state.modelName = value.modelName; }
  if (value.modelSetting !== undefined) { if (!text(value.modelSetting, 256)) return undefined; state.modelSetting = value.modelSetting; }
  if (value.effort !== undefined) { if (!text(value.effort, 64)) return undefined; state.effort = value.effort; }
  if (value.permissionMode !== undefined) { if (!text(value.permissionMode, 64)) return undefined; state.permissionMode = value.permissionMode; }
  if (value.modelOptions !== undefined) {
    if (!Array.isArray(value.modelOptions) || value.modelOptions.length > 64 || !value.modelOptions.every(item => text(item, 256))) return undefined;
    state.modelOptions = value.modelOptions;
  }
  if (value.context !== undefined) {
    const context = value.context;
    if (!isRecord(context) || typeof context.window !== "number" || !Number.isFinite(context.window) || context.window < 0) return undefined;
    state.context = { window: context.window,
      ...(typeof context.tokens === "number" && Number.isFinite(context.tokens) ? { tokens: context.tokens } : {}),
      ...(typeof context.percent === "number" && Number.isFinite(context.percent) ? { percent: context.percent } : {}) };
  }
  if (value.commands !== undefined) {
    if (!Array.isArray(value.commands) || value.commands.length > 512) return undefined;
    const commands = value.commands.flatMap(item => isRecord(item) && text(item.name, 256) && text(item.source, 32)
      ? [{ name: item.name, source: item.source, ...(typeof item.description === "string" ? { description: item.description.slice(0, 4_000) } : {}) }] : []);
    if (commands.length !== value.commands.length) return undefined;
    state.commands = commands;
  }
  return state;
}

function parseNativeEvent(value: unknown): ClaudeModsNativeEvent | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  if (value.type === "task.tool.finished" && text(value.agentId, 256) && text(value.toolCallId, 256) && text(value.toolName, 256)) {
    return { type: value.type, agentId: value.agentId, toolCallId: value.toolCallId, toolName: value.toolName, arguments: value.arguments };
  }
  if (value.type === "task.turn.finished" && text(value.agentId, 256)) return { type: value.type, agentId: value.agentId };
  if (value.type === "tasks.snapshot") {
    const result = AgentTaskInventorySchema.safeParse(value.tasks);
    return result.success ? { type: "tasks.snapshot", tasks: result.data } : undefined;
  }
  if (value.type === "prompt.submit" && text(value.text, 100_000) && text(value.origin, 128)) return { type: value.type, text: value.text, origin: value.origin, ...(text(value.turnId, 256) ? { turnId: value.turnId } : {}), ...(typeof value.wait === "boolean" ? { wait: value.wait } : {}) };
  // The row itself is read from the transcript; the event only announces its identity.
  if (value.type === "session.append" && text(value.uuid, 256) && text(value.door, 64)) return { type: value.type, uuid: value.uuid, door: value.door };
  if ((value.type === "turn.step.row" || value.type === "turn.step.finished") && text(value.turnId, 256)) {
    const stepIndex = integer(value.stepIndex);
    if (stepIndex === undefined) return undefined;
    if (value.type === "turn.step.row" && text(value.uuid, 256)) return { type: value.type, turnId: value.turnId, stepIndex, uuid: value.uuid };
    if (value.type === "turn.step.finished" && Array.isArray(value.uuids) && value.uuids.length <= 4096 &&
        value.uuids.every(uuid => text(uuid, 256))) return { type: value.type, turnId: value.turnId, stepIndex, uuids: value.uuids as string[] };
    return undefined;
  }
  if (value.type === "session.activity" && (value.status === "waiting" || value.status === "busy" || value.status === "idle")) {
    return { type: value.type, status: value.status,
      ...(value.status === "waiting" && text(value.waitingFor, 64) ? { waitingFor: value.waitingFor } : {}) };
  }
  if (value.type === "turn.failure" && typeof value.authentication === "boolean" && (value.turnId === undefined || text(value.turnId, 256))) {
    return { type: value.type, authentication: value.authentication, ...(value.turnId ? { turnId: value.turnId } : {}) };
  }
  if (value.type === "session.state") {
    const state = parseState(value.state);
    return state === undefined ? undefined : { type: value.type, state };
  }
  if (value.type === "compaction" && (value.phase === "running" || value.phase === "idle" || value.phase === "failed")) return { type: value.type, phase: value.phase };
  if (value.type === "interactions.local") return { type: value.type };
  if (value.type === "question.requested" && text(value.toolCallId, 256) && (value.agentId === undefined || text(value.agentId, 256)) &&
      Array.isArray(value.questions)) {
    return { type: value.type, toolCallId: value.toolCallId, ...(typeof value.agentId === "string" ? { agentId: value.agentId } : {}), questions: value.questions };
  }
  if (value.type === "turn.start" && text(value.turnId, 256)) {
    const startedAt = finiteTime(value.startedAt); const turnIndex = integer(value.turnIndex);
    return { type: value.type, turnId: value.turnId, ...(text(value.workerCommandId, 256) ? { workerCommandId: value.workerCommandId } : {}), ...(startedAt === undefined ? {} : { startedAt }), ...(turnIndex === undefined ? {} : { turnIndex }) };
  }
  if (value.type === "turn.complete" && text(value.turnId, 256)) {
    const durationMs = finiteTime(value.durationMs); const turnIndex = integer(value.turnIndex);
    return { type: value.type, turnId: value.turnId, ...(durationMs === undefined ? {} : { durationMs }), ...(turnIndex === undefined ? {} : { turnIndex }), ...(text(value.messageId, 256) ? { messageId: value.messageId } : {}), ...(typeof value.answer === "string" ? { answer: value.answer.slice(0, 100_000) } : {}), ...(text(value.reason, 64) ? { reason: value.reason } : {}), ...(typeof value.isAborted === "boolean" ? { isAborted: value.isAborted } : {}) };
  }
  if (value.type === "turn.step.chunks" && text(value.turnId, 256)) {
    const stepIndex = integer(value.stepIndex);
    if (stepIndex === undefined || !Array.isArray(value.chunks) || value.chunks.length > 128 ||
        !value.chunks.every(chunk => isRecord(chunk) && integer(chunk.blockIndex) !== undefined &&
          (chunk.contentType === "text" || chunk.contentType === "thinking") && typeof chunk.delta === "string" && chunk.delta.length <= 32_000)) return undefined;
    return { type: value.type, turnId: value.turnId, stepIndex,
      chunks: value.chunks.map(chunk => {
        const item = chunk as Record<string, unknown>;
        return { blockIndex: item.blockIndex as number, contentType: item.contentType as "text" | "thinking", delta: item.delta as string };
      }) };
  }
  if (value.type === "tool.started" && text(value.toolCallId, 256) && text(value.toolName, 256)) return { type: value.type, toolCallId: value.toolCallId, toolName: value.toolName, arguments: value.arguments };
  if (value.type === "tool.finished" && text(value.toolCallId, 256) && text(value.toolName, 256)) return { type: value.type, toolCallId: value.toolCallId, toolName: value.toolName, result: value.result, ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}) };
  if (value.type === "command.result" && text(value.commandId, 256) && typeof value.ok === "boolean") return { type: value.type, commandId: value.commandId, ok: value.ok, ...(value.status === "unconfirmed" || value.status === "pending" || value.status === "success" || value.status === "failure" || value.status === "cancelled" || value.status === "not_cancelable" || value.status === "already_delivered" || value.status === "message_id_conflict" ? { status: value.status } : {}), ...(text(value.error, 4_000) ? { error: value.error } : {}), ...(value.result === undefined ? {} : { result: value.result }) };
  return undefined;
}

function normalizeNativeEvent(native: ClaudeModsNativeEvent, session: Session): RuntimeEvent[] {
  switch (native.type) {
    // The native prompt.submit observer is not emitted for a Mods API submission in the
    // tested build, and every prompt reaches the transcript. Treating it as a message
    // would create duplicates. Transcript rows are handled before normalization.
    case "prompt.submit":
    case "session.append":
    case "turn.step.row":
    case "turn.step.finished":
    case "session.activity":
    case "turn.failure":
    case "session.state":
    case "tasks.snapshot":
    case "task.tool.finished":
    case "task.turn.finished":
    case "compaction":
    case "question.requested":
    case "interactions.local": return [];
    case "turn.start": return [{ type: "turn.started", turnId: native.turnId, startedAt: native.startedAt ?? Date.now(), ...(native.turnIndex === undefined ? {} : { turnIndex: native.turnIndex }) }];
    case "turn.step.chunks": {
      const active = session.activeTurn;
      if (active === undefined || active.turnId !== native.turnId || active.completedSteps.has(native.stepIndex)) return [];
      const messageId = `${native.turnId}:${native.stepIndex}`;
      active.messageIds.add(messageId);
      let message = active.messages.get(messageId);
      const events: RuntimeEvent[] = [];
      if (message === undefined) {
        message = { blocks: new Map() };
        active.messages.set(messageId, message);
        events.push({ type: "message.started", message: messageOf(messageId, "assistant", []) });
      }
      for (const chunk of native.chunks) {
        const block = message.blocks.get(chunk.blockIndex);
        if (block === undefined) message.blocks.set(chunk.blockIndex, { type: chunk.contentType, text: chunk.delta });
        else if (block.type === chunk.contentType) block.text += chunk.delta;
        events.push({ type: "message.delta", messageId, contentType: chunk.contentType, contentIndex: chunk.blockIndex, delta: chunk.delta });
      }
      return events;
    }
    case "turn.complete": {
      const startedAt = session.activeTurn?.startedAt ?? Date.now();
      const active = session.activeTurn?.turnId === native.turnId ? session.activeTurn : undefined;
      const events: RuntimeEvent[] = [];
      // Streamed messages stay live until the transcript rows of this turn replace them.
      for (const [messageId, live] of active?.messages ?? []) events.push(finishedMessage(messageId, live));
      events.push({ type: "turn.finished", turnId: native.turnId, startedAt,
        durationMs: native.durationMs ?? Math.max(0, Date.now() - startedAt),
        outcome: native.isAborted === true || native.reason === "aborted" ? "cancelled"
          : active?.failed || native.reason === "error" || native.reason === "refusal" ? "failed" : native.reason === "answer" ? "completed" : "unknown",
        ...(native.turnIndex === undefined ? {} : { turnIndex: native.turnIndex }) });
      return events;
    }
    case "tool.started": return [{ type: "tool.started", toolCallId: native.toolCallId, toolName: native.toolName, arguments: native.arguments }];
    case "tool.finished": return [{ type: "tool.finished", toolCallId: native.toolCallId, toolName: native.toolName, result: native.result, isError: native.isError === true }];
    case "command.result": return [{ type: "command.result", commandId: native.commandId, ok: native.ok, ...(native.status === undefined ? {} : { status: native.status }), ...(native.error === undefined ? {} : { error: native.error }), ...(native.result === undefined ? {} : { result: native.result }) }];
  }
}

function finishedMessage(messageId: string, live: { blocks: Map<number, { type: "text" | "thinking"; text: string }> }): Extract<RuntimeEvent, { type: "message.finished" }> {
  const content = [...live.blocks.entries()].sort(([a], [b]) => a - b)
    .map(([, block]) => ({ type: block.type, text: block.text } satisfies RemoteContent));
  return { type: "message.finished", message: messageOf(messageId, "assistant", content) };
}

function messageOf(messageId: string, role: ChatMessage["role"], content: readonly RemoteContent[]): ChatMessage {
  const result = ChatMessageSchema.parse({ messageId, role, content, timestamp: Date.now() });
  return result;
}

function validVersion(value: string): boolean { return /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(value); }

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function text(value: unknown, max: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= max; }
function finiteTime(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined; }
function integer(value: unknown): number | undefined { return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined; }
