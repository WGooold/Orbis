import { describe, expect, it } from "vitest";

import type {
  AgentKind, AgentDeliveryItem, AgentExecutionState, AgentModelState, AgentNotificationsState, AgentPermissionsState,
  InteractionRequest, RuntimeEvent, RuntimeMetadata,
} from "@orbis/protocol";

import { AgentStateFacts } from "./agent-state-facts.js";
import { AgentStateRegistry, type StateDomain, type StateScope } from "./agent-state-registry.js";

const HOST = "host-1";
const kinds: Record<string, AgentKind> = { "codex:r1": "codex", "codex:r2": "codex", "pi:r1": "pi", "claude:r1": "claude", "claude:r2": "claude", "dsh:r1": "dsh", "codexDesktop:r1": "codexDesktop", "agy:r1": "agy" };

const setup = () => {
  const registry = new AgentStateRegistry({ modelEpoch: "model-1" });
  const facts = new AgentStateFacts({ registry, hostId: HOST, kindOf: (runtimeId) => kinds[runtimeId] });
  return { registry, facts };
};

const metadata = (over: Partial<RuntimeMetadata> = {}, runtimeId = "codex:r1"): RuntimeEvent => ({
  type: "runtime.metadata",
  metadata: { runtimeId, name: "Codex", cwd: "D:/repo", status: "idle", sessionId: "s1", ...over },
});

const queued = (queueId: string, state: AgentDeliveryItem["state"] = "accepted"): RuntimeEvent => ({
  type: "message.queued", queueId, text: "继续", delivery: "followUp", state,
});

const request = (requestId: string): InteractionRequest => ({
  kind: "confirm", runtimeId: "codex:r1", requestId, extensionId: "ext", title: "允许执行？",
  expiresAt: 1_800_000_000_000,
});

const scope = (sessionId = "s1", agentKind: AgentKind = "codex"): StateScope =>
  ({ kind: "agent", key: { hostId: HOST, agentKind, sessionId } });

const read = <T>(registry: AgentStateRegistry, domain: StateDomain, sessionId = "s1", agentKind: AgentKind = "codex") =>
  registry.read<T>(scope(sessionId, agentKind), domain);

describe("AgentStateFacts 运行 / 模型 / 上下文", () => {
  // An empty foreman selection revokes the old engine. An ordinary adapter's
  // partial metadata must keep the last known value under ADR-0032 instead.
  it("clears model, provider and permissions only for authoritative foreman metadata", () => {
    const registry = new AgentStateRegistry();
    const facts = new AgentStateFacts({ registry, hostId: HOST, kindOf: () => "pi" });
    for (const id of ["orbis-bot", "orbis-bot:reviewer", "pi:ordinary"]) {
      const foreman = id !== "pi:ordinary";
      const route = { sessionId: id, ...(foreman ? { botRole: "foreman" as const } : {}) };
      facts.observe(id, metadata({ ...route, model: { provider: "agy", id: "neon" }, thinkingLevel: "high",
        permissions: { sandbox: "unknown", approvalPolicy: "ask" } }, id));
      facts.observe(id, metadata(route, id));
      for (const domain of ["model", "providerBinding", "permissions"] as const) {
        const state = read(registry, domain, id, "pi");
        if (foreman) expect(state).toMatchObject({ availability: "ready", completeness: "complete", value: null });
        else expect(state).toMatchObject({ availability: "unknown", value: expect.any(Object) });
      }
    }
  });

  // BOT-ARCHIVE-01: losing the live runtime must not make a queue, approval or child safe to archive.
  it("keeps outstanding work as a session-specific archive veto across disconnects", () => {
    for (const event of [queued("q"), queued("u", "unconfirmed"),
      { type: "interaction.requested", request: request("a") },
      { type: "execution.tasks", tasks: { availability: "ready", truncated: false,
        items: [{ id: "child", title: "Review", kind: "subagent", status: "waiting" }] } },
      { type: "runtime.status", status: "running" },
    ] satisfies RuntimeEvent[]) {
      const { facts } = setup();
      facts.observe("codex:r1", metadata());
      expect(facts.hasUnfinishedSession("codex", "s1")).toBe(false);
      facts.observe("codex:r1", event);
      facts.runtimeOffline("codex:r1", "disconnected");
      expect(facts.hasUnfinishedSession("codex", "s1")).toBe(true);
      expect(facts.hasUnfinishedSession("pi", "s1")).toBe(false);
    }
  });

  // S33 / SC52: all backends use the same task domain; partial evidence updates known
  // children even before metadata arrives and never fabricates completion.
  it.each(["codex", "codexDesktop", "dsh", "pi", "claude", "agy"] as const)("%s shares task reconciliation independent of main phase", agentKind => {
    const { registry, facts } = setup();
    const runtimeId = `${agentKind}:r1`;
    facts.observe(runtimeId, metadata({}, runtimeId));
    const execution = () => read<AgentExecutionState>(registry, "execution", "s1", agentKind)?.value;
    expect(execution()?.tasks).toEqual({ availability: "unknown", items: [], truncated: false });
    const child = { id: "child", title: "Review", kind: "subagent", status: "running" as const };
    facts.observe(runtimeId, { type: "execution.tasks", tasks: { availability: "ready", items: [child], truncated: false } });
    facts.observe(runtimeId, { type: "execution.tasks", tasks: { availability: "unknown", items: [{ ...child, status: "completed" }], truncated: true } });
    expect(execution()).toMatchObject({ phase: "idle", tasks: { availability: "unknown", truncated: true, items: [{ ...child, status: "completed" }] } });
    facts.observe(runtimeId, { type: "execution.tasks", tasks: { availability: "ready", items: [], truncated: false } });
    expect(execution()?.tasks?.items).toEqual([]);
  });

  // FT-G02-FACTS: missing optional metadata must not turn polling into full replay;
  // unconfirmed requested inventories still recover after source replacement.
  it("FT-G02 reconciles only requested inventories missing a source confirmation", () => {
    const { facts } = setup();
    facts.observe("codex:r1", metadata());
    expect(facts.needsReconcile("codex:r1", ["identity", "execution", "model", "context", "permissions"])).toBe(false);
    expect(facts.needsReconcile("codex:r1", ["history", "live", "records", "unknown-domain"])).toBe(false);
    expect(facts.needsReconcile("codex:r1", ["interactions"])).toBe(true);
    facts.observe("codex:r1", { type: "interaction.snapshot", requests: [] });
    expect(facts.needsReconcile("codex:r1", ["identity", "execution", "interactions"])).toBe(false);
    expect(facts.needsReconcile("codex:r1", ["capabilities"])).toBe(true);
    expect(facts.needsReconcile("codex:r1", ["resources"])).toBe(true);
    facts.observe("codex:r1", { type: "runtime.capabilities", capabilities: { commands: [] } });
    expect(facts.needsReconcile("codex:r1", ["capabilities", "resources"])).toBe(false);
    expect(facts.needsReconcile("codex:r1")).toBe(true); // delivery has not reported
    facts.observe("codex:r1", { type: "delivery.snapshot", items: [], complete: true });
    expect(facts.needsReconcile("codex:r1")).toBe(false);
    facts.runtimeOffline("codex:r1", "source-lost");
    expect(facts.needsReconcile("codex:r1", ["identity"])).toBe(true);
    expect(facts.needsReconcile("codex:r1", ["interactions"])).toBe(true);
    facts.observe("codex:r2", metadata({}, "codex:r2"));
    expect(facts.needsReconcile("codex:r1", ["interactions"])).toBe(false); // displaced instance cannot recover new facts
    expect(facts.needsReconcile("codex:r2", ["interactions"])).toBe(true);
    expect(facts.needsReconcile("codex:r2", ["identity", "execution"])).toBe(false);
  });

  it("FT-G02 does not replay Claude menus to repair an unsupported native queue", () => {
    const { facts, registry } = setup();
    facts.observe("claude:r1", metadata({}, "claude:r1"));
    facts.observe("claude:r1", { type: "interaction.snapshot", requests: [] });
    facts.observe("claude:r1", { type: "runtime.capabilities", capabilities: { commands: [] } });
    expect(facts.needsReconcile("claude:r1")).toBe(false);
    expect(read(registry, "delivery", "s1", "claude")?.availability).toBe("unknown");
    expect(facts.needsReconcile("claude:r1", ["delivery"])).toBe(false);
    facts.runtimeOffline("claude:r1", "disconnected");
    expect(facts.needsReconcile("claude:r1", ["identity", "interactions"])).toBe(true);
  });

  it("Claude 主状态与库存分别投影，来源替换保留任务但撤回确定性", () => {
    const { registry, facts } = setup();
    const tasks: NonNullable<AgentExecutionState["tasks"]> = { availability: "ready", truncated: false,
      items: [{ id: "child", title: "Review", kind: "Explore", status: "running" }] };
    facts.observe("claude:r1", { type: "execution.tasks", tasks });
    facts.observe("claude:r1", metadata({}, "claude:r1"));
    const execution = () => read<AgentExecutionState>(registry, "execution", "s1", "claude")?.value;
    expect(execution()).toMatchObject({ phase: "idle", tasks });
    facts.observe("claude:r1", { type: "runtime.status", status: "running" });
    facts.observe("claude:r1", { type: "runtime.status", status: "idle" });
    expect(execution()).toMatchObject({ phase: "idle", tasks });
    facts.runtimeOffline("claude:r1", "reconnected");
    facts.observe("claude:r1", metadata({}, "claude:r1"));
    expect(execution()?.tasks).toEqual({ ...tasks, availability: "unknown" });
    facts.runtimeOffline("claude:r1", "new-runtime");
    facts.observe("claude:r2", metadata({}, "claude:r2"));
    expect(execution()?.tasks).toEqual({ ...tasks, availability: "unknown" });
    facts.observe("claude:r2", { type: "execution.tasks", tasks: { ...tasks, availability: "unknown", items: [] } });
    expect(execution()?.tasks).toEqual({ ...tasks, availability: "unknown" });
    facts.observe("claude:r1", { type: "execution.tasks", tasks: { ...tasks, items: [] } });
    expect(execution()?.tasks?.items).toHaveLength(1);
    facts.observe("claude:r2", { type: "execution.tasks", tasks: { ...tasks, items: [] } });
    expect(execution()?.tasks).toEqual({ ...tasks, items: [] });
  });

  it("metadata 建立身份并提交运行、模型与上下文事实", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({
      status: "running", model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "high",
      contextUsage: { tokens: 100, contextWindow: 1_000, percent: 10 },
    }));
    const execution = read<AgentExecutionState>(registry, "execution");
    expect(execution?.availability).toBe("ready");
    expect(execution?.value).toEqual({ phase: "running", waitingFor: [], retry: "unavailable", compaction: "unavailable", turn: null,
      tasks: { availability: "unknown", items: [], truncated: false } });
    expect(read<AgentModelState>(registry, "model")?.value).toEqual({ provider: "openai", id: "gpt-5", thinkingLevel: "high" });
    expect(read<{ contextWindow: number }>(registry, "context")?.value?.contextWindow).toBe(1_000);
  });

  it("后端没报模型或上下文时是整个领域 unknown，不是空值冒充", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata());
    expect(read(registry, "model")?.availability).toBe("unknown");
    expect(read(registry, "model")?.value).toBeNull();
    expect(read(registry, "context")?.availability).toBe("unknown");
    facts.observe("codex:r1", metadata({ model: { provider: "custom", id: "m" } }));
    expect(read(registry, "model")?.availability).toBe("ready");
  });

  it("身份建立前到达的事实先缓冲，metadata 到达后立即生效", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", { type: "runtime.status", status: "running" });
    expect(registry.stats().entries).toBe(0);
    facts.observe("codex:r1", metadata({ status: "idle" }));
    expect(read<AgentExecutionState>(registry, "execution")?.value?.phase).toBe("running");
  });

  it("不属于任何后端的 runtime 不进入模型", () => {
    const { registry, facts } = setup();
    facts.observe("host:downloads", metadata({}, "host:downloads"));
    expect(registry.stats().entries).toBe(0);
    expect(facts.scopeOf("host:downloads")).toBeUndefined();
  });
});

describe("AgentStateFacts 交互与等待", () => {
  it("待回答的交互把会话标成 waiting，并带出 requestId", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({ status: "running" }));
    facts.observe("codex:r1", { type: "interaction.requested", request: request("i1") });
    const execution = read<AgentExecutionState>(registry, "execution");
    expect(execution?.value?.phase).toBe("waiting_local_interaction");
    expect(execution?.value?.waitingFor).toEqual(["i1"]);
    expect(read(registry, "interactions")?.completeness).toBe("partial");
  });

  it("已回答的交互按 id 删除，状态回到运行阶段", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({ status: "running" }));
    facts.observe("codex:r1", { type: "interaction.requested", request: request("i1") });
    facts.observe("codex:r1", { type: "interaction.resolved", requestId: "i1", source: "remote" });
    expect(read<AgentExecutionState>(registry, "execution")?.value?.phase).toBe("running");
    expect(Object.keys(read<Record<string, unknown>>(registry, "interactions")?.value ?? {})).toEqual([]);
  });

  it("interaction.snapshot 是完整清单，缺席条目被删除", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata());
    facts.observe("codex:r1", { type: "interaction.requested", request: request("i1") });
    facts.observe("codex:r1", { type: "interaction.snapshot", requests: [request("i2")] });
    const state = read<Record<string, unknown>>(registry, "interactions");
    expect(Object.keys(state?.value ?? {})).toEqual(["i2"]);
    expect(state?.completeness).toBe("complete");
  });
});

describe("AgentStateFacts 队列与能力", () => {
  // S56 / SC80: all adapters reuse the existing model domain, including exact command values.
  it("keeps native selection and observation support in the shared model projection", () => {
    const { registry, facts } = setup();
    const modelSelection = { model: "opus", thinking: "high" };
    const currentTurnConfiguration = { turnId: "turn", requestIndex: 0, model: { provider: "p", id: "actual" }, thinkingLevel: "low" };
    facts.observe("codex:r1", metadata({ model: { provider: "p", id: "selected" }, modelSelection,
      currentTurnConfigurationSupported: true, currentTurnConfiguration }));
    expect(read<AgentModelState>(registry, "model")?.value).toMatchObject({ id: "selected", selection: modelSelection,
      currentTurnSupported: true, currentTurn: currentTurnConfiguration });
    facts.observe("codex:r1", metadata({ model: { provider: "p", id: "selected" } }));
    expect(read<AgentModelState>(registry, "model")?.value).not.toHaveProperty("selection");
  });
  it("队列只有部分清单：合并更新，且不能当基线", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata());
    facts.observe("codex:r1", queued("q1"));
    let state = read<Record<string, AgentDeliveryItem>>(registry, "delivery");
    expect(state?.completeness).toBe("partial");
    expect(state?.value?.q1?.state).toBe("accepted");
    facts.observe("codex:r1", queued("q1", "delivered"));
    state = read<Record<string, AgentDeliveryItem>>(registry, "delivery");
    expect(state?.value?.q1?.state).toBe("delivered");
    expect(facts.baseline("codex:r1", "delivery")?.action).toBe("baseline");
  });

  it("message.finished 带 queueId 时把对应队列项标成已投递", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata());
    facts.observe("codex:r1", queued("q1"));
    // 事件形状由 protocol 校验；这里只验证投影读取 queueId，所以用一个最小消息对象。
    facts.observe("codex:r1", { type: "message.finished", queueId: "q1", message: { messageId: "m1" } } as unknown as RuntimeEvent);
    expect(read<Record<string, AgentDeliveryItem>>(registry, "delivery")?.value?.q1?.state).toBe("delivered");
  });

  it("能力菜单是完整清单，缺席命令被删除", () => {
    const { registry, facts } = setup();
    const command = (name: string) => ({ name, source: "builtin" as const, argument: { kind: "select" as const, required: false, options: [{ value: "a", label: "A" }] } });
    facts.observe("codex:r1", metadata());
    facts.observe("codex:r1", { type: "runtime.capabilities", capabilities: { commands: [command("model"), command("thinking")] } });
    expect(Object.keys(read<Record<string, unknown>>(registry, "capabilities")?.value ?? {}).sort()).toEqual(["model", "thinking"]);
    facts.observe("codex:r1", { type: "runtime.capabilities", capabilities: { commands: [command("model")] } });
    const state = read<Record<string, { optionCount: number }>>(registry, "capabilities");
    expect(Object.keys(state?.value ?? {})).toEqual(["model"]);
    expect(state?.value?.model?.optionCount).toBe(1);
  });
});

describe("AgentStateFacts 重新接入与隔离", () => {
  it("重新接入换代次：旧条目保留但标记待核对，旧连接回调被忽略", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({ status: "running" }));
    facts.observe("codex:r1", queued("q1"));
    expect(read(registry, "delivery")?.availability).toBe("ready");

    facts.observe("codex:r2", metadata({ runtimeId: "codex:r2", status: "idle" }));
    const afterAttach = read<Record<string, AgentDeliveryItem>>(registry, "delivery");
    expect(afterAttach?.availability).toBe("unknown");
    expect(Object.keys(afterAttach?.value ?? {})).toEqual(["q1"]);

    facts.observe("codex:r1", queued("q2"));
    expect(Object.keys(read<Record<string, AgentDeliveryItem>>(registry, "delivery")?.value ?? {})).toEqual(["q1"]);

    facts.observe("codex:r2", queued("q3"));
    const fresh = read<Record<string, AgentDeliveryItem>>(registry, "delivery");
    expect(fresh?.availability).toBe("unknown");
    facts.observe("codex:r2", { type: "delivery.snapshot", complete: true, items: [{ queueId: "q3", text: "q3", delivery: "followUp", state: "accepted" }] });
    expect(read(registry, "delivery")?.availability).toBe("ready");
    expect(Object.keys(read<Record<string, AgentDeliveryItem>>(registry, "delivery")?.value ?? {})).toEqual(["q3"]);
  });

  it("后端暂断标记待核对但保留最后已知值", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({ status: "running" }));
    facts.runtimeOffline("codex:r1", "loopback closed");
    const execution = read<AgentExecutionState>(registry, "execution");
    expect(execution?.availability).toBe("unknown");
    expect(execution?.value?.phase).toBe("running");
  });

  it("两个会话各自成域，终结一个不影响另一个", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({ sessionId: "s1" }));
    facts.observe("pi:r1", metadata({ runtimeId: "pi:r1", sessionId: "s2" }));
    expect(read(registry, "execution", "s1", "pi")).toBeUndefined();
    expect(read(registry, "execution", "s2", "pi")).toBeDefined();
    expect(facts.forget("codex:r1")).toBeGreaterThan(0);
    expect(read(registry, "execution", "s1")).toBeUndefined();
    expect(read(registry, "execution", "s2", "pi")).toBeDefined();
  });

  it("基线读取给出 unchanged / state / baseline", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata({ status: "idle" }));
    const state = read<AgentExecutionState>(registry, "execution");
    expect(facts.baseline("codex:r1", "execution", { modelEpoch: state!.modelEpoch, revision: state!.revision })?.action).toBe("unchanged");
    expect(facts.baseline("codex:r1", "execution")?.action).toBe("state");
    expect(facts.baseline("codex:r1", "history")).toMatchObject({ action: "baseline", state: { availability: "unknown", value: null } });
    expect(facts.baseline("codex:r9", "execution")).toBeUndefined();
  });

  it("权限来自 metadata：有 management 才是可编辑契约，离线保留最后已知值", () => {
    const { registry, facts } = setup();
    facts.observe("codex:r1", metadata());
    expect(read(registry, "permissions")?.availability).toBe("unknown");

    facts.observe("codex:r1", metadata({
      status: "running",
      permissions: { sandbox: "workspace-write", approvalPolicy: "on-request", problem: "配置文件不可读" },
    }));
    const withoutManagement = read<AgentPermissionsState>(registry, "permissions");
    expect(withoutManagement?.availability).toBe("ready");
    // 没有 management 只表示后端没提供编辑界面，不代表权限更宽。
    expect(withoutManagement?.value?.management).toBeNull();
    expect(withoutManagement?.value?.problem).toBe("配置文件不可读");

    facts.observe("codex:r1", metadata({
      permissions: { sandbox: "read-only", approvalPolicy: "never" },
      permissionManagement: {
        summary: "只读", details: "当前会话不能写盘", tone: "restricted",
        settings: [{
          id: "sandbox", label: "沙箱", currentValue: "read-only",
          options: [{ value: "read-only", label: "只读" }, { value: "workspace-write", label: "可写工作区" }],
        }],
      },
    }));
    const management = read<AgentPermissionsState>(registry, "permissions");
    expect(management?.value?.management?.tone).toBe("restricted");
    expect(management?.value?.management?.settings[0]?.options).toHaveLength(2);

    facts.runtimeOffline("codex:r1", "loopback closed");
    const offline = read<AgentPermissionsState>(registry, "permissions");
    expect(offline?.availability).toBe("unknown");
    expect(offline?.value?.sandbox).toBe("read-only");

    // Claude / read-only management adapters without raw sandbox permissions still project ready management.
    facts.observe("claude:r1", {
      type: "runtime.metadata",
      metadata: {
        runtimeId: "claude:r1",
        sessionId: "s-claude",
        name: "Claude Code",
        cwd: "/work",
        status: "idle",
        permissionManagement: {
          summary: "默认（需要时询问）",
          details: "编辑文件和运行命令前会请求权限",
          tone: "restricted",
          settings: [{
            id: "mode",
            label: "权限模式",
            currentValue: "default",
            disabledReason: "只能在电脑上按 Shift+Tab 切换",
            options: [{ value: "default", label: "默认（需要时询问）" }],
          }],
        },
      },
    });
    const claudePerms = registry.read(
      { kind: "agent", key: { hostId: HOST, agentKind: "claude", sessionId: "s-claude" } },
      "permissions",
    ) as { availability: string; value: AgentPermissionsState | null } | undefined;
    expect(claudePerms?.availability).toBe("ready");
    expect(claudePerms?.value?.approvalPolicy).toBe("default");
    expect(claudePerms?.value?.management?.summary).toBe("默认（需要时询问）");
  });

  it("通知只以引用摘要进入模型，写者是 Host 通知投影而不是适配器", () => {
    const registry = new AgentStateRegistry({ modelEpoch: "model-1" });
    let summary: AgentNotificationsState | undefined;
    const facts = new AgentStateFacts({
      registry, hostId: HOST, kindOf: (runtimeId) => kinds[runtimeId], notifications: () => summary,
    });
    facts.observe("codex:r1", metadata());
    expect(read(registry, "notifications")?.availability).toBe("unknown");

    summary = {
      hostEpoch: "host-epoch", revision: 3, sessionId: "s1", activeCount: 1,
      conditions: [{ code: "codex.turn.retry", severity: "warning" }],
      complete: false, verification: "unknown",
    };
    facts.refreshNotifications("codex:r1");
    const state = read<AgentNotificationsState>(registry, "notifications");
    expect(state?.availability).toBe("ready");
    expect(state?.completeness).toBe("partial");
    expect(state?.value?.activeCount).toBe(1);
    expect(state?.value?.hostEpoch).toBe("host-epoch");
    // 通知写者与适配器领域是两个来源，互不冲突。
    expect(state?.source.sourceId).toBe("host:notifications");
    expect(read(registry, "execution")?.source.sourceId).toBe("adapter:codex");
  });

  it("身份未建立时刷新通知摘要不会写进模型，也不会抛错", () => {
    const registry = new AgentStateRegistry({ modelEpoch: "model-1" });
    const facts = new AgentStateFacts({
      registry, hostId: HOST, kindOf: (runtimeId) => kinds[runtimeId],
      notifications: () => ({
        hostEpoch: "h", revision: 1, sessionId: null, activeCount: 0, conditions: [],
        complete: true, verification: "confirmed",
      }),
    });
    expect(() => facts.refreshNotifications("codex:r9")).not.toThrow();
    expect(registry.stats().entries).toBe(0);
  });

  it("无关或迟到的事件不会抛错，也不会写进模型", () => {
    const { registry, facts } = setup();
    expect(() => facts.observe("codex:r1", { type: "interaction.resolved", requestId: "nope", source: "remote" })).not.toThrow();
    expect(() => facts.observe("codex:r9", { type: "runtime.capabilities", capabilities: { commands: [] } })).not.toThrow();
    expect(() => facts.observe("codex:r1", { type: "message.delta", messageId: "m", delta: { text: "x" } } as unknown as RuntimeEvent)).not.toThrow();
    expect(registry.stats().entries).toBe(0);
  });
});
