import { z } from "zod";
import { WIRE_AGENT_KINDS, resolveRuntimeAgentKind, type CatalogAgentKind } from "./agent-catalog.js";

export const EXT_AGENT_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,30}$/u;
export const EXT_AGENT_KIND_REGEX = /^ext\.[a-z0-9][a-z0-9-]{0,30}$/u;

export type BuiltInAgentKind = CatalogAgentKind;
export type ExtAgentKind = `ext.${string}`;
export const BUILT_IN_AGENT_KINDS = WIRE_AGENT_KINDS;

export const BuiltInAgentKindSchema = z.enum(WIRE_AGENT_KINDS);
export const ExtAgentSlugSchema = z.string().regex(EXT_AGENT_SLUG_REGEX);
export const ExtAgentKindSchema = z.custom<ExtAgentKind>(
  (value): value is ExtAgentKind => typeof value === "string" && EXT_AGENT_KIND_REGEX.test(value),
  { message: "Invalid extension AgentKind (expected ext.<slug>)" },
);

export function isBuiltInAgentKind(value: unknown): value is BuiltInAgentKind {
  return typeof value === "string" && (WIRE_AGENT_KINDS as readonly string[]).includes(value);
}

export function isExtAgentKind(value: unknown): value is ExtAgentKind {
  return typeof value === "string" && EXT_AGENT_KIND_REGEX.test(value);
}

export function extAgentSlug(kind: unknown): string | null {
  return isExtAgentKind(kind) ? kind.slice(4) : null;
}

export function makeExtAgentKind(slug: string): ExtAgentKind {
  if (!EXT_AGENT_SLUG_REGEX.test(slug)) {
    throw new Error(`Invalid extension agent slug: ${slug}`);
  }
  return `ext.${slug}`;
}

export function resolveExtRuntimeAgentKind(runtimeOrSessionId: unknown): ExtAgentKind | null {
  if (typeof runtimeOrSessionId !== "string") return null;
  const colon = runtimeOrSessionId.indexOf(":");
  if (colon <= 4 || colon >= runtimeOrSessionId.length - 1) return null;
  const head = runtimeOrSessionId.slice(0, colon);
  return isExtAgentKind(head) ? head : null;
}

export function isExtRuntimeId(runtimeOrSessionId: unknown): boolean {
  return resolveExtRuntimeAgentKind(runtimeOrSessionId) !== null;
}

/** Resolve either a built-in catalog runtimeId prefix or a namespaced ext.<slug>:<id> prefix. */
export function resolveAnyRuntimeAgentKind(runtimeId: string): BuiltInAgentKind | ExtAgentKind | null {
  return resolveExtRuntimeAgentKind(runtimeId) ?? resolveRuntimeAgentKind(runtimeId);
}

/** Agent identities on the shared wire. Publishing feature-gated kinds is the Host's responsibility. */
export const AgentKindSchema = z.union([BuiltInAgentKindSchema, ExtAgentKindSchema]);
export type AgentKind = z.infer<typeof AgentKindSchema>;
