import { TurnChangesListRequestSchema, TurnChangesReadRequestSchema, FileChangeDetailReadRequestSchema, FileChangeDetailCancelSchema, TurnChangesSummariesSchema, TurnChangesUpdatedSchema, TurnChangesPageSchema, FileChangeDetailPageSchema, TurnChangesFailedSchema } from "./turn-file-changes.js";
export * from "./turn-file-changes.js";
import { z } from "zod";
import { AgentEnablementReadSchema, AgentEnablementWriteSchema, AgentEnablementUpdateSchema } from "./agent-enablement.js";
import {
  HostResourcesReadRequestSchema,
  HostResourcesActionRequestSchema,
  HostResourcesSnapshotMessageSchema,
  HostResourcesActionResultMessageSchema,
} from "./host-resources.js";
export * from "./host-resources.js";
import {
  HostDesktopStateReadRequestSchema,
  HostDesktopNotificationsSetRequestSchema,
  HostDesktopStartRequestSchema,
  HostDesktopConfigureRequestSchema,
  HostDesktopStopRequestSchema,
  HostDesktopFrameAckSchema,
  HostDesktopInputRequestSchema,
  HostDesktopMicFrameRequestSchema,
  HostDesktopCameraFrameRequestSchema,
  HostDesktopClipboardRequestSchema,
  HostDesktopStateMessageSchema,
  HostDesktopSessionEndedMessageSchema,
  HostDesktopCursorMessageSchema,
  HostDesktopClipboardResultMessageSchema,
  HostDesktopNotificationEventMessageSchema,
  HostDesktopStageLauncherListRequestSchema,
  HostDesktopStageWindowActionRequestSchema,
  HostDesktopStageTextCommitRequestSchema,
  HostDesktopStageMenuListRequestSchema,
  HostDesktopStageMenuInvokeRequestSchema,
  HostDesktopStagePluginActionRequestSchema,
  HostDesktopStageLauncherStateMessageSchema,
  HostDesktopStageWindowActionResultMessageSchema,
  HostDesktopStageTextCommitResultMessageSchema,
  HostDesktopStageMenuStateMessageSchema,
  HostDesktopStageMenuInvokeResultMessageSchema,
  HostDesktopStageEventMessageSchema,
  HostDesktopStagePluginSurfaceMessageSchema,
  HostDesktopStagePluginStateMessageSchema,
} from "./remote-desktop.js";
export * from "./remote-desktop.js";
import {
  HostP2pOpenRequestSchema,
  HostP2pOfferMessageSchema,
  HostP2pCandidatesMessageSchema,
  HostP2pCloseMessageSchema,
} from "./session-p2p.js";
export * from "./session-p2p.js";
import {
  SharedWorkspaceRootsReadRequestSchema,
  SharedWorkspaceListRequestSchema,
  SharedWorkspaceReadFileRequestSchema,
  SharedWorkspaceWriteFileRequestSchema,
  SharedWorkspaceRenameRequestSchema,
  SharedWorkspaceLocateRequestSchema,
  SharedWorkspaceDependenciesRequestSchema,
  SharedWorkspaceRootsResultMessageSchema,
  SharedWorkspaceListResultMessageSchema,
  SharedWorkspaceReadFileResultMessageSchema,
  SharedWorkspaceWriteFileResultMessageSchema,
  SharedWorkspaceRenameResultMessageSchema,
  SharedWorkspaceLocateResultMessageSchema,
  SharedWorkspaceDependenciesResultMessageSchema,
} from "./shared-workspace.js";
export * from "./shared-workspace.js";
import { AgentExtensionsReadSchema, AgentExtensionsSkillToggleSchema, AgentExtensionsMcpToggleSchema, AgentExtensionsResyncSchema, AgentExtensionsUpdateSchema } from "./agent-extensions.js";
import { BotRuntimeRoleSchema, HostBotReadSchema, HostBotCreateSchema, HostBotDeleteSchema, HostBotOpenSchema, HostBotConfigureSchema, HostBotItemDismissSchema, HostBotResetSchema, HostBotWatchSchema, HostBotRespondSchema, HostBotDecisionRespondSchema, HostBotControlSchema, HostBotConnectorUpsertSchema, HostBotConnectorRemoveSchema, HostBotConnectorTestSchema, HostBotUpdateSchema } from "./host-bot.js";
import { AgyDesktopAttachSchema, DshDesktopAttachSchema, GeminiWebAttachSchema } from "./host-model-domains.js";
export { AgyDesktopAttachSchema, type AgyDesktopAttach, GeminiWebAttachSchema, type GeminiWebAttach } from "./host-model-domains.js";
import { ModelSelectionValuesSchema, TurnConfigurationSchema } from "./turn-configuration.js";
export * from "./turn-configuration.js";
import { SessionConfigurationReadSchema, SessionConfigurationSaveSchema, ConfiguredSessionLaunchSchema, SessionLaunchReadSchema,
  SessionConfigurationResultSchema, SessionLaunchResultSchema } from "./session-configuration.js";
export * from "./session-configuration.js";
import { CodexLaunchModeSchema } from "./codex-history.js";
export * from "./codex-history.js";
export { orbisEnvironment } from "./product-environment.js";
export { parseQaActivation, type QaActivation } from "./qa-activation.js";
import {
  StateDeltaSchema, AgentKindSchema, AgentStateRequestSchema, AgentStateSnapshotSchema, AgentActivitySchema, AgentDeliveryItemSchema, AgentTaskInventorySchema,
  DiagnosticsPageMessageSchema, DiagnosticsRequestSchema,
  AgentCatalogSessionSchema as AgentSessionSummarySchema, AgentStateRangeRequestSchema, AgentStateRangePageSchema,
  CatalogQueryRequestSchema, CatalogQueryPageSchema,
} from "./agent-state.js";
import { NotificationSourceEventSchema, NotificationSnapshotSchema } from "./notifications.js";
import { ToolSummarySchema, ToolContentReadRequestSchema, ToolContentCancelSchema, ToolContentPageSchema,
  ToolReadFailureSchema, ToolInventoryReadRequestSchema, ToolInventoryPageSchema,
  ToolInventoryPatchSchema, ToolInventoryChangedSchema, ToolInventoryProducedSchema, ToolInventoryReferenceSchema,
  ToolInventoryOpenRequestSchema, ToolInventoryOpenedSchema } from "./tool-activity.js";
export * from "./agent-catalog.js";
export * from "./notifications.js";
export * from "./live-activity.js";
export * from "./subscription-quota.js";
export { RecoverableSessionSource } from "./session-source.js";
export * from "./tool-activity.js";
export * from "./tool-message-projection.js";
export * from "./tool-inventory-receiver.js";
export * from "./tool-inventory-source.js";
export * from "./message-rendering.js";
import {
  NativePreviewFormatSchema, MAX_NATIVE_FILE_PREVIEW_BYTES, NATIVE_FILE_PREVIEW_BYTES, WEB_PREVIEW_RESOURCE_BYTES,
  WebPreviewEncodingSchema, WebPreviewRequestSchema, CHAT_THUMBNAIL_MIN_PX, CHAT_THUMBNAIL_MAX_PX,
  CHAT_THUMBNAIL_DEFAULT_PX, CHAT_THUMBNAIL_MAX_BYTES, CHAT_THUMBNAIL_MAX_BASE64_CHARS, ThumbnailMimeTypeSchema,
  type NativePreviewFormat, type WebPreviewRequest,
} from "./file-preview.js";
export * from "./file-preview.js";

/**
 * 内部业务 schema 修订（ADR-0064 / ADR-0032 §7）。
 *
 * 17：Host 轮次文件快照、元数据概况及按需差异读取（ADR-0052）。
 * 16：Path 仅允许 LAN / Relay；固定 LAN 优先，删除路径偏好设置（ADR-0050）。
 * 13：客户端改为消费 Host 的显示投影（`session.snapshot` / `session.patch` 上的 `display`：
 * 窗口起点 `windowStart` + 渲染锚点 `anchor`），App 不再解释原生形状。
 * 内部 schema 仍严格匹配此修订。Host 在设备与 loopback 边界适配已实现的 18 / 19；
 * Relay 独立适配路由外层，不解密或改写 E2E 业务版本，不自动接受未来修订。
 */
export const PROTOCOL_VERSION = 19 as const;

/**
 * `protocol.error` 的 code：连接的对面用的是另一版协议。
 *
 * 这是**终态**：一个进程的协议版本不会自己变，重连只会换来同一句拒绝。所以收到它的
 * 一侧应当停下并说明原因，而不是继续退避重试。具体版本号写在 `message` 里，code 保持稳定。
 */
export const PROTOCOL_VERSION_ERROR_CODE = "protocol_version";
export const ARTIFACT_CHUNK_BYTES = 1024 * 1024;
/** ADR-0093: one preview range, independent of the ordinary download window and file size. */
export const FILE_PREVIEW_CHUNK_BYTES = 128 * 1024;

/**
 * 手机上传到电脑的单文件上限。
 *
 * 100 MiB 是产品选择（覆盖截图、日志、PDF、小视频），不是传输能力上限：分片仍是 1 MiB，
 * 这个值只在 schema 与手机 UI 两侧做拦截。
 */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** 一条消息最多携带几个附件。 */
export const MAX_MESSAGE_ATTACHMENTS = 10;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const AndroidAppVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);

const ARTIFACT_FRAME_HEADER_BYTES = 24;
const ARTIFACT_FRAME_KIND_CHUNK = 1;
const ARTIFACT_FRAME_MAGIC = Uint8Array.from([0x50, 0x49, 0x52, 0x33]);
const MAX_RUNTIME_ID_BYTES = 256;
const MAX_TRANSFER_ID_BYTES = 256;
const boundedFrameId = (maximumBytes: number) => z.string().min(1).max(maximumBytes)
  .refine((value) => value.trim().length > 0, "identifier must not be blank")
  .refine((value) => new TextEncoder().encode(value).byteLength <= maximumBytes, "identifier is too large");
const TransferIdSchema = boundedFrameId(MAX_TRANSFER_ID_BYTES);

export type ArtifactChunkFrame = {
  runtimeId: string;
  transferId: string;
  offset: number;
  data: Uint8Array;
};

const artifactFrameError = (): Error => new Error("invalid_artifact_chunk_frame");

export function encodeArtifactChunkFrame(frame: ArtifactChunkFrame, protocolVersion: number = PROTOCOL_VERSION): Uint8Array {
  if (protocolVersion !== 18 && protocolVersion !== 19) throw artifactFrameError();
  const runtimeId = new TextEncoder().encode(frame.runtimeId);
  const transferId = new TextEncoder().encode(frame.transferId);
  if (!frame.runtimeId.trim() || runtimeId.byteLength > MAX_RUNTIME_ID_BYTES ||
    !frame.transferId.trim() || transferId.byteLength > MAX_TRANSFER_ID_BYTES ||
    !Number.isSafeInteger(frame.offset) || frame.offset < 0 ||
    frame.data.byteLength < 1 || frame.data.byteLength > ARTIFACT_CHUNK_BYTES) {
    throw artifactFrameError();
  }
  const output = new Uint8Array(ARTIFACT_FRAME_HEADER_BYTES + runtimeId.byteLength + transferId.byteLength + frame.data.byteLength);
  output.set(ARTIFACT_FRAME_MAGIC, 0);
  const view = new DataView(output.buffer);
  view.setUint8(4, protocolVersion);
  view.setUint8(5, ARTIFACT_FRAME_KIND_CHUNK);
  view.setUint16(6, runtimeId.byteLength);
  view.setUint16(8, transferId.byteLength);
  view.setUint16(10, 0);
  view.setBigUint64(12, BigInt(frame.offset));
  view.setUint32(20, frame.data.byteLength);
  output.set(runtimeId, ARTIFACT_FRAME_HEADER_BYTES);
  output.set(transferId, ARTIFACT_FRAME_HEADER_BYTES + runtimeId.byteLength);
  output.set(frame.data, ARTIFACT_FRAME_HEADER_BYTES + runtimeId.byteLength + transferId.byteLength);
  return output;
}

export function decodeArtifactChunkFrame(input: Uint8Array, protocolVersion: number = PROTOCOL_VERSION): ArtifactChunkFrame {
  if (protocolVersion !== 18 && protocolVersion !== 19) throw artifactFrameError();
  if (input.byteLength < ARTIFACT_FRAME_HEADER_BYTES) throw artifactFrameError();
  if (!ARTIFACT_FRAME_MAGIC.every((byte, index) => input[index] === byte)) throw artifactFrameError();
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  if (view.getUint8(4) !== protocolVersion || view.getUint8(5) !== ARTIFACT_FRAME_KIND_CHUNK) {
    throw artifactFrameError();
  }
  const runtimeIdBytes = view.getUint16(6);
  const transferIdBytes = view.getUint16(8);
  if (view.getUint16(10) !== 0) throw artifactFrameError();
  const offset = view.getBigUint64(12);
  const payloadLength = view.getUint32(20);
  const transferIdStart = ARTIFACT_FRAME_HEADER_BYTES + runtimeIdBytes;
  const payloadStart = transferIdStart + transferIdBytes;
  if (runtimeIdBytes < 1 || runtimeIdBytes > MAX_RUNTIME_ID_BYTES ||
    transferIdBytes < 1 || transferIdBytes > MAX_TRANSFER_ID_BYTES ||
    offset > BigInt(Number.MAX_SAFE_INTEGER) ||
    payloadLength < 1 || payloadLength > ARTIFACT_CHUNK_BYTES ||
    payloadStart + payloadLength !== input.byteLength) {
    throw artifactFrameError();
  }
  let runtimeId: string;
  let transferId: string;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    runtimeId = decoder.decode(input.subarray(ARTIFACT_FRAME_HEADER_BYTES, transferIdStart));
    transferId = decoder.decode(input.subarray(transferIdStart, payloadStart));
  } catch {
    throw artifactFrameError();
  }
  if (!runtimeId.trim() || !transferId.trim()) throw artifactFrameError();
  return {
    runtimeId,
    transferId,
    offset: Number(offset),
    data: input.slice(payloadStart),
  };
}

export const RuntimeStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_local_interaction",
]);
export type RuntimeStatus = z.infer<typeof RuntimeStatusSchema>;

/**
 * 一条 runtime 连接在 Relay 身份空间里的角色。
 *
 * `host` 是**网关**（Gateway）：它以 runtime 的身份挂在 Relay 上，唯一目的是让手机能把帧
 * 路由到它（`hdr.to = hostId`），它自己不是一个 agent 进程。
 *
 * 这件事必须由客户端说出来，因为 Relay 无法从凭据上区分 Host 与 Pi（两者用同一份 runtime
 * credential），而两者的差别对手机是可见的：Relay 若把网关当成一条进程播出去，手机上就会
 * 凭空多出一个 cwd 是用户目录的「进程」，与它并列的真正的 Pi 进程反而看起来不在线。
 *
 * **必填**（ADR-0009）：角色必须显式声明，Relay 只接受 Host。
 */
export const RuntimeRoleSchema = z.enum(["agent", "host"]);
export type RuntimeRole = z.infer<typeof RuntimeRoleSchema>;

export const RuntimeModelInfoSchema = z.strictObject({
  provider: z.string().min(1).max(128),
  id: z.string().min(1).max(256),
  /** Human-readable model name when the provider catalogue has one. */
  name: z.string().min(1).max(256).optional(),
});
export type RuntimeModelInfo = z.infer<typeof RuntimeModelInfoSchema>;

export const RuntimeContextUsageSchema = z.strictObject({
  /** Estimated tokens in the active context; null while Pi cannot estimate them yet. */
  tokens: z.number().int().nonnegative().nullable(),
  contextWindow: z.number().int().positive(),
  /** Context utilization against `contextWindow`, or null when `tokens` is unknown. */
  percent: z.number().min(0).max(100).nullable(),
});
export type RuntimeContextUsage = z.infer<typeof RuntimeContextUsageSchema>;

/** Effective session permissions reported by the backend; absence never implies full access. */
export const PermissionManagementSchema = z.strictObject({
  summary: z.string(), details: z.string(),
  tone: z.enum(["restricted", "full", "unknown", "problem"]),
  settings: z.array(z.strictObject({
    id: z.string().min(1), label: z.string(), currentValue: z.string().optional(), disabledReason: z.string().optional(),
    options: z.array(z.strictObject({ value: z.string(), label: z.string(), description: z.string().optional() })),
  })),
});
export type PermissionManagement = z.infer<typeof PermissionManagementSchema>;

export const RuntimePermissionsSchema = z.strictObject({
  sandbox: z.string(),
  approvalPolicy: z.string(),
  reviewer: z.string().optional(),
  networkAccess: z.boolean().optional(),
  writableRoots: z.array(z.string()).optional(),
  readableRoots: z.array(z.string()).optional(),
  profile: z.string().optional(),
  problem: z.string().optional(),
});
export type RuntimePermissions = z.infer<typeof RuntimePermissionsSchema>;

export const PromptSuggestionSchema = z.strictObject({
  turnId: z.string().min(1).max(256),
  text: z.string().min(1).max(1_000),
});
export type PromptSuggestion = z.infer<typeof PromptSuggestionSchema>;

export const RuntimeMetadataSchema = z.strictObject({
  runtimeId: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4096),
  status: RuntimeStatusSchema,
  sessionId: z.string().min(1).max(256).optional(),
  /** Catalog identity is not a command/approval/history transport address. */
  codexCatalogId: z.string().regex(/^codex-history:[a-f0-9]{64}$/u).optional(),
  sessionGraphSync: z.boolean().optional(),
  sessionLeafId: z.string().max(256).nullable().optional(),
  // Machine identity of the Pi host. Needs no user setup, so the APP can tell Pi processes
  // apart across devices. 可选的原因是 `os.hostname()` 可能抛——不是兼容旧中继。
  hostname: z.string().min(1).max(256).optional(),
  // Empty is reserved for an explicit native title-clear notification; omitted
  // means the current provider snapshot has no title fact.
  sessionName: z.string().max(256).optional(),
  // Active model, thinking level, and context utilization are reported so the APP can show them
  // in the chat status line. All are optional because a runtime may not know them yet.
  model: RuntimeModelInfoSchema.optional(),
  thinkingLevel: z.string().min(1).max(64).optional(),
  currentTurnConfiguration: TurnConfigurationSchema.nullable().optional(),
  currentTurnConfigurationSupported: z.boolean().optional(),
  modelSelection: ModelSelectionValuesSchema.optional(),
  contextUsage: RuntimeContextUsageSchema.optional(),
  permissions: RuntimePermissionsSchema.optional(),
  permissionManagement: PermissionManagementSchema.optional(),
  /** ADR-0064 / claude.send-now.v1: runtime can abort active turn and submit immediately. */
  steerSupported: z.boolean().optional(),
  /** ADR-0154 / composer.predictions.v1: single-shot next-message prompt suggestion after turn end. */
  promptSuggestion: PromptSuggestionSchema.nullable().optional(),
  /** ADR-0107 / host.bot.v2: Host-stamped ownership role (projected only to host.bot.v2 devices). */
  botRole: BotRuntimeRoleSchema.optional(),
});
export type RuntimeMetadata = z.infer<typeof RuntimeMetadataSchema>;

export const SessionCatalogEntrySchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  name: z.string().max(256).optional(),
  cwd: z.string().max(4096),
  firstMessage: z.string().max(4_000).optional(),
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  modifiedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  messageCount: z.number().int().nonnegative().max(100_000),
});
export type SessionCatalogEntry = z.infer<typeof SessionCatalogEntrySchema>;

/**
 * 会话条目来源（spec §7.2 的 AgentBackend）与 ADR-0032 的共享状态模型。
 *
 * `agent-kind.ts` 是多个领域共用的身份枚举；AgentKey 与领域 envelope 在 `agent-state.ts`。
 * 客户端仍从 `@orbis/protocol` 取类型。
 */
import { CustomAgentDescriptorSchema } from "./custom-agents.js";
export * from "./agent-state.js";
export * from "./agent-enablement.js";
export * from "./agent-extensions.js";
export * from "./custom-agents.js";
export * from "./host-bot.js";
export * from "./host-model-domains.js";

/**
 * Codex Desktop app-server 的接入分档（ADR-0022）。
 *
 * 它描述的是 **Host 到桌面版 daemon 的 proxy 连接**，不是进程目录：`attached` 时
 * 桌面会话才算这条后端的在线会话，`closed` / `notInstalled` 时它只是不可用，
 * 不影响终端 Codex。
 */
export const CodexDesktopAttachSchema = z.strictObject({
  state: z.enum(["unsupported", "notInstalled", "closed", "attached", "error"]),
  /** 为什么是这一档，含用户可照做的下一步；由 Host 一处生成，两端不再各自拼文案。 */
  reason: z.string().min(1).max(256),
});
export type CodexDesktopAttach = z.infer<typeof CodexDesktopAttachSchema>;

/**
 * 设备与 Host 按实际解析能力协商的功能（ADR-0064、ADR-0076 DSH-DESKTOP-06）。
 *
 * Host 先在 `device.ready.hostFeatures` 公告自己能接收 `device.features`；设备只在看到公告后声明。
 * 未声明对应能力的设备不会收到该 Agent 的枚举、会话或运行时。
 */
export const HOST_FEATURE_DEVICE_FEATURES = "device.features";
/** ADR-0090: prefer `auto` over the legacy mobile default of `tui` for this Host. */
export const HOST_FEATURE_SESSION_SPAWN_AUTO = "session.spawn.auto";
/** MOBILE-SPAWN-COMPAT-01: a declared `tui` request is mandatory, not a legacy default. */
export const DEVICE_FEATURE_EXPLICIT_TUI = "session.spawn.explicit-tui.v1";
export const DEVICE_FEATURE_DSH_DESKTOP = "agent.dshDesktop";
/** ADR-0084: clients advertising this feature can consume normalized rich message blocks. */
export const DEVICE_FEATURE_MESSAGE_RENDER = "message.content-render.v1";
export const DEVICE_FEATURE_KIMI_CODE = "agent.kimiCode";
/** Kimi Code Desktop has its own AgentKind and is hidden from clients that only know Kimi Web. */
export const DEVICE_FEATURE_KIMI_CODE_DESKTOP = "agent.kimiCodeDesktop";
export const DEVICE_FEATURE_OPENCLAW = "agent.openclaw";
export const DEVICE_FEATURE_HERMES = "agent.hermes";
/** ADR-0064: clients request compact state immediately so Host cancels legacy bootstrap replay timer. */
export const DEVICE_FEATURE_COMPACT_BOOTSTRAP = "state.compact-bootstrap.v1";
/** ADR-0064: clients and Claude mod support interrupting active Claude turns on busy send. */
export const DEVICE_FEATURE_CLAUDE_SEND_NOW = "claude.send-now.v1";
/** ADR-0154: clients support Codex Composer Predictions ghost-text suggestions. */
export const DEVICE_FEATURE_PROMPT_SUGGESTIONS = "composer.predictions.v1";
/** SESSION-CLOSE-01: opt in to Activity-aware close requests and the Host-owned close capability. */
export const RUNTIME_CLOSE_FEATURE = "runtime.close.v1";
export const RUNTIME_CLOSE_CAPABILITY = "orbis-close";
/** SHARED-VIEW-01: Host-scoped viewer detach, with no native execution mutation. */
export const RUNTIME_VIEW_CLOSE_FEATURE = "runtime.view-close.v1";
export const RUNTIME_VIEW_CLOSE_CAPABILITY = "orbis-exit-view";
export const HOST_FEATURE_IMPORT_TARGET = "external-import.target-v1";
export const DEVICE_FEATURE_OPENCODE = "agent.opencode";
export const DEVICE_FEATURE_AGY = "agent.agy";
export const DEVICE_FEATURE_AGY_DESKTOP = "agent.agyDesktop";
export const DEVICE_FEATURE_AGY_DESKTOP_ARCHIVE = "agent.agyDesktop.archive";
export const DEVICE_FEATURE_GEMINI_WEB = "agent.geminiWeb";
const DeviceFeatureSchema = z.string().min(1).max(64).regex(/^[a-z][A-Za-z0-9.-]*$/);

/**
 * 拉起形态（spec §8.3）。结果一律随响应回执，手机不推断。
 *
 * - `tui`：明确要求在电脑上开一个可见窗口。手机要「有头」时用这一档——它不依赖
 *   Host 猜得准不准，也不需要手机去了解 Host 跑在什么会话里。
 * - `headless`：明确要求无窗口。
 * - `auto`：交给 Host 判定（历史行为）。Windows 上只能看 `SESSIONNAME` 这类启发式
 *   信号，从服务、计划任务、SSH 或 IDE 内部启动的 Host 都拿不到它，会一律降级成
 *   无头——所以「要开窗」不该走这一档。
 */
export const SpawnModeSchema = z.enum(["auto", "tui", "headless"]);
export type SpawnMode = z.infer<typeof SpawnModeSchema>;

/** 磁盘扫描出的会话 = v1 的目录条目 + agentKind。`messageCount` 磁盘扫描拿不到，恒为 0。 */
export { AgentSessionSummarySchema };
export type AgentSessionSummary = z.infer<typeof AgentSessionSummarySchema>;

export const BrowseEntrySchema = z.strictObject({
  name: z.string().min(1).max(255),
  isDir: z.boolean(),
  /** 这个目录下有过会话（§8.1）：手机据此把「有历史」的目录排前面。 */
  hasSessions: z.boolean(),
});
export type BrowseEntry = z.infer<typeof BrowseEntrySchema>;

const safeFileName = z.string().min(1).max(255).refine(
  (value) => value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\") &&
    [...value].every((character) => character.charCodeAt(0) >= 0x20 && character.charCodeAt(0) !== 0x7f),
  "invalid file name",
);

export const RemoteArtifactSchema = z.strictObject({
  artifactId: z.string().uuid(),
  fileName: safeFileName,
  mimeType: z.string().min(1).max(128),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  path: z.string().min(1).optional(),
});
export type RemoteArtifact = z.infer<typeof RemoteArtifactSchema>;

// ───────────────────────────────────────────────────────────────────────────────
// v2 Envelope —— 端到端加密报文的线格式
//
// Relay 只被允许看见这个结构里的 `hdr`。`ct` 是不透明字符串，Relay 不解析、
// 也不能改（它含 AEAD 认证标签，且 `hdr` 进了 AAD）。
//
// 本节是两端必须逐字节一致的互操作契约，改动即为协议破坏性变更。
// ───────────────────────────────────────────────────────────────────────────────

export const ENVELOPE_VERSION_V2 = 2 as const;

/**
 * `hdr.k` —— 帧种类标签。
 * `hs` 是连接握手帧：`ct` 里装的是 base64url 的**明文** JSON（只含临时公钥与
 * MAC，无秘密），因为它必须在会话密钥建立之前就能被读懂。
 * 其余三种的 `ct` 都是 AEAD 密文。
 *
 * `data` 与 `bin` 的区别只有一件事：**载荷是不是 JSON 文本**。
 * 业务消息全是 JSON，收端可以直接 UTF-8 解码；而 artifact 分片是裸字节，
 * 把它塞进 `data` 会让收端把分片当文本读，解出乱码再拿去解析 JSON——那就是
 * 「收到无效的中继服务器消息」的来源。字节流一律走 `bin`。
 *
 * `piece` 是**传输层碎片**（见 `piece.ts`）：它装的不是自己的密文，而是把某条已封好的
 * 信封的 `ct` 切开后的一截。它仍然包在 `v2.frame` 里，所以中继只按 `hdr.to` / `hdr.ch`
 * 路由与排队，既不需要重组也不需要理解它。
 */
export const EnvelopeKindSchema = z.enum(["pair", "hs", "data", "ping", "bin", "piece"]);
export type EnvelopeKind = z.infer<typeof EnvelopeKindSchema>;

/**
 * E2E 信封的逻辑 channel（spec: docs/adr/0012-receiver-driven-upload.md）。
 *
 * 存在的理由：`E2eChannel` 原本只有一个发送/接收序号，于是 1 MiB 的分片和一条 `session.sync`
 * 在协议层是**同一个序列**。分片不仅排在控制帧前面（队头阻塞），而且丢一帧会让后面所有帧
 * （含控制帧）全部卡在 `sequence_gap` 上——用户看到的就是「下载一开，聊天记录不刷新 / 消息
 * 发不出去 / 连接反复断」。
 *
 * - `ctl`：状态、命令结果、交互请求、探针。延迟敏感。
 * - `msg`：会话同步、消息增量、会话目录。体量大但仍然是交互流量。
 * - `bulk`：artifact 分片（上传与下载）。可限速，丢一帧由上层重传自愈。
 *
 * **`ch` 必填**（ADR-0011）：加密数据帧不能以省略 channel 表示单流，
 * 基础三通道不使用旧 `channels` 字段；扩展通道须独立认证协商。
 */
export const EnvelopeChannelSchema = z.enum(["ctl", "msg", "bulk", "history", "catchup"]);
export type EnvelopeChannel = z.infer<typeof EnvelopeChannelSchema>;

/** 握手帧不参与加密流，序号固定为 0；加密流的序号从 1 开始（§5.3）。 */
export const ENVELOPE_HANDSHAKE_SEQUENCE = 0 as const;

/**
 * 不透明标识：可打印 ASCII、不含空格与换行。
 * `canonEnvelopeAad` 用换行分隔字段，所以这个约束是 AAD 无歧义的前提。
 */
const OpaqueIdSchema = z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/u, "must be printable ASCII without spaces");

export const RoutingHeaderV2Schema = z.strictObject({
  k: EnvelopeKindSchema,
  room: OpaqueIdSchema,
  from: OpaqueIdSchema,
  to: OpaqueIdSchema,
  n: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  /**
   * 见 `EnvelopeChannelSchema`。
   *
   * **加密帧（`data`/`ping`/`bin`）必填**；握手帧（`hs`/`pair`）不带——它们不参与加密流。
   * 不存在"缺省 = 单流"的旧对端（ADR-0011），因此接收侧拿到没有 `ch` 的加密帧即协议错误。
   */
  ch: EnvelopeChannelSchema.optional(),
  /**
   * 仅片帧（`k: "piece"`）携带。见 `piece.ts`。
   *
   * - `ik`：**原信封**的 `k`（这一片属于一条 `data` 还是 `bin`）；
   * - `mid`：同一条消息的所有片共用的 id（发送方生成）；
   * - `idx`：片序号，0 起连续；
   * - `last`：末片标记（接收侧据此判断整条已收齐）。
   *
   * 它们**不参与 AAD**（`canonEnvelopeAad` 只用 k/room/from/to/ch/n）：片不被单独加密，
   * 重组出来的信封才走 AEAD，完整性只有在那一层才有意义。
   */
  ik: EnvelopeKindSchema.optional(),
  mid: OpaqueIdSchema.optional(),
  idx: z.number().int().nonnegative().max(1_000_000).optional(),
  last: z.boolean().optional(),
});
export type RoutingHeaderV2 = z.infer<typeof RoutingHeaderV2Schema>;

export const EnvelopeV2Schema = z.strictObject({
  v: z.literal(ENVELOPE_VERSION_V2),
  hdr: RoutingHeaderV2Schema,
  ct: z.string().min(1),
});
export type EnvelopeV2 = z.infer<typeof EnvelopeV2Schema>;

/**
 * AAD = canon(hdr)：UTF-8 的六行，LF 分隔，无尾随换行，每行 `字段名=值`：
 *
 *     k=data
 *     room=r1
 *     from=d1
 *     to=h1
 *     ch=ctl
 *     n=417
 *
 * 刻意**不做 JSON 序列化**：JSON 的转义规则与数字格式化在不同实现之间会漂移
 * （尤其 JVM 侧），而 AAD 只要差一个字节就解密失败。把字段名写进 AAD 还顺带
 * 保证了字段顺序或名字被改也会被发现。
 *
 * `ch` 必须进 AAD：它参与 nonce 派生（见 `envelopeNonce`），不认证它等于给
 * 「两端对 ch 的理解不一致」留一条静默通道——解密能成功、nonce 却是按另一个
 * channel 算的。
 */
export function canonEnvelopeAad(hdr: RoutingHeaderV2): Uint8Array {
  return Buffer.from(`k=${hdr.k}\nroom=${hdr.room}\nfrom=${hdr.from}\nto=${hdr.to}\nch=${hdr.ch}\nn=${hdr.n}`, "utf8");
}

/**
 * `channel` 在 nonce 前四字节里的槽位。
 *
 * nonce = uint32BE(槽位) ‖ uint64BE(n)（12 字节）。序号 `n` 按 channel 各自从 1 开始，
 * 只用 `n` 派生 nonce 会让两条 channel 的第 1 帧拿到同一个 (key, nonce) 加密不同明文
 * ——AES-GCM 在 nonce 重用下机密性与认证同时失效。槽位把不同 channel 的 nonce 空间
 * **彻底分开**：同一个 `n` 在三条道上得到三个不同的 nonce，`n` 撞车也不再撞 nonce。
 *
 * `0` 保留不用：加密帧不允许"缺省 = 单流"（ADR-0011），见到 0 只能是实现 bug。
 */
const CHANNEL_SLOT: Record<EnvelopeChannel, number> = { ctl: 1, msg: 2, bulk: 3, history: 4, catchup: 5 };

/**
 * `nonce = 0x00000000 || uint64BE(n)` 是 v4 及以前的布局，它依赖"n 全局唯一"这个
 * 多路复用并不提供的性质（见 `CHANNEL_SLOT`）。v5 起前四字节是 channel 槽位。
 *
 * 因为 `n` 已经是 AAD 的一部分且发送侧严格递增，nonce 无需随报文传输。
 */
export function envelopeNonce(channel: EnvelopeChannel, n: number): Uint8Array {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(CHANNEL_SLOT[channel], 0);
  nonce.writeBigUInt64BE(BigInt(n), 4);
  return nonce;
}

/**
 * v2 帧的传输外层：Relay 与 Path 只搬运 `envelope`，不看里面的 `ct`。
 *
 * 路由靠 `hdr.to`：Host 发的帧 `hdr.to` 是 deviceId，手机发的帧 `hdr.to` 是
 * Host 的 runtimeId。Relay 因此不需要房间状态，也不需要理解业务。
 */
export const V2FrameSchema = z.strictObject({
  type: z.literal("v2.frame"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  envelope: EnvelopeV2Schema,
});
export type V2Frame = z.infer<typeof V2FrameSchema>;

/**
 * 承载 Envelope 的一条传输路径（spec §6.1）。
 *
 * 这个枚举同时是**用户的可见事实**：手机聊天页顶部显示的就是它（§6.2「APP 侧显示当前走的是哪条路径」）。
 * 所以取值是稳定的对外契约，不是内部实现细节。
 */
export const PathKindSchema = z.enum(["lan", "p2p", "relay"]);
export type PathKind = z.infer<typeof PathKindSchema>;

// ─── 本机发现文件（Host ↔ Pi 扩展） ────────────────────────────────────────────
//
// 它不是线协议，但它必须被 Host 与扩展**逐字段一致地**解释，所以和 v2 线契约住在一起。
// Host 启动时把这个文件写到 `~/.orbis/`，Pi 扩展读它来决定「走本机还是走 Relay」。
//
// `token` 的性质是**防手滑，不是安全边界**：本机任何进程本来就读得到这个文件。
// 它解决的问题是「残留的旧文件指向一个已经退出的 Host」和「一台机器上跑着两个 Host 时
// 接到了错误的那一个」——两者都会表现为「连接成功但没有会话」，比连不上更难查。

export const LOOPBACK_DESCRIPTOR_FILE = "loopback.json";
export const LOOPBACK_DESCRIPTOR_VERSION = 1;
/** loopback 端点复用 runtime 侧的路径，因为它说的就是 runtime 侧的那套消息。 */
export const LOOPBACK_PATH = "/v1/runtime";

export const LoopbackDescriptorSchema = z.strictObject({
  version: z.literal(LOOPBACK_DESCRIPTOR_VERSION),
  /** `ws://127.0.0.1:<port>`；不含路径，路径由 `LOOPBACK_PATH` 决定。 */
  url: z.string().min(1),
  token: z.string().min(1),
  hostId: z.string().min(1),
  /** 用来识别「这个文件属于哪个还在跑的进程」。 */
  pid: z.number().int().positive(),
});
export type LoopbackDescriptor = z.infer<typeof LoopbackDescriptorSchema>;

const MessageFileReferenceSchema = z.strictObject({
  referenceId: z.string().regex(/^orbis-message-file:[a-f0-9]{64}$/).optional(),
  fileName: safeFileName,
  line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  endLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type MessageFileReference = z.infer<typeof MessageFileReferenceSchema>;

export const RemoteContentSchema = z.discriminatedUnion("type", [
  // ADR-0038 §5：被截断的载荷必须带标记，客户端据此显示"已截断（原始 N）"。
  z.strictObject({
    type: z.literal("text"), text: z.string(),
    truncated: z.literal(true).optional(), originalBytes: z.number().int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal("thinking"), text: z.string(),
    truncated: z.literal(true).optional(), originalBytes: z.number().int().positive().optional(),
  }),
  z.strictObject({ type: z.literal("artifact"), artifact: RemoteArtifactSchema }),
  z.strictObject({
    type: z.literal("tool_call"),
    toolCallId: z.string(),
    toolName: z.string(),
    arguments: z.unknown().optional(),
    summary: ToolSummarySchema.optional(),
  }),
  /** Host-normalized user-visible content. Unknown renderKind values use `text` as the safe fallback. */
  z.strictObject({
    type: z.literal("render"),
    renderKind: z.string().min(1).max(64),
    /** Human-readable label used for copy, accessibility and unsupported-kind fallback. Never a source payload. */
    text: z.string().max(4_096),
    /** File actions use a Host-issued identifier. Unknown kinds ignore the action. */
    file: MessageFileReferenceSchema.optional(),
    purpose: z.literal("output").optional(),
  }),
]);
export type RemoteContent = z.infer<typeof RemoteContentSchema>;

export const ChatMessageSchema = z.strictObject({
  messageId: z.string().min(1),
  role: z.enum(["user", "assistant", "tool", "custom", "system"]),
  content: z.array(RemoteContentSchema),
  timestamp: z.number().int().nonnegative(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  toolSummary: ToolSummarySchema.optional(),
  /**
   * ADR-0049 §2：这条用户消息由手机 `user_message` 产生时，后端在首次出现处带回原 `messageId`。
   * 它只声明对应关系，不替代后端自己的 `messageId`；客户端据此精确对账本地待确认发送。
   */
  clientMessageId: z.string().min(1).max(256).optional(),
  /** KIMI-04: a Kimi native item can materialize more than one authorized submission. */
  clientMessageIds: z.array(z.string().min(1).max(256)).min(2).max(256).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/**
 * 统一显示投影（ADR-0032 §5）。原生条目仍是历史权威；这里是**适配层解释好**、客户端可以
 * 直接渲染的结果。它与同一份 canonical 范围绑定同一来源版本，所以跟着 snapshot/patch 一起发，
 * 不额外往返。
 *
 * `projectionVersion` 变化代表显示语义变了：客户端必须重建自己的显示缓存，而不是继续用旧表示。
 */
export const DisplayEntrySchema = z.strictObject({
  /** 稳定的显示身份：canonical 条目就是 entryId。 */
  displayId: z.string().min(1).max(256),
  entryId: z.string().min(1).max(256).nullable(),
  /** 原生类型照旧保留，供诊断与树结构使用。 */
  nativeType: z.string().min(1).max(128).nullable(),
  kind: z.enum(["message", "summary", "undisplayable"]),
  /** 可直接渲染的消息；`undisplayable` 时为 null。 */
  message: ChatMessageSchema.nullable(),
  /** 为什么不可显示。认识但不渲染 `not_rendered`、没见过 `unknown_native_type`、缺内容 `missing_content`。 */
  reason: z.enum(["unknown_native_type", "not_rendered", "missing_content"]).nullable(),
  /**
   * 渲染锚点。`head` 表示「渲染在显示窗口顶部」——摘要描述的是比它更旧的历史，所以排在它
   * 覆盖的内容之前；缺省（`position`）表示按 canonical 路径顺序渲染。
   */
  anchor: z.enum(["head", "position"]).optional(),
});
export type DisplayEntry = z.infer<typeof DisplayEntrySchema>;

/**
 * 一批显示结果：与同一条消息里携带的 canonical 条目一一对应，顺序一致。
 *
 * `windowStart` 是显示窗口起点（canonical entryId）：路径上比它更旧的条目已经被历史改写
 * （压缩）覆盖，不再显示；null 表示整条路径都是窗口。客户端据此丢弃自己手里的旧显示内容，
 * 而不必自己解释「压缩裁剪到哪」。
 */
export const DisplayBatchSchema = z.strictObject({
  projectionVersion: z.number().int().positive(),
  entries: z.array(DisplayEntrySchema).max(500),
  windowStart: z.string().min(1).max(256).nullable(),
});
export type DisplayBatch = z.infer<typeof DisplayBatchSchema>;

export const RemoteSessionEntrySchema = z.strictObject({
  entryId: z.string().min(1).max(256),
  parentId: z.string().max(256).nullable(),
  type: z.string().min(1).max(128),
  timestamp: z.string().min(1).max(128),
  data: z.record(z.string(), z.unknown()),
});
export type RemoteSessionEntry = z.infer<typeof RemoteSessionEntrySchema>;

export const SessionBranchCursorSchema = z.strictObject({
  leafId: z.string().max(256).nullable(),
});
export type SessionBranchCursor = z.infer<typeof SessionBranchCursorSchema>;

export const SessionSyncRangeSchema = z.enum(["preview", "history", "catchup"]);
export type SessionSyncRange = z.infer<typeof SessionSyncRangeSchema>;
export const SessionSyncRangeStatusSchema = z.enum([
  "complete",
  "older_available",
  "leaf_not_found",
  "range_start_not_found",
  "missing_parent",
  "cycle_detected",
  "limit_reached",
]);
export type SessionSyncRangeStatus = z.infer<typeof SessionSyncRangeStatusSchema>;

export const RuntimeTurnTimingSchema = z.strictObject({
  turnId: z.string().min(1).max(256),
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  durationMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  turnIndex: z.number().int().nonnegative().optional(),
  messageId: z.string().min(1).max(256).optional(),
});
export type RuntimeTurnTiming = z.infer<typeof RuntimeTurnTimingSchema>;

export const SessionFoldedProcessCategorySchema = z.enum([
  "read", "edit", "write", "search", "list", "command", "web", "subagent", "other",
]);
export type SessionFoldedProcessCategory = z.infer<typeof SessionFoldedProcessCategorySchema>;

/**
 * ADR-0137：连续纯过程区间（thinking / tool_call / toolResult）的首尾书签桥接摘要。
 *
 * `parentEntryId`（区间首条 `p_first`）与 `anchorEntryId`（区间尾条 `p_last`）均原样保留在
 * `entries` 与 `display` 中；中间省略的 `firstEntryId..anchorEntryId.parent` 由本摘要精确承载
 * 去重后的工具步数、分类明细、思考段数、失败标记与累计耗时，并在客户端未展开时提供从
 * `anchorEntryId -> parentEntryId` 的有向无损父边桥接。
 */
export const SessionFoldedProcessSpanSchema = z.strictObject({
  anchorEntryId: z.string().min(1).max(256),
  firstEntryId: z.string().min(1).max(256),
  parentEntryId: z.string().min(1).max(256),
  entryCount: z.number().int().min(1).max(100_000),
  toolCount: z.number().int().nonnegative().max(100_000),
  thinkingCount: z.number().int().nonnegative().max(100_000),
  failed: z.boolean(),
  durationMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  breakdown: z.array(z.strictObject({
    category: SessionFoldedProcessCategorySchema,
    count: z.number().int().positive().max(100_000),
  })).max(16),
  turnIds: z.array(z.string().min(1).max(256)).max(2).optional(),
});
export type SessionFoldedProcessSpan = z.infer<typeof SessionFoldedProcessSpanSchema>;

export const SessionProcessReadRequestSchema = z.strictObject({
  type: z.literal("session.process.read"),
  requestId: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256),
  anchorEntryId: z.string().min(1).max(256),
  firstEntryId: z.string().min(1).max(256),
  targetLeafId: z.string().min(1).max(256).nullable().optional(),
  maxEntries: z.number().int().min(1).max(500).optional(),
});
export type SessionProcessReadRequest = z.infer<typeof SessionProcessReadRequestSchema>;

/**
 * Recoverable source-side state carried by a session checkpoint.
 *
 * `epoch` changes when the source rebuilds/reloads a thread (for example after
 * Codex revert). `seq` is monotonic within that epoch and belongs to the source
 * state, not to the relay transport. A checkpoint may be marked not ready while
 * the source is reconciling its native history; clients must isolate the old
 * epoch until a ready checkpoint arrives.
 */
export const SessionSourceEpochSchema = z.strictObject({
  epoch: z.string().min(1).max(256),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ready: z.boolean(),
});
export type SessionSourceEpoch = z.infer<typeof SessionSourceEpochSchema>;

export const SessionProcessPageSchema = z.strictObject({
  type: z.literal("session.process.page"),
  requestId: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256),
  anchorEntryId: z.string().min(1).max(256),
  firstEntryId: z.string().min(1).max(256),
  entries: z.array(RemoteSessionEntrySchema).max(500),
  display: DisplayBatchSchema.optional(),
  turnTimings: z.array(RuntimeTurnTimingSchema).max(256).optional(),
  source: SessionSourceEpochSchema.optional(),
  complete: z.boolean().optional(),
  remainingSpan: SessionFoldedProcessSpanSchema.optional(),
  error: z.string().max(256).optional(),
});
export type SessionProcessPage = z.infer<typeof SessionProcessPageSchema>;

/** A committed client baseline, never a received/advertised high-water mark. */
export const SessionAppliedStateSchema = z.strictObject({
  epoch: z.string().min(1).max(256),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  head: SessionBranchCursorSchema,
});
export type SessionAppliedState = z.infer<typeof SessionAppliedStateSchema>;

/** Completeness is separate from transport success: an accepted response may still be partial. */
export const SessionCheckpointSchema = z.strictObject({
  checkpointId: z.string().min(1).max(256),
  /** Canonical source head at the same capture point as the live inventory. */
  head: SessionBranchCursorSchema,
  headCompleteness: z.enum(["complete", "unknown"]),
  inventoryComplete: z.boolean(),
});
export type SessionCheckpoint = z.infer<typeof SessionCheckpointSchema>;

export const SessionLiveTurnSchema = z.strictObject({
  turnId: z.string().min(1).max(256),
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  durationMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  /** Native terminal evidence; elapsed time alone cannot prove a successful reply. */
  outcome: z.enum(["completed", "failed", "cancelled", "unknown"]).optional(),
});
export type SessionLiveTurn = z.infer<typeof SessionLiveTurnSchema>;

export const SessionLiveMessageSchema = z.strictObject({
  message: ChatMessageSchema,
  finished: z.boolean(),
  contentComplete: z.boolean(),
  persistedEntryId: z.string().min(1).max(256).optional(),
  order: z.number().int().nonnegative().optional(),
});
export type SessionLiveMessage = z.infer<typeof SessionLiveMessageSchema>;

export const SessionLiveToolSchema = z.strictObject({
  toolCallId: z.string().min(1).max(256),
  toolName: z.string().min(1).max(256),
  state: z.enum(["started", "updated", "finished"]),
  detail: z.unknown().optional(),
  isError: z.boolean().optional(),
  summary: ToolSummarySchema.optional(),
});
export type SessionLiveTool = z.infer<typeof SessionLiveToolSchema>;

/** The source checkpoint overlay. Empty arrays are authoritative only when complete is true. */
export const SessionLiveStateSchema = z.strictObject({
  complete: z.boolean(),
  turn: SessionLiveTurnSchema.nullable(),
  messages: z.array(SessionLiveMessageSchema).max(256),
  tools: z.array(SessionLiveToolSchema).max(256),
  toolInventory: ToolInventoryReferenceSchema.optional(),
});
export type SessionLiveState = z.infer<typeof SessionLiveStateSchema>;

/**
 * A source-versioned live-state transition. It is deliberately self-contained: a client may
 * apply it only when `baseSeq` is its current source sequence, otherwise it must recover from a
 * checkpoint instead of guessing a missing delta.
 */
export const SessionPatchSchema = z.strictObject({
  type: z.literal("session.patch"),
  sessionId: z.string().min(1).max(256),
  source: SessionSourceEpochSchema,
  baseSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  checkpointId: z.string().min(1).max(256),
  head: SessionBranchCursorSchema,
  headCompleteness: z.enum(["complete", "unknown"]),
  live: SessionLiveStateSchema,
  /** Immutable nodes committed by this transition; ingest before switching head/live. */
  entries: z.array(RemoteSessionEntrySchema).max(256).optional(),
  /** 适配层对本次提交条目给出的显示投影（顺序与 `entries` 一致）。 */
  display: DisplayBatchSchema.optional(),
}).refine(patch => patch.source.seq === patch.seq && patch.baseSeq < patch.seq, {
  message: "Source patch must advance from baseSeq to the matching source sequence",
});
export type SessionPatch = z.infer<typeof SessionPatchSchema>;

const InteractionBaseSchema = z.strictObject({
  runtimeId: z.string().min(1),
  requestId: z.string().min(1),
  extensionId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  toolName: z.string().min(1).max(256).optional(),
  argumentSummary: z.string().max(4_000).optional(),
  externalUrl: z.url().refine((url) => /^https?:\/\//i.test(url)).optional(),
  submitted: z.boolean().optional(),
  expiresAt: z.number().int().positive(),
});

export const QuestionnaireQuestionSchema = z.strictObject({
  id: z.string().min(1).max(256),
  header: z.string().max(100).optional(),
  question: z.string().min(1).max(4_000),
  options: z.array(z.strictObject({
    value: z.string().min(1).max(256),
    label: z.string().min(1).max(512),
    description: z.string().max(4_000).optional(),
  })).max(32),
  multiSelect: z.boolean().optional(),
  allowOther: z.boolean().optional(),
  allowNotes: z.boolean().optional(),
  secret: z.boolean().optional(),
}).refine((question) => question.options.length > 0 || question.allowOther === true, "A question needs options or free text");
export type QuestionnaireQuestion = z.infer<typeof QuestionnaireQuestionSchema>;

export const QuestionnaireAnswerSchema = z.strictObject({
  id: z.string().min(1).max(256),
  values: z.array(z.string().min(1).max(256)).max(32),
  other: z.string().max(4_000).optional(),
  notes: z.string().max(4_000).optional(),
});
export type QuestionnaireAnswer = z.infer<typeof QuestionnaireAnswerSchema>;

export const InteractionRequestSchema = z.discriminatedUnion("kind", [
  InteractionBaseSchema.extend({
    kind: z.literal("confirm"),
    confirmLabel: z.string().optional(),
    cancelLabel: z.string().optional(),
  }),
  InteractionBaseSchema.extend({
    kind: z.literal("select"),
    options: z.array(z.strictObject({ value: z.string(), label: z.string(), description: z.string().optional() })).min(1),
  }),
  InteractionBaseSchema.extend({
    kind: z.literal("multi-select"),
    options: z.array(z.strictObject({ value: z.string(), label: z.string(), description: z.string().optional() })).min(1),
    minSelections: z.number().int().nonnegative().optional(),
    maxSelections: z.number().int().positive().optional(),
  }),
  InteractionBaseSchema.extend({
    kind: z.literal("input"),
    placeholder: z.string().optional(),
    initialValue: z.string().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().positive().optional(),
    secret: z.boolean().optional(),
  }),
  InteractionBaseSchema.extend({
    kind: z.literal("questionnaire"),
    questions: z.array(QuestionnaireQuestionSchema).min(1).max(16),
  }),
]);
export type InteractionRequest = z.infer<typeof InteractionRequestSchema>;

export const InteractionResponseSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("confirm"), value: z.boolean() }),
  z.strictObject({ kind: z.literal("select"), value: z.string() }),
  z.strictObject({ kind: z.literal("multi-select"), values: z.array(z.string()) }),
  z.strictObject({ kind: z.literal("input"), value: z.string() }),
  z.strictObject({ kind: z.literal("questionnaire"), answers: z.array(QuestionnaireAnswerSchema).min(1).max(16) }),
  z.strictObject({ kind: z.literal("cancel") }),
]);
export type InteractionResponse = z.infer<typeof InteractionResponseSchema>;

export const RuntimeSlashCommandOptionSchema = z.strictObject({
  value: z.string().min(1).max(4_096),
  label: z.string().min(1).max(512),
  description: z.string().max(4_000).optional(),
  tree: z.strictObject({
    parentId: z.string().min(1).max(4_096).nullable(),
    entryType: z.string().min(1),
    role: z.string().optional(),
    label: z.string().max(512).optional(),
    defaultHidden: z.boolean(),
    isCurrent: z.boolean(),
    isOnActivePath: z.boolean(),
  }).optional(),
});
export type RuntimeSlashCommandOption = z.infer<typeof RuntimeSlashCommandOptionSchema>;

export const RuntimeSlashCommandArgumentSchema = z.strictObject({
  kind: z.enum(["text", "select", "tree"]),
  required: z.boolean(),
  hint: z.string().max(256).optional(),
  options: z.array(RuntimeSlashCommandOptionSchema).optional(),
  /** Only selected compact-v1 catalogs use this on-demand option inventory. */
  optionCatalog: z.strictObject({ id: z.string().min(1).max(128), count: z.number().int().nonnegative() }).optional(),
});
export type RuntimeSlashCommandArgument = z.infer<typeof RuntimeSlashCommandArgumentSchema>;

export const RuntimeSlashCommandNameSchema = z.string().min(1).max(256).regex(/^[^\s/]+$/u);

export const RuntimeSlashCommandSchema = z.strictObject({
  name: RuntimeSlashCommandNameSchema,
  description: z.string().max(4_000).optional(),
  source: z.enum(["builtin", "extension", "prompt", "skill", "mcp"]),
  argument: RuntimeSlashCommandArgumentSchema.optional(),
  closeGeneration: z.string().min(1).max(256).optional(),
});
export type RuntimeSlashCommand = z.infer<typeof RuntimeSlashCommandSchema>;

// `messageAttachments` 能力位已删（ADR-0012）：附件现在是无条件支持的，不再需要声明。
export const RuntimeCapabilitiesSchema = z.strictObject({
  commands: z.array(RuntimeSlashCommandSchema),
});
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilitiesSchema>;

export const TransportFieldRowSchema = z.strictObject({
  backend: z.string().max(32), messageType: z.string().max(160),
  reason: z.enum(["bootstrap", "change", "range", "recovery", "reconcile", "read", "producer"]),
  path: z.string().max(2048), sampleCount: z.number().int().nonnegative(), nonNullCount: z.number().int().nonnegative(),
  meanBytes: z.number().nonnegative(), p95Bytes: z.number().int().nonnegative(), maxBytes: z.number().int().nonnegative(),
  totalSampleBytes: z.number().int().nonnegative(), ownSampleBytes: z.number().int().nonnegative(),
  repeatedCount: z.number().int().nonnegative(), repeatedBytes: z.number().int().nonnegative(),
  messageCount: z.number().int().nonnegative(), messageBytes: z.number().int().nonnegative(),
});
export type TransportFieldRow = z.infer<typeof TransportFieldRowSchema>;
export const TransportFieldsRequestSchema = z.strictObject({
  type: z.literal("transport.fields.read"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128),
  cursor: z.string().max(512).nullable(), limit: z.number().int().min(1).max(100).optional(),
  backend: z.string().max(32).optional(), messageType: z.string().max(160).optional(),
});
export type TransportFieldsRequest = z.infer<typeof TransportFieldsRequestSchema>;
export const TransportFieldsPageSchema = z.strictObject({
  type: z.literal("transport.fields.page"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128),
  snapshotId: z.string().nullable(), offset: z.number().int().nonnegative(), totalRows: z.number().int().nonnegative(),
  rows: z.array(TransportFieldRowSchema).max(100), nextCursor: z.string().nullable(),
  startedAt: z.number().int().nonnegative(), observedAt: z.number().int().nonnegative(),
  sampledMessages: z.number().int().nonnegative(), sampledBytes: z.number().int().nonnegative(), skippedSamples: z.number().int().nonnegative(),
  error: z.literal("invalid_cursor").optional(),
});
export type TransportFieldsPage = z.infer<typeof TransportFieldsPageSchema>;

export const MenuOptionsRequestSchema = z.strictObject({
  type: z.literal("agent.menu.options.read"), protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: z.string().min(1).max(128), runtimeId: z.string().min(1).max(128),
  commandName: RuntimeSlashCommandNameSchema, catalogId: z.string().min(1).max(128),
  cursor: z.string().min(1).max(512).nullable(),
});
export type MenuOptionsRequest = z.infer<typeof MenuOptionsRequestSchema>;
export const MenuOptionsPageSchema = z.strictObject({
  type: z.literal("agent.menu.options.page"), protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: z.string().min(1).max(128), runtimeId: z.string().min(1).max(128),
  commandName: RuntimeSlashCommandNameSchema, catalogId: z.string().min(1).max(128),
  options: z.array(RuntimeSlashCommandOptionSchema).max(200),
  nextCursor: z.string().min(1).max(512).nullable(), totalCount: z.number().int().nonnegative(),
  error: z.enum(["catalog_changed", "invalid_cursor", "unavailable", "item_too_large"]).optional(),
});
export type MenuOptionsPage = z.infer<typeof MenuOptionsPageSchema>;

export const RuntimeCommandStatusSchema = z.enum(["pending", "success", "failure", "cancelled", "not_cancelable", "already_delivered", "message_id_conflict", "unconfirmed"]);
export type RuntimeCommandStatus = z.infer<typeof RuntimeCommandStatusSchema>;

/**
 * 手机请求型下载的传输模式。
 *
 * 下载只有一个模式：**接收方驱动的范围下载**（ADR-0005）：发起方的 `offset` 就是进度，
 * 所以没有、也不需要 ACK。`stream` + `artifact.ack` 那条旧路径已删除（ADR-0005）。
 */

export const RuntimeEventSchema = z.discriminatedUnion("type", [
  TurnChangesSummariesSchema, TurnChangesUpdatedSchema, TurnChangesPageSchema, FileChangeDetailPageSchema, TurnChangesFailedSchema,
  z.strictObject({ type: z.literal("tool.activity"), summary: ToolSummarySchema }),
  ToolContentPageSchema, ToolReadFailureSchema, ToolInventoryPageSchema, ToolInventoryPatchSchema, ToolInventoryChangedSchema, ToolInventoryProducedSchema, ToolInventoryOpenedSchema,
  z.strictObject({ type: z.literal("delivery.snapshot"), items: z.array(AgentDeliveryItemSchema).max(256), complete: z.boolean().optional() }),
  z.strictObject({ type: z.literal("execution.tasks"), tasks: AgentTaskInventorySchema }),
  z.strictObject({ type: z.literal("execution.activity"), retry: AgentActivitySchema, compaction: AgentActivitySchema }),
  NotificationSourceEventSchema,
  z.strictObject({ type: z.literal("runtime.status"), status: RuntimeStatusSchema }),
  z.strictObject({ type: z.literal("runtime.metadata"), metadata: RuntimeMetadataSchema }),
  z.strictObject({ type: z.literal("runtime.capabilities"), capabilities: RuntimeCapabilitiesSchema }),
  z.strictObject({
    type: z.literal("session.catalog"),
    sessions: z.array(SessionCatalogEntrySchema).max(100_000),
  }),
  z.strictObject({
    type: z.literal("message.queued"),
    queueId: z.string().min(1),
    text: z.string().min(1),
    delivery: z.enum(["steer", "followUp"]),
    state: z.enum(["accepted", "delivered", "cancelled", "rejected", "not_cancelable", "unconfirmed"]),
    error: z.string().optional(),
  }),
  z.strictObject({
    /**
     * 协调者的"仍在处理"信号（ADR-0037 §3）。
     *
     * 以前设备用同一个 `commandId` 重问、而任务还在处理或仍处于重派节流窗时，Host 什么都不回，
     * 设备只能等本地超时并把它当成会话级失败。这个事件让"没有终态"和"已丢弃"可以区分。
     */
    type: z.literal("session.sync.pending"),
    commandId: z.string().min(1).max(256),
    syncId: z.string().min(1).max(256),
    /** 协调者当前所处阶段；`delivered` 表示它认为字节已写完，设备可自行决定是否重开事务。 */
    stage: z.enum(["queued", "processing", "sending", "delivered"]),
    /** 协调者声明的无进展上限；设备据此延长本地等待，缺省时按设备下限处理。 */
    leaseMs: z.number().int().positive().max(600_000).optional(),
  }),
  z.strictObject({
    /**
     * ADR-0038 §8：按需取回**未截断**的那一条 Entry。
     *
     * 线路载荷仍受单条上限约束：超过 `SESSION_SYNC_MAX_BYTES` 的条目用 `error` 拒绝，
     * 而不是发一个"看起来完整"的半截内容。
     */
    type: z.literal("session.entry.result"),
    requestId: z.string().min(1).max(256),
    entryId: z.string().min(1).max(256),
    entry: RemoteSessionEntrySchema.optional(),
    error: z.string().max(256).optional(),
  }).refine(value => value.entry !== undefined || value.error !== undefined,
    { message: "An entry result must carry either the entry or an error" }),
  SessionProcessPageSchema,
  z.strictObject({
    type: z.literal("session.snapshot"),
    sessionId: z.string().min(1).max(256),
    syncId: z.string().min(1).max(256),
    cursor: SessionBranchCursorSchema,
    mode: z.enum(["replace", "append", "prepend"]),
    entries: z.array(RemoteSessionEntrySchema),
    turnTimings: z.array(RuntimeTurnTimingSchema).optional(),
    range: SessionSyncRangeSchema.optional(),
    targetLeafId: z.string().max(256).nullable().optional(),
    beforeEntryId: z.string().max(256).nullable().optional(),
    hasOlder: z.boolean().optional(),
    complete: z.boolean().optional(),
    rangeStatus: SessionSyncRangeStatusSchema.optional(),
    selection: z.enum(["snapshot", "delta", "state", "unchanged"]).optional(),
    source: SessionSourceEpochSchema.optional(),
    checkpoint: SessionCheckpointSchema.optional(),
    live: SessionLiveStateSchema.optional(),
    /** 适配层对本次范围内条目给出的显示投影（顺序与 `entries` 一致）。 */
    display: DisplayBatchSchema.optional(),
    /** ADR-0137：折叠过程区间摘要与有向父边桥接（仅在协商请求 `processFold` 时返回）。 */
    foldedSpans: z.array(SessionFoldedProcessSpanSchema).max(256).optional(),
  }).refine(snapshot => {
    if (snapshot.selection !== undefined && snapshot.range !== "preview") return false;
    if (snapshot.selection === "unchanged") {
      return snapshot.mode === "append" && snapshot.entries.length === 0 &&
        (snapshot.foldedSpans?.length ?? 0) === 0 &&
        (snapshot.turnTimings?.length ?? 0) === 0 && snapshot.live === undefined &&
        snapshot.complete === true && snapshot.rangeStatus === "complete" &&
        snapshot.source?.ready === true && snapshot.checkpoint?.headCompleteness === "complete" &&
        snapshot.checkpoint.inventoryComplete && snapshot.checkpoint.head.leafId === snapshot.cursor.leafId;
    }
    if (snapshot.selection === "state" && (snapshot.mode !== "append" || snapshot.entries.length !== 0 || (snapshot.foldedSpans?.length ?? 0) !== 0)) return false;
    if (snapshot.selection === "delta" && snapshot.mode !== "append") return false;
    if (snapshot.selection === "snapshot" && snapshot.mode !== "replace") return false;
    if (snapshot.selection === "state" || snapshot.selection === "delta") {
      if (snapshot.source?.ready !== true || snapshot.checkpoint?.headCompleteness !== "complete" ||
          !snapshot.checkpoint.inventoryComplete || snapshot.live?.complete !== true ||
          snapshot.checkpoint.head.leafId !== snapshot.cursor.leafId || snapshot.complete !== true ||
          snapshot.rangeStatus !== "complete") return false;
    }
    const count = [snapshot.source, snapshot.checkpoint, snapshot.live].filter(value => value !== undefined).length;
    if (snapshot.range === "history" || snapshot.range === "catchup") {
      return snapshot.checkpoint === undefined && snapshot.live === undefined;
    }
    return count === 0 || (count === 3 && snapshot.range === "preview" &&
      snapshot.checkpoint!.inventoryComplete === snapshot.live!.complete);
  }, { message: "A state checkpoint requires source, head, and matching live inventory; only preview carries current state" }),
  SessionPatchSchema,
  z.strictObject({ type: z.literal("message.started"), message: ChatMessageSchema, queueId: z.string().min(1).optional() }),
  z.strictObject({
    type: z.literal("message.delta"),
    messageId: z.string(),
    contentType: z.enum(["text", "thinking", "tool_call"]).optional(),
    contentIndex: z.number().int().nonnegative().optional(),
    delta: z.string(),
  }),
  z.strictObject({ type: z.literal("message.finished"), message: ChatMessageSchema, queueId: z.string().min(1).optional() }),
  z.strictObject({
    type: z.literal("turn.started"),
    turnId: z.string().min(1).max(256),
    startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    turnIndex: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    type: z.literal("turn.finished"),
    outcome: z.enum(["completed", "failed", "cancelled", "unknown"]).optional(),
    turnId: z.string().min(1).max(256),
    startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    durationMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    turnIndex: z.number().int().nonnegative().optional(),
    messageId: z.string().min(1).max(256).optional(),
    persistedMessageId: z.string().min(1).max(256).optional(),
    /**
     * Authoritative mapping from the temporary id the Runtime streamed to the Pi session entry id
     * assigned when the message was persisted. Only the Runtime can resolve this: Pi allocates the
     * entry id after `message_end`, so a device would have to guess by matching message content.
     * Covers every message persisted by this turn (user, assistant and tool results).
     */
    persistedMessages: z.array(z.strictObject({
      messageId: z.string().min(1).max(256),
      entryId: z.string().min(1).max(256),
    })).optional(),
  }),
  z.strictObject({ type: z.literal("tool.started"), toolCallId: z.string(), toolName: z.string(), arguments: z.unknown() }),
  z.strictObject({ type: z.literal("tool.updated"), toolCallId: z.string(), toolName: z.string(), partialResult: z.unknown() }),
  z.strictObject({ type: z.literal("tool.finished"), toolCallId: z.string(), toolName: z.string(), result: z.unknown(), isError: z.boolean() }),
  z.strictObject({ type: z.literal("interaction.requested"), request: InteractionRequestSchema }),
  z.strictObject({ type: z.literal("interaction.snapshot"), requests: z.array(InteractionRequestSchema).max(64) }),
  z.strictObject({ type: z.literal("interaction.resolved"), requestId: z.string(), source: z.enum(["local", "remote"]) }),
  z.strictObject({ type: z.literal("interaction.cancelled"), requestId: z.string(), reason: z.enum(["cancelled", "timeout", "disconnected", "owner_closed"]) }),
  z.strictObject({ type: z.literal("local_interaction.required"), kind: z.string(), title: z.string().optional() }),
  z.strictObject({
    type: z.literal("command.result"),
    commandId: z.string(),
    ok: z.boolean(),
    status: RuntimeCommandStatusSchema.optional(),
    error: z.string().optional(),
    result: z.unknown().optional(),
  }),
  z.strictObject({
    type: z.literal("artifact.started"),
    commandId: z.string().min(1),
    transferId: TransferIdSchema,
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    artifact: RemoteArtifactSchema,
  }),
  z.strictObject({
    type: z.literal("artifact.failed"),
    artifactId: z.string().uuid(),
    transferId: TransferIdSchema,
    error: z.string().min(1),
  }),
  z.strictObject({ type: z.literal("runtime.error"), message: z.string(), recoverable: z.boolean(), commandId: z.string().min(1).max(256).optional() }),
]);
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

const downloadOffset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
const previewDownloadFields = {
  offset: downloadOffset,
  maxBytes: z.number().int().positive().max(MAX_NATIVE_FILE_PREVIEW_BYTES).optional(),
  previewFormat: NativePreviewFormatSchema.optional(),
  web: WebPreviewRequestSchema.optional(),
};
/** An ordinary download carries no preview field; a native preview names its bound; a web preview uses the Host's fixed bounds. */
const validPreviewLimit = ({ maxBytes, previewFormat, web }: { maxBytes?: number | undefined; previewFormat?: NativePreviewFormat | undefined; web?: WebPreviewRequest | undefined }) =>
  web !== undefined ? maxBytes === undefined && previewFormat === undefined
    : previewFormat === undefined ? maxBytes === undefined
      : maxBytes !== undefined && maxBytes <= NATIVE_FILE_PREVIEW_BYTES[previewFormat];

export const RuntimeCommandSchema = z.discriminatedUnion("type", [
  TurnChangesListRequestSchema, TurnChangesReadRequestSchema, FileChangeDetailReadRequestSchema, FileChangeDetailCancelSchema,
  ToolContentReadRequestSchema, ToolContentCancelSchema, ToolInventoryReadRequestSchema, ToolInventoryOpenRequestSchema,
  z.strictObject({ type: z.literal("file.download"), path: z.string().min(1), ...previewDownloadFields }).refine(validPreviewLimit),
  z.strictObject({ type: z.literal("artifact.download"), artifactId: z.string().uuid(), ...previewDownloadFields }).refine(validPreviewLimit),
  z.strictObject({
    type: z.literal("artifact.cancel"),
    transferId: TransferIdSchema,
    reason: z.string().max(256).optional(),
  }),
  z.strictObject({
    type: z.literal("session.sync"),
    sessionId: z.string().min(1).max(256),
    syncId: z.string().min(1).max(256),
    /** Omitted when the device has no graph; otherwise this is its current leaf. */
    knownLeafId: z.string().max(256).nullable().optional(),
    targetLeafId: z.string().max(256).nullable().optional(),
    beforeEntryId: z.string().max(256).nullable().optional(),
    maxEntries: z.number().int().positive().max(2_000).optional(),
    range: SessionSyncRangeSchema.optional(),
    knownState: SessionAppliedStateSchema.optional(),
    historyWindow: z.strictObject({
      format: z.literal("v1"), maxBytes: z.number().int().min(8192).max(65536),
      maxDeliveries: z.number().int().min(1).max(4),
    }).optional(),
    /** ADR-0137：折叠连续过程区间（`fold`）或按需展开指定折叠区间（`expand`）。 */
    processFold: z.enum(["fold", "expand"]).optional(),
    /** ADR-0137：`processFold === "expand"` 时要展开到的最旧省略条目（闭区间下界）。 */
    stopAtEntryId: z.string().min(1).max(256).optional(),
  }).refine(command => command.knownState === undefined || command.range === "preview",
    { message: "An applied baseline is only valid for preview reconciliation" })
    .refine(command => command.historyWindow === undefined || command.range === "history" && !!command.beforeEntryId && !!command.targetLeafId,
      { message: "A reserved history window requires a fixed leaf and older boundary" })
    .refine(command => command.stopAtEntryId === undefined || (command.range === "history" && !!command.beforeEntryId && command.processFold === "expand"),
      { message: "stopAtEntryId is only valid when expanding a bounded folded history range" })
    .refine(command => command.processFold !== "expand" || (command.range === "history" && !!command.beforeEntryId && !!command.stopAtEntryId),
      { message: "Expanding a folded process span requires history range, beforeEntryId, and stopAtEntryId" })
    .refine(command => command.processFold !== "fold" || command.range === undefined || command.range === "preview" || command.range === "history",
      { message: "Process folding applies only to preview and history ranges" }),
  SessionProcessReadRequestSchema,
  z.strictObject({
    /**
     * 设备对快照的提交回执（ADR-0037 §4）：`applied` 表示已在本地事务里提交并推进已应用版本。
     * 只有它才算 `committed`；Host 不把"字节写完"当作设备收到。
     */
    type: z.literal("session.snapshot.ack"),
    syncId: z.string().min(1).max(256),
    result: z.enum(["applied", "rejected"]),
  }),
  z.strictObject({
    /** ADR-0038 §8：请求某一条 Entry 的完整内容（不走截断后的线路投影）。 */
    type: z.literal("session.entry.request"),
    requestId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    entryId: z.string().min(1).max(256),
  }),
  z.strictObject({
    type: z.literal("user_message"),
    text: z.string().min(1).max(100_000)
      .refine((text) => !text.trimStart().startsWith("/"), "slash commands require slash.execute"),
    messageId: z.string().min(1).max(256).optional(),
    delivery: z.enum(["steer", "followUp"]).optional(),
    /**
     * 已落地的附件：**只是电脑上的绝对路径**，没有别的。
     *
     * 不做描述符（fileName/size/sha256）、不做图片嗅探、不做 content parts：附件唯一的
     * 用途就是让 agent 知道「这个文件在这里」，它自己的工具能读。手机把路径拼进消息正文
     * 也能达到同样效果，保留独立字段是为了手机端 UI 与以后的可能扩展——不需要时它就是空的。
     */
    attachments: z.array(z.string().min(1).max(4096)).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  }),
  z.strictObject({
    type: z.literal("user_message.cancel"),
    messageId: z.string().min(1).max(256),
  }),
  z.strictObject({
    type: z.literal("slash.execute"),
    name: RuntimeSlashCommandNameSchema,
    args: z.string().max(100_000),
    optionCatalogId: z.string().min(1).max(128).optional(),
    /**
     * ADR-0049 §6.1：来源为 prompt / skill 的命令会产生一条用户消息。App 为它分配身份并立即显示本地气泡；
     * 后端在该用户消息首次出现时声明为 `clientMessageId`，暂时不能声明的走 §4 的兼容兜底。
     */
    messageId: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({ type: z.literal("permissions.update"), settingId: z.string().min(1).max(256), value: z.string().max(4096) }),
  z.strictObject({ type: z.literal("stop") }),
  // Only the negotiated Host consumes this. Legacy runtimes continue to receive `/quit`.
  z.strictObject({ type: z.literal("session.close"), sessionId: z.string().min(1).max(256),
    confirmed: z.boolean(), closeGeneration: z.string().min(1).max(256).optional() }),
  z.strictObject({
    type: z.literal("interaction.respond"),
    requestId: z.string().min(1),
    extensionId: z.string().min(1),
    response: InteractionResponseSchema,
  }),
]);
export type RuntimeCommand = z.infer<typeof RuntimeCommandSchema>;

/** ADR-0045 §1/§3：原生工具事件仅供 adapter 输入，loopback 与设备业务帧只接受摘要投影。 */
export function isToolSummaryProjection(event: RuntimeEvent): boolean {
  if (event.type === "tool.started" || event.type === "tool.updated" || event.type === "tool.finished") return false;
  const message = (input: unknown): boolean => {
    if (input === null || typeof input !== "object") return true;
    const raw = input as Record<string, unknown>;
    if (raw.role === "tool" || raw.role === "toolResult") return ToolSummarySchema.safeParse(raw.toolSummary).success &&
      Array.isArray(raw.content) && raw.content.length === 0;
    return !Array.isArray(raw.content) || raw.content.every((block: unknown) => {
      if (!block || typeof block !== "object") return true;
      const part = block as Record<string, unknown>;
      return part.type !== "toolCall" && (part.type !== "tool_call" || !Object.hasOwn(part, "arguments") && ToolSummarySchema.safeParse(part.summary).success);
    });
  };
  if (event.type === "message.started" || event.type === "message.finished") return message(event.message);
  if (event.type === "session.snapshot" || event.type === "session.patch") {
    return (!event.live || event.live.tools.length === 0 && event.live.messages.every(item => message(item.message))) &&
      (event.entries ?? []).every(entry => message(entry.data.message)) && (event.display?.entries ?? []).every(row => message(row.message));
  }
  if (event.type === "session.entry.result") return message(event.entry?.data.message);
  if (event.type === "session.process.page") {
    return event.entries.every(entry => message(entry.data.message)) &&
      (event.display?.entries ?? []).every(row => message(row.message));
  }
  return true;
}
export const RuntimeWireEventSchema = RuntimeEventSchema.refine(isToolSummaryProjection, "tool_summary_projection_required");

export const RuntimeClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("runtime.authenticate"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    credential: z.string().min(1),
    /** 见 `RuntimeRoleSchema`：必填（ADR-0009）。 */
    role: RuntimeRoleSchema,
    runtime: RuntimeMetadataSchema,
  }),
  z.strictObject({
    type: z.literal("runtime.event"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    runtimeId: z.string().min(1),
    sequence: z.number().int().nonnegative(),
    event: RuntimeWireEventSchema,
  }),
  V2FrameSchema,
]);
export type RuntimeClientMessage = z.infer<typeof RuntimeClientMessageSchema>;

/**
 * loopback 端点收到的消息。
 *
 * 以前还有一个不注册的 `loopback.ping` 探测（用于"走 loopback 还是回落到中继"的选择）；
 * 回退路径删掉后探测也失去了存在理由（没有可回退的目标，“等 Host” 就是正确行为）。
 *
 * 注意：这里的 `runtime.event` 是**扩展 → Host** 的本机明文事件，与中继无关。
 */
export const LoopbackInboundSchema = RuntimeClientMessageSchema;
export type LoopbackInbound = z.infer<typeof LoopbackInboundSchema>;
export const DeviceClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("device.authenticate"), protocolVersion: z.literal(PROTOCOL_VERSION), credential: z.string().min(1) }),
  V2FrameSchema,
]);
export type DeviceClientMessage = z.infer<typeof DeviceClientMessageSchema>;

/**
 * ADR-0064: Relay only authenticates endpoints and carries opaque envelopes.
 * These two released outer formats are identical except for the version literal.
 * Keep this boundary separate from loopback and E2E business schemas; do not infer
 * support for a future format from its version number.
 */
export const RELAY_WIRE_PROTOCOL_VERSIONS = [18, 19] as const;
export const RelayWireProtocolVersionSchema = z.literal(RELAY_WIRE_PROTOCOL_VERSIONS);
export type RelayWireProtocolVersion = z.infer<typeof RelayWireProtocolVersionSchema>;
const relayWireVersion = { protocolVersion: RelayWireProtocolVersionSchema };
export const RelayRuntimeClientMessageSchema = z.discriminatedUnion("type", [
  RuntimeClientMessageSchema.options[0].extend(relayWireVersion),
  RuntimeClientMessageSchema.options[1].extend(relayWireVersion),
  V2FrameSchema.extend(relayWireVersion),
]);
export const RelayDeviceClientMessageSchema = z.discriminatedUnion("type", [
  DeviceClientMessageSchema.options[0].extend(relayWireVersion),
  V2FrameSchema.extend(relayWireVersion),
]);

/**
 * E2E `data` 载荷里允许出现的消息（spec §5.2 / §8）。
 *
 * 与 `DeviceClientMessage` 分开：后者是 Relay 看得见的**明文**设备消息，而现在那里
 * 只剩 `device.authenticate` 与 v2 帧——命令只存在于 E2E 密文里（ADR-0009）。
 */
// Host-only fence on the device envelope. Older runtimes still receive the existing command shape.
const ExternalImportTargetSchema = z.strictObject({ sessionId: z.string().min(1).max(256), cwd: z.string().min(1).max(4096) });
export type ExternalImportTarget = z.infer<typeof ExternalImportTargetSchema>;
const ExternalImportReceiptIdentity = {
  runtimeId: z.string().min(1).max(128),
  commandId: z.string().min(1).max(256),
  importTarget: ExternalImportTargetSchema,
};

export const DeviceE2ePayloadSchema = z.discriminatedUnion("type", [
  AgentEnablementReadSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentEnablementWriteSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostResourcesReadRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostResourcesActionRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStateReadRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopNotificationsSetRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStartRequestSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopConfigureRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStopRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopFrameAckSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopInputRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopMicFrameRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopCameraFrameRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopClipboardRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageLauncherListRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageWindowActionRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageTextCommitRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageMenuListRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageMenuInvokeRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStagePluginActionRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostP2pOpenRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostP2pCandidatesMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostP2pCloseMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceRootsReadRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceListRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceReadFileRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceWriteFileRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceRenameRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceLocateRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceDependenciesRequestSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentExtensionsReadSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentExtensionsSkillToggleSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentExtensionsMcpToggleSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentExtensionsResyncSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotReadSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotCreateSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotDeleteSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotOpenSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotConfigureSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotItemDismissSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotResetSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotWatchSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotRespondSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotDecisionRespondSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotControlSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotConnectorUpsertSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotConnectorRemoveSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostBotConnectorTestSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  z.strictObject({ type: z.literal("session.catalog.capabilities.request"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128) }),
  CatalogQueryRequestSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  z.strictObject({ type: z.literal("session.history.capabilities.request"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128) }),
  z.strictObject({ type: z.literal("session.history.interest"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128),
    runtimeId: z.string().min(1).max(256).nullable(), sessionId: z.string().min(1).max(256).nullable() })
    .refine(value => (value.runtimeId === null) === (value.sessionId === null)),
  TransportFieldsRequestSchema,
  MenuOptionsRequestSchema,
  z.strictObject({ type: z.literal("notification.sync"), protocolVersion: z.literal(PROTOCOL_VERSION), runtimeId: z.string().min(1).max(256) }),
  z.strictObject({ type: z.literal("notification.dismiss"), protocolVersion: z.literal(PROTOCOL_VERSION), hostEpoch: z.string().min(1).max(256), runtimeId: z.string().min(1).max(256), notificationId: z.string().min(1).max(256) }),
  z.strictObject({ type: z.literal("device.features"), protocolVersion: z.literal(PROTOCOL_VERSION), features: z.array(DeviceFeatureSchema).max(128) }),
  z.strictObject({
    type: z.literal("device.version.report"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    version: AndroidAppVersionSchema,
    versionCode: z.number().int().positive(),
  }),
  z.strictObject({
    type: z.literal("runtime.command"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    runtimeId: z.string().min(1),
    commandId: z.string().min(1),
    command: RuntimeCommandSchema,
    importTarget: ExternalImportTargetSchema.optional(),
  }),
  // Querying a lost receipt must never admit or re-dispatch the command.
  z.strictObject({ type: z.literal("external-import.result.read"), protocolVersion: z.literal(PROTOCOL_VERSION), ...ExternalImportReceiptIdentity }),
  // ── 进程激活（spec §8）。请求/响应都用 requestId 关联；失败走 protocol.error 并带回 requestId。
  SessionConfigurationReadSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SessionConfigurationSaveSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  ConfiguredSessionLaunchSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SessionLaunchReadSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  z.strictObject({ type: z.literal("session.list"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128) }),
  z.strictObject({
    type: z.literal("session.archive"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    agentKind: AgentKindSchema,
    sessionId: z.string().min(1).max(256),
    archived: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("session.browse"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    /** 为空返回盘符 / 根；否则返回该目录的子目录与父目录。手机逐层下钻（§8.1）。 */
    path: z.string().max(4096).optional(),
  }),
  z.strictObject({
    type: z.literal("session.activate"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    /** L1 = 继续已有会话（cwd 来自会话记录）；L2 = 在指定目录新建（cwd 由手机选，§8.1）。 */
    target: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("resume"), sessionId: z.string().min(1).max(256), agentKind: AgentKindSchema.optional() }),
      z.strictObject({ type: z.literal("new"), agentKind: AgentKindSchema, cwd: z.string().min(1).max(4096) }),
    ]),
    spawnMode: SpawnModeSchema.optional(),
    codexLaunchMode: CodexLaunchModeSchema.optional(),
  }),
  // ── 统一 Agent 状态模型（ADR-0032）：读一个作用域的当前投影。负载形状在 agent-state.ts。
  AgentStateRequestSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentStateRangeRequestSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  // ── 诊断记录的分页读取（ADR-0032 模块 23）：快照只给目录，记录本身按游标一页页取。
  DiagnosticsRequestSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  // ── 接收方驱动的范围下载（ADR-0005）。设备发 read 索取一段，Host 只按范围应答：
  // 请求与响应都是 E2E 载荷（Relay 只按 hdr.to 路由，看不到 offset/长度），
  // 分片沿用既有 `bin` 帧。发送方不维护窗口/重传/进度，全部状态在设备侧。
  z.strictObject({
    type: z.literal("artifact.read"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    transferId: TransferIdSchema,
    requestId: z.string().min(1).max(128),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** 一个请求对应恰好一个 chunk；长度由设备决定，Host 不做窗口判断。 */
    length: z.number().int().positive().max(ARTIFACT_CHUNK_BYTES),
  }),
  /** 设备已完成并校验通过：Host 据此释放 transfer 上下文（完成判定在接收方，见 ADR-0005）。 */
  z.strictObject({
    type: z.literal("artifact.done"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    transferId: TransferIdSchema,
  }),
  // ── 手机上传文件到电脑（spec: docs/adr/0012-receiver-driven-upload.md）。与下载同构：**接收方驱动**
  // （ADR-0012）。Host 是接收方，持有 .part 与持久前缀，由它按 durableBytes 主动拉取；
  // 手机只是「文件在哪」的 advertise 方 + 读请求的服务方。批量字节走既有的 `bin` 分片帧
  // （`transferId` = `uploadId`），不新增帧格式。
  z.strictObject({
    type: z.literal("file.upload.init"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    /** 只是「这条上传属于哪个会话」的标注，不参与落地路径。 */
    runtimeId: z.string().min(1).max(256),
    /** 手机算好的**绝对**目录（`<cwd>/.orbis-uploads/<sha256>`）；不存在则创建。 */
    directory: z.string().min(1).max(4096),
    fileName: safeFileName,
    size: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
    sha256: z.string().regex(HASH_PATTERN),
    mimeType: z.string().max(255).optional(),
    importTarget: ExternalImportTargetSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("file.upload.cancel"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    uploadId: TransferIdSchema,
  }),
  /** CHAT-IMAGE-THUMB-01: request a Host-generated bounded thumbnail for a chat attachment or output image. */
  z.strictObject({
    type: z.literal("file.thumbnail.read"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    referenceId: z.string().regex(/^orbis-message-file:[a-f0-9]{64}$/).optional(),
    artifactId: z.string().uuid().optional(),
    maxPx: z.number().int().min(CHAT_THUMBNAIL_MIN_PX).max(CHAT_THUMBNAIL_MAX_PX).default(CHAT_THUMBNAIL_DEFAULT_PX),
  }).refine(value => (value.referenceId !== undefined) !== (value.artifactId !== undefined), {
    message: "file.thumbnail.read requires exactly one of referenceId or artifactId",
  }),
]);
export type DeviceE2ePayload = z.infer<typeof DeviceE2ePayloadSchema>;

/** compact-v2 peers rehydrate shared bodies before validating/applying the ordinary event. */
export const SharedSessionContentSchema = z.strictObject({
  format: z.literal("shared-v1"),
  references: z.array(z.strictObject({ path: z.array(z.string()).max(32), target: z.array(z.string()).max(32) })).max(512),
  liveDelta: StateDeltaSchema.optional(),
});

export const RelayToDeviceMessageSchema = z.discriminatedUnion("type", [
  ...AgentEnablementUpdateSchema.options,
  HostResourcesSnapshotMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostResourcesActionResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStateMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopSessionEndedMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopCursorMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopClipboardResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopNotificationEventMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageLauncherStateMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageWindowActionResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageTextCommitResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageMenuStateMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageMenuInvokeResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStageEventMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStagePluginSurfaceMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostDesktopStagePluginStateMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostP2pOfferMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostP2pCandidatesMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  HostP2pCloseMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceRootsResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceListResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceReadFileResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceWriteFileResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceRenameResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceLocateResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  SharedWorkspaceDependenciesResultMessageSchema.extend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  ...AgentExtensionsUpdateSchema.options,
  ...HostBotUpdateSchema.options,
  SessionConfigurationResultSchema,
  SessionLaunchResultSchema,
  z.strictObject({ type: z.literal("session.catalog.capabilities"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128), format: z.literal("v1") }),
  CatalogQueryPageSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  z.strictObject({ type: z.literal("session.history.capabilities"), protocolVersion: z.literal(PROTOCOL_VERSION), requestId: z.string().min(1).max(128),
    format: z.literal("v1"), maxPageBytes: z.literal(65536), processFold: z.literal("v1").optional() }),
  z.strictObject({ type: z.literal("session.history.interest.result"), protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128), accepted: z.boolean() }),
  TransportFieldsPageSchema,
  MenuOptionsPageSchema,
  NotificationSnapshotSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  z.strictObject({
    type: z.literal("device.ready"),
    modelEpoch: z.string().min(1).max(256).optional(),
    sessionConfiguration: z.literal(1).optional(),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    deviceId: z.string(),
    notificationEpoch: z.string().min(1).max(256).nullable(),
    runtimes: z.array(RuntimeMetadataSchema),
    /**
     * 这台电脑支持的 agent 种类（spec §8.4）。
     *
     * `null` 表示**这条消息的发送方不知道**：中继在 `device.authenticate` 之后也会回一条同名
     * `device.ready`（那份 `runtimes` 只是种子，而中继根本不知道电脑装没装 codex）。
     * 权威答案只能由 Host 给，所以它的 `device.ready` 必须是数组。
     *
     * 这不是兼容位：`null` 与“空数组”含义不同——空数组是“一台都不支持”，
     * 而 `null` 是“不知道”，手机后者不对能力做限制。
     */
     agents: z.array(AgentKindSchema).nullable(),
     /** Agent kinds that Host can start or attach on a session request. Unlike `agents`, these need not be ready yet. */
     launchableAgents: z.array(AgentKindSchema).nullable().optional(),
     /**
      * Codex Desktop app-server 的接入状态（ADR-0022）。
      *
      * `null` = Host 或客户端尚不能报告这条后端状态（例如版本不一致）。`launchableAgents`
      * 说明 Host 能否按需启动 / 接入；本分档继续区分未安装、未打开和打开但接入失败。
      */
     codexDesktop: CodexDesktopAttachSchema.nullable().optional(),
     /** DeepSeek Harness Desktop 接入分档（ADR-0076）；只发给声明了 `agent.dshDesktop` 的设备。 */
     dshDesktop: DshDesktopAttachSchema.nullable().optional(),
     /** Antigravity Desktop 接入分档（ADR-0121）；只发给声明了 `agent.agyDesktop` 的设备。 */
     agyDesktop: AgyDesktopAttachSchema.nullable().optional(),
     /** Gemini Web Chrome 桥接入分档（ADR-0135）；只发给声明了 `agent.geminiWeb` 的设备。 */
     geminiWeb: GeminiWebAttachSchema.nullable().optional(),
     /** ADR-0131: 第三方扩展 Agent 动态品牌与传输描述符；只发给声明了 `agent.ext.v1` 的设备。 */
     customAgents: z
       .array(CustomAgentDescriptorSchema)
       .max(64)
       .refine((items) => new Set(items.map((item) => item.kind)).size === items.length, {
         message: "Duplicate custom agent kind in device.ready",
       })
       .optional(),
     /** Host 能接收的设备侧协商消息；旧 App 忽略此字段。 */
     hostFeatures: z.array(DeviceFeatureSchema).max(128).optional(),
     /** Echo the admitted features only to an App that has declared OpenClaw support. */
     deviceFeatures: z.array(DeviceFeatureSchema).max(128).optional(),
  }),
  /**
   * 当前生效的传输路径（spec §6.2 / §14 B4）。
   *
   * 由 Host 单方面宣布而不是双方协商：路径的可用性只有 Host 这一侧看得全（它同时握着
   * Relay 长连接和 LAN 监听），手机只需要跟着切。`rttMs` 只为显示，不参与任何决策。
   */
  z.strictObject({
    type: z.literal("device.path"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    path: PathKindSchema,
    rttMs: z.number().nonnegative().optional(),
  }),
  z.strictObject({ type: z.literal("external-import.result"), protocolVersion: z.literal(PROTOCOL_VERSION), ...ExternalImportReceiptIdentity,
    status: z.enum(["pending", "accepted", "failed", "unconfirmed", "unknown"]) }),
  z.strictObject({ type: z.literal("runtime.online"), runtime: RuntimeMetadataSchema }),
  z.strictObject({ type: z.literal("runtime.offline"), runtimeId: z.string(), reason: z.string() }),
  // Preview replies are unsequenced Host/device control messages, not conversation events.
  z.strictObject({
    type: z.literal("file.preview.started"), protocolVersion: z.literal(PROTOCOL_VERSION),
    runtimeId: z.string().min(1), commandId: z.string().min(1).max(128), transferId: TransferIdSchema,
    artifactId: z.string().uuid(), referenceId: z.string().min(1).optional(),
    format: z.enum(["web", ...NativePreviewFormatSchema.options]), size: z.number().int().positive().max(MAX_NATIVE_FILE_PREVIEW_BYTES),
    sha256: z.string().regex(HASH_PATTERN),
    // FILE-PREVIEW-03 web responses: `size` is the encoded transfer length, `sha256` and `contentSize` describe the decoded body.
    contentSize: z.number().int().positive().max(WEB_PREVIEW_RESOURCE_BYTES).optional(),
    encoding: WebPreviewEncodingSchema.optional(),
    mimeType: z.string().min(1).max(128).optional(),
    resource: z.string().min(1).max(1024).optional(),
    notModified: z.literal(true).optional(),
  }).refine(({ format, size, contentSize, encoding, mimeType, resource }) => format === "web"
    ? contentSize !== undefined && encoding !== undefined && mimeType !== undefined && resource !== undefined && size <= contentSize
    : size <= NATIVE_FILE_PREVIEW_BYTES[format] && contentSize === undefined && encoding === undefined),
  z.strictObject({
    type: z.literal("file.preview.failed"), protocolVersion: z.literal(PROTOCOL_VERSION),
    runtimeId: z.string().min(1), commandId: z.string().min(1).max(128),
    reason: z.enum(["unavailable", "too_large", "unsupported", "busy", "invalid_request", "transfer_failed"]),
  }),
  /** CHAT-IMAGE-THUMB-01: Host-generated bounded thumbnail for a chat image (delivered on bulk lane). */
  z.strictObject({
    type: z.literal("file.thumbnail.result"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    ok: z.boolean(),
    mimeType: ThumbnailMimeTypeSchema.optional(),
    width: z.number().int().positive().max(4096).optional(),
    height: z.number().int().positive().max(4096).optional(),
    originalSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    sizeBytes: z.number().int().positive().max(CHAT_THUMBNAIL_MAX_BYTES).optional(),
    sha256: z.string().regex(HASH_PATTERN).optional(),
    data: z.string().min(1).max(CHAT_THUMBNAIL_MAX_BASE64_CHARS).optional(),
    reason: z.enum(["unavailable", "too_large", "unsupported", "busy"]).optional(),
  }),
  /** Host 服务不了这次范围请求：读盘失败、越界、或 artifact 身份在传输中变了。 */
  z.strictObject({
    type: z.literal("artifact.read.failed"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    transferId: TransferIdSchema,
    requestId: z.string().min(1).max(128),
    reason: z.string().min(1).max(256),
  }),
  // ── 上传（spec: 手机上传文件到电脑）的 Host 侧应答。
  /** 接受这次上传。`receivedBytes > 0` 表示命中了同一份 `.part`，续传从那里开始。 */
  z.strictObject({
    type: z.literal("file.upload.ready"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128),
    uploadId: TransferIdSchema,
    chunkSize: z.number().int().positive().max(ARTIFACT_CHUNK_BYTES),
    receivedBytes: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
  }),
  /** 接收方驱动（ADR-0012）：Host 按自己的持久前缀要一块数据，手机只应答不推送。 */
  z.strictObject({
    type: z.literal("file.upload.read"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    uploadId: TransferIdSchema,
    offset: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
    length: z.number().int().positive().max(ARTIFACT_CHUNK_BYTES),
  }),
  /**
   * 持久前缀推进了。纯 UI 进度事件：chip 的百分比来源。
   *
   * 流控不需要它——Host 是拉取方，节奏天然自控；没有它传输也成立。
   */
  z.strictObject({
    type: z.literal("file.upload.progress"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    uploadId: TransferIdSchema,
    receivedBytes: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
  }),
  /** 只在 Host 自己算完 sha256 之后才发。 */
  z.strictObject({
    type: z.literal("file.upload.finished"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    uploadId: TransferIdSchema,
    path: z.string().min(1).max(4096),
    fileName: z.string().min(1).max(255),
    size: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
    sha256: z.string().regex(HASH_PATTERN),
    mimeType: z.string().max(255).optional(),
  }),
  z.strictObject({
    type: z.literal("file.upload.failed"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    requestId: z.string().min(1).max(128).optional(),
    uploadId: TransferIdSchema.optional(),
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(512),
  }),
  // Host 网关（role=host）的上/下线。它不是进程，不进 runtime.online/offline 广播
  // （见 relay 的 role 过滤），但手机必须知道它换了进程：手机只在自家 socket.open 时发
  // HS1，Host 重启后手机的 WS 还开着、不重握手的话，Host 侧握手永远 not_ready——
  // UI 显示「已连接」而所有请求石沉大海。hostId 供手机过滤（广播发给所有设备）。
  z.strictObject({ type: z.literal("host.online"), hostId: z.string().min(1) }),
  z.strictObject({ type: z.literal("host.offline"), hostId: z.string().min(1), reason: z.string().optional() }),
  z.strictObject({ type: z.literal("runtime.event"), protocolVersion: z.literal(PROTOCOL_VERSION), runtimeId: z.string(), sequence: z.number().int().nonnegative(), sharedContent: SharedSessionContentSchema.optional(), event: RuntimeWireEventSchema.refine((event): boolean => event.type !== "session.tools.produced", "producer_inventory_is_private") }),
  // ── 统一 Agent 状态模型（ADR-0032）的响应。读的是 Host 已经提交的当前投影，不是原生直通：
  // 每个领域带自己的版本与可信度，点名要但确实没有状态的领域会出现在 `missing` 里，
  // 而不是悄悄缺席。负载本身的形状在 agent-state.ts，这里只补协议版本。
  AgentStateSnapshotSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  AgentStateRangePageSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  DiagnosticsPageMessageSchema.safeExtend({ protocolVersion: z.literal(PROTOCOL_VERSION) }),
  // ── 进程激活（spec §8）的响应。`session.activated` 只证明进程已被拉起；会话真正上线
  // 由随后的 runtime.online / session.catalog 对账（进程经 loopback 自己注册回来）。
  z.strictObject({
    type: z.literal("session.archive.changed"),
    requestId: z.string().min(1).max(128).optional(),
    agentKind: AgentKindSchema,
    sessionId: z.string().min(1).max(256),
    archived: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("session.list.result"),
    requestId: z.string().min(1).max(128),
    sessions: z.array(AgentSessionSummarySchema).max(2_000),
    /** Backend configuration, including when the backend has no sessions. */
    currentProviders: z.array(z.strictObject({
      agentKind: AgentKindSchema,
      provider: z.string().min(1).max(128),
    })).max(2).optional(),
  }),
  z.strictObject({
    type: z.literal("session.browse.result"),
    requestId: z.string().min(1).max(128),
    path: z.string().max(4096),
    parent: z.string().max(4096).optional(),
    entries: z.array(BrowseEntrySchema).max(1_000),
  }),
  z.strictObject({
    type: z.literal("session.activated"),
    requestId: z.string().min(1).max(128),
    agentKind: AgentKindSchema,
    /** L2 新建时 Host 生成的新会话 id，手机后续拿它对账 runtime.online。 */
    sessionId: z.string().min(1).max(256).optional(),
    codexCatalogId: z.string().regex(/^codex-history:[a-f0-9]{64}$/u).optional(),
    /** 实际生效的拉起形态（auto 降级后是 "headless"，手机据此标注「此会话无头」，§8.3）。 */
    spawnMode: z.enum(["tui", "headless"]),
    pid: z.number().int().positive().optional(),
  }),
  z.strictObject({ type: z.literal("protocol.error"), code: z.string(), message: z.string(), commandId: z.string().optional(), requestId: z.string().max(128).optional() }),
  V2FrameSchema,
]);
export type RelayToDeviceMessage = z.infer<typeof RelayToDeviceMessageSchema>;
export const RelayToRuntimeMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    // 本机 runtime.ready 不携带旧 `features`：它只曾宣告中继不 strip `hdr.ch`，
    // 而仓库里从来没有代码读它。
    type: z.literal("runtime.ready"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    runtimeId: z.string(),
  }),
  z.strictObject({ type: z.literal("runtime.resync"), runtimeId: z.string(), reason: z.string() }),
  // Host → runtime 的命令。**它不是 v1 兼容路径**：本机 Host 就是通过 loopback
  // （`LoopbackHostTransport` 继承 `RelayRuntimeTransport`，共用这份 schema）把手机的命令
  // 投给扩展的，而中继不再代传命令（命令只能走 E2E 密文）。
  z.strictObject({ type: z.literal("runtime.command"), protocolVersion: z.literal(PROTOCOL_VERSION), runtimeId: z.string(), commandId: z.string(), command: RuntimeCommandSchema }),
  // `transferId` 只在下载路由被中继丢弃/背压时带上：它让 Host 能立刻以确定的原因终止
  // 那一次传输并让手机带偏移重试，而不是空等 ack 超时、重传再被静默丢弃。
  z.strictObject({
    type: z.literal("protocol.error"),
    code: z.string(),
    message: z.string(),
    commandId: z.string().optional(),
    transferId: TransferIdSchema.optional(),
    /**
     * 转发被回绝时寻址的那台设备。v2 帧的载荷是端到端加密的，中继只看得到 `hdr.to`，
     * 所以 `device_offline` 的受方只能从它知道是谁不在了；没有它，Host 只能对着黑洞重传分片。
     */
    targetDeviceId: z.string().min(1).max(256).optional(),
  }),
  V2FrameSchema,
]);
export type RelayToRuntimeMessage = z.infer<typeof RelayToRuntimeMessageSchema>;

export function decodeJson(value: unknown): unknown {
  const text = typeof value === "string"
    ? value
    : value instanceof Uint8Array
      ? Buffer.from(value).toString("utf8")
      : String(value);
  return JSON.parse(text) as unknown;
}

/**
 * 出站逻辑多路复用（见该模块头注）。
 *
 * `hdr.ch` 只管序号：不管信封上写着哪个 channel，帧最终都要依次写进同一个 socket，
 * 所以「控制帧排在分片后面」这件事必须在**写 socket 之前**解决——让分片排队、控制插队。
 */
export * from "./outbound-mux.js";

/**
 * 写入层切片（见该模块头注）。
 *
 * 它与 `outbound-mux` 是同一个问题的两半：多路复用器决定「谁先走」，切片决定「一件有多大」
 * ——只有一件远小于水位时，水位才真的是个节拍器。
 */
export * from "./piece.js";

export * from "./session-sync.js";
export * from "./wire-truncate.js";
export * from "./inline-media.js";

/**
 * 历史显示投影（ADR-0032 §5）。它解释 canonical 条目、产出 display 批次；适配层
 * （Host 内的 Codex/DSH 与 Pi 扩展）用同一份实现，客户端据此停止解释原生形状。
 */
export * from "./display-entries.js";

export * from "./runtime-input-policy.js";

export * from "./state-delta.js";

export * from "./host-recovery.js";
