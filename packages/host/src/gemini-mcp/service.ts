import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { dirname, join } from "node:path";
import { createSecureContext, createServer as createTlsServer, type SecureContext, type Server as TlsServer } from "node:tls";
import WebSocket from "ws";
import { LocalAcmeClient, type AcmeExternalBinding } from "./acme-client.js";
import {
  isAgentOrchestrationMcpToolName,
  type GeminiMcpAgentOrchestrator,
} from "./agent-orchestration-tools.js";
import { CertificateTransparencyMonitor, type CtAlertEvent } from "./ct-monitor.js";
import { LocalGeminiMcpServer, type AuthorizedMcpClient } from "./http-handler.js";
export type { AuthorizedMcpClient };
import { startAdminWorker, type AdminWorker, type AdminWorkerFactory } from "./admin-channel.js";
import { AdminError } from "./admin-launch.js";
import {
  isAbortSafeLocalMcpToolName,
  isDesktopMcpToolName,
  LocalMcpTools,
  type McpToolExecutor,
  type McpToolResult,
} from "./mcp-tools.js";
import type { DesktopMcpController } from "../remote-desktop-manager.js";
import type { GeminiMcpToolCallEvent } from "../gemini-web-types.js";
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  MCP_FRAME_DATA,
  MCP_FRAME_END,
  MCP_FRAME_OPEN,
  MCP_FRAME_RESET,
  VirtualTunnelSocket,
} from "./tunnel-framing.js";

export type GeminiMcpState = "off" | "connecting" | "issuing_cert" | "ready" | "error" | "ct_alert";

export interface GeminiMcpStatus {
  enabled: boolean;
  elevated: boolean;
  agentOrchestrationEnabled: boolean;
  adminState: "off" | "requesting" | "active" | "error" | "reauthorize" | "stopping";
  adminError: string;
  state: GeminiMcpState;
  hostname: string;
  endpointUrl: string;
  error: string;
  pairingCode: string;
  authorizedClients: number;
  clients: AuthorizedMcpClient[];
  ctAlert?: CtAlertEvent | undefined;
}

export interface GeminiMcpServiceOptions {
  /** Directory to persist ACME account/cert and OAuth grants (e.g. ~/.orbis/gemini-mcp). */
  dataDir: string;
  createAdminWorker?: AdminWorkerFactory;
  /** Optional display name of this computer (shown in MCP serverInfo & OAuth consent page). */
  getHostName?: () => string | undefined;
  /** Provides current Relay URL, optional dedicated MCP Relay URL, hostId, and Host credential. */
  getRelayAuth: () => { relayUrl: string; mcpRelayUrl?: string; hostId: string; credential: string } | null;
  /** Optional dedicated MCP Relay URL override (e.g. https://mcp.orbising.com for split-node deployment). */
  mcpRelayUrl?: string;
  /** Optional custom domain (BYOD CNAME + CAA). Pass empty string to clear a previously bound custom domain. */
  customDomain?: string;
  /** Optional override for ACME directory URL (e.g. staging or local mock CA in tests). */
  acmeDirectoryUrlOverride?: string;
  /** Optional override for CT monitor base URL or disable in offline tests. */
  ctMonitor?: {
    enabled?: boolean;
    crtShBaseUrl?: string;
    intervalMs?: number;
    fetchFn?: typeof fetch;
  };
  /** Injectable fetch for ACME client in tests. */
  acmeFetchFn?: typeof fetch;
  /** Shared Host desktop control manager enforcing mcpMode policy and GUI session capture/input. */
  desktopControl?: DesktopMcpController;
  /** Optional Host coding agent orchestrator (Orbis Bot Foreman primitives exposed behind user toggle). */
  agentOrchestrator?: GeminiMcpAgentOrchestrator;
  /** Optional initial preference for Agent orchestration before policy.json is loaded. */
  initialAgentOrchestrationEnabled?: boolean;
  /** Callback invoked whenever status changes. */
  onStatusChange?: (status: GeminiMcpStatus) => void;
  /** Optional live tool-call observer used to correlate Gemini MCP executions into active Gemini Web sessions. */
  onToolCallEvent?: (event: GeminiMcpToolCallEvent) => void;
}

function toMcpTunnelWsUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  const basePath = url.pathname.replace(/\/+$/, "").replace(/\/v1\/(runtime|device)$/, "");
  url.pathname = `${basePath}/v1/mcp-tunnel`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export class GeminiMcpService {
  private readonly options: GeminiMcpServiceOptions;
  private readonly mcpServer: LocalGeminiMcpServer;

  private worker: AdminWorker | undefined;
  private readonly localTools: LocalMcpTools;
  private toolLifetime = new AbortController();
  private authorizing: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private policyLoaded = false;
  private policyPersistence = Promise.resolve();
  private generation = 0;
  private status: GeminiMcpStatus = {
    enabled: false,
    elevated: false,
    agentOrchestrationEnabled: false,
    adminState: "off",
    adminError: "",
    state: "off",
    hostname: "",
    endpointUrl: "",
    error: "",
    pairingCode: "",
    authorizedClients: 0,
    clients: [],
  };

  private ws: WebSocket | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private renewTimer: ReturnType<typeof setInterval> | undefined;
  private ctMonitor: CertificateTransparencyMonitor | undefined;
  private readonly streams = new Map<number, VirtualTunnelSocket>();

  // Local TLS terminators (strictly local: private keys never leave this process)
  private httpServer: HttpServer | undefined;
  private mainTlsServer: TlsServer | undefined;
  private alpnTlsServer: TlsServer | undefined;
  private mainSecureContext: SecureContext | undefined;
  private alpnChallengeContexts = new Map<string, SecureContext>();

  private knownSpkiHashes: string[] = [];
  private pendingEabResolvers: Array<{
    resolve: (b: AcmeExternalBinding | null) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: GeminiMcpServiceOptions) {
    this.options = options;
    if (options.initialAgentOrchestrationEnabled === true) {
      this.status.agentOrchestrationEnabled = true;
      options.agentOrchestrator?.setEnabled?.(true);
    }
    this.localTools = new LocalMcpTools(options.desktopControl);
    this.mcpServer = new LocalGeminiMcpServer({
      getOrigin: () => this.status.endpointUrl.replace(/\/mcp$/, "") || "https://localhost",
      ...(options.getHostName ? { getHostName: options.getHostName } : {}),
      stateFile: join(options.dataDir, "grants.json"),
      toolSession: this.toolSession,
      ...(options.agentOrchestrator ? { agentOrchestrator: options.agentOrchestrator } : {}),
      ...(options.onToolCallEvent ? { onToolCallEvent: options.onToolCallEvent } : {}),
      isAgentOrchestrationEnabled: () =>
        Boolean(this.options.agentOrchestrator && this.status.agentOrchestrationEnabled),
      onStateChange: (authState) => {
        this.updateStatus({
          pairingCode: authState.pairingCode,
          authorizedClients: authState.authorizedClients,
          clients: authState.clients,
        });
      },
    });
  }

  private policyFilePath(): string {
    return join(this.options.dataDir, "policy.json");
  }

  private persistPolicy(agentOrchestrationEnabled: boolean): Promise<void> {
    const filePath = this.policyFilePath();
    const payload = JSON.stringify({ version: 1, agentOrchestrationEnabled }, null, 2);
    const next = this.policyPersistence.then(async () => {
      const tmp = `${filePath}.${process.pid}.tmp`;
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      await writeFile(tmp, `${payload}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => {});
      await rename(tmp, filePath);
    });
    this.policyPersistence = next.catch(() => {});
    return next;
  }

  async ensurePolicyLoaded(fallbackEnabled?: boolean): Promise<GeminiMcpStatus> {
    if (this.policyLoaded) return this.getStatus();
    this.policyLoaded = true;
    let resolved = this.status.agentOrchestrationEnabled;
    let fromDisk = false;
    try {
      const raw = JSON.parse(await readFile(this.policyFilePath(), "utf8")) as {
        version?: unknown;
        agentOrchestrationEnabled?: unknown;
      };
      if (typeof raw?.agentOrchestrationEnabled === "boolean") {
        resolved = raw.agentOrchestrationEnabled;
        fromDisk = true;
      }
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
        // Ignore malformed policy file and fall back cleanly.
      }
    }
    if (!fromDisk && typeof fallbackEnabled === "boolean") {
      resolved = fallbackEnabled;
      if (fallbackEnabled) {
        await this.persistPolicy(true).catch(() => {});
      }
    }
    this.options.agentOrchestrator?.setEnabled?.(resolved);
    if (resolved !== this.status.agentOrchestrationEnabled) {
      this.updateStatus({ agentOrchestrationEnabled: resolved });
    }
    return this.getStatus();
  }

  async setAgentOrchestrationEnabled(enabled: boolean): Promise<GeminiMcpStatus> {
    this.policyLoaded = true;
    const next = Boolean(enabled);
    this.options.agentOrchestrator?.setEnabled?.(next);
    await this.persistPolicy(next);
    this.updateStatus({ agentOrchestrationEnabled: next });
    return this.getStatus();
  }

  getStatus(): GeminiMcpStatus {
    return { ...this.status };
  }

  /** Exposed for tests/CLI so an authorized client can obtain a local Bearer grant. */
  issueLocalGrant(): Promise<string> {
    return this.mcpServer.issueGrant();
  }

  async regeneratePairingCode(): Promise<GeminiMcpStatus> {
    await this.mcpServer.generatePairingCode();
    return this.getStatus();
  }

  async revokeAllGrants(): Promise<GeminiMcpStatus> {
    await this.mcpServer.revokeAllGrants();
    return this.getStatus();
  }

  async revokeClient(clientId: string): Promise<GeminiMcpStatus> {
    await this.mcpServer.revokeClient(clientId);
    return this.getStatus();
  }

  private updateStatus(patch: Partial<GeminiMcpStatus>): void {
    this.status = { ...this.status, ...patch };
    this.options.onStatusChange?.(this.getStatus());
  }

  private readonly toolSession = () => {
    const { signal } = this.toolLifetime;
    const worker = this.worker;
    const execute: McpToolExecutor = async (name, args, requestSignal) => {
      const fail = (text: string): McpToolResult => ({
        isError: true, content: [{ type: "text", text }],
        _meta: {
          elevated: this.status.elevated,
          adminState: this.status.adminState,
          agentOrchestrationEnabled: this.status.agentOrchestrationEnabled,
        },
      });
      if (signal.aborted || !this.status.enabled || this.status.state === "ct_alert") return fail("MCP permission session ended");
      if (!worker && (this.status.adminState === "requesting" || this.status.adminState === "stopping")) {
        return fail("MCP tools paused while switching permissions on the desktop.");
      }
      if (isAgentOrchestrationMcpToolName(name)) {
        if (!this.status.agentOrchestrationEnabled || !this.options.agentOrchestrator) {
          return fail(
            "Agent orchestration tools are currently disabled on this computer. Enable 'Agent 编排调度' in Orbis Desktop → Gemini MCP to allow organizing and dispatching local coding agents.",
          );
        }
        try {
          const combinedSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
          const result = await this.options.agentOrchestrator.executeTool(name, args, combinedSignal);
          if (signal.aborted) return fail("MCP permission session ended");
          return {
            ...result,
            _meta: {
              ...result._meta,
              elevated: !!worker,
              adminState: this.status.adminState,
              agentOrchestrationEnabled: this.status.agentOrchestrationEnabled,
            },
          };
        } catch {
          return fail("MCP agent orchestrator unavailable.");
        }
      }
      try {
        const useLocalGuiDesktop = isDesktopMcpToolName(name) && this.options.desktopControl !== undefined;
        const effectiveSignal =
          requestSignal && isAbortSafeLocalMcpToolName(name)
            ? AbortSignal.any([signal, requestSignal])
            : signal;
        const result = await (worker && !useLocalGuiDesktop
          ? worker.execute(name, args)
          : this.localTools.execute(name, args, { signal: effectiveSignal, elevated: !!worker }));
        if (signal.aborted) return fail("MCP permission session ended");
        return { ...result, _meta: { ...result._meta, elevated: !!worker, adminState: this.status.adminState } };
      } catch {
        // Never retry (especially a write or shell command) on the other side of a mode switch.
        return fail("MCP executor unavailable. Check administrator authorization on the desktop.");
      }
    };
    return { elevated: !!worker, execute };
  };

  /** A saved preference can only request a reminder, never an authorization dialog. */
  restoreAdminPreference(): void {
    if (this.status.adminState === "off" && !this.status.enabled) {
      this.updateStatus({ adminState: "reauthorize" });
    }
  }

  async cancelAdminAuthorization(): Promise<GeminiMcpStatus> {
    // A grant may have raced the click. Revoke it too, without ever opening the standard route.
    if (this.status.enabled) await this.endToolSession("已取消系统管理员授权");
    return this.getStatus();
  }

  async setAdminEnabled(enabled: boolean): Promise<GeminiMcpStatus> {
    if (!enabled) {
      if (this.status.adminState === "requesting") return this.cancelAdminAuthorization();
      if (this.status.adminState !== "off") await this.endToolSession();
    } else if (!this.status.enabled || this.status.state === "ct_alert") {
      this.updateStatus({ adminState: "error", adminError: "请先开启 Gemini MCP 并确认连接安全" });
    } else if (!this.worker && !this.authorizing && !this.stopping) {
      this.toolLifetime.abort();
      this.toolLifetime = new AbortController();
      this.updateStatus({ adminState: "requesting", elevated: false, adminError: "" });
      this.authorizing = this.authorize(this.toolLifetime.signal).finally(() => { this.authorizing = undefined; });
    }
    // A late worker's failed stop is reported by the concurrent endToolSession.
    await this.authorizing?.catch(() => this.stopping);
    await this.stopping;
    return this.getStatus();
  }

  private async authorize(signal: AbortSignal): Promise<void> {
    let worker: AdminWorker | undefined;
    try {
      await this.localTools.drain().catch(() => { throw new AdminError("无法确认普通权限命令或文件写入已清理"); });
      signal.throwIfAborted();
      worker = await (this.options.createAdminWorker ?? startAdminWorker)(this.options.dataDir, signal);
      if (signal.aborted) {
        // The factory returned after cancellation. Join this cleanup in endToolSession too.
        await worker.stop();
        return;
      }
      this.worker = worker;
      void worker.closed.then(() => {
        if (this.worker !== worker) return;
        this.worker = undefined;
        this.toolLifetime.abort();
        this.toolLifetime = new AbortController();
        this.updateStatus({ elevated: false, adminState: "error", adminError: "管理员执行器已断开，已自动回退为普通权限" });
      });
      this.updateStatus({ elevated: true, adminState: "active" });
    } catch (error) {
      if (signal.aborted && worker) throw error;
      if (!signal.aborted) {
        this.toolLifetime.abort();
        this.toolLifetime = new AbortController();
        this.updateStatus({
          elevated: false, adminState: "error",
          adminError: error instanceof AdminError ? error.message : "无法启动本机管理员执行器，已回退为普通权限",
        });
      }
    }
  }

  /** Invalidate the old route synchronously, then join both local and privileged cleanup. */
  private endToolSession(pauseReason = ""): Promise<void> {
    if (this.stopping) return this.stopping;
    const worker = this.worker;
    this.worker = undefined;
    this.toolLifetime.abort();
    this.mcpServer.clearEphemeralMedia();
    if (pauseReason || this.status.adminState !== "off") {
      this.updateStatus({ elevated: false, adminState: "stopping", adminError: "" });
    }
    this.stopping = (async () => {
      let error = "";
      try {
        // One failed stop must neither skip the other drains nor reopen normal permissions.
        const results = await Promise.allSettled([
          this.authorizing, this.localTools.drain(), Promise.resolve().then(() => worker?.stop()),
        ]);
        const failed = results.find(result => result.status === "rejected");
        if (failed) error = failed.reason instanceof AdminError ? failed.reason.message : "无法确认命令或文件写入已清理，请检查后重试";
      } finally {
        this.toolLifetime = new AbortController();
        this.stopping = undefined;
        if (!error && this.status.enabled) error = pauseReason;
        this.updateStatus({ adminState: error ? "error" : "off", elevated: false, adminError: error });
      }
    })();
    return this.stopping;
  }

  async setEnabled(enabled: boolean): Promise<GeminiMcpStatus> {
    if (!enabled) {
      await this.stop();
      return this.getStatus();
    }
    const generation = this.generation;
    await this.ensurePolicyLoaded();
    await this.mcpServer.ensureLoadedAndReady();
    if (generation !== this.generation) return this.getStatus();
    if (
      this.status.enabled &&
      (this.status.state === "connecting" || this.status.state === "issuing_cert" || this.status.state === "ready") &&
      this.ws !== undefined
    ) {
      return this.getStatus();
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.updateStatus({ enabled: true, state: "connecting", error: "", ctAlert: undefined });
    await this.startTunnel();
    return this.getStatus();
  }

  async stop(): Promise<void> {
    this.generation++;
    if (!this.status.enabled && this.status.adminState === "off") return this.stopping;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = undefined;
    }
    this.ctMonitor?.stop();
    this.ctMonitor = undefined;
    this.mcpServer.clearEphemeralMedia();
    this.teardownStreams();
    const stopped = this.endToolSession();
    if (this.ws) {
      const sock = this.ws;
      this.ws = undefined;
      sock.removeAllListeners();
      sock.on("error", () => {});
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close(1000, "disabled");
      }
    }
    this.mainTlsServer?.close();
    this.mainTlsServer = undefined;
    this.alpnTlsServer?.close();
    this.alpnTlsServer = undefined;
    this.httpServer?.close();
    this.httpServer = undefined;
    this.mainSecureContext = undefined;
    this.alpnChallengeContexts.clear();
    for (const pending of this.pendingEabResolvers) {
      pending.reject(new Error("tunnel_closed"));
    }
    this.pendingEabResolvers = [];
    this.updateStatus({ enabled: false, state: "off", error: "" });
    await stopped;
  }

  private teardownStreams(): void {
    for (const stream of this.streams.values()) {
      stream.pushRemoteReset();
    }
    this.streams.clear();
  }

  private ensureLocalTlsServers(): void {
    if (!this.httpServer) {
      this.httpServer = createHttpServer((req, res) => {
        void this.mcpServer.handleHttpRequest(req, res).catch((err: unknown) => {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : "internal_error" }));
          }
        });
      });
    }

    if (!this.mainTlsServer) {
      this.mainTlsServer = createTlsServer(
        {
          ALPNProtocols: ["http/1.1"],
          SNICallback: (_servername, cb) => {
            if (!this.mainSecureContext) {
              cb(new Error("certificate_not_ready"));
              return;
            }
            cb(null, this.mainSecureContext);
          },
        },
        (tlsSocket) => {
          tlsSocket.on("error", () => {});
          this.httpServer?.emit("connection", tlsSocket);
        },
      );
      this.mainTlsServer.on("tlsClientError", () => {});
    }

    if (!this.alpnTlsServer) {
      this.alpnTlsServer = createTlsServer(
        {
          ALPNProtocols: ["acme-tls/1"],
          SNICallback: (servername, cb) => {
            const ctx = this.alpnChallengeContexts.get(servername.toLowerCase());
            if (!ctx) {
              cb(new Error("no_alpn_challenge"));
              return;
            }
            cb(null, ctx);
          },
        },
        (tlsSocket) => {
          // RFC 8737: CA disconnects immediately after verifying the validation cert.
          tlsSocket.on("error", () => {});
          tlsSocket.end();
        },
      );
      this.alpnTlsServer.on("tlsClientError", () => {});
    }
  }

  private requestEabFromRelay(): Promise<AcmeExternalBinding | null> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("eab_timeout")), 15_000);
      this.pendingEabResolvers.push({
        resolve: (b) => { clearTimeout(timer); resolve(b); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ type: "mcp.request_eab" }));
    });
  }

  private async startTunnel(): Promise<void> {
    if (!this.status.enabled) return;
    const auth = this.options.getRelayAuth();
    if (!auth || !auth.relayUrl || !auth.hostId || !auth.credential) {
      this.updateStatus({ state: "error", error: "Relay 未连接，请先登录并连接 Relay" });
      return;
    }

    this.ensureLocalTlsServers();
    const wsUrl = toMcpTunnelWsUrl(this.options.mcpRelayUrl || auth.mcpRelayUrl || auth.relayUrl);
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      ws.send(JSON.stringify({
        type: "mcp.authenticate",
        hostId: auth.hostId,
        credential: auth.credential,
        ...(this.options.customDomain !== undefined ? { customDomain: this.options.customDomain } : {}),
      }));
    });

    ws.on("message", (raw, isBinary) => {
      if (this.ws !== ws) return;
      if (isBinary) {
        const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
        this.handleBinaryFrame(ws, buf);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "mcp.registered") {
        const hostname = String(msg.hostname ?? "");
        const endpointUrl = String(msg.endpointUrl ?? "");
        const directoryUrl = this.options.acmeDirectoryUrlOverride ?? String(msg.acmeDirectoryUrl ?? "");
        const supportsEab = msg.supportsEab === true;
        this.updateStatus({ state: "issuing_cert", hostname, endpointUrl, error: "" });
        void this.provisionCertificate(hostname, directoryUrl, supportsEab);
      } else if (msg.type === "mcp.eab") {
        const next = this.pendingEabResolvers.shift();
        if (next) {
          const b = msg.binding as AcmeExternalBinding | null;
          next.resolve(b ?? null);
        }
      } else if (msg.type === "mcp.error") {
        const code = String(msg.code ?? "relay_error");
        const next = this.pendingEabResolvers.shift();
        if (next) {
          next.reject(new Error(code));
        } else {
          this.updateStatus({ state: "error", error: code });
        }
      }
    });

    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.teardownStreams();
      if (this.status.enabled && this.status.state !== "ct_alert") {
        this.updateStatus({ state: "connecting" });
        this.reconnectTimer = setTimeout(() => {
          void this.startTunnel();
        }, 3_000);
        this.reconnectTimer.unref?.();
      }
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      if (this.status.enabled && this.status.state !== "ct_alert") {
        this.updateStatus({ state: "error", error: err.message });
      }
    });
  }

  private handleBinaryFrame(ws: WebSocket, data: Buffer): void {
    const frame = decodeTunnelFrame(data);
    if (!frame) return;

    if (frame.type === MCP_FRAME_OPEN) {
      let alpn: string[] = [];
      try {
        const meta = JSON.parse(frame.payload.toString("utf8")) as { alpn?: string[] };
        if (Array.isArray(meta.alpn)) alpn = meta.alpn;
      } catch {
        // ignore malformed metadata
      }
      const virtualSocket = new VirtualTunnelSocket(
        frame.streamId,
        (type, payload) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodeTunnelFrame(type, frame.streamId, payload), { binary: true });
          }
        },
        {
          getBufferedBytes: () => ws.bufferedAmount,
          isTunnelOpen: () => ws.readyState === WebSocket.OPEN,
        },
      );
      this.streams.set(frame.streamId, virtualSocket);
      virtualSocket.once("close", () => {
        this.streams.delete(frame.streamId);
      });

      const targetTls = alpn.includes("acme-tls/1") ? this.alpnTlsServer : this.mainTlsServer;
      targetTls?.emit("connection", virtualSocket);
      return;
    }

    const stream = this.streams.get(frame.streamId);
    if (!stream) return;

    if (frame.type === MCP_FRAME_DATA) {
      stream.pushRemoteData(frame.payload);
    } else if (frame.type === MCP_FRAME_END) {
      stream.pushRemoteEnd();
    } else if (frame.type === MCP_FRAME_RESET) {
      this.streams.delete(frame.streamId);
      stream.pushRemoteReset();
    }
  }

  private async provisionCertificate(hostname: string, directoryUrl: string, supportsEab: boolean): Promise<void> {
    try {
      const acme = new LocalAcmeClient({
        directoryUrl,
        hostname,
        stateFile: join(this.options.dataDir, "acme-state.json"),
        installAlpnChallenge: (host, certPem, keyPem) => {
          this.alpnChallengeContexts.set(host.toLowerCase(), createSecureContext({ cert: certPem, key: keyPem }));
        },
        clearAlpnChallenge: (host) => {
          this.alpnChallengeContexts.delete(host.toLowerCase());
        },
        ...(supportsEab ? { requestExternalBinding: () => this.requestEabFromRelay() } : {}),
        ...(this.options.acmeFetchFn ? { fetchFn: this.options.acmeFetchFn } : {}),
      });

      const result = await acme.ensureCertificate(false);
      if (!this.status.enabled) return;

      this.mainSecureContext = createSecureContext({
        cert: result.certChainPem,
        key: result.certKeyPem,
      });
      this.knownSpkiHashes = result.knownSpkiHashes;
      this.updateStatus({ state: "ready", error: "" });

      // Periodic renewal check (every 12 hours)
      if (!this.renewTimer) {
        this.renewTimer = setInterval(() => {
          if (!this.status.enabled || !this.status.hostname) return;
          void acme.ensureCertificate(false).then((renewed) => {
            if (!renewed.renewed || !this.status.enabled) return;
            this.mainSecureContext = createSecureContext({
              cert: renewed.certChainPem,
              key: renewed.certKeyPem,
            });
            this.knownSpkiHashes = renewed.knownSpkiHashes;
          }).catch(() => {});
        }, 12 * 60 * 60 * 1000);
        this.renewTimer.unref?.();
      }

      // Start Certificate Transparency monitor (disconnects tunnel on unauthorized cert)
      if (this.options.ctMonitor?.enabled !== false) {
        this.ctMonitor?.stop();
        this.ctMonitor = new CertificateTransparencyMonitor({
          hostname,
          getKnownSpkiHashes: () => this.knownSpkiHashes,
          onCompromise: (alert) => {
            this.updateStatus({
              state: "ct_alert",
              error: `检测到未授权证书 (CT #${alert.ctEntryId})，已自动断开隧道`,
              ctAlert: alert,
            });
            void this.disconnectForCtAlert();
          },
          ...(this.options.ctMonitor?.crtShBaseUrl ? { crtShBaseUrl: this.options.ctMonitor.crtShBaseUrl } : {}),
          ...(this.options.ctMonitor?.intervalMs ? { intervalMs: this.options.ctMonitor.intervalMs } : {}),
          ...(this.options.ctMonitor?.fetchFn ? { fetchFn: this.options.ctMonitor.fetchFn } : {}),
        });
        this.ctMonitor.start();
      }
    } catch (error) {
      if (!this.status.enabled) return;
      this.updateStatus({
        state: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async disconnectForCtAlert(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.teardownStreams();
    const stopped = this.endToolSession();
    if (this.ws) {
      const sock = this.ws;
      this.ws = undefined;
      sock.close(4008, "ct_alert");
    }
    await stopped;
  }
}
