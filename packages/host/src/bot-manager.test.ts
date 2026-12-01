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
});
