import { describe, expect, it, vi } from "vitest";
import type { AgentCapabilityItem, AgentKind, RuntimeCommand, RuntimeMetadata } from "@orbis/protocol";
import { agyPermissionMetadata } from "./agy-permissions.js";
import { codexPermissionManagement, dshPermissionManagement } from "./permission-management.js";
import { WorkerControlLane, type WorkerPort, type WorkerSettings } from "./bot-worker-controls.js";

const itemId = "work";
const permission = { settingId: "sandbox", value: "workspaceWrite" };
function menuItem(name: string, values: string[]): AgentCapabilityItem {
  return { name, source: "builtin", argumentKind: "select", argumentRequired: true, optionCount: values.length,
    argument: { kind: "select", required: true, options: values.map(value => ({ value, label: value })) } };
}
function fixture(agentKind: AgentKind = "codex") {
  const lane = new WorkerControlLane();
  const target = { agentKind, runtimeId: "rt", sessionId: "ss", cwd: "/repo", watched: false, requireCurrent: vi.fn() };
  const live: RuntimeMetadata = { ...target, name: "test", hostname: "fixture", status: "running", currentTurnConfiguration: { turnId: "turn" },
    modelSelection: { model: "one", thinking: "low" },
    permissionManagement: codexPermissionManagement({ sandbox: "readOnly", approvalPolicy: "on-request" }) };
  const thinking = agentKind === "claude" ? "effort" : "thinking";
  const menu = { model: menuItem("model", ["one", "two"]), [thinking]: menuItem(thinking, ["low", "high"]) };
  const calls: { id: string; command: RuntimeCommand }[] = [];
  const ack = (id: string, status: "success" | "pending" | "failure" | "unconfirmed" = "success", runtime = "rt") =>
    lane.observe(runtime, { type: "command.result", commandId: id, status, ok: status === "success" || status === "pending" });
  const port: WorkerPort = { read: () => ({ live, menu }), send: (id, command) => { calls.push({ id, command }); ack(id, "pending"); return true; } };
  const run = (request: Omit<WorkerSettings, "itemId">, auth?: string) => lane.run(target, { itemId, ...request }, port, auth);
  return { target, lane, live, menu, calls, ack, port, run };
}

describe("Bot worker settings – native receipt plus readback", () => {
  it.each(["codex", "codexDesktop"] as const)("%s never changes this turn or accepts a pending/foreign receipt", async kind => {
    const f = fixture(kind);
    const request = { permission };
    const proposal = await f.run(request);
    expect(proposal.status).toBe("needs_confirmation");
    expect(f.calls).toHaveLength(0);
    const result = f.run(request, proposal.confirmationKey);
    const [{ id, command }] = f.calls as [typeof f.calls[number]];
    expect(command).toEqual({ type: "permissions.update", ...permission });
    expect((await f.run({ thinking: "high" })).status).toBe("failed");
    f.ack(id, "success", "elsewhere");
    f.ack("old");
    f.live.permissionManagement!.settings.find(s => s.id === "sandbox")!.currentValue = permission.value;
    f.ack(id);
    expect(await result).toMatchObject({ ok: true, status: "next_turn", interrupted: false, state: { currentTurn: { turnId: "turn" } } });
    expect(f.calls).toHaveLength(1);
  });

  it("interrupts only the authorized current turn and waits for both interrupted receipt and idle", async () => {
    const f = fixture();
    const req = { permission, timing: "immediate" } as const;
    const first = await f.run(req);
    expect(first.status).toBe("needs_interrupt");
    f.live.currentTurnConfiguration = { turnId: "other" };
    const fresh = await f.run(req, first.confirmationKey);
    expect(f.calls).toEqual([]);
    const result = f.run(req, fresh.confirmationKey);
    expect(f.calls[0]?.command).toEqual({ type: "stop" });
    f.ack(f.calls[0]!.id);
    await Promise.resolve();
    expect(f.calls).toHaveLength(1);
    f.live.status = "idle";
    f.live.currentTurnConfiguration = null;
    await vi.waitFor(() => expect(f.calls).toHaveLength(2));
    expect(f.calls[1]?.command).toEqual({ type: "permissions.update", ...permission });
    f.ack(f.calls[1]!.id, "failure");
    expect(await result).toMatchObject({ ok: false, status: "partial", interrupted: true });
    expect(f.calls).toHaveLength(2);
  });

  it("does not treat a bare stop acknowledgement or idle as an interrupted receipt", async () => {
    const f = fixture();
    const req = { permission, timing: "immediate" } as const;
    const result = f.run(req, (await f.run(req)).confirmationKey);
    f.live.status = "idle";
    f.live.currentTurnConfiguration = null;
    f.lane.observe("rt", { type: "command.result", commandId: f.calls[0]!.id, ok: true });
    expect(await result).toMatchObject({ status: "unconfirmed", interrupted: false });
    f.ack(f.calls[0]!.id);
    expect(f.calls).toHaveLength(1);
  });

  it("never resumes a stopped task after an uncertain stop or stale connection", async () => {
    const f = fixture();
    const req = { permission, timing: "immediate" } as const;
    const { confirmationKey } = await f.run(req);
    const result = f.run(req, confirmationKey);
    f.lane.invalidate("rt");
    f.ack(f.calls[0]!.id);
    expect((await result).status).toBe("unconfirmed");
    expect((await f.run(req, confirmationKey)).status).toBe("needs_interrupt");
    f.target.watched = true;
    expect((await f.run(req)).status).toBe("unsupported");
    expect(f.calls).toHaveLength(1);
  });

  it("uses AGY's immediate approval path without stopping; selections require idle", async () => {
    const f = fixture("agy");
    Object.assign(f.live, agyPermissionMetadata("ask"));
    const req = { permission: { settingId: "agy-tool-approval", value: "auto-edit" }, timing: "immediate" } as const;
    const { confirmationKey } = await f.run(req);
    const result = f.run(req, confirmationKey);
    Object.assign(f.live, agyPermissionMetadata("auto-edit"));
    f.ack(f.calls[0]!.id);
    expect(await result).toMatchObject({ status: "confirmed", interrupted: false });
    expect((await f.run({ thinking: "high" })).status).toBe("idle_required");
    expect(f.calls.map(x => x.command.type)).toEqual(["permissions.update"]);
  });

  it.each(["dsh", "dshDesktop"] as const)("uses %s preset and rejects disabled settings", async kind => {
    const f = fixture(kind);
    const req = { permission: { settingId: "permission-preset", value: "custom-choice" } };
    const options = [{ value: "custom-choice", label: "native" }];
    const facts = { profile: "custom-choice", sandbox: "read-only", approvalPolicy: "unknown" };
    f.live.permissionManagement = dshPermissionManagement(facts, options, true)!;
    expect((await f.run(req)).status).toBe("unsupported");
    f.live.permissionManagement = dshPermissionManagement(facts, options, false)!;
    const result = f.run(req, (await f.run(req)).confirmationKey);
    f.ack(f.calls[0]!.id);
    expect((await result).status).toBe("timing_unconfirmed");
  });

  it.each(["claude", "pi", "dsh", "opencode", "codex"] as const)("%s changes only native reasoning and checks the readback", async kind => {
    const f = fixture(kind);
    const result = f.run({ thinking: "highest" });
    expect(f.calls[0]!.command).toEqual({ type: "slash.execute", name: kind === "claude" ? "effort" : "thinking", args: "high" });
    f.live.modelSelection!.thinking = "high";
    f.ack(f.calls[0]!.id);
    expect(await result).toMatchObject({ ok: true, status: "next_turn", applied: { thinking: "high" } });
  });

  it("doesn't infer custom variants or silently downgrade on model changes", async () => {
    const f = fixture();
    expect((await f.run({ model: "on" })).ok).toBe(false);
    f.port.catalog = async () => ({ binding: "b", defaults: {}, permissions: [], models: [{ value: "two", label: "two", thinking: [{ value: "high", label: "High" }] }] });
    expect((await f.run({ model: "two" })).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
    delete f.port.catalog;
    const result = f.run({ model: "two", thinking: "highest" });
    f.live.modelSelection!.model = "two";
    f.menu.thinking = menuItem("thinking", ["vendor-auto", "low"]);
    f.ack(f.calls[0]!.id);
    expect(await result).toMatchObject({ status: "partial", applied: { model: "two" } });
    expect(f.calls).toHaveLength(1);
  });

  it("preserves a supported prior effort, but stops on stale menus, owner changes or unknown options", async () => {
    const f = fixture("opencode");
    const result = f.run({ model: "two" });
    f.live.modelSelection = { model: "two" };
    f.ack(f.calls[0]!.id);
    await vi.waitFor(() => expect(f.calls[1]?.command).toEqual({ type: "slash.execute", name: "thinking", args: "low" }));
    f.live.modelSelection.thinking = "low";
    f.ack(f.calls[1]!.id);
    expect(await result).toMatchObject({ applied: { model: "two", thinking: "low" } });
    f.port.read = () => ({ live: f.live });
    expect((await f.run({ thinking: "high" })).status).toBe("unconfirmed");
    const g = fixture();
    const req = { permission: { settingId: "approvals", value: "never" } };
    expect((await g.run(req)).status).toBe("unsupported");
    g.port.catalog = async () => ({ binding: "native", defaults: {}, permissions: [], models: [
      { value: "two", label: "two", thinking: [{ value: "high", label: "High" }] }] });
    const mismatch = g.run({ model: "two", thinking: "highest" });
    await vi.waitFor(() => expect(g.calls).toHaveLength(1));
    g.live.modelSelection = { model: "two", thinking: "low" };
    g.menu.thinking = menuItem("thinking", ["low"]);
    g.ack(g.calls[0]!.id);
    expect((await mismatch).status).toBe("partial");
    expect(g.calls).toHaveLength(1);
  });

  it.each(["openclaw", "kimiCode", "kimiCodeDesktop"] as const)("doesn't treat %s extension text or a missing menu as native", async kind => {
    const f = fixture(kind);
    f.menu.model.source = "extension";
    delete f.live.permissionManagement;
    expect((await f.run({})).state?.models).toEqual([]);
    expect((await f.run({ model: "one" })).status).toBe("unsupported");
    expect((await f.run({ permission })).status).toBe("unsupported");
    expect(f.calls).toHaveLength(0);
  });
  it("reports a pending Hermes turn, a missing readback, and an offline receipt without retry", async () => {
    const f = fixture("hermes");
    expect((await f.run({ model: "two" })).status).toBe("idle_required");
    f.live.status = "idle";
    f.live.currentTurnConfiguration = null;
    vi.useFakeTimers();
    try {
      const result = f.run({ model: "two" });
      f.ack(f.calls[0]!.id);
      await vi.advanceTimersByTimeAsync(2500);
      expect((await result).status).toBe("unconfirmed");
      const pending = f.run({ model: "two" });
      await vi.advanceTimersByTimeAsync(21_000);
      expect((await pending).status).toBe("unconfirmed");
      expect(f.calls).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
});
