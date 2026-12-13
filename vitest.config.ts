import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { planWindowsShards } from "./scripts/ci-windows-shards.js";

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Every shard uses the same immutable snapshot from the shared build. A missing
// artifact must fail the job rather than mix two different partition schemes.
const timings = process.env.ORBIS_WINDOWS_TIMINGS;
class WindowsSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    if (!shard || !timings) return files;
    const weights: Record<string, number> = JSON.parse(readFileSync(timings, "utf8"));
    if (!Object.keys(weights).length) return super.shard(files);
    const paths = files.map(file => relative(root, file.moduleId).replaceAll("\\", "/"));
    if (new Set(paths).size !== files.length) throw new Error("Ambiguous Windows test file names");
    const selected = new Set(planWindowsShards(paths, weights, shard.count)[shard.index - 1]);
    return files.filter((_, i) => selected.has(paths[i]!));
  }
}

export default defineConfig({
  resolve: {
    alias: {
      "@orbis/protocol": source("./packages/protocol/src/index.ts"),
      "@orbis/e2e": source("./packages/e2e/src/index.ts"),
      "@orbis/host": source("./packages/host/src/index.ts"),
      "@orbis/relay": source("./packages/relay/src/index.ts"),
      "@orbis/runtime-bridge": source("./packages/runtime-bridge/src/index.ts"),
      "@orbis/interaction-sdk": source("./packages/remote-interaction-sdk/src/index.ts"),
    },
  },
  test: {
    ...(timings ? { sequence: { sequencer: WindowsSequencer } } : {}),
    include: ["packages/**/*.test.ts", "scripts/**/*.test.mjs", "shared/math-tests/**/*.test.mjs"],
    exclude: ["packages/claude-mod/tests/**/*.test.ts"],
    testTimeout: 10_000,
  },
});
