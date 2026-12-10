import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import { executeLocalMcpTool, MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";

export interface LocalMcpAuthState {
  pairingCode: string;
  authorizedClients: number;
}

export interface LocalMcpServerOptions {
  getOrigin: () => string;
  getHostName?: () => string | undefined;
  stateFile: string;
  onStateChange?: (state: LocalMcpAuthState) => void;
}

type ClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  secretHash?: string;
  createdAt: number;
}

interface PersistedGrants {
  version: 1 | 2;
  grants: Array<{ hash: string; createdAt: number }>;
  approvalSecret?: string;
  refreshTokens?: Array<{ hash: string; clientId: string; createdAt: number }>;
  clients?: RegisteredClient[];
}

interface SignedApprovalPayload {
  v: 1;
  n: string;
  i: string;
  u: string;
  s: string;
  c: string;
  m: string;
  e: number;
}

interface CompletedApprovalRedirect {
  location: string;
  code: string;
  submittedCodeHash: string;
  expiresAt: number;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_MCP_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PAIRING_ATTEMPTS = 5;
const MAX_CONSUMED_APPROVALS = 256;
const MAX_PENDING_CODES = 32;
const MAX_REGISTERED_CLIENTS = 256;
const APPROVAL_TTL_MS = 15 * 60_000;
const APPROVAL_RETRY_WINDOW_MS = 15_000;
const CODE_TTL_MS = 3 * 60_000;
const ACCESS_TOKEN_TTL_SECONDS = 3600;

const GEMINI_REDIRECT_RE =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ar]\/[A-Za-z0-9_-][A-Za-z0-9._~-]*$/;

const TRUSTED_FIRST_PARTY_HOSTS = new Set([
  "gemini.google.com",
  "antigravity.google",
  "antigravity.google.com",
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "claude.ai",
]);

function sha256Buf(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256B64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function safeEqualText(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function safeEqualHexHash(candidatePlaintext: string, expectedHex: string): boolean {
  const candidate = Buffer.from(sha256Hex(candidatePlaintext), "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

function generateReadablePairingCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length]!;
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isTrustedGoogleHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === "gemini.google.com" ||
    h.endsWith(".google.com") ||
    h.endsWith(".googleusercontent.com") ||
    h.endsWith(".googleapis.com")
  );
}

function isValidOAuthRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || !raw || /[\s\\#*]/.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.hash) return false;
  const isLoopbackHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLoopbackHttp) return false;
  if (parsed.searchParams.has("iss")) return false;
  return true;
}

/**
 * Unregistered static client_ids are only permitted to redirect back to known
 * first-party AI connector hosts or local CLI loopback callbacks. Arbitrary
 * third-party domains must register via `/auth/register` first.
 */
function isTrustedUnregisteredRedirect(raw: string): boolean {
  if (!isValidOAuthRedirectUri(raw)) return false;
  if (GEMINI_REDIRECT_RE.test(raw)) return true;
  const parsed = new URL(raw);
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "[::1]")) {
    return true;
  }
  return TRUSTED_FIRST_PARTY_HOSTS.has(host);
}

function parseBasicAuthClientCredentials(req: IncomingMessage): { clientId: string; clientSecret: string } | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice("Basic ".length).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, colon)),
      clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
    };
  } catch {
    return null;
  }
}

function corsHeaders(req: IncomingMessage): Record<string, string> {
  const reqOrigin = req.headers.origin;
  return {
    "access-control-allow-origin": typeof reqOrigin === "string" && reqOrigin ? reqOrigin : "*",
    "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    "access-control-expose-headers": "WWW-Authenticate, Retry-After, MCP-Protocol-Version",
    "access-control-max-age": "600",
  };
}

async function readBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("body_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    ...corsHeaders(req),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html)),
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https: http://127.0.0.1:* http://localhost:*",
  });
  res.end(html);
}

function prefersHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  return typeof accept === "string" && accept.includes("text/html");
}

function renderInvalidSessionPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Orbis 本机 MCP 授权</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #eceef2; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
  .card { width: 100%; max-width: 420px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p { margin: 8px 0; font-size: 14px; line-height: 1.5; color: #b7becb; }
  .err { color: #ff7b7b; font-size: 13px; background: rgba(255, 123, 123, 0.1); padding: 12px; border-radius: 8px; margin-top: 14px; }
</style>
</head>
<body>
  <div class="card">
    <h1>授权会话已失效</h1>
    <p class="err">当前授权页面已过期或已完成提交。请关闭此窗口，回到 Gemini 重新点击连接。</p>
  </div>
</body>
</html>`;
}

function renderConsentPage(opts: {
  hostName?: string;
  clientName: string;
  callbackHost: string;
  isGoogleHost: boolean;
  hasActivePairingCode: boolean;
  approvalId?: string;
  csrfToken?: string;
  retryUrl?: string;
  errorMessage?: string;
}): string {
  const safeHostName = opts.hostName ? escapeHtml(opts.hostName) : "";
  const safeClient = escapeHtml(opts.clientName);
  const safeHost = escapeHtml(opts.callbackHost);
  const hostNote = opts.isGoogleHost
    ? `<p class="hint">回调域名为 Google 官方域名 (${safeHost})</p>`
    : `<p class="warn">注意：回调域名 ${safeHost} 不是 Google 官方域名，请确认这是你自己发起的连接</p>`;
  const errorBlock = opts.errorMessage
    ? `<p class="err">${escapeHtml(opts.errorMessage)}</p>`
    : "";
  const retryLink = opts.retryUrl
    ? `<a class="btn" href="${escapeHtml(opts.retryUrl)}">已生成新授权码，重新加载</a>`
    : "";
  const actionBlock = opts.hasActivePairingCode && opts.approvalId && opts.csrfToken
    ? `<form method="POST" action="/auth/approve">
        <input type="hidden" name="approval_id" value="${escapeHtml(opts.approvalId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}" />
        <label for="pairing_code">输入 Orbis 桌面端显示的一次性授权码</label>
        <input id="pairing_code" name="pairing_code" type="text" autocomplete="off" spellcheck="false" placeholder="例如 ABCD-EFGH" required autofocus />
        <button type="submit">允许此客户端连接本机</button>
      </form>`
    : `<div class="locked">当前未开放新客户端配对。请在 Orbis 桌面端「设置 → Gemini MCP」中点击「生成新授权码」后刷新本页。${retryLink}</div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeHostName ? `Orbis MCP 授权 · ${safeHostName}` : "Orbis 本机 MCP 授权"}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #eceef2; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
  .card { width: 100%; max-width: 420px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p { margin: 8px 0; font-size: 14px; line-height: 1.5; color: #b7becb; }
  .meta { background: #11141a; border: 1px solid #252a34; border-radius: 10px; padding: 12px; margin: 14px 0; font-size: 13px; }
  .meta strong { color: #f3f5f9; }
  .hint { color: #7fd19a; font-size: 13px; }
  .warn { color: #f5b962; font-size: 13px; }
  .err { color: #ff7b7b; font-size: 13px; background: rgba(255, 123, 123, 0.1); padding: 10px; border-radius: 8px; }
  .locked { background: #141820; border: 1px solid #2c3240; border-radius: 10px; padding: 14px; font-size: 13px; color: #cfd5e2; margin-top: 16px; }
  label { display: block; font-size: 13px; color: #d7dce6; margin: 16px 0 6px; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #353c4b; background: #0f1218; color: #fff; font-size: 16px; letter-spacing: 1px; text-transform: uppercase; }
  button, a.btn { display: block; width: 100%; box-sizing: border-box; margin-top: 14px; padding: 11px 14px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 14px; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; }
  button:hover, a.btn:hover { background: #2563eb; }
</style>
</head>
<body>
  <div class="card">
    <h1>${safeHostName ? `授权连接到 ${safeHostName}` : "授权连接到你的本机 Orbis"}</h1>
    <p>授权后，该客户端可通过端到端加密通道操作本机文件并执行命令。</p>
    <div class="meta">
      ${safeHostName ? `<div>目标电脑：<strong>${safeHostName}</strong></div>` : ""}
      <div>客户端：<strong>${safeClient}</strong></div>
      <div>回调地址：<strong>${safeHost}</strong></div>
    </div>
    ${hostNote}
    ${errorBlock}
    ${actionBlock}
  </div>
</body>
</html>`;
}

export class LocalGeminiMcpServer {
  private readonly options: LocalMcpServerOptions;
  private readonly grantHashes = new Set<string>();
  private readonly refreshTokens = new Map<string, { clientId: string; createdAt: number }>();
  private readonly registeredClients = new Map<string, RegisteredClient>();
  private readonly consumedApprovals = new Map<string, number>();
  private readonly completedApprovals = new Map<string, CompletedApprovalRedirect>();
  private readonly pendingCodes = new Map<string, PendingCode>();
  private approvalSecret = "";
  private pairingCode = "";
  private failedPairingAttempts = 0;
  private loaded = false;
  private persistence = Promise.resolve();

  constructor(options: LocalMcpServerOptions) {
    this.options = options;
  }

  getAuthState(): LocalMcpAuthState {
    return {
      pairingCode: this.pairingCode,
      authorizedClients: this.grantHashes.size,
    };
  }

  private resolveHostName(): string {
    return (this.options.getHostName?.() ?? "").trim();
  }

  private notifyStateChange(): void {
    this.options.onStateChange?.(this.getAuthState());
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    let needsPersist = false;
    try {
      const parsed = JSON.parse(await readFile(this.options.stateFile, "utf8")) as PersistedGrants;
      if ((parsed.version === 1 || parsed.version === 2) && Array.isArray(parsed.grants)) {
        for (const g of parsed.grants) {
          if (typeof g.hash === "string") this.grantHashes.add(g.hash);
        }
        if (Array.isArray(parsed.refreshTokens)) {
          for (const rt of parsed.refreshTokens) {
            if (typeof rt.hash === "string" && typeof rt.clientId === "string") {
              this.refreshTokens.set(rt.hash, { clientId: rt.clientId, createdAt: rt.createdAt ?? Date.now() });
            }
          }
        }
        if (Array.isArray(parsed.clients)) {
          for (const c of parsed.clients) {
            if (typeof c.clientId === "string" && Array.isArray(c.redirectUris)) {
              this.registeredClients.set(c.clientId, c);
            }
          }
        }
      }
      if (typeof parsed.approvalSecret === "string" && parsed.approvalSecret.length >= 32) {
        this.approvalSecret = parsed.approvalSecret;
      } else {
        this.approvalSecret = randomBytes(32).toString("base64url");
        needsPersist = true;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      this.approvalSecret = randomBytes(32).toString("base64url");
      needsPersist = true;
    }
    if (needsPersist) {
      await this.persist();
    }
  }

  async ensureLoadedAndReady(): Promise<LocalMcpAuthState> {
    await this.ensureLoaded();
    if (this.grantHashes.size === 0 && !this.pairingCode) {
      this.pairingCode = generateReadablePairingCode();
      this.failedPairingAttempts = 0;
    }
    this.notifyStateChange();
    return this.getAuthState();
  }

  async generatePairingCode(): Promise<string> {
    await this.ensureLoaded();
    this.pairingCode = generateReadablePairingCode();
    this.failedPairingAttempts = 0;
    this.notifyStateChange();
    return this.pairingCode;
  }

  async revokeAllGrants(): Promise<LocalMcpAuthState> {
    await this.ensureLoaded();
    this.grantHashes.clear();
    this.refreshTokens.clear();
    this.completedApprovals.clear();
    this.pendingCodes.clear();
    await this.persist();
    this.pairingCode = generateReadablePairingCode();
    this.failedPairingAttempts = 0;
    this.notifyStateChange();
    return this.getAuthState();
  }

  private persist(): Promise<void> {
    const stateFile = this.options.stateFile;
    if (!this.approvalSecret) {
      this.approvalSecret = randomBytes(32).toString("base64url");
    }
    const now = Date.now();
    const data: PersistedGrants = {
      version: 2,
      grants: [...this.grantHashes].map((hash) => ({ hash, createdAt: now })),
      approvalSecret: this.approvalSecret,
      refreshTokens: [...this.refreshTokens.entries()].map(([hash, meta]) => ({
        hash,
        clientId: meta.clientId,
        createdAt: meta.createdAt,
      })),
      clients: [...this.registeredClients.values()],
    };
    const pending = this.persistence.then(async () => {
      const tmp = `${stateFile}.${process.pid}.tmp`;
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => {});
      await rename(tmp, stateFile);
    });
    this.persistence = pending.catch(() => {});
    return pending;
  }

  private issueSignedApproval(input: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    clientName: string;
  }): { approvalId: string; csrfToken: string } {
    const payload: SignedApprovalPayload = {
      v: 1,
      n: randomBytes(16).toString("base64url"),
      i: input.clientId,
      u: input.redirectUri,
      s: input.state,
      c: input.challenge,
      m: input.clientName,
      e: Date.now() + APPROVAL_TTL_MS,
    };
    const approvalId = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const csrfToken = createHmac("sha256", this.approvalSecret).update(approvalId, "utf8").digest("base64url");
    return { approvalId, csrfToken };
  }

  private verifySignedApproval(approvalId: string, csrfToken: string): SignedApprovalPayload | null {
    if (!approvalId || !csrfToken || !this.approvalSecret) return null;
    const expectedCsrf = createHmac("sha256", this.approvalSecret).update(approvalId, "utf8").digest("base64url");
    if (!safeEqualText(csrfToken, expectedCsrf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(approvalId, "base64url").toString("utf8")) as Partial<SignedApprovalPayload>;
      if (
        parsed.v !== 1 ||
        typeof parsed.n !== "string" ||
        !parsed.n ||
        typeof parsed.i !== "string" ||
        typeof parsed.u !== "string" ||
        !isValidOAuthRedirectUri(parsed.u) ||
        typeof parsed.s !== "string" ||
        typeof parsed.c !== "string" ||
        !parsed.c ||
        typeof parsed.m !== "string" ||
        typeof parsed.e !== "number" ||
        parsed.e < Date.now()
      ) {
        return null;
      }
      return parsed as SignedApprovalPayload;
    } catch {
      return null;
    }
  }

  private markApprovalConsumed(nonce: string, expiresAt: number): void {
    if (this.consumedApprovals.size >= MAX_CONSUMED_APPROVALS) {
      const oldestKey = this.consumedApprovals.keys().next().value;
      if (oldestKey) this.consumedApprovals.delete(oldestKey);
    }
    this.consumedApprovals.set(nonce, expiresAt);
  }

  async issueGrant(): Promise<string> {
    await this.ensureLoaded();
    const issued = randomBytes(32).toString("base64url");
    this.grantHashes.add(sha256Hex(issued));
    await this.persist();
    this.notifyStateChange();
    return issued;
  }

  private async issueTokenPair(clientId: string): Promise<{ accessToken: string; refreshToken: string }> {
    await this.ensureLoaded();
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    this.grantHashes.add(sha256Hex(accessToken));
    this.refreshTokens.set(sha256Hex(refreshToken), { clientId, createdAt: Date.now() });
    await this.persist();
    this.notifyStateChange();
    return { accessToken, refreshToken };
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return false;
    const candidate = Buffer.from(sha256Hex(auth.slice("Bearer ".length).trim()), "hex");
    for (const storedHex of this.grantHashes) {
      const stored = Buffer.from(storedHex, "hex");
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) return true;
    }
    return false;
  }

  private authenticateTokenClient(
    req: IncomingMessage,
    params: URLSearchParams,
    expectedClientId?: string,
  ): { ok: true; clientId: string } | { ok: false; status: number; error: string } {
    const basic = parseBasicAuthClientCredentials(req);
    const bodyClientId = params.get("client_id") ?? "";
    const bodyClientSecret = params.get("client_secret") ?? "";

    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      return { ok: false, status: 400, error: "invalid_request" };
    }

    const clientId = basic?.clientId || bodyClientId || expectedClientId || "";
    if (expectedClientId && clientId !== expectedClientId) {
      return { ok: false, status: 400, error: "invalid_grant" };
    }

    const registered = clientId ? this.registeredClients.get(clientId) : undefined;
    if (registered?.secretHash) {
      const providedSecret = basic?.clientSecret || bodyClientSecret;
      if (!providedSecret || !safeEqualHexHash(providedSecret, registered.secretHash)) {
        return { ok: false, status: 401, error: "invalid_client" };
      }
    }

    return { ok: true, clientId };
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, expiresAt] of this.consumedApprovals) {
      if (expiresAt <= now) this.consumedApprovals.delete(k);
    }
    for (const [k, v] of this.completedApprovals) {
      if (v.expiresAt <= now) this.completedApprovals.delete(k);
    }
    for (const [k, v] of this.pendingCodes) {
      if (v.expiresAt <= now) this.pendingCodes.delete(k);
    }
  }

  private isValidHostHeader(req: IncomingMessage, origin: string): boolean {
    const expectedHost = new URL(origin).hostname.toLowerCase();
    if (expectedHost === "localhost" || expectedHost === "127.0.0.1") return true;
    const rawHost = req.headers.host;
    if (!rawHost) return false;
    const hostOnly = rawHost.trim().toLowerCase().replace(/:\d+$/, "");
    return hostOnly === expectedHost;
  }

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.ensureLoaded();
    const origin = this.options.getOrigin();
    if (!this.isValidHostHeader(req, origin)) {
      sendJson(req, res, 421, { error: "misdirected_request" });
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", origin);
    const pathname = url.pathname;

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(req, res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["orbis.mcp"],
      });
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration")
    ) {
      sendJson(req, res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/auth/start`,
        token_endpoint: `${origin}/auth/exchange`,
        registration_endpoint: `${origin}/auth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        scopes_supported: ["orbis.mcp"],
      });
      return;
    }

    if (req.method === "POST" && pathname === "/auth/register") {
      let raw: {
        client_name?: unknown;
        redirect_uris?: unknown;
        token_endpoint_auth_method?: unknown;
      };
      try {
        raw = JSON.parse(await readBody(req)) as typeof raw;
      } catch {
        sendJson(req, res, 400, { error: "invalid_request" });
        return;
      }
      const redirectUris = Array.isArray(raw.redirect_uris)
        ? raw.redirect_uris.filter((u): u is string => typeof u === "string" && isValidOAuthRedirectUri(u))
        : [];
      if (redirectUris.length === 0) {
        sendJson(req, res, 400, { error: "invalid_redirect_uri" });
        return;
      }

      const requestedMethod = raw.token_endpoint_auth_method;
      let authMethod: ClientAuthMethod = "none";
      if (requestedMethod === "client_secret_post" || requestedMethod === "client_secret_basic") {
        authMethod = requestedMethod;
      } else if (requestedMethod !== undefined && requestedMethod !== "none") {
        sendJson(req, res, 400, { error: "invalid_client_metadata" });
        return;
      }

      const clientId = `orbis_mcp_${randomBytes(12).toString("hex")}`;
      const clientSecret = authMethod === "none" ? undefined : randomBytes(32).toString("base64url");
      const clientName = typeof raw.client_name === "string" && raw.client_name.trim()
        ? raw.client_name.trim().slice(0, 128)
        : "Gemini";
      if (this.registeredClients.size >= MAX_REGISTERED_CLIENTS) {
        const oldestKey = this.registeredClients.keys().next().value;
        if (oldestKey) this.registeredClients.delete(oldestKey);
      }
      this.registeredClients.set(clientId, {
        clientId,
        clientName,
        redirectUris,
        authMethod,
        ...(clientSecret ? { secretHash: sha256Hex(clientSecret) } : {}),
        createdAt: Date.now(),
      });
      await this.persist();
      sendJson(req, res, 201, {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
      return;
    }

    if (req.method === "GET" && pathname === "/auth/start") {
      this.pruneExpired();
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const challenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method") ?? "";
      const responseType = url.searchParams.get("response_type") ?? "code";
      const clientId = url.searchParams.get("client_id") ?? "";
      if (!isValidOAuthRedirectUri(redirectUri)) {
        sendJson(req, res, 400, { error: "invalid_redirect_uri" });
        return;
      }
      if (responseType !== "code" || !challenge || method !== "S256") {
        sendJson(req, res, 400, { error: "invalid_request" });
        return;
      }
      const parsedRedirect = new URL(redirectUri);
      const registered = clientId ? this.registeredClients.get(clientId) : undefined;
      if (registered) {
        if (!registered.redirectUris.includes(redirectUri)) {
          sendJson(req, res, 400, { error: "invalid_redirect_uri" });
          return;
        }
      } else if (!isTrustedUnregisteredRedirect(redirectUri)) {
        sendJson(req, res, 400, { error: "invalid_redirect_uri" });
        return;
      }

      const clientName = registered?.clientName ?? "Gemini";
      const callbackHost = parsedRedirect.host;
      const isGoogleHost = isTrustedGoogleHost(parsedRedirect.hostname);
      const retryUrl = `${url.pathname}${url.search}`;

      if (!this.pairingCode) {
        sendHtml(
          res,
          200,
          renderConsentPage({
            hostName: this.resolveHostName(),
            clientName,
            callbackHost,
            isGoogleHost,
            hasActivePairingCode: false,
            retryUrl,
          }),
        );
        return;
      }

      const { approvalId, csrfToken } = this.issueSignedApproval({
        clientId,
        redirectUri,
        state,
        challenge,
        clientName,
      });

      sendHtml(
        res,
        200,
        renderConsentPage({
            hostName: this.resolveHostName(),
          clientName,
          callbackHost,
          isGoogleHost,
          hasActivePairingCode: true,
          approvalId,
          csrfToken,
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname === "/auth/approve") {
      this.pruneExpired();
      const rawBody = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      let params: URLSearchParams;
      try {
        params = isJson
          ? new URLSearchParams(Object.entries(JSON.parse(rawBody) as Record<string, string>))
          : new URLSearchParams(rawBody);
      } catch {
        sendJson(req, res, 400, { error: "invalid_request" });
        return;
      }
      const approvalId = params.get("approval_id") ?? "";
      const csrfToken = params.get("csrf_token") ?? "";
      const submittedCode = params.get("pairing_code") ?? "";
      const sendInvalidSession = (): void => {
        if (prefersHtml(req)) {
          sendHtml(res, 400, renderInvalidSessionPage());
        } else {
          sendJson(req, res, 400, { error: "invalid_approval_session" });
        }
      };

      const approval = this.verifySignedApproval(approvalId, csrfToken);
      if (!approval) {
        sendInvalidSession();
        return;
      }

      if (this.consumedApprovals.has(approval.n)) {
        const completed = this.completedApprovals.get(approval.n);
        const normalizedRetry = normalizePairingCode(submittedCode);
        if (
          completed &&
          completed.expiresAt >= Date.now() &&
          this.pendingCodes.has(completed.code) &&
          normalizedRetry &&
          safeEqualText(sha256Hex(normalizedRetry), completed.submittedCodeHash)
        ) {
          res.writeHead(302, { location: completed.location, "cache-control": "no-store" });
          res.end();
          return;
        }
        sendInvalidSession();
        return;
      }

      const callbackUrl = new URL(approval.u);
      const isGoogleHost = isTrustedGoogleHost(callbackUrl.hostname);
      const retryStartUrl = `/auth/start?${new URLSearchParams({
        ...(approval.i ? { client_id: approval.i } : {}),
        redirect_uri: approval.u,
        ...(approval.s ? { state: approval.s } : {}),
        code_challenge: approval.c,
        code_challenge_method: "S256",
      }).toString()}`;

      if (!this.pairingCode) {
        sendHtml(
          res,
          403,
          renderConsentPage({
            hostName: this.resolveHostName(),
            clientName: approval.m,
            callbackHost: callbackUrl.host,
            isGoogleHost,
            hasActivePairingCode: false,
            retryUrl: retryStartUrl,
            errorMessage: "当前没有可用的授权码，请先在 Orbis 桌面端生成新授权码。",
          }),
        );
        return;
      }
      const normalizedSubmitted = normalizePairingCode(submittedCode);
      const normalizedExpected = normalizePairingCode(this.pairingCode);
      if (!normalizedSubmitted || !safeEqualText(normalizedSubmitted, normalizedExpected)) {
        this.failedPairingAttempts += 1;
        if (this.failedPairingAttempts >= MAX_PAIRING_ATTEMPTS) {
          this.pairingCode = "";
          this.markApprovalConsumed(approval.n, approval.e);
          this.notifyStateChange();
          sendHtml(
            res,
            429,
            renderConsentPage({
            hostName: this.resolveHostName(),
              clientName: approval.m,
              callbackHost: callbackUrl.host,
              isGoogleHost,
              hasActivePairingCode: false,
              retryUrl: retryStartUrl,
              errorMessage: "授权码错误次数过多，当前授权码已自动作废，请在 Orbis 桌面端重新生成。",
            }),
          );
          return;
        }
        sendHtml(
          res,
          403,
          renderConsentPage({
            hostName: this.resolveHostName(),
            clientName: approval.m,
            callbackHost: callbackUrl.host,
            isGoogleHost,
            hasActivePairingCode: true,
            approvalId,
            csrfToken,
            errorMessage: `授权码不正确（剩余尝试次数：${MAX_PAIRING_ATTEMPTS - this.failedPairingAttempts}）`,
          }),
        );
        return;
      }

      // Pairing code is single-use: burn immediately on successful authorization.
      this.pairingCode = "";
      this.failedPairingAttempts = 0;
      this.markApprovalConsumed(approval.n, approval.e);

      if (this.pendingCodes.size >= MAX_PENDING_CODES) {
        const oldestKey = this.pendingCodes.keys().next().value;
        if (oldestKey) this.pendingCodes.delete(oldestKey);
      }
      const code = randomBytes(24).toString("base64url");
      this.pendingCodes.set(code, {
        clientId: approval.i,
        redirectUri: approval.u,
        challenge: approval.c,
        expiresAt: Date.now() + CODE_TTL_MS,
      });
      this.notifyStateChange();

      const target = new URL(approval.u);
      target.searchParams.set("code", code);
      if (approval.s) target.searchParams.set("state", approval.s);
      target.searchParams.set("iss", origin);
      const location = target.toString();
      this.completedApprovals.set(approval.n, {
        location,
        code,
        submittedCodeHash: sha256Hex(normalizedSubmitted),
        expiresAt: Date.now() + APPROVAL_RETRY_WINDOW_MS,
      });
      res.writeHead(302, { location, "cache-control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "POST" && pathname === "/auth/exchange") {
      this.pruneExpired();
      const rawBody = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      let params: URLSearchParams;
      try {
        params = isJson
          ? new URLSearchParams(Object.entries(JSON.parse(rawBody) as Record<string, string>))
          : new URLSearchParams(rawBody);
      } catch {
        sendJson(req, res, 400, { error: "invalid_request" });
        return;
      }
      const grantType = params.get("grant_type") ?? "authorization_code";

      if (grantType === "refresh_token") {
        const rawRefresh = params.get("refresh_token") ?? "";
        if (!rawRefresh) {
          sendJson(req, res, 400, { error: "invalid_request" });
          return;
        }
        const refreshHash = sha256Hex(rawRefresh);
        const existingRefresh = this.refreshTokens.get(refreshHash);
        if (!existingRefresh) {
          sendJson(req, res, 400, { error: "invalid_grant" });
          return;
        }
        const clientAuth = this.authenticateTokenClient(req, params, existingRefresh.clientId);
        if (!clientAuth.ok) {
          sendJson(req, res, clientAuth.status, { error: clientAuth.error });
          return;
        }
        // Rotate refresh token on use.
        this.refreshTokens.delete(refreshHash);
        const { accessToken, refreshToken } = await this.issueTokenPair(existingRefresh.clientId);
        sendJson(req, res, 200, {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
        });
        return;
      }

      if (grantType !== "authorization_code") {
        sendJson(req, res, 400, { error: "unsupported_grant_type" });
        return;
      }

      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const record = this.pendingCodes.get(code);
      this.pendingCodes.delete(code);
      if (!record || record.expiresAt < Date.now() || !redirectUri || record.redirectUri !== redirectUri) {
        sendJson(req, res, 400, { error: "invalid_grant" });
        return;
      }
      const clientAuth = this.authenticateTokenClient(req, params, record.clientId);
      if (!clientAuth.ok) {
        sendJson(req, res, clientAuth.status, { error: clientAuth.error });
        return;
      }
      const expected = sha256B64Url(verifier);
      if (!verifier || !safeEqualText(expected, record.challenge)) {
        sendJson(req, res, 400, { error: "invalid_grant" });
        return;
      }
      const { accessToken, refreshToken } = await this.issueTokenPair(record.clientId);
      sendJson(req, res, 200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
      });
      return;
    }

    if (pathname === "/mcp") {
      if (!this.isAuthorized(req)) {
        sendJson(
          req,
          res,
          401,
          { error: "unauthorized" },
          { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
        );
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(204, corsHeaders(req));
        res.end();
        return;
      }
      if (req.method !== "POST") {
        sendJson(req, res, 405, { error: "method_not_allowed" }, { allow: "POST, DELETE, OPTIONS" });
        return;
      }

      let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        rpc = JSON.parse(await readBody(req)) as typeof rpc;
      } catch {
        sendJson(req, res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (rpc.id === undefined && rpc.method?.startsWith("notifications/")) {
        res.writeHead(202, corsHeaders(req));
        res.end();
        return;
      }

      const id = rpc.id ?? null;
      if (rpc.method === "initialize") {
        const requestedVersion = typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : "";
        const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;
        sendJson(req, res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: (() => {
              const hostName = this.resolveHostName();
              const displayName = hostName ? `Orbis · ${hostName}` : "orbis-local-mcp";
              return { name: displayName, ...(hostName ? { title: displayName } : {}), version: "1.1.0" };
            })(),
          },
        });
        return;
      }
      if (rpc.method === "ping") {
        sendJson(req, res, 200, { jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (rpc.method === "tools/list") {
        sendJson(req, res, 200, { jsonrpc: "2.0", id, result: { tools: MCP_TOOL_DEFINITIONS } });
        return;
      }
      if (rpc.method === "tools/call") {
        const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        const args = (rpc.params?.arguments && typeof rpc.params.arguments === "object"
          ? rpc.params.arguments
          : {}) as Record<string, unknown>;
        const toolResult = await executeLocalMcpTool(toolName, args);
        sendJson(req, res, 200, { jsonrpc: "2.0", id, result: toolResult });
        return;
      }

      sendJson(req, res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
      });
      return;
    }

    sendJson(req, res, 404, { error: "not_found" });
  }
}
