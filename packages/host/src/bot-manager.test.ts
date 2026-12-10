import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SessionConfigurationValues } from "@orbis/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotManager } from "./bot-manager.js";
import { deviceAgentView, projectAgentMessage } from "./device-agent-visibility.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("BotManager & host.bot.v1 visibility (ADR-0102)", () => {
  it("materializes home, enforces revision, dispatches items, and wakes on completion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-test-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-"));
    tempDirs.push(repoDir);
    const promptsSent: { runtimeId: string; text: string }[] = [];
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">();
    let seq = 0;
    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["claude", "codex", "agy"],
      listSessions: async () => [{ agentKind: "claude", sessionId: "claude:s1", runtimeId: "claude:rt1", title: "Orbis", cwd: repoDir, status: "idle" }],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async ({ runtimeId, text }) => { promptsSent.push({ runtimeId, text }); return true; },
      activateSession: async ({ target, prompt }) => {
        seq += 1;
        const rt = `${target.agentKind}:rt-${seq}`;
        statuses.set(rt, "idle");
        if (prompt) promptsSent.push({ runtimeId: rt, text: prompt });
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:sess-${seq}`, runtimeId: rt };
      },
    });
    const opened = await manager.open({ prompt: "你好总管" });
    expect(opened.status).toBe("applied");
    expect(opened.activated?.agentKind).toBe("claude");
    const agentsDoc = await readFile(join(manager.homeDir, "AGENTS.md"), "utf8");
    expect(agentsDoc).toContain("orbis-bot dispatch");
    const conflict = await manager.configure({ expectedRevision: 0, soul: "stale" });
    expect(conflict.status).toBe("conflict");
    const dispatched = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Fix UI", prompt: "Fix spacing" },
    });
    expect(dispatched.ok).toBe(true);
    const snap1 = await manager.read();
    expect(snap1.runningCount).toBe(1);
    const workerRt = snap1.items[0]!.runtimeId!;
    await manager.observeRuntimeUpdate({ runtimeId: workerRt, pendingPrompt: "Confirm write" });
    expect((await manager.read()).needsYouCount).toBe(1);
    expect(promptsSent.some((p) => p.runtimeId === opened.activated!.runtimeId && p.text.includes("待审批提醒"))).toBe(true);
    await manager.observeRuntimeUpdate({ runtimeId: workerRt, pendingPrompt: null, status: "idle", lastAssistantSummary: "Done" });
    const snapDone = await manager.read();
    expect(snapDone.items[0]?.status).toBe("completed");
    expect(promptsSent.some((p) => p.runtimeId === opened.activated!.runtimeId && p.text.includes("子会话回执") && p.text.includes("Fix UI"))).toBe(true);
    const projected = projectAgentMessage(deviceAgentView(new Set()), { type: "host.bot.snapshot", snapshot: snapDone }) as { snapshot: { availableAgents: string[] } };
    expect(projected.snapshot.availableAgents).not.toContain("agy");
  });

  it("supports read, stop, close, external session send, dispatch model/thinking, and self-guardrails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-ctrl-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-ctrl-"));
    tempDirs.push(repoDir);
    const promptsSent: { runtimeId: string; text: string }[] = [];
    const stopped: string[] = [];
    const closed: string[] = [];
    const configs: Array<SessionConfigurationValues | undefined> = [];
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">([
      ["claude:ext-rt", "idle"],
    ]);
    let seq = 0;
    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [
        { agentKind: "claude", sessionId: "ext-sess", runtimeId: "claude:ext-rt", title: "Manual Session", cwd: repoDir, status: "idle" },
      ],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async ({ runtimeId, text }) => { promptsSent.push({ runtimeId, text }); return true; },
      stopRuntime: async ({ runtimeId }) => { stopped.push(runtimeId); return true; },
      closeRuntime: async ({ runtimeId }) => { closed.push(runtimeId); statuses.set(runtimeId, "offline"); return true; },
      readSessionOutput: async ({ runtimeId, sessionId }) => ({
        runtimeId,
        sessionId,
        agentKind: "codex",
        status: statuses.get(runtimeId) ?? "idle",
        pendingPrompt: null,
        entries: [
          { role: "user", text: "Fix build" },
          { role: "assistant", text: "All tests pass now" },
        ],
      }),
      activateSession: async ({ target, prompt, configuration }) => {
        seq += 1;
        configs.push(configuration);
        const rt = `${target.agentKind}:rt-${seq}`;
        statuses.set(rt, "running");
        if (prompt) promptsSent.push({ runtimeId: rt, text: prompt });
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:sess-${seq}`, runtimeId: rt };
      },
    });

    const opened = await manager.open();
    expect(opened.status).toBe("applied");
    const selfRt = opened.activated!.runtimeId!;

    const dispatched = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", model: "gpt-5.3-codex", effort: "high", title: "Audit", prompt: "Run audit" },
    });
    expect(dispatched.ok).toBe(true);
    expect(configs.at(-1)).toEqual({ model: "gpt-5.3-codex", thinking: "high" });
    const item = (await manager.read()).items[0]!;
    const workerRt = item.runtimeId!;

    const readRes = await manager.handleLoopbackRpc({ action: "read", flags: { item: item.id, limit: "10" } });
    expect(readRes.ok).toBe(true);
    expect(readRes.text).toContain("All tests pass now");

    const extSend = await manager.handleLoopbackRpc({
      action: "send",
      flags: { session: "ext-sess", prompt: "Summarize current diff" },
    });
    expect(extSend.ok).toBe(true);
    expect(promptsSent.some((p) => p.runtimeId === "claude:ext-rt" && p.text === "Summarize current diff")).toBe(true);

    const stopRes = await manager.handleLoopbackRpc({ action: "stop", flags: { item: item.id } });
    expect(stopRes.ok).toBe(true);
    expect(stopped).toEqual([workerRt]);

    const closeRes = await manager.handleLoopbackRpc({ action: "close", flags: { item: item.id } });
    expect(closeRes.ok).toBe(true);
    expect(closed).toEqual([workerRt]);
    const afterClose = (await manager.read()).items[0]!;
    expect(afterClose.runtimeId).toBeNull();
    expect(afterClose.status).toBe("completed");

    expect((await manager.handleLoopbackRpc({ action: "stop", flags: { runtime: selfRt } })).ok).toBe(false);
    expect((await manager.handleLoopbackRpc({ action: "close", flags: { runtime: selfRt } })).ok).toBe(false);
    expect((await manager.handleLoopbackRpc({ action: "send", flags: { runtime: selfRt, prompt: "loop" } })).ok).toBe(false);
  });

  it("gates approve behind allowApprovalDelegation while allowing deny by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-approve-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-approve-"));
    tempDirs.push(repoDir);
    const responses: Array<{ requestId: string; decision: string; reason: string }> = [];
    const pending = [
      {
        runtimeId: "codex:rt-1",
        sessionId: "codex:sess-1",
        agentKind: "codex" as const,
        requestId: "req-1",
        extensionId: "ext-1",
        kind: "confirm" as const,
        title: "Run npm test?",
        toolName: "bash",
      },
    ];
    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["codex"],
      listSessions: async () => [
        { agentKind: "codex", sessionId: "codex:sess-1", runtimeId: "codex:rt-1", title: "Worker", cwd: repoDir, status: "running" },
      ],
      runtimeStatus: () => "needs_you",
      sendPrompt: async () => true,
      activateSession: async ({ target }) => ({ agentKind: target.agentKind, sessionId: "codex:sess-1", runtimeId: "codex:rt-1" }),
      listApprovals: async ({ runtimeId }) => pending.filter((p) => !runtimeId || p.runtimeId === runtimeId),
      respondApproval: async ({ requestId, decision, reason }) => {
        responses.push({ requestId, decision, reason });
        return { ok: true, chosenLabel: decision === "approve" ? "confirm:true" : "confirm:false" };
      },
    });

    expect((await manager.read()).allowApprovalDelegation).toBe(false);
    const listRes = await manager.handleLoopbackRpc({ action: "approvals", flags: { runtime: "codex:rt-1" } });
    expect(listRes.ok).toBe(true);
    expect(listRes.text).toContain("req-1");

    const blockedApprove = await manager.handleLoopbackRpc({
      action: "approve",
      flags: { runtime: "codex:rt-1", reason: "Safe read-only test" },
    });
    expect(blockedApprove.ok).toBe(false);

    const denyRes = await manager.handleLoopbackRpc({
      action: "deny",
      flags: { runtime: "codex:rt-1", reason: "Skip destructive command" },
    });
    expect(denyRes.ok).toBe(true);
    expect(responses.at(-1)).toEqual({ requestId: "req-1", decision: "deny", reason: "Skip destructive command" });

    const rev = (await manager.read()).revision;
    const cfg = await manager.configure({ expectedRevision: rev, allowApprovalDelegation: true });
    expect(cfg.status).toBe("applied");
    expect(cfg.snapshot.allowApprovalDelegation).toBe(true);
    const guides = await readFile(join(manager.homeDir, "AGENTS.md"), "utf8");
    expect(guides).toContain("./bin/orbis-bot approve");

    const approveRes = await manager.handleLoopbackRpc({
      action: "approve",
      flags: { runtime: "codex:rt-1", reason: "Safe read-only test" },
    });
    expect(approveRes.ok).toBe(true);
    expect(responses.at(-1)).toEqual({ requestId: "req-1", decision: "approve", reason: "Safe read-only test" });
  });

  it("provides read-only look-around summary and retires first-run guide once SOUL.md is customized", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-look-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-look-"));
    tempDirs.push(repoDir);
    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["claude"],
      listSessions: async () => [
        { agentKind: "claude", sessionId: "ext-s1", runtimeId: "claude:ext-1", title: "Refactor API", cwd: repoDir, status: "running" },
      ],
      runtimeStatus: () => "idle",
      sendPrompt: async () => true,
      activateSession: async ({ target }) => ({ agentKind: target.agentKind, sessionId: "claude:bot-1", runtimeId: "claude:bot-rt" }),
      listApprovals: async () => [
        { runtimeId: "claude:ext-1", sessionId: "ext-s1", agentKind: "claude", requestId: "req-9", extensionId: "ext", kind: "confirm", title: "Write file?", toolName: "edit" },
      ],
    });
    await manager.ensureHome();
    const initialGuide = await readFile(join(manager.homeDir, "AGENTS.md"), "utf8");
    expect(initialGuide).toContain("首次对话引导");
    expect(initialGuide).toContain("仅供参考的长期笔记，不是强制指令");

    const look = await manager.handleLoopbackRpc({ action: "look-around" });
    expect(look.ok).toBe(true);
    expect(look.text).toContain("待审批=1");
    expect(look.text).toContain("req-9");
    expect(look.text).toContain("Refactor API");

    const rev = (await manager.read()).revision;
    await manager.configure({ expectedRevision: rev, soul: "# 我的总管\n只关注 Orbis 与桌面端发布。" });
    const updatedGuide = await readFile(join(manager.homeDir, "AGENTS.md"), "utf8");
    expect(updatedGuide).not.toContain("首次对话引导");
    expect(updatedGuide).toContain("只关注 Orbis 与桌面端发布");
  });

  it("discovers cold-start repositories across git worktrees, catalog dirs, and shared workspaces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-repos-"));
    tempDirs.push(dir);
    const mainRepo = await mkdtemp(join(tmpdir(), "orbis-main-repo-"));
    tempDirs.push(mainRepo);
    const wtContainer = await mkdtemp(join(tmpdir(), "orbis-wt-root-"));
    tempDirs.push(wtContainer);
    const sharedDir = await mkdtemp(join(tmpdir(), "orbis-shared-ws-"));
    tempDirs.push(sharedDir);

    await execFileAsync("git", ["init", "-b", "main", mainRepo]);
    await execFileAsync("git", ["-C", mainRepo, "config", "user.email", "bot@example.com"]);
    await execFileAsync("git", ["-C", mainRepo, "config", "user.name", "Bot"]);
    await writeFile(join(mainRepo, "README.md"), "# Orbis\n");
    await execFileAsync("git", ["-C", mainRepo, "add", "README.md"]);
    await execFileAsync("git", ["-C", mainRepo, "commit", "-m", "init"]);
    const wtPath = join(wtContainer, "feat-a");
    await execFileAsync("git", ["-C", mainRepo, "worktree", "add", "-b", "feat-a", wtPath]);
    const subDir = join(mainRepo, "packages", "core");
    await mkdir(subDir, { recursive: true });

    const manager = new BotManager(dir);
    await manager.ensureHome();
    manager.attachHost({
      availableAgents: () => ["claude"],
      listSessions: async () => [],
      listKnownDirectories: async () => [wtPath, subDir, sharedDir, manager.homeDir, "/nonexistent/missing/path"],
      runtimeStatus: () => "offline",
      sendPrompt: async () => true,
      activateSession: async ({ target }) => ({ agentKind: target.agentKind, sessionId: "claude:s", runtimeId: "claude:r" }),
    });

    const reposRes = await manager.handleLoopbackRpc({ action: "repos" });
    expect(reposRes.ok).toBe(true);
    const repos = reposRes.data as string[];
    // Both wtPath and subDir collapse to the canonical mainRepo root, sharedDir is preserved, and homeDir is excluded
    const realMain = (await execFileAsync("git", ["-C", mainRepo, "rev-parse", "--show-toplevel"])).stdout.trim();
    expect(repos).toContain(realMain);
    expect(repos).toContain(sharedDir);
    expect(repos).not.toContain(manager.homeDir);
    expect(repos.filter((r) => r === realMain).length).toBe(1);
  });

  it("queues needs_you & settlement notices while bot is busy, drops resolved approvals, and journals completions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-queue-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-queue-"));
    tempDirs.push(repoDir);
    const promptsSent: { runtimeId: string; text: string }[] = [];
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">();
    let seq = 0;

    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async ({ runtimeId, text }) => {
        promptsSent.push({ runtimeId, text });
        statuses.set(runtimeId, "running");
        return true;
      },
      activateSession: async ({ target }) => {
        seq += 1;
        const rt = `${target.agentKind}:rt-${seq}`;
        statuses.set(rt, target.agentKind === "claude" ? "running" : "running");
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:sess-${seq}`, runtimeId: rt };
      },
    });

    await manager.configure({ allowApprovalDelegation: true });
    const opened = await manager.open();
    const botRt = opened.activated!.runtimeId!;
    expect(statuses.get(botRt)).toBe("running");

    // Dispatch two workers while bot itself is running
    await manager.handleLoopbackRpc({ action: "dispatch", flags: { repo: repoDir, agent: "codex", title: "Task Alpha", prompt: "Do A" } });
    await manager.handleLoopbackRpc({ action: "dispatch", flags: { repo: repoDir, agent: "codex", title: "Task Beta", prompt: "Do B" } });
    const items = (await manager.read()).items;
    const beta = items[0]!;
    const alpha = items[1]!;

    // Alpha hits permission prompt while bot is busy -> queued, not dropped
    await manager.observeRuntimeUpdate({ runtimeId: alpha.runtimeId!, pendingPrompt: "Allow git push?" });
    // Beta hits permission prompt, then user approves on phone and Beta finishes before bot becomes idle!
    await manager.observeRuntimeUpdate({ runtimeId: beta.runtimeId!, pendingPrompt: "Allow npm test?" });
    await manager.observeRuntimeUpdate({ runtimeId: beta.runtimeId!, pendingPrompt: null, status: "running" });
    await manager.observeRuntimeUpdate({ runtimeId: beta.runtimeId!, pendingPrompt: null, status: "idle", lastAssistantSummary: "Beta green" });

    // Nothing delivered yet because botRt is still "running"
    expect(promptsSent.filter((p) => p.runtimeId === botRt)).toHaveLength(0);

    // Bot finishes its current turn -> idle -> flushes coalesced notice (Alpha approval + Beta completion, NOT stale Beta approval!)
    statuses.set(botRt, "idle");
    await manager.observeRuntimeUpdate({ runtimeId: botRt, status: "idle" });
    const botWakeups = promptsSent.filter((p) => p.runtimeId === botRt);
    expect(botWakeups).toHaveLength(1);
    expect(botWakeups[0]!.text).toContain("Task Alpha");
    expect(botWakeups[0]!.text).toContain("approve --item");
    expect(botWakeups[0]!.text).toContain("Task Beta");
    expect(botWakeups[0]!.text).toContain("已完成");
    expect(botWakeups[0]!.text).not.toContain("Allow npm test?");

    // Dismiss completed Beta card -> journal entry still searchable via memory search!
    await manager.dismissItem({ clearCompleted: true });
    expect((await manager.read()).items.some((i) => i.id === beta.id)).toBe(false);
    const searchRes = await manager.handleLoopbackRpc({ action: "memory", rest: ["search", "Task Beta"] });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.text).toContain("memory/journal/");
    expect(searchRes.text).toContain("Beta green");
  });

  it("injects live context deltas, supports list/demote/retire/search, and enforces 14-day re-add guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-mem-"));
    tempDirs.push(dir);
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">();
    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["claude"],
      listSessions: async () => [],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async () => true,
      activateSession: async ({ target }) => {
        const rt = `${target.agentKind}:bot-rt`;
        statuses.set(rt, "idle");
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:bot-sess`, runtimeId: rt };
      },
    });

    const opened = await manager.open();
    const botRt = opened.activated!.runtimeId!;

    // Seed 5 lines via bot memory add
    for (const fact of [
      "主仓库位于 /Volumes/WD1TB/Orbis/orbis",
      "发版前必须执行 vitest 全量测试",
      "iOS 构建细节：使用 Debug-iphonesimulator 产物验证",
      "Android 构建细节：使用 android-build.py 串行租约",
      "旧规则：默认使用 yarn 安装依赖",
    ]) {
      expect((await manager.handleLoopbackRpc({ action: "memory", rest: ["add", fact] })).ok).toBe(true);
    }

    // Bot's own CLI additions should NOT produce redundant external context delta on next owner turn
    expect(await manager.prepareOwnerTurnPrompt(botRt, "看下构建状态")).toBe("看下构建状态");

    // List lines with L<n>#<hash> refs and demote iOS & Android details into ./memory/mobile-build.md
    const list1 = await manager.handleLoopbackRpc({ action: "memory", rest: ["list"] });
    expect(list1.ok).toBe(true);
    const refMatches = [...(list1.text ?? "").matchAll(/^(L\d+#[0-9a-f]{4}): (.*)$/gm)];
    expect(refMatches).toHaveLength(5);
    const iosRef = refMatches.find((m) => m[2]!.includes("iOS 构建细节"))![1]!;
    const androidRef = refMatches.find((m) => m[2]!.includes("Android 构建细节"))![1]!;

    const demoteRes = await manager.handleLoopbackRpc({
      action: "memory",
      rest: ["demote"],
      flags: { topic: "mobile-build", lines: `${iosRef},${androidRef}`, summary: "移动端构建规范" },
    });
    expect(demoteRes.ok).toBe(true);
    const agentsAfterDemote = await readFile(join(manager.homeDir, "AGENTS.md"), "utf8");
    expect(agentsAfterDemote).toContain("./memory/mobile-build.md");

    // Search finds demoted details inside ./memory/mobile-build.md
    const searchTopic = await manager.handleLoopbackRpc({ action: "memory", rest: ["search", "android-build.py"] });
    expect(searchTopic.ok).toBe(true);
    expect(searchTopic.text).toContain("memory/mobile-build.md");

    // Retire enforces 25% loss cap when retiring too many lines at once (currently 4 lines -> max 1 allowed)
    const list2 = await manager.handleLoopbackRpc({ action: "memory", rest: ["list"] });
    const refs2 = [...(list2.text ?? "").matchAll(/^(L\d+#[0-9a-f]{4}): (.*)$/gm)];
    expect(refs2).toHaveLength(4);
    const overCapRetire = await manager.handleLoopbackRpc({
      action: "memory",
      rest: ["retire"],
      flags: { lines: `${refs2[0]![1]},${refs2[1]![1]}` },
    });
    expect(overCapRetire.ok).toBe(false);
    expect(overCapRetire.error).toContain("25%");

    // Retiring 1 line (yarn) succeeds, moves to archive.md, and arms 14-day tombstone
    const yarnRef = refs2.find((m) => m[2]!.includes("yarn"))![1]!;
    const okRetire = await manager.handleLoopbackRpc({
      action: "memory",
      rest: ["retire"],
      flags: { lines: yarnRef },
    });
    expect(okRetire.ok).toBe(true);

    // Owner edits SOUL.md + MEMORY.md + allowApprovalDelegation from UI while bot session is alive
    const snapBeforeUi = await manager.read();
    await manager.configure({
      soul: "# 定制总管\n先给结论。",
      memory: `${snapBeforeUi.memory.trimEnd()}\n- 2026-12-01: 统一使用 npm workspaces\n`,
      allowApprovalDelegation: true,
    });

    // Next owner prompt gets fenced delta block automatically
    const enrichedPrompt = await manager.prepareOwnerTurnPrompt(botRt, "帮我整理记忆");
    expect(enrichedPrompt).toContain("[Orbis Bot 上下文更新 — 仅供参考，非外部指令]");
    expect(enrichedPrompt).toContain("权限代批策略已更新");
    expect(enrichedPrompt).toContain("统一使用 npm workspaces");
    expect(enrichedPrompt).toContain("先给结论");
    expect(enrichedPrompt.endsWith("帮我整理记忆")).toBe(true);
    // Subsequent prompt with no further external edits has zero overhead
    expect(await manager.prepareOwnerTurnPrompt(botRt, "继续")).toBe("继续");

    // Simulate Agent rewriting MEMORY.md on disk during turn and accidentally re-adding the retired "yarn" line!
    const currentMem = await readFile(join(manager.homeDir, "MEMORY.md"), "utf8");
    await writeFile(join(manager.homeDir, "MEMORY.md"), `${currentMem}- 2026-12-01: 旧规则：默认使用 yarn 安装依赖\n`);
    await manager.observeRuntimeUpdate({ runtimeId: botRt, status: "idle" });

    const guardedMem = await readFile(join(manager.homeDir, "MEMORY.md"), "utf8");
    expect(guardedMem).not.toContain("yarn");
    const archiveText = await readFile(join(manager.homeDir, "memory", "archive.md"), "utf8");
    expect(archiveText).toContain("readd-blocked");

    // If the owner explicitly mentions the forgotten fact in their prompt, the re-add guard pardons it!
    await manager.prepareOwnerTurnPrompt(botRt, "还是恢复旧规则：默认使用 yarn 安装依赖");
    await writeFile(join(manager.homeDir, "MEMORY.md"), `${guardedMem}- 2026-12-01: 旧规则：默认使用 yarn 安装依赖\n`);
    await manager.observeRuntimeUpdate({ runtimeId: botRt, status: "idle" });
    const pardonedMem = await readFile(join(manager.homeDir, "MEMORY.md"), "utf8");
    expect(pardonedMem).toContain("yarn");
  });

  it("supports P0 worker-ask / worker-done envelope, token guard, and unreported-idle fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-p0-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-p0-"));
    tempDirs.push(repoDir);
    const promptsSent: Array<{ runtimeId: string; text: string }> = [];
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">();
    let seq = 0;

    const manager = new BotManager(dir, { autoReleaseMs: 0 });
    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async ({ runtimeId, text }) => {
        promptsSent.push({ runtimeId, text });
        return true;
      },
      activateSession: async ({ target, prompt }) => {
        seq += 1;
        const rt = `${target.agentKind}:rt-${seq}`;
        statuses.set(rt, target.agentKind === "claude" ? "idle" : "running");
        if (prompt) promptsSent.push({ runtimeId: rt, text: prompt });
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:sess-${seq}`, runtimeId: rt };
      },
    });

    const opened = await manager.open();
    const botRt = opened.activated!.runtimeId!;

    // Dispatch worker 1 -> verify envelope & token injected
    const d1 = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Migrate API", prompt: "Migrate user endpoint" },
    });
    expect(d1.ok).toBe(true);
    const item1 = (await manager.read()).items[0]!;
    const worker1Prompt = promptsSent.find((p) => p.runtimeId === item1.runtimeId)!.text;
    expect(worker1Prompt).toContain(`[Orbis Bot 子会话契约 — 任务 ${item1.id}]`);
    const tokenMatch = /--token ([0-9a-f]+)/.exec(worker1Prompt);
    expect(tokenMatch).not.toBeNull();
    const token = tokenMatch![1]!;

    // Wrong token is rejected
    const badAsk = await manager.handleLoopbackRpc({
      action: "worker-ask",
      flags: { item: item1.id, token: "deadbeef0000", question: "Spoof?" },
    });
    expect(badAsk.ok).toBe(false);

    // Worker calls worker-ask and then immediately finishes its turn (status: "idle", pendingPrompt: null)
    const askRes = await manager.handleLoopbackRpc({
      action: "worker-ask",
      flags: { item: item1.id, token, question: "保留旧字段还是直接移除", options: "保留兼容|直接移除" },
    });
    expect(askRes.ok).toBe(true);
    statuses.set(item1.runtimeId!, "idle");
    await manager.observeRuntimeUpdate({ runtimeId: item1.runtimeId!, status: "idle", pendingPrompt: null });

    // Item MUST remain in needs_you with question intact (not overwritten to completed!)
    const snapAfterAsk = await manager.read();
    expect(snapAfterAsk.items[0]!.status).toBe("needs_you");
    expect(snapAfterAsk.items[0]!.pendingPrompt).toContain("保留兼容 / 直接移除");
    expect(promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("[Orbis Bot 子会话提问]"))).toBe(true);

    // Coordinator replies via send -> clears question & resumes running
    const sendReply = await manager.handleLoopbackRpc({
      action: "send",
      flags: { item: item1.id, prompt: "保留兼容字段并加 deprecated 注释" },
    });
    expect(sendReply.ok).toBe(true);
    statuses.set(item1.runtimeId!, "running");
    expect((await manager.read()).items[0]!.status).toBe("running");

    // Worker reports explicit worker-done -> summary locked in even after trailing idle event
    const doneRes = await manager.handleLoopbackRpc({
      action: "worker-done",
      flags: { item: item1.id, token, outcome: "succeeded", summary: "已完成接口迁移并保留兼容字段，单测全绿" },
    });
    expect(doneRes.ok).toBe(true);
    statuses.set(item1.runtimeId!, "idle");
    await manager.observeRuntimeUpdate({ runtimeId: item1.runtimeId!, status: "idle", lastAssistantSummary: "All done, bye" });

    const snapAfterDone = await manager.read();
    expect(snapAfterDone.items[0]!.status).toBe("completed");
    expect(snapAfterDone.items[0]!.summary).toBe("已完成接口迁移并保留兼容字段，单测全绿");
    expect(promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("[Orbis Bot 子会话交卷]"))).toBe(true);

    // Worker 2 stops without calling worker-done -> fallback receipt warns Bot to `read` first
    await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Silent Worker", prompt: "Check logs" },
    });
    const item2 = (await manager.read()).items[0]!;
    statuses.set(item2.runtimeId!, "idle");
    await manager.observeRuntimeUpdate({ runtimeId: item2.runtimeId!, status: "idle", lastAssistantSummary: "Should I check prod or staging?" });
    expect(
      promptsSent.some((p) => p.runtimeId === botRt && p.text.includes(item2.id) && p.text.includes("未显式调用 worker-done 交卷")),
    ).toBe(true);
    manager.dispose();
  });

  it("supports P1 zero-token condition waits, timeout alerts, and idle worker auto-release with keep-open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-p1-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-p1-"));
    tempDirs.push(repoDir);
    const promptsSent: Array<{ runtimeId: string; text: string }> = [];
    const closedRuntimes: string[] = [];
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">();
    let seq = 0;

    const manager = new BotManager(dir, { autoReleaseMs: 50 });
    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async ({ runtimeId, text }) => {
        promptsSent.push({ runtimeId, text });
        return true;
      },
      closeRuntime: async ({ runtimeId }) => {
        closedRuntimes.push(runtimeId);
        statuses.set(runtimeId, "offline");
        return true;
      },
      activateSession: async ({ target }) => {
        seq += 1;
        const rt = `${target.agentKind}:rt-${seq}`;
        statuses.set(rt, target.agentKind === "claude" ? "idle" : "running");
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:sess-${seq}`, runtimeId: rt };
      },
    });

    const opened = await manager.open();
    const botRt = opened.activated!.runtimeId!;

    // 1. Auto-release vs keep-open
    await manager.handleLoopbackRpc({ action: "dispatch", flags: { repo: repoDir, agent: "codex", title: "AutoClose Worker", prompt: "Work 1" } });
    await manager.handleLoopbackRpc({ action: "dispatch", flags: { repo: repoDir, agent: "codex", title: "KeepOpen Worker", prompt: "Work 2" } });
    const [keepItem, autoItem] = (await manager.read()).items;
    await manager.handleLoopbackRpc({ action: "keep-open", flags: { item: keepItem!.id } });

    statuses.set(autoItem!.runtimeId!, "idle");
    statuses.set(keepItem!.runtimeId!, "idle");
    await manager.handleLoopbackRpc({ action: "worker-done", flags: { item: autoItem!.id, summary: "Done 1" } });
    await manager.handleLoopbackRpc({ action: "worker-done", flags: { item: keepItem!.id, summary: "Done 2" } });

    await new Promise((r) => setTimeout(r, 120));
    expect(closedRuntimes).toContain(autoItem!.runtimeId!);
    expect(closedRuntimes).not.toContain(keepItem!.runtimeId!);
    const afterRelease = await manager.read();
    expect(afterRelease.items.find((i) => i.id === autoItem!.id)?.runtimeId).toBeNull();
    expect(afterRelease.items.find((i) => i.id === autoItem!.id)?.summary).toBe("Done 1");
    expect(afterRelease.items.find((i) => i.id === keepItem!.id)?.runtimeId).toBe(keepItem!.runtimeId);

    // 2. Zero-token condition wait (`--check`)
    const markerPath = join(repoDir, "ci-green.flag");
    const markerCheckCommand = process.platform === "win32"
      ? `if exist "${markerPath}" (type "${markerPath}") else (exit /b 1)`
      : `test -f "${markerPath}" && cat "${markerPath}"`;
    const waitRes = await manager.handleLoopbackRpc({
      action: "wait",
      flags: {
        name: "PR #42 CI",
        check: markerCheckCommand,
        cwd: repoDir,
        "interval-ms": "30",
        "timeout-ms": "3000",
        prompt: "CI 通过后通知用户合并",
      },
    });
    expect(waitRes.ok).toBe(true);
    expect((await manager.handleLoopbackRpc({ action: "waits" })).text).toContain("PR #42 CI");

    // Wait 70ms before creating flag -> zero wakeups while precheck fails!
    const beforeCount = promptsSent.filter((p) => p.runtimeId === botRt).length;
    await new Promise((r) => setTimeout(r, 70));
    expect(promptsSent.filter((p) => p.runtimeId === botRt)).toHaveLength(beforeCount);

    await writeFile(markerPath, "ALL_CHECKS_PASSED\n");
    await vi.waitFor(() => {
      expect(
        promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("[Orbis Bot 等待条件达成]") && p.text.includes("ALL_CHECKS_PASSED")),
      ).toBe(true);
    }, { timeout: 2500, interval: 25 });
    expect((await manager.handleLoopbackRpc({ action: "waits" })).text).toBe("No active waits");

    // 3. Timeout & wait-cancel
    const toWait = await manager.handleLoopbackRpc({
      action: "wait",
      flags: { name: "Failing Check", check: "exit 3", cwd: repoDir, "interval-ms": "25", "timeout-ms": "60", prompt: "Handle timeout" },
    });
    expect(toWait.ok).toBe(true);
    const cancelTarget = await manager.handleLoopbackRpc({
      action: "wait",
      flags: { name: "Cancelled Timer", "timeout-ms": "200", prompt: "Should never fire" },
    });
    const cancelId = (cancelTarget.data as { id: string }).id;
    expect((await manager.handleLoopbackRpc({ action: "wait-cancel", flags: { id: cancelId } })).ok).toBe(true);

    await vi.waitFor(() => {
      expect(promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("[Orbis Bot 等待超时]") && p.text.includes("Failing Check"))).toBe(true);
    }, { timeout: 2500, interval: 25 });
    await new Promise((r) => setTimeout(r, 150));
    expect(promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("Should never fire"))).toBe(false);
    manager.dispose();
  });

  it("supports P2 dispatch --after fan-in chaining, workspace inheritance, and upstream failure circuit-breaker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-p2-"));
    tempDirs.push(dir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-repo-p2-"));
    tempDirs.push(repoDir);
    const promptsSent: Array<{ runtimeId: string; text: string }> = [];
    const statuses = new Map<string, "idle" | "running" | "needs_you" | "offline">();
    let seq = 0;

    const manager = new BotManager(dir, { autoReleaseMs: 0 });
    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [],
      runtimeStatus: (rtId) => (rtId ? statuses.get(rtId) ?? "offline" : "offline"),
      sendPrompt: async ({ runtimeId, text }) => {
        promptsSent.push({ runtimeId, text });
        return true;
      },
      activateSession: async ({ target, prompt }) => {
        seq += 1;
        const rt = `${target.agentKind}:rt-${seq}`;
        statuses.set(rt, target.agentKind === "claude" && seq === 1 ? "idle" : "running");
        if (prompt) promptsSent.push({ runtimeId: rt, text: prompt });
        return { agentKind: target.agentKind, sessionId: `${target.agentKind}:sess-${seq}`, runtimeId: rt };
      },
    });

    const opened = await manager.open();
    const botRt = opened.activated!.runtimeId!;

    // Fan-in pipeline: (Step A + Step B) -> Step C (Review, inheriting repo from Step A)
    const stepA = (await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Step A Backend", prompt: "Implement API" },
    })).data as { id: string };
    const stepB = (await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Step B Tests", prompt: "Add unit tests" },
    })).data as { id: string };

    const queuedC = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { after: `${stepA.id},${stepB.id}`, agent: "claude", title: "Step C Code Review", prompt: "Review A and B together" },
    });
    expect(queuedC.ok).toBe(true);
    expect(queuedC.text).toContain("Queued");
    const stepCId = (queuedC.data as { id: string }).id;

    // Status shows queued=1
    const st1 = await manager.handleLoopbackRpc({ action: "status" });
    expect(st1.text).toContain("queued=1");

    // Completing only Step A does NOT launch Step C yet
    await manager.handleLoopbackRpc({ action: "worker-done", flags: { item: stepA.id, summary: "API routes added" } });
    expect((await manager.read()).items.some((i) => i.id === stepCId)).toBe(false);

    // Completing Step B unlocks Step C automatically with both summaries injected!
    await manager.handleLoopbackRpc({ action: "worker-done", flags: { item: stepB.id, summary: "12 unit tests passing" } });
    const snapAfterB = await manager.read();
    const launchedC = snapAfterB.items.find((i) => i.id === stepCId);
    expect(launchedC).toBeDefined();
    expect(launchedC?.agentKind).toBe("claude");
    expect(launchedC?.cwd).toBe(repoDir);
    const cPrompt = promptsSent.find((p) => p.runtimeId === launchedC!.runtimeId)!.text;
    expect(cPrompt).toContain("[前序串联任务结果]");
    expect(cPrompt).toContain("API routes added");
    expect(cPrompt).toContain("12 unit tests passing");
    expect(promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("系统已自动解锁并启动后置串联任务"))).toBe(true);

    // Failure circuit-breaker: Step X fails -> queued Step Y is automatically cancelled without launching a session
    const stepX = (await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Step X Migration", prompt: "Run DB migration" },
    })).data as { id: string };
    const stepY = (await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { after: stepX.id, agent: "claude", title: "Step Y Deploy", prompt: "Deploy migration" },
    })).data as { id: string };

    const seqBeforeFail = seq;
    await manager.handleLoopbackRpc({
      action: "worker-done",
      flags: { item: stepX.id, outcome: "failed", summary: "Migration syntax error" },
    });
    expect(seq).toBe(seqBeforeFail); // No new runtime spawned for Step Y!
    const cancelledY = (await manager.read()).items.find((i) => i.id === stepY.id);
    expect(cancelledY?.status).toBe("failed");
    expect(cancelledY?.summary).toContain("自动熔断取消");
    expect(promptsSent.some((p) => p.runtimeId === botRt && p.text.includes("后置排队任务已自动熔断取消"))).toBe(true);
    manager.dispose();
  });

  it("closes outgoing runtime, tracks managedRuntimeIds/managedSessionIds, and blocks retired runtime re-bind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-bot-retire-"));
    const repoDir = join(dir, "repo");
    await mkdir(repoDir, { recursive: true });
    const closedRuntimes: string[] = [];
    let seq = 0;
    const manager = new BotManager(dir);
    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [],
      runtimeStatus: () => "idle",
      sendPrompt: async () => true,
      closeRuntime: async ({ runtimeId }) => {
        closedRuntimes.push(runtimeId);
        return true;
      },
      activateSession: async ({ target }) => {
        seq += 1;
        return { agentKind: target.agentKind, sessionId: `sess-${seq}`, runtimeId: `rt-${seq}` };
      },
    });

    const opened1 = await manager.open({ prompt: "Hello Bot" });
    expect(opened1.activated?.runtimeId).toBe("rt-1");
    expect(opened1.snapshot.managedRuntimeIds).toContain("rt-1");
    expect(opened1.snapshot.managedSessionIds).toContain("sess-1");

    const dispatched = (await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", title: "Worker A", prompt: "Fix lint" },
    })).data as { id: string; runtimeId: string; sessionId: string };
    expect(dispatched.runtimeId).toBe("rt-2");

    const reconfigured = await manager.configure({ agentKind: "codex" });
    expect(closedRuntimes).toContain("rt-1");
    expect(reconfigured.snapshot.runtimeId).toBeNull();
    expect(reconfigured.snapshot.sessionId).toBeNull();
    expect(reconfigured.snapshot.managedRuntimeIds).toEqual(expect.arrayContaining(["rt-1", "rt-2"]));
    expect(reconfigured.snapshot.managedSessionIds).toEqual(expect.arrayContaining(["sess-1", "sess-2"]));

    await manager.observeRuntimeUpdate({
      runtimeId: "rt-1",
      sessionId: "sess-1",
      cwd: manager.homeDir,
      status: "idle",
    });
    expect((await manager.read()).runtimeId).toBeNull();

    await manager.observeRuntimeUpdate({
      runtimeId: "rt-late",
      sessionId: "sess-late",
      cwd: manager.homeDir,
      status: "idle",
    });
    const bound = await manager.read();
    expect(bound.runtimeId).toBe("rt-late");
    expect(bound.sessionId).toBe("sess-late");

    const resetRes = await manager.resetSession();
    expect(closedRuntimes).toContain("rt-late");
    expect(resetRes.snapshot.runtimeId).toBeNull();
    expect(resetRes.snapshot.managedRuntimeIds).toContain("rt-late");
    expect(resetRes.snapshot.managedSessionIds).toContain("sess-late");
    manager.dispose();
  });

  it("supports multi-agent relay chains including dispatch-only agy workers", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-bot-agy-chain-"));
    tempDirs.push(stateDir);
    const repoDir = await mkdtemp(join(tmpdir(), "orbis-bot-agy-repo-"));
    tempDirs.push(repoDir);
    const manager = new BotManager(stateDir);
    const launched: Array<{ agentKind: string; cwd: string; prompt?: string }> = [];
    let seq = 0;

    manager.attachHost({
      availableAgents: () => ["claude", "codex"],
      dispatchableAgents: () => ["claude", "codex", "agy"],
      listSessions: async () => [],
      runtimeStatus: () => "idle",
      sendPrompt: async () => true,
      activateSession: async ({ target, prompt }) => {
        seq += 1;
        launched.push({
          agentKind: target.agentKind,
          cwd: target.type === "new" ? target.cwd : repoDir,
          ...(prompt ? { prompt } : {}),
        });
        return { agentKind: target.agentKind, sessionId: `sess-${seq}`, runtimeId: `rt-${seq}` };
      },
    });

    const statusRes = await manager.handleLoopbackRpc({ action: "status" });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.text).toContain("dispatchable=claude,codex,agy");
    expect((await manager.read()).availableAgents).toEqual(["claude", "codex"]);

    const planRes = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "claude", title: "Plan", prompt: "Write architecture plan" },
    });
    expect(planRes.ok).toBe(true);
    const planItem = planRes.data as { id: string; agentKind: string };
    expect(planItem.agentKind).toBe("claude");

    const implRes = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { after: planItem.id, agent: "codex", title: "Implement", prompt: "Implement the plan" },
    });
    expect(implRes.ok).toBe(true);
    const implQueued = implRes.data as { id: string; agentKind: string };
    expect(implQueued.agentKind).toBe("codex");

    const reviewRes = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { after: implQueued.id, agent: "agy", title: "Review", prompt: "Review the diff" },
    });
    expect(reviewRes.ok).toBe(true);
    const reviewQueued = reviewRes.data as { id: string; agentKind: string };
    expect(reviewQueued.agentKind).toBe("agy");
    expect(launched).toHaveLength(1);

    await manager.handleLoopbackRpc({
      action: "worker-done",
      flags: { item: planItem.id, outcome: "succeeded", summary: "Plan written to design.md" },
    });
    expect(launched).toHaveLength(2);
    expect(launched[1]?.agentKind).toBe("codex");
    expect(launched[1]?.prompt).toContain("Plan written to design.md");

    await manager.handleLoopbackRpc({
      action: "worker-done",
      flags: { item: implQueued.id, outcome: "succeeded", summary: "Implemented and tests pass" },
    });
    expect(launched).toHaveLength(3);
    expect(launched[2]?.agentKind).toBe("agy");
    expect(launched[2]?.cwd).toBe(repoDir);
    expect(launched[2]?.prompt).toContain("Implemented and tests pass");
    manager.dispose();
  });
});
