import { describe, expect, it } from "vitest";
import {
  AGENT_BRANDS,
  AGENT_CATALOG_ENTRIES,
  AGENT_ENABLEMENT_CATALOG,
  AGENT_ENABLEMENT_ORDER,
  ALL_AGENT_EXTENSION_TARGETS,
  AgentExtensionTargetSchema,
  AgentKindSchema,
  BuiltInAgentKindSchema,
  DIAL_PROVIDER_GROUPS,
  LIVE_ACTIVITY_AGENT_KINDS,
  LIVE_ACTIVITY_V1_WIRE_AGENT_KINDS,
  MANAGED_AGENT_EXTENSION_TARGETS,
  ManagedExtensionTargetSchema,
  UI_MANAGED_EXTENSION_TARGETS,
  WIRE_AGENT_KINDS,
  agentVariantBadge,
  resolveRuntimeAgentKind,
} from "./index.js";

describe("unified cross-platform agent catalog (ADR-0106)", () => {
  it("preserves released wire enum ordering and legacy enablement labels", () => {
    expect(BuiltInAgentKindSchema.options).toEqual(WIRE_AGENT_KINDS);
    expect(AgentKindSchema.parse("ext.demo-agent")).toBe("ext.demo-agent");
    expect(AgentKindSchema.safeParse("ext:colon-disallowed").success).toBe(false);
    expect(WIRE_AGENT_KINDS).toEqual([
      "pi",
      "codex",
      "codexDesktop",
      "dsh",
      "claude",
      "dshDesktop",
      "hermes",
      "kimiCode",
      "kimiCodeDesktop",
      "openclaw",
      "opencode",
      "agy",
      "agyDesktop",
      "geminiWeb",
    ]);
    expect(AGENT_ENABLEMENT_ORDER.slice(0, 5)).toEqual([
      "codex",
      "codexDesktop",
      "claude",
      "dsh",
      "dshDesktop",
    ]);
    expect(AGENT_ENABLEMENT_CATALOG.dsh.label).toBe("DeepSeek CLI");
    expect(AGENT_CATALOG_ENTRIES.dsh.hostDisplayLabel).toBe("DeepSeek Web");
  });

  it("unifies variant badges across CLI, Web, and Desktop sources", () => {
    expect(agentVariantBadge("codex")).toBe("terminal");
    expect(agentVariantBadge("dsh")).toBe("web");
    expect(agentVariantBadge("kimiCode")).toBe("web");
    expect(agentVariantBadge("codexDesktop")).toBe("desktop");
    expect(agentVariantBadge("dshDesktop")).toBe("desktop");
    expect(agentVariantBadge("kimiCodeDesktop")).toBe("desktop");
    expect(agentVariantBadge("agy")).toBe("terminal");
    expect(agentVariantBadge("agyDesktop")).toBe("desktop");
    expect(agentVariantBadge("geminiWeb")).toBe("web");
    expect(agentVariantBadge("claude")).toBeNull();
    expect(agentVariantBadge("pi")).toBeNull();
    expect(agentVariantBadge("unknown-agent")).toBeNull();
  });

  it("resolves runtimeId prefixes with longest-prefix precedence", () => {
    expect(resolveRuntimeAgentKind("codex")).toBe("codex");
    expect(resolveRuntimeAgentKind("codex:thread-1")).toBe("codex");
    expect(resolveRuntimeAgentKind("codex-desktop")).toBe("codexDesktop");
    expect(resolveRuntimeAgentKind("codex-desktop:thread-2")).toBe("codexDesktop");
    expect(resolveRuntimeAgentKind("dsh:web-1")).toBe("dsh");
    expect(resolveRuntimeAgentKind("dsh-desktop:win-1")).toBe("dshDesktop");
    expect(resolveRuntimeAgentKind("kimi-code:web-1")).toBe("kimiCode");
    expect(resolveRuntimeAgentKind("kimi-code:desktop-1")).toBe("kimiCodeDesktop");
    expect(resolveRuntimeAgentKind("kimi-code-desktop:1")).toBe("kimiCodeDesktop");
    expect(resolveRuntimeAgentKind("claude:sess-1")).toBe("claude");
    expect(resolveRuntimeAgentKind("hermes:1")).toBe("hermes");
    expect(resolveRuntimeAgentKind("openclaw:1")).toBe("openclaw");
    expect(resolveRuntimeAgentKind("opencode:1")).toBe("opencode");
    expect(resolveRuntimeAgentKind("agy:1")).toBe("agy");
    expect(resolveRuntimeAgentKind("agy-desktop:1")).toBe("agyDesktop");
    expect(resolveRuntimeAgentKind("gemini-web:1")).toBe("geminiWeb");
    expect(resolveRuntimeAgentKind("550e8400-e29b-41d4-a716-446655440000")).toBeNull();
  });

  it("exposes complete brand colors, dial groups, live activity sets, and extension targets", () => {
    expect(Object.keys(AGENT_BRANDS)).toHaveLength(10);
    expect(DIAL_PROVIDER_GROUPS).toEqual(["codex", "claude", "dsh", "pi", "agy"]);
    expect(LIVE_ACTIVITY_V1_WIRE_AGENT_KINDS).toEqual(["pi", "codex", "codexDesktop", "claude", "dsh", "dshDesktop"]);
    expect(LIVE_ACTIVITY_AGENT_KINDS).toEqual([
      "pi",
      "codex",
      "codexDesktop",
      "claude",
      "dsh",
      "dshDesktop",
      "opencode",
      "kimiCode",
      "kimiCodeDesktop",
      "agy",
      "agyDesktop",
      "hermes",
      "openclaw",
      "geminiWeb",
    ]);
    expect(new Set(LIVE_ACTIVITY_AGENT_KINDS)).toEqual(new Set(WIRE_AGENT_KINDS));
    expect(AgentExtensionTargetSchema.options).toEqual(ALL_AGENT_EXTENSION_TARGETS);
    expect(ManagedExtensionTargetSchema.options).toEqual(MANAGED_AGENT_EXTENSION_TARGETS);
    expect(UI_MANAGED_EXTENSION_TARGETS).toEqual([
      "claude",
      "codex",
      "dsh",
      "pi",
      "opencode",
      "kimiCode",
      "hermes",
      "agy",
    ]);
  });
});
