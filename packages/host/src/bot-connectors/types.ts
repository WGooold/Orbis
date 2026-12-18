import type {
  BotConnectorAccessPolicy,
  BotConnectorId,
  BotConnectorKind,
  BotConnectorPublicConfig,
  BotConnectorStatus,
} from "@orbis/protocol";

export interface StoredConnectorSecrets {
  appSecret?: string;
  botSecret?: string;
  clientSecret?: string;
  password?: string;
  oauthAccessToken?: string;
  appToken?: string;
  botToken?: string;
  signingSecret?: string;
}

export interface PersistedBotConnectorRecord {
  id: BotConnectorId;
  kind: BotConnectorKind;
  label: string;
  enabled: boolean;
  config: BotConnectorPublicConfig;
  access: BotConnectorAccessPolicy;
  createdAt: number;
  updatedAt: number;
}

export interface BotConnectorHealthState {
  status: BotConnectorStatus;
  statusMessage?: string | null;
  lastConnectedAt?: number | null;
  lastEventAt?: number | null;
}

export interface BotConnectorInboundAttachment {
  filename: string;
  mimeType?: string;
  data: Buffer;
}

export interface BotConnectorReplyToken {
  connectorId: BotConnectorId;
  kind: BotConnectorKind;
  chatId: string;
  chatType: "direct" | "group";
  threadId?: string;
  replyToMessageId?: string;
  /** Platform-specific ephemeral reply token (e.g. WeCom `req_id`, DingTalk `sessionWebhook`, Slack `thread_ts`). */
  ephemeral?: Record<string, string>;
}

export interface BotConnectorInboundMessage {
  connectorId: BotConnectorId;
  kind: BotConnectorKind;
  messageId: string;
  chatId: string;
  chatType: "direct" | "group";
  threadId?: string;
  senderId: string;
  senderName?: string;
  text: string;
  mentionsBot: boolean;
  timestamp: number;
  attachments?: BotConnectorInboundAttachment[];
  replyToken: BotConnectorReplyToken;
}

export interface BotConnectorInboundEvent {
  connectorId: BotConnectorId;
  kind: BotConnectorKind;
  eventId: string;
  eventType: string;
  summary: string;
  payload: Record<string, unknown>;
  senderId?: string;
  senderName?: string;
  timestamp: number;
  replyToken?: BotConnectorReplyToken;
}

export interface BotConnectorCardActionEvent {
  connectorId: BotConnectorId;
  kind: BotConnectorKind;
  eventId: string;
  actionKey: string;
  taskId?: string;
  senderId: string;
  senderName?: string;
  values?: Record<string, unknown>;
  timestamp: number;
  replyToken?: BotConnectorReplyToken;
}

export interface BotConnectorOutboundAttachment {
  filePath?: string;
  filename: string;
  mimeType?: string;
  data?: Buffer;
}

export interface BotConnectorOutboundCardButton {
  id: string;
  label: string;
  tone?: "primary" | "default" | "danger";
}

export interface BotConnectorOutboundMessage {
  chatId: string;
  chatType?: "direct" | "group";
  threadId?: string;
  replyToMessageId?: string;
  text: string;
  markdown?: boolean;
  attachments?: BotConnectorOutboundAttachment[];
  card?: {
    taskId: string;
    title: string;
    body: string;
    buttons?: BotConnectorOutboundCardButton[];
  };
  replyToken?: BotConnectorReplyToken;
  /** Optional progressive stream update for platforms like WeCom (`msgtype: "stream"`). */
  stream?: {
    streamId: string;
    finish: boolean;
  };
}

export interface BotEmailMessageSummary {
  uid: number;
  messageId?: string;
  from: string;
  to: string[];
  subject: string;
  date?: string;
  seen: boolean;
  snippet?: string;
}

export interface BotEmailMessageDetail extends BotEmailMessageSummary {
  cc: string[];
  textBody: string;
  rawHeaders?: Record<string, string>;
}

export interface BotEmailDraftInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string[];
}

export interface BotEmailSendInput extends BotEmailDraftInput {
  replyTo?: string;
}

export interface BotConnectorAdapterCallbacks {
  onHealthChange(state: BotConnectorHealthState): void;
  onInboundMessage(msg: BotConnectorInboundMessage): Promise<void>;
  onInboundEvent(evt: BotConnectorInboundEvent): Promise<void>;
  onCardAction?(act: BotConnectorCardActionEvent): Promise<void>;
}

export interface BotConnectorProbeResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export interface BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind: BotConnectorKind;
  start(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  probe(signal?: AbortSignal): Promise<BotConnectorProbeResult>;
  getHealth(): BotConnectorHealthState;
  sendMessage?(msg: BotConnectorOutboundMessage, signal?: AbortSignal): Promise<{ messageId?: string }>;
  listEmails?(opts: { unreadOnly?: boolean; limit?: number; mailbox?: string }, signal?: AbortSignal): Promise<BotEmailMessageSummary[]>;
  readEmail?(opts: { uid: number; mailbox?: string }, signal?: AbortSignal): Promise<BotEmailMessageDetail | null>;
  createEmailDraft?(draft: BotEmailDraftInput, signal?: AbortSignal): Promise<{ mailbox: string; uid?: number }>;
  sendEmail?(mail: BotEmailSendInput, signal?: AbortSignal): Promise<{ messageId: string }>;
  pollOnce?(signal?: AbortSignal): Promise<number>;
  readFeishuDocument?(documentId: string, signal?: AbortSignal): Promise<{ title?: string; content: string }>;
  handleWebhookRequest?(input: {
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
    receivedAt?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }>;
}
