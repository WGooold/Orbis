import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotFleetManager } from "../bot-fleet.js";
import type { BotHostCallbacks, BotPendingApproval, BotSessionSummary } from "../bot-manager.js";
import {
  AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS,
  AGENT_ORCHESTRATION_TOOL_NAMES,
  createBotFleetGeminiMcpOrchestrator,
} from "./agent-orchestration-tools.js";
import { LocalGeminiMcpServer } from "./http-handler.js";
import { MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";
import { GeminiMcpService } from "./service.js";

const execFileAsync = promisify(execFile);

async function initGitRepo(repoDir: string): Promise<void> {
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@orbis.local"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Orbis Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "# Sample Repo\n", "utf8");
  await writeFile(
    join(repoDir, "AGENTS.md"),
    "# Project Rules\n\n## Workflow\n- Run unit tests before committing.\n",
    "utf8",
  );
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "chore: initial commit"], { cwd: repoDir });
}

interface SyntheticHostHarness {
  sessions: Map<string, BotSessionSummary & { transcript: Array<{ role: "user" | "assistant"; text: string }> }>;
  approvals: Map<string, BotPendingApproval[]>;
  submitForemanPrompt: ReturnType<typeof vi.fn>;
  switchedAccounts: Array<{ agentKind: string; accountId: string }>;
  callbacks: BotHostCallbacks;
}

function createSyntheticHostHarness(repoDir: string): SyntheticHostHarness {
  let seq = 0;
  const sessions = new Map<
    string,
    BotSessionSummary & { transcript: Array<{ role: "user" | "assistant"; text: string }> }
  >();
  const approvals = new Map<string, BotPendingApproval[]>();
  const submitForemanPrompt = vi.fn(async () => true);
  const switchedAccounts: Array<{ agentKind: string; accountId: string }> = [];

  const callbacks: BotHostCallbacks = {
    availableAgents: () => ["codex", "claude", "pi"],
    dispatchableAgents: () => ["codex", "claude", "pi"],
    listKnownDirectories: async () => [repoDir],
    listSessions: async () =>
      [...sessions.values()].map(({ transcript: _t, ...summary }) => summary),
    listReadRuntimes: async () =>
      [...sessions.values()].map(({ transcript: _t, ...summary }) => summary),
    runtimeStatus: (runtimeId, sessionId) => {
      const hit =
        (runtimeId ? sessions.get(runtimeId) : undefined) ??
        [...sessions.values()].find((s) => sessionId && s.sessionId === sessionId);
      if (!hit) return "offline";
      if ((approvals.get(hit.runtimeId!)?.length ?? 0) > 0 || hit.status === "needs_you") return "needs_you";
      return hit.status === "running" ? "running" : "idle";
    },
    workerLaunchOptions: async (kind) => ({
      binding: `${kind}:test`,
      models: [
        {
          value: `${kind}-fast`,
          label: `${kind.toUpperCase()} Fast`,
          thinking: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
          ],
        },
        {
          value: `${kind}-flagship`,
          label: `${kind.toUpperCase()} Flagship`,
          thinking: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ],
        },
      ],
      permissions: [],
      defaults: { model: `${kind}-flagship`, thinking: "medium", permissions: {} },
    }),
    activateSession: async ({ target, configuration }) => {
      if (target.type === "resume") {
        const existing = [...sessions.values()].find((s) => s.sessionId === target.sessionId);
        if (!existing) throw new Error(`Session not found: ${target.sessionId}`);
        existing.status = "idle";
        return {
          agentKind: target.agentKind,
          runtimeId: existing.runtimeId!,
          sessionId: existing.sessionId,
        };
      }
      seq += 1;
      const runtimeId = `rt-${target.agentKind}-${seq}`;
      const sessionId = `sess-${target.agentKind}-${seq}`;
      sessions.set(runtimeId, {
        agentKind: target.agentKind,
        runtimeId,
        sessionId,
        title: `Worker ${seq}`,
        cwd: target.cwd,
        status: "idle",
        transcript: [],
      });
      const confirmed = {
        ...(configuration?.model ? { model: configuration.model } : {}),
        ...(configuration?.thinking ? { thinking: configuration.thinking } : {}),
      };
      return {
        agentKind: target.agentKind,
        runtimeId,
        sessionId,
        ...(Object.keys(confirmed).length > 0
          ? { binding: { requested: confirmed, confirmed } }
          : {}),
      };
    },
    sendPrompt: async ({ runtimeId, text }) => {
      const live = sessions.get(runtimeId);
      if (!live) return false;
      live.status = "running";
      live.transcript.push({ role: "user", text });
      return true;
    },
    stopRuntime: async ({ runtimeId }) => {
      const live = sessions.get(runtimeId);
      if (!live) return false;
      live.status = "idle";
      return true;
    },
    closeRuntime: async ({ runtimeId }) => {
      sessions.delete(runtimeId);
      approvals.delete(runtimeId);
      return true;
    },
    readSessionOutput: async ({ runtimeId, sessionId }) => {
      const live =
        (runtimeId ? sessions.get(runtimeId) : undefined) ??
        [...sessions.values()].find((s) => sessionId && s.sessionId === sessionId);
      if (!live) {
        return {
          runtimeId: runtimeId ?? null,
          sessionId: sessionId ?? null,
          agentKind: null,
          status: "offline",
          pendingPrompt: null,
          entries: [],
          availability: "unavailable",
        };
      }
      return {
        runtimeId: live.runtimeId,
        sessionId: live.sessionId,
        agentKind: live.agentKind,
        status: live.status === "running" ? "running" : live.status === "needs_you" ? "needs_you" : "idle",
        pendingPrompt: null,
        entries: live.transcript.map((m) => ({ role: m.role, text: m.text })),
        availability: "ready",
      };
    },
    listApprovals: async ({ runtimeId }) => (runtimeId ? approvals.get(runtimeId) ?? [] : []),
    respondApproval: async ({ runtimeId, requestId }) => {
      const list = approvals.get(runtimeId) ?? [];
      const next = list.filter((a) => a.requestId !== requestId);
      approvals.set(runtimeId, next);
      const live = sessions.get(runtimeId);
      if (live && next.length === 0) live.status = "running";
      return { ok: true };
    },
    querySubscriptionQuota: async () => ({
      quotas: {
        codex: {
          agentKind: "codex",
          authenticated: true,
          remainingFraction5h: 0.82,
          remainingFractionWeekly: 0.74,
          resetsAt5h: "2026-12-22T23:00:00Z",
          standbyAccounts: [{ accountId: "codex-alt-2", label: "Codex Team #2", remainingFraction5h: 0.98 }],
        },
        claude: {
          agentKind: "claude",
          authenticated: true,
          remainingFraction5h: 0.65,
          remainingFractionWeekly: 0.7,
          resetsAt5h: "2026-12-22T22:30:00Z",
          standbyAccounts: [],
        },
      },
    }),
    switchSubscriptionAccount: async ({ agentKind, accountId }) => {
      switchedAccounts.push({ agentKind, accountId });
      return { ok: true, agentKind, accountId };
    },
    submitForemanPrompt,
  };

  return { sessions, approvals, submitForemanPrompt, switchedAccounts, callbacks };
}

describe("Gemini MCP Opt-In Agent Orchestration", () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];
  const fleets: BotFleetManager[] = [];
  const services: GeminiMcpService[] = [];

  afterEach(async () => {
    for (const svc of services.splice(0)) {
      await svc.stop().catch(() => {});
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const fleet of fleets.splice(0)) {
      await fleet.dispose().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("exposes clean JSON Schemas and full MCP annotations across all agent orchestration tools without colliding with base tools", () => {
    const baseNames = new Set(MCP_TOOL_DEFINITIONS.map((t) => t.name));
    expect(AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS.length).toBeGreaterThanOrEqual(21);

    for (const tool of AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS) {
      expect(baseNames.has(tool.name), `Tool name collision: ${tool.name}`).toBe(false);
      expect(AGENT_ORCHESTRATION_TOOL_NAMES.has(tool.name)).toBe(true);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.inputSchema.properties).toBe("object");
      expect(typeof tool.annotations.title).toBe("string");
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint).toBe("boolean");
    }
  });

  it("defaults to OFF, persists user ON/OFF choice in policy.json (0o600), and orchestrates workers end-to-end even when Orbis Bot itself is disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-gemini-mcp-orch-"));
    tempDirs.push(root);
    const repoDir = join(root, "sample-repo");
    const stateDir = join(root, "state");
    const mcpDataDir = join(stateDir, "gemini-mcp");
    await mkdtemp(join(root, "unused-")).then((d) => rm(d, { recursive: true, force: true }));
    await execFileAsync("mkdir", ["-p", repoDir]);
    await initGitRepo(repoDir);

    const harness = createSyntheticHostHarness(repoDir);
    const fleet = new BotFleetManager(stateDir, { autoReleaseMs: 0 });
    fleets.push(fleet);
    fleet.attachHost(harness.callbacks);
    await fleet.warmup();

    // Explicitly disable Orbis Bot (`enabled === false`) while allowing approval delegation so we test resolve_approval too
    await fleet.configure({ enabled: false, allowApprovalDelegation: true });
    expect((await fleet.read()).enabled).toBe(false);

    const orchestrator = createBotFleetGeminiMcpOrchestrator(fleet);
    let enabledFlag = false;
    let origin = "http://127.0.0.1:0";
    const mcpServer = new LocalGeminiMcpServer({
      getOrigin: () => origin,
      getHostName: () => "Workstation Mac",
      stateFile: join(mcpDataDir, "grants.json"),
      agentOrchestrator: orchestrator,
      isAgentOrchestrationEnabled: () => enabledFlag,
    });
    const token = await mcpServer.issueGrant();

    const httpServer = createServer((req, res) => {
      void mcpServer.handleHttpRequest(req, res);
    });
    servers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;

    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result: Record<string, unknown> };
    };

    // 1. Default OFF: tools/list only exposes base 20 tools; initialize omits Foreman instructions; tools/call refuses clearly
    const initOff = await rpc("initialize", { protocolVersion: "2025-11-25" });
    expect((initOff.result.serverInfo as Record<string, unknown>).agentOrchestrationEnabled).toBe(false);
    expect(String(initOff.result.instructions)).not.toContain("Local Coding Agent Orchestration is ENABLED");

    const listOff = await rpc("tools/list");
    const toolsOff = (listOff.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolsOff.length).toBe(MCP_TOOL_DEFINITIONS.length);
    expect(toolsOff).not.toContain("dispatch_worker");
    expect(toolsOff).not.toContain("wait_workers");

    const blockedCall = await rpc("tools/call", { name: "look_around", arguments: {} });
    expect(blockedCall.result.isError).toBe(true);
    expect(JSON.stringify(blockedCall.result.content)).toContain("Agent 编排调度");

    // 2. Verify GeminiMcpService policy persistence across restarts (`policy.json` 0o600)
    const service1 = new GeminiMcpService({
      dataDir: mcpDataDir,
      agentOrchestrator: orchestrator,
      getRelayAuth: () => null,
    });
    services.push(service1);
    expect((await service1.ensurePolicyLoaded()).agentOrchestrationEnabled).toBe(false);
    expect(fleet.externalOrchestrationEnabled).toBe(false);

    const toggledOn = await service1.setAgentOrchestrationEnabled(true);
    expect(toggledOn.agentOrchestrationEnabled).toBe(true);
    expect(fleet.externalOrchestrationEnabled).toBe(true);
    enabledFlag = true;

    if (process.platform !== "win32") {
      const policyStat = await stat(join(mcpDataDir, "policy.json"));
      expect(policyStat.mode & 0o777).toBe(0o600);
    }

    // Simulate Host restart with a fresh GeminiMcpService reading policy.json
    const service2 = new GeminiMcpService({
      dataDir: mcpDataDir,
      agentOrchestrator: orchestrator,
      getRelayAuth: () => null,
    });
    services.push(service2);
    expect((await service2.ensurePolicyLoaded()).agentOrchestrationEnabled).toBe(true);

    // 3. Enabled ON: tools/list includes all orchestration tools & initialize includes Foreman instructions
    const initOn = await rpc("initialize", { protocolVersion: "2025-11-25" });
    expect((initOn.result.serverInfo as Record<string, unknown>).agentOrchestrationEnabled).toBe(true);
    expect(String(initOn.result.instructions)).toContain("Local Coding Agent Orchestration is ENABLED");

    const listOn = await rpc("tools/list");
    const toolsOn = (listOn.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolsOn.length).toBe(MCP_TOOL_DEFINITIONS.length + AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS.length);
    expect(toolsOn).toContain("dispatch_worker");
    expect(toolsOn).toContain("wait_workers");

    const callToolJson = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await rpc("tools/call", { name, arguments: args });
      expect(out.result.isError, `Tool ${name} errored: ${JSON.stringify(out.result)}`).not.toBe(true);
      const blocks = out.result.content as Array<{ type: string; text: string }>;
      return JSON.parse(blocks[0]!.text) as Record<string, unknown>;
    };

    // 4. Inspect workspaces, project guides, launch options, quotas, and account switch
    const guide = await callToolJson("read_project_guide", { repoPath: repoDir });
    expect(guide.found).toBe(true);
    expect(JSON.stringify(guide.files)).toContain("Run unit tests before committing");

    const launchOpts = await callToolJson("worker_launch_options", {
      agentKind: "codex",
      repoPath: repoDir,
    });
    expect((launchOpts.models as Array<{ value: string }>).map((m) => m.value)).toContain("codex-flagship");

    const quota = await callToolJson("query_subscription_quota", { agentKind: "codex", includeStandby: true });
    expect(JSON.stringify(quota)).toContain("codex-alt-2");

    const switched = await callToolJson("switch_subscription_account", {
      agentKind: "codex",
      accountId: "codex-alt-2",
    });
    expect(switched.ok).toBe(true);
    expect(harness.switchedAccounts).toEqual([{ agentKind: "codex", accountId: "codex-alt-2" }]);

    // 5. Dispatch an isolated Git worktree worker even though Orbis Bot (`ledger.enabled`) is FALSE!
    const dispatched = await callToolJson("dispatch_worker", {
      title: "Add feature module",
      prompt: "Create feature.ts exporting answer = 42 and verify.",
      repoPath: repoDir,
      agentKind: "codex",
      model: "codex-flagship",
      thinking: "high",
      branch: "feat/mcp-dispatched-worker",
    });
    expect(dispatched.ok).toBe(true);
    const itemId = String(dispatched.itemId);
    const runtimeId = String(dispatched.runtimeId);
    const sessionId = String(dispatched.sessionId);
    const worktreeCwd = String(dispatched.cwd);
    expect(worktreeCwd).not.toBe(repoDir);
    expect(worktreeCwd).toContain("feat-mcp-dispatched-worker");

    // Visible immediately on Orbis Workbench snapshot (Desktop & Mobile sync)
    const snapRunning = await fleet.read();
    expect(snapRunning.enabled).toBe(false);
    expect(snapRunning.items.some((i) => i.id === itemId && i.status === "running")).toBe(true);

    // 6. Start wait_workers concurrently, then simulate worker asking an interactive question -> instant needs_attention wakeup!
    const waitApprovalPromise = callToolJson("wait_workers", {
      itemIds: [itemId],
      waitMode: "all",
      timeoutMs: 15_000,
    });
    setTimeout(() => {
      // Route a native runtime approval on the worker
      const live = harness.sessions.get(runtimeId)!;
      live.status = "needs_you";
      harness.approvals.set(runtimeId, [
        {
          runtimeId,
          sessionId,
          agentKind: "codex",
          requestId: "req-1",
          extensionId: "codex",
          kind: "confirm",
          title: "Run npm test",
        },
      ]);
      void fleet.observeRuntimeUpdate({
        runtimeId,
        sessionId,
        agentKind: "codex",
        reconcileApprovals: true,
        pendingPrompt: "Run npm test",
        requestId: "req-1",
      });
    }, 60);

    const waitedAttention = await waitApprovalPromise;
    expect(waitedAttention.timedOut).toBe(false);
    expect(waitedAttention.reason).toBe("needs_attention");
    expect(waitedAttention.attentionIds).toEqual([itemId]);

    // While built-in Bot is disabled, wire snapshot surfaces `orchestrator: "gemini_mcp"` and live `"needs_you"` status for UI
    const snapNeedsYou = await fleet.read();
    expect(snapNeedsYou.enabled).toBe(false);
    expect(snapNeedsYou.status).toBe("needs_you");
    expect(snapNeedsYou.items.find((i) => i.id === itemId)?.orchestrator).toBe("gemini_mcp");

    const approvalsList = await callToolJson("list_approvals");
    const pendingAct = (
      approvalsList.workbenchActions as Array<{
        itemId: string;
        pendingAction: { requestId: string } | null;
      }>
    ).find((a) => a.itemId === itemId);
    expect(pendingAct?.pendingAction?.requestId).toBeTruthy();

    // Resolve the approval over Gemini MCP via resolve_approval!
    const resolvedApproval = await callToolJson("resolve_approval", {
      itemId,
      actionRequestId: pendingAct!.pendingAction!.requestId,
      decision: "approve_once",
    });
    expect(resolvedApproval.ok).toBe(true);
    const snapAfterApprove = await fleet.read();
    expect(snapAfterApprove.enabled).toBe(false);
    expect(snapAfterApprove.status).toBe("running");

    // Write a real file change in the worker's isolated Git worktree, then finish the worker turn!
    await writeFile(join(worktreeCwd, "feature.ts"), "export const answer = 42;\n", "utf8");
    await execFileAsync("git", ["add", "feature.ts"], { cwd: worktreeCwd });

    const waitSettledPromise = callToolJson("wait_workers", {
      itemIds: [itemId],
      waitMode: "all",
      timeoutMs: 15_000,
    });
    setTimeout(() => {
      const live = harness.sessions.get(runtimeId)!;
      live.transcript.push({ role: "assistant", text: "Created feature.ts with answer = 42 and verified." });
      live.status = "idle";
      void fleet.observeRuntimeUpdate({
        runtimeId,
        sessionId,
        agentKind: "codex",
        turnId: "turn-1",
        turnStarted: true,
        status: "running",
      });
      void fleet.observeRuntimeUpdate({
        runtimeId,
        sessionId,
        agentKind: "codex",
        turnId: "turn-1",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Created feature.ts with answer = 42 and verified.",
      });
    }, 60);

    const waitedSettled = await waitSettledPromise;
    expect(waitedSettled.timedOut).toBe(false);
    expect(waitedSettled.reason).toBe("settled");
    expect(waitedSettled.allSettled).toBe(true);
    expect(waitedSettled.completedIds).toEqual([itemId]);
    const settledItem = (waitedSettled.items as Array<Record<string, unknown>>)[0]!;
    expect(settledItem.summary).toContain("Created feature.ts");
    expect(settledItem.changedFilesCount).toBe(1);
    expect(harness.submitForemanPrompt).not.toHaveBeenCalled();

    // Once all external workers settle while built-in Bot is disabled, snapshot status returns to "offline"
    const snapSettledWhileBotOff = await fleet.read();
    expect(snapSettledWhileBotOff.enabled).toBe(false);
    expect(snapSettledWhileBotOff.status).toBe("offline");
    const wbAfterSettle = await callToolJson("list_workbench");
    expect((wbAfterSettle.items as Array<Record<string, unknown>>).find((i) => i.id === itemId)?.orchestrator).toBe("gemini_mcp");

    // 7. Read worker transcript, clean up isolated worktree, and verify dual-foreman isolation when Orbis Bot IS enabled
    const sessionRead = await callToolJson("read_session", { sessionId: itemId });
    expect(JSON.stringify(sessionRead)).toContain("Created feature.ts");

    // Enable Orbis Bot (`ledger.enabled = true`) and send a follow-up via Gemini MCP -> Bot LLM must NOT be woken on completion!
    await fleet.configure({ enabled: true });
    expect((await fleet.read()).enabled).toBe(true);

    const followUp = await callToolJson("send_to_worker", {
      itemId,
      message: "Also export greeting = 'hi'.",
    });
    expect(followUp.ok).toBe(true);

    const waitRound2 = callToolJson("wait_workers", { itemIds: [itemId], timeoutMs: 15_000 });
    setTimeout(() => {
      const live = harness.sessions.get(runtimeId)!;
      live.transcript.push({ role: "assistant", text: "Added greeting export." });
      live.status = "idle";
      void fleet.observeRuntimeUpdate({
        runtimeId,
        sessionId,
        agentKind: "codex",
        turnId: "turn-2",
        turnStarted: true,
        status: "running",
      });
      void fleet.observeRuntimeUpdate({
        runtimeId,
        sessionId,
        agentKind: "codex",
        turnId: "turn-2",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Added greeting export.",
      });
    }, 60);

    const round2Result = await waitRound2;
    expect(round2Result.completedIds).toEqual([itemId]);
    expect(harness.submitForemanPrompt).not.toHaveBeenCalled();

    // Peer specialist Bot consultation (`list_bots` + `ask_bot`)
    fleet.setAskHandler(async ({ fromBotId, targetBotName, prompt }) => ({
      ok: true,
      reply: `Echo from ${targetBotName} to ${fromBotId}: ${prompt}`,
    }));
    const botsRoster = await callToolJson("list_bots");
    expect((botsRoster.bots as Array<{ id: string }>).map((b) => b.id)).toContain("default");
    const botReply = await callToolJson("ask_bot", {
      targetBot: "default",
      prompt: "Summarize architectural constraints",
    });
    expect(botReply.ok).toBe(true);
    expect(String(botReply.reply)).toContain("Echo from Orbis Bot to gemini-mcp");

    // Clean up worktree & hide card
    const cleaned = await callToolJson("cleanup_worktree", {
      itemId,
      force: true,
      hideFromWorkbench: true,
    });
    expect(cleaned.ok).toBe(true);

    // 8. Turning toggle OFF immediately hides orchestration tools and blocks calls
    await service2.setAgentOrchestrationEnabled(false);
    enabledFlag = false;
    expect(fleet.externalOrchestrationEnabled).toBe(false);
    const listAfterOff = await rpc("tools/list");
    expect((listAfterOff.result.tools as Array<{ name: string }>).length).toBe(MCP_TOOL_DEFINITIONS.length);
    const blockedAfterOff = await rpc("tools/call", { name: "dispatch_worker", arguments: { title: "x", prompt: "y" } });
    expect(blockedAfterOff.result.isError).toBe(true);
  }, 25_000);

  it("routes agent orchestration tools in-process even when Gemini MCP AdminWorker (elevated=true) is active", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-gemini-mcp-admin-orch-"));
    tempDirs.push(root);
    const repoDir = join(root, "repo");
    const stateDir = join(root, "state");
    const mcpDataDir = join(stateDir, "gemini-mcp");
    await execFileAsync("mkdir", ["-p", repoDir]);
    await initGitRepo(repoDir);

    const harness = createSyntheticHostHarness(repoDir);
    const fleet = new BotFleetManager(stateDir, { autoReleaseMs: 0 });
    fleets.push(fleet);
    fleet.attachHost(harness.callbacks);
    await fleet.warmup();

    const adminWorkerExecute = vi.fn(async () => ({
      isError: true,
      content: [{ type: "text" as const, text: "AdminWorker should not receive agent orchestration tools" }],
    }));

    const svc = new GeminiMcpService({
      dataDir: mcpDataDir,
      agentOrchestrator: createBotFleetGeminiMcpOrchestrator(fleet),
      getRelayAuth: () => null,
      createAdminWorker: async () => ({
        closed: new Promise<void>(() => {}),
        execute: adminWorkerExecute,
        stop: async () => {},
      }),
    });
    services.push(svc);

    await svc.setAgentOrchestrationEnabled(true);
    // Simulate active tunnel + active admin session via internal toolSession inspection
    (svc as unknown as { status: Record<string, unknown> }).status.enabled = true;
    (svc as unknown as { status: Record<string, unknown> }).status.state = "ready";
    await svc.setAdminEnabled(true);
    expect(svc.getStatus().elevated).toBe(true);

    const sessionFactory = (svc as unknown as {
      toolSession: () => {
        elevated: boolean;
        execute: (name: string, args: Record<string, unknown>) => Promise<{
          isError?: boolean;
          content: Array<{ type: string; text?: string }>;
          _meta?: Record<string, unknown>;
        }>;
      };
    }).toolSession;
    const session = sessionFactory();
    expect(session.elevated).toBe(true);

    const lookRes = await session.execute("look_around", {});
    expect(lookRes.isError).not.toBe(true);
    expect(adminWorkerExecute).not.toHaveBeenCalled();
    expect(lookRes._meta).toMatchObject({
      elevated: true,
      adminState: "active",
      agentOrchestrationEnabled: true,
    });
    expect(JSON.parse(lookRes.content[0]!.text!)).toHaveProperty("subscriptionQuotas");
  });

  it("settles an already-running external MCP worker cleanly even if the user turns agentOrchestrationEnabled OFF mid-flight while built-in Bot is disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-gemini-mcp-midflight-off-"));
    tempDirs.push(root);
    const repoDir = join(root, "repo");
    const stateDir = join(root, "state");
    const mcpDataDir = join(stateDir, "gemini-mcp");
    await execFileAsync("mkdir", ["-p", repoDir]);
    await initGitRepo(repoDir);

    const harness = createSyntheticHostHarness(repoDir);
    const fleet = new BotFleetManager(stateDir, { autoReleaseMs: 0 });
    fleets.push(fleet);
    fleet.attachHost(harness.callbacks);
    await fleet.warmup();
    await fleet.configure({ enabled: false });

    const svc = new GeminiMcpService({
      dataDir: mcpDataDir,
      agentOrchestrator: createBotFleetGeminiMcpOrchestrator(fleet),
      getRelayAuth: () => null,
    });
    services.push(svc);

    await svc.setAgentOrchestrationEnabled(true);
    (svc as unknown as { status: Record<string, unknown> }).status.enabled = true;
    (svc as unknown as { status: Record<string, unknown> }).status.state = "ready";
    const sessionFactory = (svc as unknown as {
      toolSession: () => {
        execute: (name: string, args: Record<string, unknown>) => Promise<{
          isError?: boolean;
          content: Array<{ type: string; text?: string }>;
        }>;
      };
    }).toolSession;

    const dispatchRes = await sessionFactory().execute("dispatch_worker", {
      title: "Mid-flight task",
      repoPath: repoDir,
      cwd: repoDir,
      agentKind: "codex",
      prompt: "Finish cleanly even if toggle turns off.",
    });
    expect(dispatchRes.isError).not.toBe(true);
    const dispatched = JSON.parse(dispatchRes.content[0]!.text!) as {
      ok: boolean;
      itemId: string;
      runtimeId: string;
      sessionId: string;
    };
    expect(dispatched.ok).toBe(true);
    expect((await fleet.read()).status).toBe("running");

    // User flips Agent Orchestration OFF while worker is still running!
    await svc.setAgentOrchestrationEnabled(false);
    expect(fleet.externalOrchestrationEnabled).toBe(false);

    // New dispatches are immediately blocked
    const blocked = await sessionFactory().execute("dispatch_worker", {
      title: "Blocked second task",
      repoPath: repoDir,
      agentKind: "codex",
      prompt: "Should not launch",
    });
    expect(blocked.isError).toBe(true);

    // Existing worker finishes its turn -> must settle to "completed" and reset disabled Bot status to "offline"
    const live = harness.sessions.get(dispatched.runtimeId)!;
    live.transcript.push({ role: "assistant", text: "Mid-flight work completed." });
    live.status = "idle";
    await fleet.observeRuntimeUpdate({
      runtimeId: dispatched.runtimeId,
      sessionId: dispatched.sessionId,
      agentKind: "codex",
      turnId: "turn-midflight-1",
      turnStarted: true,
      status: "running",
    });
    await fleet.observeRuntimeUpdate({
      runtimeId: dispatched.runtimeId,
      sessionId: dispatched.sessionId,
      agentKind: "codex",
      turnId: "turn-midflight-1",
      turnCompleted: true,
      status: "idle",
      lastAssistantSummary: "Mid-flight work completed.",
    });

    await vi.waitFor(
      async () => {
        const snap = await fleet.read();
        const item = snap.items.find((i) => i.id === dispatched.itemId);
        expect(item?.status).toBe("completed");
        expect(item?.orchestrator).toBe("gemini_mcp");
        expect(snap.status).toBe("offline");
      },
      { timeout: 5_000 },
    );
  });
});
