import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_SHARED_WORKSPACE,
   PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  SHARED_WORKSPACE_DEFAULT_LIST_LIMIT,
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
} from "@orbis/protocol";
import { SharedWorkspaceManager } from "./shared-workspace-manager.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("SharedWorkspaceManager & host.workspace.v1 full-disk protocol", () => {
  it("parses path-addressed request and result wire schemas", () => {
    expect(HOST_FEATURE_SHARED_WORKSPACE).toBe("host.workspace.v1");

    const rootsReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.roots.read",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-roots",
    });
    expect(rootsReq.type).toBe("host.shared_workspace.roots.read");

    const listReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.list",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-list",
      path: "/Users/demo/project",
      query: "spec",
    });
    if (listReq.type !== "host.shared_workspace.list") throw new Error("unexpected");
    expect(listReq.path).toBe("/Users/demo/project");

    const readReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.read_file",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-read",
      path: "/Users/demo/project/README.md",
      maxBytes: 65536,
      thumbnailMaxPx: 240,
    });
    if (readReq.type !== "host.shared_workspace.read_file") throw new Error("unexpected");

    const writeReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.write_file",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-write",
      directoryPath: "/Users/demo/project",
      fileName: "notes.md",
      encoding: "utf8",
      content: "hello",
      overwrite: true,
    });
    expect(writeReq.type).toBe("host.shared_workspace.write_file");

    const renameReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.rename",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-rename",
      path: "/Users/demo/project/notes.md",
      newName: "notes-v2.md",
    });
    expect(renameReq.type).toBe("host.shared_workspace.rename");

    const rootsRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.roots.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-roots",
      ok: true,
      roots: [
        { kind: "home", name: "主目录", path: "/Users/demo" },
        { kind: "root", name: "/", path: "/" },
      ],
    });
    expect(rootsRes.type).toBe("host.shared_workspace.roots.result");

    const listRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.list.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-list",
      ok: true,
      path: "/Users/demo/project",
      parentPath: "/Users/demo",
      entries: [
        {
          name: "README.md",
          path: "/Users/demo/project/README.md",
          kind: "file",
          sizeBytes: 128,
          modifiedAtMs: 1700000000000,
          mimeType: "text/plain; charset=utf-8",
          previewKind: "text",
        },
      ],
      totalEntries: 1,
    });
    expect(listRes.type).toBe("host.shared_workspace.list.result");

    const readRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.read_file.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-read",
      ok: false,
      path: "/Users/demo/project/large.pdf",
      name: "large.pdf",
      previewKind: "pdf",
      sizeBytes: 4_000_000,
      tooLarge: true,
      error: "too large",
    });
    expect(readRes.type).toBe("host.shared_workspace.read_file.result");

    const writeRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.write_file.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-write",
      ok: true,
      directoryPath: "/Users/demo/project",
      path: "/Users/demo/project/notes.md",
    });
    expect(writeRes.type).toBe("host.shared_workspace.write_file.result");

    const renameRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.rename.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-rename",
      ok: true,
      path: "/Users/demo/project/notes.md",
      newPath: "/Users/demo/project/notes-v2.md",
    });
    expect(renameRes.type).toBe("host.shared_workspace.rename.result");
  });

  it("discovers system quick-access anchors and lists any directory on disk without whitelist setup", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "orbis-ws-home-"));
    const externalDir = await mkdtemp(join(tmpdir(), "orbis-ws-ext-"));
    tempDirs.push(fakeHome, externalDir);

    await mkdir(join(fakeHome, "Desktop"), { recursive: true });
    await mkdir(join(fakeHome, "Downloads"), { recursive: true });
    await writeFile(join(fakeHome, "hello.txt"), "home file\n", "utf8");
    await writeFile(join(externalDir, "outside.md"), "# Full disk access\n", "utf8");
    // Symlink inside fakeHome pointing to externalDir must be visible (no artificial jail).
    await symlink(join(externalDir, "outside.md"), join(fakeHome, "linked-outside.md"));

    const manager = new SharedWorkspaceManager({ homeDir: fakeHome });

    const rootsRes = await manager.handleRootsRead("req-roots");
    expect(rootsRes.ok).toBe(true);
    expect(rootsRes.roots.map(r => r.kind)).toContain("home");
    expect(rootsRes.roots.map(r => r.kind)).toContain("desktop");
    expect(rootsRes.roots.map(r => r.kind)).toContain("downloads");

    // Empty path defaults directly to homeDir
    const homeList = await manager.handleList("req-home", "");
    expect(homeList.ok).toBe(true);
    expect(homeList.path).toBe(fakeHome);
    expect(homeList.parentPath).toBe(dirname(fakeHome));
    expect(homeList.entries.map(e => e.name)).toEqual(["Desktop", "Downloads", "hello.txt", "linked-outside.md"]);

    // Unregistered external directory is directly browsable and readable
    const extList = await manager.handleList("req-ext", externalDir);
    expect(extList.ok).toBe(true);
    expect(extList.entries).toHaveLength(1);
    expect(extList.entries[0]?.path).toBe(join(externalDir, "outside.md"));

    const readRes = await manager.handleReadFile("req-read", join(externalDir, "outside.md"));
    expect(readRes.ok).toBe(true);
    expect(readRes.content).toBe("# Full disk access\n");
  });

  it("allows default read-write uploads and renames while rejecting invalid filenames", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "orbis-ws-rw-"));
    tempDirs.push(workDir);
    const manager = new SharedWorkspaceManager({ homeDir: workDir });

    // Reject path traversal in fileName
    const badWrite = await manager.handleWriteFile("w-bad", workDir, "../escape.txt", "utf8", "nope", true);
    expect(badWrite.ok).toBe(false);

    // Default write succeeds without any desktop whitelist toggle
    const write1 = await manager.handleWriteFile("w-1", workDir, "draft.md", "utf8", "v1", false);
    expect(write1.ok).toBe(true);
    expect(write1.path).toBe(join(workDir, "draft.md"));
    expect(await readFile(join(workDir, "draft.md"), "utf8")).toBe("v1");

    // Collision guard when overwrite is false
    const writeDup = await manager.handleWriteFile("w-dup", workDir, "draft.md", "utf8", "v2", false);
    expect(writeDup.ok).toBe(false);

    // Overwrite succeeds when overwrite is true
    const write2 = await manager.handleWriteFile("w-2", workDir, "draft.md", "utf8", "v2", true);
    expect(write2.ok).toBe(true);
    expect(await readFile(join(workDir, "draft.md"), "utf8")).toBe("v2");

    // Rename succeeds cleanly
    const renamed = await manager.handleRename("ren-1", join(workDir, "draft.md"), "final.md");
    expect(renamed.ok).toBe(true);
    expect(renamed.newPath).toBe(join(workDir, "final.md"));
    expect(await readFile(join(workDir, "final.md"), "utf8")).toBe("v2");
  });

  it("paginates large directories at 200 items, supports server-side query filtering, and excerpts oversized logs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-large-"));
    tempDirs.push(dir);
    const manager = new SharedWorkspaceManager({ homeDir: dir });

    await Promise.all(
      Array.from({ length: 240 }, (_, idx) =>
        writeFile(join(dir, `file-${String(idx).padStart(3, "0")}.txt`), `line ${idx}`, "utf8"),
      ),
    );

    const listed = await manager.handleList("l-all", dir);
    expect(listed.ok).toBe(true);
    expect(listed.truncated).toBe(true);
    expect(listed.totalEntries).toBe(240);
    expect(listed.entries).toHaveLength(SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);

    const searched = await manager.handleList("l-q", dir, "file-235");
    expect(searched.ok).toBe(true);
    expect(searched.entries).toHaveLength(1);
    expect(searched.entries[0]?.name).toBe("file-235.txt");

    // Oversized UTF-8 log returns head+tail excerpt
    const bigText = "START_HEAD\n" + "log line payload\n".repeat(30_000) + "END_TAIL\n";
    const bigLogPath = join(dir, "server.log");
    await writeFile(bigLogPath, bigText, "utf8");
    const logRes = await manager.handleReadFile("r-log", bigLogPath);
    expect(logRes.ok).toBe(true);
    expect(logRes.truncated).toBe(true);
    expect(logRes.content).toContain("START_HEAD");
    expect(logRes.content).toContain("END_TAIL");

    // Oversized binary triggers tooLarge guard
    const bigPdfPath = join(dir, "manual.pdf");
    await writeFile(bigPdfPath, Buffer.alloc(SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES + 4096, 0x41));
    const pdfRes = await manager.handleReadFile("r-pdf", bigPdfPath);
    expect(pdfRes.ok).toBe(false);
    expect(pdfRes.tooLarge).toBe(true);
  });

  it("handles 20,000-file + 300-symlink directories with fast Collator sorting, offset pagination, and bounded symlink probes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-20k-"));
    const extTargetDir = await mkdtemp(join(tmpdir(), "orbis-ws-20k-target-"));
    tempDirs.push(dir, extTargetDir);
    const symTarget = join(extTargetDir, "target.txt");
    await writeFile(symTarget, "linked", "utf8");

    const totalRegularFiles = 20_000;
    const batchSize = 500;
    for (let base = 0; base < totalRegularFiles; base += batchSize) {
      const jobs: Promise<void>[] = [];
      for (let i = base; i < Math.min(totalRegularFiles, base + batchSize); i += 1) {
        jobs.push(writeFile(join(dir, `item-${String(i).padStart(5, "0")}.log`), `entry ${i}`, "utf8"));
      }
      await Promise.all(jobs);
    }
    await Promise.all(
      Array.from({ length: 300 }, (_, idx) =>
        symlink(symTarget, join(dir, `z-sym-${String(idx).padStart(3, "0")}.log`)),
      ),
    );

    const manager = new SharedWorkspaceManager({ homeDir: dir });

    const t0 = performance.now();
    const page0 = await manager.handleList("l-20k-p0", dir);
    const elapsedMs = performance.now() - t0;
    console.log(`[20k benchmark] page0 listed in ${elapsedMs.toFixed(1)} ms (totalEntries=${page0.totalEntries})`);

    expect(page0.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(1_500);
    // 20,000 regular files + capped 256 probed symlinks = 20,256 visible candidates
    expect(page0.totalEntries).toBe(20_256);
    expect(page0.truncated).toBe(true);
    expect(page0.offset).toBeUndefined();
    expect(page0.entries).toHaveLength(SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);
    expect(page0.entries[0]?.name).toBe("item-00000.log");
    expect(page0.entries[199]?.name).toBe("item-00199.log");

    // Page 2 via offset=200 seamlessly continues without overlap
    const page1 = await manager.handleList("l-20k-p1", dir, undefined, 200);
    expect(page1.ok).toBe(true);
    expect(page1.offset).toBe(200);
    expect(page1.truncated).toBe(true);
    expect(page1.totalEntries).toBe(20_256);
    expect(page1.entries).toHaveLength(SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);
    expect(page1.entries[0]?.name).toBe("item-00200.log");
    expect(page1.entries[199]?.name).toBe("item-00399.log");
    expect(RelayToDeviceMessageSchema.parse({ ...page1, protocolVersion: PROTOCOL_VERSION }).type).toBe("host.shared_workspace.list.result");

    // Final page via offset=20200 returns remaining 56 items and clears truncated
    const lastPage = await manager.handleList("l-20k-last", dir, undefined, 20_200);
    expect(lastPage.ok).toBe(true);
    expect(lastPage.offset).toBe(20_200);
    expect(lastPage.truncated).toBeUndefined();
    expect(lastPage.entries).toHaveLength(56);

    // Server-side query instantly locates deep item #19,988
    const ts0 = performance.now();
    const deepHit = await manager.handleList("l-20k-search", dir, "item-19988");
    const searchMs = performance.now() - ts0;
    console.log(`[20k benchmark] deep search 'item-19988' finished in ${searchMs.toFixed(1)} ms`);
    expect(deepHit.ok).toBe(true);
    expect(searchMs).toBeLessThan(800);
    expect(deepHit.entries).toHaveLength(1);
    expect(deepHit.entries[0]?.name).toBe("item-19988.log");
  }, 30_000);
});
