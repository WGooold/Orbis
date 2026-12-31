import { z } from "zod";
import { AgentKindSchema } from "./agent-kind.js";

/** ADR-0064 capability token advertising Host Resource Manager read/control support. */
export const HOST_FEATURE_RESOURCES = "host.resources.v1";

export const HostResourcePlatformSchema = z.enum(["darwin", "win32", "linux", "other"]);
export type HostResourcePlatform = z.infer<typeof HostResourcePlatformSchema>;

export const HostMemoryMetricKindSchema = z.enum(["footprint", "workingSet", "rss"]);
export type HostMemoryMetricKind = z.infer<typeof HostMemoryMetricKindSchema>;

export const ResourceOwnerSplitSchema = z.strictObject({
  hostBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  agentBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  terminalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type ResourceOwnerSplit = z.infer<typeof ResourceOwnerSplitSchema>;

export const HostMemorySummarySchema = z.strictObject({
  metricKind: HostMemoryMetricKindSchema,
  trackedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  totalBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  availableBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  usedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  usedRatio: z.number().min(0).max(1),
  committedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  cpuCores: z.number().int().positive().max(4096),
  totalCpuPercent: z.number().nonnegative().max(1_000_000),
  loadAvg1m: z.number().nonnegative().max(1_000_000),
  ownerSplit: ResourceOwnerSplitSchema,
});
export type HostMemorySummary = z.infer<typeof HostMemorySummarySchema>;

export const HostSelfSliceSchema = z.strictObject({
  pid: z.number().int().positive().optional(),
  pidCount: z.number().int().nonnegative().max(10_000),
  cpuPercent: z.number().nonnegative().max(1_000_000),
  memoryBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type HostSelfSlice = z.infer<typeof HostSelfSliceSchema>;

export const HostSelfResourceGroupSchema = z.strictObject({
  total: HostSelfSliceSchema,
  history: z.array(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)).max(24),
  ui: HostSelfSliceSchema.optional(),
  core: HostSelfSliceSchema,
  helpers: HostSelfSliceSchema,
});
export type HostSelfResourceGroup = z.infer<typeof HostSelfResourceGroupSchema>;

export const ResourceLocalitySchema = z.enum(["local", "remote"]);
export type ResourceLocality = z.infer<typeof ResourceLocalitySchema>;

export const SessionTerminateModeSchema = z.enum(["process", "session", "none"]);
export type SessionTerminateMode = z.infer<typeof SessionTerminateModeSchema>;

export const SessionResourceItemSchema = z.strictObject({
  id: z.string().min(1).max(256),
  runtimeId: z.string().min(1).max(128).nullable(),
  sessionId: z.string().min(1).max(256).nullable(),
  agentKind: AgentKindSchema,
  serviceId: z.string().min(1).max(128).nullable().optional(),
  locality: ResourceLocalitySchema.optional(),
  title: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4096),
  status: z.enum(["idle", "running", "starting", "error"]),
  pid: z.number().int().positive().nullable(),
  pidCount: z.number().int().nonnegative().max(10_000),
  cpuPercent: z.number().nonnegative().max(1_000_000),
  memoryBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  canTerminate: z.boolean(),
  terminateMode: SessionTerminateModeSchema,
});
export type SessionResourceItem = z.infer<typeof SessionResourceItemSchema>;

export const ManagedProcessKindSchema = z.enum(["agent", "terminal", "service", "orphan"]);
export type ManagedProcessKind = z.infer<typeof ManagedProcessKindSchema>;

export const ManagedProcessItemSchema = z.strictObject({
  id: z.string().min(1).max(256),
  pid: z.number().int().positive(),
  ppid: z.number().int().nonnegative(),
  label: z.string().min(1).max(128),
  command: z.string().max(256),
  cwd: z.string().min(1).max(4096).nullable(),
  agentKind: AgentKindSchema.nullable(),
  sessionId: z.string().min(1).max(256).nullable(),
  sessionTitle: z.string().max(256).nullable(),
  kind: ManagedProcessKindSchema,
  isOrphan: z.boolean(),
  pidCount: z.number().int().positive().max(10_000),
  cpuPercent: z.number().nonnegative().max(1_000_000),
  memoryBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  canTerminate: z.boolean(),
});
export type ManagedProcessItem = z.infer<typeof ManagedProcessItemSchema>;

export const WorkspaceResourceGroupSchema = z.strictObject({
  id: z.string().min(1).max(4096),
  cwd: z.string().max(4096),
  name: z.string().min(1).max(256),
  isUnattributed: z.boolean(),
  cpuPercent: z.number().nonnegative().max(1_000_000),
  memoryBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  history: z.array(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)).max(24),
  sessions: z.array(SessionResourceItemSchema).max(64),
  processes: z.array(ManagedProcessItemSchema).max(64),
});
export type WorkspaceResourceGroup = z.infer<typeof WorkspaceResourceGroupSchema>;

export const SharedServiceResourceItemSchema = z.strictObject({
  id: z.string().min(1).max(128),
  agentKind: AgentKindSchema,
  label: z.string().min(1).max(128),
  pid: z.number().int().positive().nullable(),
  pidCount: z.number().int().nonnegative().max(10_000),
  status: z.enum(["running", "starting", "attached"]),
  locality: ResourceLocalitySchema.optional(),
  cpuPercent: z.number().nonnegative().max(1_000_000),
  memoryBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  canTerminate: z.boolean(),
  canRestart: z.boolean(),
});
export type SharedServiceResourceItem = z.infer<typeof SharedServiceResourceItemSchema>;

export const AgentResourceGroupSchema = z.strictObject({
  id: z.string().min(1).max(128),
  agentKind: AgentKindSchema.nullable(),
  label: z.string().min(1).max(128),
  isTerminalGroup: z.boolean(),
  locality: ResourceLocalitySchema.optional(),
  cpuPercent: z.number().nonnegative().max(1_000_000),
  memoryBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  privateBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  history: z.array(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)).max(24),
  services: z.array(SharedServiceResourceItemSchema).max(8),
  sessions: z.array(SessionResourceItemSchema).max(64),
  processes: z.array(ManagedProcessItemSchema).max(64),
});
export type AgentResourceGroup = z.infer<typeof AgentResourceGroupSchema>;

export const HostResourceSnapshotSchema = z.strictObject({
  timestamp: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  platform: HostResourcePlatformSchema,
  summary: HostMemorySummarySchema,
  hostSelf: HostSelfResourceGroupSchema,
  agents: z.array(AgentResourceGroupSchema).max(128).optional(),
  workspaces: z.array(WorkspaceResourceGroupSchema).max(64),
  sharedServices: z.array(SharedServiceResourceItemSchema).max(128),
  processes: z.array(ManagedProcessItemSchema).max(128),
  orphanCount: z.number().int().nonnegative().max(10_000),
  truncated: z.boolean().optional(),
});
export type HostResourceSnapshot = z.infer<typeof HostResourceSnapshotSchema>;

export const ProcessTerminateTargetSchema = z.strictObject({
  targetId: z.string().min(1).max(256),
  pid: z.number().int().positive(),
});
export type ProcessTerminateTarget = z.infer<typeof ProcessTerminateTargetSchema>;

export const HostResourceActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("terminate_process"),
    targetId: z.string().min(1).max(256),
    pid: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("terminate_processes"),
    targets: z.array(ProcessTerminateTargetSchema).min(1).max(128),
  }),
  z.strictObject({
    kind: z.literal("terminate_session"),
    sessionItemId: z.string().min(1).max(256),
    runtimeId: z.string().min(1).max(128).nullable().optional(),
    pid: z.number().int().positive().nullable().optional(),
  }),
  z.strictObject({
    kind: z.literal("cleanup_orphans"),
  }),
  z.strictObject({
    kind: z.literal("terminate_all_managed"),
  }),
  z.strictObject({
    kind: z.literal("restart_service"),
    serviceId: z.string().min(1).max(128),
  }),
  z.strictObject({
    kind: z.literal("terminate_service"),
    serviceId: z.string().min(1).max(128),
  }),
]);
export type HostResourceAction = z.infer<typeof HostResourceActionSchema>;

export const HostResourcesReadRequestSchema = z.strictObject({
  type: z.literal("host.resources.read"),
  requestId: z.string().min(1).max(128),
});
export type HostResourcesReadRequest = z.infer<typeof HostResourcesReadRequestSchema>;

export const HostResourcesActionRequestSchema = z.strictObject({
  type: z.literal("host.resources.action"),
  requestId: z.string().min(1).max(128),
  action: HostResourceActionSchema,
});
export type HostResourcesActionRequest = z.infer<typeof HostResourcesActionRequestSchema>;

export const HostResourcesSnapshotMessageSchema = z.strictObject({
  type: z.literal("host.resources.snapshot"),
  requestId: z.string().min(1).max(128),
  snapshot: HostResourceSnapshotSchema,
});
export type HostResourcesSnapshotMessage = z.infer<typeof HostResourcesSnapshotMessageSchema>;

export const HostResourcesActionResultMessageSchema = z.strictObject({
  type: z.literal("host.resources.result"),
  requestId: z.string().min(1).max(128),
  ok: z.boolean(),
  terminatedCount: z.number().int().nonnegative().max(10_000),
  error: z.string().max(512).optional(),
  snapshot: HostResourceSnapshotSchema.optional(),
});
export type HostResourcesActionResultMessage = z.infer<typeof HostResourcesActionResultMessageSchema>;
