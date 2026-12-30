import type { PromptSuggestion } from "@orbis/protocol";
import type { CodexReadOptions } from "./codex-daemon.js";

export const COMPOSER_PREDICTION_PROMPT =
  "Predict the user's most likely next short message to continue this task. " +
  "Reply with only the predicted user message in the same language as the user, " +
  "one concise sentence or command without surrounding quotes or markdown fences, " +
  "or reply with exactly NO_PREDICTION if no clear follow-up exists.";

export const MAX_PROMPT_SUGGESTION_CHARS = 240;
const SAMPLE_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_MS = 5_000;

export type CodexSampleRequester = {
  request(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    options?: CodexReadOptions,
  ): Promise<unknown>;
};

export type CodexComposerPredictionsOptions = {
  server: CodexSampleRequester;
  canSampleTurn: (threadId: string, turnId: string) => boolean;
  onSuggestion: (threadId: string, suggestion: PromptSuggestion) => void;
  log?: (message: string) => void;
};

type InFlightSample = {
  readonly turnId: string;
  requestId: string | number | undefined;
  cancelled: boolean;
};

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) return trimmed;
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline < 0) return trimmed;
  return trimmed.slice(firstNewline + 1, -3).trim();
}

function unwrapSurroundingQuotes(text: string): string {
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    const inner = text.slice(1, -1).trim();
    if (!inner.includes('"')) return inner;
  }
  return text;
}

export function parsePromptSuggestionText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const unfenced = stripCodeFence(raw);
  if (!unfenced) return null;

  let candidate = unfenced;
  if (unfenced.startsWith("{") && unfenced.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(unfenced);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (Object.hasOwn(record, "suggestion")) {
          if (record.suggestion === null || record.suggestion === undefined) return null;
          if (typeof record.suggestion !== "string") return null;
          candidate = record.suggestion;
        }
      }
    } catch {
      // Fall back to plain-text sanitization when braces are literal prompt content.
    }
  }

  const collapsed = unwrapSurroundingQuotes(candidate.replace(/\s+/gu, " ").trim());
  if (!collapsed) return null;
  if (/^NO_PREDICTION[.!]*$/iu.test(collapsed)) return null;
  if (collapsed.length > MAX_PROMPT_SUGGESTION_CHARS) return null;
  return collapsed;
}

function isUnsupportedSampleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("-32601") ||
    /method not found/iu.test(message) ||
    /unknown variant [`'"]?thread\/sample/iu.test(message) ||
    /thread\/sample.*not implemented/iu.test(message)
  );
}

/**
 * ADR-0154: Interest-gated, single-shot Codex Composer Predictions coordinator.
 *
 * Calls `thread/sample` with `threadSource: "composer_predictions"` only when at least one
 * connected `composer.predictions.v1` viewer is actively observing the thread, or once on first
 * focus for an unread completed turn. Cancels in-flight samples via `thread/sample/cancel` as soon
 * as a new turn starts, the user submits a message, viewer interest drops, or the thread closes.
 */
export class CodexComposerPredictions {
  readonly #options: CodexComposerPredictionsOptions;
  readonly #interestedThreads = new Set<string>();
  readonly #unreadCompletedTurn = new Map<string, string>();
  readonly #sampledTurn = new Map<string, string>();
  readonly #inFlight = new Map<string, InFlightSample>();
  #unsupported = false;
  #stopped = false;

  constructor(options: CodexComposerPredictionsOptions) {
    this.#options = options;
  }

  isInterested(threadId: string): boolean {
    return this.#interestedThreads.has(threadId);
  }

  resetServerSupport(): void {
    this.#stopped = false;
    this.#unsupported = false;
  }

  reset(): void {
    for (const active of this.#inFlight.values()) {
      active.cancelled = true;
    }
    this.#inFlight.clear();
    this.#unreadCompletedTurn.clear();
    this.#sampledTurn.clear();
  }

  setInterest(threadId: string, interested: boolean): void {
    if (this.#stopped) return;
    if (!interested) {
      this.#interestedThreads.delete(threadId);
      this.cancelInFlight(threadId);
      return;
    }
    this.#interestedThreads.add(threadId);
    const pendingTurnId = this.#unreadCompletedTurn.get(threadId);
    if (pendingTurnId === undefined) return;
    this.#unreadCompletedTurn.delete(threadId);
    this.#maybeSample(threadId, pendingTurnId);
  }

  syncInterests(interestedThreadIds: ReadonlySet<string>): void {
    if (this.#stopped) return;
    for (const existing of [...this.#interestedThreads]) {
      if (!interestedThreadIds.has(existing)) {
        this.setInterest(existing, false);
      }
    }
    for (const threadId of interestedThreadIds) {
      if (!this.#interestedThreads.has(threadId)) {
        this.setInterest(threadId, true);
      }
    }
  }

  handleTurnStartedOrUserActivity(threadId: string): void {
    this.#unreadCompletedTurn.delete(threadId);
    this.cancelInFlight(threadId);
  }

  handleTurnCompleted(threadId: string, turnId: string): void {
    if (this.#stopped || this.#unsupported || !turnId) return;
    this.cancelInFlight(threadId);
    if (!this.#interestedThreads.has(threadId)) {
      if (this.#sampledTurn.get(threadId) !== turnId) {
        this.#unreadCompletedTurn.set(threadId, turnId);
      }
      return;
    }
    this.#unreadCompletedTurn.delete(threadId);
    this.#maybeSample(threadId, turnId);
  }

  forgetThread(threadId: string): void {
    this.#interestedThreads.delete(threadId);
    this.#unreadCompletedTurn.delete(threadId);
    this.#sampledTurn.delete(threadId);
    this.cancelInFlight(threadId);
  }

  cancelInFlight(threadId: string): void {
    const active = this.#inFlight.get(threadId);
    if (!active) return;
    this.#inFlight.delete(threadId);
    active.cancelled = true;
    if (active.requestId !== undefined && !this.#stopped) {
      void this.#options.server
        .request("thread/sample/cancel", { requestId: active.requestId }, CANCEL_TIMEOUT_MS)
        .catch(() => undefined);
    }
  }

  stop(): void {
    this.#stopped = true;
    for (const threadId of [...this.#inFlight.keys()]) {
      const active = this.#inFlight.get(threadId);
      if (active) active.cancelled = true;
    }
    this.#inFlight.clear();
    this.#interestedThreads.clear();
    this.#unreadCompletedTurn.clear();
    this.#sampledTurn.clear();
  }

  #maybeSample(threadId: string, turnId: string): void {
    if (this.#stopped || this.#unsupported) return;
    if (this.#sampledTurn.get(threadId) === turnId) return;
    if (!this.#options.canSampleTurn(threadId, turnId)) return;

    this.#sampledTurn.set(threadId, turnId);
    const attempt: InFlightSample = {
      turnId,
      requestId: undefined,
      cancelled: false,
    };
    this.#inFlight.set(threadId, attempt);

    void this.#options.server
      .request(
        "thread/sample",
        {
          threadId,
          expectedTurnId: turnId,
          prompt: COMPOSER_PREDICTION_PROMPT,
          stream: false,
          effort: "low",
          threadSource: "composer_predictions",
          turnTrigger: "composer_predictions",
          responsesapiClientMetadata: {
            generation_trigger: "composer_prediction",
          },
          disableMcp: true,
          interruptOnCancel: true,
        },
        SAMPLE_TIMEOUT_MS,
        {
          onRequestId: (id) => {
            attempt.requestId = id;
          },
        },
      )
      .then(
        (rawResult) => {
          if (this.#inFlight.get(threadId) === attempt) {
            this.#inFlight.delete(threadId);
          }
          if (this.#stopped || attempt.cancelled) return;
          if (!this.#interestedThreads.has(threadId)) return;
          if (!this.#options.canSampleTurn(threadId, turnId)) return;
          if (rawResult === null || typeof rawResult !== "object") return;
          const record = rawResult as Record<string, unknown>;
          if (typeof record.sourceTurnId === "string" && record.sourceTurnId !== turnId) return;
          const text = parsePromptSuggestionText(record.text);
          if (!text) return;
          this.#options.onSuggestion(threadId, { turnId, text });
        },
        (error: unknown) => {
          if (this.#inFlight.get(threadId) === attempt) {
            this.#inFlight.delete(threadId);
          }
          if (attempt.cancelled || this.#stopped) return;
          if (isUnsupportedSampleError(error)) {
            this.#unsupported = true;
            this.#unreadCompletedTurn.clear();
            this.#options.log?.("当前 codex app-server 不支持 thread/sample，已静默停用输入提示预测");
          }
        },
      );
  }
}
