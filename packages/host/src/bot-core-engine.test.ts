import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BotCoreEngine } from "./bot-core-engine.js";
import { BotHistoryService, type BotHistorySessionRecord } from "./bot-history.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { createBotForemanTools, type BotForemanToolCallbacks } from "./bot-tools.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createStubToolCallbacks(overrides: Partial<BotForemanToolCallbacks> = {}): BotForemanToolCallbacks {
  const ok = async (extra: Record<string, unknown> = {}) => ({ ok: true, ...extra });
  return {
    listWorkspaces: vi.fn(async () => [{ repoPath: "/tmp/orbis", name: "orbis", branch: "main", dirtyCount: 1 }]),
    searchHistory: vi.fn(async () => []),
    readSession: vi.fn(async () => ({ session: null, messages: [], truncated: false })),
    lookAround: vi.fn(async () => ({ activeCount: 1 })),
    watchSession: vi.fn(async (a) => ok(a)),
    unwatchSession: vi.fn(async (a) => ok(a)),
    resumeSession: vi.fn(async (a) => ok(a)),
    dispatchWorker: vi.fn(async (a) => ok({ itemId: "item-1", ...a })),
    sendToWorker: vi.fn(async (a) => ok(a)),
    stopWorker: vi.fn(async (a) => ok(a)),
    cancelQueuedWorker: vi.fn(async (a) => ok(a)),
    cleanupWorktree: vi.fn(async (a) => ok(a)),
    listApprovals: vi.fn(async () => []),
    resolveApproval: vi.fn(async (a) => ok(a)),
    waitCondition: vi.fn(async (a) => ok({ waitId: "wait-1", ...a })),
    cancelWait: vi.fn(async (a) => ok(a)),
    memoryShow: vi.fn(async () => ({ soul: "", memory: "" })),
    memorySearch: vi.fn(async () => []),
    memoryUpdate: vi.fn(async (a) => ok(a)),
    memoryForget: vi.fn(async (a) => ok(a)),
    memoryDemote: vi.fn(async (a) => ok(a)),
    memoryRetire: vi.fn(async (a) => ok(a)),
    ...overrides,
  };
}

describe("ADR-0107 Phase 1 core modules (BotModelResolver, BotHistoryService, BotCoreEngine)", () => {
  it("gracefully degrades when no model credentials are available (0-Token mode)", async () => {
    const emptyModels = createModels();
    const resolver = new BotModelResolver({ modelsFactory: () => emptyModels });
    const resolved = await resolver.resolve();
    expect(resolved.ready).toBe(false);
    expect(resolved.model).toBeNull();
    expect(resolved.modelLabel).toBeNull();

    const tmp = await makeTempDir("orbis-bot-nomodel-");
    const engine = new BotCoreEngine({
      sessionsRoot: path.join(tmp, "sessions"),
      cwd: tmp,
      modelResolver: resolver,
      tools: createBotForemanTools(createStubToolCallbacks()),
      buildSystemPrompt: () => "You are Orbis Bot.",
    });

    const res = await engine.prompt("帮我看下电脑状态");
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe("error");
    expect(engine.getModelState().modelReady).toBe(false);
    await engine.close();
  });

  it("synthesizes two-phase 0-Token deskDigest and bounded cross-agent offline history", async () => {
    const tmp = await makeTempDir("orbis-bot-history-");
    const transcriptFile = path.join(tmp, "claude-session.jsonl");
    await fs.writeFile(
      transcriptFile,
      [
        JSON.stringify({ role: "user", content: "排查 Windows QML 阴影重绘问题", timestamp: 100 }),
        JSON.stringify({ role: "assistant", content: "阴影模糊半径收敛到 12px 内即可避免离屏重绘。", timestamp: 101 }),
      ].join("\n"),
      "utf8",
    );

    const sessions: BotHistorySessionRecord[] = [
      {
        sessionId: "claude-s1",
        runtimeId: "claude:rt-1",
        agentKind: "claude",
        cwd: "/Volumes/WD1TB/Orbis/orbis",
        repoPath: "/Volumes/WD1TB/Orbis/orbis",
        title: "排查阴影重绘",
        firstMessage: "排查 Windows QML 阴影重绘问题",
        modifiedAt: 200,
        online: true,
        status: "running",
        transcriptPath: transcriptFile,
      },
      {
        sessionId: "codex-s2",
        runtimeId: null,
        agentKind: "codex",
        cwd: "/Volumes/WD1TB/Orbis/worktrees/orbis-bot-v2",
        repoPath: "/Volumes/WD1TB/Orbis/orbis",
        title: "实现 host.bot.v2",
        firstMessage: "落地协议层",
        modifiedAt: 150,
        online: false,
        status: "idle",
      },
    ];

    const history = new BotHistoryService({ listSessions: () => sessions });
    const digest = await history.buildDeskDigest(new Set(["claude:rt-1"]), { refreshGit: false });
    expect(digest.externalSessions).toHaveLength(1);
    expect(digest.externalSessions[0]!.watched).toBe(true);
    expect(digest.recentWorkspaces).toHaveLength(1);
    expect(digest.recentWorkspaces[0]!.agents).toEqual(["claude", "codex"]);

    const found = await history.searchHistory({ query: "阴影", agentKind: "claude" });
    expect(found).toHaveLength(1);
    expect(found[0]!.sessionId).toBe("claude-s1");

    const read = await history.readSession("claude-s1", { maxMessages: 10, maxBytes: 4096 });
    expect(read.session?.sessionId).toBe("claude-s1");
    expect(read.messages).toHaveLength(2);
    expect(read.messages[1]!.text).toContain("12px");
  });

  it("runs in-process Pi Core AgentHarness end-to-end with faux provider & typed foreman tools", async () => {
    const tmp = await makeTempDir("orbis-bot-core-");
    const faux = fauxProvider({
      provider: "faux-orbis",
      models: [{ id: "faux-foreman-1", name: "Faux Foreman 1" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("dispatch_worker", {
          title: "修复底部安全区",
          repoPath: "/Volumes/WD1TB/Orbis/orbis",
          prompt: "修复 iOS 底部输入区安全边距",
          agentKind: "codex",
          attachments: ["/tmp/shot.png"],
        }),
      ]),
      fauxAssistantMessage([
        fauxText("已安排 Codex 在独立工作树修复底部安全区，进度会在顶部工作台实时更新。"),
      ]),
    ]);

    const callbacks = createStubToolCallbacks();
    const tools = createBotForemanTools(callbacks);
    // Security invariant: foreman has zero bash or raw code-edit tools.
    expect(tools.some((t) => t.name === "bash" || t.name === "edit" || t.name === "write")).toBe(false);

    const events: string[] = [];
    const engine = new BotCoreEngine({
      sessionsRoot: path.join(tmp, "sessions"),
      cwd: tmp,
      modelResolver: new BotModelResolver({ modelsFactory: () => models, preferredModelId: "faux-orbis/faux-foreman-1" }),
      tools,
      buildSystemPrompt: () => "你是 Orbis Bot 电脑总管，只用简短人话汇报结论。",
      onEvent: (ev) => events.push(ev.type),
    });

    const result = await engine.prompt("帮我把截图里的底部安全区修一下");
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("completed");
    expect(result.text).toContain("顶部工作台");
    expect(callbacks.dispatchWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "修复底部安全区",
        agentKind: "codex",
        attachments: ["/tmp/shot.png"],
      }),
    );
    expect(engine.getSessionId()).toBeTruthy();
    expect(engine.getModelState().modelReady).toBe(true);
    expect(engine.getModelState().modelLabel).toBe("Faux Foreman 1");
    expect(events).toContain("turn_start");
    expect(events).toContain("turn_end");

    await engine.close();
  });
});
