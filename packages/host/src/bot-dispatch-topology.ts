import { BotCollabGroupSchema, type BotCollabGroup, type BotCollabNode, type BotCollabVerdict, type BotDispatchItem } from "@orbis/protocol";
import { computeTopologicalLayersAndAncestors, refreshEdgeActivity } from "./bot-collab.js";
import type { QueuedDispatchSpec } from "./bot-manager.js";

/** Host-private facts. Never copy these records into dispatch items on the wire. */
export type DispatchLink = {
  afterIds: string[];
  dependencyKind?: "relay" | "review";
  verdict?: BotCollabVerdict;
  reviewHead?: string;
};

export function validParents(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === "string" && id.trim() && id.length <= 128);
}

export function dispatchLink(source: DispatchLink): DispatchLink {
  return { afterIds: [...new Set(source.afterIds)], dependencyKind: source.dependencyKind ?? "relay" };
}

/** Build components by identity only. Native nodes remain owned by their scheduler;
 * virtual node/group IDs are reserved and exist only in a snapshot. */
export function dispatchTopology(items: BotDispatchItem[], groups: BotCollabGroup[], queued: QueuedDispatchSpec[],
  links: Record<string, DispatchLink>, maxGroups: number): BotCollabGroup[] {
  const byId = new Map<string, BotDispatchItem | QueuedDispatchSpec>();
  const ambiguous = new Set<string>();
  for (const task of [...items, ...queued]) {
    if (byId.has(task.id)) ambiguous.add(task.id);
    byId.set(task.id, task);
  }
  const owners = new Map<string, BotCollabGroup>();
  for (const group of groups) for (const node of group.nodes) {
    if (!node.itemId) continue;
    if (owners.has(node.itemId)) ambiguous.add(node.itemId);
    owners.set(node.itemId, group);
  }
  for (const task of items) {
    if (task.origin === "watched" || (task.pipelineGroupId && task.pipelineGroupId !== owners.get(task.id)?.groupId)) {
      ambiguous.add(task.id);
    }
  }
  const neighbors = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    if (!neighbors.has(a)) neighbors.set(a, new Set());
    neighbors.get(a)!.add(b);
  };
  // A real graph can have multiple roots. Connect them for membership only, never as edges.
  for (const group of groups) {
    const ids = group.nodes.flatMap(n => n.itemId && byId.has(n.itemId) && !ambiguous.has(n.itemId) ? [n.itemId] : []);
    for (const id of ids) { connect(id, ids[0]!); connect(ids[0]!, id); }
  }
  const dependencies = new Map<string, string[]>();
  for (const [id, task] of byId) {
    const link = "afterIds" in task ? task : links[id];
    if (!link || !validParents(link.afterIds) || ambiguous.has(id)) continue;
    const parents = [...new Set(link.afterIds)];
    if (parents.some(p => ambiguous.has(p) || byId.get(p)?.repoPath !== task.repoPath || p === id)) continue;
    dependencies.set(id, parents);
    for (const p of parents) { connect(id, p); connect(p, id); }
  }
  const result = [...groups];
  const generated: BotCollabGroup[] = [];
  const seen = new Set<string>();
  for (const start of dependencies.keys()) {
    if (seen.has(start)) continue;
    const ids = new Set([start]);
    for (const id of ids) {
      seen.add(id);
      for (const next of neighbors.get(id) ?? []) ids.add(next);
    }
    const native = new Set([...ids].flatMap(id => owners.get(id) ?? []));
    // Never subsume two independent sets of orchestration controls under one ID.
    if (native.size > 1) continue;
    const [owner] = native;
    if (owner && (owner.status === "cancelled" || owner.repoPath !== byId.get(start)!.repoPath)) continue;
    const tasks = [...ids].map(id => byId.get(id)!);
    // Ordering is only for a stable label/key after membership is known.
    tasks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const anchor = tasks.find(t => !dependencies.has(t.id));
    if (!anchor) continue;
    const groupId = owner?.groupId ?? `dispatch:${anchor.id}`;
    if (!owner && groups.some(g => g.groupId === groupId)) continue;
    const nodes = owner?.nodes.map(n => ({ ...n, dependsOn: [...n.dependsOn] })) ?? [];
    const edges = owner?.edges.map(e => ({ ...e })) ?? [];
    const nodeId = (id: string) => owner?.nodes.find(n => n.itemId === id)?.nodeId ?? `dispatch:${id}`;
    for (const task of tasks) {
      if (owners.has(task.id)) continue;
      const item = "status" in task ? task : undefined;
      const link = "afterIds" in task ? task : links[task.id];
      const review = link?.dependencyKind === "review";
      const node: BotCollabNode = {
        nodeId: nodeId(task.id), itemId: item?.id ?? null, title: task.title,
        role: review ? "reviewer" : "implementer", agentKind: task.agentKind,
        status: item?.status ?? "queued", layer: 0, dependsOn: [], joinMode: "all",
        branch: review && item ? byId.get(link.afterIds[0]!)?.branch ?? null : task.branch,
        cwd: item?.cwd ?? null, round: item?.round ?? 1,
        activitySummary: item?.activitySummary ?? null, activityLog: item?.activityLog ?? [], summary: item?.summary ?? null,
        ...(item?.diffAdditions !== undefined ? { diffAdditions: item.diffAdditions } : {}),
        ...(item?.diffDeletions !== undefined ? { diffDeletions: item.diffDeletions } : {}),
        ...(review ? { readOnly: true, verdict: links[task.id]?.verdict ?? null } : {}),
        updatedAt: item?.updatedAt ?? task.createdAt,
      };
      nodes.push(node);
    }
    for (const { id } of tasks) {
      const target = nodes.find(n => n.nodeId === nodeId(id))!;
      for (const parent of dependencies.get(id) ?? []) {
        const from = nodeId(parent);
        if (target.dependsOn.includes(from)) continue;
        target.dependsOn.push(from);
        edges.push({ fromNodeId: from, toNodeId: target.nodeId, kind: "depends_on" });
      }
    }
    if (new Set(nodes.map(n => n.nodeId)).size !== nodes.length || nodes.length > 16 || edges.length > 48) continue; // Never publish a clipped or invalid DAG.
    try {
      const { layers } = computeTopologicalLayersAndAncestors(nodes);
      for (const node of nodes) node.layer = layers.get(node.nodeId)!;
    } catch { continue; } // Inconsistent or cyclic legacy records are not evidence.
    nodes.sort((a, b) => a.layer - b.layer);
    const status = owner?.status === "needs_you" || nodes.some(n => n.status === "needs_you") ? "needs_you"
      : nodes.some(n => n.status === "running" || n.status === "queued") ? "running"
      : owner?.status === "failed" || nodes.some(n => n.status === "failed" || n.status === "rejected") ? "failed" : "completed";
    const group: BotCollabGroup = {
      ...(owner ?? { groupId, title: anchor.title, repoPath: anchor.repoPath, mode: "graph", createdAt: anchor.createdAt,
        maxRounds: 1, currentRound: 1, winnerNodeId: null, sharedArtifacts: [] }),
      status, nodes, edges, updatedAt: Math.max(owner?.updatedAt ?? 0, ...nodes.map(n => n.updatedAt)),
    };
    refreshEdgeActivity(group);
    if (!BotCollabGroupSchema.safeParse(group).success) continue;
    if (owner) result[result.indexOf(owner)] = group;
    else generated.push(group);
  }
  // Existing actionable groups always retain their slots. Unrepresented items remain standalone.
  return result.concat(generated.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, maxGroups - result.length)));
}
