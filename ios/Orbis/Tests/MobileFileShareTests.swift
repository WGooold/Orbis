import Foundation
import CryptoKit
import Testing
@testable import OrbisCore

@Suite("FILE-SHARE-01: share original files") @MainActor
struct MobileFileShareTests {
    private func entry(_ bytes: Int64, kind: String = "file") -> SharedWorkspaceEntryUi {
        .init(name: "报告.pdf", path: "/work/报告.pdf", kind: kind, sizeBytes: bytes,
              modifiedAtMs: 0, mimeType: "application/pdf", previewKind: "pdf", itemCount: nil)
    }

    private func host() -> HostPairing {
        HostPairing(hostId: "host", hostName: "电脑", hostPub: "test-pub", pskRoot: "test-root",
                    relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "test-device", credential: "test-only"), lan: [])
    }

    private func root() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString) }

    @Test func localDownloadIsUsedOfflineWithOriginalFilenameAndMissingFileIsRejected() async throws {
        let root = root(); defer { try? FileManager.default.removeItem(at: root) }
        let store = FileTransfers(root: root.appendingPathComponent("downloads"))
        store.setConnection(host(), connected: false)
        await store.waitForPendingIO()
        let bytes = Data([42, 0, 78])
        store.previewSeedCompletedDownload(id: "test-file", hostId: "host", sourcePath: entry(3).path,
                                           name: "报告.pdf", data: bytes)
        store.send = { _ in Issue.record("An on-disk file should not use the connection"); return false }
        let cache = root.appendingPathComponent("shares")
        let url = try await MobileFileShare.prepareWorkspace(entry(3), transfers: store, cachedBytes: nil, root: cache)
        #expect(url.lastPathComponent == "报告.pdf")
        #expect(try Data(contentsOf: url) == bytes)
        let task = try #require(store.completedLocalDownload("test-file"))
        let original = URL(fileURLWithPath: try #require(task.localPath))
        try FileManager.default.removeItem(at: original)
        #expect(try Data(contentsOf: url) == bytes) // Already handed-off files survive deletion of the download.
        await #expect(throws: MobileFileShareError.missingDownload) {
            try await MobileFileShare.prepareDownload(task, root: cache)
        }
    }

    @Test func cachedBytesHaveToMatchOriginalSizeAndOnlyFilesAreEligible() async throws {
        let root = root(); defer { try? FileManager.default.removeItem(at: root) }
        let store = FileTransfers(root: root)
        #expect(!MobileFileShare.canShare(entry(0, kind: "directory")))
        #expect(MobileFileShare.safeName("../a.pdf") == ".._a.pdf")
        #expect(MobileFileShare.safeName(String(repeating: "图", count: 140) + ".pdf").hasSuffix(".pdf"))
        #expect(MobileFileShare.safeName("..") == "file")
        let bytes = Data([1, 2])
        let url = try await MobileFileShare.prepareWorkspace(entry(2), transfers: store, cachedBytes: bytes, root: root)
        #expect(try Data(contentsOf: url) == bytes)
        await #expect(throws: MobileFileShareError.offline) {
            try await MobileFileShare.prepareWorkspace(entry(100), transfers: store, cachedBytes: bytes, root: root)
        }
        await #expect(throws: MobileFileShareError.tooLarge) {
            try await MobileFileShare.prepareWorkspace(entry(MobileFileShare.maximumDownloadBytes + 1), transfers: store, cachedBytes: nil, root: root)
        }
    }

    @Test func uncachedFileUsesVerifiedTransferAndNeverCreatesDownloadRecord() async throws {
        let root = root(); defer { try? FileManager.default.removeItem(at: root) }
        let store = FileTransfers(root: root.appendingPathComponent("downloads"))
        store.setConnection(host(), connected: true)
        let bytes = Data([6, 8, 2, 0])
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let chunk = try ArtifactChunk(runtimeId: "host", transferId: "share-transfer", offset: 0, bytes: bytes).encoded()
        var requests = 0
        store.send = { message in
            if let command = message["command"] as? [String: Any], command["type"] as? String == "file.download",
               let id = message["commandId"] as? String {
                requests += 1
                #expect(command["path"] as? String == "/work/报告.pdf")
                #expect(id.hasPrefix(MobileFileShare.commandPrefix))
                #expect(store.currentTasks.isEmpty)
                Task { @MainActor in
                    store.consume(["type": "artifact.started", "commandId": id, "transferId": "share-transfer",
                                   "artifact": ["fileName": "报告.pdf", "size": bytes.count, "sha256": hash]])
                }
            } else if message["type"] as? String == "artifact.read" {
                Task { @MainActor in store.consume(["type": "_artifact.chunk", "data": chunk]) }
            }
            return true
        }
        let url = try await MobileFileShare.prepareWorkspace(entry(4), transfers: store, cachedBytes: nil, root: root.appendingPathComponent("shares"))
        #expect(requests == 1)
        #expect(try Data(contentsOf: url) == bytes)
        await store.waitForPendingIO()
        #expect(store.tasks.isEmpty)
        let reopened = FileTransfers(root: root.appendingPathComponent("downloads"))
        await reopened.waitForPendingIO()
        #expect(reopened.tasks.isEmpty)
    }

    @Test func oversizedOfferIsRejectedBeforeAnyChunkIsRequested() async throws {
        let root = root(); defer { try? FileManager.default.removeItem(at: root) }
        let store = FileTransfers(root: root.appendingPathComponent("downloads"))
        store.setConnection(host(), connected: true)
        var cancelled = false
        store.send = { message in
            #expect(message["type"] as? String != "artifact.read")
            let command = message["command"] as? [String: Any]
            if command?["type"] as? String == "file.download", let id = message["commandId"] as? String {
                Task { @MainActor in
                    store.consume(["type": "artifact.started", "commandId": id, "transferId": "oversized",
                                   "artifact": ["size": MobileFileShare.maximumDownloadBytes + 1, "sha256": String(repeating: "0", count: 64)]])
                }
            } else if command?["type"] as? String == "artifact.cancel" {
                cancelled = command?["transferId"] as? String == "oversized"
            }
            return true
        }
        let cache = root.appendingPathComponent("shares")
        await #expect(throws: MobileFileShareError.tooLarge) {
            try await MobileFileShare.prepareWorkspace(entry(2), transfers: store, cachedBytes: nil, root: cache)
        }
        #expect(cancelled)
        #expect(store.tasks.isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: cache.path).isEmpty)
    }

    @Test func cancellingRemovesPartialAndDeclinesLateOffer() async throws {
        let root = root(); defer { try? FileManager.default.removeItem(at: root) }
        let store = FileTransfers(root: root.appendingPathComponent("downloads"))
        store.setConnection(host(), connected: true)
        let (requests, signal) = AsyncStream<String>.makeStream()
        var rejected = false
        store.send = { message in
            let command = message["command"] as? [String: Any]
            if command?["type"] as? String == "file.download", let id = message["commandId"] as? String {
                signal.yield(id); signal.finish()
            }
            if command?["type"] as? String == "artifact.cancel" { rejected = command?["transferId"] as? String == "late" }
            return true
        }
        let cache = root.appendingPathComponent("shares")
        let prepare = Task { try await MobileFileShare.prepareWorkspace(entry(2), transfers: store, cachedBytes: nil, root: cache) }
        var iter = requests.makeAsyncIterator()
        let id = try #require(await iter.next())
        prepare.cancel()
        await #expect(throws: CancellationError.self) { try await prepare.value }
        store.consume(["type": "artifact.started", "commandId": id, "transferId": "late"])
        #expect(rejected)
        #expect(store.tasks.isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: cache.path).isEmpty)
        await store.waitForPendingIO()
    }
}
