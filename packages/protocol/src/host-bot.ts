import { z } from "zod";
import { AgentKindSchema } from "./agent-kind.js";

/** ADR-0102 / ADR-0064: negotiated Host <-> paired-device resident Orbis Bot management. */
export const HOST_FEATURE_BOT = "host.bot.v1" as const;

export const BotRevisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type BotRevision = z.infer<typeof BotRevisionSchema>;

export const BotSpawnModeSchema = z.enum(["auto", "tui", "headless"]);
export type BotSpawnMode = z.infer<typeof BotSpawnModeSchema>;

export const BotStatusSchema = z.enum(["idle", "running", "needs_you", "offline"]);
export type BotStatus = z.infer<typeof BotStatusSchema>;

export const BotDispatchItemStatusSchema = z.enum(["running", "needs_you", "completed", "failed"]);
export type BotDispatchItemStatus = z.infer<typeof BotDispatchItemStatusSchema>;

const RequestIdSchema = z.string().min(1).max(128);
const NonEmptyIdSchema = z.string().min(1).max(128).refine((v) => v.trim().length > 0, "identifier must not be blank");

export const BotDispatchItemSchema = z.strictObject({
  id: NonEmptyIdSchema,
  title: z.string().min(1).max(256),
  repoPath: z.string().min(1).max(4096),
  cwd: z.string().min(1).max(4096),
  branch: z.string().min(1).max(256).nullable(),
  agentKind: AgentKindSchema,
  sessionId: z.string().min(1).max(256).nullable(),
  runtimeId: z.string().min(1).max(128).nullable(),
  status: BotDispatchItemStatusSchema,
  summary: z.string().max(1024).nullable(),
  pendingPrompt: z.string().max(512).nullable(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotDispatchItem = z.infer<typeof BotDispatchItemSchema>;

export const HostBotSnapshotSchema = z.strictObject({
  revision: BotRevisionSchema,
  enabled: z.boolean(),
  allowApprovalDelegation: z.boolean().optional(),
  autoTidyUp: z.boolean().optional(),
  lookAroundEnabled: z.boolean().optional(),
  lookAroundIntervalMinutes: z.number().int().min(30).max(1440).optional(),
  lastTidyUpAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  lastLookAroundAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  name: z.string().min(1).max(128),
  agentKind: AgentKindSchema.nullable(),
  availableAgents: z.array(AgentKindSchema).max(16),
  spawnMode: BotSpawnModeSchema,
  homeDir: z.string().min(1).max(4096),
  worktreeRoot: z.string().max(4096).nullable(),
  sessionId: z.string().min(1).max(256).nullable(),
  runtimeId: z.string().min(1).max(128).nullable(),
  status: BotStatusSchema,
  soul: z.string().max(32_768),
  memory: z.string().max(65_536),
  runningCount: z.number().int().nonnegative().max(1024),
  needsYouCount: z.number().int().nonnegative().max(1024),
  items: z.array(BotDispatchItemSchema).max(64),
  managedRuntimeIds: z.array(z.string().min(1).max(128)).max(256).optional(),
  managedSessionIds: z.array(z.string().min(1).max(256)).max(256).optional(),
});
export type HostBotSnapshot = z.infer<typeof HostBotSnapshotSchema>;

export const HostBotReadSchema = z.strictObject({
  type: z.literal("host.bot.read"),
  requestId: RequestIdSchema,
});
export type HostBotRead = z.infer<typeof HostBotReadSchema>;

export const HostBotOpenSchema = z.strictObject({
  type: z.literal("host.bot.open"),
  requestId: RequestIdSchema,
  prompt: z.string().max(16_384).optional(),
  spawnMode: BotSpawnModeSchema.optional(),
});
export type HostBotOpen = z.infer<typeof HostBotOpenSchema>;

export const HostBotConfigureSchema = z.strictObject({
  type: z.literal("host.bot.configure"),
  requestId: RequestIdSchema,
  expectedRevision: BotRevisionSchema,
  enabled: z.boolean().optional(),
  allowApprovalDelegation: z.boolean().optional(),
  autoTidyUp: z.boolean().optional(),
  lookAroundEnabled: z.boolean().optional(),
  lookAroundIntervalMinutes: z.number().int().min(30).max(1440).optional(),
  name: z.string().min(1).max(128).optional(),
  agentKind: AgentKindSchema.optional(),
  spawnMode: BotSpawnModeSchema.optional(),
  worktreeRoot: z.string().max(4096).nullable().optional(),
  soul: z.string().max(32_768).optional(),
  memory: z.string().max(65_536).optional(),
});
export type HostBotConfigure = z.infer<typeof HostBotConfigureSchema>;

export const HostBotItemDismissSchema = z.strictObject({
  type: z.literal("host.bot.item.dismiss"),
  requestId: RequestIdSchema,
  itemId: NonEmptyIdSchema.optional(),
  clearCompleted: z.boolean().optional(),
});
export type HostBotItemDismiss = z.infer<typeof HostBotItemDismissSchema>;

export const HostBotResetSchema = z.strictObject({
  type: z.literal("host.bot.reset"),
  requestId: RequestIdSchema,
});
export type HostBotReset = z.infer<typeof HostBotResetSchema>;

export const HostBotActivatedTargetSchema = z.strictObject({
  agentKind: AgentKindSchema,
  sessionId: z.string().min(1).max(256).nullable(),
  runtimeId: z.string().min(1).max(128).nullable(),
});
export type HostBotActivatedTarget = z.infer<typeof HostBotActivatedTargetSchema>;

export const HostBotSnapshotMessageSchema = z.strictObject({
  type: z.literal("host.bot.snapshot"),
  requestId: RequestIdSchema.optional(),
  snapshot: HostBotSnapshotSchema,
});
export type HostBotSnapshotMessage = z.infer<typeof HostBotSnapshotMessageSchema>;

export const HostBotResultStatusSchema = z.enum(["applied", "unchanged", "conflict", "error"]);
export type HostBotResultStatus = z.infer<typeof HostBotResultStatusSchema>;

export const HostBotResultMessageSchema = z.strictObject({
  type: z.literal("host.bot.result"),
  requestId: RequestIdSchema,
  status: HostBotResultStatusSchema,
  message: z.string().max(512).optional(),
  activated: HostBotActivatedTargetSchema.optional(),
  snapshot: HostBotSnapshotSchema,
});
export type HostBotResultMessage = z.infer<typeof HostBotResultMessageSchema>;

export const HostBotUpdateSchema = z.discriminatedUnion("type", [
  HostBotSnapshotMessageSchema,
  HostBotResultMessageSchema,
]);
export type HostBotUpdate = z.infer<typeof HostBotUpdateSchema>;
