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
import { MCP_TOOL_DEFINITIONS, type McpToolResult } from "./mcp-tools.js";
import { GeminiMcpService } from "./service.js";

function expectTextContent(result: McpToolResult): string {
  const block = result.content[0];
  if (!block || block.type !== "text") {
    throw new Error("Expected first MCP content block to be text");
  }
  return block.text;
}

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
      [...sessions.values()].map(({ transcript, ...summary }) => {
        void transcript;
        return summary;
      }),
    listReadRuntimes: async () =>
      [...sessions.values()].map(({ transcript, ...summary }) => {
        void transcript;
        return summary;
      }),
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
        availability: "verified",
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

  it("exposes 7 consolidated agent_* tools with period-safe deferred-catalog first sentences, clean JSON Schemas, and zero collisions", () => {
    const baseNames = new Set<string>(MCP_TOOL_DEFINITIONS.map((t) => t.name));
    expect(AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "agent_radar",
      "agent_dispatch",
      "agent_wait",
      "agent_inspect",
      "agent_interact",
      "agent_manage",
      "agent_ask_bot",
    ]);

    for (const tool of AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS) {
      expect(tool.name.startsWith("agent_")).toBe(true);
      expect(baseNames.has(tool.name), `Tool name collision: ${tool.name}`).toBe(false);
      expect(AGENT_ORCHESTRATION_TOOL_NAMES.has(tool.name)).toBe(true);
      const firstPeriodIdx = tool.description.indexOf(".");
      expect(firstPeriodIdx, `${tool.name} description should end sentence 1 with a period`).toBeGreaterThan(80);
      const firstSentence = tool.description.slice(0, firstPeriodIdx);
      expect(firstSentence).not.toContain(".md");
      expect(firstSentence).not.toContain("e.g.");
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
    expect(toolsOff).not.toContain("agent_dispatch");
    expect(toolsOff).not.toContain("agent_wait");

    const promptsOff = await rpc("prompts/list");
    expect(promptsOff.result.prompts).toEqual([]);

    const blockedCall = await rpc("tools/call", { name: "agent_radar", arguments: {} });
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
    expect(toolsOn).toContain("agent_radar");
    expect(toolsOn).toContain("agent_dispatch");
    expect(toolsOn).toContain("agent_wait");

    // Standard MCP prompts/list & prompts/get SOP exposure
    const promptsOn = await rpc("prompts/list");
    expect((promptsOn.result.prompts as Array<{ name: string }>).map((p) => p.name)).toEqual(["agent_orchestration_sop"]);
    const promptGet = await rpc("prompts/get", { name: "agent_orchestration_sop" });
    expect(JSON.stringify(promptGet.result)).toContain("One-Shot Preflight");

    const callToolJson = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await rpc("tools/call", { name, arguments: args });
      expect(out.result.isError, `Tool ${name} errored: ${JSON.stringify(out.result)}`).not.toBe(true);
      const blocks = out.result.content as Array<{ type: string; text: string }>;
      return JSON.parse(blocks[0]!.text) as Record<string, unknown>;
    };

    // 4. One-shot preflight radar: projectGuide + launchOptions + standbyQuotas + bots + deterministic first-call playbook injection!
    const radar1 = await callToolJson("agent_radar", {
      repoPath: repoDir,
      agentKind: "codex",
      includeStandbyQuotas: true,
    });
    expect(radar1.ok).toBe(true);
    expect(radar1.playbookInjected).toBe(true);
    expect(Array.isArray(radar1.playbook)).toBe(true);
    expect((radar1.playbook as string[]).length).toBeGreaterThanOrEqual(6);
    expect((radar1.projectGuide as Record<string, unknown>).found).toBe(true);
    expect(JSON.stringify(radar1.projectGuide)).toContain("Run unit tests before committing");
    expect(
      ((radar1.launchOptions as Record<string, unknown>).models as Array<{ value: string }>).map((m) => m.value),
    ).toContain("codex-flagship");
    expect(JSON.stringify(radar1.standbyQuotas)).toContain("codex-alt-2");
    expect((radar1.bots as Array<{ id: string }>).map((b) => b.id)).toContain("default");
    expect(typeof radar1.nextStep).toBe("string");

    // Subsequent agent_radar in a brand-new stateless chat STILL delivers playbook by default on a long-running Host daemon,
    // while mid-task refreshes can pass includePlaybook=false and downstream non-radar calls omit duplicate playbook lines!
    const radarNewChat = await callToolJson("agent_radar", {});
    expect(Array.isArray(radarNewChat.playbook)).toBe(true);
    const radarQuiet = await callToolJson("agent_radar", { includePlaybook: false });
    expect(radarQuiet.playbookInjected).toBe(true);
    expect(radarQuiet.playbook).toBeUndefined();

    const switched = await callToolJson("agent_manage", {
      action: "switch_account",
      agentKind: "codex",
      accountId: "codex-alt-2",
    });
    expect(switched.ok).toBe(true);
    expect(switched.playbook).toBeUndefined();
    expect(harness.switchedAccounts).toEqual([{ agentKind: "codex", accountId: "codex-alt-2" }]);

    // New MCP session handshake (`initialize`) resets fallback latch so even if a chat skips agent_radar and calls agent_inspect first, it gets playbook!
    await rpc("initialize", { protocolVersion: "2025-11-25" });
    const searchFirst = await callToolJson("agent_inspect", { mode: "search", query: "nonexistent" });
    expect(Array.isArray(searchFirst.playbook)).toBe(true);

    // 5. Dispatch an isolated Git worktree worker even though Orbis Bot (`ledger.enabled`) is FALSE!
    const dispatched = await callToolJson("agent_dispatch", {
      title: "Add feature module",
      prompt: "Create feature.ts exporting answer = 42 and verify.",
      repoPath: repoDir,
      agentKind: "codex",
      model: "codex-flagship",
      thinking: "high",
      branch: "feat/mcp-dispatched-worker",
    });
    expect(dispatched.ok).toBe(true);
    expect(String(dispatched.nextStep)).toContain("agent_wait");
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

    // 6. Start agent_wait concurrently, then simulate worker asking an interactive question -> instant needs_attention wakeup!
    const waitApprovalPromise = callToolJson("agent_wait", {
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
    expect(waitedAttention.status).toBe("needs_attention");
    expect(waitedAttention.reason).toBe("needs_attention");
    expect(waitedAttention.attentionIds).toEqual([itemId]);
    expect(String(waitedAttention.nextStep)).toContain("agent_interact");

    // While built-in Bot is disabled, wire snapshot surfaces `orchestrator: "gemini_mcp"` and live `"needs_you"` status for UI
    const snapNeedsYou = await fleet.read();
    expect(snapNeedsYou.enabled).toBe(false);
    expect(snapNeedsYou.status).toBe("needs_you");
    expect(snapNeedsYou.items.find((i) => i.id === itemId)?.orchestrator).toBe("gemini_mcp");

    const attentionItem = (
      waitedAttention.items as Array<{
        itemId: string;
        pendingAction: { requestId: string } | null;
      }>
    ).find((a) => a.itemId === itemId);
    expect(attentionItem?.pendingAction?.requestId).toBeTruthy();

    // Resolve the approval over Gemini MCP via agent_interact!
    const resolvedApproval = await callToolJson("agent_interact", {
      action: "resolve_approval",
      itemId,
      actionRequestId: attentionItem!.pendingAction!.requestId,
      decision: "approve_once",
    });
    expect(resolvedApproval.ok).toBe(true);
    expect(String(resolvedApproval.nextStep)).toContain("agent_wait");
    const snapAfterApprove = await fleet.read();
    expect(snapAfterApprove.enabled).toBe(false);
    expect(snapAfterApprove.status).toBe("running");

    // Write BOTH a tracked change AND an untracked new file (no `git add` on untracked-helper.ts!) in the worker's worktree
    await writeFile(join(worktreeCwd, "feature.ts"), "export const answer = 42;\n", "utf8");
    await execFileAsync("git", ["add", "feature.ts"], { cwd: worktreeCwd });
    await writeFile(join(worktreeCwd, "untracked-helper.ts"), "export const helper = true;\n", "utf8");

    const waitSettledPromise = callToolJson("agent_wait", {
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
    expect(waitedSettled.status).toBe("settled");
    expect(waitedSettled.reason).toBe("settled");
    expect(waitedSettled.allSettled).toBe(true);
    expect(waitedSettled.completedIds).toEqual([itemId]);
    expect(String(waitedSettled.nextStep)).toContain("agent_inspect");
    const settledItem = (waitedSettled.items as Array<Record<string, unknown>>)[0]!;
    expect(settledItem.summary).toContain("Created feature.ts");
    expect(settledItem.changedFilesCount).toBe(2);
    expect(harness.submitForemanPrompt).not.toHaveBeenCalled();

    // Once all external workers settle while built-in Bot is disabled, snapshot status returns to "offline"
    const snapSettledWhileBotOff = await fleet.read();
    expect(snapSettledWhileBotOff.enabled).toBe(false);
    expect(snapSettledWhileBotOff.status).toBe("offline");
    const radarWb = await callToolJson("agent_radar", { workbenchStatus: "all" });
    expect(
      ((radarWb.workbench as { items: Array<Record<string, unknown>> }).items).find((i) => i.id === itemId)
        ?.orchestrator,
    ).toBe("gemini_mcp");

    // 7. Inspect worker transcript AND unified worktree git diff (including untracked new files!) in ONE call via agent_inspect!
    const inspected = await callToolJson("agent_inspect", { targetId: itemId });
    expect(JSON.stringify(inspected)).toContain("Created feature.ts");
    const gitDiff = inspected.gitDiff as { statusShort: string; diff: string; truncated: boolean };
    expect(gitDiff).toBeTruthy();
    expect(gitDiff.statusShort).toContain("feature.ts");
    expect(gitDiff.statusShort).toContain("?? untracked-helper.ts");
    expect(gitDiff.diff).toContain("+export const answer = 42;");
    expect(gitDiff.diff).toContain("+export const helper = true;");

    // Enable Orbis Bot (`ledger.enabled = true`) and send a follow-up via agent_interact -> Bot LLM must NOT be woken on completion!
    await fleet.configure({ enabled: true });
    expect((await fleet.read()).enabled).toBe(true);

    const followUp = await callToolJson("agent_interact", {
      itemId,
      message: "Also export greeting = 'hi'.",
    });
    expect(followUp.ok).toBe(true);

    const waitRound2 = callToolJson("agent_wait", { itemIds: [itemId], timeoutMs: 15_000 });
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

    // Peer specialist Bot consultation (`agent_ask_bot`)
    fleet.setAskHandler(async ({ fromBotId, targetBotName, prompt }) => ({
      ok: true,
      reply: `Echo from ${targetBotName} to ${fromBotId}: ${prompt}`,
    }));
    const botReply = await callToolJson("agent_ask_bot", {
      targetBot: "default",
      prompt: "Summarize architectural constraints",
    });
    expect(botReply.ok).toBe(true);
    expect(String(botReply.reply)).toContain("Echo from Orbis Bot to gemini-mcp");

    // Clean up worktree & hide card via agent_manage
    const cleaned = await callToolJson("agent_manage", {
      action: "cleanup_worktree",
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
    const blockedAfterOff = await rpc("tools/call", {
      name: "agent_dispatch",
      arguments: { title: "x", prompt: "y" },
    });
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

    const lookRes = await session.execute("agent_radar", {});
    expect(lookRes.isError).not.toBe(true);
    expect(adminWorkerExecute).not.toHaveBeenCalled();
    expect(lookRes._meta).toMatchObject({
      elevated: true,
      adminState: "active",
      agentOrchestrationEnabled: true,
    });
    const parsedRadar = JSON.parse(lookRes.content[0]!.text!) as Record<string, unknown>;
    expect(parsedRadar.playbookInjected).toBe(true);
    expect(parsedRadar.overview).toHaveProperty("subscriptionQuotas");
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

    const dispatchRes = await sessionFactory().execute("agent_dispatch", {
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
    const blocked = await sessionFactory().execute("agent_dispatch", {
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

  it("dispatches a multi-worker [implement + cross-model review] formation in one agent_dispatch call and auto-wires worktree cwd + dependsOn handoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-gemini-mcp-formation-"));
    tempDirs.push(root);
    const repoDir = join(root, "repo");
    const stateDir = join(root, "state");
    await execFileAsync("mkdir", ["-p", repoDir]);
    await initGitRepo(repoDir);

    const harness = createSyntheticHostHarness(repoDir);
    const fleet = new BotFleetManager(stateDir, { autoReleaseMs: 0 });
    fleets.push(fleet);
    fleet.attachHost(harness.callbacks);
    await fleet.warmup();
    await fleet.configure({ enabled: false });

    const orchestrator = createBotFleetGeminiMcpOrchestrator(fleet);
    orchestrator.setEnabled?.(true);

    // Pass reviewer BEFORE implementer in array to verify Kahn topological ordering too!
    const batchRes = await orchestrator.executeTool("agent_dispatch", {
      repoPath: repoDir,
      workers: [
        {
          nodeId: "review",
          title: "Independent security review",
          agentKind: "pi",
          relation: "review",
          dependsOnNodes: ["impl"],
          prompt: "Audit auth.ts changes in the isolated worktree and report any edge cases.",
        },
        {
          nodeId: "impl",
          title: "Implement auth token guard",
          agentKind: "codex",
          branch: "feat/auth-guard",
          prompt: "Add auth.ts and run tests.",
        },
      ],
    });
    expect(batchRes.isError).not.toBe(true);
    const batch = JSON.parse(expectTextContent(batchRes)) as {
      ok: boolean;
      playbook?: string[];
      formationSize: number;
      itemIds: string[];
      workers: Array<{
        nodeId: string;
        itemId: string;
        status: string;
        cwd: string;
        runtimeId: string | null;
        sessionId: string | null;
      }>;
      nextStep: string;
    };

    expect(batch.ok).toBe(true);
    expect(Array.isArray(batch.playbook)).toBe(true); // First call auto-injected playbook even without agent_radar!
    expect(batch.formationSize).toBe(2);
    expect(batch.workers.map((w) => w.nodeId)).toEqual(["impl", "review"]);

    const implNode = batch.workers[0]!;
    const reviewNode = batch.workers[1]!;
    expect(implNode.status).toBe("running");
    expect(implNode.cwd).not.toBe(repoDir);
    expect(reviewNode.status).toBe("queued");
    // Reviewer automatically bound to implementer's isolated Git worktree!
    expect(reviewNode.cwd).toBe(implNode.cwd);

    // Workbench snapshot builds a collabGroups topology tagged with gemini_mcp items!
    const snapMid = await fleet.read();
    expect(snapMid.collabGroups?.length).toBe(1);

    // Wait on the whole 2-worker formation (`waitMode: "all"`) while completing impl -> auto-launching review -> completing review!
    const waitAllPromise = orchestrator.executeTool("agent_wait", {
      itemIds: batch.itemIds,
      waitMode: "all",
      timeoutMs: 15_000,
    });

    setTimeout(async () => {
      await writeFile(join(implNode.cwd, "auth.ts"), "export const verifyToken = Boolean;\n", "utf8");
      await execFileAsync("git", ["add", "auth.ts"], { cwd: implNode.cwd });
      const implLive = harness.sessions.get(implNode.runtimeId!)!;
      implLive.transcript.push({ role: "assistant", text: "Implemented auth.ts." });
      implLive.status = "idle";
      await fleet.observeRuntimeUpdate({
        runtimeId: implNode.runtimeId!,
        sessionId: implNode.sessionId!,
        agentKind: "codex",
        turnId: "turn-impl-1",
        turnStarted: true,
        status: "running",
      });
      await fleet.observeRuntimeUpdate({
        runtimeId: implNode.runtimeId!,
        sessionId: implNode.sessionId!,
        agentKind: "codex",
        turnId: "turn-impl-1",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "Implemented auth.ts.",
      });

      // Wait for BotManager.#cascadeDependentItems to auto-launch the queued Claude reviewer in implNode.cwd!
      await vi.waitFor(
        async () => {
          const s = await fleet.read();
          const rev = s.items.find((i) => i.id === reviewNode.itemId);
          expect(rev?.runtimeId).toBeTruthy();
          expect(rev?.cwd).toBe(implNode.cwd);
        },
        { timeout: 6_000 },
      );

      const revItem = (await fleet.read()).items.find((i) => i.id === reviewNode.itemId)!;
      const revLive = harness.sessions.get(revItem.runtimeId!)!;
      revLive.transcript.push({ role: "assistant", text: "LGTM: auth.ts verified clean." });
      revLive.status = "idle";
      await fleet.observeRuntimeUpdate({
        runtimeId: revItem.runtimeId!,
        sessionId: revItem.sessionId!,
        agentKind: "pi",
        turnId: "turn-rev-1",
        turnStarted: true,
        status: "running",
      });
      await fleet.observeRuntimeUpdate({
        runtimeId: revItem.runtimeId!,
        sessionId: revItem.sessionId!,
        agentKind: "pi",
        turnId: "turn-rev-1",
        turnCompleted: true,
        status: "idle",
        lastAssistantSummary: "LGTM: auth.ts verified clean.",
      });
    }, 60);

    const waitedAllRes = await waitAllPromise;
    expect(waitedAllRes.isError).not.toBe(true);
    const waitedAll = JSON.parse(expectTextContent(waitedAllRes)) as {
      status: string;
      allSettled: boolean;
      completedIds: string[];
      nextStep: string;
    };
    expect(waitedAll.status).toBe("settled");
    expect(waitedAll.allSettled).toBe(true);
    expect(waitedAll.completedIds).toEqual([implNode.itemId, reviewNode.itemId]);
    expect(waitedAll.nextStep).toContain("agent_inspect");
  }, 20_000);
});
