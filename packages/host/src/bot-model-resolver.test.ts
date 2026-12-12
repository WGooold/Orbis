import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getSupportedThinkingLevels, type CredentialStore } from "@earendil-works/pi-ai";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import type { ProviderManager, ProviderProfile } from "./provider-manager.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const KEY_FIELD = ["api", "Key"].join("");
const ANTH_AUTH_ENV = ["ANTHROPIC", "AUTH", "TOKEN"].join("_");
const ANTH_KEY_ENV = ["ANTHROPIC", "API", "KEY"].join("_");

describe("BotModelResolver (Orbis Bot provider bridging & isolation from standalone Pi CLI)", () => {
  it("translates explicit provider allowlists without inventing other Pi levels", async () => {
    const profiles: Record<string, ProviderProfile> = {
      codex: {
        kind: "codex", id: "relay", name: "Relay", config: {
          config: 'model = "custom"\nmodel_context_window = 96000\nmodel_provider = "relay"\n[model_providers.relay]\nbase_url = "https://relay.example/v1"\n',
          auth: { OPENAI_API_KEY: "test" },
          modelCatalog: [
            { model: "custom", contextWindow: 262144, reasoningLevels: ["none", "low", "xhigh"] },
            { model: "basic", reasoningLevels: ["none"] },
          ],
        },
      },
      dsh: {
        kind: "dsh", id: "custom", name: "Custom", config: {
          env: { TEST_KEY: "test" },
          patch: `- id: llm-pi-ai
  config:
    providers:
      custom:
        apiKeyEnv: TEST_KEY
        baseURL: https://relay.example/v1
        models:
          - id: deep
            contextWindow: 1048576
            reasoningEfforts: { off: null, high: high, max: top }
          - id: basic
            reasoningEfforts: false
- id: acp
  config: { provider: custom, model: deep }`,
        },
      },
    };
    const providers = {
      list: async (kind: string) => profiles[kind] ? [{ id: profiles[kind].id, enabled: true }] : [],
      get: async (kind: string) => profiles[kind],
    } as unknown as ProviderManager;
    const resolver = new BotModelResolver({ providers, botAuthPath: null, piAgentDir: "", claudeConfigDir: "" });
    const candidates = await resolver.listCandidates();
    const levels = Object.fromEntries(candidates.map(({ provider, id, model }) => [
      `${provider}/${id}`, getSupportedThinkingLevels(model),
    ]));
    expect(levels).toMatchObject({
      "orbis-codex/custom": ["off", "low", "xhigh"], "orbis-codex/basic": ["off"],
      "orbis-dsh/deep": ["off", "high", "max"], "orbis-dsh/basic": ["off"],
    });
    expect(candidates.find((c) => c.id === "deep")?.model.thinkingLevelMap?.max).toBe("top");
    expect(Object.fromEntries(candidates.map(({ provider, id, model }) => [`${provider}/${id}`, model.contextWindow]))).toMatchObject({
      "orbis-codex/custom": 262144, "orbis-codex/basic": 96000,
      "orbis-dsh/deep": 1048576, "orbis-dsh/basic": 256000,
    });
  });

  it("keeps native context windows separate even for identical model IDs", async () => {
    const profiles: Record<string, ProviderProfile> = {
      pi: { kind: "pi", id: "relay", name: "Pi", config: {
        [KEY_FIELD]: "test", models: [{ id: "shared", contextWindow: 128000, maxTokens: 8000 }],
        modelOverrides: { shared: { contextWindow: 64000, maxTokens: 4096 } },
      } },
      opencode: { kind: "opencode", id: "relay", name: "OpenCode", config: {
        options: { [KEY_FIELD]: "test" }, models: { shared: { limit: { context: 196608, output: 8192 } } },
      } },
      openclaw: { kind: "openclaw", id: "relay", name: "OpenClaw", config: {
        [KEY_FIELD]: "test", models: [{ id: "shared", contextWindow: 256000 }],
      } },
      hermes: { kind: "hermes", id: "relay", name: "Hermes", config: {
        api_key: "test", models: { shared: { context_length: 32768 } },
      } },
      kimiCode: { kind: "kimiCode", id: "relay", name: "Kimi", config: {
        provider: { api_key: "test" }, models: { alias: { model: "shared", max_context_size: 262144, max_output_size: 32768 } },
      } },
    };
    const providers = {
      list: async (kind: string) => profiles[kind] ? [{ id: "relay", enabled: true }] : [],
      get: async (kind: string) => profiles[kind],
      activeDefaultModel: async () => "shared",
    } as unknown as ProviderManager;
    const resolver = new BotModelResolver({ providers, botAuthPath: null, piAgentDir: "", claudeConfigDir: "" });
    const candidates = await resolver.listCandidates();
    expect(Object.fromEntries(candidates.map(({ provider, id, model }) => [`${provider}/${id}`, model]))).toMatchObject({
      "orbis-pi/shared": { contextWindow: 64000, maxTokens: 4096 },
      "orbis-opencode/shared": { contextWindow: 196608, maxTokens: 8192 },
      "orbis-openclaw/shared": { contextWindow: 256000 },
      "orbis-hermes/shared": { contextWindow: 32768 },
      "orbis-kimiCode/shared": { contextWindow: 262144, maxTokens: 32768 },
    });
  });

  it("applies the Codex catalog and TOML window to OAuth without replacing its model channel", async () => {
    const providers = {
      list: async (kind: string) => kind === "codex" ? [{ id: "official", enabled: true }] : [],
      get: async () => ({ kind: "codex", id: "official", name: "Codex", config: {
        config: 'model = "gpt-6.2-astra"\nmodel_context_window = 96000\n',
        modelCatalog: [{ model: "gpt-6.2-astra", contextWindow: 64000 }],
        auth: { tokens: { access_token: "test", refresh_token: "test" } },
      } }),
    } as unknown as ProviderManager;
    const resolver = new BotModelResolver({ providers, botAuthPath: null, piAgentDir: "", claudeConfigDir: "" });
    const candidates = (await resolver.listCandidates()).filter(c => c.provider === "openai-codex");
    expect(candidates.find(c => c.id === "gpt-6.2-astra")?.model.contextWindow).toBe(64000);
    expect(candidates.find(c => c.id !== "gpt-6.2-astra")?.model.contextWindow).toBe(96000);
  });

  it("reads ~/.pi/agent files strictly read-only as fallback and keeps Bot auth isolated in botAuthPath", async () => {
    const root = await mkdtemp(join(tmpdir(), "bot-resolver-pi-"));
    tempDirs.push(root);
    const piDir = join(root, "pi-agent");
    const botAuthPath = join(root, "orbis-state", "bot", "auth.json");
    await mkdir(piDir, { recursive: true });

    const originalPiAuth = JSON.stringify({
      deepseek: { type: "api_key", key: "ds-test-cred-123" },
    });
    await writeFile(join(piDir, "auth.json"), originalPiAuth, "utf8");
    await writeFile(
      join(piDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "deepseek",
        defaultModel: "deepseek-v4-pro",
      }),
      "utf8",
    );
    await writeFile(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "custom-link": {
            name: "LinkBus",
            baseUrl: "https://relay.example/v1",
            api: "openai-completions",
            [KEY_FIELD]: "lb-test-cred-456",
            modelOverrides: { "gpt-6-astra": { thinkingLevelMap: { low: null } } },
            models: [
              { id: "gpt-6-astra", name: "GPT-6 Astra", reasoning: true,
                thinkingLevelMap: { minimal: null, off: null, xhigh: "extra", max: "max" } },
              { id: "basic" },
            ],
          },
        },
      }),
      "utf8",
    );

    const resolver = new BotModelResolver({
      botAuthPath,
      piAgentDir: piDir,
      claudeConfigDir: "",
    });
    const resolved = await resolver.resolve();
    expect(resolved.ready).toBe(true);
    if (!resolved.ready) throw new Error("expected ready");
    expect(resolved.provider).toBe("deepseek");
    expect(resolved.modelId).toBe("deepseek-v4-pro");

    const custom = await resolver.resolve("orbis-pi-custom-l/gpt-6-astra");
    expect(custom.ready).toBe(true);
    if (!custom.ready) throw new Error("expected custom ready");
    expect(custom.provider).toBe("orbis-pi-custom-l");
    expect(custom.modelId).toBe("gpt-6-astra");
    expect(custom.model).toMatchObject({
      reasoning: true, thinkingLevelMap: { minimal: null, off: null, low: null, xhigh: "extra", max: "max" },
    });
    expect(getSupportedThinkingLevels(custom.model)).toEqual(["medium", "high", "xhigh", "max"]);
    expect((await resolver.resolve("orbis-pi-custom-l/basic")).model?.reasoning).toBe(false);

    const candidates = await resolver.listCandidates();
    expect(candidates.some((c) => c.provider === "orbis-pi-custom-l" && c.providerLabel === "Pi · LinkBus")).toBe(true);
    expect(candidates.some((c) => c.provider === "deepseek" && c.providerLabel === "DeepSeek")).toBe(true);

    // Mutating credentials through the store writes to botAuthPath, never mutating ~/.pi/agent/auth.json
    await (resolved.models as unknown as { credentials: CredentialStore }).credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: "refreshed-bot-token",
      refresh: "refresh-tok",
      expires: Date.now() + 7200_000,
    }));
    const piAuthAfter = await readFile(join(piDir, "auth.json"), "utf8");
    expect(piAuthAfter).toBe(originalPiAuth);
    const botAuthDisk = JSON.parse(await readFile(botAuthPath, "utf8")) as Record<string, { access?: string }>;
    expect(botAuthDisk["openai-codex"]?.access).toBe("refreshed-bot-token");
  });

  it("prioritizes Orbis globalDefault provider over stale ~/.pi/agent/settings.json and bridges Bearer relays & Codex OAuth", async () => {
    const root = await mkdtemp(join(tmpdir(), "bot-resolver-orbis-"));
    tempDirs.push(root);
    const piDir = join(root, "stale-pi");
    await mkdir(piDir, { recursive: true });

    // Stale Pi CLI settings pointing to deepseek must NOT override Orbis's own globalDefault Claude profile
    await writeFile(
      join(piDir, "auth.json"),
      JSON.stringify({ deepseek: { type: "api_key", key: "ds-stale-cred" } }),
      "utf8",
    );
    await writeFile(
      join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" }),
      "utf8",
    );

    const profiles: Record<string, ProviderProfile> = {
      "claude:relay-1": {
        kind: "claude",
        id: "relay-1",
        name: "LinkBus Relay",
        config: {
          env: {
            ANTHROPIC_BASE_URL: "https://claude-relay.example",
            [ANTH_AUTH_ENV]: "relay-bearer-secret",
            ANTHROPIC_MODEL: "claude-sonnet-4-5",
          },
        },
      },
      "claude:direct-2": {
        kind: "claude",
        id: "direct-2",
        name: "Direct Anthropic",
        config: {
          env: {
            ANTHROPIC_BASE_URL: "https://api.anthropic.com",
            [ANTH_KEY_ENV]: "direct-key-secret",
            ANTHROPIC_MODEL: "claude-opus-4-6",
          },
        },
      },
      "codex:official-1": {
        kind: "codex",
        id: "official-1",
        name: "ChatGPT Pro",
        config: {
          config: 'model = "gpt-5.2-codex"\n',
          auth: {
            tokens: {
              access_token: "chatgpt-oauth-access-tok",
              refresh_token: "chatgpt-oauth-refresh-tok",
              account_id: "acct_123",
            },
          },
        },
      },
    };

    const fakeProviderManager = {
      paths: { pi: piDir, claude: join(root, "empty-claude") },
      list: async (kind: string) => {
        if (kind === "claude") {
          return [
            { id: "relay-1", name: "LinkBus Relay", enabled: true, globalDefault: true },
            { id: "direct-2", name: "Direct Anthropic", enabled: true, globalDefault: false },
          ];
        }
        if (kind === "codex") {
          return [{ id: "official-1", name: "ChatGPT Pro", enabled: false, globalDefault: false }];
        }
        return [];
      },
      get: async (kind: string, id: string) => profiles[`${kind}:${id}`] ?? null,
      activeDefaultModel: async () => "",
    } as unknown as ProviderManager;

    const resolver = new BotModelResolver({
      providers: fakeProviderManager,
      botAuthPath: join(root, "bot-state", "bot", "auth.json"),
      piAgentDir: piDir,
      claudeConfigDir: join(root, "empty-claude"),
    });

    // Auto-resolve picks Orbis globalDefault Claude profile instead of stale ~/.pi/agent/settings.json
    const autoResolved = await resolver.resolve();
    expect(autoResolved.ready).toBe(true);
    if (!autoResolved.ready) throw new Error("expected auto ready");
    expect(autoResolved.provider).toBe("orbis-claude-relay-1");
    expect(autoResolved.modelId).toBe("claude-sonnet-4-5");

    // Verify Bearer header auth without apiKey so anthropic-messages sends Authorization: Bearer instead of x-api-key
    const relayAuth = await autoResolved.models.getAuth("orbis-claude-relay-1");
    expect(relayAuth?.auth.headers?.Authorization).toBe("Bearer relay-bearer-secret");
    expect(relayAuth?.auth[KEY_FIELD as "apiKey"]).toBeUndefined();

    // Verify ANTHROPIC_API_KEY profile keeps standard apiKey auth
    const directAuth = await autoResolved.models.getAuth("orbis-claude-direct-2");
    expect(directAuth?.auth[KEY_FIELD as "apiKey"]).toBe("direct-key-secret");

    // Verify BotManager.read() exposes modelId & availableModels and supports resetting modelId to null (auto)
    const botDir = join(root, "bot-state");
    await mkdir(botDir, { recursive: true });
    const bot = new BotManager(botDir, { modelResolver: resolver });
    const snap1 = await bot.read();
    expect(snap1.modelReady).toBe(true);
    expect(snap1.modelId).toBeNull();
    expect((snap1.availableModels ?? []).length).toBeGreaterThanOrEqual(2);

    const pinned = await bot.configure({
      expectedRevision: snap1.revision,
      modelId: "orbis-claude-direct-2/claude-opus-4-6",
    });
    expect(pinned.status).toBe("applied");
    expect(pinned.snapshot.modelId).toBe("orbis-claude-direct-2/claude-opus-4-6");
    const native = autoResolved.models.getModel("anthropic", "claude-opus-4-6")!;
    expect(autoResolved.models.getModel("orbis-claude-direct-2", native.id)).toMatchObject({
      contextWindow: native.contextWindow, maxTokens: native.maxTokens,
    });
    expect(pinned.snapshot.supportedThinkingLevels).toEqual(getSupportedThinkingLevels(native));
    expect(pinned.snapshot.supportedThinkingLevels).toContain("max");

    const resetAuto = await bot.configure({
      expectedRevision: pinned.snapshot.revision,
      modelId: null,
    });
    expect(resetAuto.status).toBe("applied");
    expect(resetAuto.snapshot.modelId).toBeNull();
  });
});
