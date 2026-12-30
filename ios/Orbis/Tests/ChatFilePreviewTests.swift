import Compression
import CryptoKit
import Foundation
import Testing
@testable import OrbisCore

@Suite("FILE-PREVIEW-03") @MainActor
struct ChatFilePreviewTests {
    @MainActor private final class Peer {
        var sent: [[String: Any]] = []
        var now: Duration = .zero
        let preview: ChatFilePreview
        init() {
            var readClock: () -> Duration = { .zero }
            preview = ChatFilePreview(automaticTick: false, elapsed: { readClock() })
            readClock = { [weak self] in self?.now ?? .zero }
            preview.send = { [weak self] message in self?.sent.append(message); return true }
        }
        let reference = "orbis-message-file:test"
        func key(_ name: String = "report.html", block: String = "message:block:0", session: String = "session") -> ChatFilePreview.Key {
            .init(session: session, block: block, source: .reference(reference), name: name)
        }
        func open(_ name: String = "report.html", block: String = "message:block:0", session: String = "session") {
            preview.open(key(name, block: block, session: session))
        }
        func authenticate(web: Bool = true, native: Bool = true) { preview.authenticated(host: "host", supportsWeb: web, supportsNative: native) }
        var commands: [[String: Any]] { sent.filter { $0["type"] as? String == "runtime.command" } }
        var lastCommand: [String: Any] { commands.last?["command"] as? [String: Any] ?? [:] }
        var commandID: String { commands.last?["commandId"] as? String ?? "missing" }
        var web: [String: Any] { lastCommand["web"] as? [String: Any] ?? [:] }
        var reads: [[String: Any]] { sent.filter { $0["type"] as? String == "artifact.read" } }
        var cancels: [String] { commands.compactMap { ($0["command"] as? [String: Any]).flatMap { $0["type"] as? String == "artifact.cancel" ? $0["transferId"] as? String : nil } } }
        func started(_ command: String, transfer: String, body: Data, sent wire: Data? = nil, resource: String = "report.html",
                     mime: String = "text/html; charset=utf-8", notModified: Bool = false, hash: String? = nil) -> [String: Any] {
            var reply: [String: Any] = ["type": "file.preview.started", "protocolVersion": orbisProtocolVersion, "runtimeId": "host",
                "commandId": command, "transferId": transfer, "referenceId": reference, "artifactId": UUID().uuidString, "format": "web",
                "size": (wire ?? body).count, "contentSize": body.count, "encoding": wire == nil ? "identity" : "deflate-raw",
                "mimeType": mime, "resource": resource, "sha256": hash ?? digest(body)]
            if notModified { reply["notModified"] = true }
            return reply
        }
        func chunk(_ transfer: String, _ offset: Int, _ bytes: Data) -> ArtifactChunk {
            .init(runtimeId: "host", transferId: transfer, offset: Int64(offset), bytes: bytes)
        }
    }
    private static func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    private func digest(_ data: Data) -> String { Self.digest(data) }
    private func deflate(_ data: Data) -> Data {
        var output = Data(count: data.count + 1024)
        let count = output.withUnsafeMutableBytes { destination in
            data.withUnsafeBytes { source in
                compression_encode_buffer(destination.bindMemory(to: UInt8.self).baseAddress!, data.count + 1024,
                                          source.bindMemory(to: UInt8.self).baseAddress!, data.count, nil, COMPRESSION_ZLIB)
            }
        }
        output.count = count
        return output
    }
    private func settle(_ preview: ChatFilePreview) async throws {
        for _ in 0..<200 {
            if preview.current?.phase != .loading { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("preview verification did not settle")
    }
    private func page(_ count: Int) -> Data {
        var bytes = Data("<!doctype html><script>document.title='x'</script>".utf8)
        while bytes.count < count { bytes.append(contentsOf: (0..<64).map { _ in UInt8.random(in: 97...122) }) }
        return bytes.prefix(count)
    }

    @Test func markdownPreviewUsesTheExistingTextWireFormat() throws {
        let format = try #require(ChatFilePreview.Format(fileName: "Release-Notes.MD"))
        #expect(format == .markdown)
        #expect(format.wireValue == "text")
        #expect(ChatFilePreview.Source.reference("orbis-message-file:test").command(format: format)["previewFormat"] as? String == "text")
        #expect(format.budget == 256 * 1024)
        #expect(format.matchesBytes(Data("# Release notes\n".utf8)))
        #expect(!format.matchesBytes(Data([0x23, 0x00])))
    }

    // SC124 / SC126: the range sent with the reply may arrive first; the rest is pulled through a window
    // that narrows while the chat is busy, and the original page becomes the card's entry once verified.
    @Test func entryUsesThePushedRangeAndABoundedWindow() async throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate()
        #expect(peer.sent.isEmpty)
        peer.open()
        #expect(peer.lastCommand["maxBytes"] == nil && peer.lastCommand["previewFormat"] == nil)
        let transfer = try #require(peer.web["transferId"] as? String)
        #expect(peer.web["page"] is String && peer.web["resource"] == nil && peer.web["ifNoneMatch"] == nil)
        let body = page(ChatFilePreview.rangeBytes * 2 + 100)
        #expect(preview.consume(peer.chunk(transfer, 0, body.prefix(ChatFilePreview.rangeBytes))))
        preview.interactive = true
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: body)))
        #expect(peer.reads.count == 1)
        #expect(peer.reads[0]["offset"] as? Int == ChatFilePreview.rangeBytes)
        #expect(preview.current?.progress == .init(received: ChatFilePreview.rangeBytes, total: body.count))
        preview.interactive = false
        #expect(preview.consume(peer.chunk(transfer, ChatFilePreview.rangeBytes, body.subdata(in: ChatFilePreview.rangeBytes..<2 * ChatFilePreview.rangeBytes))))
        #expect(peer.reads.count == 2 && peer.reads[1]["length"] as? Int == 100)
        #expect(preview.consume(peer.chunk(transfer, 2 * ChatFilePreview.rangeBytes, body.suffix(100))))
        try await settle(preview)
        let ready = try #require(preview.current)
        #expect(ready.phase == .ready && ready.entry?.body == body && ready.entry?.path == "report.html" && ready.document == nil)
        #expect(peer.sent.last?["type"] as? String == "artifact.done")
        #expect(preview.knownSize(.reference(peer.reference)) == body.count)
        let wire = peer.sent.count
        #expect(preview.setFullScreen(ready.id, true)); #expect(preview.setFullScreen(ready.id, false))
        #expect(preview.current?.entry?.body == body && peer.sent.count == wire)
    }

    // SC126: compressed bodies decode to exactly the declared length and digest; anything else is never shown.
    @Test func compressedBodiesAreCheckedAfterDecoding() async throws {
        let peer = Peer(), preview = peer.preview
        let body = Data(String(repeating: "<p>row</p>\n", count: 20_000).utf8)
        let wire = deflate(body)
        #expect(wire.count < body.count / 10)
        #expect(ChatFilePreview.inflate(wire, expected: body.count) == body)
        #expect(ChatFilePreview.inflate(wire, expected: body.count - 1) == nil)
        #expect(ChatFilePreview.inflate(wire, expected: body.count + 1) == nil)
        peer.authenticate(); peer.open()
        var transfer = try #require(peer.web["transferId"] as? String)
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: body, sent: wire)))
        #expect(preview.consume(peer.chunk(transfer, 0, wire)))
        try await settle(preview)
        #expect(preview.current?.phase == .ready && preview.current?.entry?.body == body)
        peer.open(block: "other")
        transfer = try #require(peer.web["transferId"] as? String)
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: body, sent: wire, hash: String(repeating: "0", count: 64))))
        #expect(preview.consume(peer.chunk(transfer, 0, wire)))
        try await settle(preview)
        #expect(preview.current?.phase == .failed(.unsupported) && preview.current?.entry == nil)
    }

    // SC125 / SC126: files are fetched only when the page asks, once per path, at most four at a time,
    // and reopening revalidates by digest instead of downloading again.
    @Test func pageFilesAreFetchedOnDemandAndRevalidated() async throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate(); peer.open()
        let entry = page(400), css = Data("p{color:red}".utf8)
        var transfer = try #require(peer.web["transferId"] as? String)
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: entry)))
        #expect(preview.consume(peer.chunk(transfer, 0, entry)))
        try await settle(preview)
        let id = try #require(preview.current?.id)
        var results: [Result<ChatFilePreview.WebResource, ChatFilePreview.Failure>] = []
        preview.resource(id, path: "/report.html") { results.append($0) }
        #expect(try results.last?.get().body == entry)
        let before = peer.commands.count
        preview.resource(id, path: "/style.css") { results.append($0) }
        preview.resource(id, path: "style.css") { results.append($0) }
        #expect(peer.commands.count == before + 1 && peer.web["resource"] as? String == "style.css")
        transfer = try #require(peer.web["transferId"] as? String)
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: css, resource: "style.css", mime: "text/css; charset=utf-8")))
        #expect(preview.consume(peer.chunk(transfer, 0, css)))
        for _ in 0..<200 where results.count < 3 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(results.count == 3 && results.dropFirst().allSatisfy { (try? $0.get().body) == css })
        for index in 0..<6 { preview.resource(id, path: "image\(index).png") { results.append($0) } }
        #expect(peer.commands.count == before + 1 + ChatFilePreview.concurrentFetches)

        // Reopen: both the entry and the stylesheet are revalidated, not resent.
        peer.open()
        #expect(peer.web["ifNoneMatch"] as? String == digest(entry))
        transfer = try #require(peer.web["transferId"] as? String)
        let reads = peer.reads.count
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: entry, notModified: true)))
        #expect(preview.current?.phase == .ready && preview.current?.entry?.body == entry && peer.reads.count == reads)
        let reopened = try #require(preview.current?.id)
        var cached: Data?
        preview.resource(reopened, path: "style.css") { cached = try? $0.get().body }
        #expect(peer.web["ifNoneMatch"] as? String == digest(css))
        #expect(preview.consume(peer.started(peer.commandID, transfer: try #require(peer.web["transferId"] as? String), body: css,
                                             resource: "style.css", mime: "text/css; charset=utf-8", notModified: true)))
        #expect(cached == css && peer.reads.count == reads)
    }

    // SC127: closing cancels every response the page owns, including ones the Host has not acknowledged;
    // late replies are cancelled again and late ranges never reach a card or a download.
    @Test func closingCancelsOwnedTransfersAndIgnoresLateData() throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate(); peer.open()
        let retired = peer.commandID
        let transfer = try #require(peer.web["transferId"] as? String)
        preview.close()
        #expect(peer.cancels == [transfer])
        peer.open(block: "message:block:1")
        let body = page(200)
        #expect(preview.consume(peer.started(retired, transfer: transfer, body: body)))
        #expect(peer.cancels == [transfer, transfer])
        #expect(preview.consume(peer.chunk(transfer, 0, body)))
        #expect(preview.current?.key.block == "message:block:1" && preview.current?.phase == .loading)
        #expect(!preview.consume(peer.chunk(UUID().uuidString, 0, body)))
    }

    // SC117: loading stops when the card leaves the viewport or the link drops; a verified page stays readable.
    @Test func loadingStopsButAVerifiedPageSurvivesReconnection() async throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate(); peer.open()
        let loading = try #require(preview.current)
        preview.fileHidden(loading.key, id: loading.id)
        #expect(preview.current?.phase == .failed(.interrupted) && peer.cancels.count == 1)
        peer.open()
        let transfer = try #require(peer.web["transferId"] as? String)
        let body = page(300)
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: body)))
        #expect(preview.consume(peer.chunk(transfer, 0, body)))
        try await settle(preview)
        let ready = try #require(preview.current)
        var pending: ChatFilePreview.Failure?
        preview.resource(ready.id, path: "slow.css") { if case .failure(let reason) = $0 { pending = reason } }
        preview.fileHidden(ready.key, id: ready.id)
        preview.resetConnection()
        #expect(pending == .interrupted)
        #expect(preview.current?.phase == .ready && preview.current?.entry?.body == body)
        peer.open(block: "next")
        preview.resetConnection()
        #expect(preview.current?.phase == .failed(.interrupted))
    }

    // SC117: a mounted page can disappear after a new session selects its own preview.
    @Test func staleSessionTeardownCannotCloseTheCurrentPreview() throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate(); peer.open(session: "first")
        peer.open(session: "second")
        let current = try #require(preview.current)
        let sent = peer.sent.count
        preview.closeSession("first")
        #expect(preview.current == current && peer.sent.count == sent)
        preview.closeSession("second")
        #expect(preview.current == nil)
    }

    // SC120 / SC127: a Host without the path keeps the card a download; failures map to their reason;
    // a stalled range is retried a bounded number of times.
    @Test func capabilityFailureReasonsAndBoundedRetry() async throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate(web: false)
        #expect(!preview.offersPreview("report.html") && preview.offersPreview("notes.txt"))
        peer.open()
        #expect(peer.sent.isEmpty && preview.current?.phase == .failed(.unavailable))
        peer.authenticate()
        peer.open()
        #expect(preview.consume(["type": "file.preview.failed", "protocolVersion": orbisProtocolVersion, "runtimeId": "host",
                                 "commandId": peer.commandID, "reason": "too_large"]))
        #expect(preview.current?.phase == .failed(.tooLarge))
        peer.open()
        let transfer = try #require(peer.web["transferId"] as? String)
        let body = page(ChatFilePreview.rangeBytes + 10)
        #expect(preview.consume(peer.started(peer.commandID, transfer: transfer, body: body)))
        #expect(preview.consume(peer.chunk(transfer, 0, body.prefix(ChatFilePreview.rangeBytes))))
        #expect(peer.reads.count == 1)
        for seconds in [3, 9, 21, 45, 93] { peer.now = .seconds(seconds); preview.tick() }
        #expect(peer.reads.count == 4)
        #expect(preview.current?.phase == .failed(.interrupted))
        #expect(!peer.sent.contains { $0["type"] as? String == "artifact.done" })
    }

    // SC122 / SC120: native limits require their own capability and video opens only after verification.
    @Test func nativePreviewNeedsV2AndChecksContentBeforeOpeningVideo() async throws {
        let peer = Peer(), preview = peer.preview
        let key = peer.key("clip.MP4", block: "clip")
        peer.authenticate(native: false)
        preview.open(key)
        #expect(peer.sent.isEmpty && preview.current?.phase == .failed(.unavailable))
        peer.authenticate()
        preview.open(key)
        #expect(peer.lastCommand["previewFormat"] as? String == "mp4")
        #expect(peer.lastCommand["maxBytes"] as? Int == 16 * 1024 * 1024 && peer.lastCommand["web"] == nil)
        func ready(_ bytes: Data, transfer: String) -> [String: Any] {
            ["type": "file.preview.started", "protocolVersion": orbisProtocolVersion, "runtimeId": "host", "commandId": peer.commandID,
             "transferId": transfer, "referenceId": peer.reference, "format": "mp4", "size": bytes.count,
             "artifactId": UUID().uuidString, "sha256": digest(bytes)]
        }
        let fake = Data("fakeMp4Bytes".utf8), first = UUID().uuidString
        #expect(preview.consume(ready(fake, transfer: first)))
        #expect(peer.reads.count == 1 && peer.reads[0]["offset"] as? Int == 0)
        #expect(preview.consume(peer.chunk(first, 0, fake)))
        try await settle(preview)
        #expect(preview.current?.phase == .failed(.unsupported) && preview.current?.fullScreen == false)
        preview.open(key)
        let bytes = Data([0, 0, 0, 12] + Array("ftypisom".utf8)), second = UUID().uuidString
        #expect(preview.consume(ready(bytes, transfer: second)))
        #expect(preview.current?.fullScreen == false)
        #expect(preview.consume(peer.chunk(second, 0, bytes)))
        try await settle(preview)
        #expect(preview.current?.phase == .ready && preview.current?.fullScreen == true && preview.current?.document == bytes)
    }

    // CHAT-IMAGE-THUMB-01: bounded LIFO thumbnail queue, digest verification, caching, and full-screen handoff.
    @Test func chatImageThumbnailsGateCapabilityVerifyDigestAndRespectConcurrency() async throws {
        let thumbs = ChatImageThumbnails(enableTimeouts: false)
        var sent: [[String: Any]] = []
        thumbs.send = { sent.append($0); return true }
        let refA = ChatFilePreview.Source.reference("orbis-message-file:" + String(repeating: "a", count: 64))
        let refB = ChatFilePreview.Source.reference("orbis-message-file:" + String(repeating: "b", count: 64))
        let refC = ChatFilePreview.Source.reference("orbis-message-file:" + String(repeating: "c", count: 64))
        let artD = ChatFilePreview.Source.artifact(UUID().uuidString.lowercased())

        // Without capability from Host, no thumbnail request is ever emitted.
        thumbs.authenticated(host: "host-1", supportsThumbnail: false)
        thumbs.request(refA)
        #expect(sent.isEmpty)

        thumbs.authenticated(host: "host-1", supportsThumbnail: true)
        thumbs.request(refA)
        thumbs.request(refB)
        thumbs.request(refC)
        thumbs.request(artD)
        // Concurrency cap is 2: refA and refB are in flight; refC and artD wait in queue.
        #expect(sent.count == 2)
        // Cancel queued refC (simulating scrolling out of viewport) before any slot frees up.
        thumbs.cancelQueued(refC)
        #expect(thumbs.state(for: refC) == nil)

        // Reply with a valid digest for refA; slot frees up and pops artD (refC was cancelled).
        let bytesA = Data([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
        let reqA = try #require(sent[0]["requestId"] as? String)
        #expect(thumbs.consume([
            "type": "file.thumbnail.result", "protocolVersion": orbisProtocolVersion, "requestId": reqA,
            "ok": true, "mimeType": "image/jpeg", "width": 320, "height": 200,
            "originalSizeBytes": 204_800, "sizeBytes": bytesA.count,
            "sha256": digest(bytesA), "data": bytesA.base64EncodedString(),
        ]))
        #expect(sent.count == 3)
        #expect(sent[2]["artifactId"] != nil)

        let deadline = ContinuousClock.now + .seconds(2)
        while thumbs.state(for: refA) == .loading && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        if case .ready(let thumb) = thumbs.state(for: refA) {
            #expect(thumb.width == 320 && thumb.height == 200 && thumb.data == bytesA)
        } else {
            Issue.record("expected verified thumbnail for refA")
        }

        // Tampered digest for refB is rejected.
        let reqB = try #require(sent[1]["requestId"] as? String)
        #expect(thumbs.consume([
            "type": "file.thumbnail.result", "protocolVersion": orbisProtocolVersion, "requestId": reqB,
            "ok": true, "mimeType": "image/jpeg", "width": 100, "height": 100,
            "sizeBytes": bytesA.count, "sha256": String(repeating: "0", count: 64), "data": bytesA.base64EncodedString(),
        ]))
        while thumbs.state(for: refB) == .loading && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(thumbs.state(for: refB) == .failed)

        // Re-requesting cached refA sends nothing over the wire.
        let countBeforeCacheHit = sent.count
        thumbs.request(refA)
        #expect(sent.count == countBeforeCacheHit)

        // Thumbnail-only full-screen viewer opens immediately for non-v2 image types (e.g., HEIC/WebP).
        let peer = Peer()
        let webpKey = peer.key("photo.webp", block: "img")
        let viewerId = peer.preview.openThumbnail(webpKey, data: bytesA)
        #expect(peer.preview.current?.id == viewerId)
        #expect(peer.preview.current?.fullScreen == true)
        #expect(peer.preview.current?.thumbnailOnly == true)
        #expect(peer.preview.current?.thumbnail == bytesA)
    }

    // CHAT-IMAGE-THUMB-01: enforce per-message inline thumbnail cap (4) and clean queue overflow degradation.
    @Test func chatImageThumbnailsCapPerMessageAndDegradeQueueOverflow() throws {
        func imageRef(_ index: Int, purpose: String? = nil) -> ChatContent {
            let hex = String(repeating: String(format: "%x", index % 16), count: 64)
            return ChatContent(type: "render", text: "img-\(index).png", toolName: nil, artifact: nil,
                               renderKind: "file_reference",
                               file: MessageFileReference(fileName: "img-\(index).png", referenceId: "orbis-message-file:" + hex, line: nil, endLine: nil),
                               purpose: purpose)
        }
        let pdfRef = ChatContent(type: "render", text: "notes.pdf", toolName: nil, artifact: nil,
                                 renderKind: "file_reference",
                                 file: MessageFileReference(fileName: "notes.pdf", referenceId: "orbis-message-file:" + String(repeating: "f", count: 64), line: nil, endLine: nil),
                                 purpose: nil)
        let userMessage = ChatMessage(
            messageId: "u-many", role: "user",
            content: [
                ChatContent(type: "text", text: "批量发图", toolName: nil, artifact: nil),
                imageRef(1), pdfRef, imageRef(2), imageRef(3), imageRef(4), imageRef(5), imageRef(6),
            ],
            timestamp: 1, isError: nil
        )
        // Non-image PDF does not consume budget; first 4 images qualify and 5th/6th stay as file rows.
        #expect(ChatImageThumbnails.inlineThumbnailIndices(in: userMessage) == [1, 3, 4, 5])

        let artifact = RemoteArtifact(artifactId: UUID().uuidString.lowercased(), fileName: "art.webp", mimeType: "image/webp", size: 1024, sha256: nil, path: nil)
        let assistantMessage = ChatMessage(
            messageId: "a-many", role: "assistant",
            content: [
                imageRef(1, purpose: "output"), imageRef(2, purpose: "source"),
                imageRef(3, purpose: "output"), imageRef(4, purpose: "output"),
                ChatContent(type: "artifact", text: nil, toolName: nil, artifact: artifact),
                imageRef(5, purpose: "output"),
            ],
            timestamp: 2, isError: nil
        )
        // Assistant `source` citations are excluded; 3 output refs + 1 image artifact = 4, 5th image excluded.
        #expect(ChatImageThumbnails.inlineThumbnailIndices(in: assistantMessage) == [0, 2, 3, 4])

        // Queue overflow transitions evicted requests to `.skipped` (degrading cleanly instead of spinning).
        let thumbs = ChatImageThumbnails(enableTimeouts: false)
        var sent: [[String: Any]] = []
        thumbs.send = { sent.append($0); return true }
        thumbs.authenticated(host: "host-1", supportsThumbnail: true)
        let total = ChatImageThumbnails.maxConcurrent + ChatImageThumbnails.maxQueued + 2
        let sources = (0..<total).map { i in
            ChatFilePreview.Source.reference("orbis-message-file:" + String(format: "%064x", i + 1))
        }
        for source in sources { thumbs.request(source) }
        #expect(sent.count == ChatImageThumbnails.maxConcurrent)
        #expect(thumbs.state(for: sources[2]) == .skipped)
        #expect(thumbs.state(for: sources[3]) == .skipped)
        // Leaving viewport clears `.skipped` so scrolling back later can load cleanly.
        thumbs.cancelQueued(sources[2])
        #expect(thumbs.state(for: sources[2]) == nil)
    }

    // Exiting a full-screen image preview mid-load (or after failure / thumbnail-only / direct full-screen)
    // must always succeed, cancel in-flight transfers, and clear selection so it never leaks or stalls.
    @Test func exitingFullScreenMidLoadCancelsTransferAndClearsSelection() async throws {
        let peer = Peer(), preview = peer.preview
        peer.authenticate(web: false, native: true)
        let thumb = Data([0xff, 0xd8, 0xff, 0xe0])
        let pngHeader = Data([137, 80, 78, 71, 13, 10, 26, 10])
        let pngBody = pngHeader + Data(repeating: 1, count: ChatFilePreview.rangeBytes + 64)
        let key = peer.key("user-photo.png", block: "u:0")

        // 1. Mid-load exit after partial chunk delivery cancels the active transfer and drops late chunks.
        let id = try #require(preview.open(key, fullScreen: true, thumbnail: thumb))
        let transfer = UUID().uuidString.lowercased()
        #expect(preview.consume([
            "type": "file.preview.started", "protocolVersion": orbisProtocolVersion, "runtimeId": "host",
            "commandId": peer.commandID, "transferId": transfer, "referenceId": peer.reference,
            "artifactId": UUID().uuidString.lowercased(), "format": "png",
            "size": pngBody.count, "sha256": digest(pngBody),
        ]))
        #expect(preview.consume(peer.chunk(transfer, 0, pngBody.prefix(ChatFilePreview.rangeBytes))))
        #expect(preview.current?.phase == .loading && preview.current?.fullScreen == true)

        #expect(preview.setFullScreen(id, false))
        #expect(preview.current == nil)
        #expect(peer.cancels == [transfer])
        #expect(preview.consume(peer.chunk(transfer, ChatFilePreview.rangeBytes, pngBody.dropFirst(ChatFilePreview.rangeBytes))))
        #expect(preview.current == nil)

        // 2. Exit before file.preview.started arrives still succeeds and cancels the late started reply.
        let earlyId = try #require(preview.open(key, fullScreen: true, thumbnail: thumb))
        let earlyCommand = peer.commandID
        #expect(preview.setFullScreen(earlyId, false))
        #expect(preview.current == nil)
        let lateTransfer = UUID().uuidString.lowercased()
        #expect(preview.consume([
            "type": "file.preview.started", "protocolVersion": orbisProtocolVersion, "runtimeId": "host",
            "commandId": earlyCommand, "transferId": lateTransfer, "referenceId": peer.reference,
            "artifactId": UUID().uuidString.lowercased(), "format": "png",
            "size": pngBody.count, "sha256": digest(pngBody),
        ]))
        #expect(peer.cancels == [transfer, lateTransfer])
        #expect(preview.current == nil)

        // 3. Failed full-screen image retaining fallback thumbnail still exits cleanly.
        let failedId = try #require(preview.open(key, fullScreen: true, thumbnail: thumb))
        #expect(preview.consume([
            "type": "file.preview.failed", "protocolVersion": orbisProtocolVersion, "runtimeId": "host",
            "commandId": peer.commandID, "reason": "too_large",
        ]))
        #expect(preview.current?.phase == .failed(.tooLarge) && preview.current?.fullScreen == true)
        #expect(preview.setFullScreen(failedId, false))
        #expect(preview.current == nil)

        // 4. Direct full-screen image opened when native preview is unavailable still exits cleanly.
        peer.authenticate(web: false, native: false)
        let unavailableId = try #require(preview.open(key, fullScreen: true, thumbnail: thumb))
        #expect(preview.current?.phase == .failed(.unavailable) && preview.current?.fullScreen == true)
        #expect(preview.setFullScreen(unavailableId, false))
        #expect(preview.current == nil)

        // 5. Direct full-screen image that completes to ready clears selection on exit.
        peer.authenticate(web: false, native: true)
        let readyId = try #require(preview.open(key, fullScreen: true, thumbnail: thumb))
        let readyTransfer = UUID().uuidString.lowercased()
        let smallPng = pngHeader + Data([1, 2, 3, 4])
        #expect(preview.consume([
            "type": "file.preview.started", "protocolVersion": orbisProtocolVersion, "runtimeId": "host",
            "commandId": peer.commandID, "transferId": readyTransfer, "referenceId": peer.reference,
            "artifactId": UUID().uuidString.lowercased(), "format": "png",
            "size": smallPng.count, "sha256": digest(smallPng),
        ]))
        #expect(preview.consume(peer.chunk(readyTransfer, 0, smallPng)))
        try await settle(preview)
        #expect(preview.current?.phase == .ready)
        #expect(preview.setFullScreen(readyId, false))
        #expect(preview.current == nil)
    }
}
