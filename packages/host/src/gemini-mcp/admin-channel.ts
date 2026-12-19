import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { AdminError, launchAdminWorker, protectTicketDirectory } from "./admin-launch.js";
import { mcpPathBase, type McpToolExecutor, type McpToolResult } from "./mcp-tools.js";
import { buildLocalIpcCertificate } from "./x509-alpn.js";

export type CleanupStatus = "complete" | "failed" | "timeout";
export const DEFAULT_ADMIN_LEASE_MS = 60_000;

export interface AdminWorker {
  execute: McpToolExecutor;
  stop(): Promise<void>;
  closed: Promise<void>;
}
export type AdminWorkerFactory = (directory: string, signal: AbortSignal) => Promise<AdminWorker>;

/**
 * Reverse IPC: only Host listens, on a random loopback port, until one authenticated upgrade.
 * The worker trusts only the pinned ephemeral Host key (private half never leaves memory).
 * A one-use ticket in the private Host profile authenticates the worker in the other direction.
 * Even knowledge of this ticket cannot authorize a request *to* the worker.
 */
export async function startAdminWorker(directory: string, signal: AbortSignal,
  launch = launchAdminWorker): Promise<AdminWorker> {
  signal.throwIfAborted();
  const { certPem, keyPem } = buildLocalIpcCertificate();
  const ticket = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${ticket}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const privateDir = await mkdtemp(join(directory, ".admin-"));
  const ticketPath = join(privateDir, "ticket");
  const server = createServer({ cert: certPem, key: keyPem, handshakeTimeout: 5_000 }, (_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024,
    verifyClient: ({ req }: { req: IncomingMessage }) => {
      const actual = Buffer.from(req.headers.authorization ?? "");
      return !peer && actual.length === expected.length && timingSafeEqual(actual, expected);
    },
  });
  let peer: WebSocket | undefined;
  let accepted = false;
  const timeout = new AbortController();
  const pending = AbortSignal.any([signal, timeout.signal]);
  let timer = setTimeout(() => timeout.abort(), 120_000);
  try {
    await protectTicketDirectory(privateDir, pending);
    await writeFile(ticketPath, ticket, { flag: "wx", mode: 0o600 });
    pending.throwIfAborted();
    // One error listener also covers bind failures propagated by WebSocketServer.
    const connected = once(wss, "connection", { signal: pending });
    wss.once("connection", socket => {
      peer = socket;
      socket.on("error", () => socket.terminate());
    });
    const authorize = async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening", { signal: pending });
      const address = server.address();
      if (!address || typeof address === "string") throw new AdminError("本机管理员通道不可用");
      await launch({ port: address.port, cert: certPem, ticketPath }, pending);
      pending.throwIfAborted();
      // Once the OS dialog is dismissed, fail promptly if the child never proves its identity.
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), 12_000);
    };
    await Promise.all([connected, authorize()]);
    pending.throwIfAborted();
    if (peer?.readyState !== WebSocket.OPEN) throw new AdminError("管理员执行器未能启动");
    const worker = bindHost(peer);
    accepted = true;
    return worker;
  } catch (error) {
    if (timeout.signal.aborted) throw new AdminError("系统授权或管理员执行器连接超时，请重试");
    throw error;
  } finally {
    clearTimeout(timer);
    timeout.abort();
    if (!accepted) peer?.terminate();
    wss.close();
    server.close();
    server.closeAllConnections();
    await rm(privateDir, { recursive: true, force: true }).catch(() => {});
  }
}

function bindHost(socket: WebSocket): AdminWorker {
  const pending = new Map<number, { resolve: (result: McpToolResult) => void; reject: (reason: Error) => void }>();
  let nextId = 0;
  let stopping: Promise<void> | undefined;
  let cleanup: CleanupStatus | undefined;
  let normalClose = false;
  let lastPong = Date.now();
  const disconnected = new AdminError("管理员执行器已断开，请在电脑上重新授权");
  const heartbeat = setInterval(() => {
    if (Date.now() - lastPong > DEFAULT_ADMIN_LEASE_MS) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 5_000);
  socket.on("pong", () => { lastPong = Date.now(); });
  socket.on("message", raw => {
    lastPong = Date.now();
    try {
      const { id, result, stopped } = JSON.parse(raw.toString());
      if (stopping && !cleanup && (stopped === "complete" || stopped === "failed" || stopped === "timeout")) {
        cleanup = stopped;
        return;
      }
      if (!pending.has(id) || !Array.isArray(result.content)) throw disconnected;
      pending.get(id)!.resolve(result);
      pending.delete(id);
    } catch { socket.terminate(); }
  });
  const closed = new Promise<void>(resolve => socket.once("close", code => {
    normalClose = code === 1000;
    clearInterval(heartbeat);
    for (const call of pending.values()) call.reject(disconnected);
    pending.clear();
    resolve();
  }));
  async function stopAndConfirm(): Promise<void> {
    clearInterval(heartbeat);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ stop: true }), err => { if (err) socket.terminate(); });
    }
    let expired = false;
    const limit = setTimeout(() => { expired = true; socket.terminate(); }, 5_000);
    try { await closed; } finally { clearTimeout(limit); }
    if (expired || cleanup === "timeout") throw new AdminError("管理员执行器清理超时，无法确认命令和写入已停止");
    if (cleanup === "failed") throw new AdminError("管理员执行器清理命令或文件写入失败");
    if (!normalClose || cleanup !== "complete") throw new AdminError("管理员执行器已断开，未确认清理完成");
  }
  return {
    closed,
    async execute(name, args) {
      if (stopping || socket.readyState !== WebSocket.OPEN) throw disconnected;
      const id = ++nextId;
      return new Promise<McpToolResult>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, name, args, paths: mcpPathBase() }), err => { if (err) socket.terminate(); });
      });
    },
    stop() { return stopping ??= stopAndConfirm(); },
  };
}
