import { z } from "zod";
import { ExtAgentKindSchema, ExtAgentSlugSchema } from "./agent-kind.js";

/** ADR-0131 EXT-AGENT-01: Capability gate for third-party extension agents (`ext.<slug>`). */
export const DEVICE_FEATURE_EXT_AGENTS = "agent.ext.v1";

export const CustomAgentHexColorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/u);
export const CustomAgentTransportKindSchema = z.enum(["acp-ws", "acp-stdio", "loopback"]);
export type CustomAgentTransportKind = z.infer<typeof CustomAgentTransportKindSchema>;

export const CustomAgentDescriptorSchema = z.strictObject({
  kind: ExtAgentKindSchema,
  slug: ExtAgentSlugSchema,
  title: z.string().min(1).max(128),
  shortTitle: z.string().min(1).max(32),
  lightHex: CustomAgentHexColorSchema,
  darkHex: CustomAgentHexColorSchema,
  monogram: z.string().min(1).max(3),
  variantBadge: z.enum(["terminal", "web", "desktop"]).nullable(),
  transport: CustomAgentTransportKindSchema,
  viewOnlyClose: z.boolean(),
}).refine((d) => d.kind === `ext.${d.slug}`, {
  message: "CustomAgentDescriptor kind must match ext.<slug>",
});
export type CustomAgentDescriptor = z.infer<typeof CustomAgentDescriptorSchema>;
