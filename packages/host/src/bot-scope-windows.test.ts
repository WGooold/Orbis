import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { BotManager } from "./bot-manager.js";

// Use Windows path semantics only for the project volume. Keep the Host state
// directory and atomic ledger IO on the real test filesystem. Never contact SMB.
const volume = vi.hoisted(() => ({
  matches: (path: string) => /^(?:c:[\\/]work$|[\\/]{2}server[\\/])/i.test(path),
  local: "C:\\Work", stat: vi.fn(), access: vi.fn(),
}));
vi.mock("node:path", async importOriginal => {
  const path = await importOriginal<typeof import("node:path")>();
  return {
    ...path, sep: path.win32.sep,
    isAbsolute: (s: string) => (volume.matches(s) ? path.win32 : path).isAbsolute(s),
    resolve: (...parts: string[]) => (volume.matches(parts[0] ?? "") ? path.win32 : path).resolve(...parts),
  };
});
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, realpathSync: (p: string) => {
    if (!volume.matches(p)) return fs.realpathSync(p);
    if (p !== volume.local) throw new Error("offline");
    return p;
  } };
});
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    stat: (p: string) => volume.matches(p) ? volume.stat(p) : fs.stat(p),
    access: (p: string, mode: number) => volume.matches(p) ? volume.access(p, mode) : fs.access(p, mode),
  };
});

it("appends a validated local directory past a retained offline forward UNC root and reloads it", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbis-scope-unc-"));
  const ledgerPath = join(root, "ledger.json");
  const manager = new BotManager(root, { ledgerPath });
  const restored = new BotManager(root, { ledgerPath });
  try {
    volume.stat.mockImplementation(async (path: string) => {
      if (path !== volume.local) throw new Error("offline");
      return { isDirectory: () => true };
    });
    const unc = "//server/share";
    await writeFile(ledgerPath, JSON.stringify({ version: 2, revision: 7, projectDirs: [unc], items: [] }));
    const prior = await manager.read();
    const result = await manager.configure({ expectedRevision: prior.revision, projectDirs: [unc, "C:/Work"] });
    expect(result.status, result.message).toBe("applied");
    expect(volume.stat.mock.calls).toEqual([[volume.local]]);
    expect(volume.access).toHaveBeenCalledOnce();
    const saved = JSON.parse(await readFile(ledgerPath, "utf8"));
    expect(saved.projectDirs).toEqual([win32.resolve(unc), volume.local]);
    const snapshot = await restored.read();
    expect(snapshot.projectDirs?.map(d => win32.resolve(d))).toEqual(saved.projectDirs);
    const repeat = await restored.configure({ expectedRevision: snapshot.revision, projectDirs: ["//SERVER/share", volume.local] });
    expect(repeat.status).toBe("unchanged");
    expect(volume.stat).toHaveBeenCalledOnce();
    const missing = await restored.configure({ expectedRevision: snapshot.revision, projectDirs: [unc, volume.local, "//server/new"] });
    expect(missing.status).toBe("error");
    expect(volume.stat).toHaveBeenLastCalledWith(win32.resolve("//server/new"));
    expect((await restored.read()).revision).toBe(snapshot.revision);
  } finally {
    manager.dispose();
    restored.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
