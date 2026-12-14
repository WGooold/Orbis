import { describe, expect, it } from "vitest";
import type { BotDispatchItem } from "@orbis/protocol";
import { buildBotTopologyGroups, type TopologyItemMetaHint } from "./bot-topology.js";

function makeItem(overrides: Partial<BotDispatchItem> & { id: string }): BotDispatchItem {
  return {
    title: `Task ${overrides.id}`,
    repoPath: "/repo",
    cwd: "/repo/.worktrees/wt-1",
    branch: "orbis-wt-1",
    agentKind: "codex",
    sessionId: `sess-${overrides.id}`,
    runtimeId: `rt-${overrides.id}`,
    status: "completed",
    summary: null,
    pendingPrompt: null,
    createdAt: 1000,
    updatedAt: 1000,
    origin: "dispatched",
    round: 1,
    ...overrides,
  };
}

describe("buildBotTopologyGroups", () => {
  it("keeps a single dispatched item standalone", () => {
    const a = makeItem({ id: "a", status: "running" });
    expect(buildBotTopologyGroups([a], {})).toEqual([]);
  });

  it("automatically groups an implementer and a subsequent reviewer sharing an isolated worktree", () => {
    const impl = makeItem({
      id: "impl",
      title: "实现登录模块",
      cwd: "/repo/.worktrees/feat-login",
      branch: "feat/login",
      agentKind: "claude",
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
    });
    const review = makeItem({
      id: "rev",
      title: "独立审查登录模块",
      cwd: "/repo/.worktrees/feat-login",
      branch: null,
      agentKind: "codex",
      status: "running",
      createdAt: 3000,
      updatedAt: 3500,
    });
    const meta: Record<string, TopologyItemMetaHint> = {
      rev: { readOnly: true },
    };

    const groups = buildBotTopologyGroups([review, impl], meta);
    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    expect(g.groupId).toBe("dispatch:impl");
    expect(g.title).toBe("实现登录模块");
    expect(g.mode).toBe("review_loop");
    expect(g.status).toBe("running");
    expect(g.nodes).toHaveLength(2);
    expect(g.nodes[0]).toMatchObject({
      nodeId: "dispatch:impl",
      itemId: "impl",
      role: "implementer",
      layer: 0,
      dependsOn: [],
    });
    expect(g.nodes[1]).toMatchObject({
      nodeId: "dispatch:rev",
      itemId: "rev",
      role: "reviewer",
      readOnly: true,
      layer: 1,
      dependsOn: ["dispatch:impl"],
    });
    expect(g.edges).toEqual([
      {
        fromNodeId: "dispatch:impl",
        toNodeId: "dispatch:rev",
        kind: "depends_on",
        active: true,
      },
    ]);
  });

  it("does not falsely group unrelated items running in the main repo without relatedItemIds", () => {
    const a = makeItem({ id: "a", cwd: "/repo", branch: null, createdAt: 1000 });
    const b = makeItem({ id: "b", cwd: "/repo", branch: null, createdAt: 2000 });
    expect(buildBotTopologyGroups([a, b], { b: { readOnly: true } })).toEqual([]);
  });

  it("groups items via explicit relatedItemIds and relation even in main repo or separate worktrees", () => {
    const impl = makeItem({ id: "impl", cwd: "/repo", branch: null, createdAt: 1000, updatedAt: 1500 });
    const rev = makeItem({ id: "rev", cwd: "/repo", branch: null, status: "needs_you", createdAt: 2000, updatedAt: 2500 });
    const meta: Record<string, TopologyItemMetaHint> = {
      rev: { relatedItemIds: ["impl"], relation: "review", readOnly: true },
    };

    const groups = buildBotTopologyGroups([impl, rev], meta);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.status).toBe("needs_you");
    expect(groups[0]!.mode).toBe("review_loop");
    expect(groups[0]!.nodes.map((n) => [n.itemId, n.layer, n.role])).toEqual([
      ["impl", 0, "implementer"],
      ["rev", 1, "reviewer"],
    ]);
  });

  it("places compare peers in the same layer without triggering legacy race-winner dock prompts", () => {
    const a = makeItem({ id: "a", cwd: "/repo/.worktrees/opt-a", agentKind: "claude", createdAt: 1000, updatedAt: 2000 });
    const b = makeItem({ id: "b", cwd: "/repo/.worktrees/opt-b", agentKind: "codex", createdAt: 1001, updatedAt: 2001 });
    const groups = buildBotTopologyGroups([a, b], {
      b: { relatedItemIds: ["a"], relation: "compare" },
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.mode).toBe("graph");
    expect(groups[0]!.nodes.every((n) => n.layer === 0 && n.role === "implementer")).toBe(true);
    expect(groups[0]!.edges).toEqual([]);
  });

  it("ignores watched external sessions and handles cycles safely", () => {
    const watched = makeItem({ id: "w", origin: "watched", cwd: "/repo/.worktrees/wt-1", createdAt: 500 });
    const a = makeItem({ id: "a", cwd: "/repo/.worktrees/wt-1", createdAt: 1000 });
    const b = makeItem({ id: "b", cwd: "/repo/.worktrees/wt-1", createdAt: 2000 });
    const groups = buildBotTopologyGroups([watched, a, b], {
      a: { relatedItemIds: ["b"], relation: "followup" },
      b: { relatedItemIds: ["a"], relation: "followup" },
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.nodes.map((n) => n.itemId).sort()).toEqual(["a", "b"]);
  });
});
