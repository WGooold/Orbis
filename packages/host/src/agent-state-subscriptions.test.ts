import { describe, expect, it } from "vitest";
import { applyStateDelta, type RelayToDeviceMessage } from "@orbis/protocol";
import { AgentStateRegistry, type StateScope } from "./agent-state-registry.js";
import { AgentStateSubscriptions } from "./agent-state-subscriptions.js";
import { buildAgentStateSnapshot } from "./agent-state-snapshot.js";

const scope: StateScope = { kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId: "s" } };
const fact = (value: unknown, revision = 1) => ({ source: { producer: "adapter" as const, sourceId: "s", sourceEpoch: "e", sourceRevision: revision }, availability: "ready" as const, completeness: "complete" as const, value });

describe("model subscriptions", () => {
  it("uses only the current host catalog subscription for active-only pages", () => {
    const subscriptions = new AgentStateSubscriptions(new AgentStateRegistry(), () => {});
    const host = { kind: "host" } as const;
    const request = { type: "agent.state.request", requestId: "home", subscribe: true, domains: ["catalog"], includeArchived: false } as const;
    subscriptions.register("phone", host, { ...request, domains: ["catalog"] });
    subscriptions.register("legacy", host, { type: "agent.state.request", requestId: "all", subscribe: true });
    expect(subscriptions.isActiveCatalogOnly("phone")).toBe(true);
    expect(subscriptions.isActiveCatalogOnly("legacy")).toBe(false);
    subscriptions.register("phone", host, { type: "agent.state.request", requestId: "once", domains: ["catalog"] });
    expect(subscriptions.isActiveCatalogOnly("phone")).toBe(true);
    subscriptions.register("phone", host, { ...request, domains: ["workspaces"] });
    expect(subscriptions.isActiveCatalogOnly("phone")).toBe(false);
    subscriptions.register("phone", host, { ...request, domains: ["catalog"] });
    subscriptions.clearDevice("phone");
    expect(subscriptions.isActiveCatalogOnly("phone")).toBe(false);
    subscriptions.close();
  });
  // FT-G06: negotiated peers receive exact collection edits; legacy peers and
  // new source generations always receive self-contained recovery values.
  it("FT-G06 sends versioned collection changes and preserves terminal records", async () => {
    const registry = new AgentStateRegistry({ modelEpoch: "model" });
    const messages: Array<{ device: string; message: RelayToDeviceMessage }> = [];
    const subscriptions = new AgentStateSubscriptions(registry, (device, message) => messages.push({ device, message }));
    const before = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`q${i}`, { queueId: `q${i}`, text: "body".repeat(100), state: "accepted" }]));
    registry.commitValue(scope, "delivery", fact(before));
    for (const device of ["compact", "legacy"]) subscriptions.register(device, scope, { type: "agent.state.request", requestId: device,
      subscribe: true, domains: ["delivery"], ...(device === "compact" ? { stateFormat: "compact-v2" as const } : {}) });
    const after: Record<string, unknown> = { ...before, q0: { ...before.q0!, state: "delivered" } }; delete after.q1;
    registry.commitValue(scope, "delivery", fact(after, 2));
    await Promise.resolve();
    const compact = messages.find(x => x.device === "compact")!.message;
    const legacy = messages.find(x => x.device === "legacy")!.message;
    if (compact.type !== "agent.state.snapshot" || legacy.type !== "agent.state.snapshot") throw Error("snapshot");
    const row = compact.domains[0]!;
    expect(row.delta?.baseRevision).toBe(1); expect(row.value).toBeNull();
    expect(applyStateDelta(before, row.delta!.operations)).toEqual(after);
    expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(Buffer.byteLength(JSON.stringify(legacy.domains[0])) / 10);
    expect(legacy.domains[0]!.value).toEqual(after); expect(legacy.domains[0]!.delta).toBeUndefined();
    registry.commitValue(scope, "delivery", { ...fact(after, 3), source: { ...fact(after, 3).source, sourceEpoch: "replacement" } });
    await Promise.resolve();
    const replaced = messages.at(-2)!.message;
    expect(replaced).toMatchObject({ domains: [{ value: after }] });
    if (replaced.type === "agent.state.snapshot") expect(replaced.domains[0]!.delta).toBeUndefined();
    subscriptions.close();
  });
  it("publishes a committed cross-domain transaction with execution separate, scoped to its device and selected domains", async () => {
    const registry = new AgentStateRegistry();
    const received: Array<{ device: string; message: RelayToDeviceMessage }> = [];
    const subscriptions = new AgentStateSubscriptions(registry, (device, message) => received.push({ device, message }));
    subscriptions.register("a", scope, { type: "agent.state.request", requestId: "r", subscribe: true, domains: ["execution", "interactions"] });
    subscriptions.register("b", { kind: "device", key: { hostId: "h", deviceId: "b" } }, { type: "agent.state.request", requestId: "private", subscribe: true });
    registry.commitTransaction([
      { kind: "value", scope, domain: "execution", fact: fact({ phase: "idle" }) },
      { kind: "value", scope, domain: "interactions", fact: fact({}) },
      { kind: "value", scope, domain: "model", fact: fact({ id: "model" }) },
    ]);
    expect(received).toEqual([]);
    await Promise.resolve();
    expect(received).toHaveLength(2);
    expect(received[0]?.device).toBe("a");
    expect(received[0]?.message).toMatchObject({ requestId: "r", update: true,
      domains: [{ domain: "execution", projectionComplete: true }] });
    expect(received[1]?.message).toMatchObject({ requestId: "r", update: true,
      domains: [{ domain: "interactions", projectionComplete: true }] });
    subscriptions.clearDevice("a");
    registry.commitValue(scope, "execution", fact({ phase: "running" }, 2));
    await Promise.resolve();
    expect(received).toHaveLength(2);
    subscriptions.close();
  });
  it("keeps other scopes isolated and bounds subscriptions", () => {
    const registry = new AgentStateRegistry();
    const subscriptions = new AgentStateSubscriptions(registry, () => {});
    for (let i = 0; i < 256; i++) expect(subscriptions.register("a", { kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId: `s${i}` } },
      { type: "agent.state.request", requestId: `r${i}`, subscribe: true })).toBe(true);
    expect(subscriptions.register("a", { kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId: "overflow" } },
      { type: "agent.state.request", requestId: "full", subscribe: true })).toBe(false);
    expect(subscriptions.register("a", { kind: "host" }, { type: "agent.state.request", requestId: "host", subscribe: true })).toBe(true);
    expect(subscriptions.register("a", { kind: "device", key: { hostId: "h", deviceId: "a" } },
      { type: "agent.state.request", requestId: "device", subscribe: true })).toBe(true);
    expect(subscriptions.register("b", { kind: "host" }, { type: "agent.state.request", requestId: "other", subscribe: true })).toBe(true);
    subscriptions.close();
  });
  it("replaces a runtime's previous session subscription without exhausting capacity or publishing its old scope", async () => {
    const registry = new AgentStateRegistry();
    const received: RelayToDeviceMessage[] = [];
    const subscriptions = new AgentStateSubscriptions(registry, (_, message) => received.push(message));
    const sessionScope = (i: number): StateScope => ({ kind: "agent", key: { hostId: "h", agentKind: "pi", sessionId: `s${i}` } });
    for (let i = 0; i < 70; i++) expect(subscriptions.register("a", sessionScope(i), {
      type: "agent.state.request", requestId: `r${i}`, runtimeId: "runtime", sessionId: `s${i}`, subscribe: true,
    })).toBe(true);
    registry.commitValue(sessionScope(0), "execution", fact({ phase: "idle" }));
    registry.commitValue(sessionScope(69), "execution", fact({ phase: "running" }));
    await Promise.resolve();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ requestId: "r69", runtimeId: "runtime", sessionId: "s69",
      domains: [{ domain: "execution", value: { phase: "running" } }] });
    subscriptions.close();
  });
  it("answers applied domain versions without changing content revisions", () => {
    const registry = new AgentStateRegistry({ modelEpoch: "model" });
    registry.commitValue(scope, "execution", fact({ phase: "idle" }));
    const snapshot = buildAgentStateSnapshot({ registry, scope, requestId: "read", known: [{ domain: "execution", modelEpoch: "model", revision: 1 }] });
    expect(snapshot.domains).toEqual([]);
    expect(snapshot.unchanged).toEqual(["execution"]);
    expect(registry.read(scope, "execution")?.revision).toBe(1);
  });
  it("coalesces intermediate revisions per device under msg congestion and preserves compact-v2 delta baseline on drain or safety timer", async () => {
    const registry = new AgentStateRegistry({ modelEpoch: "model" });
    const messages: Array<{ device: string; message: RelayToDeviceMessage }> = [];
    const congested = new Set<string>(["slow"]);
    const subscriptions = new AgentStateSubscriptions(
      registry,
      (device, message) => messages.push({ device, message }),
      undefined,
      device => congested.has(device),
      40,
    );
    const baseCollection = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, { id: `k${i}`, text: "payload".repeat(30), rev: 1 }]));
    registry.commitValue(scope, "delivery", fact(baseCollection, 1));
    for (const device of ["slow", "fast"]) {
      subscriptions.register(device, scope, {
        type: "agent.state.request",
        requestId: device,
        subscribe: true,
        domains: ["delivery"],
        stateFormat: "compact-v2",
      });
    }
    let latest = baseCollection;
    for (let rev = 2; rev <= 6; rev++) {
      latest = { ...latest, k0: { ...latest.k0!, rev } };
      registry.commitValue(scope, "delivery", fact(latest, rev));
      await Promise.resolve();
    }
    // fast 设备在无积压下逐拍收到 5 次更新，而 slow 设备在积压门控下暂不封帧发送任何过渡修订
    expect(messages.filter(m => m.device === "fast")).toHaveLength(5);
    expect(messages.filter(m => m.device === "slow")).toHaveLength(0);

    // 积压排空后主动冲刷：slow 设备只收到唯一 1 条从 baseRevision=1 直达 revision=6 的增量！
    congested.delete("slow");
    subscriptions.flushDevice("slow");
    const slowMessages = messages.filter(m => m.device === "slow");
    expect(slowMessages).toHaveLength(1);
    const snap = slowMessages[0]!.message;
    if (snap.type !== "agent.state.snapshot") throw new Error("expected snapshot");
    expect(snap.domains[0]!.revision).toBe(6);
    expect(snap.domains[0]!.delta?.baseRevision).toBe(1);
    expect(applyStateDelta(baseCollection, snap.domains[0]!.delta!.operations)).toEqual(latest);

    // 即使持续积压不排空，最大合并延迟定时器（40ms）也会兜底强制冲刷，防止状态无限饿死
    congested.add("slow");
    const finalState = { ...latest, k1: { ...latest.k1!, rev: 7 } };
    registry.commitValue(scope, "delivery", fact(finalState, 7));
    await Promise.resolve();
    expect(messages.filter(m => m.device === "slow")).toHaveLength(1);
    await new Promise(resolve => setTimeout(resolve, 65));
    const afterTimer = messages.filter(m => m.device === "slow");
    expect(afterTimer).toHaveLength(2);
    const timerSnap = afterTimer[1]!.message;
    if (timerSnap.type !== "agent.state.snapshot") throw new Error("expected snapshot");
    expect(timerSnap.domains[0]!.revision).toBe(7);
    expect(timerSnap.domains[0]!.delta?.baseRevision).toBe(6);
    expect(applyStateDelta(latest, timerSnap.domains[0]!.delta!.operations)).toEqual(finalState);
    subscriptions.close();
  });
});
