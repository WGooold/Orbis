import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_SHARED_WORKSPACE,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  type SharedWorkspaceRoot,
} from "@orbis/protocol";
import { SharedWorkspaceManager } from "./shared-workspace-manager.js";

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
  it("validates feature token and read/write/rename protocol messages", () => {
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
    });
    expect(listReq.type).toBe("host.shared_workspace.list");

    const readReq = DeviceE2ePayloadSchema.parse({
      type: "host.shared_workspace.read_file",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-3",
      rootId: "ws-123",
      relPath: "design/home.png",
    });
    expect(readReq.type).toBe("host.shared_workspace.read_file");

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

  it("persists roots, counts directory items, reads text/binary files, and blocks traversal/symlink escapes", async () => {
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

    // List root directory: symlink escaping root must be omitted, and directory itemCount populated
    const listRoot = await reloaded.handleList("r-2", added.id, "");
    expect(listRoot.ok).toBe(true);
    expect(listRoot.entries.map(e => e.name)).toEqual(["design", "README.md"]);
    expect(listRoot.entries[0]!.kind).toBe("directory");
    expect(listRoot.entries[0]!.itemCount).toBe(1);
    expect(listRoot.entries[1]!.previewKind).toBe("text");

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
