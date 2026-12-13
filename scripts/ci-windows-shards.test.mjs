import { describe, expect, it } from "vitest";
import { planWindowsShards } from "./ci-windows-shards.ts";

// CI-PERF-14: one missing file is a broken release gate, even if all runners pass.
describe("Windows shard planning", () => {
  it("partitions the discovered suite exactly once regardless of discovery order or stale history", () => {
    const paths = Array.from({ length: 109 }, (_, i) => `packages/host/test-${i}.test.ts`);
    const history = { [paths[0]]: 67_000, [paths[1]]: 31_000, [paths[2]]: 21_000, deleted: 89_000 };
    const plan = planWindowsShards(paths, history, 4);
    expect(plan).toEqual(planWindowsShards([...paths].reverse(), history, 4));
    expect(plan.flat().sort()).toEqual([...paths].sort());
    expect(plan.filter(shard => shard.some(path => history[path]))).toHaveLength(3);
  });
  it("accounts for isolation and evenly assigns unknown files", () => {
    const plan = planWindowsShards(["a", "b", "c", "d", "e", "f"], { a: 4000 }, 2);
    expect(plan).toEqual([["a"], ["b", "c", "d", "e", "f"]]);
    expect(planWindowsShards(["b", "a"], {}, 4)).toEqual([["a"], ["b"], [], []]);
    expect(() => planWindowsShards([], {}, 0)).toThrow(/shard count/u);
  });
});
