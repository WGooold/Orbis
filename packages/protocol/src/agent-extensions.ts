import { z } from "zod";
import { AgentKindSchema } from "./agent-kind.js";

/** ADR-0101 / ADR-0064: negotiated Host <-> paired-device unified Skill & MCP management. */
export const AGENT_EXTENSIONS_FEATURE = "agent.extensions.v1" as const;

export const AgentExtensionTargetSchema = z.enum([
  "pi",
  "claude",
  "codex",
  "dsh",
  "opencode",
  "kimiCode",
  "hermes",
  "agy",
  "openclaw",
]);
export type AgentExtensionTarget = z.infer<typeof AgentExtensionTargetSchema>;

export const ManagedExtensionTargetSchema = z.enum([
  "pi",
  "claude",
  "codex",
  "dsh",
  "opencode",
  "kimiCode",
  "hermes",
  "agy",
]);
export type ManagedExtensionTarget = z.infer<typeof ManagedExtensionTargetSchema>;

export const SkillDeployModeSchema = z.enum(["auto", "symlink", "copy"]);
export type SkillDeployMode = z.infer<typeof SkillDeployModeSchema>;

export const McpTransportKindSchema = z.enum(["stdio", "http", "sse"]);
export type McpTransportKind = z.infer<typeof McpTransportKindSchema>;

export const AgentExtensionReloadEffectSchema = z.enum([
  "immediate",
  "next_session",
  "restart_required",
]);
export type AgentExtensionReloadEffect = z.infer<typeof AgentExtensionReloadEffectSchema>;

export const AgentExtensionSyncStateSchema = z.enum([
  "synced",
  "disabled",
  "drifted",
  "conflict",
  "unmanaged",
  "target_missing",
  "remote_skipped",
  "unsupported",
]);
export type AgentExtensionSyncState = z.infer<typeof AgentExtensionSyncStateSchema>;

export const AgentExtensionSourceSchema = z.enum(["manual", "native-import", "cc-switch"]);
export type AgentExtensionSource = z.infer<typeof AgentExtensionSourceSchema>;

/** Distinguishes user-imported / third-party extensions ("user") from Agent / Host built-ins ("builtin"). */
export const AgentExtensionOriginSchema = z.enum(["user", "builtin"]);
export type AgentExtensionOrigin = z.infer<typeof AgentExtensionOriginSchema>;

export const ExtensionRevisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ExtensionIdSchema = z.string().min(1).max(128).refine((value) => value.trim().length > 0, "identifier must not be blank");
const RequestIdSchema = z.string().min(1).max(128);

export const AgentExtensionTargetInfoSchema = z.strictObject({
  target: AgentExtensionTargetSchema,
  agentKinds: z.array(AgentKindSchema).min(1).max(2),
  installed: z.boolean(),
  remote: z.boolean(),
  supportsMcp: z.boolean(),
  supportsSkills: z.boolean(),
  supportsSseMcp: z.boolean(),
  mcpReloadEffect: AgentExtensionReloadEffectSchema,
  skillReloadEffect: AgentExtensionReloadEffectSchema,
});
export type AgentExtensionTargetInfo = z.infer<typeof AgentExtensionTargetInfoSchema>;

export const AgentExtensionTargetBindingSchema = z.strictObject({
  target: ManagedExtensionTargetSchema,
  enabled: z.boolean(),
  state: AgentExtensionSyncStateSchema,
  detail: z.string().max(512).optional(),
});
export type AgentExtensionTargetBinding = z.infer<typeof AgentExtensionTargetBindingSchema>;

export const AgentSkillSummarySchema = z.strictObject({
  id: ExtensionIdSchema,
  directory: ExtensionIdSchema,
  name: z.string().min(1).max(256),
  description: z.string().max(2_000).optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  source: AgentExtensionSourceSchema,
  origin: AgentExtensionOriginSchema.optional(),
  repoUrl: z.string().max(1_024).optional(),
  installedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  targets: z.array(AgentExtensionTargetBindingSchema).max(16),
});
export type AgentSkillSummary = z.infer<typeof AgentSkillSummarySchema>;

/**
 * Sanitized MCP summary safe for mobile E2EE projection.
 * Raw env values, HTTP header values, CLI arguments, and URL query credentials are never included.
 */
export const AgentMcpServerSummarySchema = z.strictObject({
  id: ExtensionIdSchema,
  name: z.string().min(1).max(256),
  transport: McpTransportKindSchema,
  endpointSummary: z.string().min(1).max(512),
  envKeys: z.array(z.string().min(1).max(128)).max(128),
  headerKeys: z.array(z.string().min(1).max(128)).max(128),
  description: z.string().max(2_000).optional(),
  homepage: z.string().max(1_024).optional(),
  docs: z.string().max(1_024).optional(),
  tags: z.array(z.string().min(1).max(64)).max(32),
  source: AgentExtensionSourceSchema,
  origin: AgentExtensionOriginSchema.optional(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  targets: z.array(AgentExtensionTargetBindingSchema).max(16),
});
export type AgentMcpServerSummary = z.infer<typeof AgentMcpServerSummarySchema>;

export const AgentUnmanagedExtensionItemSchema = z.strictObject({
  kind: z.enum(["skill", "mcp"]),
  target: AgentExtensionTargetSchema,
  id: ExtensionIdSchema,
  name: z.string().min(1).max(256),
  origin: AgentExtensionOriginSchema.optional(),
  transport: McpTransportKindSchema.optional(),
  description: z.string().max(1_024).optional(),
});
export type AgentUnmanagedExtensionItem = z.infer<typeof AgentUnmanagedExtensionItemSchema>;

export const AgentExtensionsSnapshotSchema = z.strictObject({
  revision: ExtensionRevisionSchema,
  skillDeployMode: SkillDeployModeSchema,
  targets: z.array(AgentExtensionTargetInfoSchema).max(16),
  skills: z.array(AgentSkillSummarySchema).max(500),
  mcpServers: z.array(AgentMcpServerSummarySchema).max(500),
  unmanaged: z.array(AgentUnmanagedExtensionItemSchema).max(500),
});
export type AgentExtensionsSnapshot = z.infer<typeof AgentExtensionsSnapshotSchema>;

export const AgentExtensionsReadSchema = z.strictObject({
  type: z.literal("agent.extensions.read"),
  requestId: RequestIdSchema,
});
export type AgentExtensionsRead = z.infer<typeof AgentExtensionsReadSchema>;

export const AgentExtensionsSkillToggleSchema = z.strictObject({
  type: z.literal("agent.extensions.skill.toggle"),
  requestId: RequestIdSchema,
  skillId: ExtensionIdSchema,
  target: ManagedExtensionTargetSchema,
  enabled: z.boolean(),
  expectedRevision: ExtensionRevisionSchema,
});
export type AgentExtensionsSkillToggle = z.infer<typeof AgentExtensionsSkillToggleSchema>;

export const AgentExtensionsMcpToggleSchema = z.strictObject({
  type: z.literal("agent.extensions.mcp.toggle"),
  requestId: RequestIdSchema,
  serverId: ExtensionIdSchema,
  target: ManagedExtensionTargetSchema,
  enabled: z.boolean(),
  expectedRevision: ExtensionRevisionSchema,
});
export type AgentExtensionsMcpToggle = z.infer<typeof AgentExtensionsMcpToggleSchema>;

export const AgentExtensionsResyncSchema = z.strictObject({
  type: z.literal("agent.extensions.resync"),
  requestId: RequestIdSchema,
  expectedRevision: ExtensionRevisionSchema,
  target: ManagedExtensionTargetSchema.optional(),
});
export type AgentExtensionsResync = z.infer<typeof AgentExtensionsResyncSchema>;

export const AgentExtensionsSnapshotMessageSchema = z.strictObject({
  type: z.literal("agent.extensions.snapshot"),
  requestId: RequestIdSchema.optional(),
  snapshot: AgentExtensionsSnapshotSchema,
});
export type AgentExtensionsSnapshotMessage = z.infer<typeof AgentExtensionsSnapshotMessageSchema>;

export const AgentExtensionsResultStatusSchema = z.enum(["applied", "unchanged", "conflict"]);
export type AgentExtensionsResultStatus = z.infer<typeof AgentExtensionsResultStatusSchema>;

export const AgentExtensionsResultMessageSchema = z.strictObject({
  type: z.literal("agent.extensions.result"),
  requestId: RequestIdSchema,
  status: AgentExtensionsResultStatusSchema,
  message: z.string().max(512).optional(),
  snapshot: AgentExtensionsSnapshotSchema,
});
export type AgentExtensionsResultMessage = z.infer<typeof AgentExtensionsResultMessageSchema>;

export const AgentExtensionsUpdateSchema = z.discriminatedUnion("type", [
  AgentExtensionsSnapshotMessageSchema,
  AgentExtensionsResultMessageSchema,
]);
export type AgentExtensionsUpdate = z.infer<typeof AgentExtensionsUpdateSchema>;
