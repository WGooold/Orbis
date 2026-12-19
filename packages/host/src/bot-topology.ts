import { resolve } from "node:path";
import {
  BotCollabGroupSchema,
  type BotCollabEdge,
  type BotCollabGroup,
  type BotCollabMode,
  type BotCollabNode,
  type BotCollabRole,
  type BotDispatchItem,
} from "@orbis/protocol";

export type TopologyRelation = "review" | "followup" | "compare";

export type TopologyItemMetaHint = {
  readOnly?: boolean;
  relatedItemIds?: string[];
  dependsOn?: string[];
  queuedDependsOn?: string[];
  relation?: TopologyRelation;
};

function normalizeDir(dir: string | null | undefined): string {
  const trimmed = dir?.trim();
  if (!trimmed) return "";
  try {
    return resolve(trimmed);
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function compareTasks(a: BotDispatchItem, b: BotDispatchItem): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function nodeIdFor(itemId: string): string {
  return `dispatch:${itemId}`;
}

/**
 * Pure, stateless read-only projection from visible dispatched items into `BotCollabGroup[]` (ADR-0114).
 * Groups items that either declare `relatedItemIds` or share an isolated worktree (`cwd !== repoPath`).
 * Singletons remain standalone workbench cards; only components with >= 2 visible items are projected.
 */
export function buildBotTopologyGroups(
  items: readonly BotDispatchItem[],
  itemMeta: Record<string, TopologyItemMetaHint | undefined>,
  maxGroups = 16,
): BotCollabGroup[] {
  if (maxGroups <= 0 || items.length < 2) return [];

  const dispatched = items.filter((item) => item.origin !== "watched");
  if (dispatched.length < 2) return [];

  const byId = new Map<string, BotDispatchItem>();
  for (const item of dispatched) {
    byId.set(item.id, item);
  }

  // Undirected adjacency for connected components
  const neighbors = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    if (a === b) return;
    if (!neighbors.has(a)) neighbors.set(a, new Set());
    if (!neighbors.has(b)) neighbors.set(b, new Set());
    neighbors.get(a)!.add(b);
    neighbors.get(b)!.add(a);
  };

  // Directed parent -> child dependencies (parentId list per child)
  const parentsOf = new Map<string, string[]>();
  const comparePeers = new Set<string>();

  const addParent = (childId: string, parentId: string) => {
    if (childId === parentId) return;
    const list = parentsOf.get(childId) ?? [];
    if (!list.includes(parentId)) list.push(parentId);
    parentsOf.set(childId, list);
    connect(parentId, childId);
  };

  // 1. Explicit relation / dependsOn links from dispatch_worker metadata
  const hasExplicitLinks = new Set<string>();
  for (const item of dispatched) {
    const meta = itemMeta[item.id];
    const validDepends = (meta?.dependsOn ?? []).filter((id) => id !== item.id && byId.has(id));
    for (const depId of validDepends) {
      hasExplicitLinks.add(item.id);
      addParent(item.id, depId);
    }
    const validRelated = (meta?.relatedItemIds ?? []).filter((id) => id !== item.id && byId.has(id));
    if (validRelated.length === 0) continue;
    hasExplicitLinks.add(item.id);
    if (meta?.relation === "compare") {
      comparePeers.add(item.id);
      for (const peerId of validRelated) {
        comparePeers.add(peerId);
        connect(peerId, item.id);
      }
    } else {
      for (const parentId of validRelated) {
        addParent(item.id, parentId);
      }
    }
  }

  // 2. Automatic shared-worktree inference when explicit links are absent
  const sortedByTime = [...dispatched].sort(compareTasks);
  for (let i = 0; i < sortedByTime.length; i++) {
    const item = sortedByTime[i]!;
    if (hasExplicitLinks.has(item.id)) continue;
    const itemCwd = normalizeDir(item.cwd);
    const itemRepo = normalizeDir(item.repoPath);
    if (!itemCwd || itemCwd === itemRepo) continue;

    let preferredImpl: BotDispatchItem | undefined;
    let latestSameWorktree: BotDispatchItem | undefined;
    for (let j = 0; j < i; j++) {
      const prev = sortedByTime[j]!;
      if (normalizeDir(prev.cwd) !== itemCwd) continue;
      latestSameWorktree = prev;
      if (!itemMeta[prev.id]?.readOnly) {
        preferredImpl = prev;
      }
    }
    const parent = preferredImpl ?? latestSameWorktree;
    if (parent) {
      addParent(item.id, parent.id);
    }
  }

  // 3. Extract connected components with >= 2 visible items
  const visited = new Set<string>();
  const groups: BotCollabGroup[] = [];

  for (const startItem of sortedByTime) {
    if (visited.has(startItem.id)) continue;
    if (!neighbors.has(startItem.id)) {
      visited.add(startItem.id);
      continue;
    }

    const componentIds = new Set<string>([startItem.id]);
    const queue = [startItem.id];
    visited.add(startItem.id);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of neighbors.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          componentIds.add(next);
          queue.push(next);
        }
      }
    }

    if (componentIds.size < 2) continue;

    let componentTasks = [...componentIds].map((id) => byId.get(id)!).sort(compareTasks);
    if (componentTasks.length > 16) {
      componentTasks = componentTasks.slice(-16);
    }
    const keptIds = new Set(componentTasks.map((t) => t.id));

    // Cycle-safe directed edges & topological layers
    const inDegree = new Map<string, number>();
    const childrenMap = new Map<string, string[]>();
    const safeParents = new Map<string, string[]>();
    for (const t of componentTasks) {
      inDegree.set(t.id, 0);
      childrenMap.set(t.id, []);
      safeParents.set(t.id, []);
    }

    // Add edges only if they don't introduce a cycle (check reachability)
    const canReach = (from: string, target: string): boolean => {
      if (from === target) return true;
      const seen = new Set<string>([from]);
      const q = [from];
      while (q.length > 0) {
        const cur = q.shift()!;
        for (const ch of childrenMap.get(cur) ?? []) {
          if (ch === target) return true;
          if (!seen.has(ch)) {
            seen.add(ch);
            q.push(ch);
          }
        }
      }
      return false;
    };

    for (const t of componentTasks) {
      for (const p of parentsOf.get(t.id) ?? []) {
        if (!keptIds.has(p)) continue;
        if (canReach(t.id, p)) continue; // skip cycle edge
        safeParents.get(t.id)!.push(p);
        childrenMap.get(p)!.push(t.id);
        inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      }
    }

    // Kahn's topological layering
    const layerOf = new Map<string, number>();
    const kahnQueue: string[] = [];
    for (const t of componentTasks) {
      if ((inDegree.get(t.id) ?? 0) === 0) {
        layerOf.set(t.id, 0);
        kahnQueue.push(t.id);
      }
    }
    while (kahnQueue.length > 0) {
      const cur = kahnQueue.shift()!;
      const curLayer = layerOf.get(cur) ?? 0;
      for (const ch of childrenMap.get(chOrCur(cur)) ?? []) {
        const nextLayer = Math.min(16, curLayer + 1);
        layerOf.set(ch, Math.max(layerOf.get(ch) ?? 0, nextLayer));
        const deg = (inDegree.get(ch) ?? 1) - 1;
        inDegree.set(ch, deg);
        if (deg === 0) kahnQueue.push(ch);
      }
    }

    const anchor = componentTasks.find((t) => (safeParents.get(t.id)?.length ?? 0) === 0) ?? componentTasks[0]!;
    const edges: BotCollabEdge[] = [];

    const nodes: BotCollabNode[] = componentTasks.map((t) => {
      const meta = itemMeta[t.id];
      const isReviewer = meta?.relation === "review" || meta?.readOnly === true;
      const role: BotCollabRole = isReviewer ? "reviewer" : "implementer";
      const deps = (safeParents.get(t.id) ?? []).map((p) => nodeIdFor(p));

      const isQueued = Boolean(meta?.queuedDependsOn?.length && t.status === "running" && !t.sessionId);
      const nodeStatus = isQueued ? "queued" : t.status;

      for (const p of safeParents.get(t.id) ?? []) {
        const parentTask = byId.get(p)!;
        edges.push({
          fromNodeId: nodeIdFor(p),
          toNodeId: nodeIdFor(t.id),
          kind: "depends_on",
          active: !isQueued && (parentTask.status === "completed" || t.status === "running" || t.status === "completed"),
        });
      }

      return {
        nodeId: nodeIdFor(t.id),
        itemId: t.id,
        title: t.title,
        role,
        agentKind: t.agentKind,
        status: nodeStatus,
        layer: layerOf.get(t.id) ?? 0,
        dependsOn: deps,
        joinMode: "all",
        branch: t.branch,
        cwd: t.cwd,
        round: t.round ?? 1,
        ...(t.activityLog ? { activityLog: t.activityLog } : {}),
        activitySummary: t.activitySummary ?? null,
        summary: t.summary ?? null,
        ...(t.diffAdditions !== undefined ? { diffAdditions: t.diffAdditions } : {}),
        ...(t.diffDeletions !== undefined ? { diffDeletions: t.diffDeletions } : {}),
        ...(isReviewer ? { readOnly: true } : {}),
        updatedAt: t.updatedAt,
      };
    });

    nodes.sort((a, b) => a.layer - b.layer || a.nodeId.localeCompare(b.nodeId));

    const hasReviewer = nodes.some((n) => n.role === "reviewer");
    const hasCompare = componentTasks.some((t) => comparePeers.has(t.id));
    const mode: BotCollabMode = hasCompare
      ? "graph"
      : hasReviewer && nodes.length <= 3
        ? "review_loop"
        : edges.length > 0 && nodes.some((n) => n.dependsOn.length > 1 || nodes.filter((m) => m.layer === n.layer).length > 1)
          ? "dag"
          : "graph";

    const status = nodes.some((n) => n.status === "needs_you")
      ? "needs_you"
      : nodes.some((n) => n.status === "running" || n.status === "queued")
        ? "running"
        : nodes.some((n) => n.status === "failed")
          ? "failed"
          : "completed";

    const maxRound = Math.max(1, ...nodes.map((n) => n.round));
    const createdAt = Math.min(...componentTasks.map((t) => t.createdAt));
    const updatedAt = Math.max(...componentTasks.map((t) => t.updatedAt));

    const group: BotCollabGroup = {
      groupId: `dispatch:${anchor.id}`,
      title: anchor.title,
      mode,
      status,
      repoPath: anchor.repoPath,
      maxRounds: Math.min(5, Math.max(1, maxRound)),
      currentRound: maxRound,
      winnerNodeId: null,
      nodes,
      edges: edges.slice(0, 48),
      sharedArtifacts: [],
      createdAt,
      updatedAt,
    };

    if (BotCollabGroupSchema.safeParse(group).success) {
      groups.push(group);
    }
  }

  return groups.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxGroups);
}

function chOrCur(cur: string): string {
  return cur;
}
