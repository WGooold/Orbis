import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServer } from "./codex-daemon.js";
import { isLoopbackHost } from "./provider-network.js";
import {
  codexTerminalEnvironment,
  isLoopbackEndpointUrl,
  loopbackHttpRequest,
} from "./codex-terminal-environment.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("independent Codex terminal source environment", () => {
  it("removes only the inherited source override and never modifies parent, home, or user proxy variables", () => {
    const parent = {
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop",
      PATH: "/tools",
      CODEX_HOME: "/user/codex",
      CUSTOM_PROVIDER: "kept",
      HTTPS_PROXY: "http://127.0.0.1:7890",
    };
    expect(codexTerminalEnvironment(parent)).toEqual({
      PATH: "/tools",
      CODEX_HOME: "/user/codex",
      CUSTOM_PROVIDER: "kept",
      HTTPS_PROXY: "http://127.0.0.1:7890",
    });
    expect(parent.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe("Codex Desktop");
    expect(codexTerminalEnvironment({ codex_internal_originator_override: "Codex Desktop" })).toEqual({});
  });

  it("passes the clean environment at the actual owned app-server spawn boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-source-env-"));
    try {
      const entry = join(root, "codex.js");
      await writeFile(entry, "");
      vi.stubEnv("ORBIS_CODEX_ENTRY", entry);
      vi.stubEnv("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "Codex Desktop");
      let childEnv: NodeJS.ProcessEnv | undefined;
      await expect(
        CodexAppServer.create({
          spawnImpl: (command, args, options) => {
            expect(command).toBe(process.execPath);
            expect(args.slice(0, 4)).toEqual([entry, "app-server", "-c", "thread_unload_delay_secs=0"]);
            childEnv = options!.env;
            throw new Error("stop before starting fixture");
          },
        }),
      ).rejects.toThrow("stop before starting fixture");
      expect(childEnv).toBeDefined();
      expect(childEnv!.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBeUndefined();
      expect(childEnv!.NO_PROXY).toBe(process.env.NO_PROXY);
      expect(childEnv!.PATH).toBe(process.env.PATH);
      expect(process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe("Codex Desktop");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loopbackHttpRequest bypasses hostile HTTP_PROXY and NODE_USE_ENV_PROXY=1 directly on 127.0.0.1", async () => {
    let proxyHits = 0;
    const hostileProxy = createServer((_req, res) => {
      proxyHits += 1;
      res.writeHead(502);
      res.end("hijacked by proxy");
    });
    const target = createServer((req, res) => {
      expect(req.url).toBe("/healthz");
      res.writeHead(200);
      res.end("ok-direct");
    });
    await new Promise<void>(resolve => hostileProxy.listen(0, "127.0.0.1", resolve));
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const proxyPort = (hostileProxy.address() as AddressInfo).port;
    const targetPort = (target.address() as AddressInfo).port;
    vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv("ALL_PROXY", `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("NO_PROXY", "");
    try {
      const res = await loopbackHttpRequest(`http://127.0.0.1:${targetPort}/healthz`, { timeoutMs: 1_000 });
      expect(res).toEqual({ status: 200, ok: true, text: "ok-direct" });
      expect(proxyHits).toBe(0);
    } finally {
      await new Promise<void>(resolve => hostileProxy.close(() => resolve()));
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
  });

  it("recognizes WHATWG hex-normalized IPv4-mapped IPv6 loopback URLs and deduplicates lowercase headers", async () => {
    expect(isLoopbackEndpointUrl("http://[::ffff:127.0.0.1]:8080/healthz")).toBe(true);
    expect(isLoopbackEndpointUrl("ws://[::ffff:127.255.0.1]:9000")).toBe(true);
    expect(isLoopbackEndpointUrl("http://[::ffff:192.168.1.1]:8080/healthz")).toBe(false);
    expect(isLoopbackHost("::ffff:127.evil.com")).toBe(false);
    expect(isLoopbackHost("127.999.0.1")).toBe(false);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);

    let observedHeaders: Record<string, string | string[] | undefined> = {};
    const target = createServer((req, res) => {
      observedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const port = (target.address() as AddressInfo).port;
    try {
      const res = await loopbackHttpRequest(`http://127.0.0.1:${port}/control`, {
        method: "POST",
        headers: { connection: "keep-alive", "content-length": "999", "X-Test": "1" },
        body: "hello",
        timeoutMs: 1_000,
      });
      expect(res).toEqual({ status: 200, ok: true, text: "ok" });
      expect(observedHeaders.connection).toBe("close");
      expect(observedHeaders["content-length"]).toBe("5");
      expect(observedHeaders["x-test"]).toBe("1");
    } finally {
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
  });
});
