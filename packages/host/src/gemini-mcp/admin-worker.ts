import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { isAdministrator, type AdminEndpoint } from "./admin-launch.js";
import { DEFAULT_ADMIN_LEASE_MS, type CleanupStatus } from "./admin-channel.js";
import { LocalMcpTools, MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";

const isEntry = process.argv[1] === fileURLToPath(import.meta.url);

/** No listener, reconnect or alternate transport. Authenticate the Host before sending the ticket. */
export async function connectWorker(endpoint: AdminEndpoint, leaseMs = DEFAULT_ADMIN_LEASE_MS): Promise<void> {
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw new Error("Invalid IPC port");
  const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const ticketFile = await open(endpoint.ticketPath, flags);
  const ticket = Buffer.alloc(64);
  try {
    const info = await ticketFile.stat();
    if (!info.isFile() || info.size !== ticket.length || (await ticketFile.read(ticket)).bytesRead !== 64 ||
        !/^[a-f0-9]{64}$/.test(ticket.toString())) throw new Error("Invalid worker ticket");
  } finally { await ticketFile.close(); }
  const options = {
    ca: endpoint.cert, servername: "localhost", rejectUnauthorized: true,
    headers: { authorization: `Bearer ${ticket.toString()}` },
    perMessageDeflate: false, handshakeTimeout: 5_000, maxPayload: 64 * 1024 * 1024,
  };
  const socket = new WebSocket(`wss://127.0.0.1:${endpoint.port}`, options);
  const lifetime = new AbortController();
  const tools = new LocalMcpTools();
  return new Promise<void>(resolve => {
    const shutdown = (requested = false) => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      clearTimeout(lease);
      let finished = false;
      const finish = (stopped: CleanupStatus) => {
        if (finished) return;
        finished = true;
        clearTimeout(limit);
        if (!requested || socket.readyState !== WebSocket.OPEN) {
          socket.terminate();
          resolve();
          return;
        }
        // Flush the explicit receipt and close handshake before the entry point exits.
        const closeLimit = setTimeout(() => { socket.terminate(); resolve(); }, 750);
        socket.once("close", () => { clearTimeout(closeLimit); resolve(); });
        socket.send(JSON.stringify({ stopped }), error => {
          if (error) socket.terminate();
          else socket.close(1000);
        });
      };
      const limit = setTimeout(() => finish("timeout"), 3_500);
      void tools.drain().then(() => finish("complete"), () => finish("failed"));
    };
    const lease = setTimeout(shutdown, leaseMs);
    if (isEntry) {
      process.once("SIGTERM", () => shutdown());
      process.once("SIGINT", () => shutdown());
    }
    socket.on("ping", () => { if (!lifetime.signal.aborted) lease.refresh(); });
    socket.on("close", () => shutdown());
    socket.on("error", () => shutdown());
    socket.on("message", async raw => {
      if (lifetime.signal.aborted) return;
      lease.refresh();
      try {
        const request = JSON.parse(raw.toString());
        if (request.stop === true) return shutdown(true);
        const { id, name, args, paths } = request;
        if (!Number.isSafeInteger(id) || !MCP_TOOL_DEFINITIONS.some(tool => tool.name === name) ||
            !args || typeof args !== "object" || Array.isArray(args) ||
            !isAbsolute(paths.homeDir) || !isAbsolute(paths.cwd)) return shutdown();
        const result = await tools.execute(name, args, { elevated: true, signal: lifetime.signal, paths });
        if (!lifetime.signal.aborted) socket.send(JSON.stringify({ id, result }));
      } catch { shutdown(); }
    });
  });
}

// Deliberately separate from desktop-bridge: no OAuth/Relay secrets, settings, agents or login shell.
if (isEntry) {
  try {
    if (!await isAdministrator()) process.exit(1);
    delete process.env.ORBIS_ENDPOINT;
    delete process.env.ORBIS_NODE;
    delete process.env.ORBIS_WORKER;
    const endpoint = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString()) as AdminEndpoint;
    await connectWorker(endpoint);
    process.exit(0);
  } catch { process.exit(1); }
}
