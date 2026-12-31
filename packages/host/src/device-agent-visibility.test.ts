import { describe, expect, it } from "vitest";
import { DEVICE_FEATURE_EXT_AGENTS, DEVICE_FEATURE_GEMINI_WEB, type AgentSessionSummary, type CatalogQueryRequest, type HostCatalogState } from "@orbis/protocol";
import { AgentStateRegistry } from "./agent-state-registry.js";
import { CompactStateModel } from "./compact-state-model.js";
import { agentViews, allowsAgent, allowsAgentRequest, deviceAgentView, hiddenKinds, policyAgentViews, projectAgentMessage, projectBackendDomain } from "./device-agent-visibility.js";
import { HostStateFacts } from "./host-state-facts.js";

const kinds = ["pi", "dshDesktop", "kimiCode", "kimiCodeDesktop", "openclaw", "hermes", "agy", "agyDesktop", "geminiWeb", "ext.demo"] as const;
const row = (index: number): AgentSessionSummary => {
  const agentKind = kinds[index % kinds.length]!;
  const sessionId = agentKind.startsWith("ext.") ? `${agentKind}:s${index}` : `s${index}`;
  return { agentKind, sessionId,
    cwd: `/isolated/${index % 6}`, hostname: "fixture", createdAt: 1, modifiedAt: 200 - index, messageCount: 0, firstMessage: "a".repeat(900) };
};

describe("KIMI-06 negotiated device projections", () => {
  it("isolates Kimi Web and Desktop sessions and requests by their declared features", () => {
    const webOnly = deviceAgentView(new Set(["agent.kimiCode"]));
    const both = deviceAgentView(new Set(["agent.kimiCode", "agent.kimiCodeDesktop"]));
    const web = { agentKind: "kimiCode", runtimeId: "kimi-code:web-root:session_one", sessionId: "kimi-code:web-root:session_one" };
    const desktop = { agentKind: "kimiCodeDesktop", runtimeId: "kimi-code-desktop:desktop-root:session_one", sessionId: "kimi-code-desktop:desktop-root:session_one" };
    expect(allowsAgentRequest(webOnly, { type: "session.activate", target: { type: "resume", ...web } })).toBe(true);
    expect(allowsAgentRequest(webOnly, { type: "session.activate", target: { type: "resume", ...desktop } })).toBe(false);
    expect(allowsAgentRequest(both, { type: "session.activate", target: { type: "resume", ...desktop } })).toBe(true);
    expect(projectAgentMessage(webOnly, { type: "runtime.online", runtime: desktop })).toBeUndefined();
    expect(projectAgentMessage(both, { type: "runtime.online", runtime: desktop })).toEqual({ type: "runtime.online", runtime: desktop });
  });

  it("keeps negotiated snapshot projections, compact baselines, query totals and continuation cursors separate", () => {
    const scope = { kind: "host" } as const;
    const registry = new AgentStateRegistry();
    const facts = new HostStateFacts({ registry });
    const projection = (view: (typeof agentViews)[number], value: unknown) => facts.hiddenCatalog(value as Record<string, unknown>, hiddenKinds(view));
    const compact = new CompactStateModel(registry, value => new Map(agentViews.filter(view => view !== 0).map(view => [view, projection(view, value)])));
    compact.ensure(scope);
    const all = Array.from({ length: 120 }, (_, index) => row(index));
    const commit = (sessions: AgentSessionSummary[]) => facts.catalog({ totalSessions: sessions.length, truncated: false, sessions,
      backends: kinds.map(kind => ({ kind, ready: true, complete: true, sessions: sessions.filter(item => item.agentKind === kind).length, elapsedMs: 1 })) });
    commit(all);
    const known = compact.registry.read<HostCatalogState>(scope, "catalog")!;
    const request: CatalogQueryRequest = { type: "session.catalog.query", requestId: "query", format: "v1", cursor: null, limit: 1,
      query: { text: "", agentKind: null, archived: false, provider: "all" } };
    for (const view of agentViews) {
      const visible = all.filter(item => allowsAgent(view, item.agentKind));
      const header = projection(view, known.value) as HostCatalogState;
      expect(header.totalSessions).toBe(visible.length);
      const catalog = facts.catalogRange({ limit: 1 }, hiddenKinds(view));
      const query = facts.catalogQuery(request, hiddenKinds(view));
      expect(query.page.totalSessions).toBe(visible.length);
      expect(query.directoryCount).toBe(new Set(visible.map(item => item.cwd)).size);
      const maxView = agentViews[agentViews.length - 1]!;
      const crossViews = new Set<number>([0, maxView, (~view) & maxView]);
      for (let bit = 1; bit <= maxView; bit <<= 1) crossViews.add(view ^ bit);
      crossViews.delete(view);
      for (const other of crossViews) {
        expect(facts.catalogRange({ cursor: catalog.nextCursor }, hiddenKinds(other)).error).toBe("invalid_cursor");
        expect(facts.catalogQuery({ ...request, cursor: query.page.nextCursor }, hiddenKinds(other)).page.error).toBe("invalid_cursor");
      }
      const collected = [...header.sessions!];
      for (let cursor = header.nextCursor; cursor;) {
        const page = facts.catalogRange({ cursor, limit: 5 }, hiddenKinds(view));
        expect(page).toMatchObject({ offset: collected.length, totalSessions: visible.length, complete: true });
        collected.push(...page.sessions); cursor = page.nextCursor;
      }
      expect(collected).toEqual(visible);
    }
    commit(all.slice(1));
    for (const view of agentViews) {
      const retained = compact.catalogBaseline(known.modelEpoch, known.revision, view)!;
      expect(retained.value).toMatchObject({ totalSessions: all.filter(item => allowsAgent(view, item.agentKind)).length });
      const cursor = (retained.value as HostCatalogState).nextCursor;
      expect(facts.catalogRange({ cursor }, hiddenKinds(view)).error).toBe("snapshot_changed");
    }
    compact.close();
  }, 30_000);

  it("projects Host-disabled sources even for released clients without a feature declaration", () => {
    const disabled = new Set(["dsh", "codex"] as const);
    const view = deviceAgentView(undefined, disabled);
    expect(hiddenKinds(view)).toEqual(expect.arrayContaining(["dsh", "codex"]));
    expect(policyAgentViews(disabled)).toContain(view);
    expect(policyAgentViews(disabled).length).toBeLessThanOrEqual(agentViews.length + 1);
    expect(allowsAgentRequest(view, { type: "session.activate", target: { type: "resume", sessionId: "dsh:cached" } })).toBe(false);
    expect(allowsAgentRequest(view, { type: "runtime.command", runtimeId: "codex:cached" })).toBe(false);
    expect(projectAgentMessage(view, { type: "device.ready", agents: ["pi", "codex", "dsh"], runtimes: [{ runtimeId: "dsh:cached" }] }))
      .toMatchObject({ agents: ["pi"], runtimes: [] });
  });

  it("rejects envelope identities without filtering the user's text", () => {
    const runtimeId = "kimi-code:fixture:session_one";
    for (const message of [
      { type: "session.activate", target: { type: "resume", sessionId: runtimeId } },
      { type: "session.activate", target: { type: "new", agentKind: "kimiCode", cwd: "/test" } },
      { type: "session.catalog.query", query: { agentKind: "kimiCode" } },
      { type: "file.upload.init", runtimeId },
      { type: "runtime.command", runtimeId: "other", command: { sessionId: runtimeId } },
      { type: "agent.state.request", agentKind: "kimiCode", sessionId: runtimeId },
      { type: "diagnostics.request", agentKind: "kimiCode" },
      { type: "transport.fields.read", backend: "kimiCode" },
    ]) expect(allowsAgentRequest(3, message)).toBe(false);
    expect(allowsAgentRequest(3, { type: "runtime.command", runtimeId: "pi", command: { type: "user_message", text: runtimeId } })).toBe(true);
    expect(projectAgentMessage(1, { type: "runtime.online", runtime: { runtimeId } })).toBeUndefined();
    expect(projectAgentMessage(1, { type: "session.archive.changed", agentKind: "kimiCode", sessionId: runtimeId })).toBeUndefined();
    expect(projectAgentMessage(1, { type: "notifications.snapshot", runtimeId })).toBeUndefined();
  });

  it("filters disallowed worker schedules and gates schedule agentKind on host.bot.snapshot and host.bot.control", () => {
    const noAgyView = deviceAgentView(new Set([]));
    const withAgyView = deviceAgentView(new Set(["agent.agy"]));

    expect(
      allowsAgentRequest(noAgyView, {
        type: "host.bot.control",
        action: "upsert_schedule",
        schedule: { name: "AGY worker", triggerKind: "recurring", actionKind: "worker", agentKind: "agy" },
      }),
    ).toBe(false);
    expect(
      allowsAgentRequest(withAgyView, {
        type: "host.bot.control",
        action: "upsert_schedule",
        schedule: { name: "AGY worker", triggerKind: "recurring", actionKind: "worker", agentKind: "agy" },
      }),
    ).toBe(true);

    const projected = projectAgentMessage(noAgyView, {
      type: "host.bot.snapshot",
      snapshot: {
        availableAgents: ["codex", "agy"],
        items: [],
        runningCount: 0,
        needsYouCount: 0,
        schedules: [
          { id: "s-codex", actionKind: "worker", agentKind: "codex" },
          { id: "s-agy-worker", actionKind: "worker", agentKind: "agy" },
          { id: "s-foreman-agy", actionKind: "foreman", agentKind: "agy" },
          { id: "s-cmd", actionKind: "command", agentKind: null },
        ],
      },
    }) as { snapshot: { schedules: Array<Record<string, unknown>> } };

    expect(projected.snapshot.schedules).toEqual([
      { id: "s-codex", actionKind: "worker", agentKind: "codex" },
      { id: "s-foreman-agy", actionKind: "foreman" },
      { id: "s-cmd", actionKind: "command", agentKind: null },
    ]);
  });
});

describe("ADR-0064 Gemini Web negotiated projections", () => {
  it("keeps Gemini Web fields, kinds, sessions, and runtimes out of released-client views", () => {
    const legacyView = deviceAgentView(new Set());
    const runtimeId = "gemini-web:chrome-profile:session_123";
    const ready = projectAgentMessage(legacyView, {
      type: "device.ready",
      agents: ["pi", "geminiWeb"],
      launchableAgents: ["geminiWeb"],
      runtimes: [{ runtimeId, sessionId: runtimeId, agentKind: "geminiWeb" }],
      geminiWeb: { state: "attached" },
    }) as Record<string, unknown>;
    const sessionList = projectAgentMessage(legacyView, {
      type: "session.list.result",
      sessions: [{ agentKind: "geminiWeb", sessionId: runtimeId, cwd: "/private/project" }],
      currentProviders: [{ agentKind: "geminiWeb", provider: "geminiWeb" }],
    }) as Record<string, unknown>;
    const backendDomain = projectBackendDomain(legacyView, "backends", {
      agents: ["pi", "geminiWeb"],
      launchableAgents: ["geminiWeb"],
      backends: [{ kind: "geminiWeb", agentKind: "geminiWeb", runtimeId }],
      geminiWeb: { state: "attached" },
    }) as Record<string, unknown>;

    expect(ready).not.toHaveProperty("geminiWeb");
    expect(ready.agents).toEqual(["pi"]);
    expect(ready.launchableAgents).toEqual([]);
    expect(ready.runtimes).toEqual([]);
    expect(sessionList.sessions).toEqual([]);
    expect(sessionList.currentProviders).toEqual([]);
    expect(backendDomain).not.toHaveProperty("geminiWeb");
    expect(backendDomain.agents).toEqual(["pi"]);
    expect(backendDomain.launchableAgents).toEqual([]);
    expect(backendDomain.backends).toEqual([]);
    expect(JSON.stringify({ ready, sessionList, backendDomain })).not.toContain("gemini-web:");
    expect(allowsAgentRequest(legacyView, {
      type: "session.activate",
      target: { type: "resume", agentKind: "geminiWeb", sessionId: runtimeId },
    })).toBe(false);
  });

  it("preserves Gemini Web visibility when the device negotiates its feature", () => {
    const featureView = deviceAgentView(new Set([DEVICE_FEATURE_GEMINI_WEB]));
    const runtimeId = "gemini-web:chrome-profile:session_123";
    const ready = {
      type: "device.ready",
      agents: ["pi", "geminiWeb"],
      launchableAgents: ["geminiWeb"],
      runtimes: [{ runtimeId, sessionId: runtimeId, agentKind: "geminiWeb" }],
      geminiWeb: { state: "attached" },
    };
    expect(allowsAgent(featureView, "geminiWeb")).toBe(true);
    expect(projectAgentMessage(featureView, ready)).toEqual(ready);
    expect(projectAgentMessage(featureView, {
      type: "session.list.result",
      sessions: [{ agentKind: "geminiWeb", sessionId: runtimeId }],
      currentProviders: [{ agentKind: "geminiWeb", provider: "geminiWeb" }],
    })).toMatchObject({ sessions: [{ sessionId: runtimeId }], currentProviders: [{ agentKind: "geminiWeb" }] });
    expect(projectBackendDomain(featureView, "backends", {
      agents: ["geminiWeb"],
      launchableAgents: ["geminiWeb"],
      backends: [{ kind: "geminiWeb", agentKind: "geminiWeb", runtimeId }],
      geminiWeb: { state: "attached" },
    })).toMatchObject({ agents: ["geminiWeb"], launchableAgents: ["geminiWeb"], geminiWeb: { state: "attached" } });
    expect(allowsAgentRequest(featureView, {
      type: "session.activate",
      target: { type: "resume", agentKind: "geminiWeb", sessionId: runtimeId },
    })).toBe(true);
  });

  it("isolates ext.<slug> agents, customAgents metadata, and runtimes behind agent.ext.v1", () => {
    const legacyView = deviceAgentView(new Set(["agent.agy", DEVICE_FEATURE_GEMINI_WEB]));
    const extView = deviceAgentView(new Set(["agent.agy", DEVICE_FEATURE_GEMINI_WEB, DEVICE_FEATURE_EXT_AGENTS]));
    const extRuntime = { runtimeId: "ext.demo:s1", sessionId: "ext.demo:s1", agentKind: "ext.demo" as const };
    expect(allowsAgentRequest(legacyView, { type: "session.activate", target: { type: "new", agentKind: "ext.demo", cwd: "/tmp" } })).toBe(false);
    expect(allowsAgentRequest(legacyView, { type: "session.activate", target: { type: "resume", sessionId: "ext.demo:s1" } })).toBe(false);
    expect(allowsAgentRequest(extView, { type: "session.activate", target: { type: "new", agentKind: "ext.demo", cwd: "/tmp" } })).toBe(true);
    expect(allowsAgentRequest(extView, { type: "session.activate", target: { type: "resume", sessionId: "ext.demo:s1" } })).toBe(true);

    const ready = {
      type: "device.ready",
      agents: ["pi", "geminiWeb", "ext.demo"],
      launchableAgents: ["pi", "geminiWeb", "ext.demo"],
      runtimes: [{ runtimeId: "pi:1" }, extRuntime],
      customAgents: [{ slug: "demo", kind: "ext.demo", title: "Demo", shortTitle: "Demo", monogram: "DE", lightHex: "#111111", darkHex: "#EEEEEE", variantBadge: "web", transport: "acp-ws", viewOnlyClose: true }],
    };
    const projectedLegacy = projectAgentMessage(legacyView, ready) as Record<string, unknown>;
    expect(projectedLegacy.agents).toEqual(["pi", "geminiWeb"]);
    expect(projectedLegacy.launchableAgents).toEqual(["pi", "geminiWeb"]);
    expect(projectedLegacy.runtimes).toEqual([{ runtimeId: "pi:1" }]);
    expect(projectedLegacy).not.toHaveProperty("customAgents");
    expect(projectAgentMessage(legacyView, { type: "runtime.online", runtime: extRuntime })).toBeUndefined();

    const projectedExt = projectAgentMessage(extView, ready) as Record<string, unknown>;
    expect(projectedExt.agents).toEqual(["pi", "geminiWeb", "ext.demo"]);
    expect(projectedExt.customAgents).toHaveLength(1);
    expect(projectAgentMessage(extView, { type: "runtime.online", runtime: extRuntime })).toEqual({ type: "runtime.online", runtime: extRuntime });
  });
});
