import { describe, expect, it } from "vitest";
import {
  AGENT_EXTENSIONS_FEATURE,
  AgentExtensionOriginSchema,
  AgentExtensionsMcpToggleSchema,
  AgentExtensionsReadSchema,
  AgentExtensionsResyncSchema,
  AgentExtensionsSkillToggleSchema,
  AgentExtensionsSnapshotSchema,
  AgentExtensionsUpdateSchema,
  AgentMcpServerSummarySchema,
  AgentUnmanagedExtensionItemSchema,
  botSkillTargetId,
  DeviceE2ePayloadSchema,
  isBotSkillTarget,
  parseBotIdFromSkillTarget,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
} from "./index.js";

describe("agent-extensions protocol schemas", () => {
  it("keeps PROTOCOL_VERSION at 19 and negotiates extensions via feature flag", () => {
    expect(PROTOCOL_VERSION).toBe(19);
    expect(AGENT_EXTENSIONS_FEATURE).toBe("agent.extensions.v1");
    expect(AgentExtensionOriginSchema.options).toEqual(["user", "builtin"]);
  });

  it("validates sanitized snapshot with user/builtin origins and preserves backward compatibility when origin is omitted", () => {
    const snapshot = {
      revision: 3,
      skillDeployMode: "auto" as const,
      targets: [
        {
          target: "claude" as const,
          agentKinds: ["claude" as const],
          installed: true,
          remote: false,
          supportsMcp: true,
          supportsSkills: true,
          supportsSseMcp: true,
          mcpReloadEffect: "next_session" as const,
          skillReloadEffect: "immediate" as const,
        },
        {
          target: "openclaw" as const,
          agentKinds: ["openclaw" as const],
          installed: true,
          remote: false,
          supportsMcp: false,
          supportsSkills: true,
          supportsSseMcp: false,
          mcpReloadEffect: "restart_required" as const,
          skillReloadEffect: "next_session" as const,
        },
      ],
      skills: [
        {
          id: "code-review",
          directory: "code-review",
          name: "Code Review",
          description: "Review pull requests",
          contentHash: "a".repeat(64),
          source: "manual" as const,
          origin: "user" as const,
          installedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_100,
          targets: [{ target: "claude" as const, enabled: true, state: "synced" as const }],
        },
      ],
      mcpServers: [
        {
          id: "context7",
          name: "Context7",
          transport: "http" as const,
          endpointSummary: "https://mcp.context7.com/mcp",
          envKeys: [],
          headerKeys: ["X-Custom-Client"],
          tags: ["docs"],
          source: "cc-switch" as const,
          origin: "user" as const,
          updatedAt: 1_700_000_000_200,
          targets: [{ target: "claude" as const, enabled: true, state: "synced" as const }],
        },
        {
          id: "node_repl",
          name: "node_repl",
          transport: "stdio" as const,
          endpointSummary: "node_repl",
          envKeys: ["CODEX_HOME"],
          headerKeys: [],
          tags: [],
          source: "cc-switch" as const,
          origin: "builtin" as const,
          updatedAt: 1_700_000_000_250,
          targets: [],
        },
      ],
      unmanaged: [
        {
          kind: "skill" as const,
          target: "openclaw" as const,
          id: "local-helper",
          name: "Local Helper",
          origin: "user" as const,
        },
        {
          kind: "skill" as const,
          target: "codex" as const,
          id: "skill-creator",
          name: "skill-creator",
          origin: "builtin" as const,
        },
      ],
    };

    expect(AgentExtensionsSnapshotSchema.parse(snapshot)).toEqual(snapshot);

    // Omitted origin remains valid for older snapshots
    expect(AgentUnmanagedExtensionItemSchema.parse({
      kind: "skill",
      target: "openclaw",
      id: "legacy-item",
      name: "Legacy Item",
    })).toEqual({
      kind: "skill",
      target: "openclaw",
      id: "legacy-item",
      name: "Legacy Item",
    });

    // Unknown origin value is rejected
    expect(AgentUnmanagedExtensionItemSchema.safeParse({
      kind: "skill",
      target: "openclaw",
      id: "bad-origin",
      name: "Bad Origin",
      origin: "unknown",
    }).success).toBe(false);

    const snapshotMsg = { type: "agent.extensions.snapshot" as const, requestId: "req-1", snapshot };
    const resultMsg = {
      type: "agent.extensions.result" as const,
      requestId: "req-2",
      status: "applied" as const,
      snapshot,
    };

    expect(AgentExtensionsUpdateSchema.parse(snapshotMsg)).toEqual(snapshotMsg);
    expect(AgentExtensionsUpdateSchema.parse(resultMsg)).toEqual(resultMsg);
    expect(RelayToDeviceMessageSchema.parse(snapshotMsg)).toEqual(snapshotMsg);
    expect(RelayToDeviceMessageSchema.parse(resultMsg)).toEqual(resultMsg);
  });

  it("rejects raw spec fields on MCP summary and mobile requests", () => {
    const baseSummary = {
      id: "docs-mcp",
      name: "Docs MCP",
      transport: "stdio" as const,
      endpointSummary: "stdio: npx",
      envKeys: ["DOCS_ENV_VAR"],
      headerKeys: [],
      tags: [],
      source: "manual" as const,
      updatedAt: 100,
      targets: [],
    };
    expect(AgentMcpServerSummarySchema.parse(baseSummary)).toEqual(baseSummary);

    for (const forbidden of [
      { env: { DOCS_ENV_VAR: "raw-val" } },
      { headers: { "X-Custom-Header": "raw-val" } },
      { command: "npx" },
      { args: ["-y", "docs-server"] },
      { url: "https://api.example.com/mcp" },
    ]) {
      expect(AgentMcpServerSummarySchema.safeParse({ ...baseSummary, ...forbidden }).success).toBe(false);
    }

    const readReq = { type: "agent.extensions.read" as const, protocolVersion: PROTOCOL_VERSION, requestId: "r1" };
    const skillToggle = {
      type: "agent.extensions.skill.toggle" as const,
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r2",
      skillId: "code-review",
      target: "codex" as const,
      enabled: true,
      expectedRevision: 0,
    };
    const mcpToggle = {
      type: "agent.extensions.mcp.toggle" as const,
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r3",
      serverId: "docs-mcp",
      target: "pi" as const,
      enabled: false,
      expectedRevision: 4,
    };
    const resyncReq = {
      type: "agent.extensions.resync" as const,
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r4",
      expectedRevision: 4,
      target: "dsh" as const,
    };

    expect(DeviceE2ePayloadSchema.parse(readReq)).toEqual(readReq);
    expect(DeviceE2ePayloadSchema.parse(skillToggle)).toEqual(skillToggle);
    expect(DeviceE2ePayloadSchema.parse(mcpToggle)).toEqual(mcpToggle);
    expect(DeviceE2ePayloadSchema.parse(resyncReq)).toEqual(resyncReq);

    expect(AgentExtensionsSkillToggleSchema.safeParse({
      type: "agent.extensions.skill.toggle",
      requestId: "r5",
      skillId: "code-review",
      target: "openclaw",
      enabled: true,
      expectedRevision: 0,
    }).success).toBe(false);

    expect(AgentExtensionsMcpToggleSchema.safeParse({
      type: "agent.extensions.mcp.toggle",
      requestId: "r6",
      serverId: "docs-mcp",
      target: "claude",
      enabled: true,
      expectedRevision: -1,
    }).success).toBe(false);

    expect(AgentExtensionsMcpToggleSchema.safeParse({
      type: "agent.extensions.mcp.toggle",
      requestId: "r7",
      serverId: "docs-mcp",
      target: "claude",
      enabled: true,
      expectedRevision: 1,
      command: "custom-binary",
    }).success).toBe(false);

    expect(AgentExtensionsReadSchema.safeParse({
      type: "agent.extensions.read",
      requestId: "",
    }).success).toBe(false);

    expect(AgentExtensionsResyncSchema.safeParse({
      type: "agent.extensions.resync",
      requestId: "r8",
      expectedRevision: Number.MAX_SAFE_INTEGER + 1,
    }).success).toBe(false);
  });

  it("supports independent per-bot skill targets while rejecting bot targets on MCP toggles", () => {
    expect(botSkillTargetId()).toBe("bot:default");
    expect(botSkillTargetId("frontend-bot")).toBe("bot:frontend-bot");
    expect(parseBotIdFromSkillTarget("bot:default")).toBe("default");
    expect(parseBotIdFromSkillTarget("bot:relay_1")).toBe("relay_1");
    expect(parseBotIdFromSkillTarget("bot:../bad")).toBeNull();
    expect(parseBotIdFromSkillTarget("claude")).toBeNull();
    expect(isBotSkillTarget("bot:default")).toBe(true);
    expect(isBotSkillTarget("codex")).toBe(false);

    expect(AgentExtensionsSkillToggleSchema.parse({
      type: "agent.extensions.skill.toggle",
      requestId: "bot-toggle-1",
      skillId: "orbis-release",
      target: "bot:default",
      enabled: true,
      expectedRevision: 2,
    }).target).toBe("bot:default");

    expect(AgentExtensionsSkillToggleSchema.parse({
      type: "agent.extensions.skill.toggle",
      requestId: "bot-toggle-2",
      skillId: "orbis-release",
      target: "bot:relay-bot",
      enabled: true,
      expectedRevision: 3,
    }).target).toBe("bot:relay-bot");

    expect(AgentExtensionsMcpToggleSchema.safeParse({
      type: "agent.extensions.mcp.toggle",
      requestId: "bot-mcp-reject",
      serverId: "docs-mcp",
      target: "bot:default",
      enabled: true,
      expectedRevision: 3,
    }).success).toBe(false);
  });
});
