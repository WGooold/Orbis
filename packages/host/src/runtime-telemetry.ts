import { randomUUID } from "node:crypto";
import { relayHttpBase } from "./config.js";

export interface RuntimeDeviceTelemetryDelta {
  deviceId: string;
  occurredAt: number;
  stageSessions: number;
  stageConnectedMs: number;
  p2pSessionSuccesses: number;
  p2pDesktopSuccesses: number;
}

export interface RuntimeTelemetryPayload {
  hostId: string;
  reportId: string;
  devices: RuntimeDeviceTelemetryDelta[];
}

export interface RuntimeTelemetryReporterOptions {
  hostId: string;
  relayUrl?: string;
  credential?: string;
  now?: () => number;
  coalesceMs?: number;
  checkpointMs?: number;
  retryMs?: number;
  send?: (payload: RuntimeTelemetryPayload, signal: AbortSignal) => Promise<number>;
}

const BUCKET_MS = 60_000;
const MAX_PENDING_BUCKETS = 512;
const MAX_BATCH_DEVICES = 64;
const MAX_COUNTER = 100_000;
const MAX_STAGE_MS = 7 * 86_400_000;
const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/u;

/**
 * Coalesces per-device, UTC-hour-bucketed Native Mode (Stage) session/duration deltas and
 * P2P hole-punching success counts on the Host, reporting idempotent (`reportId`) batches to
 * Relay via `POST /v1/runtime/telemetry` without touching E2EE WebSocket framing.
 */
export class RuntimeTelemetryReporter {
  readonly #hostId: string;
  readonly #now: () => number;
  readonly #coalesceMs: number;
  readonly #checkpointMs: number;
  readonly #retryMs: number;
  readonly #send: (payload: RuntimeTelemetryPayload, signal: AbortSignal) => Promise<number>;
  readonly #pending = new Map<string, RuntimeDeviceTelemetryDelta>();
  #inflightBatch: RuntimeTelemetryPayload | undefined;
  #activeStage: { deviceId: string; sessionId: string; lastAt: number } | undefined;
  #connected = false;
  #unsupported = false;
  #closing = false;
  #closed = false;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #checkpointTimer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(options: RuntimeTelemetryReporterOptions) {
    this.#hostId = options.hostId;
    this.#now = options.now ?? Date.now;
    this.#coalesceMs = Math.max(0, options.coalesceMs ?? 250);
    this.#checkpointMs = Math.max(100, options.checkpointMs ?? 60_000);
    this.#retryMs = Math.max(100, options.retryMs ?? 10_000);
    const endpoint = options.relayUrl && options.credential
      ? `${relayHttpBase(options.relayUrl)}/v1/runtime/telemetry`
      : undefined;
    const credential = options.credential;
    this.#send = options.send ?? (async (payload, signal) => {
      if (!endpoint || !credential) return 404;
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      await response.arrayBuffer();
      return response.status;
    });
  }

  setConnected(connected: boolean): void {
    if (this.#closed || this.#closing || connected === this.#connected) return;
    this.#connected = connected;
    if (!connected) {
      this.#clearFlushTimer();
      return;
    }
    this.#unsupported = false;
    if (this.#inflightBatch !== undefined || this.#pending.size > 0) {
      this.#scheduleFlush(0);
    }
  }

  recordStageStart(deviceId: string, sessionId: string): void {
    if (this.#closed || this.#closing || this.#unsupported || !DEVICE_ID_RE.test(deviceId)) return;
    const at = Math.max(0, Math.floor(this.#now()));
    if (
      this.#activeStage?.deviceId === deviceId &&
      this.#activeStage.sessionId === sessionId
    ) {
      return;
    }
    this.#settleActiveStage(at, true);
    this.#activeStage = { deviceId, sessionId, lastAt: at };
    const entry = this.#ensureBucket(deviceId, Math.floor(at / BUCKET_MS) * BUCKET_MS, at);
    if (entry) {
      entry.occurredAt = Math.max(entry.occurredAt, at);
      entry.stageSessions = Math.min(MAX_COUNTER, entry.stageSessions + 1);
    }
    this.#ensureCheckpointTimer();
    this.#scheduleFlush(this.#coalesceMs);
  }

  recordStageEnd(deviceId: string, sessionId?: string): void {
    if (this.#closed || !this.#activeStage) return;
    if (this.#activeStage.deviceId !== deviceId) return;
    if (sessionId !== undefined && this.#activeStage.sessionId !== sessionId) return;
    this.#settleActiveStage(Math.max(0, Math.floor(this.#now())), true);
    this.#scheduleFlush(this.#coalesceMs);
  }

  recordP2pSuccess(deviceId: string, channel: "session" | "desktop"): void {
    if (this.#closed || this.#closing || this.#unsupported || !DEVICE_ID_RE.test(deviceId)) return;
    const at = Math.max(0, Math.floor(this.#now()));
    const entry = this.#ensureBucket(deviceId, Math.floor(at / BUCKET_MS) * BUCKET_MS, at);
    if (!entry) return;
    entry.occurredAt = Math.max(entry.occurredAt, at);
    if (channel === "session") {
      entry.p2pSessionSuccesses = Math.min(MAX_COUNTER, entry.p2pSessionSuccesses + 1);
    } else {
      entry.p2pDesktopSuccesses = Math.min(MAX_COUNTER, entry.p2pDesktopSuccesses + 1);
    }
    this.#scheduleFlush(this.#coalesceMs);
  }

  async flush(): Promise<void> {
    await this.#flushInternal(false);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closing = true;
    this.#clearFlushTimer();
    this.#clearCheckpointTimer();
    this.#settleActiveStage(Math.max(0, Math.floor(this.#now())), true);
    try {
      await this.#flushInternal(true);
    } finally {
      this.#closed = true;
      this.#connected = false;
      this.#inflightBatch = undefined;
      this.#pending.clear();
    }
  }

  async #flushInternal(allowDisconnected: boolean): Promise<void> {
    if (this.#closed) return;
    this.#clearFlushTimer();
    this.#settleActiveStage(Math.max(0, Math.floor(this.#now())), false);
    if (this.#inFlight) {
      await this.#inFlight;
    }
    if (
      this.#closed ||
      this.#unsupported ||
      (!this.#connected && !allowDisconnected) ||
      (this.#inflightBatch === undefined && this.#pending.size === 0)
    ) {
      return;
    }
    const run = this.#drainPending(allowDisconnected);
    this.#inFlight = run;
    try {
      await run;
    } finally {
      if (this.#inFlight === run) {
        this.#inFlight = undefined;
      }
    }
  }

  #ensureBucket(
    deviceId: string,
    bucketStartMs: number,
    occurredAt: number,
  ): RuntimeDeviceTelemetryDelta | undefined {
    const key = `${deviceId}\0${bucketStartMs}`;
    let existing = this.#pending.get(key);
    if (existing) return existing;
    if (this.#pending.size >= MAX_PENDING_BUCKETS) return undefined;
    existing = {
      deviceId,
      occurredAt,
      stageSessions: 0,
      stageConnectedMs: 0,
      p2pSessionSuccesses: 0,
      p2pDesktopSuccesses: 0,
    };
    this.#pending.set(key, existing);
    return existing;
  }

  #settleActiveStage(at: number, endSession: boolean): void {
    const active = this.#activeStage;
    if (!active) return;
    const rawElapsed = Math.max(0, Math.floor(at - active.lastAt));
    if (rawElapsed > 0) {
      // Cap any single checkpoint gap to 2x checkpointMs so laptop lid sleep / OS suspend
      // never attributes hours of frozen wall-clock time as active Native Mode usage.
      const maxSliceMs = this.#checkpointMs * 2;
      let cursor = rawElapsed > maxSliceMs ? at - maxSliceMs : active.lastAt;
      while (cursor < at) {
        const bucketStartMs = Math.floor(cursor / BUCKET_MS) * BUCKET_MS;
        const end = Math.min(at, bucketStartMs + BUCKET_MS);
        const sliceMs = end - cursor;
        if (sliceMs > 0) {
          const entry = this.#ensureBucket(active.deviceId, bucketStartMs, end);
          if (entry) {
            entry.occurredAt = Math.max(entry.occurredAt, end);
            entry.stageConnectedMs = Math.min(
              MAX_STAGE_MS,
              entry.stageConnectedMs + sliceMs,
            );
          }
        }
        cursor = end;
      }
    }
    if (endSession) {
      this.#activeStage = undefined;
      this.#clearCheckpointTimer();
    } else {
      active.lastAt = at;
    }
  }

  #ensureCheckpointTimer(): void {
    if (this.#checkpointTimer !== undefined || this.#closing || this.#closed) return;
    this.#checkpointTimer = setInterval(() => {
      if (!this.#activeStage) {
        this.#clearCheckpointTimer();
        return;
      }
      this.#settleActiveStage(Math.max(0, Math.floor(this.#now())), false);
      if (this.#inflightBatch !== undefined || this.#pending.size > 0) {
        this.#scheduleFlush(0);
      }
    }, this.#checkpointMs);
    this.#checkpointTimer.unref?.();
  }

  #clearCheckpointTimer(): void {
    if (this.#checkpointTimer !== undefined) {
      clearInterval(this.#checkpointTimer);
      this.#checkpointTimer = undefined;
    }
  }

  #clearFlushTimer(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
  }

  #scheduleFlush(delayMs: number): void {
    if (this.#closed || this.#closing || this.#unsupported || !this.#connected) return;
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      void this.flush();
    }, delayMs);
    this.#flushTimer.unref?.();
  }

  async #drainPending(allowDisconnected: boolean): Promise<void> {
    while (
      !this.#closed &&
      !this.#unsupported &&
      (this.#connected || allowDisconnected) &&
      (this.#inflightBatch !== undefined || this.#pending.size > 0)
    ) {
      if (!this.#inflightBatch) {
        const batch: RuntimeDeviceTelemetryDelta[] = [];
        for (const [key, item] of this.#pending) {
          this.#pending.delete(key);
          if (
            item.stageSessions === 0 &&
            item.stageConnectedMs === 0 &&
            item.p2pSessionSuccesses === 0 &&
            item.p2pDesktopSuccesses === 0
          ) {
            continue;
          }
          batch.push(item);
          if (batch.length >= MAX_BATCH_DEVICES) break;
        }
        if (batch.length === 0) break;
        this.#inflightBatch = {
          hostId: this.#hostId,
          reportId: randomUUID(),
          devices: batch,
        };
      }

      const timeoutMs = this.#closing ? 1_500 : 5_000;
      let status: number;
      try {
        status = await this.#send(
          this.#inflightBatch,
          AbortSignal.timeout(timeoutMs),
        );
      } catch {
        status = 0;
      }

      if (status >= 200 && status < 300) {
        this.#inflightBatch = undefined;
        continue;
      }
      if (status === 404 || status === 405 || status === 501) {
        this.#unsupported = true;
        this.#inflightBatch = undefined;
        this.#activeStage = undefined;
        this.#clearCheckpointTimer();
        this.#pending.clear();
        return;
      }
      if (status === 400 || status === 401 || status === 403) {
        this.#inflightBatch = undefined;
        return;
      }
      if (!this.#closing && !this.#closed) {
        this.#scheduleFlush(this.#retryMs);
      }
      return;
    }
  }
}
