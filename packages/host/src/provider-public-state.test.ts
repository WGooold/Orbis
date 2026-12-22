import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProviderManager, type ProviderProfile } from "./provider-manager.js";
import { publicProviderAuthentication, publicProviderHealth, publicProviderRouting, publicProviderUsage } from "./provider-public-state.js";
import { defaultProxyPreferences } from "./provider-proxy-config.js";
import { handleProviderLoopbackRpc } from "./provider-cli-rpc.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const profile = (over: Partial<ProviderProfile> = {}): ProviderProfile => ({ id: "p", kind: "codex", name: "P", config: { auth: { OPENAI_API_KEY: "sk-never-publish" }, config: 'model_provider="custom"\n[model_providers.custom]\nbase_url="https://private.test/v1"\n' }, ...over });

describe("provider public facts", () => {
  it("distinguishes a missing managed account, native credentials and unverified resolver references", () => {
    const managed = profile({ authBinding: { source: "managed_account", authProvider: "codex_oauth", accountId: "account-secret" } });
    expect(publicProviderAuthentication(managed, new Set())).toEqual({ availability: "ready", method: "managed_account", credentialPresent: false, bindingReady: false, verified: null });
    expect(publicProviderAuthentication(managed, new Set(["account-secret"]))).toMatchObject({ credentialPresent: true, bindingReady: true, verified: null });
    expect(publicProviderAuthentication(profile(), new Set())).toMatchObject({ method: "api_key", credentialPresent: true, verified: null });
    expect(publicProviderAuthentication(profile({ kind: "pi", config: { apiKey: "!credential-helper", models: [] } }), new Set())).toMatchObject({ availability: "unknown", credentialPresent: null });
  });

  it("publishes finite quota numbers while suppressing arbitrary script output and errors", () => {
    const usage = publicProviderUsage({ attemptedAt: 200, updatedAt: 100, error: "secret request-header", data: [{ remaining: 12, total: 20, used: 8, unit: "secret", account: "private", apiKey: "secret" }, { remaining: Number.NaN }, { total: Number.POSITIVE_INFINITY }] });
    expect(usage).toEqual({ availability: "ready", detail: null, rows: [{ remaining: 12, total: 20, used: 8 }], attemptedAt: 200, updatedAt: 100, error: "query_failed" });
    expect(JSON.stringify(usage)).not.toContain("secret");
    expect(publicProviderUsage()).toMatchObject({ availability: "unknown", rows: [], updatedAt: null });
  });

  it("keeps circuit and route identities public without exposing credentials or endpoint text", () => {
    const status = { running: true, activeRequests: 1, totalRequests: 3, successfulRequests: 2, failoverCount: 1, lastProviderId: "b", health: [{ id: "a", state: "open" as const, failures: 2, lastSuccessAt: 0, lastFailureAt: 100 }], requests: [{ requestId: "request", providerId: "a", startedAt: 10, routeProviderIds: ["a", "b"] }] };
    expect(publicProviderHealth("codex", status)).toMatchObject({ availability: "ready", circuits: [{ providerId: "a", state: "open", lastSuccessAt: null, lastFailureAt: 100 }] });
    expect(publicProviderRouting("codex", { ...defaultProxyPreferences(), enabled: true, queue: ["b"] }, status)).toMatchObject({ queue: ["b"], requests: [{ providerId: "a", routeProviderIds: ["a", "b"] }] });
    expect(publicProviderRouting("pi", defaultProxyPreferences(), status)).toMatchObject({ availability: "unavailable", activeRequests: null });
  });

  it("reads active native configuration, authentication and usage together through ProviderManager", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-public-provider-")); roots.push(root);
    const paths = { codex: join(root, "codex"), pi: join(root, "pi"), dsh: join(root, "dsh") };
    for (const path of Object.values(paths)) await mkdir(path);
    const manager = new ProviderManager(join(root, "state"), paths);
    await manager.save("codex", "custom", "Custom", profile().config, true);
    const first = await manager.publicState("codex", { usage: () => ({ attemptedAt: 20, updatedAt: 10, data: [{ remaining: 7, apiKey: "leak-me" }] }) });
    expect(first).toMatchObject({ current: "custom", authenticated: true, authentication: { method: "api_key", verified: null }, usage: { rows: [{ remaining: 7 }] }, profiles: [{ mode: "exclusive" }] });
    expect(JSON.stringify(first)).not.toMatch(/sk-never-publish|private\.test|leak-me|authBinding/);
    await writeFile(join(paths.codex, "auth.json"), "{}");
    await writeFile(join(paths.codex, "config.toml"), String(profile().config.config));
    expect(await manager.publicState("codex")).toMatchObject({ authenticated: false, authentication: { credentialPresent: false } });
  });

  it("does not misclassify ambient-only unauthenticated Codex config as an official profile and heals stale placeholders", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-ambient-codex-")); roots.push(root);
    const stateDir = join(root, "state");
    const paths = { codex: join(root, "codex"), pi: join(root, "pi"), dsh: join(root, "dsh") };
    for (const path of Object.values(paths)) await mkdir(path, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    const ambientToml = '[projects."C:\\\\Users\\\\demo\\\\.orbis\\\\bot\\\\home"]\ntrust_level = "trusted"\n\n[windows]\nsandbox = "unelevated"\n\n[mcp_servers.orbis-desktop]\ncommand = "orbis-desktop-mcp"\n';
    await writeFile(join(paths.codex, "config.toml"), ambientToml);

    const freshManager = new ProviderManager(stateDir, paths);
    expect(await freshManager.list("codex")).toEqual([]);
    expect(await freshManager.publicState("codex")).toMatchObject({
      current: null,
      profiles: [],
      authenticated: false,
      authentication: { availability: "ready", method: "none", credentialPresent: false },
    });

    // Simulate a legacy providers.json that previously auto-imported ambient-only config as category="official"
    await writeFile(join(stateDir, "providers.json"), JSON.stringify({
      version: 1,
      providers: [{ id: "legacy-ambient", kind: "codex", name: "已导入的本机配置", category: "official", config: { auth: null, config: '[windows]\nsandbox = "unelevated"\n' } }],
      current: { codex: "legacy-ambient" },
    }));
    const healedManager = new ProviderManager(stateDir, paths);
    expect(await healedManager.list("codex")).toEqual([]);
    expect(await healedManager.publicState("codex")).toMatchObject({ current: null, profiles: [], authenticated: false });
  });

  it("updates Codex official classification when native config switches externally to a proxy or overrides openai.base_url", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-proxy-flip-")); roots.push(root);
    const paths = { codex: join(root, "codex"), pi: join(root, "pi"), dsh: join(root, "dsh") };
    for (const path of Object.values(paths)) await mkdir(path, { recursive: true });
    await writeFile(join(paths.codex, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "oauth-tok", account_id: "acct" } }));
    await writeFile(join(paths.codex, "config.toml"), "");
    const manager = new ProviderManager(join(root, "state"), paths);
    const initial = await manager.publicState("codex");
    expect(initial).toMatchObject({
      authenticated: true,
      authentication: { method: "native_oauth", credentialPresent: true },
      profiles: [{ name: "已导入的本机配置", official: true, subscriptionSupported: true }],
    });

    // External switch to third-party proxy in config.toml must clear sticky category="official"
    await writeFile(
      join(paths.codex, "config.toml"),
      'model_provider = "relay"\nmodel = "gpt-5"\n[model_providers.relay]\nname = "relay"\nwire_api = "responses"\nbase_url = "https://relay.example.test/v1"\nexperimental_bearer_token = "sk-proxy-secret"\n',
    );
    const afterExternalProxy = await manager.publicState("codex");
    expect(afterExternalProxy).toMatchObject({
      authenticated: true,
      authentication: { method: "api_key", credentialPresent: true },
      profiles: [{ name: "已导入的本机配置", official: false, subscriptionSupported: false }],
    });

    // Overriding built-in [model_providers.openai].base_url is also non-official
    await writeFile(
      join(paths.codex, "config.toml"),
      '[model_providers.openai]\nbase_url = "https://relay.example.test/v1"\n',
    );
    const afterOpenAiRouteOverride = await manager.publicState("codex");
    expect(afterOpenAiRouteOverride.profiles?.[0]?.official).toBe(false);
    expect(afterOpenAiRouteOverride.profiles?.[0]?.subscriptionSupported).toBe(false);
  });

  it("configures and activates a Codex proxy atomically through handleProviderLoopbackRpc without exposing secrets", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-provider-rpc-")); roots.push(root);
    const paths = { codex: join(root, "codex"), pi: join(root, "pi"), dsh: join(root, "dsh") };
    for (const path of Object.values(paths)) await mkdir(path, { recursive: true });
    const manager = new ProviderManager(join(root, "state"), paths);
    const announced: string[] = [];
    const saved = await handleProviderLoopbackRpc(
      { providers: manager, announceProviderChange: kind => announced.push(kind) },
      {
        action: "save",
        kind: "codex",
        id: "relay-1",
        name: "Codex Relay",
        activateNow: true,
        fields: {
          providerKey: "custom",
          baseUrl: "https://relay.example.test/v1",
          apiKey: "sk-rpc-secret",
          model: "gpt-5",
          api: "openai-responses",
          reasoningEffort: "high",
        },
      },
    );
    expect(announced).toEqual(["codex"]);
    expect(saved).toMatchObject({
      ok: true,
      kind: "codex",
      providers: [{ id: "relay-1", name: "Codex Relay", enabled: true, official: false, subscriptionSupported: false }],
      publicState: { current: "relay-1", authenticated: true, authentication: { method: "api_key", credentialPresent: true } },
    });
    expect(JSON.stringify(saved)).not.toContain("sk-rpc-secret");
  });
});
