import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { WebSocket } from "ws";
import { createMcpSniRouter, type ActiveMcpTunnel, type McpSniRouter } from "./mcp-sni-router.js";

export const DEFAULT_ACME_DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory";

export interface AcmeExternalBinding {
  id: string;
  secret: string;
  directoryUrl: string;
}

export interface McpBrokerOptions {
  domains: string[];
  sniPort?: number;
  sniHost?: string;
  publicPort?: number;
  acmeDirectoryUrl?: string;
  requestBinding?: () => Promise<AcmeExternalBinding>;
  stateFile?: string;
  maxStreamsPerTunnel?: number;
  maxBufferedBytes?: number;
  maxConnectionsPerIp?: number;
  trustProxyProtocol?: boolean;
  onStreamOpen?: (tunnel: ActiveMcpTunnel, activeStreams: number) => void;
  onStreamBytes?: (tunnel: ActiveMcpTunnel, direction: "upload" | "download", bytes: number) => void;
}

interface PersistedHostAssignment {
  hostId: string;
  label: string;
  domain: string;
  hostname: string;
  customDomain?: string;
  assignedAt: number;
}

const HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
}

export function isValidCustomDomain(domain: string): boolean {
  return HOSTNAME_RE.test(domain);
}

export class McpTunnelBroker {
  readonly domains: string[];
  readonly sniRouter: McpSniRouter;
  readonly publicPort: number;
  readonly acmeDirectoryUrl: string;

  private readonly assignments = new Map<string, PersistedHostAssignment>();
  private readonly tunnelsByHost = new Map<string, ActiveMcpTunnel>();
  private readonly tunnelsByHostname = new Map<string, ActiveMcpTunnel>();
  private readonly stateFile: string | undefined;
  private readonly requestBindingFn: (() => Promise<AcmeExternalBinding>) | undefined;
  private persistence = Promise.resolve();

  private constructor(
    domains: string[],
    sniRouter: McpSniRouter,
    options: McpBrokerOptions,
  ) {
    this.domains = domains;
    this.sniRouter = sniRouter;
    this.publicPort = options.publicPort ?? 443;
    this.requestBindingFn = options.requestBinding;
    this.acmeDirectoryUrl = options.acmeDirectoryUrl ?? DEFAULT_ACME_DIRECTORY;
    this.stateFile = options.stateFile;
  }

  static async create(options: McpBrokerOptions): Promise<McpTunnelBroker> {
    const domains = options.domains.map(normalizeDomain).filter((d) => d.length > 0 && isValidCustomDomain(d));
    if (domains.length === 0) {
      throw new Error("McpTunnelBroker requires at least one valid base domain");
    }

    let broker!: McpTunnelBroker;
    const sniRouter = await createMcpSniRouter({
      ...(options.sniPort === undefined ? {} : { port: options.sniPort }),
      ...(options.sniHost === undefined ? {} : { host: options.sniHost }),
      ...(options.maxStreamsPerTunnel === undefined ? {} : { maxStreamsPerTunnel: options.maxStreamsPerTunnel }),
      ...(options.maxBufferedBytes === undefined ? {} : { maxBufferedBytes: options.maxBufferedBytes }),
      ...(options.maxConnectionsPerIp === undefined ? {} : { maxConnectionsPerIp: options.maxConnectionsPerIp }),
      ...(options.trustProxyProtocol === undefined ? {} : { trustProxyProtocol: options.trustProxyProtocol }),
      ...(options.onStreamOpen ? { onStreamOpen: options.onStreamOpen } : {}),
      ...(options.onStreamBytes ? { onStreamBytes: options.onStreamBytes } : {}),
      lookupTunnel: (hostname) => broker?.lookupTunnel(hostname),
    });

    broker = new McpTunnelBroker(domains, sniRouter, options);
    await broker.loadState();
    return broker;
  }

  private isManagedOrReservedDomain(candidate: string): boolean {
    for (const d of this.domains) {
      if (candidate === d || candidate.endsWith(`.${d}`) || d.endsWith(`.${candidate}`)) {
        return true;
      }
    }
    return false;
  }

  private async loadState(): Promise<void> {
    if (!this.stateFile) return;
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, "utf8")) as {
        version?: unknown;
        assignments?: PersistedHostAssignment[];
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.assignments)) return;
      for (const item of parsed.assignments) {
        if (
          typeof item.hostId === "string" &&
          typeof item.label === "string" &&
          typeof item.domain === "string" &&
          typeof item.hostname === "string"
        ) {
          this.assignments.set(item.hostId, item);
        }
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }

  private persistState(): Promise<void> {
    if (!this.stateFile) return Promise.resolve();
    const stateFile = this.stateFile;
    const data = JSON.stringify({ version: 1, assignments: [...this.assignments.values()] }, null, 2);
    const pending = this.persistence.then(async () => {
      const tmp = `${stateFile}.${process.pid}.tmp`;
      await mkdir(dirname(stateFile), { recursive: true });
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, stateFile);
    });
    this.persistence = pending.catch(() => {});
    return pending;
  }

  async ensureAssignment(hostId: string, customDomain?: string | null): Promise<PersistedHostAssignment> {
    const shouldClearCustom = customDomain === null || (typeof customDomain === "string" && customDomain.trim() === "");
    const normalizedCustom = !shouldClearCustom && typeof customDomain === "string"
      ? normalizeDomain(customDomain)
      : undefined;

    if (normalizedCustom !== undefined && !isValidCustomDomain(normalizedCustom)) {
      throw new Error("invalid_custom_domain");
    }
    if (normalizedCustom !== undefined && this.isManagedOrReservedDomain(normalizedCustom)) {
      throw new Error("custom_domain_reserved");
    }

    let existing = this.assignments.get(hostId);
    if (!existing || !this.domains.includes(existing.domain)) {
      const digest = createHash("sha256").update(hostId).digest();
      const shortHex = digest.subarray(0, 5).toString("hex");
      let label = `u-${shortHex}`;
      const counts = new Map<string, number>(this.domains.map((d) => [d, 0]));
      for (const a of this.assignments.values()) {
        if (counts.has(a.domain)) counts.set(a.domain, (counts.get(a.domain) ?? 0) + 1);
      }
      let chosenDomain = this.domains[0]!;
      let minCount = Infinity;
      for (const d of this.domains) {
        const c = counts.get(d) ?? 0;
        if (c < minCount) {
          minCount = c;
          chosenDomain = d;
        }
      }
      while ([...this.assignments.values()].some((a) => a.hostname === `${label}.${chosenDomain}`)) {
        label = `u-${randomBytes(5).toString("hex")}`;
      }
      existing = {
        hostId,
        label,
        domain: chosenDomain,
        hostname: `${label}.${chosenDomain}`,
        assignedAt: Date.now(),
      };
      this.assignments.set(hostId, existing);
    }

    if (shouldClearCustom && existing.customDomain !== undefined) {
      const { customDomain: _cleared, ...withoutCustom } = existing;
      void _cleared;
      existing = withoutCustom;
      this.assignments.set(hostId, existing);
    } else if (normalizedCustom !== undefined) {
      for (const [otherHostId, a] of this.assignments) {
        if (otherHostId !== hostId && (a.customDomain === normalizedCustom || a.hostname === normalizedCustom)) {
          throw new Error("custom_domain_in_use");
        }
      }
      existing = { ...existing, customDomain: normalizedCustom };
      this.assignments.set(hostId, existing);
    }

    await this.persistState();
    return existing;
  }

  async registerTunnel(hostId: string, socket: WebSocket, customDomain?: string | null): Promise<{
    tunnel: ActiveMcpTunnel;
    hostname: string;
    endpointUrl: string;
    acmeDirectoryUrl: string;
    supportsEab: boolean;
  }> {
    const assignment = await this.ensureAssignment(hostId, customDomain);
    const hostnames = new Set<string>([assignment.hostname]);
    if (assignment.customDomain) hostnames.add(assignment.customDomain);

    for (const name of hostnames) {
      const owner = this.tunnelsByHostname.get(name);
      if (owner && owner.hostId !== hostId) {
        throw new Error("hostname_in_use");
      }
    }

    const previous = this.tunnelsByHost.get(hostId);
    if (previous) {
      this.unregisterTunnel(hostId, previous.socket);
      previous.socket.close(4001, "replaced");
    }

    const tunnel: ActiveMcpTunnel = {
      hostId,
      socket,
      hostnames,
      streams: new Map(),
      nextStreamId: 0,
    };

    this.tunnelsByHost.set(hostId, tunnel);
    for (const name of hostnames) {
      this.tunnelsByHostname.set(name, tunnel);
    }

    const primaryHost = assignment.customDomain ?? assignment.hostname;
    const portSuffix = this.publicPort === 443 ? "" : `:${this.publicPort}`;
    return {
      tunnel,
      hostname: primaryHost,
      endpointUrl: `https://${primaryHost}${portSuffix}/mcp`,
      acmeDirectoryUrl: this.acmeDirectoryUrl,
      supportsEab: this.requestBindingFn !== undefined,
    };
  }

  disconnectHost(hostId: string, code = 4003, reason = "host_disabled"): void {
    const active = this.tunnelsByHost.get(hostId);
    if (!active) return;
    this.unregisterTunnel(hostId, active.socket);
    active.socket.close(code, reason);
  }

  unregisterTunnel(hostId: string, socket?: WebSocket): void {
    const active = this.tunnelsByHost.get(hostId);
    if (!active) return;
    if (socket && active.socket !== socket) return;
    this.tunnelsByHost.delete(hostId);
    for (const name of active.hostnames) {
      if (this.tunnelsByHostname.get(name) === active) {
        this.tunnelsByHostname.delete(name);
      }
    }
    this.sniRouter.closeTunnelStreams(active);
  }

  lookupTunnel(hostname: string): ActiveMcpTunnel | undefined {
    return this.tunnelsByHostname.get(hostname.toLowerCase());
  }

  get activeTunnelCount(): number {
    return this.tunnelsByHost.size;
  }

  get activeStreamCount(): number {
    return this.sniRouter.activeStreamCount;
  }

  handleBinaryFrame(hostId: string, socket: WebSocket, data: Buffer): void {
    const active = this.tunnelsByHost.get(hostId);
    if (!active || active.socket !== socket) return;
    this.sniRouter.handleTunnelBinary(active, data);
  }

  async requestBinding(): Promise<AcmeExternalBinding | null> {
    if (!this.requestBindingFn) return null;
    return this.requestBindingFn();
  }

  async close(): Promise<void> {
    for (const tunnel of this.tunnelsByHost.values()) {
      this.sniRouter.closeTunnelStreams(tunnel);
      tunnel.socket.close(1001, "relay shutdown");
    }
    this.tunnelsByHost.clear();
    this.tunnelsByHostname.clear();
    await this.persistence;
    await this.sniRouter.close();
  }
}
