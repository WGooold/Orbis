import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_SHARED_WORKSPACE,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  SHARED_WORKSPACE_DEFAULT_LIST_LIMIT,
  SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES,
  type SharedWorkspaceRoot,
} from "@orbis/protocol";
import { SharedWorkspaceManager } from "./shared-workspace-manager.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("SharedWorkspaceManager & host.shared-workspace.v1 protocol", () => {
  it("validates feature token and read/write/rename/query/thumbnail protocol messages", () => {
    expect(HOST_FEATURE_SHARED_WORKSPACE).toBe("host.shared-workspace.v1");

    const rootsReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.roots.read",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
    });
    expect(rootsReq.type).toBe("host.shared_workspace.roots.read");

    const listReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.list",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-2",
      rootId: "ws-123",
      relPath: "design",
      query: "needle",
    });
    if (listReq.type !== "host.shared_workspace.list") throw new Error("unexpected");
    expect(listReq.query).toBe("needle");

    const readReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.read_file",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-3",
      rootId: "ws-123",
      relPath: "design/home.png",
      thumbnailMaxPx: 220,
    });
    if (readReq.type !== "host.shared_workspace.read_file") throw new Error("unexpected");
    expect(readReq.thumbnailMaxPx).toBe(220);

    const writeReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.write_file",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-4",
      rootId: "ws-123",
      relPath: "design/uploaded.png",
      encoding: "base64",
      content: "iVBORw0KGgo=",
      overwrite: true,
    });
    expect(writeReq.type).toBe("host.shared_workspace.write_file");

    const renameReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.rename",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-5",
      rootId: "ws-123",
      relPath: "design/uploaded.png",
      newName: "final.png",
    });
    expect(renameReq.type).toBe("host.shared_workspace.rename");

    const listRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.list.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-2",
      ok: true,
      rootId: "ws-123",
      relPath: "design",
      query: "needle",
      entries: [],
      totalEntries: 350,
      truncated: true,
    });
    if (listRes.type !== "host.shared_workspace.list.result") throw new Error("unexpected");
    expect(listRes.totalEntries).toBe(350);
    expect(listRes.truncated).toBe(true);

    const tooLargeReadRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.read_file.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-3",
      ok: false,
      rootId: "ws-123",
      relPath: "design/huge.pdf",
      name: "huge.pdf",
      previewKind: "pdf",
      sizeBytes: 5 * 1024 * 1024,
      modifiedAtMs: 1700000000000,
      tooLarge: true,
      error: "文件较大，可通过分片通道加载预览",
    });
    if (tooLargeReadRes.type !== "host.shared_workspace.read_file.result") throw new Error("unexpected");
    expect(tooLargeReadRes.tooLarge).toBe(true);

    const rootsRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.roots.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
      ok: true,
      roots: [{ id: "ws-123", name: "Orbis", path: "/tmp/orbis", enabled: true, readOnly: true, available: true }],
    });
    expect(rootsRes.type).toBe("host.shared_workspace.roots.result");

    const writeRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.write_file.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-4",
      ok: true,
      rootId: "ws-123",
      relPath: "design/uploaded.png",
      entry: {
        name: "uploaded.png",
        relPath: "design/uploaded.png",
        kind: "file",
        sizeBytes: 8,
        modifiedAtMs: 1700000000000,
        mimeType: "image/png",
        previewKind: "image",
      },
    });
    expect(writeRes.type).toBe("host.shared_workspace.write_file.result");

    const renameRes = RelayToDeviceMessageSchema.parse({
      type: "host.shared_workspace.rename.result",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-5",
      ok: true,
      rootId: "ws-123",
      relPath: "design/uploaded.png",
      newRelPath: "design/final.png",
    });
    expect(renameRes.type).toBe("host.shared_workspace.rename.result");
  });

  it("persists roots, lists sorted entries without child-dir fan-out, reads text/binary files, and blocks traversal/symlink escapes", async () => {
    const stateDir = await makeTempDir("orbis-sw-state-");
    const rootDir = await makeTempDir("orbis-sw-root-");
    const outsideDir = await makeTempDir("orbis-sw-outside-");

    await mkdir(join(rootDir, "design"), { recursive: true });
    await writeFile(join(rootDir, "README.md"), "# Orbis Shared Workspace\n", "utf8");
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    await writeFile(join(rootDir, "design", "home.png"), pngHeader);
    await writeFile(join(outsideDir, "secret.txt"), "top-secret", "utf8");
    await symlink(join(outsideDir, "secret.txt"), join(rootDir, "escape.txt"));

    const manager = new SharedWorkspaceManager(stateDir);
    const added = await manager.addRoot(rootDir, "测试工作区");
    expect(added.name).toBe("测试工作区");
    expect(added.enabled).toBe(true);
    expect(added.readOnly).toBe(true);
    expect(added.available).toBe(true);

    // Reload from disk in a fresh manager instance
    const reloaded = new SharedWorkspaceManager(stateDir);
    const rootsResult = await reloaded.handleRootsRead("r-1");
    expect(rootsResult.ok).toBe(true);
    expect(rootsResult.roots).toHaveLength(1);
    expect(rootsResult.roots[0]!.id).toBe(added.id);

    // List root directory: symlink escaping root must be omitted
    const listRoot = await reloaded.handleList("r-2", added.id, "");
    expect(listRoot.ok).toBe(true);
    expect(listRoot.entries.map(e => e.name)).toEqual(["design", "README.md"]);
    expect(listRoot.entries[0]!.kind).toBe("directory");
    expect(listRoot.entries[0]!.itemCount).toBeUndefined();
    expect(listRoot.entries[1]!.previewKind).toBe("text");
    expect(listRoot.totalEntries).toBe(2);

    // Read UTF-8 text file
    const readText = await reloaded.handleReadFile("r-3", added.id, "README.md");
    expect(readText.ok).toBe(true);
    expect(readText.encoding).toBe("utf8");
    expect(readText.content).toBe("# Orbis Shared Workspace\n");

    // Read binary PNG file
    const readPng = await reloaded.handleReadFile("r-4", added.id, "design/home.png");
    expect(readPng.ok).toBe(true);
    expect(readPng.encoding).toBe("base64");
    expect(readPng.mimeType).toBe("image/png");
    expect(readPng.previewKind).toBe("image");
    expect(Buffer.from(readPng.content!, "base64")).toEqual(pngHeader);

    // Reject path traversal and symlink escape
    const traversal = await reloaded.handleList("r-5", added.id, "../outside");
    expect(traversal.ok).toBe(false);

    const escapeRead = await reloaded.handleReadFile("r-6", added.id, "escape.txt");
    expect(escapeRead.ok).toBe(false);

    // Remove root
    expect(await reloaded.removeRoot(added.id)).toBe(true);
    expect((await reloaded.listRoots({ includeDisabled: true }))).toHaveLength(0);
  });

  it("caps large directories at 200 items, supports server-side search beyond item 200, excerpts large logs, and guards >1.5MB binaries", async () => {
    const stateDir = await makeTempDir("orbis-sw-perf-state-");
    const rootDir = await makeTempDir("orbis-sw-perf-root-");
    await mkdir(join(rootDir, "many"), { recursive: true });

    await Promise.all(
      Array.from({ length: 260 }, (_, idx) => {
        const padded = String(idx + 1).padStart(4, "0");
        const name = idx === 244 ? `file-${padded}-needle-target.txt` : `file-${padded}.txt`;
        return writeFile(join(rootDir, "many", name), `entry-${idx + 1}`, "utf8");
      }),
    );

    // Oversized binary (> 1.5 MB) and oversized UTF-8 log (> 256 KB)
    const bigPdf = Buffer.alloc(SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES + 128 * 1024, 0x25);
    await writeFile(join(rootDir, "large-spec.pdf"), bigPdf);

    const headMarker = "HEAD_LINE_0001_START\n";
    const middleFiller = "middle-log-entry-0123456789abcdef\n".repeat(12_000);
    const tailMarker = "\nTAIL_LINE_9999_FINAL\n";
    await writeFile(join(rootDir, "build.log"), headMarker + middleFiller + tailMarker, "utf8");

    const manager = new SharedWorkspaceManager(stateDir);
    const root = await manager.addRoot(rootDir, "压测目录");

    const listed = await manager.handleList("p-1", root.id, "many");
    expect(listed.ok).toBe(true);
    expect(listed.entries).toHaveLength(SHARED_WORKSPACE_DEFAULT_LIST_LIMIT);
    expect(listed.totalEntries).toBe(260);
    expect(listed.truncated).toBe(true);
    expect(listed.entries.some(e => e.name.includes("needle-target"))).toBe(false);

    // Server-side search finds file #245 beyond the initial 200 slice
    const searched = await manager.handleList("p-2", root.id, "many", "NEEDLE-TARGET");
    expect(searched.ok).toBe(true);
    expect(searched.query).toBe("NEEDLE-TARGET");
    expect(searched.entries).toHaveLength(1);
    expect(searched.entries[0]!.name).toBe("file-0245-needle-target.txt");
    expect(searched.truncated).toBeUndefined();

    // > 1.5 MB binary returns tooLarge: true with metadata instead of blowing up mobile queues
    const readBigPdf = await manager.handleReadFile("p-3", root.id, "large-spec.pdf");
    expect(readBigPdf.ok).toBe(false);
    expect(readBigPdf.tooLarge).toBe(true);
    expect(readBigPdf.previewKind).toBe("pdf");
    expect(readBigPdf.sizeBytes).toBe(bigPdf.byteLength);
    expect(readBigPdf.content).toBeUndefined();

    // > 256 KB text returns instant head+tail excerpt with truncated: true
    const readLog = await manager.handleReadFile("p-4", root.id, "build.log");
    expect(readLog.ok).toBe(true);
    expect(readLog.truncated).toBe(true);
    expect(readLog.encoding).toBe("utf8");
    expect(readLog.content).toContain("HEAD_LINE_0001_START");
    expect(readLog.content).toContain("TAIL_LINE_9999_FINAL");
    expect(Buffer.byteLength(readLog.content!, "utf8")).toBeLessThan(120 * 1024);

    // On macOS, Host downsamples large raster images when thumbnailMaxPx is requested
    if (process.platform === "darwin") {
      const sampleSrc = "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/FinderIcon.icns";
      const bigPng = join(rootDir, "poster.png");
      await execFileAsync("/usr/bin/sips", ["-z", "1200", "1200", "-s", "format", "png", sampleSrc, "--out", bigPng]).catch(async () => {
        // Fallback if sample icon path differs: create via python/sips not needed if absent
      });
      const exists = await manager.handleList("p-check", root.id, "", "poster.png");
      if (exists.entries.length === 1) {
        const thumbRes = await manager.handleReadFile("p-5", root.id, "poster.png", undefined, 220);
        expect(thumbRes.ok).toBe(true);
        expect(thumbRes.encoding).toBe("base64");
        expect(thumbRes.sizeBytes!).toBeLessThan(64 * 1024);
      }
    }
  });

  it("supports toggling enabled/readOnly, notifies subscribers, and enforces readOnly on write_file and rename", async () => {
    const stateDir = await makeTempDir("orbis-sw-mut-state-");
    const rootDir = await makeTempDir("orbis-sw-mut-root-");
    await mkdir(join(rootDir, "docs"), { recursive: true });

    const manager = new SharedWorkspaceManager(stateDir);
    const events: SharedWorkspaceRoot[][] = [];
    const unsub = manager.subscribe(roots => events.push(roots));

    const added = await manager.addRoot(rootDir, "项目文档", true);
    expect(events).toHaveLength(1);
    expect(events[0]).toHaveLength(1);

    // Read-only root must reject write_file and rename
    const deniedWrite = await manager.handleWriteFile("w-1", added.id, "docs/note.md", "utf8", "hello");
    expect(deniedWrite.ok).toBe(false);
    expect(deniedWrite.error).toContain("仅查看");

    // Enable write permission via updateRoot
    const writable = await manager.updateRoot(added.id, { readOnly: false });
    expect(writable.readOnly).toBe(false);
    expect(events).toHaveLength(2);
    expect(events[1]![0]!.readOnly).toBe(false);

    // Write UTF-8 file inside subfolder
    const okWrite = await manager.handleWriteFile("w-2", added.id, "docs/note.md", "utf8", "# Note\n");
    expect(okWrite.ok).toBe(true);
    expect(okWrite.entry?.name).toBe("note.md");

    // Duplicate write without overwrite=true must reject
    const dupWrite = await manager.handleWriteFile("w-3", added.id, "docs/note.md", "utf8", "# Overwritten\n", false);
    expect(dupWrite.ok).toBe(false);

    // Overwrite=true succeeds
    const overWrite = await manager.handleWriteFile("w-4", added.id, "docs/note.md", "utf8", "# Updated\n", true);
    expect(overWrite.ok).toBe(true);

    // Rename file within directory
    const renamed = await manager.handleRename("rn-1", added.id, "docs/note.md", "changelog.md");
    expect(renamed.ok).toBe(true);
    expect(renamed.newRelPath).toBe("docs/changelog.md");

    // Reject rename with slash / traversal
    const badRename = await manager.handleRename("rn-2", added.id, "docs/changelog.md", "../outside.md");
    expect(badRename.ok).toBe(false);

    // Disabling root hides it from mobile handleRootsRead/handleList while keeping it in includeDisabled
    await manager.updateRoot(added.id, { enabled: false });
    expect((await manager.handleRootsRead("r-disabled")).roots).toHaveLength(0);
    expect((await manager.listRoots({ includeDisabled: true }))).toHaveLength(1);
    expect((await manager.handleList("l-disabled", added.id, "")).ok).toBe(false);

    unsub();
  });
});
