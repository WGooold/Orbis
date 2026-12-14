import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BotManager, BotWorkerStartupError, type BotHostCallbacks } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";

// Pause exactly one atomic replacement, not reads or unrelated writers.
const io = vi.hoisted(() => ({ beforeRename: undefined as ((to: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async rename(...args: Parameters<typeof fs.rename>) {
      await io.beforeRename?.(String(args[1]));
      return fs.rename(...args);
    },
  };
});

function pauseRename(filename: string, fail = false) {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  io.beforeRename = async to => {
    if (basename(to) !== filename) return;
    io.beforeRename = undefined;
    enter();
    await resume;
    if (fail) throw new Error("ledger write failed");
  };
  return { entered, release };
}

describe("per-Bot project scope commit", () => {
  let root: string, ledgerPath: string, existing: string, first: string, second: string;
  let manager: BotManager;
  let revision: number;
  let faux: ReturnType<typeof fauxProvider>;
  let modelResolver: BotModelResolver;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "orbis-scope-commit-"));
    ledgerPath = join(root, "ledger.json");
    existing = join(root, "existing");
    first = join(root, "first");
    second = join(root, "second");
    await Promise.all([existing, first, second].map(d => mkdir(d)));
    faux = fauxProvider({ provider: "faux-scope", models: [{ id: "m1", name: "M1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    modelResolver = new BotModelResolver({ modelsFactory: () => models, preferredModelId: "faux-scope/m1" });
    manager = new BotManager(root, { ledgerPath, internalStatePath: join(root, "internal.json"), modelResolver });
    revision = (await manager.configure({ projectDirs: [existing] })).snapshot.revision;
  });
  afterEach(async () => {
    io.beforeRename = undefined;
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it.each(["SOUL.md", "MEMORY.md"])("does not lose a same-version append during a mixed %s edit", async filename => {
    const gate = pauseRename(filename);
    const mixed = manager.configure({
      expectedRevision: revision, projectDirs: [existing, first], soul: "edited soul", memory: "edited memory",
    });
    await gate.entered;
    const append = manager.configure({ expectedRevision: revision, projectDirs: [existing, second] });
    // Allow a non-serialized writer to finish before resuming the mixed edit.
    try { await Promise.race([append, delay(150)]); } finally { gate.release(); }
    const results = await Promise.all([mixed, append]);
    expect(results.map(r => r.status).sort()).toEqual(["applied", "conflict"]);
    const winner = results[0].status === "applied" ? first : second;
    expect(await manager.read()).toMatchObject({ revision: revision + 1, projectDirs: [existing, winner] });
  });

  function host() {
    let seq = 0;
    const sessions = [existing, first, existing, first].map((cwd, i) => ({
      agentKind: "claude" as const, sessionId: `sess-${i}`, runtimeId: `claude:${i}`,
      title: `Session ${i}`, cwd, status: "running",
    }));
    return {
      sessions, availableAgents: () => ["claude" as const], listSessions: vi.fn(async () => sessions),
      // Never start a real foreman turn when the status-update case enqueues an approval.
      foremanRuntimeStatus: () => "running" as const, submitForemanPrompt: vi.fn(async () => true),
      runtimeStatus: () => "idle" as const, sendPrompt: vi.fn(async () => true),
      activateSession: vi.fn(async () => {
        seq += 1;
        return { agentKind: "claude" as const, sessionId: `s-${seq}`, runtimeId: `claude:new-${seq}` };
      }),
      stopRuntime: vi.fn(async () => true), closeRuntime: vi.fn(async () => true),
    };
  }

  const watch = (bot: BotManager, i: number) => bot.watchExternalSession({ runtimeId: `claude:${i}`, watch: true });
  const dispatchProbe = async (bot: BotManager, repoPath: string, prompt = "noop") => {
    let text = "";
    let isError = false;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("dispatch_worker", { title: "scope probe", repoPath, agentKind: "claude", prompt })]),
      (ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") {
          isError = Boolean(last.isError);
          text = last.content[0]?.type === "text" ? last.content[0].text : "";
        }
        return fauxAssistantMessage([fauxText("ok")]);
      },
    ]);
    await bot.open({ prompt: `dispatch:${repoPath}` });
    const parsed = (() => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return { ok: false, error: text }; } })();
    return { isError, text, parsed };
  };

  // Simulate a legacy ledger whose scope was narrowed without refreshing its watches.
  async function coldLedger(...indices: number[]) {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [existing, first] });
    for (const i of indices) await watch(manager, i);
    const saved = JSON.parse(await readFile(ledgerPath, "utf8"));
    const original = (await manager.read()).items.find(i => i.sessionId === "sess-1")!;
    manager.dispose();
    await writeFile(ledgerPath, JSON.stringify({ ...saved, projectDirs: [existing] }));
    manager = new BotManager(root, { ledgerPath });
    cb.sessions[1]!.cwd = existing;
    cb.sessions[1]!.runtimeId = "claude:reconnected";
    cb.listSessions.mockImplementation(async () => {
      // BotFleet's listSessions re-enters the same manager to exclude owned targets.
      await manager.ownedTargetSet();
      return cb.sessions;
    });
    return { cb, original };
  }

  it("cold load checks identity and live cwd before pruning, then persists only the B→A watch", async () => {
    const { cb, original } = await coldLedger(0, 1, 2, 3);
    cb.sessions[0]!.cwd = first; // A→B
    cb.sessions[2]!.sessionId = "different-session"; // reused runtime in A
    // sess-3 is still in B.
    const expected = { id: original.id, agentKind: "claude", sessionId: "sess-1",
      runtimeId: "claude:reconnected", cwd: existing, repoPath: existing };
    manager.attachHost(cb);
    const snapshots = await Promise.all([manager.read(), manager.read(), manager.read()]);
    for (const snapshot of snapshots) {
      expect(snapshot).toMatchObject({ projectDirs: [existing], items: [expected] });
      expect(snapshot.deskDigest?.externalSessions.filter(s => s.watched).map(s => s.runtimeId)).toEqual([expected.runtimeId]);
    }
    const saved = JSON.parse(await readFile(ledgerPath, "utf8"));
    expect(saved.items).toMatchObject([expected]);
    manager.dispose();
    manager = new BotManager(root, { ledgerPath });
    manager.attachHost(cb);
    expect(await manager.read()).toMatchObject({ revision: saved.revision, items: saved.items });
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
    expect(cb.sendPrompt).not.toHaveBeenCalled();
  });

  it("cold load defers an unverifiable watch across warmup, unrelated saves and partial Host data", async () => {
    const { cb, original } = await coldLedger(1);
    await manager.warmup();
    expect((await manager.read()).items).toEqual([]);
    cb.listSessions.mockRejectedValue(new Error("Host starting"));
    manager.attachHost(cb);
    const renamed = await manager.configure({ name: "Kept" });
    expect(renamed.snapshot).toMatchObject({ items: [], projectDirs: [existing], name: "Kept" });
    cb.listSessions.mockResolvedValue([cb.sessions[0]!]);
    expect((await manager.read()).items).toEqual([]);
    cb.listSessions.mockResolvedValue([{ ...cb.sessions[1]!, cwd: "" }]);
    expect((await manager.read()).items).toEqual([]);
    expect(JSON.parse(await readFile(ledgerPath, "utf8"))).toMatchObject({ name: "Kept", items: [original] });
    cb.listSessions.mockResolvedValue(cb.sessions);
    await manager.observeRuntimeUpdate({ ...cb.sessions[1]!, status: "running" });
    const expected = { id: original.id, runtimeId: "claude:reconnected", cwd: existing, repoPath: existing };
    expect(JSON.parse(await readFile(ledgerPath, "utf8")).items).toMatchObject([expected]);
    manager.dispose();
    manager = new BotManager(root, { ledgerPath });
    manager.attachHost(cb);
    expect(await manager.read()).toMatchObject({ name: "Kept", items: [expected] });
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it("cold load waits for a native identity instead of trusting the Host runtime-id fallback", async () => {
    const { cb, original } = await coldLedger(0, 1);
    manager.attachHost(cb);
    cb.listSessions.mockResolvedValue([]);
    expect((await manager.read()).items).toEqual([]);
    // HostService supplies sessionId = runtimeId until the native session is known.
    cb.listSessions.mockResolvedValue([cb.sessions[0]!, { ...cb.sessions[1]!, runtimeId: "claude:1", sessionId: "claude:1" }]);
    expect((await manager.read()).items).toMatchObject([{ sessionId: "sess-0" }]);
    // Two possible new runtimes for one native identity are not a verified move.
    cb.listSessions.mockResolvedValue([...cb.sessions, { ...cb.sessions[1]!, runtimeId: "claude:other", cwd: first }]);
    expect((await manager.read()).items).toMatchObject([{ sessionId: "sess-0" }]);
    await manager.configure({ name: "Still pending" });
    expect(JSON.parse(await readFile(ledgerPath, "utf8")).items).toMatchObject([original, { sessionId: "sess-0" }]);
    manager.dispose();
    manager = new BotManager(root, { ledgerPath });
    cb.listSessions.mockResolvedValue(cb.sessions);
    manager.attachHost(cb);
    expect((await manager.read()).items).toMatchObject([
      { id: original.id, runtimeId: "claude:reconnected", cwd: existing }, { sessionId: "sess-0" },
    ]);
  });

  it("cold load honors an explicit unwatch even before Host attaches", async () => {
    const { cb } = await coldLedger(0, 1);
    expect((await manager.watchExternalSession({ runtimeId: "claude:0", watch: false })).status).toBe("applied");
    manager.dispose();
    manager = new BotManager(root, { ledgerPath });
    manager.attachHost(cb);
    expect((await manager.read()).items).toMatchObject([{ sessionId: "sess-1" }]);
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it("cold load keeps the restricted scope and retries failed reconciliation without leaking uncommitted watches", async () => {
    const { cb, original } = await coldLedger(0, 1);
    cb.sessions[0]!.cwd = first;
    manager.attachHost(cb);
    const before = await readFile(ledgerPath, "utf8");
    const gate = pauseRename("ledger.json", true);
    const reads = Promise.all([manager.read(), manager.read()]);
    await gate.entered;
    try { expect(await readFile(ledgerPath, "utf8")).toEqual(before); } finally { gate.release(); }
    for (const snapshot of await reads) {
      expect(snapshot).toMatchObject({ projectDirs: [existing], items: [] });
      expect(snapshot.deskDigest?.externalSessions.some(s => s.watched)).toBe(false);
    }
    expect(await readFile(ledgerPath, "utf8")).toEqual(before);
    const expected = { id: original.id, runtimeId: "claude:reconnected", cwd: existing };
    expect((await manager.read()).items).toMatchObject([expected]);
    expect(JSON.parse(await readFile(ledgerPath, "utf8")).items).toMatchObject([expected]);
    manager.dispose();
    manager = new BotManager(root, { ledgerPath });
    manager.attachHost(cb);
    expect((await manager.read()).items).toMatchObject([expected]);
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it.each([false, true])("admits concurrent watches under the committed scope only (rename fails=%s)", async fail => {
    const cb = host();
    cb.sessions[2]!.cwd = join(existing, "nested");
    await mkdir(cb.sessions[2]!.cwd);
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [existing, first] });
    await watch(manager, 0);
    const prior = (await watch(manager, 1)).snapshot;
    const oldOutside = prior.items.find(i => i.runtimeId === "claude:1")!;
    const gate = pauseRename("ledger.json", fail);
    const edit = manager.configure({ expectedRevision: prior.revision, projectDirs: [existing] });
    const checked = fail ? expect(edit).rejects.toThrow("ledger write failed") : expect(edit).resolves.toMatchObject({ status: "applied" });
    await gate.entered;
    cb.listSessions.mockClear();
    const inside = watch(manager, 2);
    const outside = watch(manager, 3);
    const rename = manager.configure({ name: "Kept" });
    try {
      await vi.waitFor(() => expect(cb.listSessions.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(await manager.read()).toMatchObject({ revision: prior.revision, projectDirs: [existing, first], items: prior.items });
    } finally { gate.release(); }
    await checked;
    expect((await inside).status).toBe("applied");
    expect((await outside).status).toBe(fail ? "applied" : "error");
    await rename;
    const ids = (fail ? [0, 1, 2, 3] : [0, 2]).map(i => `claude:${i}`);
    const restored = new BotManager(root, { ledgerPath, modelResolver });
    restored.attachHost(cb);
    try {
      for (const bot of [manager, restored]) {
        const snapshot = await bot.read();
        expect(snapshot).toMatchObject({ name: "Kept", revision: prior.revision + 3, projectDirs: fail ? [existing, first] : [existing] });
        expect(snapshot.items.map(i => i.runtimeId).sort()).toEqual(ids);
        expect(snapshot.deskDigest?.externalSessions.filter(s => s.watched).map(s => s.runtimeId).sort()).toEqual(ids);
        if (!fail) {
          expect((await watch(bot, 1)).status).toBe("error");
          const blocked = await dispatchProbe(bot, first);
          expect(blocked.parsed.ok).toBe(false);
          expect(String(blocked.parsed.error)).toMatch(/管辖范围/);
          expect((await bot.handleControl({ itemId: oldOutside.id, action: "stop_worker" })).status).toBe("already_resolved");
        }
      }
      const allowed = await dispatchProbe(restored, fail ? first : existing);
      expect(allowed.parsed.ok).toBe(true);
    } finally { restored.dispose(); }
    expect(cb.closeRuntime).not.toHaveBeenCalled();
    expect(cb.stopRuntime).not.toHaveBeenCalled();
  });

  it("detaches an earlier watch atomically when all workspaces narrows, including on legacy reload", async () => {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [] });
    const gate = pauseRename("ledger.json");
    const pending = watch(manager, 1);
    await gate.entered;
    const edit = manager.configure({ projectDirs: [existing] });
    try { expect((await manager.read()).items).toEqual([]); } finally { gate.release(); }
    expect((await pending).status).toBe("applied");
    const narrowed = (await edit).snapshot;
    expect(narrowed.items).toEqual([]);
    const saved = JSON.parse(await readFile(ledgerPath, "utf8"));
    expect(saved.items).toEqual([]);
    saved.items = [{ id: "old", origin: "watched", runtimeId: "claude:1", cwd: first, repoPath: first }];
    await writeFile(ledgerPath, JSON.stringify(saved));
    const restored = new BotManager(root, { ledgerPath, modelResolver });
    restored.attachHost(cb);
    try {
      expect((await restored.read()).items).toEqual([]);
      expect((await watch(restored, 1)).status).toBe("error");
      const blocked = await dispatchProbe(restored, first);
      expect(blocked.parsed.ok).toBe(false);
      expect(String(blocked.parsed.error)).toMatch(/管辖范围/);
    } finally { restored.dispose(); }
    expect(cb.closeRuntime).not.toHaveBeenCalled();
    expect(cb.stopRuntime).not.toHaveBeenCalled();
  });

  it.each([false, true])("rechecks a pending approval after scope commit or rollback (fail=%s)", async fail => {
    const cb = host();
    cb.sessions[1]!.status = "needs_you";
    let entered!: () => void, release!: () => void;
    const listing = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const respondApproval = vi.fn(async () => ({ ok: true }));
    manager.attachHost({
      ...cb, respondApproval,
      listApprovals: async () => {
        entered();
        await resume;
        return [{ ...cb.sessions[1]!, requestId: "approval-1", extensionId: "confirm", kind: "confirm" as const }];
      },
    });
    await manager.configure({ projectDirs: [existing, first] });
    const item = (await watch(manager, 1)).snapshot.items[0]!;
    const reply = manager.respondPendingAction({ itemId: item.id, actionRequestId: "approval-1", decision: "approve_once" });
    await listing;
    if (fail) pauseRename("ledger.json", true).release();
    const edit = manager.configure({ projectDirs: [existing] });
    try {
      if (fail) await expect(edit).rejects.toThrow("ledger write failed");
      else await expect(edit).resolves.toMatchObject({ status: "applied" });
    } finally { release(); }
    expect((await reply).status).toBe(fail ? "applied" : "already_resolved");
    expect(respondApproval).toHaveBeenCalledTimes(fail ? 1 : 0);
    expect(cb.sendPrompt).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it("does not admit an out-of-scope dispatch across a narrowing", async () => {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [] });
    const gate = pauseRename("ledger.json");
    const edit = manager.configure({ projectDirs: [existing] });
    await gate.entered;
    const stale = dispatchProbe(manager, first);
    gate.release();
    await edit;
    const staleRes = await stale;
    expect(staleRes.parsed.ok).toBe(false);
    expect(String(staleRes.parsed.error)).toMatch(/管辖范围/);
    expect(cb.activateSession).not.toHaveBeenCalled();
    const allowed = await dispatchProbe(manager, existing);
    expect(allowed.parsed.ok).toBe(true);
    expect(allowed.parsed.cwd).toBe(existing);
    const restored = new BotManager(root, { ledgerPath, modelResolver });
    restored.attachHost(cb);
    try {
      const blocked = await dispatchProbe(restored, first);
      expect(blocked.parsed.ok).toBe(false);
      expect(String(blocked.parsed.error)).toMatch(/管辖范围/);
    } finally { restored.dispose(); }
  });

  it("keeps a concurrent in-scope status update and detaches a moved watcher without closing it", async () => {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [] });
    const item = (await watch(manager, 0)).snapshot.items[0]!;
    expect((await manager.handleControl({ itemId: item.id, action: "stop_worker" })).status).toBe("error");
    const gate = pauseRename("ledger.json");
    const edit = manager.configure({ projectDirs: [existing] });
    await gate.entered;
    const update = manager.observeRuntimeUpdate({ runtimeId: "claude:0", cwd: existing, status: "running", pendingPrompt: "Confirm" });
    gate.release();
    await Promise.all([edit, update]);
    const restored = new BotManager(root, { ledgerPath });
    try {
      expect((await restored.read()).items).toMatchObject([{ id: item.id, status: "needs_you", pendingPrompt: "Confirm", pendingAction: { title: "Confirm" } }]);
    } finally { restored.dispose(); }
    cb.sessions[0]!.cwd = first;
    await manager.observeRuntimeUpdate({ runtimeId: "claude:0", cwd: first, status: "running" });
    expect((await manager.read()).items).toEqual([]);
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses the latest trusted session directory for B→A and A→B (rename fails=%s)", async fail => {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [existing, first] });
    await watch(manager, 0);
    await watch(manager, 1);
    cb.sessions[0]!.cwd = first;
    cb.sessions[1]!.cwd = existing;
    cb.sessions[1]!.runtimeId = "claude:reconnected";
    for (const s of cb.sessions.slice(0, 2)) await manager.observeRuntimeUpdate({ ...s, status: "running" });
    const before = (await manager.read()).items;
    expect(before).toMatchObject([
      { sessionId: "sess-1", runtimeId: "claude:reconnected", cwd: existing, repoPath: existing },
      { sessionId: "sess-0", cwd: first, repoPath: first },
    ]);
    const gate = pauseRename("ledger.json", fail);
    const edit = manager.configure({ projectDirs: [existing] });
    const checked = fail ? expect(edit).rejects.toThrow("ledger write failed") : expect(edit).resolves.toMatchObject({ status: "applied" });
    await gate.entered;
    try { expect((await manager.read()).items).toEqual(before); } finally { gate.release(); }
    await checked;
    const restored = new BotManager(root, { ledgerPath });
    restored.attachHost(cb);
    try {
      for (const bot of [manager, restored]) {
        const snapshot = await bot.read();
        expect(snapshot.items).toEqual(fail ? before : before.slice(0, 1));
        expect(snapshot.projectDirs).toEqual(fail ? [existing, first] : [existing]);
      }
    } finally { restored.dispose(); }
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it.each([false, true])("reconciles live locations atomically without transferring a reused runtime (fail=%s)", async fail => {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [existing, first] });
    for (const i of [0, 1, 2]) await watch(manager, i);
    cb.sessions[0]!.cwd = first;
    cb.sessions[1]!.cwd = existing;
    cb.sessions[2]!.sessionId = "unrelated";
    await manager.observeRuntimeUpdate({ runtimeId: "claude:2", sessionId: "unrelated", cwd: existing, status: "running" });
    const before = await manager.read();
    if (fail) {
      pauseRename("ledger.json", true).release();
      await expect(manager.configure({ projectDirs: [existing] })).rejects.toThrow("ledger write failed");
      expect(await manager.read()).toMatchObject({ items: before.items, revision: before.revision, projectDirs: [existing, first] });
      expect(JSON.parse(await readFile(ledgerPath, "utf8")).items).toEqual(before.items);
    }
    const narrowed = await manager.configure({ projectDirs: [existing] });
    expect(narrowed.snapshot.items).toMatchObject([{ sessionId: "sess-1", cwd: existing, repoPath: existing }]);
    expect(JSON.parse(await readFile(ledgerPath, "utf8")).items).toEqual(narrowed.snapshot.items);
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it("refuses a reused runtime while a new watch waits behind an unrelated commit", async () => {
    const cb = host();
    manager.attachHost(cb);
    const gate = pauseRename("ledger.json");
    const rename = manager.configure({ name: "Another name" });
    await gate.entered;
    cb.listSessions.mockClear();
    const pending = watch(manager, 0);
    try {
      await vi.waitFor(() => expect(cb.listSessions).toHaveBeenCalled());
      cb.sessions[0]!.sessionId = "reused";
    } finally { gate.release(); }
    await rename;
    expect((await pending).status).toBe("error");
    expect((await manager.read()).items).toEqual([]);
    expect(cb.closeRuntime).not.toHaveBeenCalled();
    expect(cb.stopRuntime).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("keeps a literal Unix backslash distinct from a directory separator", async () => {
    const literal = join(root, "existing\\child");
    const nested = join(existing, "child");
    await mkdir(literal);
    await mkdir(nested);
    const result = await manager.configure({ expectedRevision: revision, projectDirs: [literal, nested] });
    expect(result.status).toBe("applied");
    expect(result.snapshot.projectDirs).toEqual([literal, nested]);
  });

  it.each(["preflight", "narrow", "close failed", "start failed", "offline after creation", "internal failed", "write failed", "send failed", "existing", "ok"])("registers only a fresh authorized worker before handing off a task: %s", async mode => {
    execFileSync("git", ["init", "-q", "-b", "main", first]);
    execFileSync("git", ["-C", first, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "init"]);
    const cb = host();
    const worker = { agentKind: "claude" as const, sessionId: "worker-session", runtimeId: "claude:worker" };
    if (mode === "close failed") cb.closeRuntime.mockResolvedValue(false);
    const activateSession = vi.fn<BotHostCallbacks["activateSession"]>(async ({ requireCurrent }) => {
      if (["preflight", "narrow", "close failed"].includes(mode)) await manager.configure({ projectDirs: [existing] });
      if (mode === "preflight") requireCurrent!();
      if (mode === "start failed") throw new Error("native launch failed");
      if (mode === "offline after creation") throw new BotWorkerStartupError(worker.sessionId, null, new Error("offline"));
      if (mode === "internal failed") pauseRename("internal.json", true).release();
      if (mode === "write failed") pauseRename("ledger.json", true).release();
      if (mode === "existing") return cb.sessions[0]!;
      return worker;
    });
    let registeredToken: string | undefined;
    const sendPrompt = vi.fn<BotHostCallbacks["sendPrompt"]>(async ({ runtimeId }) => {
      const saved = JSON.parse(await readFile(ledgerPath, "utf8"));
      expect(saved.items).toMatchObject([{ runtimeId, sessionId: worker.sessionId }]);
      registeredToken = JSON.parse(await readFile(join(root, "internal.json"), "utf8")).itemMeta[saved.items[0].id]?.workerToken;
      return mode !== "send failed";
    });
    manager.attachHost({ ...cb, activateSession, sendPrompt });
    await manager.configure({ projectDirs: [existing, first] });
    const launch = await dispatchProbe(manager, first, "mock task");
    if (mode === "ok") {
      expect(launch.isError).toBe(false);
      expect(launch.parsed.ok).toBe(true);
    } else {
      expect(launch.isError || launch.parsed.ok === false).toBe(true);
    }
    expect(activateSession).toHaveBeenCalledOnce();
    expect(activateSession.mock.calls[0]![0].prompt).toBeUndefined();
    expect(sendPrompt).toHaveBeenCalledTimes(mode === "ok" || mode === "send failed" ? 1 : 0);
    if (mode === "ok" || mode === "send failed") {
      expect(registeredToken).toBeTruthy();
      expect(sendPrompt.mock.calls[0]![0].text).toContain("mock task");
    }
    if (mode === "internal failed" || mode === "write failed" || mode === "send failed") {
      expect(JSON.parse(await readFile(join(root, "internal.json"), "utf8")).itemMeta).toEqual({});
    } else if (mode !== "ok") {
      // A launch rejected before registration never creates the internal file.
      await expect(readFile(join(root, "internal.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (["narrow", "close failed", "internal failed", "write failed", "send failed"].includes(mode)) {
      expect(cb.closeRuntime).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(worker));
    } else expect(cb.closeRuntime).not.toHaveBeenCalled();
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    const restored = new BotManager(root, { ledgerPath, internalStatePath: join(root, "internal.json") });
    try {
      for (const bot of [manager, restored]) {
        const snapshot = await bot.read();
        expect(snapshot.items.filter(i => i.status === "running")).toHaveLength(mode === "ok" ? 1 : 0);
        if (mode === "offline after creation") expect(snapshot.items).toMatchObject([{ sessionId: worker.sessionId, runtimeId: null, branch: null, status: "failed" }]);
        if (mode === "close failed") expect(snapshot.items).toMatchObject([{ ...worker, status: "failed", branch: null }]);
      }
    } finally { restored.dispose(); }
  });

  it("does not duplicate watches or leak a failed detach, and widening cannot revive a revoked watch", async () => {
    const cb = host();
    manager.attachHost(cb);
    await manager.configure({ projectDirs: [] });
    const results = await Promise.all([watch(manager, 1), watch(manager, 1)]);
    expect(results.map(r => r.status).sort()).toEqual(["applied", "unchanged"]);
    pauseRename("ledger.json", true).release();
    await expect(manager.watchExternalSession({ runtimeId: "claude:1", watch: false })).rejects.toThrow("ledger write failed");
    expect((await manager.read()).items).toMatchObject([{ runtimeId: "claude:1" }]);
    await manager.configure({ projectDirs: [existing] });
    await manager.configure({ projectDirs: [] });
    const restored = new BotManager(root, { ledgerPath });
    restored.attachHost(cb);
    try {
      const snapshot = await restored.read();
      expect(snapshot.items).toEqual([]);
      expect(snapshot.deskDigest?.externalSessions.find(s => s.runtimeId === "claude:1")?.watched).toBe(false);
    } finally { restored.dispose(); }
    expect(cb.stopRuntime).not.toHaveBeenCalled();
    expect(cb.closeRuntime).not.toHaveBeenCalled();
  });

  it("rejects unknown and escaping cwd, and a failed watch does not leak to another write", async () => {
    const cb = host();
    manager.attachHost(cb);
    const alias = join(existing, "escape");
    await symlink(first, alias, "junction");
    cb.sessions[1]!.cwd = alias;
    expect((await watch(manager, 5)).status).toBe("error");
    expect((await watch(manager, 1)).status).toBe("error");
    const gate = pauseRename("ledger.json", true);
    const attempt = expect(watch(manager, 0)).rejects.toThrow("ledger write failed");
    await gate.entered;
    const unrelated = manager.configure({ name: "Retained" });
    gate.release();
    await attempt;
    await unrelated;
    const restored = new BotManager(root, { ledgerPath });
    try {
      for (const bot of [manager, restored]) expect(await bot.read()).toMatchObject({ name: "Retained", items: [] });
    } finally { restored.dispose(); }
  });
});
