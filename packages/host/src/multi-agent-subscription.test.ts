import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRelayServer } from "@orbis/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAccountManager } from "./agy-accounts.js";
import { agyProfile } from "./agy-auth.js";
import { AgyRuntime } from "./agy-runtime.js";
import { queryAgySubscriptionQuotaFromTokenSource } from "./agy-usage.js";
import { BotManager } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { handleBotMcpJsonRpc } from "./bot-mcp-server.js";
import { createBotForemanTools } from "./bot-tools.js";
import type { CodexAppServer } from "./codex-daemon.js";
import { CodexRuntime } from "./codex-runtime.js";
import { HostService } from "./host-service.js";
import { MultiAgentSubscriptionManager } from "./multi-agent-subscription.js";
import { ProviderManager } from "./provider-manager.js";
import {
  parseGitHubCopilotQuota,
  parseGoogleCloudCodeQuota,
  queryGitHubCopilotSubscriptionQuota,
} from "./subscription-quota.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const jwt = (claims: Record<string, unknown>): string =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function codexWhamPayload(fiveHourUsed: number, sevenDayUsed: number, resetSec = 1797897600) {
  return {
    plan_type: "pro",
    rate_limit: {
      primary_window: {
        limit_window_seconds: 18_000,
        used_percent: fiveHourUsed,
        reset_at: resetSec,
      },
      secondary_window: {
        limit_window_seconds: 604_800,
        used_percent: sevenDayUsed,
        reset_at: resetSec + 86_400,
      },
    },
  };
}

function claudeUsagePayload(fiveHourUsed: number, sevenDayUsed: number, resetIso = "2026-12-20T00:00:00Z") {
  return {
    five_hour: { utilization: fiveHourUsed, resets_at: resetIso },
    seven_day: { utilization: sevenDayUsed, resets_at: resetIso },
  };
}

function copilotUserPayload(premiumRemaining: number, chatUnlimited = true, resetIso = "2027-01-01T00:00:00Z") {
  return {
    copilot_plan: "individual_pro",
    quota_reset_date_utc: resetIso,
    quota_snapshots: {
      premium_interactions: {
        entitlement: 300,
        remaining: Math.round((premiumRemaining / 100) * 300),
        percent_remaining: premiumRemaining,
        unlimited: false,
      },
      chat: {
        percent_remaining: chatUnlimited ? 100 : premiumRemaining,
        unlimited: chatUnlimited,
      },
    },
  };
}

function agySummaryPayload(geminiWeeklyFraction: number, thirdPartyFraction = 1) {
  return {
    buckets: [
      {
        bucketId: "gemini_5h",
        window: "5h",
        remainingFraction: geminiWeeklyFraction > 0 ? 1 : 0,
        resetTime: "2026-12-21T12:10:09Z",
      },
      {
        bucketId: "gemini_weekly",
        window: "weekly",
        remainingFraction: geminiWeeklyFraction,
        resetTime: "2026-12-21T12:10:09Z",
      },
      {
        bucketId: "3p_5h",
        window: "5h",
        remainingFraction: thirdPartyFraction,
      },
      {
        bucketId: "3p_weekly",
        window: "weekly",
        remainingFraction: thirdPartyFraction,
      },
    ],
  };
}

async function initGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@orbis.local"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Orbis Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
}

function makeFauxResolver() {
  const faux = fauxProvider({
    provider: "faux-orbis",
    models: [{ id: "pi-foreman-multi-sub", name: "Pi Foreman Multi Sub" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const resolver = new BotModelResolver({
    modelsFactory: () => models,
    preferredModelId: "faux-orbis/pi-foreman-multi-sub",
  });
  return { faux, resolver };
}

const OPENAI_AUTH_CLAIM_KEY = ["https:", "", "api.openai.com", "auth"].join("/");
const GOOGLE_ISS_CLAIM = "accounts.google.com";

describe("GitHub Copilot & Google Cloud Code quota parsers & fetchers", () => {
  it("parses GitHub Copilot premium_interactions & chat pools, validates domains, and never leaks tokens", async () => {
    const parsed = parseGitHubCopilotQuota(copilotUserPayload(0, true, "2027-01-01T00:00:00Z"), 1000);
    expect(parsed.windows.find((w) => w.name === "seven_day")).toEqual({
      name: "seven_day",
      remainingPercent: 0,
      resetsAt: Date.parse("2027-01-01T00:00:00Z"),
    });
    expect(parsed.pools).toEqual([
      expect.objectContaining({
        id: "premium_interactions",
        label: "Premium Interactions",
      }),
      expect.objectContaining({
        id: "chat",
        label: "Chat",
      }),
    ]);

    const seenRequests: Array<{ host: string; pathname: string; auth: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const parsedUrl = new URL(String(input));
      seenRequests.push({
        host: parsedUrl.hostname,
        pathname: parsedUrl.pathname,
        auth: headers.get("authorization") ?? "",
      });
      return jsonResponse(copilotUserPayload(64.5, true));
    };

    const gheQuota = await queryGitHubCopilotSubscriptionQuota({
      githubToken: "ghu_secret_token_do_not_leak",
      enterpriseUrl: "ghe.internal.local",
      fetcher: mockFetch,
      now: 2000,
    });
    expect(seenRequests[0]).toEqual({
      host: "api.ghe.internal.local",
      pathname: "/copilot_internal/user",
      auth: "token ghu_secret_token_do_not_leak",
    });
    expect(gheQuota.pools?.[0]?.windows[1]?.remainingPercent).toBe(64.5);

    await expect(
      queryGitHubCopilotSubscriptionQuota({
        githubToken: "ghu_secret_token_do_not_leak",
        enterpriseUrl: "invalid host name",
        fetcher: mockFetch,
      }),
    ).rejects.toThrow("域名格式无效");

    const cloudQuota = parseGoogleCloudCodeQuota(
      {
        buckets: [
          { modelId: "gemini-2.5-pro", remainingFraction: 0.15, resetTime: "2026-12-20T08:00:00Z" },
          { modelId: "gemini-2.5-flash", remainingFraction: 0.9, resetTime: "2026-12-20T08:00:00Z" },
        ],
      },
      3000,
    );
    expect(cloudQuota.windows[1]?.remainingPercent).toBe(15);
    expect(cloudQuota.pools?.map((p) => p.id)).toEqual(["gemini-pro", "gemini-flash"]);
  });
});

describe("Multi-account standby quota & atomic switching across Pi, OpenCode, Hermes, OpenClaw, Codex, Claude, and AGY", () => {
  it("supports Pi same-upstream multi-account vault snapshots, cross-upstream OAuth (Codex + Claude + Copilot), lazy probing, and non-destructive auth.json switching", async () => {
    const root = await makeTempDir("orbis-pi-multi-sub-");
    const stateDir = join(root, "state");
    const piDir = join(root, "pi-agent");
    await mkdir(piDir, { recursive: true });

    const expSec = Math.floor(Date.now() / 1000) + 3600;
    const tokCodexA = jwt({
      sub: "user-codex-a",
      email: "codex-a@orbis.local",
      exp: expSec,
      [OPENAI_AUTH_CLAIM_KEY]: { chatgpt_account_id: "ws-a", chatgpt_plan_type: "plus" },
    });
    const tokCodexB = jwt({
      sub: "user-codex-b",
      email: "codex-b@orbis.local",
      exp: expSec,
      [OPENAI_AUTH_CLAIM_KEY]: { chatgpt_account_id: "ws-b", chatgpt_plan_type: "pro" },
    });
    const tokClaude = "sk-ant-oat01-claude-secret-token";
    const ghUserToken = "ghu_copilot_long_lived_user_token";
    const copilotTidToken = "tid=short_lived_session;exp=1999999999";

    // Step 1: User logs into Codex Account A alongside an existing DeepSeek API key, Claude OAuth, and GitHub Copilot OAuth
    await writeFile(
      join(piDir, "auth.json"),
      JSON.stringify(
        {
          deepseek: { type: "api_key", key: "sk-deepseek-untouched-secret" },
          "openai-codex": { type: "oauth", access: tokCodexA, refresh: "ref-codex-a", expires: expSec * 1000 },
          anthropic: { type: "oauth", access: tokClaude, refresh: "ref-claude", expires: expSec * 1000 },
          "github-copilot": { type: "oauth", access: copilotTidToken, refresh: ghUserToken, expires: expSec * 1000 },
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", theme: "dark" }, null, 2),
    );

    let codexBUsed = 10;
    const queriedPaths: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      queriedPaths.push(pathname);
      if (pathname.includes("wham/usage")) {
        if (auth.includes(tokCodexA)) return jsonResponse(codexWhamPayload(25, 40)); // 60% remaining
        if (auth.includes(tokCodexB)) return jsonResponse(codexWhamPayload(codexBUsed, codexBUsed));
      }
      if (pathname.includes("oauth/usage")) {
        return jsonResponse(claudeUsagePayload(12, 18)); // 82% remaining
      }
      if (pathname.includes("copilot_internal/user")) {
        // Must authenticate using `ghu_...` refresh token, NOT `tid=...`!
        if (!auth.includes(ghUserToken)) return jsonResponse({ message: "Unauthorized" }, 401);
        return jsonResponse(copilotUserPayload(75, true));
      }
      return jsonResponse({ error: "unexpected" }, 500);
    };

    const mgr = new MultiAgentSubscriptionManager({
      stateDir,
      paths: { pi: piDir },
      fetcher: mockFetch,
    });

    // Initial query adopts Codex A, Anthropic, and Copilot; since Codex A is healthy (60% > 20%),
    // lazy probing MUST NOT query Anthropic or Copilot!
    const first = await mgr.queryAgentSubscription("pi");
    expect(first.status).toBe("ok");
    expect(first.upstreamProvider).toBe("openai-codex");
    expect(first.activeAccountLabel).toContain("codex-a@orbis.local");
    expect(first.standbyAccountCount).toBe(2);
    expect(first.standbyAccounts?.every((s) => s.status === "not_probed")).toBe(true);
    expect(queriedPaths).toHaveLength(1);

    // Explicit includeStandby: true forces probing standby subscriptions even when active is healthy
    const forcedStandby = await mgr.queryAgentSubscription("pi", { includeStandby: true });
    expect(forcedStandby.standbyAccounts?.every((s) => s.status === "ok")).toBe(true);

    // Step 2: User re-logs into Codex Account B in Pi CLI; Account A stays preserved in Orbis vault!
    await writeFile(
      join(piDir, "auth.json"),
      JSON.stringify(
        {
          deepseek: { type: "api_key", key: "sk-deepseek-untouched-secret" },
          "openai-codex": { type: "oauth", access: tokCodexB, refresh: "ref-codex-b", expires: expSec * 1000 },
          anthropic: { type: "oauth", access: tokClaude, refresh: "ref-claude", expires: expSec * 1000 },
          "github-copilot": { type: "oauth", access: copilotTidToken, refresh: ghUserToken, expires: expSec * 1000 },
        },
        null,
        2,
      ),
    );

    // Simulate Codex Account B becoming exhausted (100% used -> 0% remaining):
    // Lazy probing now automatically probes Codex A (same-upstream!), Anthropic, and Copilot!
    codexBUsed = 100;
    queriedPaths.length = 0;
    const exhaustedView = await mgr.queryAgentSubscription("pi");
    expect(exhaustedView.status).toBe("ok");
    expect(exhaustedView.activeAccountLabel).toContain("codex-b@orbis.local");
    expect(exhaustedView.quota?.windows.find((w) => w.name === "five_hour")?.remainingPercent).toBe(0);
    expect(exhaustedView.standbyAccountCount).toBe(3);
    const sameUpstreamCodexA = exhaustedView.standbyAccounts?.find(
      (s) => s.upstreamProvider === "openai-codex" && s.sameUpstream,
    );
    expect(sameUpstreamCodexA?.status).toBe("ok");
    expect(sameUpstreamCodexA?.label).toContain("codex-a@orbis.local");
    expect(sameUpstreamCodexA?.quota?.windows[1]?.remainingPercent).toBe(60);

    const crossAnthropic = exhaustedView.standbyAccounts?.find((s) => s.upstreamProvider === "anthropic");
    expect(crossAnthropic?.sameUpstream).toBe(false);
    expect(crossAnthropic?.status).toBe("ok");
    expect(crossAnthropic?.quota?.windows[1]?.remainingPercent).toBe(82);

    const crossCopilot = exhaustedView.standbyAccounts?.find((s) => s.upstreamProvider === "github-copilot");
    expect(crossCopilot?.status).toBe("ok");
    expect(crossCopilot?.quota?.pools?.[0]?.windows[1]?.remainingPercent).toBe(75);

    // Verify standby probing did NOT mutate live auth.json (still holds Codex B)
    const liveAuthBeforeSwitch = JSON.parse(await readFile(join(piDir, "auth.json"), "utf8"));
    expect(liveAuthBeforeSwitch["openai-codex"].access).toBe(tokCodexB);

    // Step 3: Switch back to same-upstream Codex Account A — DeepSeek API key and sibling OAuth entries remain untouched!
    const switchedSame = await mgr.switchAccount("pi", sameUpstreamCodexA!.accountId);
    expect(switchedSame.changed).toBe(true);
    expect(switchedSame.upstreamProvider).toBe("openai-codex");
    const liveAuthAfterSame = JSON.parse(await readFile(join(piDir, "auth.json"), "utf8"));
    expect(liveAuthAfterSame["openai-codex"].access).toBe(tokCodexA);
    expect(liveAuthAfterSame.deepseek).toEqual({ type: "api_key", key: "sk-deepseek-untouched-secret" });
    expect(liveAuthAfterSame.anthropic.access).toBe(tokClaude);

    // Step 4: Cross-upstream switch to Anthropic with explicit defaultModel, then back to openai-codex restoring gpt-5.4!
    await mgr.switchAccount("pi", crossAnthropic!.accountId, { defaultModel: "claude-sonnet-4-5" });
    const settingsAnthropic = JSON.parse(await readFile(join(piDir, "settings.json"), "utf8"));
    expect(settingsAnthropic.defaultProvider).toBe("anthropic");
    expect(settingsAnthropic.defaultModel).toBe("claude-sonnet-4-5");
    expect(settingsAnthropic.theme).toBe("dark");

    await mgr.switchAccount("pi", sameUpstreamCodexA!.accountId);
    const settingsRestored = JSON.parse(await readFile(join(piDir, "settings.json"), "utf8"));
    expect(settingsRestored.defaultProvider).toBe("openai-codex");
    expect(settingsRestored.defaultModel).toBe("gpt-5.4");
  });

  it("supports OpenCode SQLite credential table + opencode.json multi-account & cross-upstream switching without touching sibling rows", async () => {
    const root = await makeTempDir("orbis-opencode-sub-");
    const stateDir = join(root, "state");
    const dataDir = join(root, "opencode-data");
    const configDir = join(root, "opencode-config");
    await mkdir(dataDir, { recursive: true });
    await mkdir(configDir, { recursive: true });

    const sqlite = await import("node:sqlite");
    const dbPath = join(dataDir, "opencode.db");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE credential (
        id text PRIMARY KEY,
        integration_id text,
        label text NOT NULL,
        value text NOT NULL,
        method_id text,
        active integer,
        time_created integer NOT NULL,
        time_updated integer NOT NULL
      );
    `);

    const expSec = Math.floor(Date.now() / 1000) + 3600;
    const tokOpenAi1 = jwt({ sub: "oc-1", email: "oc1@orbis.local", exp: expSec });
    const tokOpenAi2 = jwt({ sub: "oc-2", email: "oc2@orbis.local", exp: expSec });

    const insert = db.prepare(
      "INSERT INTO credential (id, integration_id, label, value, method_id, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run(
      "cred_openai_1",
      "openai",
      "oc1@orbis.local",
      JSON.stringify({ type: "oauth", methodID: "chatgpt-browser", access: tokOpenAi1, refresh: "ref-1", expires: expSec * 1000 }),
      "chatgpt-browser",
      1,
      1000,
      1000,
    );
    insert.run(
      "cred_openai_2",
      "openai",
      "oc2@orbis.local",
      JSON.stringify({ type: "oauth", methodID: "chatgpt-browser", access: tokOpenAi2, refresh: "ref-2", expires: expSec * 1000 }),
      "chatgpt-browser",
      0,
      1000,
      1000,
    );
    insert.run(
      "cred_copilot_1",
      "github-copilot",
      "gh-pro",
      JSON.stringify({ type: "oauth", methodID: "device", access: "tid=temp", refresh: "ghu_oc_token", expires: expSec * 1000 }),
      "device",
      1,
      1000,
      1000,
    );
    insert.run(
      "cred_openrouter_key",
      "openrouter",
      "API key",
      JSON.stringify({ type: "key", key: "sk-or-untouched" }),
      "api",
      1,
      1000,
      1000,
    );
    db.close();

    await writeFile(
      join(configDir, "opencode.json"),
      JSON.stringify({ model: "openai/gpt-5.4", plugin: ["orbis-tabs"], theme: "porcelain" }, null, 2),
    );

    const mockFetch: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (pathname.includes("wham/usage")) {
        if (auth.includes(tokOpenAi1)) return jsonResponse(codexWhamPayload(100, 100)); // 0% exhausted
        if (auth.includes(tokOpenAi2)) return jsonResponse(codexWhamPayload(5, 10)); // 90% remaining
      }
      if (pathname.includes("copilot_internal/user")) {
        return jsonResponse(copilotUserPayload(88, true));
      }
      return jsonResponse({}, 500);
    };

    const mgr = new MultiAgentSubscriptionManager({
      stateDir,
      paths: { opencodeData: dataDir, opencodeConfig: configDir },
      fetcher: mockFetch,
    });

    const res = await mgr.queryAgentSubscription("opencode");
    expect(res.status).toBe("ok");
    expect(res.upstreamProvider).toBe("openai");
    expect(res.quota?.windows[0]?.remainingPercent).toBe(0);
    expect(res.standbyAccountCount).toBe(2);
    const oc2 = res.standbyAccounts?.find((s) => s.sameUpstream);
    const copilot = res.standbyAccounts?.find((s) => s.upstreamProvider === "github-copilot");
    expect(oc2?.quota?.windows[1]?.remainingPercent).toBe(90);
    expect(copilot?.quota?.pools?.[0]?.windows[1]?.remainingPercent).toBe(88);

    // Switch to oc2 inside SQLite
    await mgr.switchAccount("opencode", oc2!.accountId);
    const verifyDb = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = verifyDb.prepare("SELECT id, integration_id, active FROM credential ORDER BY id").all();
    verifyDb.close();
    expect(rows).toEqual([
      { id: "cred_copilot_1", integration_id: "github-copilot", active: 1 },
      { id: "cred_openai_1", integration_id: "openai", active: 0 },
      { id: "cred_openai_2", integration_id: "openai", active: 1 },
      { id: "cred_openrouter_key", integration_id: "openrouter", active: 1 },
    ]);

    // Cross-upstream switch to github-copilot updates opencode.json while preserving plugin & theme
    await mgr.switchAccount("opencode", copilot!.accountId, { defaultModel: "claude-sonnet-4.5" });
    const updatedCfg = JSON.parse(await readFile(join(configDir, "opencode.json"), "utf8"));
    expect(updatedCfg.model).toBe("github-copilot/claude-sonnet-4.5");
    expect(updatedCfg.plugin).toEqual(["orbis-tabs"]);
    expect(updatedCfg.theme).toBe("porcelain");
  });

  it("supports Hermes credential_pool priority switching & config.yaml comment-preserving updates, plus OpenClaw auth-profiles.json switching", async () => {
    const root = await makeTempDir("orbis-hermes-openclaw-sub-");
    const stateDir = join(root, "state");
    const hermesDir = join(root, "hermes");
    const openclawDir = join(root, "openclaw");
    await mkdir(hermesDir, { recursive: true });
    await mkdir(join(openclawDir, "agents", "main", "agent"), { recursive: true });

    const pastExpSec = Math.floor(Date.now() / 1000) - 600;
    const futureExpSec = Math.floor(Date.now() / 1000) + 3600;
    const tokActive = jwt({ sub: "h-1", email: "h1@orbis.local", exp: futureExpSec });
    const tokStandbyExpired = jwt({ sub: "h-2", email: "h2@orbis.local", exp: pastExpSec });

    await writeFile(
      join(hermesDir, "auth.json"),
      JSON.stringify(
        {
          version: 1,
          active_provider: "openai-codex",
          providers: {},
          credential_pool: {
            "openai-codex": [
              {
                id: "pool_a",
                label: "h1@orbis.local",
                auth_type: "oauth",
                priority: 0,
                source: "manual:device_code",
                access_token: tokActive,
                refresh_token: "single-use-rt-1",
                last_status: "exhausted",
              },
              {
                id: "pool_b",
                label: "h2@orbis.local",
                auth_type: "oauth",
                priority: 1,
                source: "manual:device_code",
                access_token: tokStandbyExpired,
                refresh_token: "single-use-rt-2",
                last_status: "ok",
              },
            ],
            anthropic: [
              {
                id: "pool_claude",
                label: "claude-team",
                auth_type: "oauth",
                priority: 0,
                source: "claude_code",
                access_token: "sk-ant-oat01-hermes-claude",
              },
            ],
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(hermesDir, "config.yaml"),
      "# Keep my custom comment\n_config_version: 51\nmodel:\n  provider: openai-codex\n  default: gpt-5.4\n",
    );

    await writeFile(
      join(openclawDir, "agents", "main", "agent", "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "anthropic:primary": {
              type: "oauth",
              provider: "anthropic",
              access: "sk-ant-oat01-oc-primary",
              refresh: "rt-1",
            },
            "anthropic:backup": {
              type: "oauth",
              provider: "anthropic",
              access: "sk-ant-oat01-oc-backup",
              refresh: "rt-2",
            },
          },
          order: { anthropic: ["anthropic:primary", "anthropic:backup"] },
        },
        null,
        2,
      ),
    );

    let oauthRefreshCalled = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (pathname.includes("oauth/token")) {
        oauthRefreshCalled += 1;
        return jsonResponse({ access_token: "should-never-be-called" });
      }
      if (pathname.includes("wham/usage")) {
        if (auth.includes(tokActive)) return jsonResponse(codexWhamPayload(100, 100)); // 0%
        if (auth.includes(tokStandbyExpired)) return jsonResponse({ error: "expired" }, 401);
      }
      if (pathname.includes("oauth/usage")) {
        if (auth.includes("sk-ant-oat01-oc-primary")) return jsonResponse(claudeUsagePayload(100, 100)); // 0%
        return jsonResponse(claudeUsagePayload(5, 10)); // 90%
      }
      return jsonResponse({}, 500);
    };

    const mgr = new MultiAgentSubscriptionManager({
      stateDir,
      paths: { hermes: hermesDir, openclaw: openclawDir },
      fetcher: mockFetch,
    });

    const res = await mgr.queryAgentSubscription("hermes");
    // Crucial safety invariant: standby Hermes Codex pool token MUST NEVER trigger refresh_token POST!
    expect(oauthRefreshCalled).toBe(0);
    expect(res.standbyAccounts?.find((s) => s.accountId === "openai-codex:pool_b")?.status).toBe("error");
    const claudeSlot = res.standbyAccounts?.find((s) => s.upstreamProvider === "anthropic");
    expect(claudeSlot?.status).toBe("ok");
    expect(claudeSlot?.quota?.windows[1]?.remainingPercent).toBe(90);

    // Promote pool_b to priority 0
    await mgr.switchAccount("hermes", "openai-codex:pool_b");
    const authAfterPoolSwitch = JSON.parse(await readFile(join(hermesDir, "auth.json"), "utf8"));
    expect(authAfterPoolSwitch.credential_pool["openai-codex"].map((e: any) => [e.id, e.priority])).toEqual([
      ["pool_b", 0],
      ["pool_a", 1],
    ]);

    // Switch cross-upstream to anthropic and verify YAML comment is preserved
    await mgr.switchAccount("hermes", claudeSlot!.accountId, { defaultModel: "claude-sonnet-4-5" });
    const yamlText = await readFile(join(hermesDir, "config.yaml"), "utf8");
    expect(yamlText).toContain("# Keep my custom comment");
    expect(yamlText).toContain("provider: anthropic");
    expect(yamlText).toContain("default: claude-sonnet-4-5");

    // Verify OpenClaw standby probing & profile order switching
    const ocRes = await mgr.queryAgentSubscription("openclaw");
    expect(ocRes.quota?.windows[0]?.remainingPercent).toBe(0);
    expect(ocRes.standbyAccounts?.[0]).toMatchObject({
      accountId: "anthropic:backup",
      status: "ok",
    });
    await mgr.switchAccount("openclaw", "anthropic:backup");
    const ocProfiles = JSON.parse(
      await readFile(join(openclawDir, "agents", "main", "agent", "auth-profiles.json"), "utf8"),
    );
    expect(ocProfiles.order.anthropic).toEqual(["anthropic:backup", "anthropic:primary"]);
  });

  it("queries standby AGY personal OAuth accounts read-only without mutating live token, enforces AGENT_BUSY gate, and wires HostService + BotManager + MCP switch_subscription_account", async () => {
    const root = await makeTempDir("orbis-e2e-standby-switch-");
    const stateDir = join(root, "state");
    const repo = join(root, "repo");
    const wtRoot = join(root, "worktrees");
    await initGitRepo(repo);

    // 1. Setup 2 AGY personal accounts + 1 inactive enterprise keyring account
    const agyAccounts = new AgyAccountManager(stateDir, () => 1_700_000_000_000, async () => null);
    const stagingA = join(root, "staging-a");
    const stagingB = join(root, "staging-b");
    await mkdir(join(stagingA, "antigravity-acp"), { recursive: true });
    await mkdir(join(stagingB, "antigravity-acp"), { recursive: true });

    const expiryIso = new Date(Date.now() + 3_600_000).toISOString();
    const tokenFileA = JSON.stringify({
      auth_method: "oauth-personal",
      token: {
        access_token: "agy-access-account-a",
        refresh_token: "agy-refresh-a",
        expiry: expiryIso,
        id_token: jwt({ iss: GOOGLE_ISS_CLAIM, sub: "g-sub-a", email: "agy-a@orbis.local", email_verified: true }),
      },
    });
    const tokenFileB = JSON.stringify({
      auth_method: "oauth-personal",
      token: {
        access_token: "agy-access-account-b",
        refresh_token: "agy-refresh-b",
        expiry: expiryIso,
        id_token: jwt({ iss: GOOGLE_ISS_CLAIM, sub: "g-sub-b", email: "agy-b@orbis.local", email_verified: true }),
      },
    });
    await writeFile(join(stagingA, "antigravity-acp", "antigravity-oauth-token"), tokenFileA);
    await writeFile(join(stagingB, "antigravity-acp", "antigravity-oauth-token"), tokenFileB);

    await agyAccounts.savePersonalFromProfile(stagingA, "antigravity-acp", { activate: true });
    const savedB = await agyAccounts.savePersonalFromProfile(stagingB, "antigravity-acp", { activate: false });
    await agyAccounts.saveAccount({
      id: "ent-keyring",
      authMethod: "oauth-business",
      gcpProject: "corp-proj",
      gcpLocation: "us-central1",
      activate: false,
    });

    const liveAgyTokenPath = join(
      agyProfile(stateDir, "oauth-personal", "orbis:agy:default").geminiDir,
      "antigravity-acp",
      "antigravity-oauth-token",
    );
    expect(await readFile(liveAgyTokenPath, "utf8")).toBe(tokenFileA);

    const mockAgyFetch: typeof fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.includes("agy-access-account-a")) {
        // Account A: Gemini pool 0% exhausted, 3p pool 100%
        return jsonResponse(agySummaryPayload(0, 1));
      }
      if (auth.includes("agy-access-account-b")) {
        // Account B: Gemini pool 85%, 3p pool 100%
        return jsonResponse(agySummaryPayload(0.85, 1));
      }
      return jsonResponse({}, 401);
    };

    // 2. Setup Codex with 2 managed OAuth accounts (Alice 0% active, Bob 95% standby)
    const codexDir = join(root, "codex");
    const claudeDir = join(root, "claude");
    const piDir = join(root, "pi");
    const dshDir = join(root, "dsh");
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await mkdir(piDir, { recursive: true });
    await mkdir(dshDir, { recursive: true });

    const expSec = Math.floor(Date.now() / 1000) + 3600;
    const codexAliceToken = jwt({
      sub: "codex-alice",
      email: "alice@orbis.local",
      exp: expSec,
      [OPENAI_AUTH_CLAIM_KEY]: { chatgpt_account_id: "ws-alice", chatgpt_plan_type: "plus" },
    });
    const codexBobToken = jwt({
      sub: "codex-bob",
      email: "bob@orbis.local",
      exp: expSec,
      [OPENAI_AUTH_CLAIM_KEY]: { chatgpt_account_id: "ws-bob", chatgpt_plan_type: "pro" },
    });

    const providers = new ProviderManager(stateDir, {
      codex: codexDir,
      claude: claudeDir,
      pi: piDir,
      dsh: dshDir,
    });
    await writeFile(join(codexDir, "config.toml"), 'model = "gpt-5.4"\n');
    await writeFile(
      join(codexDir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { account_id: "ws-alice", id_token: codexAliceToken, access_token: codexAliceToken, refresh_token: "rt-alice" },
      }),
    );
    await providers.oauth("import");
    await writeFile(
      join(codexDir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { account_id: "ws-bob", id_token: codexBobToken, access_token: codexBobToken, refresh_token: "rt-bob" },
      }),
    );
    await providers.oauth("import");
    const codexAccounts = await providers.accountsState("codex");
    const aliceAcc = codexAccounts.accounts.find((a) => a.email === "alice@orbis.local")!;
    const bobAcc = codexAccounts.accounts.find((a) => a.email === "bob@orbis.local")!;
    await providers.selectAccount("codex", aliceAcc.id);

    vi.spyOn(providers, "querySubscription").mockImplementation(async (kind, id) => {
      const list = await providers.list(kind);
      const active = list.find((p) => p.id === id);
      const isBob = active?.accountId === bobAcc.id;
      return {
        checkedAt: Date.now(),
        windows: [
          { name: "five_hour", remainingPercent: isBob ? 95 : 0, resetsAt: Date.parse("2026-12-19T00:00:00Z") },
          { name: "seven_day", remainingPercent: isBob ? 95 : 0, resetsAt: Date.parse("2026-12-21T00:00:00Z") },
        ],
      };
    });
    vi.spyOn(providers, "querySubscriptionTarget").mockImplementation(async (_kind, targetId) => {
      const isBob = targetId === bobAcc.id;
      return {
        checkedAt: Date.now(),
        windows: [
          { name: "five_hour", remainingPercent: isBob ? 95 : 0, resetsAt: Date.parse("2026-12-19T00:00:00Z") },
          { name: "seven_day", remainingPercent: isBob ? 95 : 0, resetsAt: Date.parse("2026-12-21T00:00:00Z") },
        ],
      };
    });

    // 3. Wire HostService + BotManager
    const { faux, resolver } = makeFauxResolver();
    const bot = new BotManager(join(root, "bot-home"), { modelResolver: resolver });
    await bot.configure({ worktreeRoot: wtRoot, projectDirs: [repo] });

    const relay = await createRelayServer({
      port: 0,
      runtimeCredentials: ["runtime-secret"],
      adminToken: "owner-secret",
      stateFile: join(stateDir, "relay-state.json"),
    });

    const codexServer = {
      mode: "owned",
      request: vi.fn(async () => ({ data: [] })),
      notify: vi.fn(),
      stop: vi.fn(async () => {}),
    } as unknown as CodexAppServer;
    const codexRuntime = new CodexRuntime({
      server: codexServer,
      onEvent: () => {},
      rolloutRoot: join(stateDir, "rollouts"),
    });
    vi.spyOn(codexRuntime, "reloadProviderConfiguration").mockResolvedValue(undefined);

    const host = await HostService.create({
      relayUrl: relay.url,
      credential: "runtime-secret",
      stateDir,
      botManager: bot,
      providers,
      codexRuntime,
      reconnect: false,
      lan: false,
      createAgyRuntime: () => new AgyRuntime(async () => { throw new Error("not spawned"); }),
      agyCredentialConfigured: () => true,
      agyCredentialVerified: () => true,
      agySubscriptionSupported: () => true,
      agyListProviders: () => agyAccounts.providerSummaries(false, true),
      agyListQuotaTargets: () => agyAccounts.listQuotaTargets({ authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" }, true),
      agySwitchAccount: async (id) => {
        await agyAccounts.select(id);
        return agyAccounts.providerSummaries(false, true);
      },
      queryAgySubscription: async () => {
        const targets = await agyAccounts.listQuotaTargets();
        const active = targets.find((t) => t.account.active)!;
        return queryAgySubscriptionQuotaFromTokenSource({
          stateDir,
          auth: active.auth,
          instanceId: active.instanceId,
          tokenFilePath: active.tokenFilePath,
          allowKeyringFallback: active.allowKeyringFallback,
          fetcher: mockAgyFetch,
        });
      },
      queryAgyAccountSubscription: (target) =>
        queryAgySubscriptionQuotaFromTokenSource({
          stateDir,
          auth: target.auth,
          instanceId: target.instanceId,
          tokenFilePath: target.tokenFilePath,
          allowKeyringFallback: target.allowKeyringFallback,
          fetcher: mockAgyFetch,
        }),
    });
    await host.start();

    try {
      const sysPrompt = await bot.buildSystemPrompt();
      // Active AGY account A has Gemini=0% (partiallyExhausted), so standby Account B (85%) was auto-probed read-only!
      expect(sysPrompt).toContain("agy-b@orbis.local");
      expect(sysPrompt).toContain("bob@orbis.local");
      // Standby probing MUST NOT overwrite live AGY token file (still Account A)!
      expect(await readFile(liveAgyTokenPath, "utf8")).toBe(tokenFileA);

      let dispatchBlockedResult: any;
      let switchCodexResult: any;
      let switchAgyResult: any;

      faux.setResponses([
        // Attempt dispatching to exhausted AGY Gemini model -> blocked pre-worktree with Account B as top alternative!
        fauxAssistantMessage([
          fauxToolCall("dispatch_worker", {
            title: "Use Gemini Carbon",
            prompt: "Run checks",
            repoPath: repo,
            agentKind: "agy",
            model: "gemini-carbon-pro",
            branch: "feat/no-orphan",
          }),
        ]),
        (ctx) => {
          const msg = [...ctx.messages].reverse().find((m) => m.role === "toolResult")!;
          dispatchBlockedResult = JSON.parse((msg as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join(""));
          // Simulate user-approved switch of AGY to Account B and Codex to Bob
          return fauxAssistantMessage([
            fauxToolCall("switch_subscription_account", {
              agentKind: "agy",
              accountId: savedB.account.id,
            }),
            fauxToolCall("switch_subscription_account", {
              agentKind: "codex",
              accountId: bobAcc.id,
            }),
          ]);
        },
        (ctx) => {
          const toolResults = ctx.messages.filter((m) => m.role === "toolResult").slice(-2);
          switchAgyResult = JSON.parse(toolResults[0]!.content.map((c: any) => c.text).join(""));
          switchCodexResult = JSON.parse(toolResults[1]!.content.map((c: any) => c.text).join(""));
          return fauxAssistantMessage([fauxText("已按确认切换到备用订阅账号")]);
        },
      ]);

      await bot.open({ prompt: "帮我检查并按确认切换到备用账号" });
      await vi.waitFor(
        () => {
          expect(dispatchBlockedResult).toBeDefined();
          expect(switchAgyResult).toBeDefined();
          expect(switchCodexResult).toBeDefined();
        },
        { timeout: 5_000 },
      );

      expect(dispatchBlockedResult).toMatchObject({
        ok: false,
        code: "QUOTA_EXHAUSTED",
      });
      // No orphan worktree created!
      const wtEntries = await readdir(wtRoot).catch(() => []);
      expect(wtEntries).toHaveLength(0);
      // Top alternative is standby AGY Account B with 85% Gemini quota!
      expect(dispatchBlockedResult.availableAlternatives[0]).toMatchObject({
        kind: "standby_account",
        agentKind: "agy",
        accountId: savedB.account.id,
        minRemainingPercent: 85,
      });

      // Verify inactive enterprise keyring account was safely marked unavailable without touching live token
      const entStandby = dispatchBlockedResult.quota.standbyAccounts?.find(
        (s: any) => s.accountId === "ent-keyring",
      );
      expect(entStandby).toMatchObject({
        accountId: "ent-keyring",
        status: "unavailable",
      });

      // Verify AGY switched cleanly to Account B and quota cache immediately refreshed to 85% ok!
      expect(switchAgyResult).toMatchObject({
        ok: true,
        agentKind: "agy",
        accountId: savedB.account.id,
        quota: expect.objectContaining({
          level: "ok",
          exhausted: false,
          minRemainingPercent: 85,
        }),
      });
      expect(await readFile(liveAgyTokenPath, "utf8")).toBe(tokenFileB);

      // Verify Codex switched cleanly to Bob and quota cache immediately refreshed to 95% ok!
      expect(switchCodexResult).toMatchObject({
        ok: true,
        agentKind: "codex",
        accountId: bobAcc.id,
        quota: expect.objectContaining({
          level: "ok",
          exhausted: false,
          minRemainingPercent: 95,
        }),
      });
      const liveCodexAuth = JSON.parse(await readFile(join(codexDir, "auth.json"), "utf8"));
      expect(liveCodexAuth.tokens.account_id).toBe("ws-bob");
      expect(JSON.stringify(switchAgyResult)).not.toContain("agy-access-account");
      expect(JSON.stringify(switchCodexResult)).not.toContain(codexBobToken);

      // Verify MCP JSON-RPC tools/list & tools/call parity for external foreman engines (Codex / Claude / AGY)
      const switchSpy = vi.fn(async (args) => ({ ok: true, ...args }));
      const noop = vi.fn(async () => ({}));
      const mcpTools = createBotForemanTools({
        listWorkspaces: noop,
        searchHistory: noop,
        readSession: noop,
        setSessionsArchived: noop,
        lookAround: noop,
        querySubscriptionQuota: noop,
        switchSubscriptionAccount: switchSpy,
        watchSession: noop,
        unwatchSession: noop,
        resumeSession: noop,
        dispatchWorker: noop,
        sendToWorker: noop,
        stopWorker: noop,
        listApprovals: noop,
        resolveApproval: noop,
        waitCondition: noop,
        cancelWait: noop,
        memoryShow: noop,
        memorySearch: noop,
        memoryUpdate: noop,
        memoryForget: noop,
        memoryDemote: noop,
        memoryRetire: noop,
      });
      const toolsListRes = await handleBotMcpJsonRpc(
        { botId: "default", token: "test-token", getTools: () => mcpTools, buildSystemPrompt: () => bot.buildSystemPrompt() },
        { jsonrpc: "2.0", id: 10, method: "tools/list" },
      );
      expect(toolsListRes.status).toBe(200);
      const listedTools = (toolsListRes.body as any).result.tools as Array<{ name: string; inputSchema: any }>;
      const mcpSwitchTool = listedTools.find((t) => t.name === "switch_subscription_account");
      expect(mcpSwitchTool).toBeDefined();
      expect(mcpSwitchTool!.inputSchema.required).toEqual(["agentKind", "accountId"]);

      const callRes = await handleBotMcpJsonRpc(
        { botId: "default", token: "test-token", getTools: () => mcpTools, buildSystemPrompt: () => bot.buildSystemPrompt() },
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "switch_subscription_account",
            arguments: { agentKind: "opencode", accountId: "github-copilot:abc123", defaultModel: "claude-sonnet-4.5" },
          },
        },
      );
      expect(callRes.status).toBe(200);
      expect(switchSpy).toHaveBeenCalledWith({
        agentKind: "opencode",
        accountId: "github-copilot:abc123",
        defaultModel: "claude-sonnet-4.5",
      });

      // Verify AGENT_BUSY safety gate: refuses switching when a non-foreman worker runtime on target agent is running
      const snapshotSpy = vi
        .spyOn(host as any, "localRuntimes", "get")
        .mockReturnValue([
          {
            runtimeId: "rt-busy-pi-worker",
            sessionId: "sess-busy-pi",
            name: "Active Pi Worker",
            cwd: repo,
            status: "running",
          },
        ]);
      let busySwitchRes: any;
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("switch_subscription_account", {
            agentKind: "pi",
            accountId: "openai-codex:any",
          }),
        ]),
        (ctx) => {
          const msg = [...ctx.messages].reverse().find((m) => m.role === "toolResult")!;
          busySwitchRes = JSON.parse((msg as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join(""));
          return fauxAssistantMessage([fauxText("当前有运行中任务，已拒绝切号")]);
        },
      ]);
      await bot.open({ prompt: "切换 Pi 账号" });
      await vi.waitFor(() => expect(busySwitchRes).toBeDefined(), { timeout: 5_000 });
      expect(busySwitchRes).toMatchObject({
        ok: false,
        code: "AGENT_BUSY",
      });
      snapshotSpy.mockRestore();
    } finally {
      await bot.dispose();
      await host.stop();
      await relay.close();
    }
  });
});
