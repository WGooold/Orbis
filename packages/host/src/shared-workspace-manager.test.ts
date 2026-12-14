import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_SHARED_WORKSPACE,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  SHARED_WORKSPACE_DEFAULT_LIST_LIMIT,
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
} from "@orbis/protocol";
import { SharedWorkspaceManager, classifyFile, normalizeLocatePath } from "./shared-workspace-manager.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}, 60_000);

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
      sort: "modified",
    });
    if (listReq.type !== "host.shared_workspace.list") throw new Error("unexpected");
    expect(listReq.path).toBe("/Users/demo/project");
    expect(listReq.sort).toBe("modified");

    const locateReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.locate",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-locate",
      path: "docs/README.md#L10-L20",
      cwd: "/Users/demo/project",
      sort: "modified",
    });
    expect(locateReq.type).toBe("host.shared_workspace.locate");

    const depsReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.dependencies",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-deps",
      path: "/Users/demo/project/index.html",
    });
    expect(depsReq.type).toBe("host.shared_workspace.dependencies");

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

    const locateRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.locate.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-locate",
      ok: true,
      kind: "file",
      resolvedPath: "/Users/demo/project/README.md",
      directoryPath: "/Users/demo/project",
      parentPath: "/Users/demo",
      entry: {
        name: "README.md",
        path: "/Users/demo/project/README.md",
        kind: "file",
        sizeBytes: 128,
        modifiedAtMs: 1700000000000,
        mimeType: "text/plain; charset=utf-8",
        previewKind: "text",
      },
      entries: [],
      totalEntries: 1,
      sort: "modified",
    });
    expect(locateRes.type).toBe("host.shared_workspace.locate.result");

    const depsRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.dependencies.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-deps",
      ok: true,
      path: "/Users/demo/project/index.html",
      dependencies: [
        {
          reference: "./styles.css",
          path: "/Users/demo/project/styles.css",
          name: "styles.css",
          kind: "style",
          mimeType: "text/css; charset=utf-8",
          sizeBytes: 512,
          modifiedAtMs: 1700000000000,
          exists: true,
        },
      ],
      totalBytes: 512,
    });
    expect(depsRes.type).toBe("host.shared_workspace.dependencies.result");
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

  it("sorts directories by modified time descending with directory-first + natural-name tie-breaks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-sort-"));
    tempDirs.push(dir);
    const manager = new SharedWorkspaceManager({ homeDir: dir });

    await writeFile(join(dir, "old.txt"), "old", "utf8");
    await writeFile(join(dir, "newest.txt"), "new", "utf8");
    await mkdir(join(dir, "mid-dir"));
    await writeFile(join(dir, "mid-file-10.txt"), "mid10", "utf8");
    await writeFile(join(dir, "mid-file-2.txt"), "mid2", "utf8");

    const tOld = new Date(1_700_000_010_000);
    const tMid = new Date(1_700_000_020_000);
    const tNew = new Date(1_700_000_030_000);

    await utimes(join(dir, "old.txt"), tOld, tOld);
    await utimes(join(dir, "mid-file-10.txt"), tMid, tMid);
    await utimes(join(dir, "mid-file-2.txt"), tMid, tMid);
    await utimes(join(dir, "mid-dir"), tMid, tMid);
    await utimes(join(dir, "newest.txt"), tNew, tNew);

    const sorted = await manager.handleList("sort-mod", dir, undefined, 0, "modified");
    expect(sorted.ok).toBe(true);
    expect(sorted.sort).toBe("modified");
    expect(sorted.entries.map(e => e.name)).toEqual([
      "newest.txt",
      "mid-dir",
      "mid-file-2.txt",
      "mid-file-10.txt",
      "old.txt",
    ]);
    expect(RelayToDeviceMessageSchema.parse({ ...sorted, protocolVersion: PROTOCOL_VERSION }).type).toBe("host.shared_workspace.list.result");
  });

  it("locates files, directories, truncated-dir files, file:// URLs, relative+cwd paths, and missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-locate-"));
    tempDirs.push(dir);
    const manager = new SharedWorkspaceManager({ homeDir: dir });

    await mkdir(join(dir, "docs", "sub"), { recursive: true });
    const spaceFile = join(dir, "docs", "my notes.md");
    await writeFile(spaceFile, "# Notes\n", "utf8");

    // 1. Locate directory
    const locDir = await manager.handleLocate("loc-dir", join(dir, "docs"), undefined, "modified");
    expect(locDir.ok).toBe(true);
    expect(locDir.kind).toBe("directory");
    expect(locDir.resolvedPath).toBe(join(dir, "docs"));
    expect(locDir.directoryPath).toBe(join(dir, "docs"));
    expect(locDir.parentPath).toBe(dir);
    expect(locDir.sort).toBe("modified");
    expect(locDir.entries.map(e => e.name)).toContain("my notes.md");
    expect(RelayToDeviceMessageSchema.parse({ ...locDir, protocolVersion: PROTOCOL_VERSION }).type).toBe("host.shared_workspace.locate.result");

    // 2. Locate file via file:// URL with percent-encoding and #L10-L20 fragment
    const fileUrl = `${pathToFileURL(spaceFile).href}#L10-L20`;
    const locUrl = await manager.handleLocate("loc-url", fileUrl);
    expect(locUrl.ok).toBe(true);
    expect(locUrl.kind).toBe("file");
    expect(locUrl.resolvedPath).toBe(spaceFile);
    expect(locUrl.directoryPath).toBe(join(dir, "docs"));
    expect(locUrl.entry?.name).toBe("my notes.md");
    expect(locUrl.entries.some(e => e.path === spaceFile)).toBe(true);

    // 3. Locate relative path + cwd with trailing :line:col
    const locRel = await manager.handleLocate("loc-rel", "docs/my notes.md:12:4", dir);
    expect(locRel.ok).toBe(true);
    expect(locRel.resolvedPath).toBe(spaceFile);
    expect(locRel.entry?.path).toBe(spaceFile);

    // 4. Reject relative path without valid absolute cwd & reject control chars
    const badRel = await manager.handleLocate("loc-bad-rel", "docs/my notes.md");
    expect(badRel.ok).toBe(false);
    expect(badRel.error).toBe("路径不合法");
    const badCtrl = await manager.handleLocate("loc-bad-ctrl", `${spaceFile}\u0000`);
    expect(badCtrl.ok).toBe(false);
    expect(badCtrl.error).toBe("路径不合法");

    // 5. Missing file inside existing parent directory reports parent directoryPath
    const missingInParent = await manager.handleLocate("loc-missing-child", join(dir, "docs", "gone.md:5-10"));
    expect(missingInParent.ok).toBe(false);
    expect(missingInParent.resolvedPath).toBe(join(dir, "docs", "gone.md"));
    expect(missingInParent.directoryPath).toBe(join(dir, "docs"));
    expect(missingInParent.error).toBe("目标文件不存在");

    // 6. Missing deeply nested path reports not found without directoryPath
    const missingDeep = await manager.handleLocate("loc-missing-deep", join(dir, "no-such-dir", "gone.md"));
    expect(missingDeep.ok).toBe(false);
    expect(missingDeep.directoryPath).toBeUndefined();
    expect(missingDeep.error).toBe("目标路径不存在或无访问权限");

    // 7. File in truncated large directory (>200 entries) is prepended so it is ALWAYS visible
    const bigDir = join(dir, "big");
    await mkdir(bigDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 240 }, (_, idx) =>
        writeFile(join(bigDir, `f-${String(idx).padStart(3, "0")}.txt`), `n=${idx}`, "utf8"),
      ),
    );
    const tailTarget = join(bigDir, "z-last-file.txt");
    await writeFile(tailTarget, "tail", "utf8");

    const locTail = await manager.handleLocate("loc-tail", tailTarget);
    expect(locTail.ok).toBe(true);
    expect(locTail.kind).toBe("file");
    expect(locTail.truncated).toBe(true);
    expect(locTail.totalEntries).toBe(241);
    expect(locTail.entry?.path).toBe(tailTarget);
    expect(locTail.entries[0]?.path).toBe(tailTarget);
    expect(locTail.entries.length).toBe(SHARED_WORKSPACE_DEFAULT_LIST_LIMIT + 1);
    expect(RelayToDeviceMessageSchema.parse({ ...locTail, protocolVersion: PROTOCOL_VERSION }).type).toBe("host.shared_workspace.locate.result");
  });

  it("normalizes Windows and POSIX locate paths while preserving drive letters and rejecting invalid inputs", () => {
    // Windows edge cases
    expect(normalizeLocatePath("C:\\Users\\demo\\app.ts:42:10", { homeDir: "C:\\Users\\demo", platform: "win32" }))
      .toBe("C:\\Users\\demo\\app.ts");
    expect(normalizeLocatePath("C:\\Users\\demo\\app.ts:42-55", { homeDir: "C:\\Users\\demo", platform: "win32" }))
      .toBe("C:\\Users\\demo\\app.ts");
    expect(normalizeLocatePath("C:\\Users\\demo\\app.ts#L10-L20", { homeDir: "C:\\Users\\demo", platform: "win32" }))
      .toBe("C:\\Users\\demo\\app.ts");
    expect(normalizeLocatePath("file:///C:/Users/demo/my%20file.txt?raw=1#L5", { homeDir: "C:\\Users\\demo", platform: "win32" }))
      .toBe("C:\\Users\\demo\\my file.txt");
    expect(normalizeLocatePath("src\\index.ts:12", { cwd: "C:\\work\\repo", homeDir: "C:\\Users\\demo", platform: "win32" }))
      .toBe("C:\\work\\repo\\src\\index.ts");
    expect(normalizeLocatePath("C:\\", { homeDir: "C:\\Users\\demo", platform: "win32" }))
      .toBe("C:\\");

    // POSIX edge cases
    expect(normalizeLocatePath("/Users/demo/app.ts?v=1#L10-L20", { homeDir: "/Users/demo", platform: "darwin" }))
      .toBe("/Users/demo/app.ts");
    expect(normalizeLocatePath("~/Desktop/spec.md:10:2", { homeDir: "/Users/demo", platform: "darwin" }))
      .toBe("/Users/demo/Desktop/spec.md");
    expect(normalizeLocatePath("https://example.com/a.md", { homeDir: "/Users/demo", platform: "darwin" }))
      .toBeNull();
    expect(normalizeLocatePath("C:\\Users\\demo\\a.ts", { cwd: "/Users/demo", homeDir: "/Users/demo", platform: "darwin" }))
      .toBeNull();
  });

  it("scans dependencies via handleDependencies and returns accurate web/font/media MIME types", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-deps-mgr-"));
    tempDirs.push(dir);
    const manager = new SharedWorkspaceManager({ homeDir: dir });

    await writeFile(join(dir, "app.css"), "body { color: red; }", "utf8");
    await writeFile(join(dir, "app.js"), "console.log(1);", "utf8");
    const htmlPath = join(dir, "page.html");
    await writeFile(htmlPath, `<link rel="stylesheet" href="./app.css"><script src="./app.js"></script>`, "utf8");

    const depsRes = await manager.handleDependencies("dep-1", pathToFileURL(htmlPath).href);
    expect(depsRes.ok).toBe(true);
    expect(depsRes.path).toBe(htmlPath);
    expect(depsRes.dependencies.map(d => d.name)).toEqual(["app.css", "app.js"]);
    expect(depsRes.totalBytes).toBeGreaterThan(0);
    expect(RelayToDeviceMessageSchema.parse({ ...depsRes, protocolVersion: PROTOCOL_VERSION }).type).toBe("host.shared_workspace.dependencies.result");

    // Directory is rejected
    const dirDeps = await manager.handleDependencies("dep-dir", dir);
    expect(dirDeps.ok).toBe(false);
    expect(dirDeps.error).toBe("目标不是文件");

    // Accurate MIME types while preserving previewKind
    expect(classifyFile("style.css")).toEqual({ mimeType: "text/css; charset=utf-8", previewKind: "text" });
    expect(classifyFile("bundle.js")).toEqual({ mimeType: "text/javascript; charset=utf-8", previewKind: "text" });
    expect(classifyFile("mod.mjs")).toEqual({ mimeType: "text/javascript; charset=utf-8", previewKind: "text" });
    expect(classifyFile("legacy.cjs")).toEqual({ mimeType: "text/javascript; charset=utf-8", previewKind: "text" });
    expect(classifyFile("data.json")).toEqual({ mimeType: "application/json; charset=utf-8", previewKind: "text" });
    expect(classifyFile("feed.xml")).toEqual({ mimeType: "application/xml; charset=utf-8", previewKind: "text" });
    expect(classifyFile("font.woff")).toEqual({ mimeType: "font/woff", previewKind: "none" });
    expect(classifyFile("font.woff2")).toEqual({ mimeType: "font/woff2", previewKind: "none" });
    expect(classifyFile("font.ttf")).toEqual({ mimeType: "font/ttf", previewKind: "none" });
    expect(classifyFile("font.otf")).toEqual({ mimeType: "font/otf", previewKind: "none" });
    expect(classifyFile("favicon.ico")).toEqual({ mimeType: "image/x-icon", previewKind: "image" });
    expect(classifyFile("core.wasm")).toEqual({ mimeType: "application/wasm", previewKind: "none" });
    expect(classifyFile("photo.avif")).toEqual({ mimeType: "image/avif", previewKind: "image" });
    expect(classifyFile("vector.svg")).toEqual({ mimeType: "image/svg+xml", previewKind: "image" });
    expect(classifyFile("clip.mp4")).toEqual({ mimeType: "video/mp4", previewKind: "none" });
    expect(classifyFile("clip.webm")).toEqual({ mimeType: "video/webm", previewKind: "none" });
    expect(classifyFile("track.mp3")).toEqual({ mimeType: "audio/mpeg", previewKind: "none" });
    expect(classifyFile("sound.wav")).toEqual({ mimeType: "audio/wav", previewKind: "none" });
    expect(classifyFile("README.md")).toEqual({ mimeType: "text/plain; charset=utf-8", previewKind: "text" });
  });
});
