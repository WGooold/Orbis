import type {
  BotConnectorId,
  BotEmailConnectorConfig,
} from "@orbis/protocol";
import {
  EMAIL_PRESET_DEFAULTS,
  resolveEmailServerConfig,
  type ResolvedEmailServerConfig,
} from "./email-presets.js";
import {
  MinimalImapClient,
  MinimalSmtpClient,
  buildRfc5322MimeMessage,
  detectDraftsMailbox,
  extractEmailAddress,
  type ImapAuthInput,
  type SmtpAuthInput,
} from "./imap-smtp-client.js";
import {
  collectRedactableSecrets,
  redactConnectorSecrets,
} from "./secrets.js";
import type {
  BotConnectorAdapter,
  BotConnectorAdapterCallbacks,
  BotConnectorHealthState,
  BotConnectorProbeResult,
  BotEmailDraftInput,
  BotEmailMessageDetail,
  BotEmailMessageSummary,
  BotEmailSendInput,
  PersistedBotConnectorRecord,
  StoredConnectorSecrets,
} from "./types.js";

export const EMAIL_DIRECT_SEND_DISABLED_MESSAGE =
  "EMAIL_DIRECT_SEND_DISABLED: 当前邮箱连接器处于「仅允许创建草稿」安全保护模式（allowDirectSend=false），请改用 email_create_draft 创建草稿并交由用户在邮箱或决策卡确认。";

export interface EmailConnectorAdapterOptions {
  allowPlaintextForTest?: boolean;
  idleKeepaliveMs?: number;
  reconnectBaseDelayMs?: number;
}

function extractSenderDisplayName(fromHeader: string): string | undefined {
  const angleMatch = /^(.*?)<[^<>]+>$/.exec(fromHeader.trim());
  if (!angleMatch?.[1]) return undefined;
  const cleaned = angleMatch[1].trim().replace(/^["']|["']$/g, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function matchesAllowedSenders(
  fromHeader: string,
  allowedSenders: readonly string[] | undefined,
): boolean {
  if (!allowedSenders || allowedSenders.length === 0) {
    return true;
  }
  const senderEmail = extractEmailAddress(fromHeader).trim().toLowerCase();
  if (!senderEmail) return false;
  const atIdx = senderEmail.lastIndexOf("@");
  const senderDomain = atIdx >= 0 ? senderEmail.slice(atIdx + 1) : "";

  for (const rawRule of allowedSenders) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    if (rule.startsWith("*@")) {
      const domain = rule.slice(2);
      if (senderDomain === domain || senderDomain.endsWith(`.${domain}`)) {
        return true;
      }
    } else if (rule.startsWith("@")) {
      const domain = rule.slice(1);
      if (senderDomain === domain || senderDomain.endsWith(`.${domain}`)) {
        return true;
      }
    } else if (rule.includes("@")) {
      if (senderEmail === rule) {
        return true;
      }
    } else if (senderDomain === rule || senderDomain.endsWith(`.${rule}`)) {
      return true;
    }
  }
  return false;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class EmailConnectorAdapter implements BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind = "email" as const;

  readonly #record: PersistedBotConnectorRecord;
  readonly #emailConfig: BotEmailConnectorConfig;
  readonly #secrets: StoredConnectorSecrets;
  readonly #callbacks: BotConnectorAdapterCallbacks;
  readonly #options: EmailConnectorAdapterOptions;
  readonly #redactValues: string[];

  #health: BotConnectorHealthState;
  #baselineInitialized = false;
  #lastSeenUid = 0;
  #pollChain: Promise<number> = Promise.resolve(0);

  #runAbort: AbortController | null = null;
  #idleLoopPromise: Promise<void> | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #activeIdleClient: MinimalImapClient | null = null;

  constructor(
    record: PersistedBotConnectorRecord,
    secrets: StoredConnectorSecrets,
    callbacks: BotConnectorAdapterCallbacks,
    options?: EmailConnectorAdapterOptions,
  ) {
    if (record.config.kind !== "email") {
      throw new Error(
        `EmailConnectorAdapter expected config.kind='email', got '${record.config.kind}'`,
      );
    }
    this.id = record.id;
    this.#record = record;
    this.#emailConfig = record.config;
    this.#secrets = secrets;
    this.#callbacks = callbacks;
    this.#options = options ?? {};
    this.#redactValues = collectRedactableSecrets([secrets]);
    this.#health = {
      status: record.enabled ? "idle" : "disabled",
      statusMessage: null,
      lastConnectedAt: null,
      lastEventAt: null,
    };
  }

  get lastSeenUid(): number {
    return this.#lastSeenUid;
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

  #sanitizeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return redactConnectorSecrets(raw, this.#redactValues).slice(0, 512);
  }

  #resolveConfig(): ResolvedEmailServerConfig {
    return resolveEmailServerConfig(this.#emailConfig);
  }

  #resolveImapAuth(resolved: ResolvedEmailServerConfig): ImapAuthInput {
    if (resolved.authMethod === "xoauth2") {
      const token = this.#secrets.oauthAccessToken?.trim();
      if (!token) {
        throw new Error("Missing email oauthAccessToken for XOAUTH2 authentication");
      }
      return {
        method: "xoauth2",
        username: resolved.username,
        accessToken: token,
      };
    }
    const password = this.#secrets.password;
    if (!password) {
      throw new Error("Missing email password / authorization code");
    }
    return {
      method: "password",
      username: resolved.username,
      password,
    };
  }

  #resolveSmtpAuth(resolved: ResolvedEmailServerConfig): SmtpAuthInput {
    if (resolved.authMethod === "xoauth2") {
      const token = this.#secrets.oauthAccessToken?.trim();
      if (!token) {
        throw new Error("Missing email oauthAccessToken for XOAUTH2 authentication");
      }
      return {
        method: "xoauth2",
        username: resolved.username,
        accessToken: token,
      };
    }
    const password = this.#secrets.password;
    if (!password) {
      throw new Error("Missing email password / authorization code");
    }
    return {
      method: "password",
      username: resolved.username,
      password,
    };
  }

  async #openAuthenticatedImap(
    signal?: AbortSignal,
  ): Promise<{ client: MinimalImapClient; resolved: ResolvedEmailServerConfig }> {
    const resolved = this.#resolveConfig();
    const auth = this.#resolveImapAuth(resolved);
    const client = new MinimalImapClient({
      host: resolved.imapHost,
      port: resolved.imapPort,
      tls: resolved.imapTls,
      requiresImapId: resolved.requiresImapId,
    });
    try {
      await client.connect(signal);
      await client.authenticate(auth, signal);
      return { client, resolved };
    } catch (err) {
      client.close();
      throw err;
    }
  }

  async probe(signal?: AbortSignal): Promise<BotConnectorProbeResult> {
    const startedAt = Date.now();
    let client: MinimalImapClient | null = null;
    try {
      const opened = await this.#openAuthenticatedImap(signal);
      client = opened.client;
      const selected = await client.selectMailbox(opened.resolved.mailbox, signal);
      await client.logout();
      client = null;
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: true,
        latencyMs,
        detail: `IMAP OK (${opened.resolved.imapHost}:${opened.resolved.imapPort}, mailbox=${opened.resolved.mailbox}, exists=${selected.exists})`,
      };
    } catch (err) {
      client?.close();
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: false,
        latencyMs,
        detail: this.#sanitizeError(err),
      };
    }
  }

  async listEmails(
    opts: { unreadOnly?: boolean; limit?: number; mailbox?: string },
    signal?: AbortSignal,
  ): Promise<BotEmailMessageSummary[]> {
    const { client, resolved } = await this.#openAuthenticatedImap(signal);
    try {
      const mailbox = opts.mailbox?.trim() || resolved.mailbox;
      await client.selectMailbox(mailbox, signal);
      const criteria = opts.unreadOnly ? "UNSEEN" : "ALL";
      const allUids = await client.searchUids(criteria, signal);
      if (allUids.length === 0) {
        return [];
      }
      const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
      const targetUids = allUids.slice(-limit);
      const summaries = await client.fetchSummaries(targetUids, signal);
      return [...summaries].sort((a, b) => b.uid - a.uid);
    } finally {
      await client.logout();
    }
  }

  async readEmail(
    opts: { uid: number; mailbox?: string },
    signal?: AbortSignal,
  ): Promise<BotEmailMessageDetail | null> {
    const { client, resolved } = await this.#openAuthenticatedImap(signal);
    try {
      const mailbox = opts.mailbox?.trim() || resolved.mailbox;
      await client.selectMailbox(mailbox, signal);
      return await client.fetchFullMessage(opts.uid, signal);
    } finally {
      await client.logout();
    }
  }

  async createEmailDraft(
    draft: BotEmailDraftInput,
    signal?: AbortSignal,
  ): Promise<{ mailbox: string; uid?: number }> {
    const { client, resolved } = await this.#openAuthenticatedImap(signal);
    try {
      let targetMailbox: string;
      if (resolved.explicitDraftsMailbox) {
        targetMailbox = resolved.explicitDraftsMailbox;
      } else {
        const mailboxes = await client.listMailboxes(signal);
        const presetFallback =
          this.#emailConfig.preset !== "custom"
            ? EMAIL_PRESET_DEFAULTS[this.#emailConfig.preset].draftsMailbox
            : resolved.draftsMailbox;
        targetMailbox = detectDraftsMailbox(mailboxes, presetFallback);
      }

      const { rawMime } = buildRfc5322MimeMessage({
        fromAddress: resolved.address,
        ...(resolved.displayName !== undefined
          ? { fromDisplayName: resolved.displayName }
          : {}),
        to: draft.to,
        ...(draft.cc !== undefined ? { cc: draft.cc } : {}),
        ...(draft.bcc !== undefined
          ? { bcc: draft.bcc, includeBccHeader: true }
          : {}),
        subject: draft.subject,
        body: draft.body,
        ...(draft.inReplyTo !== undefined ? { inReplyTo: draft.inReplyTo } : {}),
        ...(draft.references !== undefined ? { references: draft.references } : {}),
      });

      return await client.appendDraft(targetMailbox, rawMime, signal);
    } finally {
      await client.logout();
    }
  }

  async sendEmail(
    mail: BotEmailSendInput,
    signal?: AbortSignal,
  ): Promise<{ messageId: string }> {
    // HARD CODE-LEVEL SAFETY GATE: Never open any SMTP socket when allowDirectSend !== true.
    if (this.#emailConfig.allowDirectSend !== true) {
      throw new Error(EMAIL_DIRECT_SEND_DISABLED_MESSAGE);
    }

    const resolved = this.#resolveConfig();
    const auth = this.#resolveSmtpAuth(resolved);

    const { messageId, rawMime } = buildRfc5322MimeMessage({
      fromAddress: resolved.address,
      ...(resolved.displayName !== undefined
        ? { fromDisplayName: resolved.displayName }
        : {}),
      to: mail.to,
      ...(mail.cc !== undefined ? { cc: mail.cc } : {}),
      ...(mail.replyTo !== undefined ? { replyTo: mail.replyTo } : {}),
      subject: mail.subject,
      body: mail.body,
      ...(mail.inReplyTo !== undefined ? { inReplyTo: mail.inReplyTo } : {}),
      ...(mail.references !== undefined ? { references: mail.references } : {}),
      includeBccHeader: false,
    });

    const allRecipients = [
      ...mail.to,
      ...(mail.cc ?? []),
      ...(mail.bcc ?? []),
    ];

    const smtp = new MinimalSmtpClient({
      host: resolved.smtpHost,
      port: resolved.smtpPort,
      tls: resolved.smtpTls,
      ...(this.#options.allowPlaintextForTest !== undefined
        ? { allowPlaintext: this.#options.allowPlaintextForTest }
        : {}),
    });

    try {
      await smtp.connect(signal);
      await smtp.authenticate(auth, signal);
      await smtp.sendMail(
        {
          from: resolved.address,
          recipients: allRecipients,
          rawMime,
        },
        signal,
      );
      await smtp.quit();
      return { messageId };
    } catch (err) {
      smtp.close();
      throw err;
    }
  }

  async #syncMailboxOnClient(
    client: MinimalImapClient,
    resolved: ResolvedEmailServerConfig,
    signal?: AbortSignal,
  ): Promise<number> {
    await client.selectMailbox(resolved.mailbox, signal);

    if (!this.#baselineInitialized) {
      const allUids = await client.searchUids("ALL", signal);
      const maxUid = allUids.length > 0 ? Math.max(...allUids) : 0;
      this.#lastSeenUid = maxUid;
      this.#baselineInitialized = true;
      return 0;
    }

    const unseenUids = await client.searchUids("UNSEEN", signal);
    const newUids = unseenUids
      .filter((uid) => uid > this.#lastSeenUid)
      .sort((a, b) => a - b);

    if (newUids.length === 0) {
      return 0;
    }

    let emitted = 0;
    // Fetch compact headers first so untrusted/disallowed senders never trigger full RFC822 + attachment downloads
    const hasSenderFilter =
      Array.isArray(this.#emailConfig.allowedSenders) &&
      this.#emailConfig.allowedSenders.length > 0;
    let candidateUids = newUids;
    if (hasSenderFilter) {
      const summaries = await client.fetchSummaries(newUids, signal);
      for (const u of newUids) {
        this.#lastSeenUid = Math.max(this.#lastSeenUid, u);
      }
      candidateUids = summaries
        .filter((s) => matchesAllowedSenders(s.from, this.#emailConfig.allowedSenders))
        .map((s) => s.uid)
        .sort((a, b) => a - b);
    }

    for (const uid of candidateUids) {
      const detail = await client.fetchFullMessage(uid, signal);
      this.#lastSeenUid = Math.max(this.#lastSeenUid, uid);
      if (!detail) continue;

      if (!matchesAllowedSenders(detail.from, this.#emailConfig.allowedSenders)) {
        continue;
      }

      const now = Date.now();
      const senderId = extractEmailAddress(detail.from) || detail.from;
      const senderName = extractSenderDisplayName(detail.from);
      const subjectLabel = detail.subject || "(无主题)";

      this.#updateHealth({ lastEventAt: now });
      await this.#callbacks.onInboundEvent({
        connectorId: this.id,
        kind: "email",
        eventId: `email:${this.id}:${resolved.mailbox}:${uid}`,
        eventType: "email.unread_received",
        summary: `新未读邮件：${subjectLabel}（来自 ${detail.from}）`,
        payload: {
          uid: detail.uid,
          ...(detail.messageId !== undefined ? { messageId: detail.messageId } : {}),
          from: detail.from,
          to: detail.to,
          subject: detail.subject,
          ...(detail.date !== undefined ? { date: detail.date } : {}),
          snippet: detail.snippet ?? "",
        },
        senderId,
        ...(senderName !== undefined ? { senderName } : {}),
        timestamp: now,
      });
      emitted += 1;
    }

    return emitted;
  }

  #enqueueSync(task: () => Promise<number>): Promise<number> {
    const next = this.#pollChain.then(task, task);
    this.#pollChain = next.then(
      () => 0,
      () => 0,
    );
    return next;
  }

  async pollOnce(signal?: AbortSignal): Promise<number> {
    return this.#enqueueSync(async () => {
      const { client, resolved } = await this.#openAuthenticatedImap(signal);
      try {
        return await this.#syncMailboxOnClient(client, resolved, signal);
      } finally {
        await client.logout();
      }
    });
  }

  async start(signal?: AbortSignal): Promise<void> {
    await this.stop();
    if (!this.#record.enabled) {
      this.#updateHealth({ status: "disabled", statusMessage: null });
      return;
    }

    const runAbort = new AbortController();
    this.#runAbort = runAbort;
    if (signal) {
      if (signal.aborted) {
        runAbort.abort();
        return;
      }
      signal.addEventListener("abort", () => runAbort.abort(), { once: true });
    }

    this.#updateHealth({ status: "connecting", statusMessage: null });

    const triggerOnUnread = this.#emailConfig.triggerOnUnread === true;
    const useIdle = this.#emailConfig.useIdle !== false;

    if (!triggerOnUnread) {
      try {
        await this.pollOnce(runAbort.signal);
        this.#updateHealth({
          status: "connected",
          statusMessage: null,
          lastConnectedAt: Date.now(),
        });
      } catch (err) {
        this.#updateHealth({
          status: "error",
          statusMessage: this.#sanitizeError(err),
        });
        throw err;
      }
      return;
    }

    // Periodic fallback poll timer regardless of IDLE mode
    const pollIntervalMs =
      Math.max(1, this.#emailConfig.pollIntervalMinutes ?? 5) * 60_000;

    if (!useIdle) {
      await this.pollOnce(runAbort.signal);
      this.#updateHealth({
        status: "connected",
        statusMessage: null,
        lastConnectedAt: Date.now(),
      });
      this.#pollTimer = setInterval(() => {
        if (runAbort.signal.aborted) return;
        void this.pollOnce(runAbort.signal).catch((err) => {
          if (!runAbort.signal.aborted) {
            this.#updateHealth({
              status: "error",
              statusMessage: this.#sanitizeError(err),
            });
          }
        });
      }, pollIntervalMs);
      this.#pollTimer.unref?.();
      return;
    }

    // IMAP IDLE mode: establish baseline & enter initial `+ idling` state before resolving start()
    let initialReadyResolved = false;
    let resolveInitialReady!: () => void;
    let rejectInitialReady!: (err: unknown) => void;
    const initialReadyPromise = new Promise<void>((resolve, reject) => {
      resolveInitialReady = resolve;
      rejectInitialReady = reject;
    });

    this.#pollTimer = setInterval(() => {
      if (runAbort.signal.aborted) return;
      void this.pollOnce(runAbort.signal).catch(() => undefined);
    }, pollIntervalMs);
    this.#pollTimer.unref?.();

    this.#idleLoopPromise = this.#runIdleLoop(
      runAbort.signal,
      () => {
        if (!initialReadyResolved) {
          initialReadyResolved = true;
          resolveInitialReady();
        }
      },
      (err) => {
        if (!initialReadyResolved) {
          initialReadyResolved = true;
          rejectInitialReady(err);
        }
      },
    );

    await initialReadyPromise;
  }

  async #runIdleLoop(
    signal: AbortSignal,
    onFirstIdleReady: () => void,
    onFirstConnectError: (err: unknown) => void,
  ): Promise<void> {
    let attempt = 0;
    let firstConnectAttempt = true;
    const baseDelayMs = this.#options.reconnectBaseDelayMs ?? 1_000;

    while (!signal.aborted) {
      let client: MinimalImapClient | null = null;
      try {
        const opened = await this.#openAuthenticatedImap(signal);
        client = opened.client;
        this.#activeIdleClient = client;

        await this.#enqueueSync(() =>
          this.#syncMailboxOnClient(client!, opened.resolved, signal),
        );

        attempt = 0;
        this.#updateHealth({
          status: "connected",
          statusMessage: null,
          lastConnectedAt: Date.now(),
        });

        while (!signal.aborted && client.isConnected) {
          let existsTriggered = false;
          await client.idle(
            () => {
              existsTriggered = true;
            },
            signal,
            {
              onReady: () => {
                if (firstConnectAttempt) {
                  firstConnectAttempt = false;
                  onFirstIdleReady();
                }
              },
              ...(this.#options.idleKeepaliveMs !== undefined
                ? { keepaliveMs: this.#options.idleKeepaliveMs }
                : {}),
            },
          );

          if (signal.aborted) break;
          if (existsTriggered && client.isConnected) {
            await this.#enqueueSync(() =>
              this.#syncMailboxOnClient(client!, opened.resolved, signal),
            );
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        const msg = this.#sanitizeError(err);
        this.#updateHealth({
          status: "error",
          statusMessage: msg,
        });
        if (firstConnectAttempt) {
          firstConnectAttempt = false;
          onFirstConnectError(err);
          break;
        }
        attempt += 1;
        const backoffMs = Math.min(baseDelayMs * 2 ** Math.min(attempt - 1, 5), 30_000);
        await sleepWithAbort(backoffMs, signal);
      } finally {
        if (this.#activeIdleClient === client) {
          this.#activeIdleClient = null;
        }
        if (client) {
          await client.logout().catch(() => client?.close());
        }
      }
    }
  }

  async stop(): Promise<void> {
    if (this.#pollTimer !== null) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
    if (this.#runAbort) {
      this.#runAbort.abort();
      this.#runAbort = null;
    }
    const loop = this.#idleLoopPromise;
    this.#idleLoopPromise = null;
    if (loop) {
      await loop.catch(() => undefined);
    }
    if (this.#activeIdleClient) {
      this.#activeIdleClient.close();
      this.#activeIdleClient = null;
    }
    this.#updateHealth({
      status: this.#record.enabled ? "idle" : "disabled",
      statusMessage: null,
    });
  }
}
