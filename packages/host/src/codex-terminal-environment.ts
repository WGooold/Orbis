import * as http from "node:http";
import { shellProxyEnvironment } from "./login-shell-env.js";
import {
  isLoopbackHost,
  probeLoopbackProxyReachable,
  resolveSystemProxyEnvironment,
  type SystemProxyEnvironment,
} from "./provider-network.js";

const LOOPBACK_NO_PROXY_TOKENS = ["127.0.0.1", "localhost", "::1", "[::1]"] as const;
const PROXY_URL_UPPER_KEYS = new Set(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]);
const PROXY_OR_BYPASS_UPPER_KEYS = new Set(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]);

export function mergeLoopbackNoProxy(...sources: Array<string | undefined>): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of sources) {
    if (!raw) continue;
    for (const part of raw.split(",")) {
      const token = part.trim();
      if (!token) continue;
      if (token === "*") return "*";
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tokens.push(token);
      }
    }
  }
  for (const loopback of LOOPBACK_NO_PROXY_TOKENS) {
    const key = loopback.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(loopback);
    }
  }
  return tokens.join(",");
}

function hasAnyProxyVar(env: NodeJS.ProcessEnv, keys: ReadonlySet<string>): boolean {
  return Object.entries(env).some(
    ([key, value]) => keys.has(key.toUpperCase()) && typeof value === "string" && value.trim().length > 0,
  );
}

function applyLoopbackNoProxyIfProxied(env: NodeJS.ProcessEnv, extraBypass?: string): void {
  const hasExtra = typeof extraBypass === "string" && extraBypass.trim().length > 0;
  if (!hasExtra && !hasAnyProxyVar(env, PROXY_OR_BYPASS_UPPER_KEYS)) return;
  const existingValues: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "NO_PROXY") {
      if (typeof value === "string" && value.trim().length > 0) existingValues.push(value);
      if (key !== "NO_PROXY" && key !== "no_proxy") delete env[key];
    }
  }
  const merged = mergeLoopbackNoProxy(...existingValues, extraBypass);
  env.NO_PROXY = merged;
  env.no_proxy = merged;
}

/**
 * Desktop's private source override can leak into Host when it is launched by an
 * agent. Keep it out of independent terminal children without changing Host or GUI env,
 * and guarantee loopback `NO_PROXY` whenever proxy variables are present so local
 * account-pool gateways (`127.0.0.1`), `CodexProxy`, and local MCP servers never route
 * through an external proxy node.
 */
export function codexTerminalEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(base).filter(([key]) => key.toUpperCase() !== "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"),
  );
  applyLoopbackNoProxyIfProxied(env);
  return env;
}

export type ResolveCodexEnvironmentOptions = {
  /** Strip `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` (default `true`; set `false` for Desktop GUI wrapper). */
  stripOriginatorOverride?: boolean;
  /** Force OS system proxy detection even inside `VITEST` unit test workers. */
  includeSystemProxy?: boolean;
  probeLoopbackProxy?: (proxyUrl: string) => Promise<boolean>;
  loadShellProxy?: () => Record<string, string>;
  loadSystemProxy?: () => Promise<SystemProxyEnvironment>;
  log?: (line: string) => void;
};

/**
 * Builds a proxy-safe environment for spawned `codex app-server` children:
 * 1. Strips dead loopback proxy variables (e.g. `127.0.0.1:7890` left behind after Clash/v2rayN exited);
 * 2. Bridges live login-shell or OS system proxy (`scutil --proxy` / Windows `Internet Settings`) when
 *    GUI-launched Host has no proxy env vars so official OAuth accounts (`chatgpt.com`) work without TUN;
 * 3. Guarantees `NO_PROXY` / `no_proxy` cover `127.0.0.1,localhost,::1,[::1]` whenever any proxy is active.
 */
export async function resolveCodexProcessEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  options: ResolveCodexEnvironmentOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const stripOriginator = options.stripOriginatorOverride !== false;
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(base).filter(
      ([key]) => !stripOriginator || key.toUpperCase() !== "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    ),
  );
  const probeFn = options.probeLoopbackProxy ?? probeLoopbackProxyReachable;
  const probeCache = new Map<string, Promise<boolean>>();
  const isReachable = (rawUrl: string): Promise<boolean> => {
    const key = rawUrl.trim();
    let pending = probeCache.get(key);
    if (!pending) {
      pending = probeFn(key).catch(() => false);
      probeCache.set(key, pending);
    }
    return pending;
  };

  for (const [key, value] of Object.entries(env)) {
    if (!PROXY_URL_UPPER_KEYS.has(key.toUpperCase())) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      delete env[key];
      continue;
    }
    if (!(await isReachable(value))) {
      delete env[key];
      options.log?.(`忽略不可达的本地代理环境变量 ${key}=${value.trim()}`);
    }
  }

  let extraNoProxy: string | undefined;

  if (!hasAnyProxyVar(env, PROXY_URL_UPPER_KEYS)) {
    const shellProxy = (options.loadShellProxy ?? shellProxyEnvironment)();
    let adoptedShell = false;
    for (const [key, raw] of Object.entries(shellProxy)) {
      if (!PROXY_URL_UPPER_KEYS.has(key.toUpperCase()) || !raw.trim()) continue;
      if (await isReachable(raw)) {
        env[key] = raw.trim();
        adoptedShell = true;
      }
    }
    if (adoptedShell) {
      extraNoProxy = shellProxy.NO_PROXY ?? shellProxy.no_proxy;
    }
  }

  const allowSystemProxy =
    options.includeSystemProxy === true ||
    options.loadSystemProxy !== undefined ||
    !base.VITEST;

  if (!hasAnyProxyVar(env, PROXY_URL_UPPER_KEYS) && allowSystemProxy) {
    const sys = await (options.loadSystemProxy ?? resolveSystemProxyEnvironment)().catch(
      (): SystemProxyEnvironment => ({}),
    );
    const [httpsOk, httpOk, allOk] = await Promise.all([
      sys.httpsProxy ? isReachable(sys.httpsProxy) : Promise.resolve(false),
      sys.httpProxy ? isReachable(sys.httpProxy) : Promise.resolve(false),
      sys.allProxy ? isReachable(sys.allProxy) : Promise.resolve(false),
    ]);
    if (httpsOk && sys.httpsProxy) {
      env.HTTPS_PROXY = sys.httpsProxy;
      env.https_proxy = sys.httpsProxy;
    }
    if (httpOk && sys.httpProxy) {
      env.HTTP_PROXY = sys.httpProxy;
      env.http_proxy = sys.httpProxy;
    }
    if (allOk && sys.allProxy) {
      env.ALL_PROXY = sys.allProxy;
      env.all_proxy = sys.allProxy;
    }
    if (httpsOk || httpOk || allOk) {
      extraNoProxy = sys.noProxy;
    }
  }

  applyLoopbackNoProxyIfProxied(env, extraNoProxy);
  return env;
}

export function isLoopbackEndpointUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

export type LoopbackHttpRequestOptions = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * Direct `agent: false` loopback HTTP helper immune to `HTTP_PROXY`, `ALL_PROXY`,
 * `NODE_USE_ENV_PROXY`, and global undici proxy dispatchers. Falls back to `globalThis.fetch`
 * only when Vitest explicitly mocks `fetch` in unit tests.
 */
export async function loopbackHttpRequest(
  url: string,
  options: LoopbackHttpRequestOptions = {},
): Promise<{ status: number; ok: boolean; text: string }> {
  const mockedFetch = Boolean((globalThis.fetch as { mock?: unknown } | undefined)?.mock);
  if (mockedFetch) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Loopback HTTP request aborted");
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`Loopback HTTP timeout (${options.timeoutMs}ms)`)), options.timeoutMs)
        : undefined;
    try {
      const response = await globalThis.fetch(url, {
        method: options.method ?? "GET",
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: controller.signal,
      });
      const text = typeof response.text === "function" ? await response.text() : "";
      return { status: response.status, ok: response.ok, text };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback control endpoint: ${url}`);
  }
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error("Loopback HTTP request aborted");
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const bodyBytes = options.body === undefined ? undefined : Buffer.from(options.body, "utf8");
    const req = http.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: Number(parsed.port) || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        agent: false,
        headers: {
          Connection: "close",
          ...(bodyBytes ? { "Content-Length": String(bodyBytes.byteLength) } : {}),
          ...options.headers,
        },
      },
      res => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > 1024 * 1024) {
            req.destroy(new Error("Loopback HTTP response exceeded 1 MiB"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", error => finish(() => reject(error)));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString("utf8");
          finish(() => resolve({ status, ok: status >= 200 && status < 300, text }));
        });
      },
    );
    const onAbort = () => {
      req.destroy();
      finish(() => reject(options.signal?.reason ?? new Error("Loopback HTTP request aborted")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        req.destroy();
        finish(() => reject(new Error(`Loopback HTTP timeout (${options.timeoutMs}ms)`)));
      }, options.timeoutMs);
      timer.unref?.();
    }
    req.on("error", error => finish(() => reject(error)));
    if (bodyBytes) req.write(bodyBytes);
    req.end();
  });
}
