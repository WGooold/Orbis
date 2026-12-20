import type { BotDispatchItem, ChatMessage, RuntimeEvent } from "@orbis/protocol";
import { eventKey } from "./bot-background-events.js";
import { extractDoingActivitySummary } from "./bot-dispatch-guidance.js";

const SILENCE_MS = 5 * 60_000;
export const WORKER_WAIT_HINT = "可能在等待电脑端操作";

/** One ephemeral deadline per active worker. Never store message contents, arguments or output. */
export class WorkerProgress {
  readonly #seen = new Map<string, string>();
  readonly #activeTools = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #running = true;
  #visible = false;
  #doing: string | null = null;

  constructor(
    readonly item: BotDispatchItem,
    readonly sessionId: string | null,
    readonly round: number,
    readonly turnId: string | undefined,
    private readonly blocked: () => boolean,
    private readonly stillRunning: () => boolean,
    private readonly changed: () => void,
  ) {}

  get visible() { return this.#visible; }
  get doing(): string | null { return !this.#visible && this.#running ? this.#doing : null; }

  #setDoing(next: string | null) {
    this.#doing = next;
  }

  #show(value: boolean) {
    if (this.#visible === value) return;
    this.#visible = value;
    this.changed();
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#running = false;
    this.#doing = null;
    this.#activeTools.clear();
  }

  // Repeating a running status, empty queue or heartbeat never moves the deadline.
  sync(running = this.#running) {
    this.#running = running;
    if (!running || this.blocked()) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#doing = null;
      this.#activeTools.clear();
      this.#show(false);
      return;
    }
    if (this.#timer || this.#visible) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#running && !this.blocked() && this.stillRunning()) this.#show(true);
    }, SILENCE_MS);
    this.#timer.unref?.();
  }

  #progress() {
    if (this.#timer) {
      this.#timer.refresh();
      return;
    }
    this.#show(false);
    this.sync();
  }

  // Compare content, not transport sequence, elapsed time or snapshot timestamps.
  #observe(key: string, fingerprint: string) {
    if (this.#seen.get(key) === fingerprint) return;
    this.#seen.set(key, fingerprint);
    if (this.#seen.size > 1024) this.#seen.delete(this.#seen.keys().next().value!);
    this.#progress();
  }

  #message(message: ChatMessage) {
    if (message.role !== "assistant" && message.role !== "tool") return;
    const content = message.content.filter(part => !("text" in part) || part.text.trim()).map(part =>
      part.type === "tool_call" ? [part.type, part.toolCallId, part.summary?.phase] : part);
    if (content.length) this.#observe(`m:${message.messageId}`, eventKey(content));
  }

  observe(event: RuntimeEvent) {
    switch (event.type) {
      case "message.delta":
        if (event.delta.trim()) this.#progress();
        break;
      case "message.started":
      case "message.finished":
        if (event.queueId) this.sync();
        this.#message(event.message);
        break;
      case "tool.started":
        this.#activeTools.add(event.toolCallId);
        this.#observe(`t:${event.toolCallId}`, "started");
        {
          const label = extractDoingActivitySummary(event);
          if (label) this.#setDoing(label);
        }
        break;
      case "tool.finished":
        this.#activeTools.delete(event.toolCallId);
        this.#observe(`t:${event.toolCallId}`, "finished");
        if (this.#activeTools.size === 0) this.#setDoing(null);
        break;
      case "tool.updated":
        if (event.partialResult != null && event.partialResult !== "") {
          this.#observe(`u:${event.toolCallId}`, eventKey(event.partialResult));
        }
        break;
      case "tool.activity": {
        const { tool, phase, turnId, resultSummary } = event.summary;
        if (turnId && this.turnId && turnId !== this.turnId) break;
        if (phase === "started" || phase === "running") {
          this.#activeTools.add(tool.toolCallId);
          const label = extractDoingActivitySummary(event);
          if (label) this.#setDoing(label);
        } else {
          this.#activeTools.delete(tool.toolCallId);
          if (this.#activeTools.size === 0) this.#setDoing(null);
        }
        this.#observe(`t:${tool.toolCallId}`, phase === "running" ? "updated" : phase);
        if (resultSummary) this.#observe(`u:${tool.toolCallId}`, eventKey(resultSummary));
        break;
      }
      case "session.patch": {
        const { turn, messages, tools } = event.live;
        if (!event.source.ready || (this.sessionId && event.sessionId !== this.sessionId) || (turn && this.turnId && turn.turnId !== this.turnId)) break;
        for (const { message } of messages) this.#message(message);
        for (const entry of event.display?.entries ?? []) {
          if (entry.kind === "message" && entry.message) this.#message(entry.message);
        }
        for (const tool of tools) {
          if (tool.state === "started" || tool.state === "updated") this.#activeTools.add(tool.toolCallId);
          else this.#activeTools.delete(tool.toolCallId);
          this.#observe(`t:${tool.toolCallId}`, tool.state);
          if (tool.state === "updated" && tool.detail != null) this.#observe(`u:${tool.toolCallId}`, eventKey(tool.detail));
        }
        const liveLabel = extractDoingActivitySummary(event);
        if (liveLabel) this.#setDoing(liveLabel);
        else if (this.#activeTools.size === 0 || (tools.length > 0 && tools.every(t => t.state !== "started" && t.state !== "updated"))) this.#setDoing(null);
        break;
      }
      case "runtime.status":
      case "runtime.metadata":
      case "interaction.requested":
      case "interaction.snapshot":
      case "interaction.resolved":
      case "interaction.cancelled":
      case "message.queued":
      case "delivery.snapshot":
      case "execution.activity":
      case "execution.tasks":
        this.sync();
        break;
    }
  }
}
