import { z } from "zod";

/** ADR-0139 capability token advertising lightweight, event-driven Orbis Stage Core support. */
export const HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1";

export const RemoteDesktopStageModeSchema = z.enum(["desktop", "stage"]);
export type RemoteDesktopStageMode = z.infer<typeof RemoteDesktopStageModeSchema>;

export const RemoteDesktopStageBackendSchema = z.enum([
  "desktop",
  "cg_virtual_display",
  "win_idd_virtual_display",
]);
export type RemoteDesktopStageBackend = z.infer<typeof RemoteDesktopStageBackendSchema>;

export const RemoteDesktopStageViewportSchema = z.strictObject({
  width: z.number().finite().positive().max(8192),
  height: z.number().finite().positive().max(8192),
  scale: z.number().finite().min(1).max(4),
});
export type RemoteDesktopStageViewport = z.infer<typeof RemoteDesktopStageViewportSchema>;

export const RemoteDesktopStageRectSchema = z.strictObject({
  x: z.number().finite().min(-131_072).max(131_072),
  y: z.number().finite().min(-131_072).max(131_072),
  width: z.number().finite().positive().max(32_768),
  height: z.number().finite().positive().max(32_768),
});
export type RemoteDesktopStageRect = z.infer<typeof RemoteDesktopStageRectSchema>;

export const RemoteDesktopStageNormRectSchema = z.strictObject({
  x: z.number().finite().min(0).max(1000),
  y: z.number().finite().min(0).max(1000),
  width: z.number().finite().min(0).max(1000),
  height: z.number().finite().min(0).max(1000),
});
export type RemoteDesktopStageNormRect = z.infer<typeof RemoteDesktopStageNormRectSchema>;

export const RemoteDesktopStageStateSchema = z.strictObject({
  mode: RemoteDesktopStageModeSchema,
  backend: RemoteDesktopStageBackendSchema,
  activeWindowId: z.string().min(1).max(128).nullable(),
  activePid: z.number().int().positive().optional(),
  activeAppName: z.string().max(256).optional(),
  activeBundleId: z.string().max(256).optional(),
  activeDocumentPath: z.string().min(1).max(4096).optional(),
  secondaryWindowId: z.string().min(1).max(128).nullable().optional(),
  secondaryPid: z.number().int().positive().optional(),
  secondaryAppName: z.string().max(256).optional(),
  splitRatio: z.number().finite().min(0.25).max(0.75).optional(),
  dpiScalePercent: z.number().int().min(100).max(500).optional(),
  refreshRate: z.number().int().min(1).max(500).optional(),
  nativeTouch: z.boolean().optional(),
  shownArea: RemoteDesktopStageRectSchema.optional(),
  privacyCoverActive: z.boolean().optional(),
});
export type RemoteDesktopStageState = z.infer<typeof RemoteDesktopStageStateSchema>;

export const StageMenuItemSchema = z.strictObject({
  title: z.string().max(256),
  menuPath: z.array(z.number().int().min(0).max(255)).min(1).max(6),
  enabled: z.boolean(),
  hasSubmenu: z.boolean(),
  isSeparator: z.boolean().optional(),
  checked: z.boolean().optional(),
  shortcut: z.string().max(64).optional(),
  breadcrumb: z.string().max(512).optional(),
  pinyinFull: z.string().max(512).optional(),
  pinyinInitials: z.string().max(256).optional(),
});
export type StageMenuItem = z.infer<typeof StageMenuItemSchema>;

export const StageLauncherWindowSchema = z.strictObject({
  windowId: z.string().min(1).max(128),
  pid: z.number().int().positive(),
  appName: z.string().max(256),
  bundleId: z.string().max(256).optional(),
  title: z.string().max(512),
  displayId: z.string().max(128).optional(),
  bounds: RemoteDesktopStageRectSchema,
  isFocused: z.boolean(),
  isMinimized: z.boolean(),
  isHidden: z.boolean().optional(),
  pinyinFull: z.string().max(512).optional(),
  pinyinInitials: z.string().max(256).optional(),
  iconPngBase64: z.string().max(262_144).optional(),
  thumbnailJpegBase64: z.string().max(262_144).optional(),
});
export type StageLauncherWindow = z.infer<typeof StageLauncherWindowSchema>;

export const StageLauncherAppSchema = z.strictObject({
  appId: z.string().min(1).max(256),
  appName: z.string().max(256),
  bundleId: z.string().max(256).optional(),
  pid: z.number().int().positive().optional(),
  isRunning: z.boolean(),
  windowCount: z.number().int().nonnegative().max(128),
  dockIndex: z.number().int().nonnegative().max(256).optional(),
  pinyinFull: z.string().max(512).optional(),
  pinyinInitials: z.string().max(256).optional(),
  iconPngBase64: z.string().max(262_144).optional(),
});
export type StageLauncherApp = z.infer<typeof StageLauncherAppSchema>;

// ── Device -> Host Stage Core Requests ──

export const HostDesktopStageLauncherListRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stage.launcher.list"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  query: z.string().max(128).optional(),
  includeThumbnails: z.boolean().optional(),
  knownIconAppIds: z.array(z.string().min(1).max(256)).max(512).optional(),
});
export type HostDesktopStageLauncherListRequest = z.infer<typeof HostDesktopStageLauncherListRequestSchema>;

export const StageWindowActionKindSchema = z.enum([
  "focus",
  "open_app",
  "new_window",
  "close",
  "quit_app",
  "snap_secondary",
  "unsnap_secondary",
]);
export type StageWindowActionKind = z.infer<typeof StageWindowActionKindSchema>;

export const HostDesktopStageWindowActionRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stage.window.action"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  action: StageWindowActionKindSchema,
  windowId: z.string().min(1).max(128).optional(),
  pid: z.number().int().positive().optional(),
  bundleId: z.string().min(1).max(256).optional(),
  appId: z.string().min(1).max(256).optional(),
  appName: z.string().min(1).max(256).optional(),
  splitRatio: z.number().finite().min(0.25).max(0.75).optional(),
});
export type HostDesktopStageWindowActionRequest = z.infer<typeof HostDesktopStageWindowActionRequestSchema>;

export const HostDesktopStageTextCommitRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stage.text.commit"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  text: z.string().max(65_536),
  backspacesBefore: z.number().int().min(0).max(4096).optional(),
});
export type HostDesktopStageTextCommitRequest = z.infer<typeof HostDesktopStageTextCommitRequestSchema>;

export const HostDesktopStageMenuListRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stage.menu.list"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  pid: z.number().int().positive().optional(),
  parentPath: z.array(z.number().int().min(0).max(255)).max(5).optional(),
  query: z.string().max(128).optional(),
});
export type HostDesktopStageMenuListRequest = z.infer<typeof HostDesktopStageMenuListRequestSchema>;

export const HostDesktopStageMenuInvokeRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stage.menu.invoke"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  pid: z.number().int().positive().optional(),
  menuPath: z.array(z.number().int().min(0).max(255)).min(1).max(6),
});
export type HostDesktopStageMenuInvokeRequest = z.infer<typeof HostDesktopStageMenuInvokeRequestSchema>;

// ── Host -> Device Stage Core Responses & Events ──

export const HostDesktopStageLauncherStateMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.launcher.state"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  windows: z.array(StageLauncherWindowSchema).max(128),
  apps: z.array(StageLauncherAppSchema).max(256),
  error: z.string().max(512).optional(),
});
export type HostDesktopStageLauncherStateMessage = z.infer<typeof HostDesktopStageLauncherStateMessageSchema>;

export const HostDesktopStageWindowActionResultMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.window.action.result"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  ok: z.boolean(),
  action: StageWindowActionKindSchema,
  windowId: z.string().min(1).max(128).optional(),
  pid: z.number().int().positive().optional(),
  error: z.string().max(512).optional(),
});
export type HostDesktopStageWindowActionResultMessage = z.infer<typeof HostDesktopStageWindowActionResultMessageSchema>;

export const HostDesktopStageTextCommitResultMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.text.commit.result"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  ok: z.boolean(),
  insertedUtf16: z.number().int().nonnegative().optional(),
  backspaces: z.number().int().nonnegative().optional(),
  error: z.string().max(512).optional(),
});
export type HostDesktopStageTextCommitResultMessage = z.infer<typeof HostDesktopStageTextCommitResultMessageSchema>;

export const HostDesktopStageMenuStateMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.menu.state"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  pid: z.number().int().positive().optional(),
  appName: z.string().max(256).optional(),
  parentPath: z.array(z.number().int().min(0).max(255)).max(5).optional(),
  items: z.array(StageMenuItemSchema).max(256),
  error: z.string().max(512).optional(),
});
export type HostDesktopStageMenuStateMessage = z.infer<typeof HostDesktopStageMenuStateMessageSchema>;

export const HostDesktopStageMenuInvokeResultMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.menu.invoke.result"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  ok: z.boolean(),
  triggeredTitle: z.string().max(256).optional(),
  error: z.string().max(512).optional(),
});
export type HostDesktopStageMenuInvokeResultMessage = z.infer<typeof HostDesktopStageMenuInvokeResultMessageSchema>;

export const HostDesktopStageEventKindSchema = z.enum([
  "window_closed",
  "focus_changed",
  "layout_updated",
  "text_focus",
  "privacy_cover_changed",
]);
export type HostDesktopStageEventKind = z.infer<typeof HostDesktopStageEventKindSchema>;

export const HostDesktopStageEventMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.event"),
  sessionId: z.string().min(16).max(128),
  eventKind: HostDesktopStageEventKindSchema,
  windowId: z.string().min(1).max(128).optional(),
  pid: z.number().int().positive().optional(),
  appName: z.string().max(256).optional(),
  bundleId: z.string().max(256).optional(),
  activeDocumentPath: z.string().min(1).max(4096).nullable().optional(),
  secondaryWindowId: z.string().min(1).max(128).nullable().optional(),
  secondaryPid: z.number().int().positive().optional(),
  secondaryAppName: z.string().max(256).optional(),
  splitRatio: z.number().finite().min(0.25).max(0.75).optional(),
  shownArea: RemoteDesktopStageRectSchema.optional(),
  focused: z.boolean().optional(),
  caretNormRect: RemoteDesktopStageNormRectSchema.optional(),
  secure: z.boolean().optional(),
  tapTriggered: z.boolean().optional(),
  tapHitEditable: z.boolean().optional(),
  privacyCoverActive: z.boolean().optional(),
});
export type HostDesktopStageEventMessage = z.infer<typeof HostDesktopStageEventMessageSchema>;
