import { describe, expect, it } from "vitest";
import { BotCollabGroupSchema, type BotDispatchItem } from "@orbis/protocol";
import { dispatchTopology } from "./bot-dispatch-topology.js";

function task(id: string, createdAt = 100): BotDispatchItem {
  return { id, title: "same", repoPath: "/repo", cwd: "/repo", agentKind: "codex", createdAt, updatedAt: 100,
    status: "completed", sessionId: `s-${id}`, runtimeId: null, pendingPrompt: null, summary: null, branch: null };
}

describe("snapshot-only dispatch topology", () => {
  const a = task("a"), b = task("b"), c = task("c"), d = task("d");
  const links = { b: { afterIds: ["a"] }, c: { afterIds: ["a"] }, d: { afterIds: ["b", "c", "b"] } };
  it("derives a DAG from all parents, independent of item ordering and common titles, times and paths", () => {
    const graph = dispatchTopology([d, task("other"), c, a, b], [], [], links, 16)[0]!;
    expect(graph.edges).toHaveLength(4);
    expect(graph.nodes.map(n => [n.itemId, n.layer])).toEqual([["a", 0], ["b", 1], ["c", 1], ["d", 2]]);
    expect(dispatchTopology([a, b, c, d], [], [], links, 16)).toEqual([graph]);
    expect(dispatchTopology([a, b], [], [], {}, 16)).toEqual([]);
    expect(dispatchTopology([a, b], [], [], links, 0)).toEqual([]);
    expect(BotCollabGroupSchema.parse(graph)).toEqual(graph);
  });
  it("does not guess a missing parent, trust ambiguous identities, cross project scope or draw cycles", () => {
    const join = { d: links.d };
    for (const items of [[d, b], [b, b, c, d], [b, d, { ...c, repoPath: "/other" }],
      [b, d, { ...c, origin: "watched" as const }], [b, d, { ...c, pipelineGroupId: "absent" }]]) {
      expect(dispatchTopology(items, [], [], join, 16)).toEqual([]);
    }
    expect(dispatchTopology([a, b], [], [], { a: { afterIds: ["b"] }, b: links.b }, 16)).toEqual([]);
    expect(dispatchTopology([c, d], [], [], links, 16)).toEqual([]);
  });
  it("extends a native canvas without changing the original graph, controls or scheduling identity", () => {
    const owner = dispatchTopology([a, b], [], [], links, 16)[0]!;
    owner.groupId = "original";
    for (const node of owner.nodes) {
      node.nodeId = node.itemId!;
      node.dependsOn = node.dependsOn.map(id => id.slice("dispatch:".length));
    }
    Object.assign(owner.edges[0]!, { fromNodeId: "a", toNodeId: "b" });
    const saved = structuredClone(owner);
    const members = [a, b].map(i => ({ ...i, pipelineGroupId: owner.groupId }));
    const result = dispatchTopology([...members, c, d], [owner], [], links, 16);
    expect(result).toHaveLength(1);
    expect(result[0]?.groupId).toBe(owner.groupId);
    expect(result[0]?.edges).toHaveLength(4);
    expect(result[0]?.nodes.at(-1)?.dependsOn).toEqual(["b", "dispatch:c"]);
    expect(owner).toEqual(saved);
    expect(c.pipelineGroupId).toBeUndefined();
  });
  it("does not clip a graph into a false strict-protocol history", () => {
    const all = Array.from({ length: 17 }, (_, index) => task(`n${index}`));
    const links = Object.fromEntries(all.slice(1).map(i => [i.id, { afterIds: ["n0"] }]));
    expect(dispatchTopology(all.slice(0, 16), [], [], links, 16)[0]?.nodes).toHaveLength(16);
    expect(dispatchTopology(all, [], [], links, 16)).toEqual([]);
  });
});
