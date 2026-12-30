import { spawn } from "node:child_process";
import {
  link,
  mkdtemp,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderManager,
  publishProviderLockFile,
  unlockProviderLockFile,
  type LockFsOps,
  type ProviderHooks,
} from "./provider-manager.js";
import { applyProviderFields, newProviderConfig, providerFields } from "./provider-form.js";
import { parseProviderRequest, providerResult } from "./provider-messages.js";
import { PROTOCOL_VERSION } from "@orbis/protocol";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture(hooks: ProviderHooks = {}) {
  const root = await mkdtemp(join(tmpdir(), "orbis-providers-")); roots.push(root);
  const paths = { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") };
  for (const path of Object.values(paths)) await mkdir(path);
  return { root, paths, manager: new ProviderManager(join(root, "state"), paths, hooks) };
}
const codex = (provider: string, key: string) => ({ auth: { OPENAI_API_KEY: key }, config: `model_provider = "${provider}"\nmodel = "test-model"\n[model_providers.${provider}]\nname = "${provider}"\nwire_api = "responses"\nbase_url = "https://example.com/v1"\n` });

describe("CC Switch provider configuration semantics", () => {
  it("preserves native Codex authentication when editing ordinary form fields", () => {
    for (const config of [
      { auth: { tokens: { access_token: "official-secret" } }, config: '# Official defaults\n[features]\nkeep = true\n' },
      { auth: { OPENAI_API_KEY: "saved-secret", future: true }, config: 'model_provider = "custom"\nmodel = "existing"\n[model_providers.custom]\nname = "Friendly"\nbase_url = "https://example.com/v1"\nenv_key = "CUSTOM_TOKEN"\n' },
    ]) {
      const fields = providerFields({ kind: "codex", id: "profile", name: "Profile", config });
      const next = applyProviderFields("codex", config, { ...fields, model: "updated" });
      expect(next.auth).toEqual(config.auth);
      expect(parseToml(String(next.config))).toEqual({ ...parseToml(config.config), model: "updated" });
      const catalogConfig = { ...config, modelCatalog: { models: [{ model: "existing", future: true }] } };
      const plainFields = providerFields({ kind: "codex", id: "profile", name: "Profile", config: catalogConfig });
      delete plainFields.catalog;
      const withoutCatalogEditor = applyProviderFields("codex", catalogConfig, { ...plainFields, model: "updated" });
      expect(withoutCatalogEditor.modelCatalog).toEqual(catalogConfig.modelCatalog);
    }
    const config = { auth: null, config: "" };
    const fields = providerFields({ kind: "codex", id: "official", name: "Official", config });
    expect(applyProviderFields("codex", config, fields).auth).toBeNull();
    expect(parseToml(String(applyProviderFields("codex", config, fields).config))).toEqual({});
  });
  it("persists catalog order without changing native activation and rejects stale reorder snapshots", async () => {
    const { manager, paths, root } = await fixture();
    for (const id of ["a", "b", "c"]) await manager.save("pi", id, id, { models: [{ id }] }, true);
    const native = await readFile(join(paths.pi, "models.json"), "utf8");
    expect((await manager.reorder("pi", ["c", "a", "b"])).map(p => p.id)).toEqual(["c", "a", "b"]);
    expect((await new ProviderManager(join(root, "state"), paths).list("pi")).map(p => p.id)).toEqual(["c", "a", "b"]);
    expect(await readFile(join(paths.pi, "models.json"), "utf8")).toBe(native);
    const stored = await readFile(join(root, "state", "providers.json"), "utf8");
    for (const ids of [["a", "a", "c"], ["a", "b"], ["a", "b", "missing"]]) await expect(manager.reorder("pi", ids)).rejects.toThrow("列表已变化");
    expect(await readFile(join(root, "state", "providers.json"), "utf8")).toBe(stored);
    expect((await manager.copy("pi", "a")).map(p => p.id)).toEqual(["c", "a", "a-copy", "b"]);
  });
  it("round-trips routing form options and rejects malformed overrides before saving", () => {
    const config = { ...codex("custom", "key"), apiFormat: "openai_chat", isFullUrl: true, promptCacheRouting: "disabled", codexChatReasoning: { supportsThinking: false, supportsEffort: true, thinkingParam: "none", effortParam: "reasoning.effort", effortValueMode: "openrouter" }, requestOverrides: { body: { service_tier: "priority" }, headers: { "x-custom": "kept" } }, chatOptions: { supportsStrictMode: false }, future: { value: 42 } };
    const fields = providerFields({ kind: "codex", id: "custom", name: "Custom", config });
    const next = applyProviderFields("codex", config, fields);
    expect(next).toMatchObject({ ...fields.routing, apiFormat: "openai_chat", future: { value: 42 } });
    expect(fields.api).toBe("openai-completions");
    expect(() => applyProviderFields("codex", config, { ...fields, routing: { promptCacheRouting: "typo" } })).toThrow("cache routing");
    expect(() => applyProviderFields("codex", config, { ...fields, routing: { requestOverrides: { body: [] } } })).toThrow("JSON object");
  });
  it("round-trips a Pi built-in override without turning inheritance into explicit defaults", () => {
    for (const config of [{ apiKey: "ENV_KEY", future: true }, { apiKey: "!custom-command", models: [], compat: {} }]) {
      const fields = providerFields({ id: "anthropic", kind: "pi", name: "Anthropic", config });
      expect(applyProviderFields("pi", config, fields)).toEqual(config);
      expect(() => applyProviderFields("pi", config, fields, true)).toThrow("新建供应商");
    }
    const config = { api: "future-api", models: [{ id: " Case-Sensitive ", future: true }] };
    expect(applyProviderFields("pi", config, providerFields({ id: "custom", kind: "pi", name: "Custom", config }))).toEqual(config);
  });
  it("preserves secondary DSH models and the existing credential environment key", () => {
    const config = { env: { CUSTOM_KEY: "old" }, patch: '- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        apiKeyEnv: CUSTOM_KEY\n        models:\n          - id: secondary\n            keep: true\n          - id: selected\n            keep: 42\n- id: acp\n  config:\n    provider: custom\n    model: selected\n' };
    const fields = providerFields({ kind: "dsh", id: "dsh", name: "DSH", config });
    const { models, ...legacyFields } = fields;
    const next = applyProviderFields("dsh", config, { ...legacyFields, model: "renamed", apiKey: "new" });
    expect(next.env).toEqual({ CUSTOM_KEY: "new" });
    const rows = parseYaml(String(next.patch));
    expect(rows[0].config.providers.custom).toMatchObject({ apiKeyEnv: "CUSTOM_KEY", models: [{ id: "secondary", keep: true }, { id: "renamed", keep: 42 }] });
    expect(rows).toContainEqual({ id: "agent-default-model", config: { provider: "custom", model: "renamed" } });
    expect(rows).toContainEqual({ id: "acp", config: { provider: "custom", model: "renamed" } });
    const selected = applyProviderFields("dsh", config, { ...fields, model: "secondary" });
    expect(providerFields({ kind: "dsh", id: "dsh", name: "DSH", config: selected }).models).toEqual(models);
    const added = { id: "discovered", name: "", contextWindow: "262144", maxTokens: "32768", input: ["text"], reasoningEfforts: '{"medium":"medium"}', future: "keep" };
    const edited = applyProviderFields("dsh", config, { ...fields, model: "discovered", models: [...models!, added] });
    const editedFields = providerFields({ kind: "dsh", id: "dsh", name: "DSH", config: edited });
    expect(editedFields.models).toEqual([...models!, { ...added, name: "discovered", contextWindow: 262144, maxTokens: 32768, reasoningEfforts: { medium: "medium" } }]);
    expect(edited.env).toEqual(config.env);
    for (const invalid of [
      { ...fields, model: "missing" },
      { ...fields, models: [models![0]!, models![0]!] },
      { ...fields, models: [{ ...models![1], maxTokens: "0" }] },
      { ...fields, models: [{ ...models![1], reasoningEfforts: "true" }] },
    ]) expect(() => applyProviderFields("dsh", config, invalid)).toThrow();
  });
  it("prefers DSH's shared Web default and preserves unrelated patch configuration", () => {
    const rows = [
      { id: "llm-pi-ai", config: { providers: {
        web: { apiKeyEnv: "WEB_KEY", baseURL: "https://example.com/v1", api: "openai-responses", models: [{ id: "web-model", reasoningEfforts: { high: "high" } }, { id: "secondary" }], compat: { supportsMaxOutputTokens: false } },
        legacy: { apiKeyEnv: "LEGACY_KEY", models: [{ id: "legacy-model" }] },
      }, future: true } },
      { id: "agent-default-model", config: { provider: "web", model: "web-model", reasoningEffort: "high", future: "keep" } },
      { id: "acp", config: { provider: "legacy", model: "legacy-model", timeout: 12 } },
      { id: "unrelated", config: { nested: ["preserved"] }, disabled: true },
      { insert: [{ id: "custom-plugin", name: "custom-plugin", config: { retain: true } }] },
    ];
    const config = { env: { WEB_KEY: "web-key", LEGACY_KEY: "legacy-key" }, patch: JSON.stringify(rows) };
    const fields = providerFields({ kind: "dsh", id: "dsh", name: "DSH", config });
    expect(fields).toMatchObject({ providerKey: "web", model: "web-model", baseUrl: "https://example.com/v1", api: "openai-responses", apiKey: "web-key" });
    const next = applyProviderFields("dsh", config, { ...fields, model: "updated", models: fields.models!.map(model => model.id === fields.model ? { ...model, id: "updated" } : model) });
    const updated = parseYaml(String(next.patch));
    expect(updated[0].config).toEqual({ ...rows[0]!.config, providers: { ...rows[0]!.config!.providers, web: { ...rows[0]!.config!.providers!.web, models: [{ id: "updated", reasoningEfforts: { high: "high" } }, { id: "secondary" }] } } });
    expect(updated[1]).toEqual({ id: "agent-default-model", config: { provider: "web", model: "updated", reasoningEffort: "high", future: "keep" } });
    expect(updated[2]).toEqual({ id: "acp", config: { provider: "web", model: "updated", timeout: 12 } });
    expect(updated.slice(3)).toEqual(rows.slice(3));
    expect(next.env).toEqual(config.env);
  });
  it("creates DSH shared defaults without adding an ACP-only row or changing the API root", () => {
    const fields = { providerKey: "custom", model: "custom-model", baseUrl: "https://example.com/", api: "openai-responses", apiKey: "key" };
    const config = applyProviderFields("dsh", newProviderConfig("dsh"), fields, true);
    const rows = parseYaml(String(config.patch));
    expect(rows).toContainEqual({ id: "agent-default-model", config: { provider: "custom", model: "custom-model" } });
    expect(rows.some((row: { id?: string }) => row.id === "acp")).toBe(false);
    expect(providerFields({ kind: "dsh", id: "dsh", name: "DSH", config })).toEqual({ ...fields, models: [{ id: "custom-model" }] });
  });
  it("imports native Codex auth/config and backfills external changes before switching", async () => {
    const { manager, paths } = await fixture();
    const original = codex("original", "first-secret");
    await writeFile(join(paths.codex, "config.toml"), original.config);
    await writeFile(join(paths.codex, "auth.json"), JSON.stringify(original.auth));
    const [imported] = await manager.list("codex");
    expect(imported?.enabled).toBe(true);
    await manager.save("codex", "custom", "Custom", codex("custom", "second-secret"), true);
    await writeFile(join(paths.codex, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "rotated-secret" }));
    await manager.switch("codex", "custom");
    await expect(readFile(join(paths.codex, "auth.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(parseToml(await readFile(join(paths.codex, "config.toml"), "utf8"))).toMatchObject({ model_providers: { custom: { experimental_bearer_token: "second-secret" } } });
    await manager.switch("codex", imported!.id);
    expect(parseToml(await readFile(join(paths.codex, "config.toml"), "utf8"))).toMatchObject({ model_providers: { original: { experimental_bearer_token: "rotated-secret" } } });
    expect(JSON.stringify(await manager.list("codex"))).not.toContain("secret");
  });
  it("treats built-in Pi IDs as explicit nodes, preserves unknown fields and leaves auth/defaults untouched", async () => {
    const { manager, paths } = await fixture();
    const native = { extra: { keep: 1 }, providers: { anthropic: { apiKey: "secret", future: true, models: [{ id: "Case-Sensitive", future: 2 }] }, other: { apiKey: "other" } } };
    await writeFile(join(paths.pi, "models.json"), JSON.stringify(native));
    await writeFile(join(paths.pi, "auth.json"), "private OAuth data");
    await writeFile(join(paths.pi, "settings.json"), "default model untouched");
    expect(await manager.list("pi")).toHaveLength(2);
    await manager.switch("pi", "anthropic", false);
    const removed = JSON.parse(await readFile(join(paths.pi, "models.json"), "utf8"));
    expect(removed).toEqual({ extra: { keep: 1 }, providers: { other: { apiKey: "other" } } });
    await manager.switch("pi", "anthropic", true);
    expect(JSON.parse(await readFile(join(paths.pi, "models.json"), "utf8"))).toEqual(native);
    expect(await readFile(join(paths.pi, "auth.json"), "utf8")).toBe("private OAuth data");
    expect(await readFile(join(paths.pi, "settings.json"), "utf8")).toBe("default model untouched");
  });
  it("marks edits of the provider already in use as live while switches still need an idle agent", async () => {
    const beforeApply = vi.fn().mockResolvedValue(undefined);
    const afterApply = vi.fn().mockResolvedValue(undefined);
    const { manager } = await fixture({ beforeApply, afterApply });
    const dsh = (model: string) => ({ env: {}, patch: `- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        models:\n          - id: ${model}\n` });
    // 新建即启用等于切换供应商，仍然按“需要空闲”处理。
    await manager.save("dsh", "one", "One", dsh("a"), true);
    expect(beforeApply).toHaveBeenLastCalledWith("dsh", false, false);
    beforeApply.mockClear(); afterApply.mockClear();
    // 编辑当前在用的供应商是热应用：准入和重载都要知道这一点。
    await manager.save("dsh", "one", "One", dsh("b"), false);
    expect(beforeApply).toHaveBeenLastCalledWith("dsh", false, true);
    expect(afterApply).toHaveBeenLastCalledWith("dsh", false, true);
    beforeApply.mockClear(); afterApply.mockClear();
    // 真正切换供应商时仍然要求 Agent 空闲。
    await manager.save("dsh", "two", "Two", dsh("c"), true);
    await manager.switch("dsh", "two");
    expect(beforeApply).toHaveBeenLastCalledWith("dsh", false, false);
  });
  it("rolls back both live files and current identity when backend reload fails", async () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    const { manager, paths } = await fixture({ afterApply: reload });
    await manager.save("codex", "a", "A", codex("a", "a-secret"), true);
    await manager.save("codex", "b", "B", codex("b", "b-secret"), true);
    await manager.switch("codex", "a");
    const auth = await readFile(join(paths.codex, "auth.json"), "utf8").catch(() => null);
    const config = await readFile(join(paths.codex, "config.toml"), "utf8");
    reload.mockRejectedValueOnce(new Error("bad backend"));
    await expect(manager.switch("codex", "b")).rejects.toThrow("已恢复原配置");
    expect(await readFile(join(paths.codex, "auth.json"), "utf8").catch(() => null)).toBe(auth);
    expect(await readFile(join(paths.codex, "config.toml"), "utf8")).toBe(config);
    expect((await manager.list("codex")).filter(p => p.enabled).map(p => p.id)).toEqual(["a"]);
  });
  it("serializes concurrent edits and rejects invalid configs without touching native files", async () => {
    const { manager, paths } = await fixture();
    await Promise.all(["a", "b"].map(id => manager.save("pi", id, id, { models: [{ id }] }, true)));
    await Promise.all(["a", "b"].map(id => manager.switch("pi", id)));
    expect(Object.keys(JSON.parse(await readFile(join(paths.pi, "models.json"), "utf8")).providers)).toEqual(["a", "b"]);
    expect(() => manager.save("codex", "broken", "Broken", { auth: {}, config: "token = SECRET invalid" }, true)).toThrow("格式无效");
    await manager.remove("pi", "a");
    expect(Object.keys(JSON.parse(await readFile(join(paths.pi, "models.json"), "utf8")).providers)).toEqual(["b"]);
    expect((await manager.list("pi")).map(p => p.id)).toEqual(["b"]);
    await expect(manager.save("pi", "b", "Again", {}, true)).rejects.toThrow("已存在");
  });
  it("creates live Pi providers, keeps a copied card disabled, and validates all structured models", async () => {
    const { manager, paths } = await fixture();
    const initial = { name: "Original", baseUrl: "https://example.com/v1", apiKey: "secret", api: "google-generative-ai", headers: { "X-Test": "value" }, compat: { future: true }, models: [{ id: "one", name: "One", reasoning: true, input: ["text", "image"], contextWindow: 32000, maxTokens: 8000, future: "keep" }, { id: "two", input: ["text"] }] };
    const fields = { providerKey: "custom", baseUrl: initial.baseUrl, apiKey: initial.apiKey, model: "one", api: initial.api, headers: initial.headers, compat: initial.compat, models: initial.models };
    await manager.save("pi", "custom", "Original", applyProviderFields("pi", {}, fields), true);
    expect(JSON.parse(await readFile(join(paths.pi, "models.json"), "utf8")).providers.custom).toEqual(initial);
    const copied = await manager.copy("pi", "custom");
    expect(copied.find(p => p.id === "custom-copy")?.enabled).toBe(false);
    expect((await manager.get("pi", "custom-copy")).config.models).toEqual(initial.models);
    expect(() => applyProviderFields("pi", {}, { ...fields, models: [{ id: "one" }, { id: "one" }] })).toThrow("不能重复");
    expect(() => applyProviderFields("pi", {}, { ...fields, models: [{ id: "one", maxTokens: "0" }] })).toThrow("正整数");
  });
  it("projects full Codex configs without dropping unrelated settings and supports DSH credentials locally", async () => {
    const fields = { baseUrl: "https://example.com/v1", apiKey: "local-secret", model: "custom-model", api: "openai-completions", providerKey: "custom" };
    const projected = applyProviderFields("codex", { auth: {}, config: '[mcp_servers.test]\nurl = "https://example.com/mcp"\n' }, fields);
    expect(projected.config).toContain("mcp_servers.test");
    expect(projected.config).toContain('wire_api = "responses"');
    const { manager, paths } = await fixture();
    await manager.save("dsh", "one", "One", applyProviderFields("dsh", newProviderConfig("dsh"), fields), true);
    await manager.switch("dsh", "one");
    expect((await manager.environment("dsh")).ORBIS_DSH_API_KEY).toBe("local-secret");
    expect(await readFile(join(paths.dsh, "cordis.patch.yml"), "utf8")).not.toContain("local-secret");
    expect(JSON.stringify(await manager.list("dsh"))).not.toContain("local-secret");
  });
  it("keeps DeepSeek custom YAML tags intact when importing and editing advanced config", async () => {
    const { manager, paths } = await fixture();
    const patch = "- id: hmr\n  disabled: !!js \"!ctx.get('profileContext')\"\n";
    await writeFile(join(paths.dsh, "cordis.patch.yml"), patch);
    const [imported] = await manager.list("dsh");
    expect(imported?.enabled).toBe(true);
    expect((await manager.get("dsh", imported!.id)).config.patch).toBe(patch);
    await manager.save("dsh", imported!.id, "Native patch", { patch, env: {} });
    expect(await readFile(join(paths.dsh, "cordis.patch.yml"), "utf8")).toBe(patch);
  });
  it("refuses an external edit between the initial read and the switch without erasing it", async () => {
    const beforeApply = vi.fn().mockResolvedValue(undefined);
    const { manager, paths } = await fixture({ beforeApply });
    await manager.save("pi", "test", "Test", { models: [{ id: "a" }] }, true, false);
    const external = JSON.stringify({ providers: { outside: { models: [{ id: "external" }] } }, outside: true });
    beforeApply.mockImplementationOnce(() => writeFile(join(paths.pi, "models.json"), external));
    await expect(manager.switch("pi", "test")).rejects.toThrow("外部修改");
    expect(await readFile(join(paths.pi, "models.json"), "utf8")).toBe(external);
    expect((await manager.list("pi")).find(p => p.id === "test")?.enabled).toBe(false);
  });
  it("carries added and removed common preferences across Codex switches and preserves CLI-rotated login", async () => {
    const { manager, paths } = await fixture();
    await manager.saveCodexPreferences({ commonConfig: '[features]\na = true\n', commonCleared: false, preserveOfficialLogin: true });
    await manager.save("codex", "a", "A", codex("a", "key-a"), true, true, { commonConfigEnabled: true });
    await manager.save("codex", "b", "B", codex("b", "key-b"), true, true, { commonConfigEnabled: true });
    const rotated = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "rotated", refresh_token: "fresh" } });
    await writeFile(join(paths.codex, "auth.json"), rotated);
    await writeFile(join(paths.codex, "config.toml"), (await readFile(join(paths.codex, "config.toml"), "utf8")).replace("a = true", "b = true"));
    await manager.switch("codex", "b");
    expect(parseToml(await readFile(join(paths.codex, "config.toml"), "utf8")).features).toEqual({ b: true });
    expect(await readFile(join(paths.codex, "auth.json"), "utf8")).toBe(rotated);
    expect((await manager.get("codex", "a")).config.auth).toEqual({ OPENAI_API_KEY: "key-a" });
    expect(await manager.codexPreferences()).toMatchObject({ preserveOfficialLogin: true });
  });
  it("projects Codex model capabilities atomically and backfills native catalog edits", async () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    const { manager, paths } = await fixture({ afterApply: reload });
    await manager.save("codex", "custom", "Custom", { ...codex("custom", "test-key"), modelCatalog: { models: [{ model: "vision-test", contextWindow: 64000, inputModalities: ["text", "image"], reasoningLevels: ["low", "high"], future: true }] } }, true);
    const catalogPath = join(paths.codex, "orbis-model-catalog.json");
    const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
    expect(catalog.models[0]).toMatchObject({ slug: "vision-test", context_window: 64000, input_modalities: ["text", "image"], default_reasoning_level: "high" });
    expect(parseToml(await readFile(join(paths.codex, "config.toml"), "utf8")).model_catalog_json).toBe(catalogPath);
    catalog.models[0].context_window = 96000;
    await writeFile(catalogPath, JSON.stringify(catalog));
    expect((await manager.get("codex", "custom")).config.modelCatalog).toMatchObject({ models: [{ model: "vision-test", contextWindow: 96000, future: true }] });
    await manager.save("codex", "other", "Other", codex("other", "other-key"), true);
    reload.mockRejectedValueOnce(new Error("reload failed"));
    await expect(manager.switch("codex", "other")).rejects.toThrow("已恢复原配置");
    expect(JSON.parse(await readFile(catalogPath, "utf8"))).toEqual(catalog);
    await manager.switch("codex", "other");
    await expect(readFile(catalogPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("auto-enables Codex local routing for Chat/Anthropic formats, preserves official-copy endpoints, and sets Pi defaultProvider", async () => {
    const { manager } = await fixture();
    try {
      const chatProfile = { ...codex("siliconflow", "sf-val"), apiFormat: "openai_chat" };
      const saved = await manager.save("codex", "sf", "SiliconFlow", chatProfile, true, true, {}, true);
      expect(saved.find(p => p.id === "sf")?.enabled).toBe(true);
      expect(manager.proxyTakeoverActive).toBe(true);

      const initialClaude = providerFields({ kind: "claude", id: "c", name: "Claude", config: { env: {} } });
      const copiedClaude = applyProviderFields("claude", { env: {} }, { ...initialClaude, baseUrl: "https://example.com/anthropic", model: "deepseek-chat" }, true);
      expect(JSON.stringify(copiedClaude)).toContain("https://example.com/anthropic");

      await manager.save("pi", "deepseek", "DeepSeek", { models: [{ id: "deepseek-chat" }] }, true, true);
      await manager.save("pi", "kimi", "Kimi", { models: [{ id: "kimi-k2" }] }, true, true);
      const piRows = await manager.setDefault("pi", "kimi");
      expect(piRows.find(p => p.id === "kimi")).toMatchObject({ enabled: true, globalDefault: true, canSetDefault: false });
      expect(await manager.piDefaultProvider()).toBe("kimi");
      expect(await manager.activeDefaultModel("pi", "kimi")).toBe("kimi-k2");
      await manager.save("pi", "kimi", "Kimi", { models: [{ id: "kimi-k2.5" }, { id: "kimi-k2" }] }, false, true, {}, false, "kimi-k2.5");
      expect(await manager.activeDefaultModel("pi", "kimi")).toBe("kimi-k2.5");
    } finally {
      await manager.closeRouting();
    }
  });
  it("imports CC Switch model catalogs, handles >58KB Claude settings with subagent/effort, and migrates catalog edits", async () => {
    const { manager, paths } = await fixture();
    await mkdir(paths.codex, { recursive: true });
    await writeFile(join(paths.codex, "auth.json"), JSON.stringify({ [["OPENAI", "API", "KEY"].join("_")]: "tok" }));
    await writeFile(join(paths.codex, "cc-switch-model-catalog.json"), JSON.stringify({
      models: [
        { slug: "gpt-6.2-astra", display_name: "Astra", context_window: 272000, input_modalities: ["text", "image"] },
        { slug: "gpt-6.2-sol", display_name: "Sol", context_window: 572000, input_modalities: ["text", "image"] },
      ],
    }));
    await writeFile(join(paths.codex, "config.toml"), `model_provider = "yuefeng"\nmodel = "gpt-6.2-sol"\nmodel_catalog_json = ${JSON.stringify(join(paths.codex, "cc-switch-model-catalog.json"))}\n\n[model_providers.yuefeng]\nname = "yuefeng"\nbase_url = "https://example.com/v1"\nwire_api = "responses"\nrequires_openai_auth = true\n`);
    const codexList = await manager.list("codex");
    const imported = await manager.get("codex", codexList[0]!.id);
    const fields = providerFields(imported);
    expect(fields.catalog).toMatchObject([
      { model: "gpt-6.2-astra", displayName: "Astra", contextWindow: 272000 },
      { model: "gpt-6.2-sol", displayName: "Sol", contextWindow: 572000 },
    ]);
    const updatedCfg = applyProviderFields("codex", imported.config, {
      ...fields,
      model: "gpt-6.2-astra",
      catalog: [
        { model: "gpt-6.2-astra", displayName: "Astra", contextWindow: 400000, inputModalities: ["text"] },
        { model: "gpt-6.2-sol", displayName: "Sol", contextWindow: 572000, inputModalities: ["text", "image"] },
      ],
    });
    await manager.save("codex", imported.id, imported.name, updatedCfg);
    const migratedToml = parseToml(await readFile(join(paths.codex, "config.toml"), "utf8"));
    expect(migratedToml.model).toBe("gpt-6.2-astra");
    expect(migratedToml.model_catalog_json).toBe(join(paths.codex, "orbis-model-catalog.json"));
    const migratedCatalog = JSON.parse(await readFile(join(paths.codex, "orbis-model-catalog.json"), "utf8"));
    expect(migratedCatalog.models[0]).toMatchObject({ slug: "gpt-6.2-astra", context_window: 400000, input_modalities: ["text"] });

    // >58KB Claude settings.json with large hooks + subagent + effortLevel
    await mkdir(manager.paths.claude, { recursive: true });
    const hugeHooks = { PreToolUse: Array.from({ length: 120 }, (_, i) => ({ matcher: `tool_${i}`, command: "x".repeat(450) })) };
    await writeFile(join(manager.paths.claude, "settings.json"), JSON.stringify({ model: "opus", hooks: hugeHooks }));
    const claudeList = await manager.list("claude");
    expect(claudeList).toHaveLength(1);
    const baseClaude = providerFields({ kind: "claude", id: "custom-c", name: "Custom Claude", config: { env: {} } });
    const customClaudeCfg = applyProviderFields("claude", { env: {} }, {
      ...baseClaude,
      baseUrl: "https://claude-gateway.example.com",
      model: "claude-sonnet-4-6",
      claude: { ...baseClaude.claude!, haiku: "claude-haiku-4-5", sonnet: "claude-sonnet-4-6", opus: "claude-opus-4-6", subagent: "claude-haiku-4-5", effort: "high" },
    }, true);
    await manager.save("claude", "custom-c", "Custom Claude", customClaudeCfg, true, true, {}, true);
    const liveClaude = JSON.parse(await readFile(join(manager.paths.claude, "settings.json"), "utf8"));
    expect(liveClaude.effortLevel).toBe("high");
    expect(liveClaude.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-haiku-4-5");
    expect(JSON.stringify(liveClaude.hooks).length).toBeGreaterThan(50_000);
  });

  it("reclaims stale 0-byte and dead-PID locks while respecting fresh unreadable and live-PID locks", async () => {
    const { manager, root } = await fixture();
    const stateDir = join(root, "state");
    const lockPath = join(stateDir, "providers.json.lock");
    await mkdir(stateDir, { recursive: true });

    // 1. Stale 0-byte orphan lock (>= 15s old) is automatically reclaimed.
    await writeFile(lockPath, "");
    const twentySecondsAgo = new Date(Date.now() - 20_000);
    await utimes(lockPath, twentySecondsAgo, twentySecondsAgo);
    expect(await manager.list("pi")).toEqual([]);
    expect((await readdir(stateDir)).filter((name) => name.includes(".lock"))).toEqual([]);

    // 2. Fresh 0-byte lock (< 15s old) is preserved as in-flight writer contention.
    await writeFile(lockPath, "");
    await expect(manager.list("pi")).rejects.toThrow("供应商配置正被另一个 Host 修改");
    await rm(lockPath, { force: true });

    // 3. Dead-PID lock (exited child process) is reclaimed cleanly.
    const exitedPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", () => resolve(child.pid!));
    });
    await writeFile(lockPath, JSON.stringify({ pid: exitedPid, id: "crashed-lock" }));
    expect(await manager.list("pi")).toEqual([]);
    expect((await readdir(stateDir)).filter((name) => name.includes(".lock"))).toEqual([]);

    // 4. Live-PID lock (current process) is respected and never overwritten.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, id: "live-lock" }));
    await expect(manager.list("pi")).rejects.toThrow("供应商配置正被另一个 Host 修改");
    expect(JSON.parse(await readFile(lockPath, "utf8"))).toEqual({
      pid: process.pid,
      id: "live-lock",
    });
    await rm(lockPath, { force: true });
  });

  it("serializes concurrent orphan lock reclamation without double-entering the critical section", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-lock-race-"));
    roots.push(root);
    const paths = { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") };
    for (const p of Object.values(paths)) await mkdir(p, { recursive: true });
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    const lockPath = join(stateDir, "providers.json.lock");

    // Seed BOTH a dead-PID orphan lock AND a dead-PID orphan `.recover/*.owner` directory.
    const exitedPid = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", () => resolve(child.pid!));
    });
    await writeFile(lockPath, JSON.stringify({ pid: exitedPid, id: "orphan" }));
    const staleRecoverDir = `${lockPath}.recover`;
    await mkdir(staleRecoverDir, { recursive: true });
    await writeFile(
      join(staleRecoverDir, "crashed-reclaimer.owner"),
      JSON.stringify({ pid: exitedPid, id: "crashed-reclaimer" }),
    );

    let inFlight = 0;
    let maxConcurrent = 0;
    const makeHooks = (): ProviderHooks => ({
      beforeApply: async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 40));
      },
      afterApply: async () => {
        inFlight -= 1;
      },
    });
    const m1 = new ProviderManager(stateDir, paths, makeHooks());
    const m2 = new ProviderManager(stateDir, paths, makeHooks());

    const results = await Promise.allSettled([
      m1.save("pi", "p1", "P1", { models: [{ id: "m1" }] }, true),
      m2.save("pi", "p2", "P2", { models: [{ id: "m2" }] }, true),
    ]);
    expect(maxConcurrent).toBe(1);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    expect((await readdir(stateDir)).filter((name) => name.includes(".lock"))).toEqual([]);
  });

  it("handles Windows exFAT EISDIR link fallback, temp unlink errors, and transient unlock I/O recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-lock-faults-"));
    roots.push(root);
    const baseOps: LockFsOps = {
      link,
      mkdir,
      open,
      readdir,
      readFile,
      rename,
      rm,
      rmdir,
      stat,
      writeFile,
    };

    // 1. Windows exFAT EISDIR on link falls back cleanly under recoverDir when target is not a directory.
    const exfatLock = join(root, "exfat.lock");
    const exfatPayload = JSON.stringify({ pid: process.pid, id: "exfat-id" });
    await publishProviderLockFile(exfatLock, exfatPayload, "exfat-id", {
      ...baseOps,
      link: async () => {
        throw Object.assign(new Error("UV_EISDIR on exFAT"), { code: "EISDIR" });
      },
    });
    expect(JSON.parse(await readFile(exfatLock, "utf8"))).toEqual({
      pid: process.pid,
      id: "exfat-id",
    });
    await rm(exfatLock, { force: true });

    // 2. Real directory conflict on EISDIR still throws EISDIR instead of masking it.
    const dirTarget = join(root, "real-dir.lock");
    await mkdir(dirTarget);
    await expect(
      publishProviderLockFile(dirTarget, exfatPayload, "dir-id", {
        ...baseOps,
        link: async () => {
          throw Object.assign(new Error("target is directory"), { code: "EISDIR" });
        },
      }),
    ).rejects.toMatchObject({ code: "EISDIR" });
    await rm(dirTarget, { recursive: true, force: true });

    // 3. Temp file removal failure AFTER link succeeded does not throw or leak the acquired lock.
    const tempFailLock = join(root, "temp-fail.lock");
    const tempPayload = JSON.stringify({ pid: process.pid, id: "temp-ok" });
    await expect(
      publishProviderLockFile(tempFailLock, tempPayload, "temp-ok", {
        ...baseOps,
        rm: async () => {
          throw Object.assign(new Error("EBUSY on temp"), { code: "EBUSY" });
        },
      }),
    ).resolves.toBeUndefined();
    expect(JSON.parse(await readFile(tempFailLock, "utf8"))).toEqual({
      pid: process.pid,
      id: "temp-ok",
    });
    await rm(tempFailLock, { force: true });

    // 4. Single transient EBUSY on unlock retries and removes lock; persistent EBUSY retires lockId
    // so the very next ProviderManager call in the same process reclaims its own leaked lock.
    const stateDir = join(root, "state");
    const paths = { pi: join(root, "pi"), codex: join(root, "codex"), dsh: join(root, "dsh") };
    for (const p of [...Object.values(paths), stateDir]) await mkdir(p, { recursive: true });
    const lockPath = join(stateDir, "providers.json.lock");
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, id: "transient-unlock" }));
    let readAttempts = 0;
    await unlockProviderLockFile(lockPath, "transient-unlock", {
      ...baseOps,
      readFile: (async (...args: Parameters<typeof readFile>) => {
        readAttempts += 1;
        if (readAttempts === 1) {
          throw Object.assign(new Error("transient EBUSY"), { code: "EBUSY" });
        }
        return readFile(...args);
      }) as typeof readFile,
    });
    expect(readAttempts).toBe(2);
    expect((await readdir(stateDir)).filter((name) => name.includes(".lock"))).toEqual([]);

    await writeFile(lockPath, JSON.stringify({ pid: process.pid, id: "persistent-unlock-fail" }));
    await unlockProviderLockFile(lockPath, "persistent-unlock-fail", {
      ...baseOps,
      readFile: (async () => {
        throw Object.assign(new Error("persistent EBUSY"), { code: "EBUSY" });
      }) as typeof readFile,
    });
    // File is still on disk with process.pid, yet marked retired so ProviderManager reclaims it cleanly.
    const manager = new ProviderManager(stateDir, paths);
    expect(await manager.list("pi")).toEqual([]);
    expect((await readdir(stateDir)).filter((name) => name.includes(".lock"))).toEqual([]);

    // 5. While unlockProviderLockFile is mid-retry (after 1st failure, before 2nd retry), lockId is NOT
    // prematurely marked retired — asserted outside readFile via explicit synchronization barriers.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, id: "in-flight-unlock" }));
    let retryChecks = 0;
    let notifyFirstFailed!: () => void;
    const firstFailed = new Promise<void>((resolve) => {
      notifyFirstFailed = resolve;
    });
    let allowSecondRetry!: () => void;
    const secondRetryGate = new Promise<void>((resolve) => {
      allowSecondRetry = resolve;
    });
    const unlockPromise = unlockProviderLockFile(lockPath, "in-flight-unlock", {
      ...baseOps,
      readFile: (async (...args: Parameters<typeof readFile>) => {
        retryChecks += 1;
        if (retryChecks === 1) {
          queueMicrotask(notifyFirstFailed);
          throw Object.assign(new Error("transient hiccup"), { code: "EBUSY" });
        }
        await secondRetryGate;
        return readFile(...args);
      }) as typeof readFile,
    });
    await firstFailed;
    await expect(manager.list("pi")).rejects.toThrow("供应商配置正被另一个 Host 修改");
    allowSecondRetry();
    await unlockPromise;
    expect(await manager.list("pi")).toEqual([]);

    // 6. exFAT fallback `.recover/*.owner` release: single EBUSY retries cleanly, and persistent EBUSY
    // retires recoverId so subsequent exFAT lock acquisitions self-heal instead of deadlocking.
    const exfatFallbackLock = join(root, "exfat-recover.lock");
    let ownerRmFails = 1;
    await publishProviderLockFile(
      exfatFallbackLock,
      JSON.stringify({ pid: process.pid, id: "exfat-r1" }),
      "exfat-r1",
      {
        ...baseOps,
        link: async () => {
          throw Object.assign(new Error("UV_EISDIR"), { code: "EISDIR" });
        },
        rm: (async (target: Parameters<typeof rm>[0], opts?: Parameters<typeof rm>[1]) => {
          if (String(target).endsWith(".owner") && ownerRmFails > 0) {
            ownerRmFails -= 1;
            throw Object.assign(new Error("transient owner EBUSY"), { code: "EBUSY" });
          }
          return rm(target, opts);
        }) as typeof rm,
      },
    );
    await unlockProviderLockFile(exfatFallbackLock, "exfat-r1", baseOps);
    expect((await readdir(root)).filter((n) => n.startsWith("exfat-recover.lock"))).toEqual([]);

    // Persistent EBUSY across all 3 `.owner` rm attempts retires recoverId, so the next exFAT publish recovers!
    await publishProviderLockFile(
      exfatFallbackLock,
      JSON.stringify({ pid: process.pid, id: "exfat-r2" }),
      "exfat-r2",
      {
        ...baseOps,
        link: async () => {
          throw Object.assign(new Error("UV_EISDIR"), { code: "EISDIR" });
        },
        rm: (async (target: Parameters<typeof rm>[0], opts?: Parameters<typeof rm>[1]) => {
          if (String(target).endsWith(".owner")) {
            throw Object.assign(new Error("persistent owner EBUSY"), { code: "EBUSY" });
          }
          return rm(target, opts);
        }) as typeof rm,
      },
    );
    await unlockProviderLockFile(exfatFallbackLock, "exfat-r2", baseOps);
    // `.recover/*.owner` is still on disk with process.pid, yet next exFAT publish reclaims it cleanly!
    await publishProviderLockFile(
      exfatFallbackLock,
      JSON.stringify({ pid: process.pid, id: "exfat-r3" }),
      "exfat-r3",
      {
        ...baseOps,
        link: async () => {
          throw Object.assign(new Error("UV_EISDIR"), { code: "EISDIR" });
        },
      },
    );
    await unlockProviderLockFile(exfatFallbackLock, "exfat-r3", baseOps);
    expect((await readdir(root)).filter((n) => n.startsWith("exfat-recover.lock"))).toEqual([]);
  });
});

describe("bounded remote provider and installation inputs", () => {
  it("accepts saved identities only and rejects remote config/commands", () => {
    const request = { type: "provider.switch", protocolVersion: PROTOCOL_VERSION, requestId: "r", kind: "codex", id: "saved", enabled: true };
    expect(parseProviderRequest(request)).toEqual(request);
    for (const bad of [{ ...request, config: {} }, { ...request, command: "npm" }, { ...request, enabled: false }, { ...request, kind: "shell" }, { ...request, protocolVersion: -1 }]) expect(parseProviderRequest(bad)).toBeUndefined();
    expect(providerResult(parseProviderRequest(request)!, [])).toMatchObject({ type: "provider.result", requestId: "r", providers: [] });
    expect(parseProviderRequest({ type: "provider.list", protocolVersion: PROTOCOL_VERSION, requestId: "agy-list", kind: "agy" })).toBeDefined();
    expect(parseProviderRequest({ type: "provider.subscription", protocolVersion: PROTOCOL_VERSION, requestId: "agy-quota", kind: "agy", id: "antigravity" })).toBeDefined();
    expect(parseProviderRequest({ type: "provider.switch", protocolVersion: PROTOCOL_VERSION, requestId: "agy-switch", kind: "agy", id: "antigravity", enabled: true })).toBeDefined();
    expect(parseProviderRequest({ type: "provider.switch", protocolVersion: PROTOCOL_VERSION, requestId: "agy-disable", kind: "agy", id: "antigravity", enabled: false })).toBeUndefined();
  });

});
