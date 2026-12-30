import { describe, expect, it, vi } from "vitest";
import type { PromptSuggestion, RuntimeEvent } from "@orbis/protocol";
import type { CodexAppServer, CodexReadOptions } from "./codex-daemon.js";
import {
  CodexComposerPredictions,
  MAX_PROMPT_SUGGESTION_CHARS,
  parsePromptSuggestionText,
} from "./codex-composer-predictions.js";
import { CodexRuntime } from "./codex-runtime.js";

describe("parsePromptSuggestionText", () => {
  it("normalizes plain text, surrounding quotes, and JSON gateway envelopes", () => {
    expect(parsePromptSuggestionText("  帮我跑一下测试并提交  ")).toBe("帮我跑一下测试并提交");
    expect(parsePromptSuggestionText('"Run vitest on the host package"')).toBe(
      "Run vitest on the host package",
    );
    expect(parsePromptSuggestionText("Line 1\n  Line 2")).toBe("Line 1 Line 2");
    expect(parsePromptSuggestionText('{"suggestion":"检查边界用例"}')).toBe("检查边界用例");
    expect(parsePromptSuggestionText('```json\n{"suggestion":"Deploy to staging"}\n```')).toBe(
      "Deploy to staging",
    );
  });

  it("rejects NO_PREDICTION, null JSON suggestion, empty strings, and oversized paragraphs", () => {
    expect(parsePromptSuggestionText("NO_PREDICTION")).toBeNull();
    expect(parsePromptSuggestionText("no_prediction.")).toBeNull();
    expect(parsePromptSuggestionText('{"suggestion":null}')).toBeNull();
    expect(parsePromptSuggestionText('{"suggestion":"NO_PREDICTION"}')).toBeNull();
    expect(parsePromptSuggestionText("   ")).toBeNull();
    expect(parsePromptSuggestionText("a".repeat(MAX_PROMPT_SUGGESTION_CHARS + 1))).toBeNull();
  });
});

describe("CodexComposerPredictions", () => {
  it("samples only with active viewer interest or once on first focus of an unread turn", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const suggestions: Array<{ threadId: string; suggestion: PromptSuggestion }> = [];
    let nextId = 10;

    const predictions = new CodexComposerPredictions({
      server: {
        request: async (method, params, _timeoutMs, options) => {
          const id = ++nextId;
          options?.onRequestId?.(id);
          calls.push({ method, params });
          const turnId = (params as { expectedTurnId?: string })?.expectedTurnId ?? "turn-1";
          return {
            sourceTurnId: turnId,
            responseId: "resp-1",
            text: "补上单元测试",
          };
        },
      },
      canSampleTurn: () => true,
      onSuggestion: (threadId, suggestion) => {
        suggestions.push({ threadId, suggestion });
      },
    });

    // Background completion without viewer interest must NOT trigger thread/sample.
    predictions.handleTurnCompleted("thread-1", "turn-1");
    expect(calls).toHaveLength(0);

    // Focusing the session triggers a single-shot sample for the unread turn.
    predictions.setInterest("thread-1", true);
    await vi.waitFor(() => {
      expect(suggestions).toEqual([
        { threadId: "thread-1", suggestion: { turnId: "turn-1", text: "补上单元测试" } },
      ]);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("thread/sample");
    expect(calls[0]?.params).toMatchObject({
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      effort: "low",
      threadSource: "composer_predictions",
      turnTrigger: "composer_predictions",
      disableMcp: true,
      responsesapiClientMetadata: { generation_trigger: "composer_prediction" },
    });

    // Leaving and re-entering the same session must NOT re-sample turn-1.
    predictions.setInterest("thread-1", false);
    predictions.setInterest("thread-1", true);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
  });

  it("cancels in-flight thread/sample via thread/sample/cancel when a new turn starts", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    let resolveSample: ((value: unknown) => void) | undefined;
    const suggestions: PromptSuggestion[] = [];

    const predictions = new CodexComposerPredictions({
      server: {
        request: (method, params, _timeoutMs, options?: CodexReadOptions) => {
          calls.push({ method, params });
          if (method === "thread/sample") {
            options?.onRequestId?.(77);
            return new Promise((resolve) => {
              resolveSample = resolve;
            });
          }
          return Promise.resolve({});
        },
      },
      canSampleTurn: () => true,
      onSuggestion: (_threadId, suggestion) => {
        suggestions.push(suggestion);
      },
    });

    predictions.setInterest("thread-1", true);
    predictions.handleTurnCompleted("thread-1", "turn-1");
    expect(calls).toHaveLength(1);

    predictions.handleTurnStartedOrUserActivity("thread-1");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      method: "thread/sample/cancel",
      params: { requestId: 77 },
    });

    resolveSample?.({ sourceTurnId: "turn-1", responseId: "r-1", text: "迟到的预测" });
    await Promise.resolve();
    expect(suggestions).toHaveLength(0);
  });

  it("disables future sampling silently after a -32601 method-not-found error", async () => {
    let sampleAttempts = 0;
    const predictions = new CodexComposerPredictions({
      server: {
        request: async () => {
          sampleAttempts += 1;
          throw new Error("RPC error -32601: Method not found: thread/sample");
        },
      },
      canSampleTurn: () => true,
      onSuggestion: () => {},
    });

    predictions.setInterest("thread-1", true);
    predictions.handleTurnCompleted("thread-1", "turn-1");
    await vi.waitFor(() => {
      expect(sampleAttempts).toBe(1);
    });

    predictions.handleTurnCompleted("thread-1", "turn-2");
    await Promise.resolve();
    expect(sampleAttempts).toBe(1);
  });
});

describe("CodexRuntime composer predictions integration", () => {
  it("publishes promptSuggestion in runtime.metadata on turn completion and clears it on next turn", async () => {
    const events: RuntimeEvent[] = [];
    let onNotification: ((method: string, params: unknown) => void) | undefined;
    const sampleCalls: unknown[] = [];

    const server = {
      mode: "owned",
      get onNotification() {
        return onNotification;
      },
      set onNotification(fn: ((method: string, params: unknown) => void) | undefined) {
        onNotification = fn;
      },
      onServerRequest: undefined,
      onDiagnostic: undefined,
      onExit: undefined,
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
      request: vi.fn(async (method: string, params?: unknown, _timeoutMs?: number, options?: CodexReadOptions) => {
        options?.onRequestId?.(101);
        if (method === "model/list") return { data: [] };
        if (method === "thread/start") {
          return {
            thread: { id: "thr-1", cwd: "/repo" },
            model: "gpt-5.4",
            modelProvider: "openai",
          };
        }
        if (method === "thread/turns/list") return { data: [] };
        if (method === "turn/start") return { turn: { id: "turn-2" } };
        if (method === "thread/sample") {
          sampleCalls.push(params);
          return {
            sourceTurnId: "turn-1",
            responseId: "resp-1",
            text: "继续把 iOS 和 Android 端也补齐",
          };
        }
        return {};
      }),
    } as unknown as CodexAppServer;

    const runtime = new CodexRuntime({
      server,
      rolloutRoot: "/non-existent-rollout-root",
      onEvent: (event) => {
        events.push(event);
      },
    });
    runtime.markStarted();

    const handle = await runtime.openManagedSession({ cwd: "/repo" });
    runtime.setPredictionInterest(handle.nativeSessionId, true);

    onNotification?.("turn/started", {
      threadId: "thr-1",
      turn: { id: "turn-1", startedAt: 1_700_000_000 },
    });
    onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "turn-1", status: "completed", durationMs: 1200 },
    });

    await vi.waitFor(() => {
      expect(handle.metadata().promptSuggestion).toEqual({
        turnId: "turn-1",
        text: "继续把 iOS 和 Android 端也补齐",
      });
    });
    expect(sampleCalls).toHaveLength(1);

    // Starting the next turn must clear promptSuggestion immediately.
    onNotification?.("turn/started", {
      threadId: "thr-1",
      turn: { id: "turn-2", startedAt: 1_700_000_010 },
    });
    expect(handle.metadata().promptSuggestion).toBeUndefined();
    const lastMetadata = [...events]
      .reverse()
      .find((e): e is Extract<RuntimeEvent, { type: "runtime.metadata" }> => e.type === "runtime.metadata");
    expect(lastMetadata?.metadata.promptSuggestion).toBeUndefined();
  });
});
