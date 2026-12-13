// CI-PERF-14: place the longest suites first. Only Vitest's current discovery
// determines membership; historical paths supply costs, never include/exclude rules.
export function planWindowsShards(paths: string[], weights: Record<string, number>, count: number): string[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error("Invalid Windows shard count");
  const shards = Array.from({ length: count }, () => ({ load: 0, files: [] as string[] }));
  const ordered = paths.map(path => {
    // Include isolation/startup time so new, renamed and tiny files also spread out.
    const duration = weights[path];
    return { path, cost: 1000 + (duration && Number.isFinite(duration) && duration > 0 ? duration : 0) };
  }).sort((a, b) => b.cost - a.cost || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const { path, cost } of ordered) {
    const shard = shards.reduce((best, next) => next.load < best.load ? next : best);
    shard.files.push(path);
    shard.load += cost;
  }
  return shards.map(shard => shard.files);
}
