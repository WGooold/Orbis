// Endpoint/auth conventions adapted from CC Switch 4ed07150 (MIT), services/subscription.rs.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SubscriptionQuota, SubscriptionQuotaPool, SubscriptionQuotaWindow } from "@orbis/protocol";
import { ProviderError } from "./provider-error.js";
import { proxyFetch, responseJson } from "./provider-network.js";

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const execute = promisify(execFile);
const hash = (value: string, length: number): string => createHash("sha256").update(value).digest("hex").slice(0, length);
const hasCodexOAuth = (value: unknown): boolean => {
  const auth = object(value);
  return auth.auth_mode !== "apikey" && !!text(object(auth.tokens).access_token);
};
const isCodexApiKey = (value: unknown): boolean => {
  const auth = object(value);
  return auth.auth_mode === "apikey" || (auth.auth_mode !== "chatgpt" && !!text(auth.OPENAI_API_KEY));
};
const hasClaudeOAuth = (value: unknown): boolean => {
  const auth = object(value);
  const oauth = object(auth.claudeAiOauth ?? auth["claude.ai_oauth"]);
  return !!text(oauth.accessToken);
};
async function credentialFile(path: string): Promise<Obj> {
  try { return object(JSON.parse(await readFile(path, "utf8"))); }
  catch (error) {
    if (object(error).code === "ENOENT") return {};
    throw new ProviderError("无法读取本机登录凭据，请在 CLI 中重新登录");
  }
}
// ORBIS_NO_KEYCHAIN=1 keeps isolated runs on credential files, avoiding macOS prompts after re-signing.
const keychainDisabled = (): boolean => {
  const value = (process.env.ORBIS_NO_KEYCHAIN ?? "").toLowerCase();
  return value === "1" || value === "true";
};
type KeychainResult = { value?: Obj; accessError?: boolean };
async function keychain(service: string, account?: string): Promise<KeychainResult> {
  if (keychainDisabled()) return {};
  try {
    const args = ["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"];
    const { stdout } = await execute("/usr/bin/security", args, { timeout: 8_000, maxBuffer: 256_000 });
    const trimmed = stdout.trim();
    if (!trimmed) return {};
    try { return { value: object(JSON.parse(trimmed)) }; }
    catch { return {}; }
  } catch (error) {
    if (object(error).code === 44) return {};
    // execFile errors can contain the secret on stdout; never propagate them.
    return { accessError: true };
  }
}
export async function claudeSubscriptionCredentials(configDir: string, customDir = false): Promise<Obj> {
  let accessError = false;
  if (process.platform === "darwin") {
    const service = "Claude Code-credentials" + (customDir || configDir !== join(homedir(), ".claude") ? `-${hash(configDir.normalize("NFC"), 8)}` : "");
    const username = process.env.USER || userInfo().username;
    const account = /^[A-Za-z0-9._-]+$/.test(username) ? username : "claude-code-user";
    const primary = await keychain(service, account);
    if (primary.value && hasClaudeOAuth(primary.value)) return primary.value;
    if (primary.accessError) accessError = true;
    else {
      const legacy = await keychain(service);
      if (legacy.value && hasClaudeOAuth(legacy.value)) return legacy.value;
      if (legacy.accessError) accessError = true;
    }
  }
  const file = await credentialFile(join(configDir, ".credentials.json"));
  if (!hasClaudeOAuth(file) && accessError) {
    throw new ProviderError("无法读取系统钥匙串中的 CLI 登录，请在电脑端检查访问权限");
  }
  return file;
}
export async function codexSubscriptionCredentials(configDir: string, storage: unknown, native: unknown, preferNative = false): Promise<Obj> {
  if (preferNative && (hasCodexOAuth(native) || isCodexApiKey(native))) return object(native);
  if (storage === "file" && (hasCodexOAuth(native) || isCodexApiKey(native))) return object(native);
  if (process.platform === "darwin") {
    const canonical = await realpath(configDir).catch(() => configDir);
    const kc = await keychain("Codex Auth", `cli|${hash(canonical, 16)}`);
    if (kc.value && (hasCodexOAuth(kc.value) || (!hasCodexOAuth(native) && !isCodexApiKey(native)))) return kc.value;
    if (hasCodexOAuth(native)) return object(native);
    if (storage === "keyring") {
      throw new ProviderError(kc.accessError
        ? "无法读取系统钥匙串中的 CLI 登录，请在电脑端检查访问权限"
        : "当前登录保存在系统凭据库，无法读取订阅；请使用 CLI 的文件登录存储后重试");
    }
    if (kc.accessError && !isCodexApiKey(native)) {
      throw new ProviderError("无法读取系统钥匙串中的 CLI 登录，请在电脑端检查访问权限");
    }
  } else if (storage === "keyring" && !hasCodexOAuth(native)) {
    throw new ProviderError("当前登录保存在系统凭据库，无法读取订阅；请使用 CLI 的文件登录存储后重试");
  }
  return object(native);
}

export function parseSubscriptionQuota(kind: "claude" | "codex", body: unknown, checkedAt = Date.now()): SubscriptionQuota {
  const root = object(body);
  const hasCodexBody = Object.hasOwn(root, "rate_limit") || Object.hasOwn(root, "credits") || Object.hasOwn(root, "plan_type");
  if (kind === "claude" ? !Object.hasOwn(root, "five_hour") && !Object.hasOwn(root, "seven_day") : !hasCodexBody) {
    throw new ProviderError("订阅接口返回了无法识别的配额数据");
  }
  const limits = object(root.rate_limit);
  const windows = [object(limits.primary_window), object(limits.secondary_window)];
  return { checkedAt, windows: (["five_hour", "seven_day"] as const).map(name => {
    const value = kind === "claude" ? object(root[name]) : windows.find(window => window.limit_window_seconds === (name === "five_hour" ? 18_000 : 604_800)) ?? {};
    const used = kind === "claude" ? value.utilization : value.used_percent;
    const remainingPercent = typeof used === "number" && Number.isFinite(used) && used >= 0 ? Math.max(0, 100 - Math.min(used, 100)) : null;
    const reset = kind === "claude"
      ? (typeof value.resets_at === "string" ? Date.parse(value.resets_at) : NaN)
      : (typeof value.reset_at === "number" && Number.isFinite(value.reset_at) ? Math.round(value.reset_at * 1000) : NaN);
    return { name, remainingPercent, resetsAt: remainingPercent !== null && Number.isSafeInteger(reset) && reset >= 0 && !(kind === "codex" && used === 0) ? reset : null };
  }) };
}

export async function querySubscriptionQuota(
  kind: "claude" | "codex",
  credentials: unknown,
  options?: { fetcher?: typeof fetch; now?: number },
): Promise<SubscriptionQuota> {
  const now = options?.now ?? Date.now();
  const fetcher = options?.fetcher ?? ((input: string | URL | Request, init?: RequestInit) => proxyFetch(input, init));
  const auth = object(credentials);
  const oauth = object(kind === "claude" ? auth.claudeAiOauth ?? auth["claude.ai_oauth"] : auth.tokens);
  const token = text(kind === "claude" ? oauth.accessToken : oauth.access_token);
  const apiKeyOnly = kind === "codex" && (auth.auth_mode === "apikey" || (auth.auth_mode !== "chatgpt" && !!text(auth.OPENAI_API_KEY)));
  if (!token || apiKeyOnly) {
    throw new ProviderError(`未找到订阅登录，请先在 ${kind === "claude" ? "Claude Code" : "Codex"} 中登录官方订阅账号（API Key 不提供订阅配额）`);
  }
  if (kind === "claude" && typeof oauth.expiresAt === "number" && oauth.expiresAt <= now) throw new ProviderError("Claude Code 登录已过期，请在 CLI 中重新登录或刷新登录后重试");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (kind === "claude") headers["anthropic-beta"] = "oauth-2025-04-20";
  else {
    headers["User-Agent"] = "codex-cli";
    if (text(oauth.account_id)) headers["ChatGPT-Account-Id"] = text(oauth.account_id);
  }
  let response: Response;
  try {
    response = await fetcher(kind === "claude" ? "https://api.anthropic.com/api/oauth/usage" : "https://chatgpt.com/backend-api/wham/usage",
      { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch { throw new ProviderError("订阅配额查询失败或超时，请检查网络后重试"); }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new ProviderError("订阅登录已失效或没有查询权限，请在 CLI 中重新登录后重试");
    if (response.status === 429) throw new ProviderError("订阅查询过于频繁，请稍后重试");
    throw new ProviderError(`订阅配额查询失败（HTTP ${response.status}）`);
  }
  let body: unknown;
  try { body = await responseJson(response, 256_000); }
  catch { throw new ProviderError("订阅接口响应无效或读取超时，请稍后重试"); }
  return parseSubscriptionQuota(kind, body, now);
}

function normalizeGitHubDomain(enterpriseUrl: string | undefined): string {
  const raw = text(enterpriseUrl);
  if (!raw) return "github.com";
  let host = raw;
  if (/^https?:\/\//iu.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch {
      throw new ProviderError("GitHub Enterprise 地址格式无效");
    }
  } else {
    host = raw.replace(/\/.*$/u, "");
  }
  host = host.trim().toLowerCase().replace(/^api\./u, "");
  if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(host)) {
    throw new ProviderError("GitHub Enterprise 域名格式无效");
  }
  return host;
}

export function parseGitHubCopilotQuota(body: unknown, checkedAt = Date.now()): SubscriptionQuota {
  const root = object(body);
  const snapshots = object(root.quota_snapshots);
  const hasKnownShape =
    Object.hasOwn(root, "quota_snapshots") ||
    Object.hasOwn(root, "copilot_plan") ||
    Object.hasOwn(root, "access_type_sku");
  if (!hasKnownShape) {
    throw new ProviderError("GitHub Copilot 订阅接口返回了无法识别的配额数据");
  }

  const rawReset = text(root.quota_reset_date_utc) || text(root.quota_reset_date);
  const parsedReset = rawReset ? Date.parse(rawReset) : NaN;
  const resetsAt = Number.isSafeInteger(parsedReset) && parsedReset > 0 ? parsedReset : null;

  const poolSpecs: ReadonlyArray<readonly [string, string]> = [
    ["premium_interactions", "Premium Interactions"],
    ["chat", "Chat"],
    ["completions", "Completions"],
  ];

  const pools: SubscriptionQuotaPool[] = [];
  for (const [key, label] of poolSpecs) {
    if (!Object.hasOwn(snapshots, key) || snapshots[key] === null || snapshots[key] === undefined) continue;
    const snap = object(snapshots[key]);
    let remainingPercent: number | null = null;
    if (snap.unlimited === true) {
      remainingPercent = 100;
    } else if (typeof snap.percent_remaining === "number" && Number.isFinite(snap.percent_remaining)) {
      remainingPercent = Math.round(Math.max(0, Math.min(100, snap.percent_remaining)) * 100) / 100;
    } else if (
      typeof snap.remaining === "number" &&
      Number.isFinite(snap.remaining) &&
      typeof snap.entitlement === "number" &&
      Number.isFinite(snap.entitlement) &&
      snap.entitlement > 0
    ) {
      remainingPercent = Math.round(Math.max(0, Math.min(100, (snap.remaining / snap.entitlement) * 100)) * 100) / 100;
    }
    if (remainingPercent === null) continue;
    // Only omit completions when both primary pools are already reported and completions is unlimited
    if (key === "completions" && pools.length > 0 && snap.unlimited === true) continue;
    const windows: SubscriptionQuotaWindow[] = [
      { name: "five_hour", remainingPercent: null, resetsAt: null },
      { name: "seven_day", remainingPercent, resetsAt },
    ];
    pools.push({ id: key, label, windows });
  }

  // Fallback for legacy/free SKU payloads without quota_snapshots percentages
  if (pools.length === 0) {
    throw new ProviderError("GitHub Copilot 未返回可用的订阅配额百分比");
  }

  const strictest = pools.reduce<number | null>((min, pool) => {
    const val = pool.windows.find((w) => w.name === "seven_day")?.remainingPercent ?? null;
    if (val === null) return min;
    return min === null || val < min ? val : min;
  }, null);

  return {
    checkedAt,
    windows: [
      { name: "five_hour", remainingPercent: null, resetsAt: null },
      { name: "seven_day", remainingPercent: strictest, resetsAt },
    ],
    pools,
  };
}

export async function queryGitHubCopilotSubscriptionQuota(input: {
  githubToken: string;
  enterpriseUrl?: string;
  fetcher?: typeof fetch;
  now?: number;
}): Promise<SubscriptionQuota> {
  const token = text(input.githubToken);
  if (!token) {
    throw new ProviderError("未找到 GitHub Copilot OAuth 登录凭据");
  }
  const domain = normalizeGitHubDomain(input.enterpriseUrl);
  const fetcher = input.fetcher ?? ((url: string | URL | Request, init?: RequestInit) => proxyFetch(url, init));
  const now = input.now ?? Date.now();
  let response: Response;
  try {
    response = await fetcher(`https://api.${domain}/copilot_internal/user`, {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/json",
        "User-Agent": "GitHubCopilotChat/0.35.0",
        "Editor-Version": "vscode/1.107.0",
        "Editor-Plugin-Version": "copilot-chat/0.35.0",
        "Copilot-Integration-Id": "vscode-chat",
        "X-GitHub-Api-Version": "2025-05-01",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ProviderError("GitHub Copilot 订阅配额查询失败或超时，请检查网络后重试");
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError("GitHub Copilot 登录已失效或没有查询权限，请重新登录后重试");
    }
    if (response.status === 429) {
      throw new ProviderError("GitHub Copilot 配额查询过于频繁，请稍后重试");
    }
    throw new ProviderError(`GitHub Copilot 配额查询失败（HTTP ${response.status}）`);
  }
  let body: unknown;
  try {
    body = await responseJson(response, 256_000);
  } catch {
    throw new ProviderError("GitHub Copilot 订阅响应无效或读取超时");
  }
  return parseGitHubCopilotQuota(body, now);
}

export function parseGoogleCloudCodeQuota(body: unknown, checkedAt = Date.now()): SubscriptionQuota {
  const root = object(body);
  const buckets = Array.isArray(root.buckets) ? root.buckets.map(object) : [];
  if (buckets.length === 0) {
    throw new ProviderError("Google Cloud Code 未返回可用的配额桶数据");
  }
  const families: Array<{ id: string; label: string; match: string; remaining: number; resetsAt: number | null; found: boolean }> = [
    { id: "gemini-pro", label: "Gemini Pro", match: "pro", remaining: 1, resetsAt: null, found: false },
    { id: "gemini-flash", label: "Gemini Flash", match: "flash", remaining: 1, resetsAt: null, found: false },
  ];
  for (const b of buckets) {
    const modelId = text(b.modelId || b.bucketId).toLowerCase();
    const frac = typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)
      ? Math.max(0, Math.min(1, b.remainingFraction))
      : null;
    if (!modelId || frac === null) continue;
    const rawReset = text(b.resetTime);
    const parsedReset = rawReset ? Date.parse(rawReset) : NaN;
    const resetMs = Number.isSafeInteger(parsedReset) && parsedReset > 0 ? parsedReset : null;
    for (const fam of families) {
      if (modelId.includes(fam.match)) {
        if (!fam.found || frac < fam.remaining) {
          fam.remaining = frac;
          fam.resetsAt = resetMs;
        }
        fam.found = true;
      }
    }
  }
  const pools: SubscriptionQuotaPool[] = families
    .filter((f) => f.found)
    .map((f) => ({
      id: f.id,
      label: f.label,
      windows: [
        { name: "five_hour", remainingPercent: null, resetsAt: null },
        { name: "seven_day", remainingPercent: Math.round(f.remaining * 10_000) / 100, resetsAt: f.resetsAt },
      ],
    }));
  if (pools.length === 0) {
    throw new ProviderError("Google Cloud Code 未返回可识别的模型配额数据");
  }
  const strictest = pools.reduce<{ pct: number | null; resetsAt: number | null }>(
    (acc, pool) => {
      const win = pool.windows.find((w) => w.name === "seven_day");
      const pct = win?.remainingPercent ?? null;
      if (pct === null) return acc;
      if (acc.pct === null || pct < acc.pct) {
        return { pct, resetsAt: win?.resetsAt ?? null };
      }
      return acc;
    },
    { pct: null, resetsAt: null },
  );
  return {
    checkedAt,
    windows: [
      { name: "five_hour", remainingPercent: null, resetsAt: null },
      { name: "seven_day", remainingPercent: strictest.pct, resetsAt: strictest.resetsAt },
    ],
    pools,
  };
}

export async function queryGoogleCloudCodeQuota(input: {
  accessToken: string;
  fetcher?: typeof fetch;
  now?: number;
}): Promise<SubscriptionQuota> {
  const token = text(input.accessToken);
  if (!token) {
    throw new ProviderError("未找到 Google Cloud Code OAuth 登录凭据");
  }
  const fetcher = input.fetcher ?? ((url: string | URL | Request, init?: RequestInit) => proxyFetch(url, init));
  const now = input.now ?? Date.now();
  let response: Response;
  try {
    response = await fetcher("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ProviderError("Google Cloud Code 配额查询失败或超时");
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError("Google Cloud Code 登录已失效或没有查询权限");
    }
    if (response.status === 429) {
      throw new ProviderError("Google Cloud Code 配额查询过于频繁，请稍后重试");
    }
    throw new ProviderError(`Google Cloud Code 配额查询失败（HTTP ${response.status}）`);
  }
  let body: unknown;
  try {
    body = await responseJson(response, 512_000);
  } catch {
    throw new ProviderError("Google Cloud Code 配额响应无效");
  }
  return parseGoogleCloudCodeQuota(body, now);
}
