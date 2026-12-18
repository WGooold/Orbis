import { z } from "zod";

/**
 * ADR-0116: Capability flag negotiated via `device.features` / `device.ready.hostFeatures`
 * so legacy `host.bot.v2` clients (`v0.1.34` `z.strictObject`) never receive unknown fields.
 */
export const HOST_FEATURE_BOT_CONNECTORS = "host.bot.connectors.v1" as const;

export const BOT_CONNECTOR_KINDS = [
  "feishu",
  "wecom",
  "dingtalk",
  "email",
  "slack",
  "webhook",
] as const;
export const BotConnectorKindSchema = z.enum(BOT_CONNECTOR_KINDS);
export type BotConnectorKind = z.infer<typeof BotConnectorKindSchema>;

export const BOT_EMAIL_PRESETS = [
  "qq",
  "163",
  "126",
  "tencent_exmail",
  "aliyun_qiye",
  "feishu_mail",
  "gmail",
  "outlook",
  "custom",
] as const;
export const BotEmailPresetSchema = z.enum(BOT_EMAIL_PRESETS);
export type BotEmailPreset = z.infer<typeof BotEmailPresetSchema>;

export const BotConnectorIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "connectorId must be alphanumeric with _ or -");
export type BotConnectorId = z.infer<typeof BotConnectorIdSchema>;

export const BotConnectorStatusSchema = z.enum([
  "disabled",
  "connecting",
  "connected",
  "idle",
  "error",
]);
export type BotConnectorStatus = z.infer<typeof BotConnectorStatusSchema>;

const NonBlankIdSchema = z
  .string()
  .min(1)
  .max(160)
  .refine((v) => v.trim().length > 0, "identifier must not be blank");

const RequestIdSchema = z.string().min(1).max(128);
const BotIdRefSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "botId must be alphanumeric with _ or -");

export const BotConnectorAccessPolicySchema = z.strictObject({
  /** Sender IDs recognized as the Bot Owner on this connector (privileged directives & approvals). */
  ownerIds: z.array(NonBlankIdSchema).max(32).optional(),
  /** Orca-style `Who can ask`: sender IDs allowed to request work (`"*"` allows any member in allowed chats). */
  whoCanAsk: z.array(NonBlankIdSchema).max(256).optional(),
  /** Optional group/channel allowlist; empty/omitted allows any chat where the bot is present and user is permitted. */
  allowedChatIds: z.array(NonBlankIdSchema).max(128).optional(),
  /** Decision mode enforced for non-owner or external event runs (defaults to `"manual"`). */
  nonOwnerDecisionMode: z.enum(["manual", "smart"]).optional(),
});
export type BotConnectorAccessPolicy = z.infer<typeof BotConnectorAccessPolicySchema>;

export const BotFeishuConnectorConfigSchema = z.strictObject({
  kind: z.literal("feishu"),
  domain: z.enum(["feishu", "lark"]).optional(),
  appId: z.string().min(1).max(128),
  botOpenId: z.string().max(128).optional(),
  apiBaseUrl: z.string().max(512).optional(),
  requireGroupMention: z.boolean().optional(),
});
export type BotFeishuConnectorConfig = z.infer<typeof BotFeishuConnectorConfigSchema>;

export const BotWeComConnectorConfigSchema = z.strictObject({
  kind: z.literal("wecom"),
  botId: z.string().min(1).max(128),
  wsUrl: z.string().max(512).optional(),
  welcomeText: z.string().max(1024).optional(),
  requireGroupMention: z.boolean().optional(),
});
export type BotWeComConnectorConfig = z.infer<typeof BotWeComConnectorConfigSchema>;

export const BotDingTalkConnectorConfigSchema = z.strictObject({
  kind: z.literal("dingtalk"),
  clientId: z.string().min(1).max(128),
  robotCode: z.string().max(128).optional(),
  apiBaseUrl: z.string().max(512).optional(),
  requireGroupMention: z.boolean().optional(),
});
export type BotDingTalkConnectorConfig = z.infer<typeof BotDingTalkConnectorConfigSchema>;

export const BotEmailConnectorConfigSchema = z.strictObject({
  kind: z.literal("email"),
  preset: BotEmailPresetSchema,
  address: z.string().min(3).max(256),
  username: z.string().min(1).max(256).optional(),
  displayName: z.string().max(128).optional(),
  imapHost: z.string().min(1).max(256).optional(),
  imapPort: z.number().int().min(1).max(65_535).optional(),
  imapTls: z.boolean().optional(),
  smtpHost: z.string().min(1).max(256).optional(),
  smtpPort: z.number().int().min(1).max(65_535).optional(),
  smtpTls: z.boolean().optional(),
  authMethod: z.enum(["password", "xoauth2"]).optional(),
  mailbox: z.string().min(1).max(128).optional(),
  draftsMailbox: z.string().min(1).max(128).optional(),
  pollIntervalMinutes: z.number().int().min(1).max(1440).optional(),
  useIdle: z.boolean().optional(),
  triggerOnUnread: z.boolean().optional(),
  /** Hard code-enforced gate: false (default) blocks `email_send_message` and allows only `email_create_draft`. */
  allowDirectSend: z.boolean().optional(),
  allowedSenders: z.array(z.string().min(1).max(256)).max(128).optional(),
});
export type BotEmailConnectorConfig = z.infer<typeof BotEmailConnectorConfigSchema>;

export const BotSlackConnectorConfigSchema = z.strictObject({
  kind: z.literal("slack"),
  botUserId: z.string().max(64).optional(),
  apiBaseUrl: z.string().max(512).optional(),
  requireChannelMention: z.boolean().optional(),
});
export type BotSlackConnectorConfig = z.infer<typeof BotSlackConnectorConfigSchema>;

export const BotWebhookConnectorConfigSchema = z.strictObject({
  kind: z.literal("webhook"),
  hookTokenId: z.string().min(1).max(128).optional(),
  signatureHeader: z.string().min(1).max(128).optional(),
  requireSignature: z.boolean().optional(),
  replayWindowSeconds: z.number().int().min(10).max(86_400).optional(),
  eventSummaryHint: z.string().max(512).optional(),
});
export type BotWebhookConnectorConfig = z.infer<typeof BotWebhookConnectorConfigSchema>;

export const BotConnectorPublicConfigSchema = z.discriminatedUnion("kind", [
  BotFeishuConnectorConfigSchema,
  BotWeComConnectorConfigSchema,
  BotDingTalkConnectorConfigSchema,
  BotEmailConnectorConfigSchema,
  BotSlackConnectorConfigSchema,
  BotWebhookConnectorConfigSchema,
]);
export type BotConnectorPublicConfig = z.infer<typeof BotConnectorPublicConfigSchema>;

/**
 * Write-only secret patch accepted by `host.bot.connector.upsert` and `host.bot.connector.test`.
 * Never stored in `orbis-bot.json` and never echoed in `HostBotSnapshot`.
 * `null` explicitly clears a key; `undefined` retains the existing stored secret.
 */
export const BotConnectorSecretPatchSchema = z.strictObject({
  appSecret: z.string().max(512).nullable().optional(),
  botSecret: z.string().max(512).nullable().optional(),
  clientSecret: z.string().max(512).nullable().optional(),
  password: z.string().max(512).nullable().optional(),
  oauthAccessToken: z.string().max(4096).nullable().optional(),
  appToken: z.string().max(512).nullable().optional(),
  botToken: z.string().max(512).nullable().optional(),
  signingSecret: z.string().max(512).nullable().optional(),
});
export type BotConnectorSecretPatch = z.infer<typeof BotConnectorSecretPatchSchema>;

export const BotConnectorSummarySchema = z.strictObject({
  id: BotConnectorIdSchema,
  kind: BotConnectorKindSchema,
  label: z.string().min(1).max(128),
  enabled: z.boolean(),
  status: BotConnectorStatusSchema,
  statusMessage: z.string().max(512).nullable().optional(),
  howToAsk: z.string().max(256).nullable().optional(),
  hasSecrets: z.boolean(),
  configuredSecretKeys: z.array(z.string().min(1).max(64)).max(8),
  config: BotConnectorPublicConfigSchema,
  access: BotConnectorAccessPolicySchema,
  lastConnectedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  lastEventAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotConnectorSummary = z.infer<typeof BotConnectorSummarySchema>;

export const BotConnectorTestResultSchema = z.strictObject({
  connectorId: BotConnectorIdSchema.optional(),
  kind: BotConnectorKindSchema,
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative().max(600_000),
  detail: z.string().max(512),
});
export type BotConnectorTestResult = z.infer<typeof BotConnectorTestResultSchema>;

export const HostBotConnectorUpsertSchema = z.strictObject({
  type: z.literal("host.bot.connector.upsert"),
  requestId: RequestIdSchema,
  botId: BotIdRefSchema.optional(),
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  connectorId: BotConnectorIdSchema.optional(),
  label: z.string().min(1).max(128).optional(),
  enabled: z.boolean().optional(),
  config: BotConnectorPublicConfigSchema,
  access: BotConnectorAccessPolicySchema.optional(),
  secrets: BotConnectorSecretPatchSchema.optional(),
  rotateSigningSecret: z.boolean().optional(),
});
export type HostBotConnectorUpsert = z.infer<typeof HostBotConnectorUpsertSchema>;

export const HostBotConnectorRemoveSchema = z.strictObject({
  type: z.literal("host.bot.connector.remove"),
  requestId: RequestIdSchema,
  botId: BotIdRefSchema.optional(),
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  connectorId: BotConnectorIdSchema,
});
export type HostBotConnectorRemove = z.infer<typeof HostBotConnectorRemoveSchema>;

export const HostBotConnectorTestSchema = z.strictObject({
  type: z.literal("host.bot.connector.test"),
  requestId: RequestIdSchema,
  botId: BotIdRefSchema.optional(),
  connectorId: BotConnectorIdSchema.optional(),
  config: BotConnectorPublicConfigSchema.optional(),
  secrets: BotConnectorSecretPatchSchema.optional(),
}).refine(
  (msg) => msg.connectorId !== undefined || msg.config !== undefined,
  "connectorId or config is required for host.bot.connector.test",
);
export type HostBotConnectorTest = z.infer<typeof HostBotConnectorTestSchema>;
