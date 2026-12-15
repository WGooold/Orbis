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

    @Test("Context-menu download queues files, deduplicates active tasks, restarts paused/failed tasks, and rejects folders or offline state")
    @MainActor
    func contextMenuDownloadLifecycle() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("orbis-sw-dl-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let host = HostPairing(
            hostId: "host-1",
            hostName: "电脑",
            hostPub: "test-pub",
            pskRoot: "test-root",
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "dev-1", credential: "cred-1"),
            lan: []
        )
        let store = FileTransfers(root: root)
        var sentPaths: [String] = []
        store.send = { payload in
            if let command = payload["command"] as? [String: Any],
               command["type"] as? String == "file.download",
               let path = command["path"] as? String {
                sentPaths.append(path)
            }
            return true
        }

        let fileEntry = SharedWorkspaceEntryUi(
            name: "report.pdf",
            path: "/Projects/design/report.pdf",
            kind: "file",
            sizeBytes: 4096,
            modifiedAtMs: 1_700_000_000_000,
            mimeType: "application/pdf",
            previewKind: "pdf",
            itemCount: nil
        )
        let dirEntry = SharedWorkspaceEntryUi(
            name: "design",
            path: "/Projects/design",
            kind: "directory",
            sizeBytes: 0,
            modifiedAtMs: 1_700_000_000_000,
            mimeType: nil,
            previewKind: "none",
            itemCount: 3
        )

        // Offline cannot start download
        store.setConnection(host, connected: false)
        await store.waitForPendingIO()
        if case .unavailable = triggerSharedWorkspaceEntryDownload(entry: fileEntry, transfers: store) {
            // expected
        } else {
            Issue.record("Expected unavailable when disconnected")
        }
        #expect(store.currentTasks.isEmpty)

        // Connected: directories are rejected, files queue once and deduplicate while active
        store.setConnection(host, connected: true)
        await store.waitForPendingIO()
        if case .unavailable = triggerSharedWorkspaceEntryDownload(entry: dirEntry, transfers: store) {
            // expected
        } else {
            Issue.record("Expected unavailable for directories")
        }
        #expect(store.currentTasks.isEmpty)

        #expect(triggerSharedWorkspaceEntryDownload(entry: fileEntry, transfers: store) == .queued)
        await store.waitForPendingIO()
        #expect(store.currentTasks.count == 1)
        #expect(store.currentTasks[0].sourcePath == fileEntry.path)
        #expect(store.currentTasks[0].name == fileEntry.name)
        #expect(sentPaths == [fileEntry.path])

        // Second tap while queued/downloading must not spawn a duplicate transfer
        #expect(triggerSharedWorkspaceEntryDownload(entry: fileEntry, transfers: store) == .alreadyInProgress)
        #expect(store.currentTasks.count == 1)

        // Disconnecting pauses the active task; retrying while offline stays unavailable, then online restarts the same task
        store.setConnection(host, connected: false)
        await store.waitForPendingIO()
        #expect(store.currentTasks[0].status == "paused")
        if case .unavailable = triggerSharedWorkspaceEntryDownload(entry: fileEntry, transfers: store) {
            // expected
        } else {
            Issue.record("Expected unavailable when restarting a paused task offline")
        }

        store.setConnection(host, connected: true)
        await store.waitForPendingIO()
        #expect(triggerSharedWorkspaceEntryDownload(entry: fileEntry, transfers: store) == .queued)
        await store.waitForPendingIO()
        #expect(store.currentTasks.count == 1)
        #expect(sentPaths == [fileEntry.path, fileEntry.path])
    }

    @Test("Parses file://, POSIX, Windows, and relative Markdown link targets while rejecting web/unsafe schemes")
    func parsesMarkdownFileLinkTargets() throws {
        let ref = "orbis-message-file:" + String(repeating: "c", count: 64)
        let refParsed = try #require(parseMarkdownFileLinkTarget(ref))
        #expect(refParsed.path == ref && refParsed.line == nil)

        let fileSimple = try #require(parseMarkdownFileLinkTarget("file:///Users/demo/notes.md"))
        #expect(fileSimple.path == "/Users/demo/notes.md" && fileSimple.line == nil)

        let fileLine = try #require(parseMarkdownFileLinkTarget("file:///Users/demo/notes.md#L10-L20"))
        #expect(fileLine.path == "/Users/demo/notes.md" && fileLine.line == 10)

        let fileEncoded = try #require(parseMarkdownFileLinkTarget("file:///Users/demo/%E6%88%91%E7%9A%84%E6%96%87%E6%A1%A3/notes.md#L10-L20"))
        #expect(fileEncoded.path == "/Users/demo/我的文档/notes.md" && fileEncoded.line == 10)

        let fileRawUnicode = try #require(parseMarkdownFileLinkTarget("file:///Users/demo/我的文档/my notes.md#L4"))
        #expect(fileRawUnicode.path == "/Users/demo/我的文档/my notes.md" && fileRawUnicode.line == 4)

        let fileWin = try #require(parseMarkdownFileLinkTarget("file:///C:/Users/demo/notes.md#L5"))
        #expect(fileWin.path == "C:/Users/demo/notes.md" && fileWin.line == 5)

        let fileWinEncoded = try #require(parseMarkdownFileLinkTarget("file:///C%3A/Users/demo/notes.md"))
        #expect(fileWinEncoded.path == "C:/Users/demo/notes.md" && fileWinEncoded.line == nil)

        let posixCol = try #require(parseMarkdownFileLinkTarget("/Users/demo/App.swift:42:3"))
        #expect(posixCol.path == "/Users/demo/App.swift" && posixCol.line == 42)

        let winPath = try #require(parseMarkdownFileLinkTarget(#"C:\Work\notes.md:18-24"#))
        #expect(winPath.path == #"C:\Work\notes.md"# && winPath.line == 18)

        let rel1 = try #require(parseMarkdownFileLinkTarget("docs/adr/0051.md"))
        #expect(rel1.path == "docs/adr/0051.md" && rel1.line == nil)

        let rel2 = try #require(parseMarkdownFileLinkTarget("./notes.md"))
        #expect(rel2.path == "./notes.md" && rel2.line == nil)

        let rel3 = try #require(parseMarkdownFileLinkTarget("../foo/bar.ts#L5"))
        #expect(rel3.path == "../foo/bar.ts" && rel3.line == 5)

        let relDir = try #require(parseMarkdownFileLinkTarget("output/"))
        #expect(relDir.path == "output/" && relDir.line == nil)

        let relLine = try #require(parseMarkdownFileLinkTarget("README.md:9"))
        #expect(relLine.path == "README.md" && relLine.line == 9)

        // Rejected schemes & anchors
        for rejected in [
            "http://example.com/a.md",
            "https://example.com/a.md",
            "mailto:user@example.com",
            "tel:12345678",
            "data:image/png;base64,AAAA",
            "blob:https://example.com/123",
            "javascript:alert(1)",
            "about:blank",
            "sandbox:/mnt/data/report.pdf",
            "//cdn.example.com/app.js",
            "#section-heading",
            "?query=1",
            "customscheme:foo/bar",
        ] {
            #expect(parseMarkdownFileLinkTarget(rejected) == nil, "Expected \(rejected) to be rejected")
        }
    }

    @Test("Resolves relative POSIX and Windows paths cleanly against a base directory")
    func resolvesRelativePaths() {
        #expect(sharedWorkspaceResolveRelativePath(baseDir: "/Users/demo/docs", relativePath: "img/a.png") == "/Users/demo/docs/img/a.png")
        #expect(sharedWorkspaceResolveRelativePath(baseDir: "/Users/demo/docs", relativePath: "./notes.md?v=1#top") == "/Users/demo/docs/notes.md")
        #expect(sharedWorkspaceResolveRelativePath(baseDir: "/Users/demo/docs/sub", relativePath: "../assets/style.css") == "/Users/demo/docs/assets/style.css")
        #expect(sharedWorkspaceResolveRelativePath(baseDir: "/Users/demo", relativePath: "/etc/hosts") == "/etc/hosts")
        #expect(sharedWorkspaceResolveRelativePath(baseDir: #"C:\Users\demo\docs"#, relativePath: "../img/a.png") == #"C:\Users\demo\img\a.png"#)
        #expect(sharedWorkspaceResolveRelativePath(baseDir: "/Users/demo/docs", relativePath: #"C:\Temp\a.txt"#) == #"C:\Temp\a.txt"#)
    }

    @Test("Workspace directories group split replies only after all prose finishes")
    func workspaceDirectoriesGroupSplitReplies() throws {
        func part(_ id: String, _ text: String) -> ChatMessage {
            ChatMessage(messageId: id, role: "assistant", content: [ChatContent(type: "text", text: text, toolName: nil, artifact: nil)], timestamp: 1, isError: nil)
        }
        let rows = chatRows([
            part("first", "[a](src/a.ts#L1) [b](src/b.ts) [one](docs/one.md) 底层真"),
            part("second", "实上下文 [a again](/repo/src/a.ts#L2) [c](src/c.ts) [two](docs/two.md)"),
        ])
        #expect(rows.count == 1)
        let row = try #require(rows.first)
        let prose = assistantCardContent(row.messages).prose
        #expect(assistantCardWorkspaceDirectoryGroups(prose: prose, streamingMessageIds: ["second"], cwd: "/repo").isEmpty)
        #expect(assistantCardWorkspaceDirectoryGroups(prose: prose, streamingMessageIds: ["first"], cwd: "/repo").isEmpty)
        #expect(assistantCardWorkspaceDirectoryGroups(prose: prose, streamingMessageIds: [], cwd: "/repo") == [
            WorkspaceDirectoryGroup(directoryPath: "/repo/src", displayName: "src", fileCount: 3),
            WorkspaceDirectoryGroup(directoryPath: "/repo/docs", displayName: "docs", fileCount: 2),
        ])
    }

    @Test("Workspace directories ignore non-prose and non-assistant links")
    func workspaceDirectoriesIgnoreNonProseAndNonAssistantLinks() {
        func block(_ type: String) -> ChatContent {
            ChatContent(type: type, text: "[one](src/a.ts) [two](src/b.ts)", toolName: nil, artifact: nil)
        }
        let messages = [
            ChatMessage(messageId: "a", role: "assistant", content: ["thinking", "tool_call", "toolCall", "artifact", "render"].map(block), timestamp: 1, isError: nil),
            ChatMessage(messageId: "u", role: "user", content: [block("text")], timestamp: 2, isError: nil),
            ChatMessage(messageId: "t", role: "tool", content: [block("text")], timestamp: 3, isError: nil),
        ]
        #expect(assistantCardWorkspaceDirectoryGroups(prose: messages, streamingMessageIds: [], cwd: "/repo").isEmpty)
    }

    @Test("Extracts same-directory file groups from assistant Markdown ignoring code blocks, codespans, directories, and singletons")
    func extractsMessageWorkspaceDirectoryGroups() {
        let md = """
        Updated files:
        - [a.swift](ios/App/a.swift#L10)
        - [a.swift again](ios/App/a.swift#L25)
        - [b.swift](ios/App/b.swift:12)
        - [c.swift](file:///repo/ios/App/c.swift)
        - [doc1](docs/a.md) and [doc2](docs/b.md)
        - [single](scripts/only.py)
        - [dir](output/)
        - `[inline1](ignored/a.ts)` and `[inline2](ignored/b.ts)`
        - [web](https://example.com/a) and [web2](https://example.com/b)

        ```markdown
        [code1](fenced/a.md)
        [code2](fenced/b.md)
        ```
        """
        let groups = extractMessageWorkspaceDirectoryGroups(markdownTexts: [md], cwd: "/repo")
        #expect(groups == [
            WorkspaceDirectoryGroup(directoryPath: "/repo/ios/App", displayName: "App", fileCount: 3),
            WorkspaceDirectoryGroup(directoryPath: "/repo/docs", displayName: "docs", fileCount: 2),
        ])
    }

    @Test("Builds and parses list(sort), locate, and dependencies wire messages")
    func buildsAndParsesLocateSortAndDependenciesMessages() {
        let listMsg = buildSharedWorkspaceListMessage(
            protocolVersion: 19,
            requestId: "list-1",
            path: "/Users/demo",
            sort: "modified"
        )
        #expect(listMsg["sort"] as? String == "modified")

        let locateMsg = buildSharedWorkspaceLocateMessage(
            protocolVersion: 19,
            requestId: "loc-1",
            path: "docs/spec.md",
            cwd: "/Users/demo/repo",
            sort: "modified"
        )
        #expect(locateMsg["type"] as? String == "host.shared_workspace.locate")
        #expect(locateMsg["path"] as? String == "docs/spec.md")
        #expect(locateMsg["cwd"] as? String == "/Users/demo/repo")
        #expect(locateMsg["sort"] as? String == "modified")

        let located = parseSharedWorkspaceLocateResult([
            "ok": true,
            "kind": "file",
            "resolvedPath": "/Users/demo/repo/docs/spec.md",
            "directoryPath": "/Users/demo/repo/docs",
            "parentPath": "/Users/demo/repo",
            "entry": [
                "name": "spec.md",
                "path": "/Users/demo/repo/docs/spec.md",
                "kind": "file",
                "sizeBytes": 512,
                "modifiedAtMs": 1_700_000_000_000,
                "previewKind": "text",
            ],
            "entries": [
                [
                    "name": "spec.md",
                    "path": "/Users/demo/repo/docs/spec.md",
                    "kind": "file",
                    "sizeBytes": 512,
                    "modifiedAtMs": 1_700_000_000_000,
                    "previewKind": "text",
                ]
            ],
            "totalEntries": 1,
            "truncated": false,
            "sort": "modified",
        ])
        #expect(located.ok == true)
        #expect(located.kind == "file")
        #expect(located.resolvedPath == "/Users/demo/repo/docs/spec.md")
        #expect(located.directoryPath == "/Users/demo/repo/docs")
        #expect(located.entry?.previewKind == "text")
        #expect(located.entries.count == 1)
        #expect(located.sort == "modified")

        let depsReq = buildSharedWorkspaceDependenciesMessage(
            protocolVersion: 19,
            requestId: "dep-1",
            path: "/Users/demo/site/index.html"
        )
        #expect(depsReq["type"] as? String == "host.shared_workspace.dependencies")
        #expect(depsReq["path"] as? String == "/Users/demo/site/index.html")

        let depsRes = parseSharedWorkspaceDependenciesResult([
            "ok": true,
            "path": "/Users/demo/site/index.html",
            "totalBytes": 2_200_000,
            "truncated": false,
            "dependencies": [
                [
                    "reference": "assets/style.css",
                    "path": "/Users/demo/site/assets/style.css",
                    "name": "style.css",
                    "kind": "style",
                    "mimeType": "text/css",
                    "sizeBytes": 4096,
                    "modifiedAtMs": 100,
                    "exists": true,
                    "tooLargeForInline": false,
                ],
                [
                    "reference": "assets/hero.png",
                    "path": "/Users/demo/site/assets/hero.png",
                    "name": "hero.png",
                    "kind": "image",
                    "mimeType": "image/png",
                    "sizeBytes": 2_195_904,
                    "modifiedAtMs": 100,
                    "exists": true,
                    "tooLargeForInline": true,
                ],
            ],
        ])
        #expect(depsRes.ok == true)
        #expect(depsRes.dependencies.count == 2)
        #expect(depsRes.dependencies[0].kind == "style")
        #expect(depsRes.dependencies[1].tooLargeForInline == true)
        #expect(depsRes.totalBytes == 2_200_000)
    }

    private final class MockStorage: SecureStorage {
        var hosts = [HostPairing(
            hostId: "host-1",
            hostName: "Test Mac",
            hostPub: "test-public-key",
            pskRoot: Base64URL.encode(Data(repeating: 1, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "test-device", credential: "test-only"),
            lan: []
        )]
        func deviceIdentity() throws -> DeviceIdentity { .generate() }
        func savePairings(_ pairings: [HostPairing]) throws { hosts = pairings }
        func pairings() -> [HostPairing] { hosts }
    }

    @MainActor
    private final class MockTransport: OrbisTransport {
        var sent: [[String: Any]] = []
        var drain: (() async -> Void)?
        var receive: (([String: Any], String?) -> Void)?
        var state: ((ConnectionState, String?) -> Void)?
        func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) {
            completion(.failure(PairingError.invalidQR))
        }
        func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
            self.receive = receive
            self.state = state
            state(.connecting, nil)
        }
        func disconnect() {}
        func send(_ object: [String: Any]) -> Bool {
            sent.append(object)
            return true
        }
        func emit(_ object: [String: Any], channel: String? = "ctl") async {
            receive?(object, channel)
            await drain?()
        }
    }

    @MainActor
    private func makeConnectedWorkspaceStore() async -> (OrbisStore, MockTransport) {
        let transport = MockTransport()
        let store = OrbisStore(secure: MockStorage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        transport.state?(.secured, nil)
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [],
            "dshDesktop": NSNull(),
            "hostFeatures": ["device.features", hostSharedWorkspaceFeature],
            "deviceFeatures": [hostSharedWorkspaceFeature],
        ])
        return (store, transport)
    }

    @Test("HostConnection locate handles file preview, highlight-only, directory, and missing-file parent fallback")
    @MainActor
    func hostConnectionLocateModesAndFallback() async throws {
        let (store, transport) = await makeConnectedWorkspaceStore()
        let host = store.activeConnection
        #expect(host.supportsSharedWorkspace)

        // 1. Previewable file with openPreviewIfFile == true -> loads parent entries + highlights + issues read_file
        #expect(host.locateInSharedWorkspace(path: "docs/notes.md", cwd: "/repo", openPreviewIfFile: true))
        let locateReq1 = try #require(transport.sent.last)
        #expect(locateReq1["type"] as? String == "host.shared_workspace.locate")
        #expect(locateReq1["cwd"] as? String == "/repo")
        let reqId1 = try #require(locateReq1["requestId"] as? String)
        await transport.emit([
            "type": "host.shared_workspace.locate.result",
            "requestId": reqId1,
            "ok": true,
            "kind": "file",
            "resolvedPath": "/repo/docs/notes.md",
            "directoryPath": "/repo/docs",
            "parentPath": "/repo",
            "entry": ["name": "notes.md", "path": "/repo/docs/notes.md", "kind": "file", "sizeBytes": 20, "modifiedAtMs": 100, "previewKind": "text"],
            "entries": [["name": "notes.md", "path": "/repo/docs/notes.md", "kind": "file", "sizeBytes": 20, "modifiedAtMs": 100, "previewKind": "text"]],
        ])
        #expect(host.sharedWorkspaceCurrentPath == "/repo/docs")
        #expect(host.sharedWorkspaceHighlightedPath == "/repo/docs/notes.md")
        #expect(host.sharedWorkspaceEntries.count == 1)
        let readReq = try #require(transport.sent.last)
        #expect(readReq["type"] as? String == "host.shared_workspace.read_file")
        #expect(readReq["path"] as? String == "/repo/docs/notes.md")

        // 2. Non-previewable file (or openPreviewIfFile == false) -> highlights without opening preview
        #expect(host.locateInSharedWorkspace(path: "/repo/build/app.bin", openPreviewIfFile: true))
        let reqId2 = try #require(transport.sent.last?["requestId"] as? String)
        let sentCountBefore2 = transport.sent.count
        await transport.emit([
            "type": "host.shared_workspace.locate.result",
            "requestId": reqId2,
            "ok": true,
            "kind": "file",
            "resolvedPath": "/repo/build/app.bin",
            "directoryPath": "/repo/build",
            "parentPath": "/repo",
            "entry": ["name": "app.bin", "path": "/repo/build/app.bin", "kind": "file", "sizeBytes": 100, "modifiedAtMs": 100, "previewKind": "none"],
            "entries": [["name": "app.bin", "path": "/repo/build/app.bin", "kind": "file", "sizeBytes": 100, "modifiedAtMs": 100, "previewKind": "none"]],
        ])
        #expect(host.sharedWorkspaceCurrentPath == "/repo/build")
        #expect(host.sharedWorkspaceHighlightedPath == "/repo/build/app.bin")
        #expect(host.sharedWorkspacePreviewFile == nil)
        #expect(transport.sent.count == sentCountBefore2)

        // 3. Directory locate -> clears highlight & preview
        #expect(host.locateInSharedWorkspace(path: "/repo/docs", openPreviewIfFile: false))
        let reqId3 = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit([
            "type": "host.shared_workspace.locate.result",
            "requestId": reqId3,
            "ok": true,
            "kind": "directory",
            "resolvedPath": "/repo/docs",
            "directoryPath": "/repo/docs",
            "parentPath": "/repo",
            "entries": [],
        ])
        #expect(host.sharedWorkspaceCurrentPath == "/repo/docs")
        #expect(host.sharedWorkspaceHighlightedPath == nil)
        #expect(host.sharedWorkspacePreviewFile == nil)

        // 4. Missing file with existing parent directoryPath -> sets notice and lists parent
        #expect(host.locateInSharedWorkspace(path: "/repo/docs/deleted.md", openPreviewIfFile: true))
        let reqId4 = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit([
            "type": "host.shared_workspace.locate.result",
            "requestId": reqId4,
            "ok": false,
            "directoryPath": "/repo/docs",
            "error": "Not found",
        ])
        #expect(host.sharedWorkspaceNotice == L10n.tr("目录不存在，已定位到上一级"))
        let fallbackList = try #require(transport.sent.last)
        #expect(fallbackList["type"] as? String == "host.shared_workspace.list")
        #expect(fallbackList["path"] as? String == "/repo/docs")
    }

    @Test("Independent sub-resource fetches and dependency scans never clobber the active preview file")
    @MainActor
    func subResourceFetchAndDependencyScanStayIsolatedFromPreview() async throws {
        let (store, transport) = await makeConnectedWorkspaceStore()
        let host = store.activeConnection

        // Open main HTML preview
        host.readSharedWorkspaceFile(path: "/site/index.html")
        let mainReadId = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit([
            "type": "host.shared_workspace.read_file.result",
            "requestId": mainReadId,
            "ok": true,
            "path": "/site/index.html",
            "name": "index.html",
            "mimeType": "text/html",
            "previewKind": "html",
            "sizeBytes": 12,
            "modifiedAtMs": 100,
            "encoding": "utf8",
            "content": "<h1>Hi</h1>",
        ])
        #expect(host.sharedWorkspacePreviewFile?.path == "/site/index.html")

        // Fetch CSS sub-resource concurrently -> must NOT overwrite sharedWorkspacePreviewFile
        var fetched: SharedWorkspaceResourceFetchResult?
        host.fetchSharedWorkspaceResource(path: "/site/app.css") { result in
            fetched = result
        }
        let resReq = try #require(transport.sent.last)
        let resReqId = try #require(resReq["requestId"] as? String)
        #expect(resReqId.hasPrefix("shared-ws-res:"))
        await transport.emit([
            "type": "host.shared_workspace.read_file.result",
            "requestId": resReqId,
            "ok": true,
            "path": "/site/app.css",
            "name": "app.css",
            "mimeType": "text/css",
            "previewKind": "text",
            "sizeBytes": 10,
            "modifiedAtMs": 100,
            "encoding": "utf8",
            "content": "body{margin:0}",
        ])
        if case .loaded(let data, let mime) = fetched {
            #expect(String(data: data, encoding: .utf8) == "body{margin:0}")
            #expect(mime == "text/css")
        } else {
            Issue.record("Expected loaded CSS resource")
        }
        #expect(host.sharedWorkspacePreviewFile?.path == "/site/index.html")

        // Second fetch hits in-memory cache without sending another wire request
        let sentBeforeCache = transport.sent.count
        var cachedResult: SharedWorkspaceResourceFetchResult?
        host.fetchSharedWorkspaceResource(path: "/site/app.css") { cachedResult = $0 }
        #expect(transport.sent.count == sentBeforeCache)
        if case .loaded(let data, _) = cachedResult {
            #expect(String(data: data, encoding: .utf8) == "body{margin:0}")
        } else {
            Issue.record("Expected cache hit")
        }

        // Scan dependencies -> populates state, then clears when preview closes
        host.scanSharedWorkspaceDependencies(path: "/site/index.html")
        let depReqId = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit([
            "type": "host.shared_workspace.dependencies.result",
            "requestId": depReqId,
            "ok": true,
            "path": "/site/index.html",
            "totalBytes": 10,
            "dependencies": [[
                "reference": "app.css",
                "path": "/site/app.css",
                "name": "app.css",
                "kind": "style",
                "mimeType": "text/css",
                "sizeBytes": 10,
                "modifiedAtMs": 100,
                "exists": true,
                "tooLargeForInline": false,
            ]],
        ])
        #expect(host.sharedWorkspaceDependencies.count == 1)
        #expect(host.sharedWorkspaceDependenciesTotalBytes == 10)
        host.clearSharedWorkspacePreview()
        #expect(host.sharedWorkspaceDependencies.isEmpty)
    }

    @Test("Multi-select batch download queues all selected files, skips directories, and deduplicates")
    @MainActor
    func multiSelectBatchDownloadQueuesSelectedFiles() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("orbis-sw-batch-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let host = HostPairing(
            hostId: "host-1",
            hostName: "电脑",
            hostPub: "test-pub",
            pskRoot: "test-root",
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "dev-1", credential: "cred-1"),
            lan: []
        )
        let store = FileTransfers(root: root)
        store.send = { _ in true }
        store.setConnection(host, connected: true)
        await store.waitForPendingIO()

        let entries = [
            SharedWorkspaceEntryUi(name: "dir", path: "/p/dir", kind: "directory", sizeBytes: 0, modifiedAtMs: 1, mimeType: nil, previewKind: "none", itemCount: 2),
            SharedWorkspaceEntryUi(name: "a.png", path: "/p/a.png", kind: "file", sizeBytes: 100, modifiedAtMs: 1, mimeType: "image/png", previewKind: "image", itemCount: nil),
            SharedWorkspaceEntryUi(name: "b.md", path: "/p/b.md", kind: "file", sizeBytes: 200, modifiedAtMs: 1, mimeType: "text/markdown", previewKind: "text", itemCount: nil),
            SharedWorkspaceEntryUi(name: "a.png", path: "/p/a.png", kind: "file", sizeBytes: 100, modifiedAtMs: 1, mimeType: "image/png", previewKind: "image", itemCount: nil),
        ]
        let first = triggerSharedWorkspaceBatchDownload(entries: entries, transfers: store)
        #expect(first.queued == 2)
        #expect(first.alreadyInProgress == 0)
        #expect(first.firstError == nil)

        let second = triggerSharedWorkspaceBatchDownload(entries: entries, transfers: store)
        #expect(second.queued == 0)
        #expect(second.alreadyInProgress == 2)
    }
}
