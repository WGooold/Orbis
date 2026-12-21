import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  BotConnectorId,
  BotWebhookConnectorConfig,
} from "@orbis/protocol";
import type {
  BotConnectorAdapter,
  BotConnectorAdapterCallbacks,
  BotConnectorHealthState,
  BotConnectorProbeResult,
  PersistedBotConnectorRecord,
  StoredConnectorSecrets,
} from "./types.js";

const DEFAULT_SIGNATURE_HEADER = "x-orbis-signature-256";
const GITHUB_SIGNATURE_HEADER = "x-hub-signature-256";
const TIMESTAMP_HEADER = "x-orbis-timestamp";
const DEFAULT_REPLAY_WINDOW_SECONDS = 300;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  targetLower: string,
): string | undefined {
  const direct = headers[targetLower];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct.trim();
  }
  if (Array.isArray(direct) && typeof direct[0] === "string" && direct[0].trim().length > 0) {
    return direct[0].trim();
  }

  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== targetLower) continue;
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
    if (Array.isArray(val) && typeof val[0] === "string" && val[0].trim().length > 0) {
      return val[0].trim();
    }
  }
  return undefined;
}

function extractHexSignature(rawSig: string): string | null {
  let candidate = rawSig.trim();
  if (candidate.toLowerCase().startsWith("sha256=")) {
    candidate = candidate.slice(7).trim();
  } else if (candidate.toLowerCase().startsWith("v1=")) {
    candidate = candidate.slice(3).trim();
  }
  if (!/^[0-9a-fA-F]{64}$/.test(candidate)) {
    return null;
  }
  return candidate.toLowerCase();
}

function computeWebhookHmac(
  secret: string,
  rawBody: Buffer,
  timestampHeader?: string,
): Buffer {
  const hmac = createHmac("sha256", secret);
  if (timestampHeader !== undefined) {
    hmac.update(timestampHeader, "utf8");
    hmac.update(".", "utf8");
  }
  hmac.update(rawBody);
  return hmac.digest();
}

export class WebhookConnectorAdapter implements BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind = "webhook" as const;

  readonly #record: PersistedBotConnectorRecord;
  readonly #webhookConfig: BotWebhookConnectorConfig;
  readonly #secrets: StoredConnectorSecrets;
  readonly #callbacks: BotConnectorAdapterCallbacks;

  #health: BotConnectorHealthState;

  constructor(
    record: PersistedBotConnectorRecord,
    secrets: StoredConnectorSecrets,
    callbacks: BotConnectorAdapterCallbacks,
  ) {
    if (record.config.kind !== "webhook") {
      throw new Error(
        `WebhookConnectorAdapter expected config.kind='webhook', got '${record.config.kind}'`,
      );
    }
    this.id = record.id;
    this.#record = record;
    this.#webhookConfig = record.config;
    this.#secrets = secrets;
    this.#callbacks = callbacks;
    this.#health = {
      status: record.enabled ? "idle" : "disabled",
      statusMessage: null,
      lastConnectedAt: null,
      lastEventAt: null,
    };
  }

  getHealth(): BotConnectorHealthState {
    return { ...this.#health };
  }

  #updateHealth(patch: Partial<BotConnectorHealthState>): void {
    this.#health = {
      ...this.#health,
      ...patch,
    };
    this.#callbacks.onHealthChange(this.getHealth());
  }

  async start(): Promise<void> {
    if (!this.#record.enabled) {
      this.#updateHealth({ status: "disabled", statusMessage: null });
      return;
    }
    if (this.#webhookConfig.requireSignature !== false && !this.#secrets.signingSecret?.trim()) {
      const msg = "Webhook signingSecret is required when requireSignature is enabled";
      this.#updateHealth({ status: "error", statusMessage: msg });
      throw new Error(msg);
    }
    this.#updateHealth({
      status: "connected",
      statusMessage: null,
      lastConnectedAt: Date.now(),
    });
  }

  async stop(): Promise<void> {
    this.#updateHealth({
      status: this.#record.enabled ? "idle" : "disabled",
      statusMessage: null,
    });
  }

  async probe(): Promise<BotConnectorProbeResult> {
    if (this.#webhookConfig.requireSignature !== false && !this.#secrets.signingSecret?.trim()) {
      return {
        ok: false,
        latencyMs: 0,
        detail: "Missing signingSecret while requireSignature is enabled",
      };
    }
    const headerName =
      this.#webhookConfig.signatureHeader?.trim() || DEFAULT_SIGNATURE_HEADER;
    return {
      ok: true,
      latencyMs: 0,
      detail:
        this.#webhookConfig.requireSignature === false
          ? "Webhook endpoint ready (unsigned mode)"
          : `Webhook endpoint ready (HMAC-SHA256 via ${headerName})`,
    };
  }

  async handleWebhookRequest(input: {
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
    receivedAt?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = input.receivedAt ?? Date.now();
    const requireSignature = this.#webhookConfig.requireSignature !== false;
    const timestampHeader = getHeader(input.headers, TIMESTAMP_HEADER);

    if (!requireSignature) {
      const expectedToken = this.#webhookConfig.hookTokenId?.trim();
      if (expectedToken) {
        const providedToken = getHeader(input.headers, "x-orbis-webhook-token") ?? "";
        const expectedBuf = Buffer.from(expectedToken, "utf8");
        const providedBuf = Buffer.from(providedToken, "utf8");
        if (
          expectedBuf.byteLength !== providedBuf.byteLength ||
          !timingSafeEqual(expectedBuf, providedBuf)
        ) {
          return {
            status: 401,
            body: { ok: false, error: "invalid_webhook_token" },
          };
        }
      }
    }

    if (requireSignature) {
      const signingSecret = this.#secrets.signingSecret?.trim();
      if (!signingSecret) {
        return {
          status: 401,
          body: { ok: false, error: "invalid_webhook_signature" },
        };
      }

      if (timestampHeader !== undefined) {
        if (!/^\d+$/.test(timestampHeader)) {
          return {
            status: 401,
            body: { ok: false, error: "invalid_webhook_signature" },
          };
        }
        const parsedTs = Number.parseInt(timestampHeader, 10);
        if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
          return {
            status: 401,
            body: { ok: false, error: "invalid_webhook_signature" },
          };
        }
        const timestampMs = parsedTs < 1_000_000_000_000 ? parsedTs * 1_000 : parsedTs;
        const replayWindowMs =
          (this.#webhookConfig.replayWindowSeconds ?? DEFAULT_REPLAY_WINDOW_SECONDS) *
          1_000;
        if (Math.abs(now - timestampMs) > replayWindowMs) {
          return {
            status: 401,
            body: { ok: false, error: "webhook_timestamp_expired" },
          };
        }
      }

      const configuredHeader = (
        this.#webhookConfig.signatureHeader?.trim() || DEFAULT_SIGNATURE_HEADER
      ).toLowerCase();

      const configuredSig = getHeader(input.headers, configuredHeader);
      const githubSig =
        configuredHeader === DEFAULT_SIGNATURE_HEADER
          ? getHeader(input.headers, GITHUB_SIGNATURE_HEADER)
          : undefined;

      const rawSig = configuredSig ?? githubSig;
      const usedGithubFallback = configuredSig === undefined && githubSig !== undefined;

      if (!rawSig) {
        return {
          status: 401,
          body: { ok: false, error: "invalid_webhook_signature" },
        };
      }

      const hexSig = extractHexSignature(rawSig);
      if (!hexSig) {
        return {
          status: 401,
          body: { ok: false, error: "invalid_webhook_signature" },
        };
      }

      const providedDigest = Buffer.from(hexSig, "hex");
      const expectedDigest = computeWebhookHmac(
        signingSecret,
        input.rawBody,
        usedGithubFallback ? undefined : timestampHeader,
      );

      if (
        providedDigest.byteLength !== expectedDigest.byteLength ||
        !timingSafeEqual(expectedDigest, providedDigest)
      ) {
        return {
          status: 401,
          body: { ok: false, error: "invalid_webhook_signature" },
        };
      }
    }

    const rawText = input.rawBody.toString("utf8");
    let payload: Record<string, unknown>;
    if (rawText.trim().length === 0) {
      payload = {};
    } else {
      try {
        const parsed: unknown = JSON.parse(rawText);
        payload = isPlainObject(parsed) ? parsed : { data: parsed };
      } catch {
        payload = { text: rawText };
      }
    }

    const githubEvent = getHeader(input.headers, "x-github-event");
    const eventType = githubEvent ?? "webhook.received";

    const deliveryHeader =
      getHeader(input.headers, "x-github-delivery") ??
      getHeader(input.headers, "x-orbis-delivery");
    const fallbackDigest = createHash("sha256")
      .update(timestampHeader ?? "", "utf8")
      .update(".", "utf8")
      .update(input.rawBody)
      .digest("hex")
      .slice(0, 32);
    const eventId = deliveryHeader
      ? `webhook:${this.id}:${deliveryHeader}`
      : `webhook:${this.id}:sha256:${fallbackDigest}`;

    const hint = this.#webhookConfig.eventSummaryHint?.trim();
    const actionPart =
      typeof payload["action"] === "string" ? ` (${payload["action"]})` : "";
    const summary = hint
      ? `${hint}: ${eventType}${actionPart}`
      : `收到 Webhook 事件：${eventType}${actionPart}`;

    this.#updateHealth({ lastEventAt: now });
    await this.#callbacks.onInboundEvent({
      connectorId: this.id,
      kind: "webhook",
      eventId,
      eventType,
      summary,
      payload,
      timestamp: now,
    });

    return {
      status: 202,
      body: {
        ok: true,
        eventId,
      },
    };
  }
}
