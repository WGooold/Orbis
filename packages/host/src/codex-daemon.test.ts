/**
 * CodexAppServer 的 JSON-RPC 客户端测试。传输用假对象注入（生产是 WebSocket），
 * 逐条验证：握手、请求关联、通知、服务端请求回帧、连接断开时的 reject。
 */
import { describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodexAppServer, sanitizeCodexStderrLine, summarizeCodexStderr, type CodexTransport } from "./codex-daemon.js";

type FakeTransportHarness = {
  transport: CodexTransport;
  /** 客户端发出的帧（每条一个 JSON 字符串，无换行）。 */
  sent: string[];
  /** 模拟服务端来帧（容忍一帧多行，与生产行为一致）。 */
  emit: (text: string) => void;
  /** 模拟连接断开（code 传 null 表示未知）。 */
  drop: (code: number | null) => void;
};

function fakeTransport(): FakeTransportHarness {
  const sent: string[] = [];
  const messageHandlers: Array<(text: string) => void> = [];
  const closeHandlers: Array<(code: number | null) => void> = [];
  const transport: CodexTransport = {
    send: (text) => {
      sent.push(text);
    },
    close: async () => {},
    onMessage: (handler) => messageHandlers.push(handler),
    onClose: (handler) => closeHandlers.push(handler),
  };
  return {
    transport,
    sent,
    emit: (text) => {
      for (const handler of [...messageHandlers]) handler(text);
    },
    drop: (code) => {
      for (const handler of [...closeHandlers]) handler(code);
    },
  };
}

describe("CodexAppServer", () => {
  it("cancels only the requested native read, ignores its late response and preserves notification delivery", async () => {
    const harness = fakeTransport(), notifications: string[] = [];
    const creating = CodexAppServer.create({ transportImpl: async () => harness.transport, onNotification: method => notifications.push(method) });
    await vi.waitFor(() => expect(harness.sent.length).toBe(1)); harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating, controller = new AbortController();
    const cancelled = server.request("thread/turns/list", { threadId: "one" }, 1000, { signal: controller.signal });
    const other = server.request("thread/list", {});
    controller.abort(); await expect(cancelled).rejects.toThrow("codex_request_cancelled");
    harness.emit(JSON.stringify({ id: 2, result: { privateContent: "late" } }));
    harness.emit(JSON.stringify({ method: "turn/started", params: {} }));
    harness.emit(JSON.stringify({ id: 3, result: { data: [] } }));
    await expect(other).resolves.toEqual({ data: [] }); expect(notifications).toEqual(["turn/started"]);
    const before = harness.sent.length;
    await expect(server.request("thread/turns/list", {}, 1000, { signal: controller.signal })).rejects.toThrow("codex_request_cancelled");
    expect(harness.sent.length).toBe(before); await server.stop();
  });

  it("measures the complete escaped native response and removes cancellation listeners on success or timeout", async () => {
    const harness = fakeTransport();
    const creating = CodexAppServer.create({ transportImpl: async () => harness.transport });
    await vi.waitFor(() => expect(harness.sent.length).toBe(1)); harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating, controller = new AbortController(), remove = vi.spyOn(controller.signal, "removeEventListener");
    const capped = server.request("thread/turns/list", {}, 1000, { maxResponseBytes: 64, signal: controller.signal });
    harness.emit(JSON.stringify({ id: 2, result: "界".repeat(30) }));
    await expect(capped).rejects.toThrow("codex_response_too_large"); expect(remove).toHaveBeenCalledTimes(1);
    const success = server.request("thread/list", {}, 1000, { signal: controller.signal });
    harness.emit(JSON.stringify({ id: 3, result: [] })); await expect(success).resolves.toEqual([]); expect(remove).toHaveBeenCalledTimes(2);
    const timeout = server.request("thread/list", {}, 1, { signal: controller.signal });
    await expect(timeout).rejects.toThrow("超时"); expect(remove).toHaveBeenCalledTimes(3);
    await expect(server.request("thread/list", {}, 1, { maxResponseBytes: 0 })).rejects.toThrow("invalid_codex_response_limit");
    await server.stop();
  });

  it("handles equal IDs in opposite RPC directions and sends only one answer", async () => {
    const harness = fakeTransport();
    const requests: string[] = [];
    const creating = CodexAppServer.create({ transportImpl: async () => harness.transport,
      onServerRequest: (request) => {
        requests.push(request.method);
        request.respond({ decision: "accept" });
        request.fail("duplicate");
        request.respond({ decision: "decline" });
      },
    });
    await vi.waitFor(() => expect(harness.sent.length).toBe(1));
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    const pending = server.request("thread/list", {});
    harness.emit(JSON.stringify({ id: 2, method: "item/commandExecution/requestApproval", params: {} }));
    harness.emit(JSON.stringify({ id: 2, result: { data: [] } }));
    await expect(pending).resolves.toEqual({ data: [] });
    expect(requests).toEqual(["item/commandExecution/requestApproval"]);
    expect(harness.sent.map((s) => JSON.parse(s)).filter((f) => f.id === 2 && f.method === undefined))
      .toEqual([{ id: 2, result: { decision: "accept" } }]);
    await server.stop();
  });
  it("握手：initialize 请求带 clientInfo，应答后发 initialized 通知", async () => {
    const harness = fakeTransport();
    // create() 会阻塞在 initialize 上，所以先启动、看到请求帧后再应答。
    const creating = CodexAppServer.create({
      transportImpl: () => Promise.resolve(harness.transport),
      requestTimeoutMs: 2_000,
    });
    await vi.waitFor(() => {
      expect(harness.sent.some((frame) => frame.includes('"initialize"'))).toBe(true);
    });
    harness.emit(JSON.stringify({ id: 1, result: { userAgent: "x" } }));
    const server = await creating;
    expect(JSON.parse(harness.sent[0] ?? "{}")).toMatchObject({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "orbis-host" } },
    });
    expect(JSON.parse(harness.sent[1] ?? "{}")).toEqual({ method: "initialized" });
    expect(server.endpoint).toBeTruthy();
    await server.stop();
  });

  it("请求响应按 id 关联；错误帧 reject 并带 message", async () => {
    const harness = fakeTransport();
    const creating = CodexAppServer.create({
      transportImpl: () => Promise.resolve(harness.transport),
      requestTimeoutMs: 2_000,
    });
    await vi.waitFor(() => {
      expect(harness.sent.some((frame) => frame.includes('"initialize"'))).toBe(true);
    });
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    const ok = server.request("thread/list", { limit: 5 });
    const bad = server.request("account/read");
    harness.emit(JSON.stringify({ id: 3, error: { code: -1, message: "未登录" } }));
    harness.emit(JSON.stringify({ id: 2, result: { data: [] } }));
    await expect(ok).resolves.toEqual({ data: [] });
    await expect(bad).rejects.toThrow("未登录");
    await server.stop();
  });

  it("服务端请求（审批）回帧：respond 写 result，fail 写 error", async () => {
    const harness = fakeTransport();
    const requests: unknown[] = [];
    const creating = CodexAppServer.create({
      transportImpl: () => Promise.resolve(harness.transport),
      requestTimeoutMs: 2_000,
      onServerRequest: (request) => {
        requests.push(request);
        request.respond({ decision: "accept" });
      },
    });
    await vi.waitFor(() => {
      expect(harness.sent.some((frame) => frame.includes('"initialize"'))).toBe(true);
    });
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    harness.emit(
      JSON.stringify({ id: "srv-1", method: "item/commandExecution/requestApproval", params: { command: ["ls"] } }),
    );
    await vi.waitFor(() => expect(requests.length).toBe(1));
    expect(JSON.parse(harness.sent.at(-1) ?? "{}")).toEqual({ id: "srv-1", result: { decision: "accept" } });
    await server.stop();
  });

  it("通知原样转发给 onNotification；非 JSON 行不炸", async () => {
    const harness = fakeTransport();
    const notifications: Array<[string, unknown]> = [];
    const creating = CodexAppServer.create({
      transportImpl: () => Promise.resolve(harness.transport),
      requestTimeoutMs: 2_000,
      onNotification: (method, params) => notifications.push([method, params]),
    });
    await vi.waitFor(() => {
      expect(harness.sent.some((frame) => frame.includes('"initialize"'))).toBe(true);
    });
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    harness.emit("这不是 JSON");
    harness.emit(JSON.stringify({ method: "item/completed", params: { item: { id: "a" } } }));
    await vi.waitFor(() => expect(notifications.length).toBe(1));
    expect(notifications[0]?.[0]).toBe("item/completed");
    await server.stop();
  });

  it("连接意外断开：在途请求全部 reject，onExit 触发", async () => {
    const harness = fakeTransport();
    let exited: number | null | undefined;
    const creating = CodexAppServer.create({
      transportImpl: () => Promise.resolve(harness.transport),
      requestTimeoutMs: 2_000,
      onExit: (code) => {
        exited = code;
      },
    });
    await vi.waitFor(() => {
      expect(harness.sent.some((frame) => frame.includes('"initialize"'))).toBe(true);
    });
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    const pending = server.request("thread/list");
    harness.drop(1006);
    await expect(pending).rejects.toThrow("1006");
    await vi.waitFor(() => expect(exited).toBe(1006));
    // stop() 在已断开后不应再报 onExit。
    await server.stop();
  });

  it("stop() 后在途请求被 reject 为「已被关闭」，onExit 不触发", async () => {
    const harness = fakeTransport();
    let exited: number | null | undefined;
    const creating = CodexAppServer.create({
      transportImpl: () => Promise.resolve(harness.transport),
      requestTimeoutMs: 2_000,
      onExit: (code) => {
        exited = code;
      },
    });
    await vi.waitFor(() => {
      expect(harness.sent.some((frame) => frame.includes('"initialize"'))).toBe(true);
    });
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    const pending = server.request("thread/list");
    await server.stop();
    await expect(pending).rejects.toThrow("已被关闭");
    expect(exited).toBeUndefined();
  });

  it("closes only the connection on an external Desktop send failure", async () => {
    const h = fakeTransport(), onExit = vi.fn();
    const close = vi.spyOn(h.transport, "close");
    const creating = CodexAppServer.create({ mode: "external", endpoint: "ws://127.0.0.1:43210", externalPid: 43210,
      transportImpl: async () => h.transport, onExit });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.emit(JSON.stringify({ id: 1, result: {} }));
    const server = await creating;
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      h.transport.send = () => { throw new Error("socket closed"); };
      await expect(server.request("thread/list")).rejects.toThrow("已退出");
      expect(close).toHaveBeenCalledOnce();
      h.drop(1006);
      await server.stop();
      expect(onExit).toHaveBeenCalledOnce();
      expect(kill).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); }
  });

  // 外部端点（桌面版包装器开的 --listen）不能“端口开着就算接上”：一个只会回 initialize 的
  // 端口不是可用的 app-server，报成已接入会让手机对着一个空会话目录发呆。
  it("accepts an external endpoint only after initialize and thread/loaded/list both answer", async () => {
    const harness = fakeTransport();
    const creating = CodexAppServer.createExternal({
      endpoint: "ws://127.0.0.1:43210",
      transportImpl: async () => harness.transport,
    });
    await vi.waitFor(() => expect(harness.sent.some(frame => frame.includes('"initialize"'))).toBe(true));
    harness.emit(JSON.stringify({ id: 1, result: {} }));
    await vi.waitFor(() => expect(harness.sent.some(frame => frame.includes('"thread/loaded/list"'))).toBe(true));
    harness.emit(JSON.stringify({ id: 2, result: { data: ["thread-1"] } }));
    const server = await creating;
    expect(server.mode).toBe("external");
    expect(server.endpoint).toBe("ws://127.0.0.1:43210");
    await server.stop();

    const halfBaked = fakeTransport();
    const rejected = CodexAppServer.createExternal({
      endpoint: "ws://127.0.0.1:43211",
      transportImpl: async () => halfBaked.transport,
    });
    await vi.waitFor(() => expect(halfBaked.sent.some(frame => frame.includes('"initialize"'))).toBe(true));
    halfBaked.emit(JSON.stringify({ id: 1, result: {} }));
    await vi.waitFor(() => expect(halfBaked.sent.some(frame => frame.includes('"thread/loaded/list"'))).toBe(true));
    halfBaked.emit(JSON.stringify({ id: 2, error: { code: -32601, message: "unsupported" } }));
    await expect(rejected).rejects.toThrow("unsupported");

    await expect(CodexAppServer.createExternal({ endpoint: "" })).rejects.toThrow("缺少端点");
  });
});

describe("CodexAppServer owned 模式启动", () => {
  // An npm launcher can exit first, leaving its native --listen child alive.
  it.runIf(process.platform !== "win32").each(["drop", "stop", "launcher", "inherited", "graceful"])("reaps only the owned process group: %s", async action => {
    const http = createServer((_req, res) => res.end("ok"));
    const ws = new WebSocketServer({ server: http });
    let peer!: WebSocket, child!: ChildProcess, listener!: number;
    ws.on("connection", socket => {
      peer = socket;
      socket.once("message", data => socket.send(JSON.stringify({ id: JSON.parse(data.toString()).id, result: {} })));
    });
    const exit = vi.fn();
    const kill = vi.spyOn(process, "kill");
    const resistant = action === "drop" || action === "stop";
    try {
      const server = await CodexAppServer.create({
        resolveCli: async () => ({ command: process.execPath, prefixArgs: [] }), onExit: exit,
        spawnImpl: (command, args, options) => {
          const port = Number(new URL(args[args.indexOf("--listen") + 1]!).port);
          // In launcher mode the listener has its own pipes, so child.close precedes its graceful exit.
          // In inherited mode a separate group outlives the listener while holding its pipes open.
          const onTerm = resistant ? "() => {}" : "() => setTimeout(() => process.exit(), 100)";
          const script = `const worker = require('node:child_process').spawn(process.execPath, ['-e',
            'process.on("SIGTERM", ${onTerm});console.log(process.pid);setInterval(() => {}, 1000)'],
            {stdio: '${action === "launcher" ? "pipe" : "inherit"}', detached: ${action === "inherited"}});
            worker.stdout?.once('data', chunk => process.stdout.write(chunk));
            ${action === "stop" ? 'process.on("SIGTERM", () => {});' : ''}`;
          child = spawn(command, ["-e", script], options!);
          child.stdout!.once("data", data => { listener = Number(data.toString()); http.listen(port, "127.0.0.1"); });
          return child;
        },
      });
      if (action === "launcher") child.kill("SIGTERM");
      if (action === "drop") peer.terminate();
      const disconnected = action === "drop" || action === "launcher";
      if (disconnected) await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());
      await Promise.all([server.stop(), server.stop()]);
      expect(exit).toHaveBeenCalledTimes(disconnected ? 1 : 0);
      expect(child.signalCode).toBe(action === "stop" ? "SIGKILL" : "SIGTERM");
      expect(kill).toHaveBeenCalledWith(-child.pid!, "SIGTERM");
      expect(kill.mock.calls.some(([pid, signal]) => pid === -child.pid! && signal === "SIGKILL")).toBe(resistant);
      if (action === "inherited") expect(process.kill(listener, 0)).toBe(true);
      else await vi.waitFor(() => expect(() => process.kill(listener, 0)).toThrow());
    } finally {
      kill.mockRestore();
      if (action === "inherited" && listener) process.kill(listener, "SIGKILL");
      peer?.terminate(); ws.close(); http.close();
      if (child?.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already reaped */ } }
    }
  });

  // CODEX-SHARED-HISTORY-01: installed native and npm entries must launch directly,
  // even without a downloadable release or version probe for a second runtime.
  it.each(["codex.js", "codex.exe"])("starts the selected %s app-server without downloading another runtime", async name => {
    const root = await mkdtemp(join(tmpdir(), "orbis-codex-local-server-"));
    const entry = join(root, name);
    await writeFile(entry, "");
    vi.stubEnv("ORBIS_CODEX_ENTRY", entry);
    const fetch = vi.fn(async () => { throw new Error("network unavailable"); });
    vi.stubGlobal("fetch", fetch);
    const spawnImpl = vi.fn(() => { throw new Error("selected CLI reached"); });
    try {
      await expect(CodexAppServer.create({ spawnImpl })).rejects.toThrow("selected CLI reached");
      expect(spawnImpl).toHaveBeenCalledExactlyOnceWith(
        name === "codex.js" ? process.execPath : entry,
        [...(name === "codex.js" ? [entry] : []), "app-server", "-c", "thread_unload_delay_secs=0", "--listen", expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+$/u)],
        expect.objectContaining({ stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); }
  });

  it("codex 不存在（ENOENT）时 create 正常 reject，而不是打崩进程", async () => {
    const { spawn } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    let healthzSignal: AbortSignal | null | undefined;
    const healthzFetch = vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
      healthzSignal = init?.signal;
      healthzSignal?.addEventListener("abort", () => reject(healthzSignal?.reason), { once: true });
    }));
    vi.stubGlobal("fetch", healthzFetch);
    // 指定一个存在的入口，跳过平台相关的 codex 定位（Windows 上找不到 JS 入口会先抛错），
    // 让三个平台都走到这里要测的 spawn 失败。spawnImpl 不使用该入口。
    vi.stubEnv("ORBIS_CODEX_ENTRY", fileURLToPath(import.meta.url));
    try {
      await expect(CodexAppServer.create({
        requestTimeoutMs: 20_000,
        spawnImpl: (_command, args) => spawn("orbis-missing-codex-binary", [...args], { stdio: ["pipe", "pipe", "pipe"] }),
      })).rejects.toThrow(/ENOENT/);
      expect(healthzFetch).toHaveBeenCalledTimes(1);
      expect(healthzSignal?.aborted).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("surfaces sanitized stderr diagnostic summary when stdio codex app-server exits with code=1 without leaking secrets", async () => {
    const logs: string[] = [];
    const promise = CodexAppServer.create({
      mode: "stdio",
      log: (line) => logs.push(line),
      resolveCli: async () => ({ command: process.execPath, prefixArgs: [] }),
      spawnImpl: (command, _args, options) =>
        spawn(
          command,
          [
            "-e",
            'process.stderr.write("\\x1b[31mError:\\x1b[0m invalid config flag Bearer sk-secret1234567890\\n"); process.exit(1);',
          ],
          options ?? { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    await expect(promise).rejects.toThrow(/codex app-server 已退出（code=1）：Error: invalid config flag/);
    await expect(promise).rejects.not.toThrow(/sk-secret1234567890/);
    expect(logs.join("\n")).not.toContain("sk-secret1234567890");
  });

  it("reassembles cross-chunk UTF-8 and split credentials on stderr, including trailing lines without newline", async () => {
    const logs: string[] = [];
    const script = [
      'const msg = Buffer.from("Error: 配置解析失败 Bearer sk-splitsecret9876543210", "utf8");',
      // Split right inside multi-byte UTF-8 ("配") and again inside the secret token ("sk-split" | "secret...")
      "process.stderr.write(msg.subarray(0, 8));",
      "setTimeout(() => {",
      "  process.stderr.write(msg.subarray(8, 33));",
      "  setTimeout(() => { process.stderr.write(msg.subarray(33)); process.exit(1); }, 10);",
      "}, 10);",
    ].join("\n");
    const promise = CodexAppServer.create({
      mode: "stdio",
      log: (line) => logs.push(line),
      resolveCli: async () => ({ command: process.execPath, prefixArgs: [] }),
      spawnImpl: (command, _args, options) =>
        spawn(command, ["-e", script], options ?? { stdio: ["pipe", "pipe", "pipe"] }),
    });
    await expect(promise).rejects.toThrow(/codex app-server 已退出（code=1）：Error: 配置解析失败 Bearer \[REDACTED\]/);
    await expect(promise).rejects.not.toThrow(/splitsecret9876543210/);
    expect(logs.join("\n")).not.toContain("splitsecret9876543210");
  });

  it("captures sanitized stderr summary in owned (--listen) mode when child exits immediately before healthz", async () => {
    const promise = CodexAppServer.create({
      mode: "owned",
      resolveCli: async () => ({ command: process.execPath, prefixArgs: [] }),
      spawnImpl: (command, _args, options) =>
        spawn(
          command,
          [
            "-e",
            'process.stderr.write("Error: unknown configuration field `projects.*.orbis` api_key=\\"top secret\\"\\n"); process.exit(1);',
          ],
          options ?? { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    await expect(promise).rejects.toThrow(
      /codex app-server 启动即退出（code=1）：Error: unknown configuration field `projects\.\*\.orbis` api_key=\[REDACTED\]/,
    );
    await expect(promise).rejects.not.toThrow(/top secret/);
  });

  it("ignores benign Codex 0.179.0 untrusted-folder startup ERROR banner and clears startup stderr after handshake", async () => {
    expect(
      summarizeCodexStderr([
        "2026-12-18T17:31:30.608808Z ERROR codex_app_server: Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load.",
        "1. /Users/wgooold/.codex",
        "To load project-local config, hooks, and exec policies, add /Users/wgooold as a trusted project in /Users/wgooold/.codex/config.toml.",
      ]),
    ).toBeUndefined();

    const script = [
      'process.stderr.write("2026-12-18T17:31:30Z ERROR codex_app_server: Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load.\\n 1. /Users/wgooold/.codex\\n To load project-local config, hooks, and exec policies, add /Users/wgooold as a trusted project in /Users/wgooold/.codex/config.toml.\\n");',
      'let buf = "";',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk.toString("utf8");',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");',
      '    } else if (msg.method === "hang") {',
      '      process.kill(process.pid, "SIGTERM");',
      '    }',
      '  }',
      '});',
    ].join("\n");

    const server = await CodexAppServer.create({
      mode: "stdio",
      resolveCli: async () => ({ command: process.execPath, prefixArgs: [] }),
      spawnImpl: (command, _args, options) =>
        spawn(command, ["-e", script], options ?? { stdio: ["pipe", "pipe", "pipe"] }),
    });
    await expect(server.request("hang", {})).rejects.toThrow(/^codex app-server 已退出（code=(?:signal|1)）$/);
  });

  it("redacts JSON/TOML/URL/prefix credentials without mangling TOML unexpected-token syntax errors", () => {
    const redacted = sanitizeCodexStderrLine(
      '{"api_key": "my secret value", "access_token":"tok_123"} https://u:p4ss@host/x?token=qtok99&ok=1 ghp_1234567890abcdef1234 AIzaSyA12345678901234567890',
    );
    expect(redacted).not.toContain("my secret value");
    expect(redacted).not.toContain("tok_123");
    expect(redacted).not.toContain("p4ss");
    expect(redacted).not.toContain("qtok99");
    expect(redacted).not.toContain("ghp_1234567890abcdef1234");
    expect(redacted).not.toContain("AIzaSyA12345678901234567890");
    expect(redacted).toContain("&ok=1");

    const syntaxErr = sanitizeCodexStderrLine('TOML parse error at line 1: unexpected token: "="');
    expect(syntaxErr).toBe('TOML parse error at line 1: unexpected token: "="');
  });

  it("bypasses hostile HTTP_PROXY on loopback healthz/WS, recovers from a hung initial healthz probe, and fans out onExit to both server.onExit and options.onExit", async () => {
    let proxyHits = 0;
    const hostileProxy = createServer((_req, res) => {
      proxyHits += 1;
      res.writeHead(502);
      res.end("proxy hijack");
    });
    await new Promise<void>(resolve => hostileProxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (hostileProxy.address() as { port: number }).port;

    let healthzHits = 0;
    const hungSockets: import("node:net").Socket[] = [];
    const appHttp = createServer((req, res) => {
      if (req.url === "/healthz") {
        healthzHits += 1;
        if (healthzHits === 1) {
          // Hang first /healthz probe forever to verify per-attempt timeout & retry!
          hungSockets.push(req.socket);
          return;
        }
        res.writeHead(200);
        res.end("ok");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const appWs = new WebSocketServer({ server: appHttp });
    let wsClient: WebSocket | undefined;
    appWs.on("connection", socket => {
      wsClient = socket;
      socket.on("message", raw => {
        const msg = JSON.parse(raw.toString()) as { id?: number; method?: string };
        if (msg.method === "initialize" && msg.id !== undefined) {
          socket.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv("ALL_PROXY", `http://127.0.0.1:${proxyPort}`);
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("NO_PROXY", "");

    const optionExit = vi.fn();
    const attachedExit = vi.fn();
    let child: ChildProcess | undefined;
    try {
      const server = await CodexAppServer.create({
        requestTimeoutMs: 8_000,
        onExit: optionExit,
        resolveCli: async () => ({ command: process.execPath, prefixArgs: [] }),
        spawnImpl: (command, args, options) => {
          // Child environment inherits user proxy vars verbatim without Orbis tampering
          expect(options?.env?.HTTP_PROXY).toBe(`http://127.0.0.1:${proxyPort}`);
          expect(options?.env?.NO_PROXY).toBe("");
          const port = Number(new URL(args[args.indexOf("--listen") + 1]!).port);
          appHttp.listen(port, "127.0.0.1");
          child = spawn(command, ["-e", "setInterval(() => {}, 1000)"], options!);
          return child;
        },
      });
      server.onExit = attachedExit;
      expect(proxyHits).toBe(0);
      expect(healthzHits).toBeGreaterThanOrEqual(2);

      wsClient?.terminate();
      await vi.waitFor(() => {
        expect(attachedExit).toHaveBeenCalledOnce();
        expect(optionExit).toHaveBeenCalledOnce();
      });
      await server.stop();
    } finally {
      vi.unstubAllEnvs();
      for (const s of hungSockets) s.destroy();
      wsClient?.terminate();
      appWs.close();
      appHttp.close();
      hostileProxy.close();
      if (child?.pid) {
        try {
          if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
    }
  });
});
