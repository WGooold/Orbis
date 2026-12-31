import { z } from "zod";
import { AgentKindSchema } from "./agent-kind.js";
import { SessionConfigurationCatalogSchema, SessionConfigurationValuesSchema } from "./session-configuration.js";
import { BotConnectorSummarySchema, BotConnectorTestResultSchema } from "./bot-connectors.js";
export * from "./bot-connectors.js";

/** ADR-0107: Pi Core in-process multi-bot fleet, Live Workbench, deterministic controls, source-stamped botRole & desk digest. */
export const HOST_FEATURE_BOT = "host.bot.v2" as const;
/** ADR-0118: Negotiated Bot scheduled tasks snapshot & control extension. */
export const HOST_FEATURE_BOT_SCHEDULES = "host.bot.schedules.v1" as const;
/** ADR-0119: Negotiated Bot dispatchable agent/model pool snapshot & configuration extension. */
export const HOST_FEATURE_BOT_DISPATCH_POOL = "host.bot.dispatch-pool.v1" as const;
/** Default primary bot identifier (seamless migration from single-bot installs). */
export const ORBIS_DEFAULT_BOT_ID = "default" as const;
export {
  ORBIS_DEFAULT_BOT_AVATAR_ID,
  ORBIS_BOT_AVATAR_IDS,
  ORBIS_BOT_AVATAR_CATALOG,
  resolveOrbisBotAvatarId,
  type OrbisBotAvatarId,
  type OrbisBotAvatarSpec,
} from "./bot-avatar-catalog.js";
export const BotAvatarIdSchema = z.string().min(1).max(32);
/** Fixed internal runtime identifier for the default Orbis Bot stream (also prefix for secondary bots). */
export const ORBIS_BOT_RUNTIME_ID = "orbis-bot" as const;

/**
 * Host-authoritative session ownership tag stamped at creation/discovery time (`host.bot.v2`).
 * Eliminates all client-side path/ID heuristic guesswork:
 * - `"user"` (or omitted): ordinary user coding session (visible in homepage cards & drawers; includes `"watched"` sessions).
 * - `"foreman"`: in-process Orbis Bot stream (`orbis-bot` / `orbis-bot:<id>`).
 * - `"worker"`: Bot-dispatched sub-agent worker session (`origin !== "watched"`).
 */
export const BotRuntimeRoleSchema = z.enum(["user", "foreman", "worker"]);
export type BotRuntimeRole = z.infer<typeof BotRuntimeRoleSchema>;

export const BotIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "botId must be alphanumeric with _ or -");
export type BotId = z.infer<typeof BotIdSchema>;

export function botRuntimeId(botId?: string | null): string {
  const normalized = typeof botId === "string" ? botId.trim() : "";
  if (!normalized || normalized === ORBIS_DEFAULT_BOT_ID) return ORBIS_BOT_RUNTIME_ID;
  return `${ORBIS_BOT_RUNTIME_ID}:${normalized}`;
}

export function parseBotIdFromRuntimeId(runtimeId?: string | null): string | null {
  if (!runtimeId) return null;
  if (runtimeId === ORBIS_BOT_RUNTIME_ID) return ORBIS_DEFAULT_BOT_ID;
  const prefix = `${ORBIS_BOT_RUNTIME_ID}:`;
  if (runtimeId.startsWith(prefix)) {
    const id = runtimeId.slice(prefix.length).trim();
    return id.length > 0 ? id : null;
  }
  return null;
}

export function isBotRuntimeId(runtimeId?: string | null): boolean {
  return parseBotIdFromRuntimeId(runtimeId) !== null;
}

export const BotDecisionModeSchema = z.enum(["manual", "smart", "full"]);
export type BotDecisionMode = z.infer<typeof BotDecisionModeSchema>;

export const BotRevisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type BotRevision = z.infer<typeof BotRevisionSchema>;

export const BotStatusSchema = z.enum(["idle", "running", "needs_you", "offline"]);
export type BotStatus = z.infer<typeof BotStatusSchema>;

export const BotDispatchItemStatusSchema = z.enum(["running", "needs_you", "completed", "failed"]);
export type BotDispatchItemStatus = z.infer<typeof BotDispatchItemStatusSchema>;

export const BotItemOriginSchema = z.enum(["dispatched", "watched"]);
export type BotItemOrigin = z.infer<typeof BotItemOriginSchema>;

export const BotItemOrchestratorSchema = z.enum(["bot", "gemini_mcp"]);
export type BotItemOrchestrator = z.infer<typeof BotItemOrchestratorSchema>;

export const BotThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type BotThinkingLevel = z.infer<typeof BotThinkingLevelSchema>;

export const BOT_ENGINE_KINDS = ["orbis", "claude", "codex", "agy", "pi"] as const;
export const BotEngineKindSchema = z.enum(BOT_ENGINE_KINDS);
export type BotEngineKind = z.infer<typeof BotEngineKindSchema>;

export const BotEngineOptionSchema = z.strictObject({
  kind: BotEngineKindSchema,
  label: z.string().min(1).max(64),
  ready: z.boolean(),
  reason: z.string().max(200).optional(),
});
export type BotEngineOption = z.infer<typeof BotEngineOptionSchema>;

const RequestIdSchema = z.string().min(1).max(128);
const NonEmptyIdSchema = z.string().min(1).max(128).refine((v) => v.trim().length > 0, "identifier must not be blank");

export const BotPendingActionKindSchema = z.enum(["worker_ask", "approval", "confirm", "select", "freeform"]);
export type BotPendingActionKind = z.infer<typeof BotPendingActionKindSchema>;

export const BotPendingActionOptionSchema = z.strictObject({
  id: NonEmptyIdSchema,
  label: z.string().min(1).max(160),
  description: z.string().max(256).optional(),
  tone: z.enum(["primary", "default", "danger"]).optional(),
});
export type BotPendingActionOption = z.infer<typeof BotPendingActionOptionSchema>;

export const BotPendingActionSchema = z.strictObject({
  requestId: RequestIdSchema,
  kind: BotPendingActionKindSchema,
  title: z.string().min(1).max(256),
  prompt: z.string().max(2048),
  commandPreview: z.string().max(1024).nullable().optional(),
  options: z.array(BotPendingActionOptionSchema).max(8),
  allowsFreeform: z.boolean().optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotPendingAction = z.infer<typeof BotPendingActionSchema>;

export const BotAsyncDecisionSelectionModeSchema = z.enum(["single", "multi"]);
export type BotAsyncDecisionSelectionMode = z.infer<typeof BotAsyncDecisionSelectionModeSchema>;

export const BotAsyncDecisionOptionSchema = z.strictObject({
  id: NonEmptyIdSchema,
  label: z.string().min(1).max(160),
  description: z.string().max(256).optional(),
  recommended: z.boolean().optional(),
  tone: z.enum(["primary", "default", "danger"]).optional(),
});
export type BotAsyncDecisionOption = z.infer<typeof BotAsyncDecisionOptionSchema>;

/**
 * BOT-DECISION-01: Non-blocking proactive decision card emitted by a Bot while working or
 * after a milestone so the user can choose asynchronously without stalling Bot execution.
 */
export const BotAsyncDecisionSchema = z.strictObject({
  decisionId: NonEmptyIdSchema,
  title: z.string().min(1).max(200),
  prompt: z.string().max(1024),
  options: z.array(BotAsyncDecisionOptionSchema).min(1).max(6),
  selectionMode: BotAsyncDecisionSelectionModeSchema.optional(),
  allowCustomInput: z.boolean().optional(),
  defaultHint: z.string().max(200).nullable().optional(),
  relatedItemId: z.string().min(1).max(128).nullable().optional(),
  replaceKey: z.string().min(1).max(128).nullable().optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});
export type BotAsyncDecision = z.infer<typeof BotAsyncDecisionSchema>;

export const BotDeskWorkspaceSchema = z.strictObject({
  repoPath: z.string().min(1).max(4096),
  name: z.string().min(1).max(128),
  branch: z.string().max(256).nullable(),
  dirtyCount: z.number().int().nonnegative().max(100_000).nullable(),
  lastActiveAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  agents: z.array(AgentKindSchema).max(128),
});
export type BotDeskWorkspace = z.infer<typeof BotDeskWorkspaceSchema>;

export const BotDeskSessionSchema = z.strictObject({
  runtimeId: NonEmptyIdSchema,
  sessionId: z.string().min(1).max(256).nullable(),
  agentKind: AgentKindSchema,
  title: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4096),
  status: z.enum(["running", "idle", "needs_you"]),
  watched: z.boolean(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotDeskSession = z.infer<typeof BotDeskSessionSchema>;

export const BotDeskDigestSchema = z.strictObject({
  generatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  gitReady: z.boolean(),
  externalSessions: z.array(BotDeskSessionSchema).max(64),
  recentWorkspaces: z.array(BotDeskWorkspaceSchema).max(32),
});
export type BotDeskDigest = z.infer<typeof BotDeskDigestSchema>;

export const BotSettledRecordSchema = z.strictObject({
  // A reviewed read-only result can unblock a planned successor, never prove a merge.
  finding: z.strictObject({ base: z.string().max(64), source: z.string().max(192) }).optional(),
  // Host-created only. A legacy settlement or worker summary is not a merge receipt.
  delivery: z.strictObject({
    target: z.literal("main"), base: z.string().max(64), head: z.string().max(64), commit: z.string().max(64),
    checks: z.string().max(256), review: z.string().max(256),
  }).optional(),
  id: NonEmptyIdSchema,
  origin: BotItemOriginSchema,
  title: z.string().min(1).max(256),
  summary: z.string().max(512),
  settledAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  worktreeCleaned: z.boolean().optional(),
});
export type BotSettledRecord = z.infer<typeof BotSettledRecordSchema>;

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
  origin: BotItemOriginSchema.optional(),
  orchestrator: BotItemOrchestratorSchema.optional(),
  pipelineGroupId: z.string().min(1).max(128).nullable().optional(),
  pipelineStageIndex: z.number().int().min(0).max(32).optional(),
  pipelineStageTotal: z.number().int().min(1).max(32).optional(),
  round: z.number().int().min(1).max(99).optional(),
  worktreeCleaned: z.boolean().optional(),
  activityLog: z.array(z.string().max(96)).max(12).optional(),
  activitySummary: z.string().max(256).nullable().optional(),
  changedFilesCount: z.number().int().nonnegative().max(100_000).optional(),
  diffAdditions: z.number().int().nonnegative().max(10_000_000).optional(),
  diffDeletions: z.number().int().nonnegative().max(10_000_000).optional(),
  pendingAction: BotPendingActionSchema.nullable().optional(),
  settledAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});
export type BotDispatchItem = z.infer<typeof BotDispatchItemSchema>;

export const BotCollabModeSchema = z.enum(["graph", "dag", "review_loop", "race"]);
export type BotCollabMode = z.infer<typeof BotCollabModeSchema>;

export const BotCollabRoleSchema = z.enum(["planner", "implementer", "reviewer", "integrator", "contestant"]);
export type BotCollabRole = z.infer<typeof BotCollabRoleSchema>;

export const BotCollabNodeStatusSchema = z.enum([
  "queued",
  "running",
  "needs_you",
  "completed",
  "failed",
  "skipped",
  "rejected",
]);
export type BotCollabNodeStatus = z.infer<typeof BotCollabNodeStatusSchema>;

export const BotCollabJoinModeSchema = z.enum(["all", "any", "pick_one"]);
export type BotCollabJoinMode = z.infer<typeof BotCollabJoinModeSchema>;

export const BotCollabVerdictSchema = z.enum(["approve", "request_changes"]);
export type BotCollabVerdict = z.infer<typeof BotCollabVerdictSchema>;

export const BotCollabEdgeKindSchema = z.enum(["depends_on", "review_feedback", "race_compete"]);
export type BotCollabEdgeKind = z.infer<typeof BotCollabEdgeKindSchema>;

export const BotCollabGroupStatusSchema = z.enum([
  "draft",
  "running",
  "needs_you",
  "completed",
  "failed",
  "cancelled",
]);
export type BotCollabGroupStatus = z.infer<typeof BotCollabGroupStatusSchema>;

export const BotCollabReworkTargetSchema = z.strictObject({
  nodeId: NonEmptyIdSchema,
  maxRounds: z.number().int().min(1).max(5),
});
export type BotCollabReworkTarget = z.infer<typeof BotCollabReworkTargetSchema>;

export const BotCollabArtifactSchema = z.strictObject({
  id: NonEmptyIdSchema,
  nodeId: NonEmptyIdSchema,
  kind: z.enum(["contract", "handoff", "review_feedback", "diff_summary", "test_result"]),
  summary: z.string().min(1).max(1024),
  files: z.array(z.string().min(1).max(512)).max(64).optional(),
  verdict: BotCollabVerdictSchema.nullable().optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotCollabArtifact = z.infer<typeof BotCollabArtifactSchema>;

export const BotCollabNodeSchema = z.strictObject({
  nodeId: NonEmptyIdSchema,
  itemId: z.string().min(1).max(128).nullable(),
  title: z.string().min(1).max(256),
  role: BotCollabRoleSchema,
  agentKind: AgentKindSchema,
  status: BotCollabNodeStatusSchema,
  layer: z.number().int().min(0).max(16),
  dependsOn: z.array(NonEmptyIdSchema).max(16),
  joinMode: BotCollabJoinModeSchema,
  branch: z.string().min(1).max(256).nullable(),
  cwd: z.string().min(1).max(4096).nullable(),
  round: z.number().int().min(1).max(99),
  activityLog: z.array(z.string().max(96)).max(12).optional(),
  activitySummary: z.string().max(256).nullable(),
  summary: z.string().max(1024).nullable(),
  diffAdditions: z.number().int().nonnegative().max(10_000_000).optional(),
  diffDeletions: z.number().int().nonnegative().max(10_000_000).optional(),
  verdict: BotCollabVerdictSchema.nullable().optional(),
  workspaceFrom: NonEmptyIdSchema.nullable().optional(),
  readOnly: z.boolean().optional(),
  reworkTarget: BotCollabReworkTargetSchema.nullable().optional(),
  selectedUpstreamId: NonEmptyIdSchema.nullable().optional(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotCollabNode = z.infer<typeof BotCollabNodeSchema>;

export const BotCollabEdgeSchema = z.strictObject({
  fromNodeId: NonEmptyIdSchema,
  toNodeId: NonEmptyIdSchema,
  kind: BotCollabEdgeKindSchema,
  label: z.string().max(128).nullable().optional(),
  active: z.boolean().optional(),
});
export type BotCollabEdge = z.infer<typeof BotCollabEdgeSchema>;

export const BotCollabGroupSchema = z.strictObject({
  groupId: NonEmptyIdSchema,
  title: z.string().min(1).max(256),
  mode: BotCollabModeSchema,
  status: BotCollabGroupStatusSchema,
  repoPath: z.string().min(1).max(4096),
  maxRounds: z.number().int().min(1).max(5),
  currentRound: z.number().int().min(1).max(99),
  winnerNodeId: z.string().min(1).max(128).nullable(),
  nodes: z.array(BotCollabNodeSchema).max(16),
  edges: z.array(BotCollabEdgeSchema).max(48),
  sharedArtifacts: z.array(BotCollabArtifactSchema).max(64),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotCollabGroup = z.infer<typeof BotCollabGroupSchema>;

export const BotModelOptionSchema = z.strictObject({
  id: z.string().min(1).max(160),
  provider: z.string().min(1).max(96),
  providerLabel: z.string().min(1).max(128),
  modelId: z.string().min(1).max(128),
  label: z.string().min(1).max(160),
});
export type BotModelOption = z.infer<typeof BotModelOptionSchema>;

export const BotTemplateSchema = z.strictObject({
  id: NonEmptyIdSchema,
  name: z.string().min(1).max(64),
  description: z.string().min(1).max(200),
  avatarColor: z.string().min(1).max(32),
  avatarId: BotAvatarIdSchema.optional(),
  defaultSoul: z.string().max(16_384),
  defaultThinkingLevel: BotThinkingLevelSchema.optional(),
  defaultAllowApprovalDelegation: z.boolean().optional(),
});
export type BotTemplate = z.infer<typeof BotTemplateSchema>;

export const BotSummarySchema = z.strictObject({
  decisionMode: BotDecisionModeSchema.optional(),
  id: BotIdSchema,
  name: z.string().min(1).max(128),
  specialty: z.string().max(200).nullable().optional(),
  avatarColor: z.string().max(32).nullable().optional(),
  avatarId: BotAvatarIdSchema.nullable().optional(),
  enabled: z.boolean(),
  status: BotStatusSchema,
  runtimeId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256).nullable().optional(),
  homeDir: z.string().min(1).max(4096).optional(),
  modelLabel: z.string().max(160).nullable().optional(),
  modelReady: z.boolean().optional(),
  engineKind: BotEngineKindSchema.optional(),
  thinkingLevel: BotThinkingLevelSchema.optional(),
  allowApprovalDelegation: z.boolean().optional(),
  runningCount: z.number().int().nonnegative().max(1024),
  needsYouCount: z.number().int().nonnegative().max(1024),
  asyncDecisionCount: z.number().int().nonnegative().max(64).optional(),
  connectorCount: z.number().int().nonnegative().max(32).optional(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  isDefault: z.boolean().optional(),
  projectDirs: z.array(z.string().min(1).max(4096)).max(16).optional(),
});
export type BotSummary = z.infer<typeof BotSummarySchema>;

export const BotMemoryTopicNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._\-\u4e00-\u9fff]{1,64}$/u, "invalid topic name")
  .refine(
    (v) => v !== "." && v !== ".." && v.toLowerCase() !== "archive" && v.toLowerCase() !== "journal",
    "reserved topic name",
  );

export const BotMemoryTopicSchema = z.strictObject({
  topic: BotMemoryTopicNameSchema,
  content: z.string().max(65_536),
});
export type BotMemoryTopic = z.infer<typeof BotMemoryTopicSchema>;

export const BotMemoryTopicPatchSchema = z.strictObject({
  topic: BotMemoryTopicNameSchema,
  content: z.string().max(65_536).nullable(),
});
export type BotMemoryTopicPatch = z.infer<typeof BotMemoryTopicPatchSchema>;

export const BotDispatchDefaultWorkerSchema = z.strictObject({
  agentKind: AgentKindSchema,
  model: z.string().min(1).max(1024).nullable().optional(),
  thinking: z.string().min(1).max(64).nullable().optional(),
});
export type BotDispatchDefaultWorker = z.infer<typeof BotDispatchDefaultWorkerSchema>;

export const BotDispatchPoolModelItemSchema = z.strictObject({
  id: z.string().min(1).max(1024),
  label: z.string().min(1).max(512),
  family: z.string().min(1).max(64),
  thinkingLevels: z.array(z.string().min(1).max(64)).max(32).optional(),
});
export type BotDispatchPoolModelItem = z.infer<typeof BotDispatchPoolModelItemSchema>;

export const BotDispatchPoolConfigSchema = z.strictObject({
  enabledAgents: z.array(AgentKindSchema).max(128).nullable().optional(),
  allowedModels: z.record(z.string().min(1).max(64), z.array(z.string().min(1).max(1024)).max(256)).nullable().optional(),
  defaultWorker: BotDispatchDefaultWorkerSchema.nullable().optional(),
});
export type BotDispatchPoolConfig = z.infer<typeof BotDispatchPoolConfigSchema>;

export const BotDispatchPoolCatalogAgentSchema = z.strictObject({
  agentKind: AgentKindSchema,
  enabled: z.boolean(),
  nativeReadOnlySandbox: z.boolean(),
  livePermissionChange: z.boolean(),
  liveModelChange: z.boolean(),
  models: z.array(BotDispatchPoolModelItemSchema).max(256).optional(),
});
export type BotDispatchPoolCatalogAgent = z.infer<typeof BotDispatchPoolCatalogAgentSchema>;

export const BotDispatchPoolSnapshotSchema = z.strictObject({
  config: BotDispatchPoolConfigSchema,
  agents: z.array(BotDispatchPoolCatalogAgentSchema).max(128),
});
export type BotDispatchPoolSnapshot = z.infer<typeof BotDispatchPoolSnapshotSchema>;

export const BotScheduleTriggerKindSchema = z.enum(["recurring", "once"]);
export type BotScheduleTriggerKind = z.infer<typeof BotScheduleTriggerKindSchema>;

export const BotSchedulePresetSchema = z.enum(["hourly", "daily", "weekdays", "weekly", "once", "custom"]);
export type BotSchedulePreset = z.infer<typeof BotSchedulePresetSchema>;

export const BotScheduleActionKindSchema = z.enum(["foreman", "worker", "command"]);
export type BotScheduleActionKind = z.infer<typeof BotScheduleActionKindSchema>;

export const BotScheduleWorktreeModeSchema = z.enum(["isolated", "existing"]);
export type BotScheduleWorktreeMode = z.infer<typeof BotScheduleWorktreeModeSchema>;

export const BotScheduleRunTriggerSchema = z.enum(["scheduled", "manual"]);
export type BotScheduleRunTrigger = z.infer<typeof BotScheduleRunTriggerSchema>;

export const BotScheduleRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "skipped_precheck",
  "missed",
]);
export type BotScheduleRunStatus = z.infer<typeof BotScheduleRunStatusSchema>;

export const BotScheduleRunSchema = z.strictObject({
  runId: NonEmptyIdSchema,
  trigger: BotScheduleRunTriggerSchema,
  status: BotScheduleRunStatusSchema,
  scheduledFor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  finishedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  summary: z.string().max(512).nullable().optional(),
  itemId: z.string().min(1).max(128).nullable().optional(),
  sessionId: z.string().min(1).max(256).nullable().optional(),
  exitCode: z.number().int().min(-32768).max(65535).nullable().optional(),
});
export type BotScheduleRun = z.infer<typeof BotScheduleRunSchema>;

export const BotScheduleSchema = z.strictObject({
  id: NonEmptyIdSchema,
  name: z.string().min(1).max(128),
  enabled: z.boolean(),
  triggerKind: BotScheduleTriggerKindSchema,
  expression: z.string().max(512).nullable(),
  onceAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  timezone: z.string().min(1).max(64),
  preset: BotSchedulePresetSchema,
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  deleteAfterRun: z.boolean().optional(),
  actionKind: BotScheduleActionKindSchema,
  prompt: z.string().max(8192).nullable().optional(),
  command: z.string().max(4096).nullable().optional(),
  cwd: z.string().max(4096).nullable().optional(),
  agentKind: AgentKindSchema.nullable().optional(),
  model: z.string().max(160).nullable().optional(),
  thinking: z.string().max(32).nullable().optional(),
  worktreeMode: BotScheduleWorktreeModeSchema.optional(),
  readOnly: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(5).max(3600).optional(),
  notifyOnFailure: z.boolean().optional(),
  precheckCommand: z.string().max(2048).nullable().optional(),
  precheckCwd: z.string().max(4096).nullable().optional(),
  precheckTimeoutSeconds: z.number().int().min(5).max(300).optional(),
  missedRunGraceMinutes: z.number().int().min(5).max(1440).optional(),
  nextRunAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  lastRunAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  lastRunStatus: BotScheduleRunStatusSchema.nullable().optional(),
  consecutiveFailures: z.number().int().nonnegative().max(1000).optional(),
  autoDisabledReason: z.string().max(256).nullable().optional(),
  recentRuns: z.array(BotScheduleRunSchema).max(10).optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BotSchedule = z.infer<typeof BotScheduleSchema>;

export const BotScheduleUpsertInputSchema = z.strictObject({
  id: NonEmptyIdSchema.optional(),
  name: z.string().min(1).max(128),
  enabled: z.boolean().optional(),
  triggerKind: BotScheduleTriggerKindSchema,
  expression: z.string().max(512).nullable().optional(),
  onceAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  timezone: z.string().min(1).max(64).optional(),
  preset: BotSchedulePresetSchema.optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  deleteAfterRun: z.boolean().optional(),
  actionKind: BotScheduleActionKindSchema,
  prompt: z.string().max(8192).nullable().optional(),
  command: z.string().max(4096).nullable().optional(),
  cwd: z.string().max(4096).nullable().optional(),
  agentKind: AgentKindSchema.nullable().optional(),
  model: z.string().max(160).nullable().optional(),
  thinking: z.string().max(32).nullable().optional(),
  worktreeMode: BotScheduleWorktreeModeSchema.optional(),
  readOnly: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(5).max(3600).optional(),
  notifyOnFailure: z.boolean().optional(),
  precheckCommand: z.string().max(2048).nullable().optional(),
  precheckCwd: z.string().max(4096).nullable().optional(),
  precheckTimeoutSeconds: z.number().int().min(5).max(300).optional(),
  missedRunGraceMinutes: z.number().int().min(5).max(1440).optional(),
});
export type BotScheduleUpsertInput = z.infer<typeof BotScheduleUpsertInputSchema>;

export const HostBotSnapshotSchema = z.strictObject({
  decisionMode: BotDecisionModeSchema.optional(),
  botId: BotIdSchema.optional(),
  specialty: z.string().max(200).nullable().optional(),
  avatarColor: z.string().max(32).nullable().optional(),
  avatarId: BotAvatarIdSchema.nullable().optional(),
  isDefault: z.boolean().optional(),
  revision: BotRevisionSchema,
  enabled: z.boolean(),
  allowApprovalDelegation: z.boolean().optional(),
  autoTidyUp: z.boolean().optional(),
  lookAroundEnabled: z.boolean().optional(),
  lookAroundIntervalMinutes: z.number().int().min(30).max(1440).optional(),
  lastTidyUpAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  lastLookAroundAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  name: z.string().min(1).max(128),
  availableAgents: z.array(AgentKindSchema).max(128),
  homeDir: z.string().min(1).max(4096),
  worktreeRoot: z.string().max(4096).nullable(),
  sessionId: z.string().min(1).max(256).nullable(),
  runtimeId: z.string().min(1).max(128).nullable(),
  status: BotStatusSchema,
  soul: z.string().max(32_768),
  memory: z.string().max(65_536),
  memoryTopics: z.array(BotMemoryTopicSchema).max(100).optional(),
  runningCount: z.number().int().nonnegative().max(1024),
  needsYouCount: z.number().int().nonnegative().max(1024),
  items: z.array(BotDispatchItemSchema).max(64),
  managedRuntimeIds: z.array(z.string().min(1).max(128)).max(256).optional(),
  managedSessionIds: z.array(z.string().min(1).max(256)).max(256).optional(),
  modelId: z.string().min(1).max(160).nullable().optional(),
  modelLabel: z.string().max(160).nullable().optional(),
  modelReady: z.boolean().optional(),
  engineKind: BotEngineKindSchema.optional(),
  availableEngines: z.array(BotEngineOptionSchema).max(8).optional(),
  availableModels: z.array(BotModelOptionSchema).max(128).optional(),
  supportedThinkingLevels: z.array(BotThinkingLevelSchema).max(BotThinkingLevelSchema.options.length).optional(),
  /** Missing on older Hosts and when neither Codex source is launchable. */
  codexWorkerPermissionSettings: SessionConfigurationCatalogSchema.shape.permissions.optional(),
  /** ADR-0119: Bot-dispatchable agent & model pool (gated by HOST_FEATURE_BOT_DISPATCH_POOL on wire). */
  dispatchPool: BotDispatchPoolSnapshotSchema.optional(),
  thinkingLevel: BotThinkingLevelSchema.optional(),
  deskDigest: BotDeskDigestSchema.nullable().optional(),
  settledRecords: z.array(BotSettledRecordSchema).max(64).optional(),
  collabGroups: z.array(BotCollabGroupSchema).max(16).optional(),
  asyncDecisions: z.array(BotAsyncDecisionSchema).max(16).optional(),
  connectors: z.array(BotConnectorSummarySchema).max(32).optional(),
  schedules: z.array(BotScheduleSchema).max(64).optional(),
  bots: z.array(BotSummarySchema).max(32).optional(),
  templates: z.array(BotTemplateSchema).max(16).optional(),
  projectDirs: z.array(z.string().min(1).max(4096)).max(16).optional(),
  knownDirectories: z.array(z.string().min(1).max(4096)).max(64).optional(),
});
export type HostBotSnapshot = z.infer<typeof HostBotSnapshotSchema>;

export const HostBotReadSchema = z.strictObject({
  type: z.literal("host.bot.read"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
});
export type HostBotRead = z.infer<typeof HostBotReadSchema>;

export const HostBotCreateSchema = z.strictObject({
  type: z.literal("host.bot.create"),
  requestId: RequestIdSchema,
  name: z.string().max(128).optional(),
  templateId: NonEmptyIdSchema.optional(),
  soul: z.string().max(32_768).optional(),
  avatarColor: z.string().max(32).nullable().optional(),
  avatarId: BotAvatarIdSchema.nullable().optional(),
  modelId: z.string().min(1).max(160).nullable().optional(),
  engineKind: BotEngineKindSchema.optional(),
  thinkingLevel: BotThinkingLevelSchema.optional(),
  allowApprovalDelegation: z.boolean().optional(),
  projectDirs: z.array(z.string().min(1).max(4096)).max(16).optional(),
});
export type HostBotCreate = z.infer<typeof HostBotCreateSchema>;

export const HostBotDeleteSchema = z.strictObject({
  type: z.literal("host.bot.delete"),
  requestId: RequestIdSchema,
  botId: BotIdSchema,
});
export type HostBotDelete = z.infer<typeof HostBotDeleteSchema>;

export const HostBotOpenSchema = z.strictObject({
  type: z.literal("host.bot.open"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  prompt: z.string().max(16_384).optional(),
});
export type HostBotOpen = z.infer<typeof HostBotOpenSchema>;

/** Omission retains the Bot preset. An absent stored preset requests full access; {} explicitly follows native settings. Only the owner settings path accepts it. */
export const BotCodexPermissionsSchema = SessionConfigurationValuesSchema.shape.permissions.unwrap()
  .refine(values => Object.keys(values).length <= 4 && Object.keys(values).every(id =>
    ["sandbox", "network", "approvals", "approval-reviewer"].includes(id)), "Unknown Codex worker permission");

export const HostBotConfigureSchema = z.strictObject({
  decisionMode: BotDecisionModeSchema.optional(),
  type: z.literal("host.bot.configure"),
  codexWorkerPermissions: BotCodexPermissionsSchema.optional(),
  dispatchPool: BotDispatchPoolConfigSchema.nullable().optional(),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  expectedRevision: BotRevisionSchema,
  enabled: z.boolean().optional(),
  allowApprovalDelegation: z.boolean().optional(),
  autoTidyUp: z.boolean().optional(),
  lookAroundEnabled: z.boolean().optional(),
  lookAroundIntervalMinutes: z.number().int().min(30).max(1440).optional(),
  name: z.string().min(1).max(128).optional(),
  avatarColor: z.string().max(32).nullable().optional(),
  avatarId: BotAvatarIdSchema.nullable().optional(),
  worktreeRoot: z.string().max(4096).nullable().optional(),
  soul: z.string().max(32_768).optional(),
  memory: z.string().max(65_536).optional(),
  memoryTopics: z.array(BotMemoryTopicPatchSchema).max(32).optional(),
  modelId: z.string().min(1).max(160).nullable().optional(),
  engineKind: BotEngineKindSchema.optional(),
  thinkingLevel: BotThinkingLevelSchema.optional(),
  projectDirs: z.array(z.string().min(1).max(4096)).max(16).optional(),
});
export type HostBotConfigure = z.infer<typeof HostBotConfigureSchema>;

export const HostBotItemDismissSchema = z.strictObject({
  type: z.literal("host.bot.item.dismiss"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  itemId: NonEmptyIdSchema.optional(),
  clearCompleted: z.boolean().optional(),
});
export type HostBotItemDismiss = z.infer<typeof HostBotItemDismissSchema>;

export const HostBotResetSchema = z.strictObject({
  type: z.literal("host.bot.reset"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
});
export type HostBotReset = z.infer<typeof HostBotResetSchema>;

export const HostBotWatchSchema = z.strictObject({
  type: z.literal("host.bot.watch"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  runtimeId: NonEmptyIdSchema,
  watch: z.boolean(),
});
export type HostBotWatch = z.infer<typeof HostBotWatchSchema>;

export const HostBotRespondDecisionSchema = z.enum(["approve_once", "approve_session", "reject", "select"]);
export type HostBotRespondDecision = z.infer<typeof HostBotRespondDecisionSchema>;

export const HostBotRespondSchema = z.strictObject({
  type: z.literal("host.bot.respond"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  itemId: NonEmptyIdSchema,
  actionRequestId: RequestIdSchema,
  decision: HostBotRespondDecisionSchema,
  optionId: NonEmptyIdSchema.optional(),
  note: z.string().max(1024).optional(),
});
export type HostBotRespond = z.infer<typeof HostBotRespondSchema>;

export const HostBotDecisionRespondActionSchema = z.enum(["select", "custom", "dismiss"]);
export type HostBotDecisionRespondAction = z.infer<typeof HostBotDecisionRespondActionSchema>;

export const HostBotDecisionRespondSchema = z.strictObject({
  type: z.literal("host.bot.decision.respond"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  decisionId: NonEmptyIdSchema,
  action: HostBotDecisionRespondActionSchema,
  optionIds: z.array(NonEmptyIdSchema).min(1).max(6).optional(),
  note: z.string().max(2048).optional(),
}).refine((msg) => {
  if (msg.action === "select") return Array.isArray(msg.optionIds) && msg.optionIds.length > 0;
  if (msg.action === "custom") return typeof msg.note === "string" && msg.note.trim().length > 0 && msg.optionIds === undefined;
  return msg.optionIds === undefined;
}, "invalid async decision response");
export type HostBotDecisionRespond = z.infer<typeof HostBotDecisionRespondSchema>;

export const BotWorkbenchCloseTargetSchema = z.strictObject({
  itemId: NonEmptyIdSchema,
  kind: z.enum(["dismiss", "unwatch", "stop", "settled"]),
  runtimeId: BotDispatchItemSchema.shape.runtimeId.optional(),
  sessionId: BotDispatchItemSchema.shape.sessionId.optional(),
});
export type BotWorkbenchCloseTarget = z.infer<typeof BotWorkbenchCloseTargetSchema>;

export const HostBotControlActionSchema = z.enum([
  "close_workbench_cards",
  "stop_worker",
  "cancel_queued",
  "settle_item",
  "cleanup_worktree",
  "revoke_memory",
  "refresh_desk",
  "refresh_dispatch_pool",
  "start_collab_group",
  "stop_collab_group",
  "retry_collab_node",
  "skip_collab_node",
  "approve_review_override",
  "select_race_winner",
  "cleanup_collab_group",
  "set_collab_node_agent",
  "attach_collab_reviewer",
  "upgrade_item_review",
  "upgrade_item_compare",
  "upsert_schedule",
  "toggle_schedule",
  "delete_schedule",
  "run_schedule_now",
]);
export type HostBotControlAction = z.infer<typeof HostBotControlActionSchema>;

export const HostBotControlSchema = z.strictObject({
  type: z.literal("host.bot.control"),
  requestId: RequestIdSchema,
  botId: BotIdSchema.optional(),
  action: HostBotControlActionSchema,
  targets: z.array(BotWorkbenchCloseTargetSchema).min(1).optional(),
  itemId: NonEmptyIdSchema.optional(),
  groupId: NonEmptyIdSchema.optional(),
  nodeId: NonEmptyIdSchema.optional(),
  agentKind: AgentKindSchema.optional(),
  memoryEntry: z.string().min(1).max(1024).optional(),
  force: z.boolean().optional(),
  scheduleId: NonEmptyIdSchema.optional(),
  enabled: z.boolean().optional(),
  schedule: BotScheduleUpsertInputSchema.optional(),
}).refine((control) => {
  if (control.action === "close_workbench_cards") {
    return (
      control.botId !== undefined &&
      control.targets !== undefined &&
      control.schedule === undefined &&
      control.scheduleId === undefined &&
      control.enabled === undefined
    );
  }
  if (control.targets !== undefined) return false;
  if (control.action === "upsert_schedule") {
    return control.schedule !== undefined && control.scheduleId === undefined && control.enabled === undefined;
  }
  if (control.action === "toggle_schedule") {
    return control.scheduleId !== undefined && control.enabled !== undefined && control.schedule === undefined;
  }
  if (control.action === "delete_schedule" || control.action === "run_schedule_now") {
    return control.scheduleId !== undefined && control.schedule === undefined && control.enabled === undefined;
  }
  return control.schedule === undefined && control.scheduleId === undefined && control.enabled === undefined;
}, "invalid host.bot.control payload");
export type HostBotControl = z.infer<typeof HostBotControlSchema>;

export const HostBotActivatedTargetSchema = z.strictObject({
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

export const HostBotResultStatusSchema = z.enum(["applied", "unchanged", "conflict", "error", "already_resolved"]);
export type HostBotResultStatus = z.infer<typeof HostBotResultStatusSchema>;

export const HostBotResultMessageSchema = z.strictObject({
  type: z.literal("host.bot.result"),
  requestId: RequestIdSchema,
  status: HostBotResultStatusSchema,
  message: z.string().max(512).optional(),
  activated: HostBotActivatedTargetSchema.optional(),
  connectorTest: BotConnectorTestResultSchema.optional(),
  generatedSigningSecret: z.string().min(1).max(256).optional(),
  snapshot: HostBotSnapshotSchema,
});
export type HostBotResultMessage = z.infer<typeof HostBotResultMessageSchema>;

export const HostBotUpdateSchema = z.discriminatedUnion("type", [
  HostBotSnapshotMessageSchema,
  HostBotResultMessageSchema,
]);
export type HostBotUpdate = z.infer<typeof HostBotUpdateSchema>;
