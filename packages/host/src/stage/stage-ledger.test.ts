import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StageLedger, type StageLedgerEntry } from "./stage-ledger.js";

describe("StageLedger", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "orbis-stage-ledger-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists entries atomically and enforces first-record-wins per windowId", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "stage-ledger.json");
    let nowMs = 1_700_000_000_000;
    const ledger = new StageLedger({ filePath, now: () => nowMs });

    const first = await ledger.recordBeforeStage({
      windowId: "win-101",
      pid: 4242,
      appName: "Finder",
      bundleId: "com.apple.finder",
      originalFrame: { x: 100, y: 120, width: 960, height: 640 },
      wasMinimized: true,
    });
    expect(first).toEqual({
      windowId: "win-101",
      pid: 4242,
      appName: "Finder",
      bundleId: "com.apple.finder",
      originalFrame: { x: 100, y: 120, width: 960, height: 640 },
      wasMinimized: true,
      stagedAt: 1_700_000_000_000,
    });

    // Second record for the same windowId must NOT overwrite originalFrame.
    nowMs += 5_000;
    const second = await ledger.recordBeforeStage({
      windowId: "win-101",
      pid: 4242,
      appName: "Finder",
      bundleId: "com.apple.finder",
      originalFrame: { x: 3000, y: 0, width: 400, height: 800 },
      wasMinimized: false,
    });
    expect(second).toEqual(first);
    expect(ledger.get("win-101")).toEqual(first);

    // Ensure no leftover temporary files from atomic write + rename.
    const files = await readdir(dir);
    expect(files).toEqual(["stage-ledger.json"]);

    // Reload from disk with a fresh instance.
    const reloaded = new StageLedger({ filePath });
    await reloaded.ensureLoaded();
    expect(reloaded.list()).toEqual([first]);
  });

  it("recovers entries via recoverAll, removes succeeded ones, and preserves failed ones for retry", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "stage-ledger.json");
    const ledger = new StageLedger({ filePath, now: () => 10_000 });

    await ledger.recordBeforeStage({
      windowId: "win-1",
      pid: 1001,
      appName: "Safari",
      bundleId: "com.apple.Safari",
      originalFrame: { x: 10, y: 20, width: 1200, height: 800 },
    });
    await ledger.recordBeforeStage({
      windowId: "win-2",
      pid: 1002,
      appName: "Notes",
      bundleId: "com.apple.Notes",
      originalFrame: { x: 30, y: 40, width: 800, height: 600 },
      wasFullScreen: true,
    });

    const restored: StageLedgerEntry[] = [];
    const firstPass = await ledger.recoverAll(async (entry) => {
      if (entry.windowId === "win-2") {
        throw new Error("transient_ax_busy");
      }
      restored.push(entry);
    });

    expect(firstPass.recovered).toEqual(["win-1"]);
    expect(firstPass.failed).toEqual([{ windowId: "win-2", error: "transient_ax_busy" }]);
    expect(restored.map((e) => e.windowId)).toEqual(["win-1"]);
    expect(ledger.get("win-1")).toBeUndefined();
    expect(ledger.get("win-2")?.wasFullScreen).toBe(true);

    // Reload from disk and verify only win-2 remains for retry.
    const fresh = new StageLedger({ filePath });
    const secondPass = await fresh.recoverAll(async (entry) => {
      restored.push(entry);
    });
    expect(secondPass.recovered).toEqual(["win-2"]);
    expect(secondPass.failed).toEqual([]);
    expect(fresh.list()).toEqual([]);

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as { version: number; entries: unknown[] };
    expect(persisted).toEqual({ version: 1, entries: [] });
  });

  it("removes single entries and ignores missing or corrupt ledger files gracefully", async () => {
    const dir = await makeTempDir();
    const missingPath = join(dir, "does-not-exist.json");
    const emptyLedger = new StageLedger({ filePath: missingPath });
    const res = await emptyLedger.recoverAll(() => {
      throw new Error("should not run");
    });
    expect(res).toEqual({ recovered: [], failed: [] });
    expect(await emptyLedger.remove("non-existent")).toBe(false);

    const corruptPath = join(dir, "corrupt.json");
    await writeFile(corruptPath, "{not valid json", "utf8");
    const logs: string[] = [];
    const corruptLedger = new StageLedger({ filePath: corruptPath, log: (l) => logs.push(l) });
    await corruptLedger.ensureLoaded();
    expect(corruptLedger.list()).toEqual([]);
    expect(logs.length).toBeGreaterThan(0);

    await corruptLedger.recordBeforeStage({
      windowId: "win-clean",
      pid: 777,
      appName: "Terminal",
      originalFrame: { x: 0, y: 0, width: 640, height: 480 },
    });
    expect(await corruptLedger.remove("win-clean")).toBe(true);
    expect(corruptLedger.list()).toEqual([]);
  });
});
