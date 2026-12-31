import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BUILT_IN_AGENT_KINDS, type AgentKind } from "@orbis/protocol";
import { AgentBatchConfirmationRequired, AgentEnablementController, AgentEnablementStore, AgentLifecycleRegistry, type AgentLifecycleLease } from "./agent-enablement.js";

const directories: string[] = [];
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "orbis-agent-enablement-"));
  directories.push(path);
  return path;
}
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

// Catalog rows are exhaustive, and an installed or newly added Agent is not implicitly enabled.
it("persists an all-off baseline for every known source", async () => {
  const path = await directory();
  const snapshot = await new AgentEnablementStore(path).read();
  expect(snapshot.agents.map(row => row.kind).sort()).toEqual([...BUILT_IN_AGENT_KINDS].sort());
  expect(snapshot.agents.map(row => row.kind).slice(0, 5)).toEqual(["codex", "codexDesktop", "claude", "dsh", "dshDesktop"]);
  expect(Object.fromEntries(snapshot.agents.filter(row => row.kind.endsWith("Desktop")).map(row => [row.kind, row.label]))).toEqual({
    codexDesktop: "Codex Desktop", dshDesktop: "DeepSeek Desktop", kimiCodeDesktop: "Kimi Code Desktop", agyDesktop: "Antigravity Desktop",
  });
  expect(snapshot.agents.find(row => row.kind === "geminiWeb")?.label).toBe("Gemini Web");
  expect(snapshot.agents.every(row => !row.enabled)).toBe(true);
  const reconsider = vi.fn(async () => ({ openclaw: true }));
  expect(await new AgentEnablementStore(path, reconsider).read()).toEqual(snapshot);
  expect(reconsider).not.toHaveBeenCalled();
});

// A stale write from a different client must not commit over a newer Host revision.
it("serializes competing changes and returns committed state on conflict and repeat", async () => {
  const path = await directory();
  const store = new AgentEnablementStore(path, async () => ({ codex: false, claude: true }));
  const [accepted, stale] = await Promise.all([
    store.set({ kind: "pi", enabled: true, expectedRevision: 0 }),
    store.set({ kind: "openclaw", enabled: true, expectedRevision: 0 }),
  ]);
  expect(accepted.status).toBe("applied");
  expect(stale).toEqual({ status: "conflict", snapshot: accepted.snapshot });
  expect(await store.set({ kind: "pi", enabled: true, expectedRevision: 0 })).toEqual({ status: "unchanged", snapshot: accepted.snapshot });
  expect(await new AgentEnablementStore(path).read()).toEqual(accepted.snapshot);
  expect(accepted.snapshot.agents.filter(row => row.enabled).map(row => row.kind).sort()).toEqual(["claude", "pi"]);
});

// AGENT-DIAL-01: no reviewed or idle source moves before a single atomic batch commit.
it("reviews the whole desktop selection again if the affected work changes", async () => {
  const path = await directory();
  const publish = vi.fn();
  const controller = new AgentEnablementController(new AgentEnablementStore(path, async () => ({ pi: true, claude: true, codex: true })), publish);
  const initial = await controller.read();
  const work = new Map<AgentKind, { token: string; sessions: string[] }>([
    ["pi", { token: "a".repeat(64), sessions: ["Pi task"] }], ["claude", { token: "b".repeat(64), sessions: ["Claude task"] }],
  ]);
  const inspect = (kind: AgentKind, revision: number, scope: string) => {
    expect(scope).toBe('desktop:batch:["claude","codex","pi"]');
    const item = work.get(kind);
    return item && { ...item, kind, revision, total: item.sessions.length };
  };
  const batch = { kinds: ["pi", "claude", "codex"], enabled: false, expectedRevision: 0 };
  await expect(controller.setBatch(batch, inspect)).rejects.toBeInstanceOf(AgentBatchConfirmationRequired);
  const tokens = { pi: "a".repeat(64), claude: "b".repeat(64) };
  work.set("claude", { token: "c".repeat(64), sessions: ["Replacement task"] });
  await expect(controller.setBatch({ ...batch, reviews: tokens }, inspect)).rejects.toMatchObject({ reviews: [
    { kind: "pi", sessions: ["Pi task"] }, { kind: "claude", sessions: ["Replacement task"] },
  ] });
  expect(await controller.read()).toEqual(initial);
  expect(publish).toHaveBeenCalledTimes(1);
  await expect(controller.setBatch({ ...batch, confirmDisable: true }, inspect)).rejects.toThrow();
  const accepted = await controller.setBatch({ ...batch, reviews: { ...tokens, claude: "c".repeat(64) } }, inspect);
  expect(accepted).toMatchObject({ status: "applied", snapshot: { revision: 1 } });
  expect(accepted.snapshot.agents.every(row => !row.enabled)).toBe(true);
  expect(await new AgentEnablementStore(path).read()).toEqual(accepted.snapshot);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(await controller.setBatch({ ...batch, enabled: true }, inspect)).toEqual({ status: "conflict", snapshot: accepted.snapshot });
});

// An older Host must not erase a newer source's stored preference on a downgrade.
it("preserves unknown choices but never routes or displays them", async () => {
  const path = await directory();
  const file = join(path, "agent-enablement.json");
  await writeFile(file, JSON.stringify({ version: 1, revision: 8, choices: { futureAgent: true } }));
  const store = new AgentEnablementStore(path);
  expect((await store.read()).agents.every(row => !row.enabled)).toBe(true);
  await expect(store.set({ kind: "futureAgent", enabled: true, expectedRevision: 8 })).rejects.toThrow();
  await store.set({ kind: "pi", enabled: true, expectedRevision: 8 });
  expect(JSON.parse(await readFile(file, "utf8")).choices).toEqual({ futureAgent: true, pi: true });
});

// Neither a corrupt record nor a failed save can activate a backend or advertise success.
it("fails closed on load and leaves the applied policy intact on failed save", async () => {
  const path = await directory();
  const file = join(path, "agent-enablement.json");
  await writeFile(file, "invalid");
  const publish = vi.fn();
  const controller = new AgentEnablementController(new AgentEnablementStore(path), publish);
  await expect(controller.read()).rejects.toThrow();
  expect(controller.allows("pi")).toBe(false);
  expect(publish).not.toHaveBeenCalled();
  await rm(file);
  await controller.read();
  await rm(file);
  await mkdir(file); // Make atomic rename deterministically fail, even under an unrestricted test user.
  await expect(controller.set({ kind: "pi", enabled: true, expectedRevision: 0 })).rejects.toThrow();
  expect(controller.allows("pi")).toBe(false);
  expect((await controller.read()).revision).toBe(0);
  expect(publish).toHaveBeenCalledTimes(1);
});

// Disable/re-enable must not admit a late attach from the first generation or disturb siblings.
it("invalidates only the lease belonging to the changed Agent", async () => {
  const path = await directory();
  const publish = vi.fn();
  const controller = new AgentEnablementController(new AgentEnablementStore(path, async () => ({ codex: true, codexDesktop: true })), publish);
  expect(controller.lease("codex")).toBeUndefined();
  await controller.read();
  const terminal = controller.lease("codex")!;
  const desktop = controller.lease("codexDesktop")!;
  await controller.set({ kind: "codexDesktop", enabled: false, expectedRevision: 0 });
  expect(controller.lease("codexDesktop")).toBeUndefined();
  expect(desktop.signal.aborted).toBe(true);
  await controller.set({ kind: "codexDesktop", enabled: true, expectedRevision: 1 });
  expect(desktop.isCurrent()).toBe(false);
  expect(controller.lease("codexDesktop")?.isCurrent()).toBe(true);
  expect(terminal.isCurrent()).toBe(true);
  expect(terminal.signal.aborted).toBe(false);
  expect(publish.mock.calls.map(([snapshot]) => snapshot.revision)).toEqual([0, 1, 2]);
});

// An off/on change must release the old connection before starting a new one, without blocking peers.
it("serializes start and stop only for the affected source and separates pause from preference", async () => {
  const store = new AgentEnablementStore(await directory(), async () => ({ codex: true }));
  const events: string[] = [];
  let resolvePending!: () => void;
  const pending = new Promise<void>(resolve => { resolvePending = resolve; });
  let firstLease: AgentLifecycleLease | undefined;
  const failures = vi.fn();
  const registry = new AgentLifecycleRegistry({
    codex: {
      async start(lease) {
        events.push("codex:start");
        if (firstLease === undefined) { firstLease = lease; await pending; }
        if (lease.isCurrent()) events.push("codex:publish");
      },
      async stop() { events.push("codex:stop"); },
    },
    pi: {
      async start() { events.push("pi:start"); },
      async stop() { events.push("pi:stop"); },
    },
  }, failures);
  const initial = await store.read();
  await registry.reconcile(initial, false);
  expect(events).toEqual([]);
  const opening = registry.reconcile(initial, true);
  const off = await store.set({ kind: "codex", enabled: false, expectedRevision: 0 });
  const closing = registry.reconcile(off.snapshot, true);
  expect(firstLease?.signal.aborted).toBe(true);
  const pi = await store.set({ kind: "pi", enabled: true, expectedRevision: 1 });
  const withPi = registry.reconcile(pi.snapshot, true);
  const on = await store.set({ kind: "codex", enabled: true, expectedRevision: 2 });
  const reopening = registry.reconcile(on.snapshot, true);
  expect(events).toEqual(["codex:start", "pi:start"]);
  resolvePending();
  await Promise.all([opening, closing, withPi, reopening]);
  expect(events).toEqual(["codex:start", "pi:start", "codex:stop", "codex:start", "codex:publish"]);
  await registry.reconcile(on.snapshot, false);
  expect(events.slice(-2)).toEqual(["pi:stop", "codex:stop"]);
  expect(await store.read()).toEqual(on.snapshot);
  expect(failures).not.toHaveBeenCalled();
});
