import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  it("normalizes provider prefixes, date suffixes, and effort qualifiers", () => {
    expect(normalizeModelId("anthropic/claude-sonnet-4.6")).toBe("claude-sonnet-4-6");
    expect(lookupModelPricing("claude-sonnet-4-6-20260217")?.id).toBe("claude-sonnet-4-6");
    expect(lookupModelPricing("gpt-5.3-codex-high")?.id).toBe("gpt-5.3-codex");
    expect(lookupModelPricing("openai/gpt-5.4-mini")?.id).toBe("gpt-5.4-mini");
    expect(lookupModelPricing("gemini-4-hydrogen-orchestrator")?.id).toBe("gemini-4-hydrogen");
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
  it("parses all 7 supported Agent log formats and computes unified metrics", async () => {
    await withTempDir(async (root) => {
      const stateDir = join(root, "state");
      const claudeDir = join(root, "claude");
      const codexDir = join(root, "codex");
      const piDir = join(root, "pi");
      const dshDir = join(root, "dsh");
      const opencodeDbPath = join(root, "opencode", "opencode.db");
      const kimiDir = join(root, "kimi");
      const agyDir = join(root, "agy");

      const now = Date.UTC(2026, 11, 5, 10, 30, 0);
      const t1 = now - 3600_000; // 1h ago
      const t2 = now - 1800_000; // 30m ago

      // 1. Claude Code (includes duplicate streaming entry for same message.id)
      const claudeProj = join(claudeDir, "proj-a");
      mkdirSync(claudeProj, { recursive: true });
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

      // 2. Codex (cumulative total_token_usage with cached_input subtracted from input_tokens)
      const codexSessDir = join(codexDir, "sessions", "2026", "12", "05");
      mkdirSync(codexSessDir, { recursive: true });
      writeFileSync(
        join(codexSessDir, "rollout-2026-12-05-00000000-0000-0000-0000-000000000001.jsonl"),
        [
          JSON.stringify({ type: "session_meta", payload: { id: "codex-s1" } }),
          JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(t1).toISOString(),
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300 },
                last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300 },
              },
            },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(t2).toISOString(),
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 3200, cached_input_tokens: 2500, output_tokens: 500 },
                last_token_usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 200 },
              },
            },
          }),
        ].join("\n") + "\n",
      );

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

      // 4. DSH (both plain jsonl and multi-frame zstd)
      const dshPlainDir = join(dshDir, "proj-a", "sess-plain");
      mkdirSync(dshPlainDir, { recursive: true });
      const dshLine1 = JSON.stringify({
        type: "assistant/message",
        time: t1,
        data: {
          turn: 1,
          step: 1,
          message: { id: "dsh-m1", source: { model: "deepseek-flash" } },
          usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 1200, cacheWriteTokens: 0 },
        },
      });
      writeFileSync(join(dshPlainDir, "session.v4.jsonl"), dshLine1 + "\n");

      const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
      let expectedDshRequests = 1;
      if (typeof zstdCompress === "function") {
        const dshZstdDir = join(dshDir, "proj-a", "sess-zstd");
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
        const frame1 = zstdCompress(Buffer.from(dshLine2 + "\n", "utf8"));
        const truncatedTail = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01]); // incomplete trailing frame
        const combined = Buffer.concat([frame1, truncatedTail]);
        expect(decompressConcatenatedZstd(combined)).toContain("dsh-m2");
        writeFileSync(join(dshZstdDir, "session.v4.jsonl.zstd"), combined);
        expectedDshRequests = 2;
      }

      // 5. OpenCode SQLite DB
      mkdirSync(join(root, "opencode"), { recursive: true });
      const { DatabaseSync } = requireFromHere("node:sqlite") as {
        DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void };
      };
      const ocDb = new DatabaseSync(opencodeDbPath);
      ocDb.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER)");
      ocDb
        .prepare("INSERT INTO message (id, session_id, data, time_created) VALUES (?, ?, ?, ?)")
        .run(
          "oc-msg-1",
          "oc-sess-1",
          JSON.stringify({
            role: "assistant",
            modelID: "gpt-5.4",
            cost: 0.01,
            time: { created: t2, completed: t2 + 1000 },
            tokens: { input: 900, output: 150, reasoning: 50, cache: { read: 1000, write: 0 } },
          }),
          t2,
        );
      ocDb.close();

      // 6. Kimi Code (main + subagent wire.jsonl)
      const kimiMainDir = join(kimiDir, "ws-1", "s-1", "main");
      const kimiSubDir = join(kimiDir, "ws-1", "s-1", "sub-1");
      mkdirSync(kimiMainDir, { recursive: true });
      mkdirSync(kimiSubDir, { recursive: true });
      writeFileSync(
        join(kimiMainDir, "wire.jsonl"),
        JSON.stringify({
          type: "agent.message.appended",
          time: t1,
          message: {
            message: { role: "assistant" },
            meta: {
              messageId: "kimi-m1",
              model: { model: "kimi-k2-thinking" },
              usage: { inputOther: 700, output: 300, inputCacheRead: 1000, inputCacheCreation: 0 },
            },
          },
        }) + "\n",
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

      // 7. Antigravity (AGY)
      mkdirSync(agyDir, { recursive: true });
      writeFileSync(
        join(agyDir, "agy-session-1.jsonl"),
        JSON.stringify({
          id: "agy-req-1",
          timestamp: t2,
          model: "gemini-4-hydrogen",
          usage: { input_tokens: 400, output_tokens: 100, cache_read_tokens: 600, cache_creation_tokens: 0 },
        }) + "\n",
      );

      const store = new TokenUsageStore(stateDir, {
        claudeDir,
        codexDir,
        piDir,
        dshDir,
        opencodeDbPath,
        kimiDir,
        agyDir,
      });

      const snap = await store.readSnapshot({ range: "24h", sync: true, nowMs: now });
      expect(snap.availableAgents).toEqual(["agy", "claude", "codex", "dsh", "kimiCode", "opencode", "pi"]);
      expect(snap.trendGranularity).toBe("hour");
      expect(snap.heatmap.length).toBe(168);

      const byAgentMap = new Map(snap.byAgent.map((r) => [r.agentKind, r]));
      // Claude deduplicated to 1 request with final output_tokens=250
      expect(byAgentMap.get("claude")?.requestCount).toBe(1);
      expect(byAgentMap.get("claude")?.outputTokens).toBe(250);
      expect(byAgentMap.get("claude")?.totalTokens).toBe(1000 + 250 + 4000 + 500);

      // Codex: req1 fresh=500,cached=1500,out=300; req2 delta raw=1200,cached=1000 => fresh=200,out=200
      expect(byAgentMap.get("codex")?.requestCount).toBe(2);
      expect(byAgentMap.get("codex")?.inputTokens).toBe(700);
      expect(byAgentMap.get("codex")?.cacheReadTokens).toBe(2500);
      expect(byAgentMap.get("codex")?.outputTokens).toBe(500);

      // OpenCode: output = output(150) + reasoning(50) = 200
      expect(byAgentMap.get("opencode")?.outputTokens).toBe(200);
      expect(byAgentMap.get("dsh")?.requestCount).toBe(expectedDshRequests);
      expect(byAgentMap.get("kimiCode")?.requestCount).toBe(2);
      expect(byAgentMap.get("pi")?.requestCount).toBe(1);
      expect(byAgentMap.get("agy")?.requestCount).toBe(1);

      // Second sync without file changes scans 0 files
      const secondSync = await store.sync(false);
      expect(secondSync.filesScanned).toBe(0);
      expect(secondSync.recordsImported).toBe(0);

      // Appending a new Claude line is picked up incrementally
      appendFileSync(
        join(claudeProj, "session-1.jsonl"),
        JSON.stringify({
          type: "assistant",
          sessionId: "c-sess-1",
          timestamp: new Date(now - 60_000).toISOString(),
          message: {
            id: "msg_claude_2",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: { input_tokens: 300, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }) + "\n",
      );

      const claudeOnly = await store.readSnapshot({ range: "24h", agent: "claude", sync: true, nowMs: now });
      expect(claudeOnly.summary.requestCount).toBe(2);
      expect(claudeOnly.byAgent).toHaveLength(1);
      expect(claudeOnly.byAgent[0]?.agentKind).toBe("claude");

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
});
