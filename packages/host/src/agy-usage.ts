import { execFile } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { SubscriptionQuota, SubscriptionQuotaPool, SubscriptionQuotaWindow } from "@orbis/protocol";
import { agyAcpTokenPath, agyHubTokenPath, agyProfile, parseAgyOAuthTokenMetadata, tokensHaveConflictingIdentity, type AgyOAuthTokenMetadata } from "./agy-auth.js";
import type { AgyAuthConfig } from "./agy-auth.js";
import { resolveAgy } from "./agy-client.js";
import { ProviderError } from "./provider-error.js";
import { proxyFetch, resolveProxyUrl, responseJson } from "./provider-network.js";

const GOOGLE_DAILY = "https://daily-cloudcode-pa.googleapis.com";
const GOOGLE_PROD = "https://cloudcode-pa.googleapis.com";
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_BUCKETS = 32;
const MIN_AGY_CLI_USAGE_VERSION: readonly [number, number, number] = [1, 5, 28];
const AGY_CLI_USAGE_TIMEOUT_MS = 20_000;
const AGY_CLI_VERSION_TIMEOUT_MS = 5_000;
type AgyUsageFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const execute = promisify(execFile);

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const boundedText = (value: unknown, max: number): string => text(value).replace(/\p{Cc}/gu, "").slice(0, max);
const missing = (error: unknown): boolean => object(error).code === "ENOENT";

// ORBIS_NO_KEYCHAIN=1 keeps isolated runs on credential files, avoiding macOS prompts after re-signing.
const keychainDisabled = (): boolean => {
  const value = (process.env.ORBIS_NO_KEYCHAIN ?? "").toLowerCase();
  return value === "1" || value === "true";
};

/** go-keyring prefixes UTF-8 when the platform's credential store cannot retain it directly. */
export function decodeAgyKeyringSecret(secret: ArrayLike<number>): string {
  const value = new TextDecoder().decode(Uint8Array.from(secret));
  if (value.startsWith("go-keyring-base64:")) return Buffer.from(value.slice("go-keyring-base64:".length), "base64").toString("utf8");
  if (value.startsWith("go-keyring-encoded:")) return Buffer.from(value.slice("go-keyring-encoded:".length), "hex").toString("utf8");
  return value;
}

/** macOS `security find-generic-password -w` prints hex when the keychain item contains newlines or non-ASCII bytes. */
export function decodeMacosSecuritySecret(trimmed: string): string {
  if (!trimmed) return "";
  if (/^[0-9a-f]+$/iu.test(trimmed) && trimmed.length % 2 === 0) {
    const decoded = decodeAgyKeyringSecret(Buffer.from(trimmed, "hex"));
    if (decoded.trimStart().startsWith("{")) return decoded;
  }
  return decodeAgyKeyringSecret(Buffer.from(trimmed, "utf8"));
}

const WINDOWS_CRED_READ_SCRIPT = [
  "$code = @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class OrbisCredRead {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
  "  struct CREDENTIAL {",
  "    public uint Flags; public uint Type; public string TargetName; public string Comment;",
  "    public long LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob;",
  "    public uint Persist; public uint AttributeCount; public IntPtr Attributes;",
  "    public string TargetAlias; public string UserName;",
  "  }",
  "  [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]",
  "  static extern bool CredRead(string target, uint type, uint flags, out IntPtr ptr);",
  "  [DllImport(\"advapi32.dll\", SetLastError = true)]",
  "  static extern void CredFree(IntPtr ptr);",
  "  public static string Read(string target) {",
  "    IntPtr ptr;",
  "    if (!CredRead(target, 1, 0, out ptr)) return \"\";",
  "    try {",
  "      var cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));",
  "      if (cred.CredentialBlobSize == 0 || cred.CredentialBlobSize > 1048576 || cred.CredentialBlob == IntPtr.Zero) return \"\";",
  "      var bytes = new byte[cred.CredentialBlobSize];",
  "      Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);",
  "      return Convert.ToBase64String(bytes);",
  "    } finally { CredFree(ptr); }",
  "  }",
  "}",
  "'@",
  "Add-Type -TypeDefinition $code | Out-Null",
  "[Console]::Out.Write([OrbisCredRead]::Read('gemini:antigravity'))",
].join("\n");

async function readAgyKeyringSecret(): Promise<string | undefined> {
  try {
    if (process.platform === "darwin") {
      if (keychainDisabled()) return undefined;
      const { stdout } = await execute("/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
        { timeout: 8_000, maxBuffer: 256_000 });
      const trimmed = stdout.trim();
      return trimmed ? decodeMacosSecuritySecret(trimmed) : undefined;
    }
    if (process.platform === "win32") {
      const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CRED_READ_SCRIPT],
        { timeout: 8_000, maxBuffer: 2_097_152, windowsHide: true });
      const trimmed = stdout.trim();
      return trimmed ? decodeAgyKeyringSecret(Buffer.from(trimmed, "base64")) : undefined;
    }
    if (process.platform === "linux") {
      const { stdout } = await execute("secret-tool", ["lookup", "service", "gemini", "username", "antigravity"],
        { timeout: 8_000, maxBuffer: 256_000 });
      const trimmed = stdout.trim();
      return trimmed ? decodeAgyKeyringSecret(Buffer.from(trimmed, "utf8")) : undefined;
    }
    return undefined;
  } catch {
    // A missing/locked keyring is an unavailable credential source, not an auth token to log.
    return undefined;
  }
}

async function readAccessToken(
  stateDir: string,
  auth: AgyAuthConfig,
  now = Date.now(),
  instanceId?: string,
  explicitTokenFilePath?: string | null,
  allowKeyringFallback = true,
): Promise<string> {
  const profile = agyProfile(stateDir, auth.authMethod, instanceId);
  const candidatePaths = explicitTokenFilePath
    ? [explicitTokenFilePath]
    : [agyAcpTokenPath(profile), agyHubTokenPath(profile)];
  const parsedCandidates: { meta: AgyOAuthTokenMetadata; mtimeMs: number }[] = [];
  let sawParseError = false;
  let sawExpired = false;
  for (const tokenPath of candidatePaths) {
    let raw: string | undefined;
    let mtimeMs = 0;
    try {
      const [fileRaw, info] = await Promise.all([readFile(tokenPath, "utf8"), stat(tokenPath)]);
      raw = fileRaw;
      mtimeMs = info.mtimeMs;
    } catch (error) {
      if (!missing(error)) throw new ProviderError("无法读取 Antigravity CLI 登录状态，请稍后重试");
      continue;
    }
    const meta = parseAgyOAuthTokenMetadata(raw);
    raw = undefined;
    if (!meta.valid) {
      sawParseError = true;
      continue;
    }
    parsedCandidates.push({ meta, mtimeMs });
  }
  if (parsedCandidates.length > 0) {
    let ordered = parsedCandidates;
    if (
      parsedCandidates.length === 2 &&
      tokensHaveConflictingIdentity(parsedCandidates[0]!.meta, parsedCandidates[1]!.meta)
    ) {
      // Cross-account files: strictly prefer the most recently written credential (`mtimeMs`);
      // never fall back to a stale account's unexpired token if the active account's token expired.
      const newest = parsedCandidates[0]!.mtimeMs >= parsedCandidates[1]!.mtimeMs
        ? parsedCandidates[0]!
        : parsedCandidates[1]!;
      ordered = [newest];
    } else {
      ordered = [...parsedCandidates].sort((a, b) => {
        if (a.meta.expiryMs !== null && b.meta.expiryMs !== null && a.meta.expiryMs !== b.meta.expiryMs) {
          return b.meta.expiryMs - a.meta.expiryMs;
        }
        if (a.meta.expiryMs !== null && b.meta.expiryMs === null) return -1;
        if (a.meta.expiryMs === null && b.meta.expiryMs !== null) return 1;
        return b.mtimeMs - a.mtimeMs;
      });
    }
    for (const item of ordered) {
      if (item.meta.hasExpiryField && (item.meta.expiryMs === null || item.meta.expiryMs <= now + 60_000)) {
        sawExpired = true;
        continue;
      }
      return item.meta.accessToken;
    }
  }
  let source: string | undefined;
  // The personal CLI code flow is forced to its private profile file. Enterprise ACP may use the
  // native keyring when active, which is read in place and never copied into Orbis storage.
  if (auth.authMethod === "oauth-business") {
    if (!allowKeyringFallback) {
      throw new ProviderError("非当前激活的企业账号使用系统凭据库存储，需切换激活后方可查询配额");
    }
    source = await readAgyKeyringSecret();
  }
  if (!source) {
    if (sawExpired) throw new ProviderError("Antigravity 登录已过期，请在 Host 重新登录后重试");
    if (sawParseError) throw new ProviderError("Antigravity CLI 登录状态无法识别，请重新登录");
    throw new ProviderError("未找到 Google 账号登录，请先在 Host 登录 Antigravity");
  }
  const meta = parseAgyOAuthTokenMetadata(source);
  // Avoid retaining the CLI's serialized refresh credential beyond parsing the access token.
  source = undefined;
  if (!meta.valid) {
    throw new ProviderError("Antigravity CLI 登录状态无法识别，请重新登录");
  }
  if (meta.hasExpiryField && (meta.expiryMs === null || meta.expiryMs <= now + 60_000)) {
    throw new ProviderError("Antigravity 登录已过期，请在 Host 重新登录后重试");
  }
  return meta.accessToken;
}

function bucketWindow(bucket: JsonObject): SubscriptionQuotaWindow | undefined {
  const name = bucket.window === "5h" ? "five_hour" : bucket.window === "weekly" ? "seven_day" : undefined;
  const remainingFraction = bucket.remainingFraction;
  if (!name || typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction)) return undefined;
  const fraction = Math.max(0, Math.min(1, remainingFraction));
  const parsedReset = typeof bucket.resetTime === "string" ? Date.parse(bucket.resetTime) : NaN;
  const resetsAt = Number.isSafeInteger(parsedReset) && parsedReset >= 0 ? parsedReset : null;
  return { name, remainingPercent: Math.round(fraction * 10_000) / 100, resetsAt };
}

function poolIdForBucket(bucketId: string, window: unknown): string {
  const suffix = window === "5h" ? /[-_]5h$/iu : window === "weekly" ? /[-_]weekly$/iu : undefined;
  const normalized = suffix ? bucketId.replace(suffix, "") : bucketId;
  return normalized || bucketId;
}

function familyLabel(poolId: string, groupName: string): string {
  if (poolId === "gemini-argon" || poolId.startsWith("gemini-argon-")) return groupName || "Gemini Argon";
  if (poolId === "gemini-carbon" || poolId.startsWith("gemini-carbon-")) return groupName || "Gemini Carbon";
  if (poolId === "gemini" || poolId.startsWith("gemini-")) return "Gemini";
  if (poolId === "3p" || poolId.startsWith("3p-")) return "Claude & GPT (shared)";
  return groupName || poolId;
}

function poolsFromSummary(value: unknown): SubscriptionQuotaPool[] {
  const summary = object(value);
  const groups = Array.isArray(summary.groups) ? summary.groups.map(object) : [];
  const useGroups = groups.some(group => Array.isArray(group.buckets) && group.buckets.length > 0)
    ? groups : [{ buckets: summary.buckets }];
  const pools = new Map<string, { id: string; label: string; values: Partial<Record<"five_hour" | "seven_day", SubscriptionQuotaWindow>> }>();
  for (const group of useGroups) {
    const groupName = boundedText(group.displayName, 128);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const value of buckets) {
      const bucket = object(value);
      if (bucket.disabled === true) continue;
      const rawId = boundedText(bucket.bucketId, 256);
      const window = bucketWindow(bucket);
      if (!rawId || !window) continue;
      const id = poolIdForBucket(rawId, bucket.window);
      const previous = pools.get(id);
      if (previous) {
        // Keep the stricter duplicate reading if both Cloud Code hosts return the same bucket.
        const old = previous.values[window.name];
        if (!old || (window.remainingPercent ?? 100) < (old.remainingPercent ?? 100)) previous.values[window.name] = window;
        continue;
      }
      if (pools.size >= MAX_BUCKETS) continue;
      pools.set(id, { id, label: familyLabel(id, groupName), values: { [window.name]: window } });
    }
  }
  return [...pools.values()].map(pool => ({ id: pool.id, label: pool.label,
    windows: (["five_hour", "seven_day"] as const).map(name => pool.values[name] ?? { name, remainingPercent: null, resetsAt: null }) }));
}

function aggregateWindows(pools: SubscriptionQuotaPool[]): SubscriptionQuotaWindow[] {
  return (["five_hour", "seven_day"] as const).map(name => {
    const values = pools.flatMap(pool => pool.windows).filter(window => window.name === name && window.remainingPercent !== null);
    const strictest = values.reduce<SubscriptionQuotaWindow | undefined>((best, candidate) =>
      !best || candidate.remainingPercent! < best.remainingPercent! ? candidate : best, undefined);
    return { name, remainingPercent: strictest?.remainingPercent ?? null, resetsAt: strictest?.resetsAt ?? null };
  });
}

export function parseAgyCliVersion(stdout: string): [number, number, number] | undefined {
  for (const raw of stdout.trim().split(/\s+/)) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw);
    if (match) {
      return [Number(match[1]), Number(match[2]), Number(match[3])];
    }
  }
  return undefined;
}

export function isAgyVersionAtLeast(
  version: readonly [number, number, number],
  minimum: readonly [number, number, number] = MIN_AGY_CLI_USAGE_VERSION,
): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i]! !== minimum[i]!) return version[i]! > minimum[i]!;
  }
  return true;
}

export function parseAgyCliUsageJson(raw: string, now = Date.now()): SubscriptionQuota | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const root = object(parsed);
  if (root.status !== "SUCCESS") return undefined;
  const groups = Array.isArray(object(object(root.command).data).groups)
    ? (object(object(root.command).data).groups as unknown[]).map(object)
    : [];
  const normalizedGroups = groups.map(group => ({
    displayName: boundedText(group.name, 128),
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).map(item => {
      const bucket = object(item);
      return {
        bucketId: bucket.id,
        window: bucket.window,
        remainingFraction: bucket.remaining_fraction,
        resetTime: bucket.reset_time,
        disabled: bucket.disabled,
      };
    }),
  }));
  const pools = poolsFromSummary({ groups: normalizedGroups });
  if (!pools.some(pool => pool.windows.some(window => window.remainingPercent !== null))) return undefined;
  return { checkedAt: now, windows: aggregateWindows(pools), pools };
}

async function buildAgyUsageEnv(baseEnv: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  // Never let ambient API key vars divert `agy usage` away from the signed-in Google account.
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;
  const hasProxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    .some(key => Boolean(env[key]?.trim()));
  if (!hasProxy) {
    const proxyUrl = await resolveProxyUrl(new URL(GOOGLE_DAILY), baseEnv);
    if (proxyUrl) {
      if (/^socks/i.test(proxyUrl)) {
        env.ALL_PROXY = proxyUrl;
        env.all_proxy = proxyUrl;
      } else {
        env.HTTPS_PROXY = proxyUrl;
        env.https_proxy = proxyUrl;
        env.HTTP_PROXY = proxyUrl;
        env.http_proxy = proxyUrl;
      }
    }
  }
  return env;
}

type CachedAgyCliVersion = {
  signature: string;
  expiresAt: number;
  version: [number, number, number];
};

const MAX_AGY_VERSION_CACHE_ENTRIES = 16;
const AGY_VERSION_CACHE_TTL_MS = 10 * 60_000;
const agyCliVersionCache = new Map<string, CachedAgyCliVersion>();
const agyCliVersionInFlight = new Map<string, Promise<[number, number, number] | undefined>>();

export function clearAgyCliVersionCacheForTests(): void {
  agyCliVersionCache.clear();
  agyCliVersionInFlight.clear();
}

export function isNativeExecutableHeader(header: Uint8Array): boolean {
  if (header.length < 2) return false;
  // Windows PE ("MZ")
  if (header[0] === 0x4d && header[1] === 0x5a) return true;
  if (header.length < 4) return false;
  // Linux ELF ("\x7fELF")
  if (
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    return true;
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const magic = view.getUint32(0, false);
  if (
    magic === 0xfeedface ||
    magic === 0xcefaedfe ||
    magic === 0xfeedfacf ||
    magic === 0xcffaedfe
  ) {
    return true;
  }
  // macOS Universal Mach-O fat binary (nfat_arch in 1..16, distinguishing from Java 0xCAFEBABE class files).
  if ((magic === 0xcafebabe || magic === 0xbebafeca) && header.length >= 8) {
    const nfatArch = view.getUint32(4, magic === 0xbebafeca);
    return nfatArch >= 1 && nfatArch <= 16;
  }
  return false;
}

async function nativeBinarySignature(
  command: string,
  prefixArgs: readonly string[],
): Promise<string | undefined> {
  // Wrapper scripts or Node shims (`prefixArgs.length > 0` or `#!` text scripts) may delegate to
  // another downstream binary whose upgrades/downgrades do not alter the wrapper file's own stat;
  // only cache persistently when `command` itself is a compiled native executable.
  if (prefixArgs.length > 0) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(command, "r");
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, 8, 0);
    if (!isNativeExecutableHeader(header.subarray(0, bytesRead))) {
      return undefined;
    }
    return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function resolveVerifiedAgyCliVersion(
  command: string,
  prefixArgs: readonly string[],
  childEnv: NodeJS.ProcessEnv,
): Promise<[number, number, number] | undefined> {
  const cacheKey = [command, ...prefixArgs].join("\0");
  const nativeSig = await nativeBinarySignature(command, prefixArgs);
  const nowMs = Date.now();
  if (nativeSig !== undefined) {
    const cached = agyCliVersionCache.get(cacheKey);
    if (cached && cached.signature === nativeSig && nowMs < cached.expiresAt) {
      return cached.version;
    }
  }
  const inFlightKey = nativeSig !== undefined ? `${cacheKey}\0${nativeSig}` : cacheKey;
  const existing = agyCliVersionInFlight.get(inFlightKey);
  if (existing) return existing;
  const probe = (async (): Promise<[number, number, number] | undefined> => {
    const versionOut = await execute(command, [...prefixArgs, "--version"], {
      env: childEnv,
      timeout: AGY_CLI_VERSION_TIMEOUT_MS,
      maxBuffer: 64_000,
      windowsHide: true,
    });
    const parsedVersion = parseAgyCliVersion(versionOut.stdout);
    if (parsedVersion && nativeSig !== undefined) {
      if (agyCliVersionCache.size >= MAX_AGY_VERSION_CACHE_ENTRIES) {
        agyCliVersionCache.clear();
      }
      agyCliVersionCache.set(cacheKey, {
        signature: nativeSig,
        expiresAt: Date.now() + AGY_VERSION_CACHE_TTL_MS,
        version: parsedVersion,
      });
    }
    return parsedVersion;
  })();
  agyCliVersionInFlight.set(inFlightKey, probe);
  try {
    return await probe;
  } finally {
    if (agyCliVersionInFlight.get(inFlightKey) === probe) {
      agyCliVersionInFlight.delete(inFlightKey);
    }
  }
}

async function queryAgyQuotaViaCli(now: number, env: NodeJS.ProcessEnv = process.env): Promise<SubscriptionQuota | undefined> {
  let command: string;
  let prefixArgs: string[];
  try {
    const resolved = await resolveAgy(env);
    command = resolved.command;
    prefixArgs = resolved.prefixArgs;
  } catch {
    return undefined;
  }
  const childEnv = await buildAgyUsageEnv(env);
  try {
    const parsedVersion = await resolveVerifiedAgyCliVersion(command, prefixArgs, childEnv);
    // Avoid querying agy < 1.5.28 under Unified Google Session (may report a previous account's quota).
    if (!parsedVersion || !isAgyVersionAtLeast(parsedVersion)) return undefined;
  } catch {
    return undefined;
  }
  try {
    const { stdout } = await execute(command, [...prefixArgs, "usage", "--json"], {
      env: childEnv,
      timeout: AGY_CLI_USAGE_TIMEOUT_MS,
      maxBuffer: MAX_RESPONSE_BYTES,
      windowsHide: true,
    });
    return parseAgyCliUsageJson(stdout, now);
  } catch {
    return undefined;
  }
}

export async function queryAgySubscriptionQuotaFromTokenSource(input: {
  stateDir: string;
  auth: AgyAuthConfig;
  fetcher?: AgyUsageFetch;
  now?: number;
  instanceId?: string;
  tokenFilePath?: string | null;
  allowKeyringFallback?: boolean;
}): Promise<SubscriptionQuota> {
  const {
    stateDir,
    auth,
    fetcher = proxyFetch,
    now = Date.now(),
    instanceId,
    tokenFilePath,
    allowKeyringFallback = true,
  } = input;
  if (auth.authMethod !== "oauth-personal" && auth.authMethod !== "oauth-business") {
    throw new ProviderError("API Key 和 Agent Platform 不提供 Google 账号订阅配额");
  }
  // Option B: active account prefers the official `agy usage --json` CLI command (>= 1.5.28)
  // with proxy env propagation; standby multi-account probes keep the direct token-source path.
  if (fetcher === proxyFetch && !tokenFilePath && allowKeyringFallback) {
    const cliQuota = await queryAgyQuotaViaCli(now);
    if (cliQuota) return cliQuota;
  }
  const accessToken = await readAccessToken(
    stateDir,
    auth,
    now,
    instanceId,
    tokenFilePath,
    allowKeyringFallback,
  );
  const primary = auth.authMethod === "oauth-personal" ? GOOGLE_DAILY : GOOGLE_PROD;
  const endpoints = [primary, primary === GOOGLE_DAILY ? GOOGLE_PROD : GOOGLE_DAILY];
  let rejected = false;
  let rateLimited = false;
  const results = await Promise.all(endpoints.map(async endpoint => {
    let response: Response | undefined;
    try {
      response = await fetcher(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json",
          "Content-Type": "application/json", "User-Agent": `antigravity/hub/2.24.0 (aidev_client; os_type=${process.platform}; arch=${process.arch}; cl=963137146)` },
        body: JSON.stringify(auth.authMethod === "oauth-business" && auth.gcpProject ? { project: auth.gcpProject } : {}),
      });
      if (response.status === 401 || response.status === 403) { rejected = true; await response.body?.cancel(); return []; }
      if (response.status === 429) { rateLimited = true; await response.body?.cancel(); return []; }
      if (!response.ok) { await response.body?.cancel(); return []; }
      return poolsFromSummary(await responseJson(response, MAX_RESPONSE_BYTES));
    } catch {
      await response?.body?.cancel().catch(() => {});
      return [];
    }
  }));
  const byId = new Map<string, SubscriptionQuotaPool>();
  // The selected tier wins duplicate windows; the alternate host fills unreported windows.
  for (const pool of results.flat()) {
    const previous = byId.get(pool.id);
    if (!previous) { byId.set(pool.id, pool); continue; }
    byId.set(pool.id, { ...previous, windows: previous.windows.map(window => {
      const alternate = pool.windows.find(item => item.name === window.name);
      return window.remainingPercent === null && alternate && alternate.remainingPercent !== null ? alternate : window;
    }) });
  }
  const pools = [...byId.values()].slice(0, MAX_BUCKETS);
  if (!pools.some(pool => pool.windows.some(window => window.remainingPercent !== null))) {
    if (rejected) throw new ProviderError("Google 登录已失效或没有读取配额的权限，请在 Host 重新登录后重试");
    if (rateLimited) throw new ProviderError("Google 配额查询过于频繁，请稍后重试");
    throw new ProviderError("Google 没有返回可用的 Antigravity 配额，请稍后重试");
  }
  return { checkedAt: now, windows: aggregateWindows(pools), pools };
}

/** Reads quota from Google's Cloud Code endpoint using the CLI-owned OAuth token; tokens never leave this function. */
export async function queryAgySubscriptionQuota(stateDir: string, auth: AgyAuthConfig,
  fetcher: AgyUsageFetch = proxyFetch, now = Date.now(), instanceId?: string): Promise<SubscriptionQuota> {
  return queryAgySubscriptionQuotaFromTokenSource({
    stateDir,
    auth,
    fetcher,
    now,
    ...(instanceId !== undefined ? { instanceId } : {}),
  });
}
