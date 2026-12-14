import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgyAccountManager, parseAgyTokenCredential } from "./agy-accounts.js";
import { agyProfile } from "./agy-auth.js";
import { claudeProfileHome, isClaudeLocalSignInUrl } from "./claude-oauth.js";
import { ProviderManager } from "./provider-manager.js";

const jwt = (claims: Record<string, unknown>): string => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

const codexAuth = (subject: string, workspace: string, email: string, plan = "plus", access = "access-tok", refresh = "refresh-tok") => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    account_id: workspace,
    id_token: jwt({ sub: subject, email, "https://api.openai.com/auth": { chatgpt_account_id: workspace, chatgpt_plan_type: plan } }),
    access_token: jwt({ sub: subject, exp: Math.floor(Date.now() / 1000) + 3600 }),
    refresh_token: refresh,
  },
  last_refresh: new Date().toISOString(),
  _tag: access,
});

const agyTokenJson = (sub: string, email: string, accessToken: string, refreshToken = "rt-1") => JSON.stringify({
  auth_method: "oauth-personal",
  token: {
    access_token: accessToken,
    refresh_token: refreshToken,
    id_token: jwt({ iss: "https://accounts.google.com", sub, email, email_verified: true }),
  },
});

describe("multi-account switching for Codex, Claude Code and AGY", () => {
  it("switches Codex between multiple imported/managed accounts, native login, and third-party providers", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-multi-"));
    try {
      const stateDir = join(root, "state");
      const codexDir = join(root, "codex");
      await mkdir(codexDir, { recursive: true });
      await writeFile(join(codexDir, "config.toml"), 'model = "gpt-5.4"\n');
      await writeFile(join(codexDir, "auth.json"), JSON.stringify(codexAuth("sub-a", "ws-a", "alice@example.com", "plus", "acc-a", "ref-a")));

      const manager = new ProviderManager(stateDir, { codex: codexDir, pi: join(root, "pi"), dsh: join(root, "dsh"), claude: join(root, "claude") });
      const initial = await manager.accountsState("codex");
      expect(initial.nativeLogin).toMatchObject({ email: "alice@example.com", workspace: "ws-a", planType: "plus" });
      expect(initial.accounts).toHaveLength(0);

      // Import Account A: automatically creates a bound official ProviderProfile.
      await manager.oauth("import");
      // Overwrite native auth.json with Account B (simulating second login) and import it too.
      await writeFile(join(codexDir, "auth.json"), JSON.stringify(codexAuth("sub-b", "ws-b", "bob@work.com", "pro", "acc-b", "ref-b")));
      await manager.oauth("import");

      const stateAfterImport = await manager.accountsState("codex");
      expect(stateAfterImport.accounts).toHaveLength(2);
      const alice = stateAfterImport.accounts.find(a => a.email === "alice@example.com")!;
      const bob = stateAfterImport.accounts.find(a => a.email === "bob@work.com")!;
      expect(alice.providerId).toBeTruthy();
      expect(bob.providerId).toBeTruthy();

      // Switch directly to Alice via selectAccount.
      const switchedA = await manager.selectAccount("codex", alice.id);
      expect(switchedA.accounts.activeMode).toBe("managed");
      expect(switchedA.accounts.activeAccountId).toBe(alice.id);
      expect(switchedA.providers.find(p => p.id === alice.providerId)?.enabled).toBe(true);
      const authFileA = JSON.parse(await readFile(join(codexDir, "auth.json"), "utf8"));
      expect(authFileA.tokens.account_id).toBe("ws-a");

      // Rename Bob and verify bound provider profile name updates in sync.
      const renamedB = await manager.renameAccount("codex", bob.id, "工作大号");
      expect(renamedB.accounts.accounts.find(a => a.id === bob.id)?.label).toBe("工作大号");
      expect(renamedB.providers.find(p => p.id === bob.providerId)?.name).toBe("工作大号");

      // Cannot remove currently active Alice, can remove inactive Bob (and removes Bob's bound card cleanly).
      await expect(manager.removeAccount("codex", alice.id)).rejects.toThrow("先切换");
      const afterRemove = await manager.removeAccount("codex", bob.id);
      expect(afterRemove.accounts.accounts).toHaveLength(1);
      expect(afterRemove.providers.some(p => p.id === bob.providerId)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("manages isolated Claude Code OAuth profiles with shared history symlinks and safe cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-claude-multi-"));
    try {
      const stateDir = join(root, "state");
      const claudeDir = join(root, "claude");
      const sharedProjects = join(claudeDir, "projects", "demo");
      await mkdir(sharedProjects, { recursive: true });
      await writeFile(join(sharedProjects, "session-1.jsonl"), '{"type":"summary"}\n');
      await writeFile(join(claudeDir, "settings.json"), JSON.stringify({ enabledPlugins: { "orbis-host-session-link@orbis-host": true }, env: {} }));

      const logins = [
        { email: "claude-a@example.com", organizationUuid: "org-1", organizationName: "Personal" },
        { email: "claude-b@work.com", organizationUuid: "org-2", organizationName: "Acme Corp" },
      ];
      let loginIndex = 0;
      const urls: string[] = [];

      const manager = new ProviderManager(stateDir, {
        codex: join(root, "codex"), pi: join(root, "pi"), dsh: join(root, "dsh"), claude: claudeDir,
      }, {}, {
        claudeLoginRunner: async ({ profileHome, onAuthorizationUrl }) => {
          const next = logins[loginIndex++]!;
          onAuthorizationUrl?.("https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback");
          await writeFile(join(profileHome, ".claude.json"), JSON.stringify({
            oauthAccount: { emailAddress: next.email, organizationUuid: next.organizationUuid, organizationName: next.organizationName },
          }));
          await writeFile(join(profileHome, ".credentials.json"), JSON.stringify({
            claudeAiOauth: { accessToken: "tok", subscriptionType: "max", rateLimitTier: "default_claude_max_5x" },
          }));
        },
      });

      expect(isClaudeLocalSignInUrl("https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback")).toBe(true);
      expect(isClaudeLocalSignInUrl("https://evil.example/oauth")).toBe(false);

      const first = await manager.loginClaudeAccount({ activate: true, onAuthorizationUrl: u => urls.push(u) });
      expect(urls).toHaveLength(1);
      expect(first.account.email).toBe("claude-a@example.com");
      expect(first.account.planType).toBe("max_5x");
      expect(await manager.activeClaudeConfigDir()).toBe(claudeProfileHome(stateDir, first.account.id));
      // Verify projects/ was symlinked rather than duplicated.
      expect((await lstat(join(first.account.profileHome, "projects"))).isSymbolicLink()).toBe(true);

      // Second Claude account.
      const second = await manager.loginClaudeAccount({ activate: false });
      expect(second.accounts.accounts).toHaveLength(2);
      expect(await manager.activeClaudeConfigDir()).toBe(first.account.profileHome);

      // Duplicate login is rejected cleanly.
      logins.push({ email: "claude-a@example.com", organizationUuid: "org-1", organizationName: "Personal" });
      await expect(manager.loginClaudeAccount()).rejects.toThrow("无需重复添加");

      // Switch to second account and verify activeClaudeConfigDir switches immediately.
      const switched = await manager.selectAccount("claude", second.account.id);
      expect(switched.accounts.activeAccountId).toBe(second.account.id);
      expect(await manager.activeClaudeConfigDir()).toBe(second.account.profileHome);

      // Switch to System Default (null) returns to primary claudeDir.
      const nativeSwitched = await manager.selectAccount("claude", null);
      expect(nativeSwitched.accounts.activeMode).toBe("native");
      expect(await manager.activeClaudeConfigDir()).toBe(claudeDir);

      // Removing a managed profile must NEVER delete shared ~/.claude/projects contents!
      await manager.removeAccount("claude", first.account.id);
      expect(await readFile(join(sharedProjects, "session-1.jsonl"), "utf8")).toContain("summary");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("adopts legacy AGY login, reconciles live token rotation, and switches multiple Google accounts", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-multi-"));
    try {
      const stateDir = join(root, "state");
      const activeProfile = agyProfile(stateDir, "oauth-personal", "orbis:agy:default");
      const activeTokenPath = join(activeProfile.geminiDir, activeProfile.appDataDir, "antigravity-oauth-token");
      await mkdir(join(activeProfile.geminiDir, activeProfile.appDataDir), { recursive: true });
      await writeFile(activeTokenPath, agyTokenJson("google-sub-1", "one@gmail.com", "access-1", "refresh-1"));

      const manager = new AgyAccountManager(stateDir);
      const adopted = await manager.adoptLegacy({ authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" }, true);
      expect(adopted).toHaveLength(1);
      expect(adopted[0]).toMatchObject({ id: "default", email: "one@gmail.com", active: true, official: true });

      // Simulate CLI rotating Account 1's live token while running.
      await writeFile(activeTokenPath, agyTokenJson("google-sub-1", "one@gmail.com", "access-1-rotated", "refresh-1-rotated"));

      // Save Account 2 from an isolated staging directory without disturbing Account 1's rotated token.
      const staging = join(root, "staging-2");
      await mkdir(join(staging, "antigravity-acp"), { recursive: true });
      await writeFile(join(staging, "antigravity-acp", "antigravity-oauth-token"), agyTokenJson("google-sub-2", "two@gmail.com", "access-2", "refresh-2"));

      const added = await manager.savePersonalFromProfile(staging, "antigravity-acp", { activate: true });
      expect(added.accounts).toHaveLength(2);
      expect(added.account.email).toBe("two@gmail.com");
      expect(added.account.active).toBe(true);

      // Active live token file now holds Account 2.
      expect(parseAgyTokenCredential(await readFile(activeTokenPath, "utf8"))?.accessToken).toBe("access-2");

      // Switch back to Account 1 and verify its rotated token was preserved!
      const back = await manager.select("default");
      expect(back.account.active).toBe(true);
      expect(parseAgyTokenCredential(await readFile(activeTokenPath, "utf8"))?.accessToken).toBe("access-1-rotated");

      // Provider summaries expose both AGY accounts for mobile dial switching.
      const summaries = await manager.providerSummaries(false, true);
      expect(summaries).toHaveLength(2);
      expect(summaries.find(s => s.id === "default")?.enabled).toBe(true);
      expect(summaries.find(s => s.id === added.account.id)?.enabled).toBe(false);

      // Rename & remove inactive account.
      const renamed = await manager.rename(added.account.id, "备用 Google");
      expect(renamed.find(a => a.id === added.account.id)?.label).toBe("备用 Google");
      await expect(manager.remove("default")).rejects.toThrow("先切换");
      const afterRemove = await manager.remove(added.account.id);
      expect(afterRemove.accounts).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
