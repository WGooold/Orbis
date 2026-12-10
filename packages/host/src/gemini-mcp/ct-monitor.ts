import { computeSpkiSha256 } from "./x509-alpn.js";

export interface CtLogEntry {
  id: number;
  issuer_name?: string;
  common_name?: string;
  name_value?: string;
  not_before?: string;
  not_after?: string;
}

export interface CtAlertEvent {
  hostname: string;
  ctEntryId: number;
  observedSpkiSha256: string;
  issuerName?: string;
  detectedAt: number;
}

export interface CtMonitorOptions {
  hostname: string;
  /** All SPKI SHA-256 hashes owned by this local Host (includes current + prior keys for renewal overlap). */
  getKnownSpkiHashes: () => readonly string[];
  /** Called immediately when an unrecognized certificate is detected in public CT logs. */
  onCompromise: (alert: CtAlertEvent) => void;
  /** Polling interval in ms (default 6 hours). */
  intervalMs?: number;
  /** Base URL for CT log queries (default https://crt.sh). */
  crtShBaseUrl?: string;
  /** Injectable fetch for offline unit testing. */
  fetchFn?: typeof fetch;
}

const DEFAULT_CT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export class CertificateTransparencyMonitor {
  private readonly options: CtMonitorOptions;
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;
  private readonly verifiedIds = new Set<number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(options: CtMonitorOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.crtShBaseUrl ?? "https://crt.sh").replace(/\/$/, "");
  }

  start(): void {
    this.stopped = false;
    void this.checkOnce().catch(() => {});
    this.timer = setInterval(() => {
      void this.checkOnce().catch(() => {});
    }, this.options.intervalMs ?? DEFAULT_CT_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Queries public CT logs for active certificates matching `hostname` and
   * verifies that every active leaf certificate's SPKI matches this machine's local key.
   */
  async checkOnce(nowMs = Date.now()): Promise<CtAlertEvent | null> {
    if (this.stopped) return null;
    const queryUrl = `${this.baseUrl}/?q=${encodeURIComponent(this.options.hostname)}&output=json`;
    const resp = await this.fetchFn(queryUrl, { headers: { accept: "application/json" } });
    if (!resp.ok) return null;

    const entries = (await resp.json()) as CtLogEntry[];
    if (!Array.isArray(entries)) return null;

    const known = new Set(this.options.getKnownSpkiHashes().map((h) => h.toLowerCase()));
    const targetHost = this.options.hostname.toLowerCase();

    for (const entry of entries) {
      if (this.stopped) return null;
      if (typeof entry.id !== "number" || this.verifiedIds.has(entry.id)) continue;

      // Ignore already-expired historical certificates
      if (entry.not_after) {
        const expMs = Date.parse(entry.not_after);
        if (!Number.isNaN(expMs) && expMs < nowMs) {
          this.verifiedIds.add(entry.id);
          continue;
        }
      }

      // Check that the entry actually covers this exact hostname
      const names = (entry.name_value ?? entry.common_name ?? "")
        .split(/\r?\n/)
        .map((n) => n.trim().toLowerCase())
        .filter(Boolean);
      if (names.length > 0 && !names.includes(targetHost)) {
        this.verifiedIds.add(entry.id);
        continue;
      }

      const certResp = await this.fetchFn(`${this.baseUrl}/?d=${entry.id}`);
      if (!certResp.ok) continue;
      const pem = await certResp.text();
      if (!pem.includes("BEGIN CERTIFICATE")) continue;

      const spki = computeSpkiSha256(pem).toLowerCase();
      if (known.has(spki)) {
        this.verifiedIds.add(entry.id);
        continue;
      }

      const alert: CtAlertEvent = {
        hostname: this.options.hostname,
        ctEntryId: entry.id,
        observedSpkiSha256: spki,
        ...(entry.issuer_name ? { issuerName: entry.issuer_name } : {}),
        detectedAt: nowMs,
      };
      this.options.onCompromise(alert);
      return alert;
    }

    return null;
  }
}
