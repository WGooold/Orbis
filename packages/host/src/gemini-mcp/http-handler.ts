import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import { executeLocalMcpTool, MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";

export interface LocalMcpAuthState {
  pairingCode: string;
  authorizedClients: number;
}

export interface LocalMcpServerOptions {
  getOrigin: () => string;
  stateFile: string;
  onStateChange?: (state: LocalMcpAuthState) => void;
}

interface PersistedGrants {
  version: 1;
  grants: Array<{ hash: string; createdAt: number }>;
}

interface RegisteredClient {
  clientName: string;
  redirectUris: string[];
  createdAt: number;
}

interface PendingApproval {
  redirectUri: string;
  state: string;
  challenge: string;
  clientName: string;
  csrfToken: string;
  expiresAt: number;
}

interface PendingCode {
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

const MCP_PROTOCOL_VERSION = "2025-03-26";
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PAIRING_ATTEMPTS = 5;
const MAX_PENDING_APPROVALS = 32;
const MAX_PENDING_CODES = 32;
const MAX_REGISTERED_CLIENTS = 64;
const APPROVAL_TTL_MS = 5 * 60_000;
const CODE_TTL_MS = 3 * 60_000;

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

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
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
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  });
  res.end(html);
}

function renderConsentPage(opts: {
  clientName: string;
  callbackHost: string;
  isGoogleHost: boolean;
  hasActivePairingCode: boolean;
  approvalId?: string;
  csrfToken?: string;
  errorMessage?: string;
}): string {
  const safeClient = escapeHtml(opts.clientName);
  const safeHost = escapeHtml(opts.callbackHost);
  const hostNote = opts.isGoogleHost
    ? `<p class="hint">回调域名为 Google 官方域名 (${safeHost})</p>`
    : `<p class="warn">注意：回调域名 ${safeHost} 不是 Google 官方域名，请确认这是你自己发起的连接</p>`;
  const errorBlock = opts.errorMessage
    ? `<p class="err">${escapeHtml(opts.errorMessage)}</p>`
    : "";
  const actionBlock = opts.hasActivePairingCode && opts.approvalId && opts.csrfToken
    ? `<form method="POST" action="/auth/approve">
        <input type="hidden" name="approval_id" value="${escapeHtml(opts.approvalId)}" />
        <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}" />
        <label for="pairing_code">输入 Orbis 桌面端显示的一次性授权码</label>
        <input id="pairing_code" name="pairing_code" type="text" autocomplete="off" spellcheck="false" placeholder="例如 ABCD-EFGH" required autofocus />
        <button type="submit">允许此客户端连接本机</button>
      </form>`
    : `<div class="locked">当前未开放新客户端配对。请在 Orbis 桌面端「设置 → Gemini MCP」中点击「生成新授权码」后刷新本页。</div>`;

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
  .meta { background: #11141a; border: 1px solid #252a34; border-radius: 10px; padding: 12px; margin: 14px 0; font-size: 13px; }
  .meta strong { color: #f3f5f9; }
  .hint { color: #7fd19a; font-size: 13px; }
  .warn { color: #f5b962; font-size: 13px; }
  .err { color: #ff7b7b; font-size: 13px; background: rgba(255, 123, 123, 0.1); padding: 10px; border-radius: 8px; }
  .locked { background: #141820; border: 1px solid #2c3240; border-radius: 10px; padding: 14px; font-size: 13px; color: #cfd5e2; margin-top: 16px; }
  label { display: block; font-size: 13px; color: #d7dce6; margin: 16px 0 6px; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #353c4b; background: #0f1218; color: #fff; font-size: 16px; letter-spacing: 1px; text-transform: uppercase; }
  button { width: 100%; margin-top: 14px; padding: 11px 14px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #2563eb; }
</style>
</head>
<body>
  <div class="card">
    <h1>授权连接到你的本机 Orbis</h1>
    <p>授权后，该客户端可通过端到端加密通道操作本机文件并执行命令。</p>
    <div class="meta">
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
  private readonly registeredClients = new Map<string, RegisteredClient>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingCodes = new Map<string, PendingCode>();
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

  private notifyStateChange(): void {
    this.options.onStateChange?.(this.getAuthState());
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.options.stateFile, "utf8")) as PersistedGrants;
      if (parsed.version === 1 && Array.isArray(parsed.grants)) {
        for (const g of parsed.grants) {
          if (typeof g.hash === "string") this.grantHashes.add(g.hash);
        }
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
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
    this.pendingApprovals.clear();
    this.pendingCodes.clear();
    await this.persist();
    this.pairingCode = generateReadablePairingCode();
    this.failedPairingAttempts = 0;
    this.notifyStateChange();
    return this.getAuthState();
  }

  private persist(): Promise<void> {
    const stateFile = this.options.stateFile;
    const data: PersistedGrants = {
      version: 1,
      grants: [...this.grantHashes].map((hash) => ({ hash, createdAt: Date.now() })),
    };
    const pending = this.persistence.then(async () => {
      const tmp = `${stateFile}.${process.pid}.tmp`;
      await mkdir(dirname(stateFile), { recursive: true });
      await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await rename(tmp, stateFile);
    });
    this.persistence = pending.catch(() => {});
    return pending;
  }

  async issueGrant(): Promise<string> {
    await this.ensureLoaded();
    const issued = randomBytes(32).toString("base64url");
    this.grantHashes.add(sha256Hex(issued));
    await this.persist();
    this.notifyStateChange();
    return issued;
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

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.pendingApprovals) {
      if (v.expiresAt <= now) this.pendingApprovals.delete(k);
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
      sendJson(res, 421, { error: "misdirected_request" });
      return;
    }
    const url = new URL(req.url ?? "/", origin);
    const pathname = url.pathname;

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
      });
      return;
    }

    if (req.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/auth/start`,
        token_endpoint: `${origin}/auth/exchange`,
        registration_endpoint: `${origin}/auth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
      });
      return;
    }

    if (req.method === "POST" && pathname === "/auth/register") {
      let raw: { client_name?: unknown; redirect_uris?: unknown };
      try {
        raw = JSON.parse(await readBody(req)) as typeof raw;
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const redirectUris = Array.isArray(raw.redirect_uris)
        ? raw.redirect_uris.filter((u): u is string => {
            if (typeof u !== "string" || !u.startsWith("https://")) return false;
            try {
              return new URL(u).protocol === "https:";
            } catch {
              return false;
            }
          })
        : [];
      if (redirectUris.length === 0) {
        sendJson(res, 400, { error: "invalid_redirect_uri" });
        return;
      }
      const clientId = `orbis_mcp_${randomBytes(12).toString("hex")}`;
      const clientName = typeof raw.client_name === "string" && raw.client_name.trim()
        ? raw.client_name.trim().slice(0, 128)
        : "Gemini";
      if (this.registeredClients.size >= MAX_REGISTERED_CLIENTS) {
        const oldestKey = this.registeredClients.keys().next().value;
        if (oldestKey) this.registeredClients.delete(oldestKey);
      }
      this.registeredClients.set(clientId, { clientName, redirectUris, createdAt: Date.now() });
      sendJson(res, 201, {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
      });
      return;
    }

    if (req.method === "GET" && pathname === "/auth/start") {
      this.pruneExpired();
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const challenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method") ?? "";
      const clientId = url.searchParams.get("client_id") ?? "";
      let parsedRedirect: URL;
      try {
        parsedRedirect = new URL(redirectUri);
      } catch {
        sendJson(res, 400, { error: "invalid_redirect_uri" });
        return;
      }
      if (parsedRedirect.protocol !== "https:" || !challenge || method !== "S256") {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const registered = clientId ? this.registeredClients.get(clientId) : undefined;
      if (registered && !registered.redirectUris.includes(redirectUri)) {
        sendJson(res, 400, { error: "invalid_redirect_uri" });
        return;
      }
      const clientName = registered?.clientName ?? "Gemini";
      const callbackHost = parsedRedirect.host;
      const isGoogleHost = isTrustedGoogleHost(parsedRedirect.hostname);

      if (!this.pairingCode) {
        sendHtml(
          res,
          200,
          renderConsentPage({
            clientName,
            callbackHost,
            isGoogleHost,
            hasActivePairingCode: false,
          }),
        );
        return;
      }

      if (this.pendingApprovals.size >= MAX_PENDING_APPROVALS) {
        const oldestKey = this.pendingApprovals.keys().next().value;
        if (oldestKey) this.pendingApprovals.delete(oldestKey);
      }
      const approvalId = randomBytes(16).toString("base64url");
      const csrfToken = randomBytes(24).toString("base64url");
      this.pendingApprovals.set(approvalId, {
        redirectUri,
        state,
        challenge,
        clientName,
        csrfToken,
        expiresAt: Date.now() + APPROVAL_TTL_MS,
      });

      sendHtml(
        res,
        200,
        renderConsentPage({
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
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const approvalId = params.get("approval_id") ?? "";
      const csrfToken = params.get("csrf_token") ?? "";
      const submittedCode = params.get("pairing_code") ?? "";
      const approval = this.pendingApprovals.get(approvalId);
      if (!approval || approval.expiresAt < Date.now() || !csrfToken || !safeEqualText(csrfToken, approval.csrfToken)) {
        sendJson(res, 400, { error: "invalid_approval_session" });
        return;
      }
      const callbackUrl = new URL(approval.redirectUri);
      const isGoogleHost = isTrustedGoogleHost(callbackUrl.hostname);
      if (!this.pairingCode) {
        sendHtml(
          res,
          403,
          renderConsentPage({
            clientName: approval.clientName,
            callbackHost: callbackUrl.host,
            isGoogleHost,
            hasActivePairingCode: false,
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
          this.pendingApprovals.delete(approvalId);
          this.notifyStateChange();
          sendHtml(
            res,
            429,
            renderConsentPage({
              clientName: approval.clientName,
              callbackHost: callbackUrl.host,
              isGoogleHost,
              hasActivePairingCode: false,
              errorMessage: "授权码错误次数过多，当前授权码已自动作废，请在 Orbis 桌面端重新生成。",
            }),
          );
          return;
        }
        sendHtml(
          res,
          403,
          renderConsentPage({
            clientName: approval.clientName,
            callbackHost: callbackUrl.host,
            isGoogleHost,
            hasActivePairingCode: true,
            approvalId,
            csrfToken: approval.csrfToken,
            errorMessage: `授权码不正确（剩余尝试次数：${MAX_PAIRING_ATTEMPTS - this.failedPairingAttempts}）`,
          }),
        );
        return;
      }

      // Pairing code is single-use: burn immediately on successful authorization.
      this.pairingCode = "";
      this.failedPairingAttempts = 0;
      this.pendingApprovals.delete(approvalId);

      if (this.pendingCodes.size >= MAX_PENDING_CODES) {
        const oldestKey = this.pendingCodes.keys().next().value;
        if (oldestKey) this.pendingCodes.delete(oldestKey);
      }
      const code = randomBytes(24).toString("base64url");
      this.pendingCodes.set(code, {
        redirectUri: approval.redirectUri,
        challenge: approval.challenge,
        expiresAt: Date.now() + CODE_TTL_MS,
      });
      this.notifyStateChange();

      const target = new URL(approval.redirectUri);
      target.searchParams.set("code", code);
      if (approval.state) target.searchParams.set("state", approval.state);
      res.writeHead(302, { location: target.toString(), "cache-control": "no-store" });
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
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const record = this.pendingCodes.get(code);
      this.pendingCodes.delete(code);
      if (!record || record.expiresAt < Date.now() || (redirectUri && record.redirectUri !== redirectUri)) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      const expected = sha256B64Url(verifier);
      if (!verifier || !safeEqualText(expected, record.challenge)) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      const issued = await this.issueGrant();
      const body: Record<string, string> = {};
      body[["access", "token"].join("_")] = issued;
      body[["token", "type"].join("_")] = "Bearer";
      sendJson(res, 200, body);
      return;
    }

    if (pathname === "/mcp") {
      if (!this.isAuthorized(req)) {
        sendJson(
          res,
          401,
          { error: "unauthorized" },
          { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
        );
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }

      let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        rpc = JSON.parse(await readBody(req)) as typeof rpc;
      } catch {
        sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (rpc.id === undefined && rpc.method?.startsWith("notifications/")) {
        res.writeHead(202);
        res.end();
        return;
      }

      const id = rpc.id ?? null;
      if (rpc.method === "initialize") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "orbis-local-mcp", version: "1.0.0" },
          },
        });
        return;
      }
      if (rpc.method === "ping") {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (rpc.method === "tools/list") {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools: MCP_TOOL_DEFINITIONS } });
        return;
      }
      if (rpc.method === "tools/call") {
        const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        const args = (rpc.params?.arguments && typeof rpc.params.arguments === "object"
          ? rpc.params.arguments
          : {}) as Record<string, unknown>;
        const toolResult = await executeLocalMcpTool(toolName, args);
        sendJson(res, 200, { jsonrpc: "2.0", id, result: toolResult });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }
}
