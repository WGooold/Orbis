import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAppServer } from "./codex-daemon.js";
import {
  codexTerminalEnvironment,
  loopbackHttpRequest,
  resolveCodexProcessEnvironment,
} from "./codex-terminal-environment.js";
import { recordGitHubCliShellContext, resetGitHubCliShellContextForTest } from "./login-shell-env.js";

afterEach(() => {
  vi.unstubAllEnvs();
  resetGitHubCliShellContextForTest();
});

describe("independent Codex terminal source environment", () => {
  it("removes only the inherited source override and never changes the parent or native home", () => {
    const parent = { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop", PATH: "/tools", CODEX_HOME: "/user/codex", CUSTOM_PROVIDER: "kept" };
    expect(codexTerminalEnvironment(parent)).toEqual({ PATH: "/tools", CODEX_HOME: "/user/codex", CUSTOM_PROVIDER: "kept" });
    expect(parent.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe("Codex Desktop");
    expect(codexTerminalEnvironment({ codex_internal_originator_override: "Codex Desktop" })).toEqual({});
  });

  it("passes the clean environment at the actual owned app-server spawn boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-source-env-"));
    try {
      const entry = join(root, "codex.js"); await writeFile(entry, "");
      vi.stubEnv("ORBIS_CODEX_ENTRY", entry);
      vi.stubEnv("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "Codex Desktop");
      let childEnv: NodeJS.ProcessEnv | undefined;
      await expect(CodexAppServer.create({
        spawnImpl: (command, args, options) => {
          expect(command).toBe(process.execPath);
          expect(args.slice(0, 4)).toEqual([entry, "app-server", "-c", "thread_unload_delay_secs=0"]);
          childEnv = options!.env;
          throw new Error("stop before starting fixture");
        } })).rejects.toThrow("stop before starting fixture");
      expect(childEnv).toBeDefined();
      expect(childEnv!.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBeUndefined();
      expect(childEnv!.PATH).toBe(process.env.PATH);
      expect(process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe("Codex Desktop");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("injects loopback NO_PROXY whenever proxy variables exist so local account pools bypass external US proxies", () => {
    const proxied = codexTerminalEnvironment({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "corp.internal",
      PATH: "/usr/bin",
    });
    expect(proxied.NO_PROXY).toBe("corp.internal,127.0.0.1,localhost,::1,[::1]");
    expect(proxied.no_proxy).toBe("corp.internal,127.0.0.1,localhost,::1,[::1]");
  });

  it("strips unreachable dead loopback proxy variables and falls back to live system proxy while keeping non-loopback proxies", async () => {
    const liveProxy = createTcpServer();
    await new Promise<void>(resolve => liveProxy.listen(0, "127.0.0.1", resolve));
    const livePort = (liveProxy.address() as AddressInfo).port;

    const closedProxy = createTcpServer();
    await new Promise<void>(resolve => closedProxy.listen(0, "127.0.0.1", resolve));
    const deadPort = (closedProxy.address() as AddressInfo).port;
    await new Promise<void>(resolve => closedProxy.close(() => resolve()));

    try {
      const logs: string[] = [];
      const resolved = await resolveCodexProcessEnvironment(
        {
          PATH: "/usr/bin",
          HTTP_PROXY: `http://127.0.0.1:${deadPort}`,
          HTTPS_PROXY: `http://127.0.0.1:${deadPort}`,
        },
        {
          includeSystemProxy: true,
          loadShellProxy: () => ({}),
          loadSystemProxy: async () => ({
            httpProxy: `http://127.0.0.1:${livePort}/`,
            httpsProxy: `http://127.0.0.1:${livePort}/`,
            noProxy: ".local,corp.example",
          }),
          log: line => logs.push(line),
        },
      );
      expect(logs.some(line => line.includes(String(deadPort)))).toBe(true);
      expect(resolved.HTTPS_PROXY).toBe(`http://127.0.0.1:${livePort}/`);
      expect(resolved.HTTP_PROXY).toBe(`http://127.0.0.1:${livePort}/`);
      expect(resolved.NO_PROXY).toBe(".local,corp.example,127.0.0.1,localhost,::1,[::1]");
      expect(resolved.no_proxy).toBe(".local,corp.example,127.0.0.1,localhost,::1,[::1]");

      // Login shell proxy bridging when process.env has no proxy vars (macOS Dock/Finder GUI Host launch)
      recordGitHubCliShellContext({ HTTPS_PROXY: `http://127.0.0.1:${livePort}` });
      const fromShell = await resolveCodexProcessEnvironment({ PATH: "/usr/bin" });
      expect(fromShell.HTTPS_PROXY).toBe(`http://127.0.0.1:${livePort}`);
      expect(fromShell.NO_PROXY).toBe("127.0.0.1,localhost,::1,[::1]");

      // Non-loopback corporate/LAN proxies are preserved without TCP probing
      const lanResolved = await resolveCodexProcessEnvironment({
        HTTPS_PROXY: "http://192.168.50.2:7890",
      });
      expect(lanResolved.HTTPS_PROXY).toBe("http://192.168.50.2:7890");
      expect(lanResolved.NO_PROXY).toBe("127.0.0.1,localhost,::1,[::1]");
    } finally {
      await new Promise<void>(resolve => liveProxy.close(() => resolve()));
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
});
