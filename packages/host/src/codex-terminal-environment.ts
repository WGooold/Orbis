import * as http from "node:http";
import { isLoopbackHost } from "./provider-network.js";

/**
 * Desktop's private source override can leak into Host when it is launched by an
 * agent. Keep it out of independent terminal children without changing Host, GUI,
 * or user proxy/network environment variables.
 */
export function codexTerminalEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(base).filter(([key]) => key.toUpperCase() !== "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"),
  );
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
 * Direct `agent: false` loopback HTTP helper for Host's own internal IPC (`127.0.0.1` / `[::1]`)
 * so Node's `HTTP_PROXY` / `NODE_USE_ENV_PROXY` / global proxy dispatchers never intercept
 * local `/healthz` or Desktop refresh control calls. Falls back to `globalThis.fetch` only
 * when Vitest explicitly mocks `fetch` in unit tests.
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
    timer?.unref?.();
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
    const callerHeaders = Object.fromEntries(
      Object.entries(options.headers ?? {}).filter(([key]) => {
        const lower = key.toLowerCase();
        return lower !== "connection" && (bodyBytes === undefined || lower !== "content-length");
      }),
    );
    const req = http.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: Number(parsed.port) || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        agent: false,
        headers: {
          ...callerHeaders,
          Connection: "close",
          ...(bodyBytes ? { "Content-Length": String(bodyBytes.byteLength) } : {}),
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
        res.on("close", () => {
          if (!settled && !res.complete) {
            finish(() => reject(new Error("Loopback HTTP response closed prematurely")));
          }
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
