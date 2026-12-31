/**
 * ADR-0131 EXT-AGENT-04: Public In-Process Loopback Bridge (`ExtAgentBridge`) for
 * single-process interactive TUI / Desktop third-party agents.
 */
import { randomUUID } from "node:crypto";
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
  makeExtAgentKind,
  orbisEnvironment,
  type ChatMessage,
  type ExtAgentKind,
  type InteractionRequest,
  type InteractionResponse,
  type LoopbackDescriptor,
  type QuestionnaireAnswer,
  type QuestionnaireQuestion,
  type RuntimeCommand,
  type RuntimeCommandStatus,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type ToolSummary,
} from "@orbis/protocol";
import { ExtSessionJournal, formatExtPublicId, type ExtTurnProjection } from "./ext-session-journal.js";
import { ToolContentCapture } from "./tool-content-capture.js";
import { ToolContentReadError, createProcessToolContentStore, type ToolContentStore } from "./tool-content-store.js";

const MAX_BRIDGE_PENDING_RACES = 16;
const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 2_000;

function safeTerminateSocket(ws: WebSocket | undefined): void {
  if (!ws) return;
  try {
    ws.terminate();
  } catch {
    /* Socket teardown. */
  }
}

async function closeWebSocketGracefully(ws: WebSocket | undefined, reason: string, timeoutMs: number): Promise<void> {
  if (!ws || ws.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((res) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res();
    };
    const timer = setTimeout(() => {
      safeTerminateSocket(ws);
      finish();
    }, timeoutMs);
    timer.unref?.();
    ws.once("close", finish);
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, reason);
      else if (ws.readyState === WebSocket.CONNECTING) safeTerminateSocket(ws);
    } catch {
      safeTerminateSocket(ws);
    }
    if (ws.readyState === WebSocket.CLOSED) finish();
  });
}

function resolveLoopbackDescriptorPath(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const envFile = process.env.ORBIS_LOOPBACK_FILE?.trim();
  if (envFile) return envFile;
  const envDir = process.env.ORBIS_HOST_STATE_DIR?.trim() || orbisEnvironment(process.env, "STATE_DIR")?.trim();
  if (envDir) return join(envDir, LOOPBACK_DESCRIPTOR_FILE);
  const home = homedir();
  const current = join(home, ".orbis");
  const legacy = join(home, ".pi-remote");
  return join(!existsSync(current) && existsSync(legacy) ? legacy : current, LOOPBACK_DESCRIPTOR_FILE);
}

function safeHostname(): string {
  try {
    return hostname().trim() || "local";
  } catch {
    return "local";
  }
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
  readonly viewOnlyClose?: boolean;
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
  questionnaire(options: { title: string; questions: QuestionnaireQuestion[]; timeoutMs?: number }): Promise<QuestionnaireAnswer[]>;
  complete(outcome?: "completed" | "failed" | "cancelled"): void;
}

type BridgeTurnState = ExtTurnProjection & {
  completed: boolean;
  assistant?: ChatMessage | undefined;
  persistedMessages: Array<{ messageId: string; entryId: string }>;
  tools: Map<string, ToolSummary>;
};

type PendingRace = {
  readonly turnId: string;
  readonly request: InteractionRequest;
  readonly timer: NodeJS.Timeout;
  readonly settleRemote: (response: InteractionResponse) => boolean;
  readonly abort: (reason: "cancelled" | "disconnected", errCode: string) => void;
};

export class ExtAgentBridge {
  readonly kind: ExtAgentKind;
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly #closeGeneration = randomUUID();
  readonly #options: ExtAgentBridgeOptions;
  readonly #journal: ExtSessionJournal;
  readonly #pendingRaces = new Map<string, PendingRace>();
  readonly #pendingPromptAcks = new Map<string, (turn: BridgeTurnState) => void>();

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
    const rawId = (options.sessionId ?? process.env.ORBIS_SESSION_ID ?? randomUUID()).trim();
    const tail = rawId.startsWith(`${this.kind}:`) ? rawId.slice(this.kind.length + 1).trim() : rawId;
    if (!tail) throw new Error(`Invalid empty sessionId for ${this.kind}`);
    const { publicId } = formatExtPublicId(this.kind, tail);
    this.runtimeId = publicId;
    this.sessionId = publicId;
    this.#sessionName = options.sessionName;
    this.#journal = new ExtSessionJournal({
      publicId,
      kind: this.kind,
      emitLive: (ev) => this.#publishEvent(ev),
      coalesceMs: 25,
      ...(options.maxSessionEntries !== undefined ? { maxEntries: options.maxSessionEntries } : {}),
      ...(options.maxSessionEntryBytes !== undefined ? { maxBytes: options.maxSessionEntryBytes } : {}),
    });
  }

  get connected(): boolean { return this.#socket?.readyState === WebSocket.OPEN; }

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
      const raw = await readFile(resolveLoopbackDescriptorPath(this.#options.descriptorPath), "utf8");
      const descriptor = LoopbackDescriptorSchema.parse(JSON.parse(raw.replace(/^\uFEFF/u, "")));
      this.#descriptor = descriptor;
      if (!this.#toolStore) {
        this.#tempDir = await mkdtemp(join(tmpdir(), `orbis-ext-${this.#options.slug}-`));
        this.#toolStore = await createProcessToolContentStore(this.#tempDir, "bridge");
        this.#toolCapture = new ToolContentCapture(this.#toolStore);
      }
      if (this.#closing) throw new Error("Loopback 连接已关闭");

      const ws = new WebSocket(`${descriptor.url}${LOOPBACK_PATH}`, {
        headers: { "x-orbis-client-pid": String(process.pid) },
      });
      this.#connectingSocket = ws;

      await new Promise<void>((resolveReady, rejectReady) => {
        let settled = false;
        const failHandshake = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rejectReady(err);
        };
        const timer = setTimeout(() => {
          safeTerminateSocket(ws);
          failHandshake(new Error("Loopback 握手超时"));
        }, 10_000);
        timer.unref?.();

        ws.once("open", () => {
          if (this.#closing) {
            safeTerminateSocket(ws);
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
            safeTerminateSocket(ws);
            failHandshake(new Error(typeof msg.message === "string" ? msg.message : "Loopback 认证被拒绝"));
            return;
          }
          if (msg.type === "runtime.ready") {
            if (this.#closing) {
              safeTerminateSocket(ws);
              failHandshake(new Error("Loopback 连接已关闭"));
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
          if (msg.type === "runtime.command" && typeof msg.commandId === "string" && msg.command && typeof msg.command === "object") {
            void this.#handleCommand(msg.commandId, msg.command as RuntimeCommand).catch((err) => {
              this.#publishEvent({ type: "runtime.error", message: err instanceof Error ? err.message : String(err), recoverable: true });
            });
          }
        });

        ws.on("error", (err) => failHandshake(err));
        ws.once("close", (code, reason) => {
          if (this.#connectingSocket === ws) this.#connectingSocket = undefined;
          if (this.#socket === ws) {
            this.#socket = undefined;
            this.#journal.setOffline();
          }
          failHandshake(new Error(`Loopback 已关闭 (${code} ${reason.toString()})`));
          if (!this.#closing && this.#everConnected && this.#options.reconnect !== false && code !== 1008) {
            this.#scheduleReconnect();
          }
        });
      });
    } catch (err) {
      this.#connectingSocket = undefined;
      if (!this.#everConnected && !this.#socket) await this.#disposeToolStore();
      throw err;
    }
  }

  #announceFullState(): void {
    this.#journal.announceOnline();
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
    this.#reconnectDelayMs = Math.min(this.#options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS, Math.max(50, waitMs * 2));
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closing || this.connected) return;
      void this.connect().catch(() => {
        if (!this.#closing && this.#options.reconnect !== false) this.#scheduleReconnect();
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
    for (const race of [...this.#pendingRaces.values()]) race.abort("disconnected", "bridge_closed");
    this.#pendingRaces.clear();
    safeTerminateSocket(this.#connectingSocket);
    this.#connectingSocket = undefined;
    const ws = this.#socket;
    this.#socket = undefined;
    if (ws) this.#journal.setOffline();
    try {
      await closeWebSocketGracefully(ws, "agent exit", 1_500);
      await this.#connectingPromise?.catch(() => {});
    } finally {
      await this.#disposeToolStore();
    }
  }

  metadata(): RuntimeMetadata {
    const status: RuntimeMetadata["status"] = this.#pendingRaces.size > 0
      ? "waiting_local_interaction"
      : this.#activeTurn !== null ? "running" : "idle";
    return {
      runtimeId: this.runtimeId,
      sessionId: this.sessionId,
      name: this.#options.title,
      ...(this.#sessionName ? { sessionName: this.#sessionName } : {}),
      cwd: this.#options.cwd,
      hostname: safeHostname(),
      status,
      sessionLeafId: this.#journal.leafId,
      steerSupported: true,
    };
  }

  setSessionTitle(title: string): void {
    this.#sessionName = title.slice(0, 256);
    this.#publishMetadata();
  }

  #interactionBase(timeoutMs: number) {
    return {
      runtimeId: this.runtimeId,
      requestId: randomUUID(),
      extensionId: `orbis.${this.kind}.bridge`,
      expiresAt: Date.now() + timeoutMs,
    };
  }

  beginTurn(input: { text: string; clientMessageId?: string }): ExtBridgeTurnHandle {
    if (this.#activeTurn && !this.#activeTurn.completed) this.#finishTurn(this.#activeTurn, "completed");
    const now = Date.now();
    const turnId = randomUUID();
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
    this.#journal.upsertUserMessage(turnState, undefined, input.text, input.clientMessageId, true);
    this.#activeTurn = turnState;
    this.#journal.emitTurnStarted(turnId, now);
    this.#publishMetadata();

    const hostId = () => this.#descriptor?.hostId ?? "local";
    return {
      turnId,
      appendThinking: (delta) => {
        if (!turnState.completed && delta) this.#journal.appendAssistantDelta(turnState, "thinking", delta, true);
      },
      appendText: (delta) => {
        if (!turnState.completed && delta) this.#journal.appendAssistantDelta(turnState, "text", delta, true);
      },
      startTool: (toolCallId, toolName, args) => {
        if (turnState.completed) return;
        const argsJson = args && Object.keys(args).length > 0 ? JSON.stringify(args, null, 2) : undefined;
        this.#journal.upsertToolCall(turnState, {
          hostId: hostId(),
          rawToolCallId: toolCallId,
          toolName,
          phase: "running",
          ...(argsJson ? { argsJson } : {}),
          ...(this.#toolCapture ? { toolCapture: this.#toolCapture } : {}),
        });
      },
      finishTool: (toolCallId, toolName, outputText, isError = false) => {
        if (turnState.completed) return;
        this.#journal.upsertToolCall(turnState, {
          hostId: hostId(),
          rawToolCallId: toolCallId,
          toolName,
          phase: "finished",
          isError,
          ...(outputText ? { outputText } : {}),
          ...(this.#toolCapture ? { toolCapture: this.#toolCapture } : {}),
        });
      },
      confirm: (opts) => {
        const timeoutMs = opts.timeoutMs ?? 120_000;
        const req: Extract<InteractionRequest, { kind: "confirm" }> = {
          ...this.#interactionBase(timeoutMs),
          kind: "confirm",
          title: opts.title,
          ...(opts.description ? { description: opts.description } : {}),
        };
        const ui = this.#options.localUi?.confirm;
        return this.#openRace<boolean>(
          turnState,
          req,
          timeoutMs,
          (r) => (r.kind === "confirm" ? { ok: true, value: r.value } : { ok: false }),
          ui ? (sig) => ui.call(this.#options.localUi, req, sig) : undefined,
        );
      },
      select: (opts) => {
        const timeoutMs = opts.timeoutMs ?? 120_000;
        const allowed = new Set(opts.options.map((o) => o.value));
        const req: Extract<InteractionRequest, { kind: "select" }> = {
          ...this.#interactionBase(timeoutMs),
          kind: "select",
          title: opts.title,
          options: opts.options,
        };
        const ui = this.#options.localUi?.select;
        return this.#openRace<string>(
          turnState,
          req,
          timeoutMs,
          (r) => (r.kind === "select" && allowed.has(r.value) ? { ok: true, value: r.value } : { ok: false }),
          ui ? (sig) => ui.call(this.#options.localUi, req, sig) : undefined,
        );
      },
      questionnaire: (opts) => {
        const timeoutMs = opts.timeoutMs ?? 120_000;
        const req: Extract<InteractionRequest, { kind: "questionnaire" }> = {
          ...this.#interactionBase(timeoutMs),
          kind: "questionnaire",
          title: opts.title,
          questions: opts.questions,
        };
        const ui = this.#options.localUi?.questionnaire;
        return this.#openRace<QuestionnaireAnswer[]>(
          turnState,
          req,
          timeoutMs,
          (r) => (r.kind === "questionnaire" ? { ok: true, value: r.answers } : { ok: false }),
          ui ? (sig) => ui.call(this.#options.localUi, req, sig) : undefined,
        );
      },
      complete: (outcome = "completed") => {
        if (!turnState.completed) this.#finishTurn(turnState, outcome);
      },
    };
  }

  async #handleCommand(commandId: string, command: RuntimeCommand): Promise<void> {
    switch (command.type) {
      case "session.sync": {
        this.#publishEvent(this.#journal.selectSync(command));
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
          this.#publishCommandResult(commandId, false, "not_cancelable", !this.#options.onRemoteStop ? "stop_unsupported" : undefined);
          return;
        }
        try {
          await this.#options.onRemoteStop();
          if (!targetTurn.completed) this.#finishTurn(targetTurn, "cancelled");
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
          this.#publishEvent(await this.#toolCapture.read(`loopback:${hostId}`, command));
        } catch (err) {
          const reason = err instanceof ToolContentReadError
            && (err.reason === "busy" || err.reason === "cancelled" || err.reason === "content_version_invalid")
            ? err.reason : "content_unavailable";
          this.#publishEvent({ type: "session.tool.read.failed", requestId: command.requestId, runtimeId: this.runtimeId, reason, gaps: [] });
        }
        return;
      }
      case "session.tool.content.cancel": {
        await this.#toolStore?.cancel(`loopback:${this.#descriptor?.hostId ?? "local"}`, command.readId);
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

  #openRace<T>(
    turn: BridgeTurnState,
    request: InteractionRequest,
    timeoutMs: number,
    decodeRemote: (resp: InteractionResponse) => { ok: true; value: T } | { ok: false },
    runLocal?: (signal: AbortSignal) => Promise<T | undefined>,
  ): Promise<T> {
    if (turn.completed) return Promise.reject(new Error("turn_completed"));
    if (this.#pendingRaces.size >= MAX_BRIDGE_PENDING_RACES) return Promise.reject(new Error("interaction_limit_exceeded"));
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
      const finishWith = (event: RuntimeEvent, settle: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        localAbort.abort();
        this.#publishEvent(event);
        this.#publishMetadata();
        settle();
      };
      const timer = setTimeout(() => {
        finishWith({ type: "interaction.cancelled", requestId: request.requestId, reason: "timeout" }, () => {
          rejectPromise(new Error("interaction_timeout"));
        });
      }, timeoutMs);

      const settleRemote = (response: InteractionResponse): boolean => {
        if (settled) return false;
        if (response.kind === "cancel") {
          finishWith({ type: "interaction.resolved", requestId: request.requestId, source: "remote" }, () => {
            rejectPromise(new Error("interaction_cancelled"));
          });
          return true;
        }
        const decoded = decodeRemote(response);
        if (!decoded.ok) return false;
        finishWith({ type: "interaction.resolved", requestId: request.requestId, source: "remote" }, () => {
          resolvePromise(decoded.value);
        });
        return true;
      };

      const abort = (reason: "cancelled" | "disconnected", errCode: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        localAbort.abort();
        this.#publishEvent({ type: "interaction.cancelled", requestId: request.requestId, reason });
        rejectPromise(new Error(errCode));
      };

      this.#pendingRaces.set(request.requestId, { turnId: turn.id, request, timer, settleRemote, abort });
      this.#publishEvent({ type: "interaction.requested", request });
      this.#publishMetadata();

      if (runLocal) {
        void runLocal(localAbort.signal)
          .then((localValue) => {
            if (settled || localAbort.signal.aborted) return;
            finishWith({ type: "interaction.resolved", requestId: request.requestId, source: "local" }, () => {
              if (localValue === undefined) rejectPromise(new Error("interaction_cancelled"));
              else resolvePromise(localValue);
            });
          })
          .catch((err) => {
            if (settled || localAbort.signal.aborted) return;
            finishWith({ type: "interaction.resolved", requestId: request.requestId, source: "local" }, () => {
              rejectPromise(err instanceof Error ? err : new Error(String(err)));
            });
          });
      }
    });
  }

  #finishTurn(turn: BridgeTurnState, outcome: "completed" | "failed" | "cancelled"): void {
    turn.completed = true;
    for (const race of [...this.#pendingRaces.values()]) {
      if (race.turnId === turn.id) race.abort("cancelled", "turn_cancelled");
    }
    if (this.#activeTurn === turn) this.#activeTurn = null;
    this.#journal.finishTurn(turn, outcome, true);
    this.#publishMetadata();
  }

  #publishMetadata(): void {
    const meta = this.metadata();
    this.#publishEvent({ type: "runtime.metadata", metadata: meta });
    this.#publishEvent({ type: "runtime.status", status: meta.status });
  }

  #publishCapabilities(): void {
    const viewOnly = Boolean(this.#options.viewOnlyClose);
    const commands: RuntimeSlashCommand[] = [{
      name: viewOnly ? RUNTIME_VIEW_CLOSE_CAPABILITY : RUNTIME_CLOSE_CAPABILITY,
      description: viewOnly ? "退出手机视图" : "关闭会话",
      source: "builtin",
      closeGeneration: this.#closeGeneration,
    }];
    this.#publishEvent({ type: "runtime.capabilities", capabilities: { commands } });
  }

  #publishCommandResult(commandId: string, ok: boolean, status: RuntimeCommandStatus, error?: string): void {
    this.#publishEvent({ type: "command.result", commandId, ok, status, ...(error ? { error } : {}) });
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
