import { z } from "zod";

/**
 * ADR-0158 capability token advertising bidirectional Stage Plugin Host & native Porcelain companion surfaces.
 */
export const HOST_FEATURE_DESKTOP_STAGE_PLUGINS = "host.desktop.stage.plugins.v1";

export const StagePluginIdentifierSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/);

export const StagePluginButtonBehaviorSchema = z.enum(["tap", "hold", "toggle"]);
export type StagePluginButtonBehavior = z.infer<typeof StagePluginButtonBehaviorSchema>;

export const StagePluginToneSchema = z.enum(["default", "accent", "danger"]);
export type StagePluginTone = z.infer<typeof StagePluginToneSchema>;

export const StagePluginButtonControlSchema = z.strictObject({
  kind: z.literal("button"),
  id: StagePluginIdentifierSchema,
  label: z.string().min(1).max(64),
  labelEn: z.string().min(1).max(64).optional(),
  icon: z.string().min(1).max(64).optional(),
  behavior: StagePluginButtonBehaviorSchema.optional(),
  tone: StagePluginToneSchema.optional(),
  wide: z.boolean().optional(),
});
export type StagePluginButtonControl = z.infer<typeof StagePluginButtonControlSchema>;

export const StagePluginSegmentOptionSchema = z.strictObject({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(48),
  labelEn: z.string().min(1).max(48).optional(),
  icon: z.string().min(1).max(64).optional(),
});
export type StagePluginSegmentOption = z.infer<typeof StagePluginSegmentOptionSchema>;

export const StagePluginSegmentedControlSchema = z.strictObject({
  kind: z.literal("segmented"),
  id: StagePluginIdentifierSchema,
  label: z.string().min(1).max(64).optional(),
  labelEn: z.string().min(1).max(64).optional(),
  options: z.array(StagePluginSegmentOptionSchema).min(2).max(6),
});
export type StagePluginSegmentedControl = z.infer<typeof StagePluginSegmentedControlSchema>;

export const StagePluginSliderControlSchema = z.strictObject({
  kind: z.literal("slider"),
  id: StagePluginIdentifierSchema,
  label: z.string().min(1).max(64),
  labelEn: z.string().min(1).max(64).optional(),
  icon: z.string().min(1).max(64).optional(),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().finite().positive(),
  unit: z.string().max(16).optional(),
  precision: z.number().int().min(0).max(2).optional(),
});
export type StagePluginSliderControl = z.infer<typeof StagePluginSliderControlSchema>;

export const StagePluginScrubControlSchema = z.strictObject({
  kind: z.literal("scrub"),
  id: StagePluginIdentifierSchema,
  label: z.string().min(1).max(64),
  labelEn: z.string().min(1).max(64).optional(),
  icon: z.string().min(1).max(64).optional(),
  unit: z.string().max(16).optional(),
});
export type StagePluginScrubControl = z.infer<typeof StagePluginScrubControlSchema>;

export const StagePluginDialControlSchema = z.strictObject({
  kind: z.literal("dial"),
  id: StagePluginIdentifierSchema,
  label: z.string().min(1).max(64),
  labelEn: z.string().min(1).max(64).optional(),
  icon: z.string().min(1).max(64).optional(),
  unit: z.string().max(16).optional(),
  shuttle: z.boolean().optional(),
  stepLabel: z.string().min(1).max(48).optional(),
  stepLabelEn: z.string().min(1).max(48).optional(),
});
export type StagePluginDialControl = z.infer<typeof StagePluginDialControlSchema>;

export const StagePluginImuControlSchema = z.strictObject({
  kind: z.literal("imu"),
  id: StagePluginIdentifierSchema,
  label: z.string().min(1).max(64),
  labelEn: z.string().min(1).max(64).optional(),
  icon: z.string().min(1).max(64).optional(),
  tone: StagePluginToneSchema.optional(),
  wide: z.boolean().optional(),
  hint: z.string().min(1).max(80).optional(),
  hintEn: z.string().min(1).max(80).optional(),
});
export type StagePluginImuControl = z.infer<typeof StagePluginImuControlSchema>;

export const StagePluginControlSchema = z.discriminatedUnion("kind", [
  StagePluginButtonControlSchema,
  StagePluginSegmentedControlSchema,
  StagePluginSliderControlSchema,
  StagePluginScrubControlSchema,
  StagePluginDialControlSchema,
  StagePluginImuControlSchema,
]);
export type StagePluginControl = z.infer<typeof StagePluginControlSchema>;

export const StagePluginStatusBarSchema = z.strictObject({
  id: StagePluginIdentifierSchema,
  actionId: StagePluginIdentifierSchema.optional(),
  actionLabel: z.string().min(1).max(48).optional(),
  actionLabelEn: z.string().min(1).max(48).optional(),
  actionIcon: z.string().min(1).max(64).optional(),
});
export type StagePluginStatusBar = z.infer<typeof StagePluginStatusBarSchema>;

export const StagePluginSectionSchema = z.strictObject({
  id: StagePluginIdentifierSchema,
  title: z.string().min(1).max(64).optional(),
  titleEn: z.string().min(1).max(64).optional(),
  controls: z.array(StagePluginControlSchema).min(1).max(12),
});
export type StagePluginSection = z.infer<typeof StagePluginSectionSchema>;

export const StagePluginSurfaceSchema = z.strictObject({
  pluginId: StagePluginIdentifierSchema,
  title: z.string().min(1).max(80),
  titleEn: z.string().min(1).max(80).optional(),
  shortTitle: z.string().min(1).max(32),
  shortTitleEn: z.string().min(1).max(32).optional(),
  icon: z.string().min(1).max(64).optional(),
  status: StagePluginStatusBarSchema.optional(),
  sections: z.array(StagePluginSectionSchema).min(1).max(6),
  pinnedIds: z.array(StagePluginIdentifierSchema).max(5).optional(),
});
export type StagePluginSurface = z.infer<typeof StagePluginSurfaceSchema>;

export const StagePluginStatusToneSchema = z.enum(["neutral", "accent", "live", "warning"]);
export type StagePluginStatusTone = z.infer<typeof StagePluginStatusToneSchema>;

export const StagePluginStatusValueSchema = z.strictObject({
  text: z.string().max(160),
  textEn: z.string().max(160).optional(),
  tone: StagePluginStatusToneSchema.optional(),
  progress: z.number().finite().min(0).max(1).optional(),
  actionLabel: z.string().min(1).max(48).optional(),
  actionLabelEn: z.string().min(1).max(48).optional(),
  actionIcon: z.string().min(1).max(64).optional(),
});
export type StagePluginStatusValue = z.infer<typeof StagePluginStatusValueSchema>;

export const StagePluginScalarValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().max(256),
]);
export type StagePluginScalarValue = z.infer<typeof StagePluginScalarValueSchema>;

export const StagePluginValueSchema = z.union([
  StagePluginScalarValueSchema,
  StagePluginStatusValueSchema,
]);
export type StagePluginValue = z.infer<typeof StagePluginValueSchema>;

export const StagePluginImuSampleSchema = z.strictObject({
  pitch: z.number().finite().min(-360).max(360),
  yaw: z.number().finite().min(-360).max(360),
  roll: z.number().finite().min(-360).max(360),
});
export type StagePluginImuSample = z.infer<typeof StagePluginImuSampleSchema>;

export const StagePluginActionEventSchema = z.enum([
  "tap",
  "down",
  "up",
  "change",
  "shuttle",
  "imu",
]);
export type StagePluginActionEvent = z.infer<typeof StagePluginActionEventSchema>;

// ── Device -> Host Stage Plugin Request ──

export const HostDesktopStagePluginActionRequestSchema = z.strictObject({
  type: z.literal("host.desktop.stage.plugin.action"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128),
  pluginId: StagePluginIdentifierSchema,
  controlId: StagePluginIdentifierSchema,
  event: StagePluginActionEventSchema,
  value: StagePluginScalarValueSchema.optional(),
  imu: StagePluginImuSampleSchema.optional(),
});
export type HostDesktopStagePluginActionRequest = z.infer<
  typeof HostDesktopStagePluginActionRequestSchema
>;

// ── Host -> Device Stage Plugin Messages ──

export const HostDesktopStagePluginSurfaceMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.plugin.surface"),
  sessionId: z.string().min(16).max(128),
  revision: z.number().int().nonnegative(),
  surface: StagePluginSurfaceSchema.nullable(),
  state: z.record(z.string().min(1).max(64), StagePluginValueSchema),
});
export type HostDesktopStagePluginSurfaceMessage = z.infer<
  typeof HostDesktopStagePluginSurfaceMessageSchema
>;

export const HostDesktopStagePluginStateMessageSchema = z.strictObject({
  type: z.literal("host.desktop.stage.plugin.state"),
  sessionId: z.string().min(16).max(128),
  pluginId: StagePluginIdentifierSchema,
  revision: z.number().int().nonnegative(),
  patch: z.record(z.string().min(1).max(64), StagePluginValueSchema),
  notice: z.string().max(256).optional(),
  noticeEn: z.string().max(256).optional(),
});
export type HostDesktopStagePluginStateMessage = z.infer<
  typeof HostDesktopStagePluginStateMessageSchema
>;
