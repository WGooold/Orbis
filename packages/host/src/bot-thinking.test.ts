import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type RuntimeEvent } from "@orbis/protocol";
import { BotFleetManager } from "./bot-fleet.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "orbis-bot-thinking-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const faux = fauxProvider({ provider: "test", models: [
    { id: "extended", reasoning: true }, { id: "narrow", reasoning: true }, { id: "plain" },
  ] });
  faux.getModel("extended")!.thinkingLevelMap = { off: null, xhigh: "extra", max: "maximum" };
  faux.getModel("narrow")!.thinkingLevelMap = { off: null, minimal: null, medium: null };
  const registry = createModels();
  registry.setProvider(faux.provider);
  const modelResolver = new BotModelResolver({ modelsFactory: () => registry });
  const manager = () => {
    const bot = new BotManager(dir, { modelResolver, autoReleaseMs: 0 });
    cleanup.push(() => bot.dispose());
    return bot;
  };
  return { manager, dir, ledger: join(dir, "orbis-bot.json"), modelResolver, faux, registry };
}

const extended = ["minimal", "low", "medium", "high", "xhigh", "max"];

describe("Bot model-native thinking", () => {
  it("does not offer phantom levels or erase a saved choice while no model is available", async () => {
    const { manager, registry, faux } = await setup();
    const bot = manager();
    await bot.configure({ thinkingLevel: "xhigh" });
    registry.deleteProvider("test");
    expect(await bot.read()).toMatchObject({ modelReady: false, supportedThinkingLevels: [] });
    expect((await bot.configure({ thinkingLevel: "medium" })).status).toBe("error");
    registry.setProvider(faux.provider);
    expect(await bot.read()).toMatchObject({ thinkingLevel: "xhigh", supportedThinkingLevels: extended });
  });

  it("restores max, keeps a supported choice, and clamps both new and live Agent requests", async () => {
    const { manager, ledger, faux } = await setup();
    const first = manager();
    expect(await first.read()).toMatchObject({ thinkingLevel: "medium", supportedThinkingLevels: extended });
    const saved = await first.configure({ thinkingLevel: "max" });
    expect(saved.status).toBe("applied");
    expect(JSON.parse(await readFile(ledger, "utf8")).thinkingLevel).toBe("max");
    first.dispose();
    const bot = manager();
    expect((await bot.read()).thinkingLevel).toBe("max");
    const calls: unknown[] = [];
    faux.setResponses(Array.from({ length: 4 }, () => (_ctx: unknown, opts: SimpleStreamOptions | undefined) => {
      calls.push(opts?.reasoning);
      return fauxAssistantMessage("ok");
    }));
    const prompt = async () => {
      const cfg = await bot.readIdentityConfig();
      await bot.coreEngine.setThinkingLevel(cfg.thinkingLevel);
      expect((await bot.coreEngine.prompt("hello")).ok).toBe(true);
    };
    await prompt();
    const switched = await bot.configure({ modelId: "test/narrow" });
    expect(switched.snapshot).toMatchObject({ supportedThinkingLevels: ["low", "high"], thinkingLevel: "high" });
    await prompt();
    expect((await bot.configure({ modelId: null })).snapshot.thinkingLevel).toBe("high");
    await bot.configure({ thinkingLevel: "minimal" });
    await prompt();
    expect((await bot.configure({ modelId: "test/plain" })).snapshot).toMatchObject({
      thinkingLevel: "off", supportedThinkingLevels: ["off"],
    });
    await prompt();
    expect(calls).toEqual(["max", "high", "minimal", undefined]);
    expect(JSON.parse(await readFile(ledger, "utf8")).thinkingLevel).toBe("off");
  });

  it("validates combined patches atomically and resolves old or invalid saved levels via Pi", async () => {
    const { manager, ledger, faux } = await setup();
    await writeFile(ledger, JSON.stringify({ revision: 3, modelId: "test/narrow", thinkingLevel: "medium" }));
    const bot = manager();
    // Native clamp prefers the next higher supported level rather than the first option.
    expect((await bot.read()).thinkingLevel).toBe("high");
    let sent: SimpleStreamOptions["reasoning"];
    faux.setResponses([(_, opts) => { sent = opts?.reasoning; return fauxAssistantMessage("ok"); }]);
    await bot.coreEngine.prompt("restored");
    expect(sent).toBe("high");
    const result = await bot.configure({ modelId: "test/extended", thinkingLevel: "max" });
    expect(result.status).toBe("applied");
    const rejected = await bot.configure({ name: "bad", modelId: "test/plain", thinkingLevel: "max" });
    expect(rejected.status).toBe("error");
    expect(rejected.snapshot).toMatchObject({
      revision: result.snapshot.revision, name: result.snapshot.name, modelId: "test/extended", thinkingLevel: "max",
    });
    bot.dispose();
    await writeFile(ledger, JSON.stringify({ modelId: "test/extended", thinkingLevel: "bogus" }));
    expect((await manager().read()).thinkingLevel).toBe("medium");
  });

  it("publishes only selectable native levels and rejects stale /thinking commands after /model", async () => {
    const { manager, faux } = await setup();
    const bot = manager();
    const backend = new BotForemanBackend({ hostId: "test", resolveBotManager: async () => bot, listBotManagers: async () => [bot] });
    cleanup.push(() => backend.stop());
    const events: RuntimeEvent[] = [];
    let levels: string[] | undefined;
    backend.setEventSink((event) => {
      events.push(event);
      if (event.type === "runtime.capabilities") {
        levels = event.capabilities.commands.find((c) => c.name === "thinking")?.argument?.options?.map((o) => o.value);
      }
    });
    const online = await backend.ensureBotOnline();
    const send = async (name: string, args: string, ok = true) => {
      const commandId = `cmd-${events.length}`;
      backend.dispatchCommand(online!.runtimeId, commandId, { type: "slash.execute", name, args, messageId: commandId });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "command.result", commandId, ok })));
    };
    await vi.waitFor(() => expect(levels).toEqual(extended));
    await send("thinking", "max");
    expect(backend.directoryEntries()[0]).toMatchObject({
      model: { id: "extended" }, thinkingLevel: "max", modelSelection: { model: "auto", thinking: "max" },
    });
    let sent: SimpleStreamOptions["reasoning"];
    faux.setResponses([(_, opts) => { sent = opts?.reasoning; return fauxAssistantMessage("ok"); }]);
    await backend.submitPrompt(bot.botId, "test");
    await vi.waitFor(() => {
      expect(sent).toBe("max");
      expect(backend.runtimeStatus(bot.runtimeId)).toBe("idle");
    });
    await send("model", "test/narrow");
    await vi.waitFor(() => expect(levels).toEqual(["low", "high"]));
    await send("thinking", "max", false);
    expect(backend.directoryEntries()[0]).toMatchObject({
      model: { id: "narrow" }, thinkingLevel: "high", modelSelection: { model: "test/narrow", thinking: "high" },
    });
    await send("model", "test/plain");
    await vi.waitFor(() => expect(levels).toBeUndefined());
    expect(backend.directoryEntries()[0]?.modelSelection).toEqual({ model: "test/plain", thinking: "off" });
    await send("model", "auto");
    await vi.waitFor(() => expect(levels).toEqual(extended));
    expect(backend.directoryEntries()[0]?.modelSelection).toEqual({ model: "auto", thinking: "minimal" });
  });

  it("re-clamps an auto-mode auth retry and keeps snapshots aligned without overwriting the preference", async () => {
    const { manager, faux, registry } = await setup();
    const backup = fauxProvider({ provider: "backup", models: [{ id: "basic", reasoning: false }] });
    registry.setProvider(backup.provider);
    const bot = manager();
    await bot.configure({ thinkingLevel: "max" });
    const levels: unknown[] = [];
    faux.setResponses([(_, options) => {
      levels.push(options?.reasoning);
      throw new Error("401 Unauthorized");
    }]);
    backup.setResponses([(_, options) => {
      levels.push(options?.reasoning);
      return fauxAssistantMessage("ok");
    }]);
    expect((await bot.coreEngine.prompt("hello")).ok).toBe(true);
    expect(levels).toEqual(["max", undefined]);
    expect(await bot.read()).toMatchObject({ thinkingLevel: "off", supportedThinkingLevels: ["off"] });
    expect((await bot.readIdentityConfig()).thinkingLevel).toBe("max");
    expect((await bot.configure({ thinkingLevel: "high" })).status).toBe("error");
  });

  it("clamps template defaults but does not register a bot with an explicitly unsupported level", async () => {
    const { dir, modelResolver } = await setup();
    const fleet = new BotFleetManager(dir, { modelResolver, autoReleaseMs: 0 });
    cleanup.push(() => fleet.dispose());
    const failed = await fleet.create({ modelId: "test/plain", thinkingLevel: "max" });
    expect(failed.status).toBe("error");
    expect(await fleet.listSummaries()).toHaveLength(1);
    const created = await fleet.create({ modelId: "test/plain" });
    expect(created.snapshot).toMatchObject({ thinkingLevel: "off", supportedThinkingLevels: ["off"] });
  });
});
