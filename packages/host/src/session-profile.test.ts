import { describe, expect, it } from "vitest";
import type { ChatMessage, RuntimeEvent, RuntimeMetadata, RuntimeSlashCommand } from "@orbis/protocol";
import {
  BOT_FOREMAN_SESSION_FEATURES,
  STANDARD_SESSION_FEATURES,
  applySessionCapabilitiesPolicy,
  applySessionMetadataPolicy,
  createStandardSessionProfile,
  filterMessageForSessionProfile,
  normalizeBackgroundAssistantText,
  resolveSessionFeatures,
  shouldForwardSessionEvent,
  type SessionProfile,
} from "./session-profile.js";

function sampleMetadata(): RuntimeMetadata {
  return {
    runtimeId: "agy:native-1",
    sessionId: "agy:native-1",
    name: "Antigravity CLI",
    cwd: "/tmp/work",
    hostname: "host-a",
    status: "idle",
    sessionGraphSync: true,
    sessionLeafId: "agy-entry:1",
    contextUsage: { tokens: 1200, contextWindow: 128_000, percent: 0.9375 },
    steerSupported: true,
  };
}

describe("SessionProfile policy filters (ADR-0115)", () => {
  // Standard profile preserves all metadata fields, commands, and events.
  it("preserves standard session metadata, commands, and events unchanged", () => {
    const profile = createStandardSessionProfile();
    expect(profile.features).toEqual(STANDARD_SESSION_FEATURES);
    expect(profile.features).toMatchObject({ toolCalls: true, thinkingBlocks: true, toolContentOnDemand: true, backgroundTasks: true, turnFileChanges: true });
    const meta = sampleMetadata();
    expect(applySessionMetadataPolicy(meta, profile)).toEqual(meta);

    const commands: RuntimeSlashCommand[] = [
      { name: "model", source: "builtin" },
      { name: "clear", source: "builtin" },
      { name: "runtime.close", source: "builtin", closeGeneration: "g1" },
    ];
    expect(applySessionCapabilitiesPolicy(commands, profile)).toEqual(commands);
    expect(
      shouldForwardSessionEvent(
        { type: "execution.tasks", tasks: { availability: "ready", items: [], truncated: false } },
        profile,
      ),
    ).toBe(true);
    expect(
      shouldForwardSessionEvent(
        { type: "execution.activity", compaction: "unavailable", retry: "unavailable" },
        profile,
      ),
    ).toBe(true);
  });

  // Bot foreman profile strips workingBranch, hides runtime.close, filters slash commands to allowlist, and keeps contextUsage + skills.
  it("applies BOT_FOREMAN_SESSION_FEATURES defaults and overlays cleanly", () => {
    const profile: SessionProfile = {
      role: "bot_foreman",
      publicRuntimeId: "orbis-bot:alpha",
      features: BOT_FOREMAN_SESSION_FEATURES,
      metadataOverlay: (meta) => ({
        ...meta,
        runtimeId: "orbis-bot:alpha",
        sessionId: "orbis-bot:alpha",
        name: "Alpha",
        botRole: "foreman",
      }),
      capabilitiesOverlay: (cmds) => [
        ...cmds,
        { name: "skill:daily", description: "Daily check", source: "skill" },
      ],
    };

    const filteredMeta = applySessionMetadataPolicy(sampleMetadata(), profile);
    expect(filteredMeta.runtimeId).toBe("orbis-bot:alpha");
    expect(filteredMeta.botRole).toBe("foreman");
    expect(filteredMeta.contextUsage).toEqual({ tokens: 1200, contextWindow: 128_000, percent: 0.9375 });
    expect(profile.features).toMatchObject({ workingBranch: false, toolCalls: false, thinkingBlocks: false, toolContentOnDemand: false,
      backgroundTasks: false, turnFileChanges: false, executionActivity: true, richInteractions: true, contextUsage: true,
      wireSegmentation: true, artifactsAndThumbnails: true, autoApproveOrbisMcp: true });

    const commands: RuntimeSlashCommand[] = [
      { name: "model", source: "builtin" },
      { name: "thinking", source: "builtin" },
      { name: "compact", source: "builtin" },
      { name: "clear", source: "builtin" },
      { name: "logout", source: "builtin" },
      { name: "runtime.close", source: "builtin", closeGeneration: "g1" },
    ];
    const filteredCmds = applySessionCapabilitiesPolicy(commands, profile);
    expect(filteredCmds.map((c) => c.name)).toEqual(["model", "thinking", "compact", "skill:daily"]);
  });

  it("filters private Bot blocks without modifying ordinary sessions or the original message", () => {
    const bot: SessionProfile = { role: "bot_foreman", features: BOT_FOREMAN_SESSION_FEATURES };
    const standard = createStandardSessionProfile();
    const raw: ChatMessage = { messageId: "a", role: "assistant", timestamp: 1, content: [
      { type: "thinking", text: "private" }, { type: "tool_call", toolCallId: "t", toolName: "read" },
      { type: "text", text: "[[SILENT]] 交付" },
    ] };
    expect(filterMessageForSessionProfile(raw, bot)?.content).toEqual([{ type: "text", text: "交付" }]);
    expect(filterMessageForSessionProfile({ ...raw, role: "tool" }, bot)).toBeNull();
    expect(filterMessageForSessionProfile(raw, standard)).toBe(raw);
    expect(raw.content).toHaveLength(3);
    expect(normalizeBackgroundAssistantText("  [[SILENT]] \n")).toBeNull();
    expect(normalizeBackgroundAssistantText("  ")).toBeNull();
    const event = { type: "tool.activity" } as RuntimeEvent;
    expect(shouldForwardSessionEvent(event, standard)).toBe(true);
    expect(shouldForwardSessionEvent(event, bot)).toBe(false);
  });

  // Explicit feature overrides suppress contextUsage, backgroundTasks, and executionActivity when toggled off.
  it("suppresses optional metadata fields and runtime events when feature flags are disabled", () => {
    const restricted: SessionProfile = {
      role: "bot_foreman",
      publicRuntimeId: "orbis-bot:restricted",
      features: resolveSessionFeatures(BOT_FOREMAN_SESSION_FEATURES, {
        contextUsage: false,
        backgroundTasks: false,
        executionActivity: false,
        nativeSlashCommands: false,
        historyTree: false,
        turnFileChanges: false,
      }),
    };

    const meta = applySessionMetadataPolicy(sampleMetadata(), restricted);
    expect(meta.contextUsage).toBeUndefined();

    const cmds = applySessionCapabilitiesPolicy(
      [
        { name: "model", source: "builtin" },
        { name: "tree", source: "builtin" },
        { name: "runtime.close", source: "builtin", closeGeneration: "g1" },
      ],
      restricted,
    );
    expect(cmds).toEqual([]);

    // historyTree: false alone filters /tree even when nativeSlashCommands is true without an allowlist.
    const noTreeProfile: SessionProfile = {
      role: "standard",
      features: resolveSessionFeatures(STANDARD_SESSION_FEATURES, { historyTree: false, turnFileChanges: false }),
    };
    const noTreeCmds = applySessionCapabilitiesPolicy(
      [
        { name: "model", source: "builtin" },
        { name: "tree", source: "builtin" },
      ],
      noTreeProfile,
    );
    expect(noTreeCmds.map((c) => c.name)).toEqual(["model"]);

    const taskEvent: RuntimeEvent = {
      type: "execution.tasks",
      tasks: { availability: "ready", items: [], truncated: false },
    };
    const activityEvent: RuntimeEvent = { type: "execution.activity", compaction: "unavailable", retry: "unavailable" };
    const changesEvent: RuntimeEvent = {
      type: "session.changes.failed",
      requestId: "req-1",
      runtimeId: "orbis-bot:restricted",
      reason: "unavailable",
    };
    const turnEvent: RuntimeEvent = { type: "turn.started", turnId: "t1", startedAt: 1 };
    expect(shouldForwardSessionEvent(taskEvent, restricted)).toBe(false);
    expect(shouldForwardSessionEvent(activityEvent, restricted)).toBe(false);
    expect(shouldForwardSessionEvent(changesEvent, restricted)).toBe(false);
    expect(shouldForwardSessionEvent(changesEvent, noTreeProfile)).toBe(false);
    expect(shouldForwardSessionEvent(turnEvent, restricted)).toBe(true);
  });
});
