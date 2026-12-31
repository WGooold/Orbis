/**
 * ADR-0131 EXT-AGENT-04: Public In-Process Loopback Bridge (`ExtAgentBridge`) for
 * single-process interactive TUI / Desktop third-party agents.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  LOOPBACK_DESCRIPTOR_FILE,
  LOOPBACK_PATH,
  LoopbackDescriptorSchema,
  PROTOCOL_VERSION,
  RUNTIME_CLOSE_CAPABILITY,
  RUNTIME_VIEW_CLOSE_CAPABILITY,
  RecoverableSessionSource,
  SessionSyncPreparer,
  WIRE_LIVE_LIMIT_BYTES,
  createToolSummary,
  makeExtAgentKind,
  orbisEnvironment,
  type ChatMessage,
  type ExtAgentKind,
  type InteractionRequest,
  type InteractionResponse,
  type LoopbackDescriptor,
  type QuestionnaireAnswer,
  type QuestionnaireQuestion,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeCommandStatus,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type ToolContentLocator,
  type ToolSummary,
} from "@orbis/protocol";
import { ToolContentCapture } from "./tool-content-capture.js";
import {
  ToolContentReadError,
  createProcessToolContentStore,
  type ToolContentStore,
} from "./tool-content-store.js";

const SEGMENT_BUDGET_BYTES = Math.floor(WIRE_LIVE_LIMIT_BYTES / 2);
const encoder = new TextEncoder();
const segmentScratch = new Uint8Array(SEGMENT_BUDGET_BYTES);
const MAX_BRIDGE_SESSION_ENTRIES = 2_000;
const MAX_BRIDGE_SESSION_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_BRIDGE_TOOLS_PER_TURN = 256;
const MAX_BRIDGE_PENDING_RACES = 16;
const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 2_000;
const BRIDGE_ENTRY_BYTES = new WeakMap<RemoteSessionEntry, number>();

function defaultStateDir(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const home = homedir();
  const current = join(home, ".orbis");
  const legacy = join(home, ".pi-remote");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

function resolveLoopbackDescriptorPath(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const envFile = process.env.ORBIS_LOOPBACK_FILE?.trim();
  if (envFile) return envFile;
  const configuredStateDir =
    process.env.ORBIS_HOST_STATE_DIR?.trim() ||
    orbisEnvironment(process.env, "STATE_DIR")?.trim();
  return join(defaultStateDir(configuredStateDir), LOOPBACK_DESCRIPTOR_FILE);
}

function estimateBridgeMessageBytes(message: ChatMessage): number {
  let bytes = 128 + message.messageId.length;
  for (const item of message.content) {
    if (item.type === "text" || item.type === "thinking") {
      bytes += encoder.encode(item.text).byteLength;
    } else {
      bytes += 256;
    }
  }
  if (message.toolSummary) {
    bytes +=
      256 +
      message.toolSummary.toolName.length +
      (message.toolSummary.resultSummary?.text.length ?? 0) +
      (message.toolSummary.errorSummary?.text.length ?? 0);
  }
  return bytes;
}

export interface ExtBridgeLocalUi {
  confirm?(request: Extract<InteractionRequest, { kind: "confirm" }>, signal: AbortSignal): Promise<boolean>;
  select?(request: Extract<InteractionRequest, { kind: "select" }>, signal: AbortSignal): Promise<string | undefined>;
  questionnaire?(
    request: Extract<InteractionRequest, { kind: "questionnaire" }>,
    signal: AbortSignal,
  ): Promise<QuestionnaireAnswer[] | undefined>;
}

export interface ExtBridgeRemotePrompt {
  readonly text: string;
  readonly delivery?: "steer" | "followUp" | undefined;
  readonly clientMessageId: string;
  readonly attachments?: readonly string[] | undefined;
}

export interface ExtAgentBridgeOptions {
  readonly slug: string;
  readonly sessionId?: string;
  readonly title: string;
  readonly sessionName?: string;
  readonly cwd: string;
  readonly descriptorPath?: string;
  /** Optional hint; Host registration (`CustomAgentRegistry.viewOnlyClose`) is authoritative. */
  readonly viewOnlyClose?: boolean;
  /** Automatically re-read `loopback.json` and reconnect when Host restarts (default: true). */
  readonly reconnect?: boolean;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly localUi?: ExtBridgeLocalUi;
  readonly onRemotePrompt?: (prompt: ExtBridgeRemotePrompt) => Promise<void> | void;
  readonly onRemoteStop?: () => Promise<void> | void;
  readonly onRemoteClose?: () => Promise<void> | void;
  readonly maxSessionEntries?: number;
  readonly maxSessionEntryBytes?: number;
}

export interface ExtBridgeTurnHandle {
  readonly turnId: string;
  appendThinking(delta: string): void;
  appendText(delta: string): void;
  startTool(toolCallId: string, toolName: string, args?: Record<string, unknown>): void;
  finishTool(toolCallId: string, toolName: string, outputText?: string, isError?: boolean): void;
  confirm(options: { title: string; description?: string; timeoutMs?: number }): Promise<boolean>;
  select(options: {
    title: string;
    options: Array<{ value: string; label: string; description?: string }>;
    timeoutMs?: number;
  }): Promise<string>;
  questionnaire(options: {
    title: string;
    questions: QuestionnaireQuestion[];
    timeoutMs?: number;
  }): Promise<QuestionnaireAnswer[]>;
  complete(outcome?: "completed" | "failed" | "cancelled"): void;
}

type BridgeTurnState = {
  id: string;
  startedAt: number;
  assistant?: ChatMessage | undefined;
  persistedMessages: { messageId: string; entryId: string }[];
  tools: Map<string, ToolSummary>;
  completed: boolean;
};

type PendingRace = {
  readonly turnId: string;
  readonly request: InteractionRequest;
  readonly localAbort: AbortController;
  readonly timer: NodeJS.Timeout;
  readonly settleRemote: (response: InteractionResponse) => boolean;
  readonly settleTurnEnd: () => void;
  readonly settleClose: () => void;
};

export class ExtAgentBridge {
  readonly kind: ExtAgentKind;
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly #closeGeneration = randomUUID();

  readonly #options: ExtAgentBridgeOptions;
  readonly #preparer = new SessionSyncPreparer();
  readonly #source: RecoverableSessionSource;
  readonly #entries: RemoteSessionEntry[] = [];
  readonly #pendingRaces = new Map<string, PendingRace>();
  readonly #pendingPromptAcks = new Map<string, (turn: BridgeTurnState) => void>();
  #entryBytes = 0;

  #tempDir: string | undefined;
  #toolStore: ToolContentStore | undefined;
  #toolCapture: ToolContentCapture | undefined;
  #socket: WebSocket | undefined;
  #connectingSocket: WebSocket | undefined;
  #connectingPromise: Promise<void> | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #reconnectDelayMs: number;
  #everConnected = false;
  #closing = false;
  #descriptor: LoopbackDescriptor | undefined;
  #sequence = 0;
  #sessionName: string | undefined;
  #activeTurn: BridgeTurnState | null = null;

  constructor(options: ExtAgentBridgeOptions) {
    this.#options = options;
    this.#reconnectDelayMs = options.initialReconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS;
    this.kind = makeExtAgentKind(options.slug);
    const rawSessionId = (options.sessionId ?? process.env.ORBIS_SESSION_ID ?? randomUUID()).trim();
    const tail = rawSessionId.startsWith(`${this.kind}:`)
      ? rawSessionId.slice(this.kind.length + 1).trim()
      : rawSessionId;
    if (!tail) {
      throw new Error(`Invalid empty sessionId for ${this.kind}`);
    }
    const candidatePublicId = `${this.kind}:${tail}`;
    const publicId =
      candidatePublicId.length <= 128 && !tail.startsWith("h~")
        ? candidatePublicId
        : `${this.kind}:h~${createHash("sha256").update(tail).digest("hex").slice(0, 48)}`;
    this.runtimeId = publicId;
    this.sessionId = publicId;
    this.#sessionName = options.sessionName;
    this.#source = new RecoverableSessionSource(
      this.runtimeId,
      (ev) => this.#publishEvent(ev),
      { coalesceMs: 25 },
    );
  }

  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.#connectingPromise) return this.#connectingPromise;
    this.#closing = false;
    this.#clearReconnectTimer();
    this.#connectingPromise = this.#connectOnce().finally(() => {
      this.#connectingPromise = undefined;
    });
    return this.#connectingPromise;
  }

  async #connectOnce(): Promise<void> {
    try {
      const descPath = resolveLoopbackDescriptorPath(this.#options.descriptorPath);
      const raw = await readFile(descPath, "utf8");
      const descriptor = LoopbackDescriptorSchema.parse(JSON.parse(raw.replace(/^\uFEFF/u, "")));
      this.#descriptor = descriptor;

      if (!this.#toolStore) {
        this.#tempDir = await mkdtemp(join(tmpdir(), `orbis-ext-${this.#options.slug}-`));
        this.#toolStore = await createProcessToolContentStore(this.#tempDir, "bridge");
        this.#toolCapture = new ToolContentCapture(this.#toolStore);
      }
      if (this.#closing) {
        throw new Error("Loopback 连接已关闭");
      }

      const ws = new WebSocket(`${descriptor.url}${LOOPBACK_PATH}`, {
        headers: { "x-orbis-client-pid": String(process.pid) },
      });
      this.#connectingSocket = ws;

      await new Promise<void>((resolveReady, rejectReady) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { ws.terminate(); } catch { /* Socket teardown. */ }
          rejectReady(new Error("Loopback 握手超时"));
        }, 10_000);
        timer.unref?.();

        ws.once("open", () => {
          if (this.#closing) {
            try { ws.terminate(); } catch { /* Socket teardown. */ }
            return;
          }
          ws.send(JSON.stringify({
            type: "runtime.authenticate",
            protocolVersion: PROTOCOL_VERSION,
            credential: descriptor.token,
            role: "agent",
            runtime: this.metadata(),
          }));
        });

        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(data.toString()) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.type === "protocol.error") {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try { ws.terminate(); } catch { /* Socket teardown. */ }
              rejectReady(new Error(typeof msg.message === "string" ? msg.message : "Loopback 认证被拒绝"));
            }
            return;
          }
          if (msg.type === "runtime.ready") {
            if (this.#closing) {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                try { ws.terminate(); } catch { /* Socket teardown. */ }
                rejectReady(new Error("Loopback 连接已关闭"));
              }
              return;
            }
            this.#connectingSocket = undefined;
            this.#socket = ws;
            this.#everConnected = true;
            this.#reconnectDelayMs = this.#options.initialReconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS;
            this.#announceFullState();
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolveReady();
            }
            return;
          }
          if (msg.type === "runtime.resync") {
            this.#publishEvent({ type: "runtime.metadata", metadata: this.metadata() });
            this.#announceFullState();
            return;
          }
          if (
            msg.type === "runtime.command" &&
            typeof msg.commandId === "string" &&
            msg.command &&
            typeof msg.command === "object"
          ) {
            void this.#handleCommand(msg.commandId, msg.command as RuntimeCommand).catch((err) => {
              this.#publishEvent({
                type: "runtime.error",
                message: err instanceof Error ? err.message : String(err),
                recoverable: true,
              });
            });
          }
        });

        ws.on("error", (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectReady(err);
          }
        });

        ws.once("close", (code, reason) => {
          if (this.#connectingSocket === ws) {
            this.#connectingSocket = undefined;
          }
          const wasActiveSocket = this.#socket === ws;
          if (wasActiveSocket) {
            this.#socket = undefined;
            this.#source.setAvailability(false, false);
          }
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectReady(new Error(`Loopback 已关闭 (${code} ${reason.toString()})`));
          }
          if (!this.#closing && this.#everConnected && this.#options.reconnect !== false && code !== 1008) {
            this.#scheduleReconnect();
          }
        });
      });
    } catch (err) {
      this.#connectingSocket = undefined;
      if (!this.#everConnected && !this.#socket) {
        await this.#disposeToolStore();
      }
      throw err;
    }
  }

  #announceFullState(): void {
    if (this.#source.version.seq > 0) {
      this.#source.reestablish();
    }
    this.#source.transaction(() => {
      this.#source.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null);
      this.#source.setAvailability(true, true);
    });
    this.#source.flushPending();
    this.#publishCapabilities();
    for (const race of this.#pendingRaces.values()) {
      this.#publishEvent({ type: "interaction.requested", request: race.request });
    }
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
  }

  #scheduleReconnect(): void {
    if (this.#closing || this.#reconnectTimer || this.#connectingPromise || this.connected) return;
    const waitMs = this.#reconnectDelayMs;
    const cap = this.#options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS;
    this.#reconnectDelayMs = Math.min(cap, Math.max(50, waitMs * 2));
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closing || this.connected) return;
      void this.connect().catch(() => {
        if (!this.#closing && this.#options.reconnect !== false) {
          this.#scheduleReconnect();
        }
      });
    }, waitMs);
    this.#reconnectTimer.unref?.();
  }

  async #disposeToolStore(): Promise<void> {
    await this.#toolStore?.dispose().catch(() => {});
    this.#toolStore = undefined;
    this.#toolCapture = undefined;
    if (this.#tempDir) {
      await rm(this.#tempDir, { recursive: true, force: true }).catch(() => {});
      this.#tempDir = undefined;
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#clearReconnectTimer();
    this.#pendingPromptAcks.clear();
    for (const race of [...this.#pendingRaces.values()]) {
      race.settleClose();
    }
    this.#pendingRaces.clear();
    const connectingWs = this.#connectingSocket;
    this.#connectingSocket = undefined;
    if (connectingWs) {
      try { connectingWs.terminate(); } catch { /* Socket teardown. */ }
    }
    const ws = this.#socket;
    this.#socket = undefined;
    if (ws) {
      this.#source.setAvailability(false, false);
    }
    try {
      if (
        ws &&
        (ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING ||
          ws.readyState === WebSocket.CLOSING)
      ) {
        await new Promise<void>((res) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            res();
          };
          const timer = setTimeout(() => {
            try { ws.terminate(); } catch { /* Socket teardown. */ }
            finish();
          }, 1_500);
          timer.unref?.();
          ws.once("close", finish);
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.close(1000, "agent exit");
            } catch {
              try { ws.terminate(); } catch { /* Socket teardown. */ }
            }
          } else if (ws.readyState === WebSocket.CONNECTING) {
            try { ws.terminate(); } catch { /* Socket teardown. */ }
          }
          if (ws.readyState === WebSocket.CLOSED) {
            finish();
          }
        });
      }
      await this.#connectingPromise?.catch(() => {});
    } finally {
      await this.#disposeToolStore();
    }
  }

  metadata(): RuntimeMetadata {
    const status: RuntimeMetadata["status"] =
      this.#pendingRaces.size > 0
        ? "waiting_local_interaction"
        : this.#activeTurn !== null
          ? "running"
          : "idle";
    return {
      runtimeId: this.runtimeId,
      sessionId: this.sessionId,
      name: this.#options.title,
      ...(this.#sessionName ? { sessionName: this.#sessionName } : {}),
      cwd: this.#options.cwd,
      hostname: safeHostname(),
      status,
      sessionLeafId: this.#entries.at(-1)?.entryId ?? null,
      steerSupported: true,
    };
  }

  setSessionTitle(title: string): void {
    this.#sessionName = title.slice(0, 256);
    this.#publishMetadata();
  }

  beginTurn(input: { text: string; clientMessageId?: string }): ExtBridgeTurnHandle {
    if (this.#activeTurn && !this.#activeTurn.completed) {
      this.#finishTurn(this.#activeTurn, "completed");
    }
    const now = Date.now();
    const turnId = randomUUID();
    const msgId = input.clientMessageId ?? randomUUID();
    const userMsg: ChatMessage = {
      messageId: msgId,
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      role: "user",
      content: [{ type: "text", text: input.text }],
      timestamp: now,
    };

    const turnState: BridgeTurnState = {
      id: turnId,
      startedAt: now,
      assistant: undefined,
      persistedMessages: [],
      tools: new Map<string, ToolSummary>(),
      completed: false,
    };
    if (input.clientMessageId) {
      const ack = this.#pendingPromptAcks.get(input.clientMessageId);
      if (ack) {
        this.#pendingPromptAcks.delete(input.clientMessageId);
        ack(turnState);
      }
    }
    const userEntry = this.#commitEntry(userMsg, turnState);
    turnState.persistedMessages.push({ messageId: userMsg.messageId, entryId: userEntry.entryId });
    this.#publishEvent({ type: "message.started", message: userMsg });
    this.#publishEvent({ type: "message.finished", message: userMsg });
    this.#activeTurn = turnState;

    const startedEv: RuntimeEvent = { type: "turn.started", turnId, startedAt: now };
    this.#source.observe(startedEv);
    this.#source.flushPending();
    this.#publishEvent(startedEv);
    this.#publishMetadata();

    return {
      turnId,
      appendThinking: (delta) => {
        if (turnState.completed || !delta) return;
        this.#appendAssistantChunk(turnState, "thinking", delta);
      },
      appendText: (delta) => {
        if (turnState.completed || !delta) return;
        this.#appendAssistantChunk(turnState, "text", delta);
      },
      startTool: (toolCallId, toolName, args) => {
        if (turnState.completed) return;
        this.#startTool(turnState, toolCallId, toolName, args);
      },
      finishTool: (toolCallId, toolName, outputText, isError = false) => {
        if (turnState.completed) return;
        this.#finishTool(turnState, toolCallId, toolName, outputText, isError);
      },
      confirm: (opts) => this.#raceConfirm(turnState, opts),
      select: (opts) => this.#raceSelect(turnState, opts),
      questionnaire: (opts) => this.#raceQuestionnaire(turnState, opts),
      complete: (outcome = "completed") => {
        if (turnState.completed) return;
        this.#finishTurn(turnState, outcome);
      },
    };
  }

  async #handleCommand(commandId: string, command: RuntimeCommand): Promise<void> {
    switch (command.type) {
      case "session.sync": {
        this.#source.flushPending();
        const published = this.#source.published();
        this.#publishEvent(
          this.#preparer.select({
            entries: this.#entries,
            sessionId: this.sessionId,
            leafId: this.#entries.at(-1)?.entryId ?? null,
            request: { ...command, range: command.range ?? "preview" },
            ...(published ? { source: published } : {}),
          }),
        );
        this.#publishCapabilities();
        this.#publishCommandResult(commandId, true, "success");
        return;
      }

      case "user_message": {
        if (!this.#options.onRemotePrompt) {
          this.#publishCommandResult(commandId, false, "failure", "remote_prompt_unsupported");
          return;
        }
        if (this.#activeTurn && !command.delivery) {
          this.#publishCommandResult(commandId, false, "failure", "runtime_busy");
          return;
        }
        const clientMessageId = command.messageId ?? randomUUID();
        let claimedTurn: BridgeTurnState | undefined;
        let resultSent = false;
        const ackAccepted = (turn?: BridgeTurnState) => {
          if (turn) claimedTurn = turn;
          if (resultSent) return;
          resultSent = true;
          this.#publishCommandResult(commandId, true, "success");
        };
        this.#pendingPromptAcks.set(clientMessageId, ackAccepted);
        try {
          await this.#options.onRemotePrompt({
            text: command.text,
            delivery: command.delivery,
            clientMessageId,
            attachments: command.attachments,
          });
          this.#pendingPromptAcks.delete(clientMessageId);
          ackAccepted();
        } catch (err) {
          this.#pendingPromptAcks.delete(clientMessageId);
          const message = err instanceof Error ? err.message : String(err);
          if (!resultSent) {
            resultSent = true;
            this.#publishCommandResult(commandId, false, "failure", message);
          } else if (claimedTurn && this.#activeTurn === claimedTurn && !claimedTurn.completed) {
            this.#finishTurn(claimedTurn, "failed");
            this.#publishEvent({ type: "runtime.error", message, recoverable: true });
          }
        }
        return;
      }

      case "stop": {
        const targetTurn = this.#activeTurn;
        if (!targetTurn || targetTurn.completed || !this.#options.onRemoteStop) {
          this.#publishCommandResult(
            commandId,
            false,
            "not_cancelable",
            !this.#options.onRemoteStop ? "stop_unsupported" : undefined,
          );
          return;
        }
        try {
          await this.#options.onRemoteStop();
          if (!targetTurn.completed) {
            this.#finishTurn(targetTurn, "cancelled");
          }
          this.#publishCommandResult(commandId, true, "success");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.#publishEvent({ type: "runtime.error", message, recoverable: true });
          this.#publishCommandResult(commandId, false, "failure", message);
        }
        return;
      }

      case "interaction.respond": {
        const pending = this.#pendingRaces.get(command.requestId);
        if (!pending) {
          this.#publishCommandResult(commandId, false, "failure", "interaction_not_found");
          return;
        }
        const accepted = pending.settleRemote(command.response);
        this.#publishCommandResult(commandId, accepted, accepted ? "success" : "failure");
        return;
      }

      case "session.tool.content.read": {
        const hostId = this.#descriptor?.hostId ?? "local";
        try {
          if (!this.#toolCapture) throw new ToolContentReadError("content_unavailable");
          const page = await this.#toolCapture.read(`loopback:${hostId}`, command);
          this.#publishEvent(page);
        } catch (err) {
          const reason =
            err instanceof ToolContentReadError
              ? err.reason === "busy"
                ? "busy"
                : err.reason === "cancelled"
                  ? "cancelled"
                  : err.reason === "content_version_invalid"
                    ? "content_version_invalid"
                    : "content_unavailable"
              : "content_unavailable";
          this.#publishEvent({
            type: "session.tool.read.failed",
            requestId: command.requestId,
            runtimeId: this.runtimeId,
            reason,
            gaps: [],
          });
        }
        return;
      }

      case "session.tool.content.cancel": {
        const hostId = this.#descriptor?.hostId ?? "local";
        await this.#toolStore?.cancel(`loopback:${hostId}`, command.readId);
        return;
      }

      case "session.close": {
        if (command.sessionId !== this.sessionId) {
          this.#publishCommandResult(commandId, false, "failure", "session_mismatch");
          return;
        }
        if (command.closeGeneration && command.closeGeneration !== this.#closeGeneration) {
          this.#publishCommandResult(commandId, false, "failure", "close_generation_mismatch");
          return;
        }
        await this.#executeClose(commandId, false);
        return;
      }

      case "slash.execute": {
        if (command.name === RUNTIME_VIEW_CLOSE_CAPABILITY) {
          await this.#executeClose(commandId, true);
          return;
        }
        if (command.name === "quit" || command.name === RUNTIME_CLOSE_CAPABILITY) {
          await this.#executeClose(commandId, Boolean(this.#options.viewOnlyClose));
          return;
        }
        this.#publishCommandResult(commandId, false, "failure", "unsupported_command");
        return;
      }

      default:
        this.#publishCommandResult(commandId, false, "failure", "unsupported_command");
    }
  }

  async #executeClose(commandId: string, viewOnly: boolean): Promise<void> {
    if (viewOnly) {
      this.#publishCommandResult(commandId, true, "success");
      return;
    }
    try {
      await this.#options.onRemoteClose?.();
      this.#publishCommandResult(commandId, true, "success");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#publishEvent({ type: "runtime.error", message, recoverable: true });
      this.#publishCommandResult(commandId, false, "failure", message);
      return;
    }
    await this.close();
  }

  #raceConfirm(
    turn: BridgeTurnState,
    opts: { title: string; description?: string; timeoutMs?: number },
  ): Promise<boolean> {
    const requestId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const request: Extract<InteractionRequest, { kind: "confirm" }> = {
      runtimeId: this.runtimeId,
      requestId,
      extensionId: `orbis.${this.kind}.bridge`,
      expiresAt: Date.now() + timeoutMs,
      kind: "confirm",
      title: opts.title,
      ...(opts.description ? { description: opts.description } : {}),
    };
    return this.#openRace<boolean>(
      turn,
      request,
      timeoutMs,
      (resp) => (resp.kind === "confirm" ? { ok: true, value: resp.value } : { ok: false }),
      this.#options.localUi?.confirm ? (sig) => this.#options.localUi!.confirm!(request, sig) : undefined,
    );
  }

  #raceSelect(
    turn: BridgeTurnState,
    opts: {
      title: string;
      options: Array<{ value: string; label: string; description?: string }>;
      timeoutMs?: number;
    },
  ): Promise<string> {
    const requestId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const allowed = new Set(opts.options.map((o) => o.value));
    const request: Extract<InteractionRequest, { kind: "select" }> = {
      runtimeId: this.runtimeId,
      requestId,
      extensionId: `orbis.${this.kind}.bridge`,
      expiresAt: Date.now() + timeoutMs,
      kind: "select",
      title: opts.title,
      options: opts.options,
    };
    return this.#openRace<string>(
      turn,
      request,
      timeoutMs,
      (resp) =>
        resp.kind === "select" && allowed.has(resp.value)
          ? { ok: true, value: resp.value }
          : { ok: false },
      this.#options.localUi?.select ? (sig) => this.#options.localUi!.select!(request, sig) : undefined,
    );
  }

  #raceQuestionnaire(
    turn: BridgeTurnState,
    opts: {
      title: string;
      questions: QuestionnaireQuestion[];
      timeoutMs?: number;
    },
  ): Promise<QuestionnaireAnswer[]> {
    const requestId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const request: Extract<InteractionRequest, { kind: "questionnaire" }> = {
      runtimeId: this.runtimeId,
      requestId,
      extensionId: `orbis.${this.kind}.bridge`,
      expiresAt: Date.now() + timeoutMs,
      kind: "questionnaire",
      title: opts.title,
      questions: opts.questions,
    };
    return this.#openRace<QuestionnaireAnswer[]>(
      turn,
      request,
      timeoutMs,
      (resp) => (resp.kind === "questionnaire" ? { ok: true, value: resp.answers } : { ok: false }),
      this.#options.localUi?.questionnaire
        ? (sig) => this.#options.localUi!.questionnaire!(request, sig)
        : undefined,
    );
  }

  #openRace<T>(
    turn: BridgeTurnState,
    request: InteractionRequest,
    timeoutMs: number,
    decodeRemote: (resp: InteractionResponse) => { ok: true; value: T } | { ok: false },
    runLocal?: (signal: AbortSignal) => Promise<T | undefined>,
  ): Promise<T> {
    if (turn.completed) {
      return Promise.reject(new Error("turn_completed"));
    }
    if (this.#pendingRaces.size >= MAX_BRIDGE_PENDING_RACES) {
      return Promise.reject(new Error("interaction_limit_exceeded"));
    }
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      const localAbort = new AbortController();

      const cleanup = () => {
        const entry = this.#pendingRaces.get(request.requestId);
        if (entry) {
          clearTimeout(entry.timer);
          this.#pendingRaces.delete(request.requestId);
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        localAbort.abort();
        this.#publishEvent({ type: "interaction.cancelled", requestId: request.requestId, reason: "timeout" });
        this.#publishMetadata();
        rejectPromise(new Error("interaction_timeout"));
      }, timeoutMs);

      const settleRemote = (response: InteractionResponse): boolean => {
        if (settled) return false;
        if (response.kind === "cancel") {
          settled = true;
          cleanup();
          localAbort.abort();
          this.#publishEvent({ type: "interaction.resolved", requestId: request.requestId, source: "remote" });
          this.#publishMetadata();
          rejectPromise(new Error("interaction_cancelled"));
          return true;
        }
        const decoded = decodeRemote(response);
        if (!decoded.ok) return false;
        settled = true;
        cleanup();
        localAbort.abort();
        this.#publishEvent({ type: "interaction.resolved", requestId: request.requestId, source: "remote" });
        this.#publishMetadata();
        resolvePromise(decoded.value);
        return true;
      };

      const settleTurnEnd = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        localAbort.abort();
        this.#publishEvent({ type: "interaction.cancelled", requestId: request.requestId, reason: "cancelled" });
        rejectPromise(new Error("turn_cancelled"));
      };

      const settleClose = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        localAbort.abort();
        this.#publishEvent({ type: "interaction.cancelled", requestId: request.requestId, reason: "disconnected" });
        rejectPromise(new Error("bridge_closed"));
      };

      this.#pendingRaces.set(request.requestId, {
        turnId: turn.id,
        request,
        localAbort,
        timer,
        settleRemote,
        settleTurnEnd,
        settleClose,
      });
      this.#publishEvent({ type: "interaction.requested", request });
      this.#publishMetadata();

      if (runLocal) {
        void runLocal(localAbort.signal)
          .then((localValue) => {
            if (settled || localAbort.signal.aborted) return;
            settled = true;
            cleanup();
            this.#publishEvent({ type: "interaction.resolved", requestId: request.requestId, source: "local" });
            this.#publishMetadata();
            if (localValue === undefined) {
              rejectPromise(new Error("interaction_cancelled"));
            } else {
              resolvePromise(localValue);
            }
          })
          .catch((err) => {
            if (settled || localAbort.signal.aborted) return;
            settled = true;
            cleanup();
            this.#publishEvent({ type: "interaction.resolved", requestId: request.requestId, source: "local" });
            this.#publishMetadata();
            rejectPromise(err instanceof Error ? err : new Error(String(err)));
          });
      }
    });
  }

  #appendAssistantChunk(
    turn: BridgeTurnState,
    type: "text" | "thinking",
    delta: string,
  ): void {
    for (const part of segmentText(turn.assistant, type, delta)) {
      if (part.start) {
        if (turn.assistant) {
          const entry = this.#commitEntry(turn.assistant, turn);
          turn.persistedMessages.push({ messageId: turn.assistant.messageId, entryId: entry.entryId });
          this.#source.discardLiveMessage(turn.assistant.messageId);
          this.#publishEvent({ type: "message.finished", message: turn.assistant });
        }
        turn.assistant = {
          messageId: randomUUID(),
          role: "assistant",
          content: part.content,
          timestamp: Date.now(),
        };
        this.#publishEvent({ type: "message.started", message: { ...turn.assistant, content: [] } });
      } else if (turn.assistant) {
        turn.assistant.content = part.content;
      }
      if (turn.assistant) {
        this.#publishEvent({
          type: "message.delta",
          messageId: turn.assistant.messageId,
          contentType: type,
          contentIndex: turn.assistant.content.length - 1,
          delta: part.delta,
        });
        this.#source.upsertMessage({ message: turn.assistant, finished: false, contentComplete: false });
      }
    }
  }

  #toolLocator(wireId: string, part: ToolContentLocator["part"]): ToolContentLocator {
    const hostId = this.#descriptor?.hostId ?? "local";
    return {
      projectionVersion: 1,
      tool: {
        agent: { hostId, agentKind: this.kind, sessionId: this.sessionId },
        toolCallId: wireId,
      },
      part,
    };
  }

  #startTool(
    turn: BridgeTurnState,
    toolCallId: string,
    toolName: string,
    args?: Record<string, unknown>,
  ): void {
    if (!turn.tools.has(toolCallId) && turn.tools.size >= MAX_BRIDGE_TOOLS_PER_TURN) {
      return;
    }
    if (turn.assistant) {
      const entry = this.#commitEntry(turn.assistant, turn);
      turn.persistedMessages.push({ messageId: turn.assistant.messageId, entryId: entry.entryId });
      this.#source.discardLiveMessage(turn.assistant.messageId);
      this.#publishEvent({ type: "message.finished", message: turn.assistant });
      delete turn.assistant;
    }
    const hostId = this.#descriptor?.hostId ?? "local";
    const wireId = `ext-tool:${createHash("sha256")
      .update(`${this.runtimeId}:${turn.id}:${toolCallId}`)
      .digest("hex")
      .slice(0, 32)}`;
    const contents: NonNullable<ToolSummary["contents"]> = [];
    if (args && Object.keys(args).length > 0 && this.#toolCapture) {
      this.#toolCapture.replace(
        this.#toolLocator(wireId, "arguments"),
        "json",
        JSON.stringify(args, null, 2),
        true,
      );
      contents.push({
        part: "arguments",
        format: "json",
        availability: "readable",
        readCapability: "whole-source",
      });
    }
    const summary = createToolSummary({
      tool: { agent: { hostId, agentKind: this.kind, sessionId: this.sessionId }, toolCallId: wireId },
      toolName: toolName.slice(0, 160),
      phase: "running",
      turnId: turn.id,
      order: turn.tools.size,
      contents,
    });
    turn.tools.set(toolCallId, summary);
    const startMsg: ChatMessage = {
      messageId: wireId,
      role: "tool",
      timestamp: Date.now(),
      content: [],
      toolSummary: summary,
    };
    this.#publishEvent({ type: "message.started", message: startMsg });
    this.#source.upsertMessage({
      message: startMsg,
      finished: false,
      contentComplete: false,
    });
  }

  #finishTool(
    turn: BridgeTurnState,
    toolCallId: string,
    toolName: string,
    outputText: string | undefined,
    isError: boolean,
  ): void {
    const prev = turn.tools.get(toolCallId);
    if (!prev && turn.tools.size >= MAX_BRIDGE_TOOLS_PER_TURN) {
      return;
    }
    const hostId = this.#descriptor?.hostId ?? "local";
    const wireId =
      prev?.tool.toolCallId ??
      `ext-tool:${createHash("sha256")
        .update(`${this.runtimeId}:${turn.id}:${toolCallId}`)
        .digest("hex")
        .slice(0, 32)}`;
    const contents: NonNullable<ToolSummary["contents"]> = [...(prev?.contents ?? [])];
    if (outputText && this.#toolCapture) {
      this.#toolCapture.replace(this.#toolLocator(wireId, "output"), "text", outputText, true);
      if (!contents.some((c) => c.part === "output")) {
        contents.push({
          part: "output",
          format: "text",
          availability: "readable",
          readCapability: "whole-source",
        });
      }
    }
    const conciseOutput = outputText ? outputText.replace(/\s+/gu, " ").trim().slice(0, 200) : undefined;
    const summary = createToolSummary({
      tool: { agent: { hostId, agentKind: this.kind, sessionId: this.sessionId }, toolCallId: wireId },
      toolName: (toolName || prev?.toolName || "tool").slice(0, 160),
      phase: "finished",
      isError,
      turnId: prev?.turnId ?? turn.id,
      order: prev?.order ?? turn.tools.size,
      contents,
      ...(conciseOutput ? (isError ? { errorSummary: conciseOutput } : { resultSummary: conciseOutput }) : {}),
    });
    turn.tools.set(toolCallId, summary);
    const msg: ChatMessage = {
      messageId: wireId,
      role: "tool",
      timestamp: Date.now(),
      content: [],
      toolSummary: summary,
    };
    if (!prev) {
      this.#publishEvent({ type: "message.started", message: msg });
    }
    const entry = this.#commitEntry(msg, turn);
    turn.persistedMessages.push({ messageId: wireId, entryId: entry.entryId });
    this.#source.discardLiveMessage(wireId);
    this.#publishEvent({ type: "message.finished", message: msg });
  }

  #finishTurn(
    turn: BridgeTurnState,
    outcome: "completed" | "failed" | "cancelled",
  ): void {
    turn.completed = true;
    for (const race of [...this.#pendingRaces.values()]) {
      if (race.turnId === turn.id) {
        race.settleTurnEnd();
      }
    }
    if (turn.assistant) {
      const entry = this.#commitEntry(turn.assistant, turn);
      turn.persistedMessages.push({ messageId: turn.assistant.messageId, entryId: entry.entryId });
      this.#source.discardLiveMessage(turn.assistant.messageId);
      this.#publishEvent({ type: "message.finished", message: turn.assistant });
      delete turn.assistant;
    }
    if (this.#activeTurn === turn) {
      this.#activeTurn = null;
    }
    const endedAt = Date.now();
    const finishedEv: RuntimeEvent = {
      type: "turn.finished",
      turnId: turn.id,
      startedAt: turn.startedAt,
      durationMs: Math.max(0, endedAt - turn.startedAt),
      outcome,
      persistedMessages: turn.persistedMessages,
    };
    this.#source.transaction(() => {
      this.#source.observe(finishedEv);
      for (const summary of turn.tools.values()) {
        this.#source.discardLiveMessage(summary.tool.toolCallId);
      }
      this.#source.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null, turn.persistedMessages);
    });
    this.#source.flushPending();
    this.#publishEvent(finishedEv);
    this.#publishMetadata();
  }

  #commitEntry(message: ChatMessage, turn?: BridgeTurnState): RemoteSessionEntry {
    const size = estimateBridgeMessageBytes(message);
    const parentId = this.#entries.at(-1)?.entryId ?? null;
    const entry: RemoteSessionEntry = {
      entryId: `entry:${message.messageId}`,
      parentId,
      type: "message",
      timestamp: new Date(message.timestamp).toISOString(),
      data: { message },
    };
    BRIDGE_ENTRY_BYTES.set(entry, size);
    this.#entries.push(entry);
    this.#entryBytes += size;
    const maxEntries = Math.max(2, this.#options.maxSessionEntries ?? MAX_BRIDGE_SESSION_ENTRIES);
    const maxBytes = Math.max(4_096, this.#options.maxSessionEntryBytes ?? MAX_BRIDGE_SESSION_ENTRY_BYTES);
    let trimmed = false;
    while (
      this.#entries.length > 1 &&
      (this.#entries.length > maxEntries || this.#entryBytes > maxBytes)
    ) {
      const evicted = this.#entries.shift()!;
      this.#entryBytes = Math.max(0, this.#entryBytes - (BRIDGE_ENTRY_BYTES.get(evicted) ?? 0));
      trimmed = true;
    }
    if (trimmed && this.#entries[0] && this.#entries[0].parentId !== null) {
      const headSize = BRIDGE_ENTRY_BYTES.get(this.#entries[0]) ?? 0;
      const rerooted: RemoteSessionEntry = { ...this.#entries[0], parentId: null };
      BRIDGE_ENTRY_BYTES.set(rerooted, headSize);
      this.#entries[0] = rerooted;
    }
    this.#source.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null, turn?.persistedMessages);
    return entry;
  }

  #publishMetadata(): void {
    const meta = this.metadata();
    this.#publishEvent({ type: "runtime.metadata", metadata: meta });
    this.#publishEvent({ type: "runtime.status", status: meta.status });
  }

  #publishCapabilities(): void {
    const viewOnly = Boolean(this.#options.viewOnlyClose);
    const commands: RuntimeSlashCommand[] = [
      {
        name: viewOnly ? RUNTIME_VIEW_CLOSE_CAPABILITY : RUNTIME_CLOSE_CAPABILITY,
        description: viewOnly ? "退出手机视图" : "关闭会话",
        source: "builtin",
        closeGeneration: this.#closeGeneration,
      },
    ];
    this.#publishEvent({ type: "runtime.capabilities", capabilities: { commands } });
  }

  #publishCommandResult(
    commandId: string,
    ok: boolean,
    status: RuntimeCommandStatus,
    error?: string,
  ): void {
    this.#publishEvent({
      type: "command.result",
      commandId,
      ok,
      status,
      ...(error ? { error } : {}),
    });
  }

  #publishEvent(event: RuntimeEvent): void {
    if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) return;
    this.#socket.send(JSON.stringify({
      type: "runtime.event",
      protocolVersion: PROTOCOL_VERSION,
      runtimeId: this.runtimeId,
      sequence: ++this.#sequence,
      event,
    }));
  }
}

function safeHostname(): string {
  try {
    return hostname().trim() || "local";
  } catch {
    return "local";
  }
}

function contentItemBytes(item: ChatMessage["content"][number]): number {
  if (item.type === "text" || item.type === "thinking") {
    return encoder.encode(item.text).byteLength;
  }
  return 256;
}

function* segmentText(
  current: ChatMessage | undefined,
  type: "text" | "thinking",
  delta: string,
): Generator<{ start: boolean; delta: string; content: ChatMessage["content"] }> {
  const last = current?.content.at(-1);
  let prefix = last?.type === type ? last.text : "";
  const prior =
    last?.type === type
      ? current!.content.slice(0, -1)
      : current?.content
        ? [...current.content]
        : [];
  let priorBytes = prior.reduce((sum, item) => sum + contentItemBytes(item), 0);
  let remaining = delta;
  while (remaining.length > 0) {
    const room = SEGMENT_BUDGET_BYTES - (priorBytes + encoder.encode(prefix).byteLength);
    if (room > 0) {
      const count = encoder.encodeInto(remaining, segmentScratch.subarray(0, room)).read;
      if (count > 0) {
        const piece = remaining.slice(0, count);
        const start = !current || (prefix === "" && prior.length === 0);
        const nextText = prefix + piece;
        yield { start, delta: piece, content: [...prior, { type, text: nextText }] };
        remaining = remaining.slice(count);
        current = {
          messageId: current?.messageId ?? "",
          role: "assistant",
          timestamp: 0,
          content: [...prior, { type, text: nextText }],
        };
        prefix = nextText;
        continue;
      }
    }
    const minUnits = (remaining.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
    const count = encoder.encodeInto(remaining, segmentScratch).read || minUnits;
    const piece = remaining.slice(0, count);
    yield { start: true, delta: piece, content: [{ type, text: piece }] };
    remaining = remaining.slice(count);
    current = { messageId: "", role: "assistant", timestamp: 0, content: [{ type, text: piece }] };
    prefix = piece;
    prior.length = 0;
    priorBytes = 0;
  }
}
