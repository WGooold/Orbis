import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotManager } from "./bot-manager.js";
import { deviceAgentView, projectAgentMessage } from "./device-agent-visibility.js";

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
    await manager.observeRuntimeUpdate({ runtimeId: workerRt, pendingPrompt: null, status: "idle", lastAssistantSummary: "Done" });
    const snapDone = await manager.read();
    expect(snapDone.items[0]?.status).toBe("completed");
    expect(promptsSent.some(p => p.runtimeId === opened.activated!.runtimeId && p.text.includes("Fix UI"))).toBe(true);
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
    const configs: Array<{ model?: string; thinking?: string } | undefined> = [];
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

    // 1. Dispatch with model + effort/thinking
    const dispatched = await manager.handleLoopbackRpc({
      action: "dispatch",
      flags: { repo: repoDir, agent: "codex", model: "gpt-5.3-codex", effort: "high", title: "Audit", prompt: "Run audit" },
    });
    expect(dispatched.ok).toBe(true);
    expect(configs.at(-1)).toEqual({ model: "gpt-5.3-codex", thinking: "high" });
    const item = (await manager.read()).items[0]!;
    const workerRt = item.runtimeId!;

    // 2. Read dispatched item transcript
    const readRes = await manager.handleLoopbackRpc({ action: "read", flags: { item: item.id, limit: "10" } });
    expect(readRes.ok).toBe(true);
    expect(readRes.text).toContain("All tests pass now");

    // 3. Send to an external non-dispatched session by --session
    const extSend = await manager.handleLoopbackRpc({
      action: "send",
      flags: { session: "ext-sess", prompt: "Summarize current diff" },
    });
    expect(extSend.ok).toBe(true);
    expect(promptsSent.some((p) => p.runtimeId === "claude:ext-rt" && p.text === "Summarize current diff")).toBe(true);

    // 4. Stop and close worker item
    const stopRes = await manager.handleLoopbackRpc({ action: "stop", flags: { item: item.id } });
    expect(stopRes.ok).toBe(true);
    expect(stopped).toEqual([workerRt]);

    const closeRes = await manager.handleLoopbackRpc({ action: "close", flags: { item: item.id } });
    expect(closeRes.ok).toBe(true);
    expect(closed).toEqual([workerRt]);
    const afterClose = (await manager.read()).items[0]!;
    expect(afterClose.runtimeId).toBeNull();
    expect(afterClose.status).toBe("completed");

    // 5. Self-guardrails: refuse stop/close/send on bot's own runtime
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

    // Default: allowApprovalDelegation is false -> approve refused, deny allowed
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

    // Enable delegation -> approve succeeds (one-time) & guides expose approve command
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
});
