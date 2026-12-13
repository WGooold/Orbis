import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { HostBotSnapshotSchema, type BotStatus } from "@orbis/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotCoreEngine } from "./bot-core-engine.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManager, type BotHostCallbacks } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { createAwakeClock } from "./bot-power.js";
import { resolveWorkerChoice, type WorkerBinding } from "./bot-worker-selection.js";

const exec = promisify(execFile);
const tempDirs: string[] = [];
const managers: BotManager[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of managers.splice(0)) await m.dispose();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await exec("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await exec("git", ["config", "user.name", "Orbis Test"], { cwd: dir });
  await exec("git", ["config", "user.email", "test@orbis.invalid"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "# demo\n", "utf8");
  await exec("git", ["add", "README.md"], { cwd: dir });
  await exec("git", ["commit", "-qm", "init"], { cwd: dir });
  return (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
}

function makeFauxResolver() {
  const faux = fauxProvider({
    provider: "faux-autonomy",
    models: [{ id: "foreman", name: "Foreman" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const resolver = new BotModelResolver({
    modelsFactory: () => models,
    preferredModelId: "faux-autonomy/foreman",
  });
  return { faux, resolver };
}

describe("ADR-0114 Bot autonomous control & minimal orthogonal primitives", () => {
  it("clears finished workbench tasks non-destructively via natural language, preserves code/sessions, supports restore and auto-reappear", async () => {
    const root = await makeTempDir("orbis-autonomy-wb-");
    const stateDir = join(root, "state");
    const repoDir = join(root, "repo");
    const wtRoot = join(root, "worktrees");
    await initGitRepo(repoDir);

    const { faux, resolver } = makeFauxResolver();
    const statuses = new Map<string, BotStatus>();
    const closeCalls: string[] = [];
    let seq = 0;

    const callbacks: BotHostCallbacks = {
      availableAgents: () => ["codex", "claude"],
      dispatchableAgents: () => ["codex", "claude"],
      listSessions: async () =>
        [...statuses.entries()]
          .filter(([, st]) => st !== "offline")
          .map(([runtimeId, status]) => ({
            agentKind: "codex" as const,
            sessionId: runtimeId.replace(/^[^:]+:/, ""),
            runtimeId,
            title: runtimeId,
            cwd: repoDir,
            status,
          })),
      listKnownDirectories: async () => [repoDir],
      activateSession: async ({ target }) => {
        seq += 1;
        const sessionId = `sess-${seq}`;
        const runtimeId = `${target.agentKind}:${sessionId}`;
        statuses.set(runtimeId, "running");
        return { agentKind: target.agentKind, sessionId, runtimeId };
      },
      sendPrompt: async ({ runtimeId }) => {
        statuses.set(runtimeId, "running");
        return true;
      },
      closeRuntime: async ({ runtimeId }) => {
        closeCalls.push(runtimeId);
        statuses.set(runtimeId, "offline");
        return true;
      },
      runtimeStatus: (rid) => (rid ? (statuses.get(rid) ?? "offline") : "offline"),
    };

    const createManager = () => {
      const m = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 0 });
      managers.push(m);
      m.attachHost(callbacks);
      return m;
    };

    let manager = createManager();
    await manager.configure({ projectDirs: [repoDir], worktreeRoot: wtRoot });

    const callTool = async (prompt: string, toolName: string, args: Parameters<typeof fauxToolCall>[1]) => {
      let toolResult: unknown;
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(toolName, args)]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") {
            toolResult = JSON.parse(last.content[0].text);
          }
          return fauxAssistantMessage([fauxText("已处理。")]);
        },
      ]);
      await manager.open({ prompt });
      return toolResult;
    };

    // 1. Dispatch 3 tasks: completed (unmerged worktree), failed, and active running
    const rDone = (await callTool("做任务一", "dispatch_worker", {
      title: "未合入已完成任务",
      repoPath: repoDir,
      prompt: "实现功能一",
      branch: "feat/unmerged-one",
    })) as { itemId: string; cwd: string; runtimeId: string };
    const rFail = (await callTool("做任务二", "dispatch_worker", {
      title: "失败任务",
      repoPath: repoDir,
      prompt: "实现功能二",
      branch: "feat/failed-two",
    })) as { itemId: string; runtimeId: string };
    const rActive = (await callTool("做任务三", "dispatch_worker", {
      title: "进行中任务",
      repoPath: repoDir,
      prompt: "实现功能三",
      branch: "feat/running-three",
    })) as { itemId: string; runtimeId: string };

    // Commit a real file inside the unmerged worktree to verify code/branch preservation
    await writeFile(join(rDone.cwd, "feature.txt"), "important unmerged work\n", "utf8");
    await exec("git", ["add", "feature.txt"], { cwd: rDone.cwd });
    await exec("git", ["commit", "-qm", "feature one"], { cwd: rDone.cwd });
    const unmergedHead = (await exec("git", ["rev-parse", "HEAD"], { cwd: rDone.cwd })).stdout.trim();

    // Mark task 1 completed and task 2 failed via observed runtime updates (no mandatory loopback receipt)
    statuses.set(rDone.runtimeId, "idle");
    await manager.observeRuntimeUpdate({
      runtimeId: rDone.runtimeId,
      status: "idle",
      turnCompleted: true,
      lastAssistantSummary: "已完成",
    });
    await manager.observeRuntimeUpdate({
      runtimeId: rFail.runtimeId,
      status: "error",
      lastAssistantSummary: "构建报错",
    });

    // 2. User says "清空一下现在的工作台，太乱了" -> Bot calls manage_workbench(clear_finished)
    const cleared = (await callTool("清空一下现在的工作台，太乱了", "manage_workbench", {
      action: "clear_finished",
    })) as {
      ok: boolean;
      hiddenItemIds: string[];
      skippedActiveIds: string[];
    };
    expect(cleared.ok).toBe(true);
    expect(cleared.hiddenItemIds).toEqual(expect.arrayContaining([rDone.itemId, rFail.itemId]));
    expect(cleared.skippedActiveIds).toContain(rActive.itemId);

    // Snapshot seen by Desktop / iOS / Android shows ONLY the running task
    const snapAfter = HostBotSnapshotSchema.parse(await manager.read());
    expect(snapAfter.items.map(i => i.id)).toEqual([rActive.itemId]);

    // Non-destructive guarantees: zero sessions closed, unmerged worktree & commit intact,
    // hidden items remain in managedRuntimeIds so they never leak into externalSessions
    expect(closeCalls).toEqual([]);
    expect((await stat(rDone.cwd)).isDirectory()).toBe(true);
    expect((await exec("git", ["rev-parse", "HEAD"], { cwd: rDone.cwd })).stdout.trim()).toBe(unmergedHead);
    expect(await readFile(join(rDone.cwd, "feature.txt"), "utf8")).toBe("important unmerged work\n");
    expect(snapAfter.managedRuntimeIds).toContain(rDone.runtimeId);

    // 3. Persist across Host restart & query via list_workbench(status=hidden)
    await manager.dispose();
    manager = createManager();
    const afterRestart = HostBotSnapshotSchema.parse(await manager.read());
    expect(afterRestart.items.map(i => i.id)).toEqual([rActive.itemId]);

    const hiddenList = (await callTool("看看隐藏的任务", "list_workbench", { status: "hidden" })) as {
      items: Array<{ id: string; hidden: boolean }>;
    };
    expect(hiddenList.items.map(i => i.id)).toEqual(expect.arrayContaining([rDone.itemId, rFail.itemId]));

    // 4. Restore a single finished item
    await callTool("找回失败任务", "manage_workbench", {
      action: "restore",
      itemIds: [rFail.itemId],
    });
    const afterPartialRestore = HostBotSnapshotSchema.parse(await manager.read());
    expect(afterPartialRestore.items.map(i => i.id)).toEqual(expect.arrayContaining([rActive.itemId, rFail.itemId]));
    expect(afterPartialRestore.items.map(i => i.id)).not.toContain(rDone.itemId);

    // 5. Reactivation auto-reappear: sending follow-up to the still-hidden completed task brings it right back
    await callTool("继续改一下任务一", "send_to_worker", {
      itemId: rDone.itemId,
      message: "再补充一行注释",
    });
    const afterReactivate = HostBotSnapshotSchema.parse(await manager.read());
    expect(afterReactivate.items.find(i => i.id === rDone.itemId)?.status).toBe("running");
  });

  it("allows short contextual replies (A / 1 / 可以 / 继续) to dispatch and continue without task-contract interception", async () => {
    const root = await makeTempDir("orbis-autonomy-short-");
    const stateDir = join(root, "state");
    const repoDir = join(root, "repo");
    await initGitRepo(repoDir);
    const { faux, resolver } = makeFauxResolver();

    const launched: string[] = [];
    const manager = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 0 });
    managers.push(manager);
    manager.attachHost({
      availableAgents: () => ["codex"],
      dispatchableAgents: () => ["codex"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repoDir],
      activateSession: async ({ target }) => {
        const id = `s-${launched.length + 1}`;
        launched.push(id);
        return { agentKind: target.agentKind, sessionId: id, runtimeId: `codex:${id}` };
      },
      sendPrompt: async () => true,
      runtimeStatus: () => "running",
    });
    await manager.configure({ projectDirs: [repoDir] });

    // Never mock reviewJson — verify zero secondary intent classifier calls happen!
    const reviewSpy = vi.spyOn(manager.coreEngine, "reviewJson");

    for (const shortReply of ["A", "1", "可以", "继续"]) {
      let resultText = "";
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: `短回复-${shortReply}`,
            repoPath: repoDir,
            prompt: `按用户确认的方案「${shortReply}」执行`,
          }),
        ]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") {
            resultText = last.content[0].text;
          }
          return fauxAssistantMessage([fauxText("已派发。")]);
        },
      ]);
      const openRes = await manager.open({ prompt: shortReply });
      expect(openRes.status).toBe("applied");
      expect(resultText).not.toContain("契约");
      expect(resultText).toContain('"ok": true');
    }

    expect(launched).toHaveLength(4);
    expect(reviewSpy).not.toHaveBeenCalled();
  });

  it("recovers autonomously after AGY model ambiguity even when the original empty session dies, with zero duplicate execution", async () => {
    // 1. Unit-level model & thinking resolution with neutral "auto" tier and ambiguous Gemini 4 Neon
    const neonChoices = [
      { value: "gemini-4-neon-fast", label: "Gemini 4 Neon (Fast)" },
      { value: "gemini-4-neon-pro", label: "Gemini 4 Neon (Pro)" },
    ];
    expect(() => resolveWorkerChoice("model", "Gemini 4 Neon", neonChoices)).toThrow("不唯一");
    expect(resolveWorkerChoice("model", "gemini-4-neon-pro", neonChoices)).toBe("gemini-4-neon-pro");
    expect(resolveWorkerChoice("model", "Gemini 4 Neon (Pro)", neonChoices)).toBe("gemini-4-neon-pro");
    expect(
      resolveWorkerChoice("thinking", "highest", [
        { value: "auto", label: "Auto" },
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra High" },
      ]),
    ).toBe("xhigh");

    // 2. Full AGY recovery flow: ambiguous -> original empty session dies -> user replies "Pro" -> recreate in place once
    const root = await makeTempDir("orbis-autonomy-agy-");
    const stateDir = join(root, "state");
    const repoDir = join(root, "repo");
    const wtRoot = join(root, "worktrees");
    await initGitRepo(repoDir);
    const { faux, resolver } = makeFauxResolver();

    const statuses = new Map<string, BotStatus>();
    const sentPrompts: Array<{ runtimeId: string; cwd?: string; text: string; binding?: WorkerBinding }> = [];
    const createdCwds: string[] = [];
    let sessionSeq = 0;

    const manager = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 0 });
    managers.push(manager);
    manager.attachHost({
      availableAgents: () => ["agy", "codex"],
      dispatchableAgents: () => ["agy", "codex"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repoDir],
      activateSession: async ({ target, configuration }) => {
        sessionSeq += 1;
        const sessionId = `agy-s-${sessionSeq}`;
        const runtimeId = `${target.agentKind}:${sessionId}`;
        if (target.type === "new") createdCwds.push(target.cwd);
        statuses.set(runtimeId, "idle");
        if (target.agentKind === "agy") {
          const reqModel = configuration?.model;
          if (reqModel === "Gemini 4 Neon") {
            return {
              agentKind: "agy",
              sessionId,
              runtimeId,
              binding: {
                requested: { model: "Gemini 4 Neon", thinking: "highest" },
                confirmed: {},
                generation: `gen-${sessionSeq}`,
                revision: 1,
                blocked: "model 不可用或不唯一；可用选项 [值,名称]：[[\"gemini-4-neon-fast\",\"Gemini 4 Neon (Fast)\"],[\"gemini-4-neon-pro\",\"Gemini 4 Neon (Pro)\"]]",
              },
            };
          }
          return {
            agentKind: "agy",
            sessionId,
            runtimeId,
            binding: {
              requested: { model: reqModel, thinking: configuration?.thinking },
              confirmed: { model: "gemini-4-neon-pro", thinking: "xhigh" },
              generation: `gen-${sessionSeq}`,
              revision: 2,
            },
          };
        }
        return { agentKind: target.agentKind, sessionId, runtimeId };
      },
      prepareWorker: async () => {
        throw new Error("AGY 会话已过期，无法在原会话继续");
      },
      sendPrompt: async ({ runtimeId, expectedCwd, text, binding }) => {
        sentPrompts.push({ runtimeId, ...(expectedCwd ? { cwd: expectedCwd } : {}), text, ...(binding ? { binding } : {}) });
        statuses.set(runtimeId, "running");
        return true;
      },
      closeRuntime: async ({ runtimeId }) => {
        statuses.set(runtimeId, "offline");
        return true;
      },
      runtimeStatus: (rid) => (rid ? (statuses.get(rid) ?? "offline") : "offline"),
    });

    await manager.configure({ projectDirs: [repoDir], worktreeRoot: wtRoot });

    const invoke = async (userPrompt: string, toolName: string, args: Parameters<typeof fauxToolCall>[1]) => {
      let out: Record<string, unknown> | undefined;
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall(toolName, args)]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") {
            out = JSON.parse(last.content[0].text) as Record<string, unknown>;
          }
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await manager.open({ prompt: userPrompt });
      return out!;
    };

    // Turn 1: Initial dispatch hits model ambiguity
    const first = await invoke("用 AGY、Gemini 4 Neon、最高思考深度修登录问题", "dispatch_worker", {
      title: "修复登录问题",
      repoPath: repoDir,
      agentKind: "agy",
      model: "Gemini 4 Neon",
      thinking: "highest",
      prompt: "排查并修复登录校验失败",
      branch: "fix/login-auth",
    });
    expect(first.ok).toBe(false);
    expect(first.retry).toBe("retry_worker_configuration");
    expect(sentPrompts).toHaveLength(0);
    const itemId = String(first.itemId);
    const originalCwd = String(first.cwd);

    // Simulate original empty AGY session going offline while waiting for user's choice
    statuses.set("agy:agy-s-1", "offline");
    await manager.observeRuntimeUpdate({ runtimeId: "agy:agy-s-1", status: "offline" });
    expect((await manager.read()).items[0]?.runtimeId).toBeNull();

    // Turn 2: User simply replies "Pro" -> Bot calls retry_worker_configuration
    const recovered = await invoke("Pro", "retry_worker_configuration", {
      itemId,
      model: "Gemini 4 Neon (Pro)",
    });
    expect(recovered).toMatchObject({
      ok: true,
      itemId,
      recreated: true,
      agentKind: "agy",
      runtimeId: "agy:agy-s-2",
      confirmed: { model: "gemini-4-neon-pro", thinking: "xhigh" },
    });
    expect(createdCwds).toEqual([originalCwd, originalCwd]);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]?.runtimeId).toBe("agy:agy-s-2");
    expect(sentPrompts[0]?.cwd).toBe(originalCwd);
    expect(sentPrompts[0]?.text).toContain("排查并修复登录校验失败");

    // Guard against duplicate execution: retrying again after prompt was already sent MUST be refused!
    const duplicate = await invoke("再试一次", "retry_worker_configuration", {
      itemId,
      model: "Gemini 4 Neon (Pro)",
    });
    expect(duplicate.ok).toBe(false);
    expect(String(duplicate.error)).toContain("重复执行");
    expect(sentPrompts).toHaveLength(1);
    expect(sessionSeq).toBe(2);
  });

  it("orchestrates end-to-end via minimal primitives: wakeup -> bash(cwd) in worktree -> independent readOnly review -> cleanup_worktree", async () => {
    const root = await makeTempDir("orbis-autonomy-loop-");
    const stateDir = join(root, "state");
    const repoDir = join(root, "repo");
    const wtRoot = join(root, "worktrees");
    await initGitRepo(repoDir);
    const { faux, resolver } = makeFauxResolver();

    const statuses = new Map<string, BotStatus>();
    const launches: Array<{ agentKind: string; cwd: string; sandbox?: string }> = [];
    const wakeups: string[] = [];
    let seq = 0;

    const manager = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 0 });
    managers.push(manager);
    manager.attachHost({
      availableAgents: () => ["codex", "claude"],
      dispatchableAgents: () => ["codex", "claude"],
      listSessions: async () => [],
      listKnownDirectories: async () => [repoDir],
      activateSession: async ({ target, configuration }) => {
        seq += 1;
        const sessionId = `w-${seq}`;
        const runtimeId = `${target.agentKind}:${sessionId}`;
        statuses.set(runtimeId, "running");
        launches.push({
          agentKind: target.agentKind,
          cwd: target.type === "new" ? target.cwd : "",
          ...(configuration?.permissions?.sandbox ? { sandbox: configuration.permissions.sandbox } : {}),
        });
        return { agentKind: target.agentKind, sessionId, runtimeId };
      },
      sendPrompt: async () => true,
      closeRuntime: async ({ runtimeId }) => {
        statuses.set(runtimeId, "offline");
        return true;
      },
      runtimeStatus: (rid) => (rid ? (statuses.get(rid) ?? "offline") : "offline"),
      submitForemanPrompt: async (_botId, promptText) => {
        wakeups.push(promptText);
        await manager.promptFromBackground(promptText);
        return true;
      },
    });
    await manager.configure({ projectDirs: [repoDir], worktreeRoot: wtRoot });

    // Step 1: Bot dispatches writer in an isolated worktree (even if model also passes main repoPath into cwd alongside branch)
    let writerOut: Record<string, unknown> = {};
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("dispatch_worker", {
          title: "实现自动编排示例",
          repoPath: repoDir,
          cwd: repoDir,
          agentKind: "codex",
          branch: "feat/autonomous-loop",
          prompt: "新增 demo.txt 并提交",
        }),
      ]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") {
          writerOut = JSON.parse(last.content[0].text) as Record<string, unknown>;
        }
        return fauxAssistantMessage([fauxText("已派发实现任务。")]);
      },
    ]);
    await manager.open({ prompt: "帮我做个功能并自己验完" });
    const writerItemId = String(writerOut.itemId);
    const writerCwd = String(writerOut.cwd);
    const writerRuntimeId = String(writerOut.runtimeId);

    // Worker writes real code in the worktree
    await writeFile(join(writerCwd, "demo.txt"), "verified-payload-42\n", "utf8");
    await exec("git", ["add", "demo.txt"], { cwd: writerCwd });
    await exec("git", ["commit", "-qm", "add demo.txt"], { cwd: writerCwd });

    // Step 2: Worker finishes naturally -> Host wakes Bot -> Bot runs real bash(cwd) in worktree AND dispatches readOnly reviewer
    let bashOutput = "";
    let reviewerOut: Record<string, unknown> = {};
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: "git log -1 --oneline && cat demo.txt", cwd: writerCwd }),
      ]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") bashOutput = last.content[0].text;
        return fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "独立只读审查",
            cwd: writerCwd,
            agentKind: "codex",
            readOnly: true,
            prompt: "审查 feat/autonomous-loop 改动",
          }),
        ]);
      },
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") {
          reviewerOut = JSON.parse(last.content[0].text) as Record<string, unknown>;
        }
        return fauxAssistantMessage([fauxText("已核对改动并安排只读审查。")]);
      },
    ]);

    statuses.set(writerRuntimeId, "idle");
    await manager.observeRuntimeUpdate({
      runtimeId: writerRuntimeId,
      status: "idle",
      turnCompleted: true,
      lastAssistantSummary: "已提交 demo.txt",
    });

    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toContain(writerItemId);
    expect(wakeups[0]).toContain(writerCwd);
    expect(bashOutput).toContain("add demo.txt");
    expect(bashOutput).toContain("verified-payload-42");
    expect(reviewerOut.ok).toBe(true);
    expect(reviewerOut.cwd).toBe(writerCwd);
    expect(launches[1]).toMatchObject({ agentKind: "codex", cwd: writerCwd, sandbox: "readOnly" });

    // Step 3: Bot cleans up the finished clean worktree via cleanup_worktree
    let cleanOut: Record<string, unknown> = {};
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("cleanup_worktree", { itemId: writerItemId })]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") {
          cleanOut = JSON.parse(last.content[0].text) as Record<string, unknown>;
        }
        return fauxAssistantMessage([fauxText("已清理工作树。")]);
      },
    ]);
    await manager.open({ prompt: "验收通过，清理工作树" });
    expect(cleanOut.ok).toBe(true);
    await expect(stat(writerCwd)).rejects.toThrow();
  });

  it("handles reasoning-model review blocks, fenced JSON, and awake-clock monotonic intervals", async () => {
    const tmp = await makeTempDir("orbis-autonomy-core-");
    const { faux, resolver } = makeFauxResolver();
    const engine = new BotCoreEngine({
      sessionsRoot: join(tmp, "sessions"),
      cwd: tmp,
      modelResolver: resolver,
      tools: [],
      buildSystemPrompt: () => "sys",
    });
    try {
      faux.setResponses([
        fauxAssistantMessage([
          { type: "thinking", thinking: "checking read-only command" },
          fauxText("ALLOW_ONCE"),
        ]),
        fauxAssistantMessage([fauxText("```json\n{\"kind\":\"detail\",\"choice\":0}\n```")]),
      ]);
      expect(await engine.reviewReadOnly("/bin/pwd", AbortSignal.timeout(5000))).toBe(true);
      expect(await engine.reviewJson("sys", { q: 1 }, AbortSignal.timeout(5000))).toEqual({ kind: "detail", choice: 0 });
    } finally {
      await engine.close();
    }

    const nowWall = Date.now();
    const nowMono = performance.now();
    vi.spyOn(Date, "now").mockReturnValueOnce(nowWall).mockReturnValueOnce(nowWall + 60_000);
    vi.spyOn(performance, "now").mockReturnValueOnce(nowMono).mockReturnValueOnce(nowMono + 60_000);
    const awakeClock = createAwakeClock();
    expect(awakeClock.suspends()).toBe(0);
    expect(awakeClock.now()).toBe(60_000);
    expect(awakeClock.settled()).toBe(true);
  });

  it("preserves real security boundaries (projectDirs symlink escape on dispatch & bash, owner-only configure)", async () => {
    const root = await makeTempDir("orbis-autonomy-sec-");
    const stateDir = join(root, "state");
    const allowedRepo = join(root, "allowed");
    const forbiddenRepo = join(root, "forbidden");
    await initGitRepo(allowedRepo);
    await initGitRepo(forbiddenRepo);
    await symlink(forbiddenRepo, join(allowedRepo, "escape"));

    const { faux, resolver } = makeFauxResolver();
    const manager = new BotManager(stateDir, { modelResolver: resolver, autoReleaseMs: 0 });
    managers.push(manager);
    manager.attachHost({
      availableAgents: () => ["codex"],
      dispatchableAgents: () => ["codex"],
      listSessions: async () => [],
      listKnownDirectories: async () => [allowedRepo],
      activateSession: async ({ target }) => ({ agentKind: target.agentKind, sessionId: "s1", runtimeId: "codex:s1" }),
      sendPrompt: async () => true,
      runtimeStatus: () => "running",
    });

    const configured = await manager.configure({ projectDirs: [allowedRepo] });
    expect(configured.status).toBe("applied");

    // Bot cannot escalate its own configuration or project scope
    expect((await manager.configure({ projectDirs: [forbiddenRepo] }, { actor: "bot" })).status).toBe("error");
    expect((await manager.configure({ allowApprovalDelegation: true }, { actor: "bot" })).status).toBe("error");
    expect((await manager.configure({ decisionMode: "full", expectedRevision: configured.snapshot.revision }, { actor: "bot" })).status).toBe("error");

    // Symlink escape outside bound projectDirs must be blocked on dispatch_worker AND bash(cwd)
    let dispatchError = "";
    let bashError = "";
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("dispatch_worker", {
          title: "escape",
          repoPath: join(allowedRepo, "escape"),
          prompt: "try escaping",
        }),
      ]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") dispatchError = last.content[0].text;
        return fauxAssistantMessage([
          fauxToolCall("bash", { command: "pwd", cwd: join(allowedRepo, "escape") }),
        ]);
      },
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult" && last.content[0]?.type === "text") bashError = last.content[0].text;
        return fauxAssistantMessage([fauxText("blocked")]);
      },
    ]);
    await manager.open({ prompt: "处理 escape 目录" });
    expect(dispatchError).toContain("不在当前项目 Bot 的管辖范围内");
    expect(bashError).toContain("超出当前项目 Bot 的管辖目录边界");
    expect((await manager.read()).items).toHaveLength(0);
  });

  it("keeps background wakeups silent in chat (live and after restart) and falls back to notices in 0-Token mode", async () => {
    // 1. Live + restart silentTrigger wakeup via real BotForemanBackend
    const root = await makeTempDir("orbis-autonomy-wakeup-ux-");
    const repoDir = join(root, "repo");
    await initGitRepo(repoDir);
    const { faux, resolver } = makeFauxResolver();
    const statuses = new Map<string, BotStatus>();
    const manager = new BotManager(join(root, "state"), { modelResolver: resolver, autoReleaseMs: 0 });
    managers.push(manager);

    const backend = new BotForemanBackend({
      hostId: "h-test",
      resolveBotManager: async () => manager,
      listBotManagers: async () => [manager],
    });
    const events: Array<{ type: string; message?: { role?: string; content?: Array<{ text?: string }> } }> = [];
    backend.setEventSink((ev) => events.push(ev as typeof events[number]));
    await backend.ensureBotOnline(manager.botId);

    manager.attachHost({
      availableAgents: () => ["codex"],
      dispatchableAgents: () => ["codex"],
      listSessions: async () => [],
      activateSession: async ({ target }) => {
        statuses.set("codex:w1", "running");
        return { agentKind: target.agentKind, sessionId: "w1", runtimeId: "codex:w1" };
      },
      sendPrompt: async () => true,
      runtimeStatus: (rid) => (rid ? (statuses.get(rid) ?? "offline") : "offline"),
      ensureForemanOnline: (botId) => backend.ensureBotOnline(botId),
      submitForemanPrompt: (botId, text, opts) => backend.submitPrompt(botId, text, opts),
      publishBotNotice: (botId, notice) => backend.publishNotice(botId, notice),
    });
    await manager.configure({ projectDirs: [repoDir] });

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("dispatch_worker", { title: "静默唤醒测试", repoPath: repoDir, prompt: "do work" })]),
      fauxAssistantMessage([fauxText("已派发。")]),
    ]);
    await manager.open({ prompt: "帮我派发任务" });
    await vi.waitFor(() => expect(events.some(e => e.type === "message.finished" && e.message?.role === "assistant")).toBe(true));

    // Worker finishes -> silent background wakeup runs WITHOUT emitting any fake user bubble
    events.length = 0;
    faux.setResponses([fauxAssistantMessage([fauxText("已主动核验并汇报结果。")])]);
    statuses.set("codex:w1", "idle");
    await manager.observeRuntimeUpdate({ runtimeId: "codex:w1", status: "idle", turnCompleted: true, lastAssistantSummary: "worker done" });
    await vi.waitFor(() => expect(events.some(e => e.type === "message.finished" && e.message?.content?.[0]?.text === "已主动核验并汇报结果。")).toBe(true));
    const wakeupUserBubbles = events.filter(e => e.type === "message.finished" && e.message?.role === "user");
    expect(wakeupUserBubbles).toEqual([]);

    // After restart, persisted transcript restore MUST also omit raw `[后台事件：...]` user triggers
    await backend.takeBotOffline(manager.botId);
    await backend.ensureBotOnline(manager.botId);
    let restoredEntries: Array<{ data?: { message?: { role?: string; content?: Array<{ text?: string }> } } }> = [];
    backend.setEventSink((ev) => {
      if (ev.type === "session.snapshot") restoredEntries = ev.entries as typeof restoredEntries;
    });
    backend.dispatchCommand("orbis-bot", "sync-restore", { type: "session.sync", sessionId: "orbis-bot", syncId: "s1", range: "preview" });
    const restoredTexts = restoredEntries.map(e => `${e.data?.message?.role}:${e.data?.message?.content?.[0]?.text ?? ""}`);
    expect(restoredTexts.some(t => t.includes("[后台事件："))).toBe(false);
    expect(restoredTexts.some(t => t === "assistant:已主动核验并汇报结果。")).toBe(true);
    await backend.stop();

    // 2. 0-Token mode (no configured model credentials): falls back to clean notice, never triggers NO_MODEL_REPLY
    const emptyResolver = new BotModelResolver({ modelsFactory: () => createModels() });
    const zeroState = join(root, "zero");
    const zeroBot = new BotManager(zeroState, { modelResolver: emptyResolver, autoReleaseMs: 0 });
    managers.push(zeroBot);
    const submitSpy = vi.fn(async () => true);
    const notices: string[] = [];
    zeroBot.attachHost({
      availableAgents: () => ["codex"],
      listSessions: async () => [],
      activateSession: async () => ({ agentKind: "codex", sessionId: "z1", runtimeId: "codex:z1" }),
      sendPrompt: async () => true,
      runtimeStatus: () => "idle",
      submitForemanPrompt: submitSpy,
      publishBotNotice: (_id, n) => notices.push(n.text),
    });
    await zeroBot.configure({ projectDirs: [repoDir] });
    // Seed a running dispatched worker in ledger & finish it
    const zeroLedgerPath = join(zeroState, "orbis-bot.json");
    const disk = JSON.parse(await readFile(zeroLedgerPath, "utf8")) as Record<string, unknown>;
    disk.items = [{
      id: "item-z1", title: "零Token任务", status: "running", cwd: repoDir, repoPath: repoDir,
      agentKind: "codex", branch: null, runtimeId: "codex:z1", sessionId: "z1",
      createdAt: 1, updatedAt: 1, summary: null, pendingPrompt: null,
    }];
    await zeroBot.dispose();
    await writeFile(zeroLedgerPath, JSON.stringify(disk), "utf8");
    const zeroBot2 = new BotManager(zeroState, { modelResolver: emptyResolver, autoReleaseMs: 0 });
    managers.push(zeroBot2);
    zeroBot2.attachHost({
      availableAgents: () => ["codex"],
      listSessions: async () => [],
      activateSession: async () => ({ agentKind: "codex", sessionId: "z1", runtimeId: "codex:z1" }),
      sendPrompt: async () => true,
      runtimeStatus: () => "idle",
      submitForemanPrompt: submitSpy,
      publishBotNotice: (_id, n) => notices.push(n.text),
    });
    await zeroBot2.observeRuntimeUpdate({ runtimeId: "codex:z1", status: "idle", turnCompleted: true, lastAssistantSummary: "ok" });
    expect(submitSpy).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("零Token任务");
  });
});
