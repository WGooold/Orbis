import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { estimateTokenCost, lookupModelPricing, normalizeModelId } from "./token-usage-pricing.js";
import { TokenUsageStore, decompressConcatenatedZstd } from "./token-usage.js";
import { DesktopCommandLanes, desktopCommandLane } from "./desktop-command-lanes.js";

const requireFromHere = createRequire(import.meta.url);

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "orbis-token-usage-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("token-usage-pricing", () => {
  it("normalizes provider prefixes, Bedrock wrappers, @effort, date suffixes, and thinking variants", () => {
    expect(normalizeModelId("anthropic/claude-sonnet-4.6")).toBe("claude-sonnet-4-6");
    expect(normalizeModelId("global.anthropic.claude-opus-4-8-v1:0")).toBe("claude-opus-4-8");
    expect(normalizeModelId("claude-sonnet-4-6[1m]")).toBe("claude-sonnet-4-6");
    expect(normalizeModelId("agent-loop")).toBe("unknown");
    expect(lookupModelPricing("claude-sonnet-4-6-20261201")?.id).toBe("claude-sonnet-4-6");
    expect(lookupModelPricing("gpt-6.1-sol")?.id).toBe("gpt-6.1-sol");
    expect(lookupModelPricing("claude-opus-5-5")?.id).toBe("claude-opus-5-5");
    expect(lookupModelPricing("claude-opus-4.6-thinking")?.id).toBe("claude-opus-4-6");
    expect(lookupModelPricing("kimi-k2-thinking")?.id).toBe("kimi-k2-thinking");
    expect(lookupModelPricing("gpt-5.2-codex@low")?.id).toBe("gpt-5.2-codex-low");
    expect(lookupModelPricing("gpt-6.1-sol@low")?.id).toBe("gpt-6.1-sol");
    expect(lookupModelPricing("openai/gpt-5.4-mini")?.id).toBe("gpt-5.4-mini");
    expect(lookupModelPricing("gemini-4-hydrogen-orchestrator")?.id).toBe("gemini-4-hydrogen");
    expect(lookupModelPricing("gemini-3.8-flash-high")?.id).toBe("gemini-3.8-flash");
    expect(lookupModelPricing("deepseek-flash")?.id).toBe("deepseek-flash");
  });

  it("calculates cost from pricing catalog and falls back to reported cost or unpriced", () => {
    const priced = estimateTokenCost("claude-sonnet-4-6", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 1_000_000,
    });
    expect(priced.priced).toBe(true);
    expect(priced.costUsd).toBeCloseTo(3 + 15 + 0.3 + 3.75, 6);

    const reported = estimateTokenCost(
      "custom-private-model",
      { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0 },
      0.42,
    );
    expect(reported.priced).toBe(true);
    expect(reported.costUsd).toBeCloseTo(0.42, 6);

    const unpriced = estimateTokenCost("custom-private-model", {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    expect(unpriced.priced).toBe(false);
    expect(unpriced.costUsd).toBe(0);
  });
});

describe("TokenUsageStore", () => {
  it("parses real on-disk layouts across all 7 supported Agent families", async () => {
    await withTempDir(async (root) => {
      const stateDir = join(root, "state");
      const claudeDir = join(root, "claude");
      const codexDir = join(root, "codex");
      const piDir = join(root, "pi");
      const dshDir = join(root, "dsh");
      const opencodeDbPath = join(root, "opencode", "opencode.db");
      const kimiDir = join(root, "kimi-code", "sessions");
      const agyCliDir = join(root, "gemini", "antigravity-cli");
      const agyIdeDir = join(root, "gemini", "antigravity");

      const now = Date.UTC(2026, 11, 5, 10, 30, 0);
      const t1 = now - 3600_000; // 1h ago
      const t2 = now - 1800_000; // 30m ago

      // 1. Claude Code: main session + depth-5 workflow subagent + nested 1h cache_creation
      const claudeProj = join(claudeDir, "proj-a");
      const claudeWorkflowDir = join(claudeProj, "c-sess-1", "subagents", "workflows", "wf_review");
      mkdirSync(claudeWorkflowDir, { recursive: true });
      writeFileSync(
        join(claudeProj, "session-1.jsonl"),
        [
          JSON.stringify({
            type: "assistant",
            sessionId: "c-sess-1",
            timestamp: new Date(t1).toISOString(),
            message: {
              id: "msg_claude_1",
              model: "claude-sonnet-4-6",
              stop_reason: null,
              usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
            },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: "c-sess-1",
            timestamp: new Date(t1 + 1000).toISOString(),
            message: {
              id: "msg_claude_1",
              model: "claude-sonnet-4-6",
              stop_reason: "end_turn",
              usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
            },
          }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(claudeWorkflowDir, "wf-subagent.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "c-sess-1",
          timestamp: new Date(t2).toISOString(),
          message: {
            id: "msg_claude_wf_1",
            model: "claude-haiku-4-5",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 200,
              output_tokens: 100,
              cache_read_input_tokens: 0,
              cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 50 },
            },
          },
        }) + "\n",
      );

      // 2. Codex: plain + compressed .jsonl.zst, thread_settings_applied, duplicate quota snapshot,
      //    cache_write_input_tokens, and remote compaction token_usage_record + zero-last token_count
      const codexSessDir = join(codexDir, "sessions", "2026", "12", "05");
      mkdirSync(codexSessDir, { recursive: true });
      const codexUuid1 = "00000000-0000-4000-8000-000000000001";
      const codexRollout1 = join(codexSessDir, `rollout-2026-12-05-${codexUuid1}.jsonl`);
      writeFileSync(
        codexRollout1,
        [
          JSON.stringify({ type: "session_meta", payload: { id: codexUuid1 } }),
          JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(t1).toISOString(),
            payload: {
              type: "token_count",
              rate_limits: { limit_id: "codex" },
              info: {
                total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
                last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
              },
            },
          }),
          // Duplicate quota snapshot under another limit_id must be ignored
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(t1 + 500).toISOString(),
            payload: {
              type: "token_count",
              rate_limits: { limit_id: "codex_secondary" },
              info: {
                total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
                last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
              },
            },
          }),
          // Model switched via thread_settings_applied
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(t2 - 5000).toISOString(),
            payload: {
              type: "thread_settings_applied",
              thread_settings: { model: "gpt-5.4-mini" },
            },
          }),
          // Remote compaction: standalone token_usage_record followed by zero-last token_count
          JSON.stringify({
            type: "token_usage_record",
            timestamp: new Date(t2).toISOString(),
            payload: {
              response_id: "resp_compact_1",
              usage: { input_tokens: 1200, cached_input_tokens: 1000, cache_write_input_tokens: 0, output_tokens: 200 },
            },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(t2 + 100).toISOString(),
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
                last_token_usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 },
              },
            },
          }),
        ].join("\n") + "\n",
      );

      const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
      let expectedCodexRequests = 2;
      if (typeof zstdCompress === "function") {
        const codexUuid2 = "00000000-0000-4000-8000-000000000002";
        const compressedPayload = zstdCompress(
          Buffer.from(
            [
              JSON.stringify({ type: "session_meta", payload: { id: codexUuid2 } }),
              JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex" } }),
              JSON.stringify({
                type: "event_msg",
                timestamp: new Date(t1).toISOString(),
                payload: {
                  type: "token_count",
                  info: {
                    total_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100 },
                    last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100 },
                  },
                },
              }),
            ].join("\n") + "\n",
            "utf8",
          ),
        );
        writeFileSync(join(codexSessDir, `rollout-2026-12-05-${codexUuid2}.jsonl.zst`), compressedPayload);
        expectedCodexRequests = 3;
      }

      // 3. Pi
      const piSessDir = join(piDir, "ws-1");
      mkdirSync(piSessDir, { recursive: true });
      writeFileSync(
        join(piSessDir, "pi-1.jsonl"),
        JSON.stringify({
          type: "message",
          id: "pi-entry-1",
          timestamp: t2,
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            usage: { input: 600, output: 400, cacheRead: 2000, cacheWrite: 100, cost: { total: 0.015 } },
          },
        }) + "\n",
      );

      // 4. DSH: plain jsonl + incremental multi-frame zstd
      const dshPlainDir = join(dshDir, "proj-a", "sess-plain");
      mkdirSync(dshPlainDir, { recursive: true });
      writeFileSync(
        join(dshPlainDir, "session.v4.jsonl"),
        JSON.stringify({
          type: "assistant/message",
          time: t1,
          data: {
            turn: 1,
            step: 1,
            message: { id: "dsh-m1", source: { model: "deepseek-flash" } },
            usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 1200, cacheWriteTokens: 0 },
          },
        }) + "\n",
      );

      const dshZstdDir = join(dshDir, "proj-a", "sess-zstd");
      const dshZstdPath = join(dshZstdDir, "session.v4.jsonl.zstd");
      let dshFrame1: Buffer | null = null;
      let expectedDshRequests = 1;
      if (typeof zstdCompress === "function") {
        mkdirSync(dshZstdDir, { recursive: true });
        const dshLine2 = JSON.stringify({
          type: "assistant/message",
          time: t2,
          data: {
            turn: 1,
            step: 2,
            message: { id: "dsh-m2", source: { model: "deepseek-chat" } },
            usage: { inputTokens: 500, outputTokens: 150, cacheReadTokens: 500, cacheWriteTokens: 0 },
          },
        });
        dshFrame1 = zstdCompress(Buffer.from(dshLine2 + "\n", "utf8"));
        const truncatedTail = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01]); // incomplete trailing frame
        const combined = Buffer.concat([dshFrame1, truncatedTail]);
        expect(decompressConcatenatedZstd(combined)).toContain("dsh-m2");
        writeFileSync(dshZstdPath, combined);
        expectedDshRequests = 2;
      }

      // 5. OpenCode SQLite DB: V1 + V2 (`session_message` without `data.role`), mixed dedup, and incomplete skip
      mkdirSync(join(root, "opencode"), { recursive: true });
      const { DatabaseSync } = requireFromHere("node:sqlite") as {
        DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void };
      };
      const ocDb = new DatabaseSync(opencodeDbPath);
      ocDb.exec(`
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
      `);
      // V1 row
      ocDb
        .prepare("INSERT INTO message (id, session_id, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?)")
        .run(
          "oc-msg-1",
          "oc-sess-1",
          JSON.stringify({
            role: "assistant",
            modelID: "gpt-5.4",
            cost: 0.01,
            time: { created: t1, completed: t1 + 1000 },
            tokens: { input: 900, output: 150, reasoning: 50, cache: { read: 1000, write: 0 } },
          }),
          t1,
          t1 + 1000,
        );
      // V2 row without `data.role` (role lives in `session_message.type` column)
      ocDb
        .prepare("INSERT INTO session_message (id, session_id, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "oc-v2-msg-2",
          "oc-sess-2",
          "assistant",
          JSON.stringify({
            model: { id: "claude-sonnet-4-6" },
            time: { created: t2, completed: t2 + 800 },
            tokens: { input: 400, output: 100, reasoning: 20, cache: { read: 500, write: 100 } },
          }),
          t2,
          t2 + 800,
        );
      // In-progress V2 message without `time.completed` must NOT be imported yet
      ocDb
        .prepare("INSERT INTO session_message (id, session_id, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "oc-v2-streaming",
          "oc-sess-2",
          "assistant",
          JSON.stringify({
            model: { id: "claude-sonnet-4-6" },
            time: { created: t2 + 900 },
            tokens: { input: 9999, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
          t2 + 900,
          t2 + 900,
        );
      ocDb.close();

      // 6. Kimi Code: real `<workspace>/<session>/agents/<agent>/wire.jsonl` layout + `agent-loop` model recovery
      const kimiMainDir = join(kimiDir, "wd_orbis", "session_real_1", "agents", "main");
      const kimiSubDir = join(kimiDir, "wd_orbis", "session_real_1", "agents", "agent-1");
      mkdirSync(kimiMainDir, { recursive: true });
      mkdirSync(kimiSubDir, { recursive: true });
      writeFileSync(
        join(kimiMainDir, "wire.jsonl"),
        [
          JSON.stringify({
            type: "context.append_loop_event",
            time: t1 - 2000,
            event: { type: "step.begin", uuid: "step-u1", turnId: "t1", step: 1 },
          }),
          JSON.stringify({
            type: "llm.request",
            kind: "loop",
            turnStep: "t1.1",
            time: t1 - 1500,
            model: "kimi-k2-turbo",
          }),
          JSON.stringify({
            type: "context.append_loop_event",
            time: t1 - 500,
            event: { type: "step.end", uuid: "step-u1", messageId: "kimi-m1" },
          }),
          JSON.stringify({
            type: "agent.message.appended",
            time: t1,
            message: {
              message: { role: "assistant" },
              meta: {
                messageId: "kimi-m1",
                model: { provider: "kimi", model: "agent-loop" },
                usage: { inputOther: 700, output: 300, inputCacheRead: 1000, inputCacheCreation: 0 },
              },
            },
          }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(kimiSubDir, "wire.jsonl"),
        JSON.stringify({
          type: "context.append_loop_event",
          time: t2,
          event: {
            type: "step.end",
            messageId: "kimi-sub-1",
            usage: { inputOther: 200, output: 100, inputCacheRead: 300, inputCacheCreation: 0 },
          },
        }) + "\n",
      );

      // 7. Antigravity: real `brain/<sessionId>/.system_generated/logs/transcript_full.jsonl`
      //    with `USER_INPUT` Model Selection, rewritten step_index, RUNNING skip, and `cache_write_tokens`
      const agyTranscriptDir = join(agyCliDir, "brain", "agy-sess-uuid-1", ".system_generated", "logs");
      mkdirSync(agyTranscriptDir, { recursive: true });
      writeFileSync(
        join(agyTranscriptDir, "transcript_full.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            content: "User changed setting `Model Selection` from None to Gemini 3.8 Flash (High).",
          }),
          // Step 1 written first while RUNNING, then rewritten as DONE
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "RUNNING",
            timestamp: t2 - 1000,
            input_tokens: 400,
            output_tokens: 20,
            cache_read_tokens: 600,
            cache_write_tokens: 50,
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            timestamp: t2,
            input_tokens: 400,
            output_tokens: 100,
            cache_read_tokens: 600,
            cache_write_tokens: 50,
          }),
          // Step 2 still RUNNING must not be imported
          JSON.stringify({
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "RUNNING",
            timestamp: t2 + 500,
            input_tokens: 999,
            output_tokens: 999,
          }),
        ].join("\n") + "\n",
      );
      // Duplicate session transcript in IDE root must be deduplicated by sessionId
      const agyIdeDupDir = join(agyIdeDir, "brain", "agy-sess-uuid-1", ".system_generated", "logs");
      mkdirSync(agyIdeDupDir, { recursive: true });
      writeFileSync(
        join(agyIdeDupDir, "transcript_full.jsonl"),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          timestamp: t2,
          input_tokens: 400,
          output_tokens: 100,
          cache_read_tokens: 600,
          cache_write_tokens: 50,
        }) + "\n",
      );

      const store = new TokenUsageStore(stateDir, {
        claudeDir,
        codexDir,
        piDir,
        dshDir,
        opencodeDbPath,
        kimiDir,
        agyDirs: [agyCliDir, agyIdeDir],
      });

      const snap = await store.readSnapshot({ range: "24h", sync: true, nowMs: now });
      expect(snap.availableAgents).toEqual(["agy", "claude", "codex", "dsh", "kimiCode", "opencode", "pi"]);
      expect(snap.trendGranularity).toBe("hour");
      expect(snap.heatmap.length).toBe(168);

      const byAgentMap = new Map(snap.byAgent.map((r) => [r.agentKind, r]));
      // Claude: main deduplicated (1000 in, 250 out, 4000 cr, 500 cc) + workflow subagent (200 in, 100 out, 200 cc)
      expect(byAgentMap.get("claude")?.requestCount).toBe(2);
      expect(byAgentMap.get("claude")?.outputTokens).toBe(350);
      expect(byAgentMap.get("claude")?.cacheCreationTokens).toBe(700);

      // Codex: req1 (fresh=400, cached=1500, write=100, out=300) + compact (fresh=200, cached=1000, out=200) + .zst (fresh=300, cached=200, out=100)
      expect(byAgentMap.get("codex")?.requestCount).toBe(expectedCodexRequests);
      expect(byAgentMap.get("codex")?.cacheCreationTokens).toBe(100);

      // OpenCode: V1 (out=200) + V2 (out=120) = 320; streaming message excluded
      expect(byAgentMap.get("opencode")?.requestCount).toBe(2);
      expect(byAgentMap.get("opencode")?.outputTokens).toBe(320);

      // Kimi Code: main model recovered as `kimi-k2-turbo` (not `agent-loop`)
      expect(byAgentMap.get("kimiCode")?.requestCount).toBe(2);
      const kimiModels = snap.byModel.filter((m) => m.agentKind === "kimiCode").map((m) => m.model);
      expect(kimiModels).toContain("kimi-k2-turbo");
      expect(kimiModels).not.toContain("agent-loop");

      // AGY: deduplicated to 1 DONE step, model normalized to `gemini-3.8-flash-high` and priced, cache_write_tokens=50
      expect(byAgentMap.get("agy")?.requestCount).toBe(1);
      expect(byAgentMap.get("agy")?.outputTokens).toBe(100);
      expect(byAgentMap.get("agy")?.cacheCreationTokens).toBe(50);
      expect(byAgentMap.get("agy")?.priced).toBe(true);
      const agyModelRow = snap.byModel.find((m) => m.agentKind === "agy");
      expect(agyModelRow?.model).toBe("gemini-3.8-flash-high");
      expect(agyModelRow?.priced).toBe(true);

      expect(byAgentMap.get("dsh")?.requestCount).toBe(expectedDshRequests);
      expect(byAgentMap.get("pi")?.requestCount).toBe(1);

      // Verify Codex compress -> archive round-trip never double-counts
      if (typeof zstdCompress === "function") {
        const archivedDir = join(codexDir, "archived_sessions");
        mkdirSync(archivedDir, { recursive: true });
        const rawRollout1 = Buffer.from(
          [
            JSON.stringify({ type: "session_meta", payload: { id: codexUuid1 } }),
            JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
            JSON.stringify({
              type: "event_msg",
              timestamp: new Date(t1).toISOString(),
              payload: {
                type: "token_count",
                rate_limits: { limit_id: "codex" },
                info: {
                  total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
                  last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 100, output_tokens: 300 },
                },
              },
            }),
          ].join("\n") + "\n",
          "utf8",
        );
        unlinkSync(codexRollout1);
        writeFileSync(join(archivedDir, `rollout-2026-12-05-${codexUuid1}.jsonl.zst`), zstdCompress(rawRollout1));

        // Append a second complete zstd frame to DSH replacing the earlier incomplete tail
        const dshFrame2 = zstdCompress(
          Buffer.from(
            JSON.stringify({
              type: "assistant/message",
              time: now - 30_000,
              data: {
                turn: 2,
                step: 1,
                message: { id: "dsh-m3", source: { model: "deepseek-chat" } },
                usage: { inputTokens: 300, outputTokens: 80, cacheReadTokens: 100, cacheWriteTokens: 0 },
              },
            }) + "\n",
            "utf8",
          ),
        );
        writeFileSync(dshZstdPath, Buffer.concat([dshFrame1!, dshFrame2]));

        const afterRoundTrip = await store.readSnapshot({ range: "24h", sync: true, nowMs: now });
        const afterMap = new Map(afterRoundTrip.byAgent.map((r) => [r.agentKind, r]));
        expect(afterMap.get("codex")?.requestCount).toBe(expectedCodexRequests);
        expect(afterMap.get("dsh")?.requestCount).toBe(3);
      }

      // Complete the previously streaming OpenCode V2 message and verify it is picked up on next sync
      const ocDb2 = new DatabaseSync(opencodeDbPath);
      ocDb2
        .prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?")
        .run(
          JSON.stringify({
            model: { id: "claude-sonnet-4-6" },
            time: { created: t2 + 900, completed: t2 + 1500 },
            tokens: { input: 300, output: 90, reasoning: 10, cache: { read: 0, write: 0 } },
          }),
          t2 + 1500,
          "oc-v2-streaming",
        );
      ocDb2.close();

      const ocAfterComplete = await store.readSnapshot({ range: "24h", agent: "opencode", sync: true, nowMs: now });
      expect(ocAfterComplete.summary.requestCount).toBe(3);
      expect(ocAfterComplete.summary.outputTokens).toBe(420);

      // Verify Claude multi-pass streaming -> finalized upgrade via appendFileSync
      appendFileSync(
        join(claudeProj, "session-1.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "c-sess-1",
          timestamp: new Date(now - 20_000).toISOString(),
          message: {
            id: "msg_claude_stream_upgrade",
            model: "claude-sonnet-4-6",
            stop_reason: null,
            usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }) + "\n",
      );
      await store.sync(false);
      appendFileSync(
        join(claudeProj, "session-1.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "c-sess-1",
          timestamp: new Date(now - 19_000).toISOString(),
          message: {
            id: "msg_claude_stream_upgrade",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
          },
        }) + "\n",
      );
      const claudeUpgraded = await store.readSnapshot({ range: "24h", agent: "claude", sync: true, nowMs: now });
      expect(claudeUpgraded.summary.requestCount).toBe(3);
      expect(claudeUpgraded.summary.cacheReadTokens).toBe(4100);

      store.close();
    });
  });

  it("preserves unique calendar dates across DST transitions and marks unpriced agents accurately", async () => {
    await withTempDir(async (root) => {
      const stateDir = join(root, "state");
      const piDir = join(root, "pi");
      mkdirSync(piDir, { recursive: true });

      // Right after US fall-back DST transition (Nov 4, 2026)
      const nowPostDst = new Date(2026, 10, 4, 14, 0, 0).getTime();
      writeFileSync(
        join(piDir, "unpriced.jsonl"),
        JSON.stringify({
          type: "message",
          id: "pi-unpriced-1",
          timestamp: nowPostDst - 3600_000,
          message: {
            role: "assistant",
            model: "local-custom-llm-v1",
            usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0 },
          },
        }) + "\n",
      );

      const store = new TokenUsageStore(stateDir, {
        claudeDir: join(root, "empty-claude"),
        codexDir: join(root, "empty-codex"),
        piDir,
        dshDir: join(root, "empty-dsh"),
        opencodeDbPath: join(root, "empty-oc.db"),
        kimiDir: join(root, "empty-kimi"),
        agyDirs: [join(root, "empty-agy")],
      });

      const snap14 = await store.readSnapshot({ range: "14d", sync: true, nowMs: nowPostDst });
      expect(snap14.trend).toHaveLength(14);
      const uniqueTrendDates = new Set(snap14.trend.map((p) => p.bucket));
      expect(uniqueTrendDates.size).toBe(14);

      const uniqueHeatDates = new Set(snap14.heatmap.map((c) => c.date));
      expect(snap14.heatmap).toHaveLength(168);
      expect(uniqueHeatDates.size).toBe(168);

      expect(snap14.byAgent).toHaveLength(1);
      expect(snap14.byAgent[0]?.priced).toBe(false);
      expect(snap14.byAgent[0]?.unpricedRequests).toBe(1);

      store.close();
    });
  });

  it("isolates usage.read and usage.sync in the dedicated usage DesktopCommandLane", async () => {
    expect(desktopCommandLane("usage.read")).toBe("usage");
    expect(desktopCommandLane("usage.sync")).toBe("usage");

    const lanes = new DesktopCommandLanes();
    const order: string[] = [];
    let releaseBackground!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBackground = resolve;
    });

    const bgTask = lanes.enqueue("detect", async () => {
      await bgGate;
      order.push("background:done");
    });
    const usageTask = lanes.enqueue("usage.read", async () => {
      order.push("usage:done");
    });

    await usageTask;
    expect(order).toEqual(["usage:done"]);
    releaseBackground();
    await bgTask;
    expect(order).toEqual(["usage:done", "background:done"]);
  });

  it("restores lastSyncedAt across DB reopen for zero-scan cached reads, enforces minSyncIntervalMs, and upgrades in-flight sync on force", async () => {
    await withTempDir(async (root) => {
      const stateDir = join(root, "state");
      const piDir = join(root, "pi");
      mkdirSync(piDir, { recursive: true });
      const now = Date.now();

      const makeRoots = () => ({
        claudeDir: join(root, "empty-claude"),
        codexDir: join(root, "empty-codex"),
        piDir,
        dshDir: join(root, "empty-dsh"),
        opencodeDbPath: join(root, "empty-oc.db"),
        kimiDir: join(root, "empty-kimi"),
        agyDirs: [join(root, "empty-agy")],
      });

      writeFileSync(
        join(piDir, "s1.jsonl"),
        JSON.stringify({
          type: "message",
          id: "m1",
          timestamp: now - 5_000,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
          },
        }) + "\n",
      );

      const store1 = new TokenUsageStore(stateDir, makeRoots());
      const first = await store1.readSnapshot({ range: "7d", sync: true, nowMs: now });
      expect(first.summary.requestCount).toBe(1);
      expect(first.filesScanned).toBe(1);
      const savedSyncTs = first.lastSyncedAt;
      expect(savedSyncTs).toBeGreaterThan(0);
      store1.close();

      // Add a second session file while store is closed
      writeFileSync(
        join(piDir, "s2.jsonl"),
        JSON.stringify({
          type: "message",
          id: "m2",
          timestamp: now - 2_000,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
          },
        }) + "\n",
      );

      // Reopen store: sync:false must return persisted SQLite cache immediately without scanning disk
      const store2 = new TokenUsageStore(stateDir, makeRoots());
      const cached = await store2.readSnapshot({ range: "7d", sync: false, nowMs: now });
      expect(cached.lastSyncedAt).toBe(savedSyncTs);
      expect(cached.filesScanned).toBe(0);
      expect(cached.summary.requestCount).toBe(1);

      // Cooldown window (60s) skips automatic page-switch scan
      const throttled = await store2.readSnapshot({ range: "7d", sync: true, minSyncIntervalMs: 60_000, nowMs: now });
      expect(throttled.summary.requestCount).toBe(1);
      expect(throttled.filesScanned).toBe(0);

      // Explicit incremental sync (force = false, no cooldown) scans ONLY the new file (s2.jsonl), skipping s1.jsonl
      const incremental = await store2.readSnapshot({ range: "7d", sync: true, nowMs: now });
      expect(incremental.filesScanned).toBe(1);
      expect(incremental.summary.requestCount).toBe(2);

      // Concurrent sync(false) + sync(true) chains the forced full rebuild (scanning both s1.jsonl and s2.jsonl)
      const pIncr = store2.sync(false);
      const pForce = store2.sync(true);
      const [resIncr, resForce] = await Promise.all([pIncr, pForce]);
      expect(resIncr.filesScanned).toBe(0);
      expect(resForce.filesScanned).toBe(2);

      store2.close();
    });
  });

  it("dynamically scans default Orbis Bot and runtime-created multi-project Bots (ADR-0107 / ADR-0111) under orbisBot", async () => {
    await withTempDir(async (root) => {
      const stateDir = join(root, "state");
      const emptyDir = join(root, "empty");
      const now = Date.UTC(2026, 11, 10, 10, 0, 0);

      // 1. Default Orbis Bot Foreman session (<stateDir>/bot/home/sessions)
      const defaultBotSessDir = join(stateDir, "bot", "home", "sessions", "--default-bot--");
      mkdirSync(defaultBotSessDir, { recursive: true });
      writeFileSync(
        join(defaultBotSessDir, "2026-12-10_bot-default.jsonl"),
        [
          JSON.stringify({ kind: "header", version: 4, id: "bot-default-1", createdAt: now - 300_000, cwd: defaultBotSessDir }),
          JSON.stringify({
            kind: "entry",
            lane: "main",
            id: "entry-1",
            type: "message",
            parentId: null,
            seq: 1,
            timestamp: now - 240_000,
            message: {
              role: "assistant",
              model: "gpt-6.1-sol",
              usage: { input: 2000, output: 400, cacheRead: 1000, cacheWrite: 0, cost: { total: 0.015 } },
            },
          }),
          // Pi-agent-core auxiliary record entry (must not double-count!)
          JSON.stringify({
            kind: "record",
            id: "rec-1",
            lane: "main",
            type: "usage",
            seq: 2,
            timestamp: now - 240_000,
            usage: { input: 2000, output: 400 },
          }),
        ].join("\n") + "\n",
      );

      const store = new TokenUsageStore(stateDir, {
        botStateDir: stateDir,
        claudeDir: emptyDir,
        codexDir: emptyDir,
        piDir: emptyDir,
        dshDir: emptyDir,
        opencodeDbPath: join(emptyDir, "none.db"),
        kimiDir: emptyDir,
        agyDirs: [emptyDir],
      });

      const snap1 = await store.readSnapshot({ range: "7d", sync: true, nowMs: now });
      expect(snap1.availableAgents).toEqual(["orbisBot"]);
      expect(snap1.summary.requestCount).toBe(1);
      expect(snap1.summary.inputTokens).toBe(2000);
      expect(snap1.summary.outputTokens).toBe(400);
      expect(snap1.summary.cacheReadTokens).toBe(1000);

      // 2. Dynamically create a new Project Bot (<stateDir>/bots/mall-suite/home/sessions) WITHOUT recreating TokenUsageStore
      const projectBotSessDir = join(stateDir, "bots", "mall-suite", "home", "sessions", "--mall-suite--");
      mkdirSync(projectBotSessDir, { recursive: true });
      writeFileSync(
        join(projectBotSessDir, "2026-12-10_bot-mall.jsonl"),
        [
          JSON.stringify({ kind: "header", version: 4, id: "bot-mall-1", createdAt: now - 120_000, cwd: projectBotSessDir }),
          JSON.stringify({
            kind: "entry",
            lane: "main",
            id: "entry-mall-1",
            type: "message",
            parentId: null,
            seq: 1,
            timestamp: now - 60_000,
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              usage: { input: 1500, output: 300, cacheRead: 500, cacheWrite: 200 },
            },
          }),
        ].join("\n") + "\n",
      );

      const snap2 = await store.readSnapshot({ range: "7d", sync: true, nowMs: now });
      expect(snap2.filesScanned).toBe(1);
      expect(snap2.summary.requestCount).toBe(2);
      expect(snap2.summary.inputTokens).toBe(3500);
      expect(snap2.summary.outputTokens).toBe(700);
      expect(snap2.summary.cacheReadTokens).toBe(1500);
      expect(snap2.summary.cacheCreationTokens).toBe(200);
      expect(snap2.byAgent).toHaveLength(1);
      expect(snap2.byAgent[0]?.agentKind).toBe("orbisBot");

      store.close();
    });
  });
});
