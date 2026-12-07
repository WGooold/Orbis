import Foundation
import Testing
@testable import OrbisCore

@Suite("Full-Disk File Workspace Protocol & Path Helpers")
struct SharedWorkspaceTests {
    @Test("Advertises host.workspace.v1 and parses system quick-access roots and path entries")
    func parsesWorkspaceRootsEntriesAndFileContent() {
        #expect(hostSharedWorkspaceFeature == "host.workspace.v1")
        #expect(readyAdmitsSharedWorkspace(["hostFeatures": ["host.workspace.v1"]]))
        #expect(!readyAdmitsSharedWorkspace(["hostFeatures": ["host.resources.v1"]]))

        let roots = parseSharedWorkspaceRoots([
            "roots": [
                ["kind": "home", "name": "主目录", "path": "/Users/demo"],
                ["kind": "desktop", "name": "桌面", "path": "/Users/demo/Desktop"],
                ["kind": "root", "name": "/", "path": "/"],
            ]
        ])
        #expect(roots.count == 3)
        #expect(roots[0] == SharedWorkspaceRootUi(kind: "home", name: "主目录", path: "/Users/demo"))

        let entries = parseSharedWorkspaceEntries([
            "entries": [
                [
                    "name": "spec.md",
                    "path": "/Users/demo/project/spec.md",
                    "kind": "file",
                    "sizeBytes": 1024,
                    "modifiedAtMs": 1_700_000_000_000,
                    "mimeType": "text/markdown",
                    "previewKind": "text",
                ]
            ]
        ])
        #expect(entries.count == 1)
        #expect(entries[0].path == "/Users/demo/project/spec.md")
        #expect(entries[0].previewKind == "text")

        let file = parseSharedWorkspaceFileContent([
            "ok": true,
            "path": "/Users/demo/project/spec.md",
            "name": "spec.md",
            "previewKind": "text",
            "sizeBytes": 12,
            "modifiedAtMs": 100,
            "encoding": "utf8",
            "content": "# Workspace\n",
        ])
        #expect(file?.path == "/Users/demo/project/spec.md")
        #expect(file?.isMarkdown == true)
        #expect(file?.content == "# Workspace\n")
    }

    @Test("Splits POSIX, Windows, and virtual drive paths into navigable breadcrumb targets")
    func splitsPathSegmentsAndParentDirectories() {
        let posix = sharedWorkspacePathSegments("/Volumes/WD1TB/Orbis")
        #expect(posix.map(\.label) == ["/", "Volumes", "WD1TB", "Orbis"])
        #expect(posix.map(\.targetPath) == ["/", "/Volumes", "/Volumes/WD1TB", "/Volumes/WD1TB/Orbis"])
        #expect(sharedWorkspaceParentDirectory(of: "/Volumes/WD1TB/Orbis/README.md") == "/Volumes/WD1TB/Orbis")
        #expect(sharedWorkspaceParentDirectory(of: "/README.md") == "/")

        let win = sharedWorkspacePathSegments("D:\\Work\\Orbis")
        #expect(win.map(\.label) == ["D:\\", "Work", "Orbis"])
        #expect(win.map(\.targetPath) == ["D:\\", "D:\\Work", "D:\\Work\\Orbis"])
        #expect(sharedWorkspaceParentDirectory(of: "D:\\Work\\Orbis\\app.kt") == "D:\\Work\\Orbis")
        #expect(sharedWorkspaceParentDirectory(of: "D:\\quick.txt") == "D:\\")
    }

    @Test("Builds path-addressed list, read, write, and rename messages without legacy rootId")
    func buildsPathAddressedPayloads() {
        let listMsg = buildSharedWorkspaceListMessage(protocolVersion: 1, requestId: "r1", path: "/Users/demo", query: " README ", offset: 200)
        #expect(listMsg["path"] as? String == "/Users/demo")
        #expect(listMsg["query"] as? String == "README")
        #expect(listMsg["offset"] as? Int == 200)
        #expect(listMsg["rootId"] == nil)

        let writeMsg = buildSharedWorkspaceWriteFileMessage(
            protocolVersion: 1,
            requestId: "w1",
            directoryPath: "/Users/demo",
            fileName: "notes.md",
            encoding: "utf8",
            content: "hello",
            overwrite: true
        )
        #expect(writeMsg["directoryPath"] as? String == "/Users/demo")
        #expect(writeMsg["fileName"] as? String == "notes.md")
        #expect(writeMsg["rootId"] == nil)

        let renameMsg = buildSharedWorkspaceRenameMessage(
            protocolVersion: 1,
            requestId: "ren1",
            path: "/Users/demo/notes.md",
            newName: "notes-final.md"
        )
        #expect(renameMsg["path"] as? String == "/Users/demo/notes.md")
        #expect(renameMsg["newName"] as? String == "notes-final.md")
    }
}
