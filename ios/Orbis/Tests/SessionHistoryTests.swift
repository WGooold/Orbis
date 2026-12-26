import Foundation
import SQLite3
import Testing
@testable import OrbisCore

@Suite("Canonical session history")
struct SessionHistoryTests {
    @Test func automaticHistoryReservationStopsAtEntryByteAndRetryPageBudgets() {
        let empty = SessionHistoryPrefetch(scopeId: "window", targetLeafId: "leaf")
        #expect(empty.nextMaxEntries == 30)
        #expect(empty.maxAttempts == 2)
        let first = empty.addingResponse(entries: 24, jsonBytes: 28 * 1024, attempts: 1)
        #expect(first.entries == 24)
        #expect(first.responseBytes == 28 * 1024)
        #expect(first.responsePages == 1)
        #expect(first.maxAttempts == 1)
        let second = first.addingResponse(entries: 24, jsonBytes: 28 * 1024, attempts: 1)
        #expect(second.entries == 48)
        #expect(second.canContinue)
        let full = second.addingCachedEntries(12)
        #expect(full.entries == 60)
        #expect(!full.canContinue)
        let failed = SessionHistoryPrefetch(scopeId: "retry", targetLeafId: "leaf").spendingFailedAttempts(2)
        #expect(failed.responsePages == 2)
        #expect(failed.responseBytes == 2 * SessionHistoryPrefetch.hardResponseBytes)
        #expect(!failed.canContinue)
    }

    @Test func automaticHistoryReadKeepsItsFixedTargetAndBudgetOwner() throws {
        let generation = UUID()
        let owner = SessionReadOwner(hostKey: "host", deviceId: "device", historyKey: "runtime",
            sessionId: "session", branchGeneration: 3, cacheEpoch: "epoch", connectionGeneration: generation, selected: true)
        let budget = SessionHistoryPrefetch(scopeId: "window", targetLeafId: "leaf")
        var reads = SessionReadOperations()
        let accepted = reads.begin(kind: .prefetch, owner: owner, targetLeafId: "leaf", beforeEntryId: "edge",
            historyPrefetch: budget, id: "prefetch")
        #expect(accepted.operationId == "prefetch")
        #expect(reads.owns("prefetch", current: owner))
        let bound = reads.bindRemote("prefetch", commandId: "wire", current: owner)
        #expect(bound)
        reads.recordPrefetchResponse("prefetch", entries: 20, jsonBytes: 12_000, attempts: 2)
        #expect(reads.operations["prefetch"]?.targetLeafId == "leaf")
        #expect(reads.operations["prefetch"]?.beforeEntryId == "edge")
        #expect(reads.operations["prefetch"]?.historyPrefetch?.responseBytes == 12_000 + SessionHistoryPrefetch.hardResponseBytes)
        #expect(reads.operations["prefetch"]?.historyPrefetch?.responsePages == 2)
        #expect(reads.operations["prefetch"]?.prefetchNetworkCommitted == true)
        reads.finish("prefetch", phase: .cancelled)
        #expect(!reads.owns("prefetch", current: owner))
    }

    // Canonical/live decoding must not block the UI actor or bring retired aliases back.
    @Test @MainActor func chatSourceProjectionRunsOffMainAndReconcilesAliasesAtomically() async {
        let gate = DispatchSemaphore(value: 0)
        let worker = SessionChatProjectionWorker(beforeResolve: {
            #expect(!Thread.isMainThread)
            Task { @MainActor in gate.signal() }
            #expect(gate.wait(timeout: .now() + 3) == .success)
        })
        let event: [String: Any] = ["display": ["entries": [["entryId": "canonical", "message": message("persisted")]]],
            "live": ["messages": [["message": message("live"), "persistedEntryId": "canonical", "finished": false, "order": 2]]]]
        let live = ChatMessage(messageId: "live", role: "assistant", content: [], timestamp: 1, isError: nil)
        let input = SessionChatProjectionInput(event: event, graph: nil, excludedEntries: [], messages: [live],
            displayIds: [:], aliases: [:], liveIds: ["live"], unfinishedIds: ["live"], orders: ["live": 1])
        let result = await worker.resolve(input)
        #expect(result.state.messages.map(\.messageId) == ["persisted"])
        #expect(result.state.displayIds == ["canonical": "persisted"])
        #expect(result.state.aliases == ["live": "canonical"])
        #expect(result.state.liveIds.isEmpty && result.state.unfinishedIds.isEmpty)
        #expect(input.messages.map(\.messageId) == ["live"])
    }

    private func row(_ id: String, parent: String? = nil) -> [String: Any] {
        ["entryId": id, "parentId": parent as Any? ?? NSNull(), "type": "message", "timestamp": "2026-10-29T00:00:00Z"]
    }
    private func message(_ id: String) -> [String: Any] {
        ["messageId": id, "role": "assistant", "timestamp": 1, "content": [["type": "text", "text": id]]]
    }
    @Test func canonicalWindowAndHeadAnchorSurviveCacheProjection() throws {
        let event: [String: Any] = ["source": ["epoch": "source", "seq": 1], "cursor": ["leafId": "c"],
            "entries": [row("a"), row("b", parent: "a"), row("c", parent: "b")],
            "display": ["projectionVersion": 3, "windowStart": "b", "entries": [
                ["entryId": "a", "message": message("hidden-old")], ["entryId": "b", "message": NSNull()],
                ["entryId": "c", "message": message("current")], ["entryId": NSNull(), "displayId": "summary", "anchor": "head", "message": message("summary")]]]]
        let graph = try CachedSessionGraph(sessionId: "session").merging(event, activate: true)
        let decoded = try JSONDecoder().decode(CachedSessionGraph.self, from: JSONEncoder().encode(graph))
        #expect(decoded.messages.map(\.messageId) == ["summary", "current"])
        #expect(decoded.displayVersion == 3)
    }
    @Test func olderHistoryCannotRestoreAReplacedDisplayRow() throws {
        let event: [String: Any] = ["source": ["epoch": "source", "seq": 3], "cursor": ["leafId": "a"], "entries": [row("a")],
            "display": ["projectionVersion": 3, "entries": [["entryId": "a", "message": NSNull()]]]]
        let graph = try CachedSessionGraph(sessionId: "session").merging(event, activate: true)
        let older: [String: Any] = ["source": ["epoch": "source", "seq": 2], "entries": [row("a")],
            "display": ["projectionVersion": 3, "entries": [["entryId": "a", "message": message("stale")]]]]
        #expect(try graph.merging(older, activate: false).messages.isEmpty)
        var unsupported = older
        unsupported["display"] = ["projectionVersion": 5, "entries": []]
        #expect(throws: (any Error).self) { try graph.merging(unsupported, activate: false) }
    }
    @Test func wireIntegersDoNotCoerceBooleansFractionsOrUnsafeValues() {
        #expect(sessionInteger(true) == nil)
        #expect(sessionInteger(1.25) == nil)
        #expect(sessionInteger(-1) == nil)
        #expect(sessionInteger(9_007_199_254_740_992 as UInt64) == nil)
        #expect(sessionInteger(42) == 42)
    }

    @Test func historyLRUEvictsUnvisitedBeforeRecentlyViewed() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let pairing = host(), generation = UUID(), seed = SessionHistoryWorker(root: root)
        seed.setGeneration(generation, host: pairing)
        for id in ["viewed", "old"] {
            _ = try await seed.ingest(host: pairing, sessionId: id, event: packet([1]), activate: true, generation: generation)
        }
        _ = try await seed.page(host: pairing, sessionId: "viewed")
        let worker = SessionHistoryWorker(root: root, maxBytes: 1)
        worker.setGeneration(generation, host: pairing)
        let result = try await worker.ingest(host: pairing, sessionId: "new", event: packet([1]), activate: true, generation: generation)
        #expect(result.evictedSessions[hostKeyPrefix(pairing)] == ["old", "viewed"])
    }

    @Test func sharedHistoryReportsTheEvictedOwnerAndUsesTheLatestSelectionSynchronously() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root, maxBytes: 1), a = host("a"), b = host("b"), generation = UUID()
        for pairing in [a, b] { worker.setGeneration(generation, host: pairing) }
        _ = try await worker.ingest(host: b, sessionId: "same", event: packet([1]), activate: true, generation: generation)
        worker.setOpened(host: b, sessionId: "other")
        worker.setOpened(host: b, sessionId: "same")
        let protected = try await worker.ingest(host: a, sessionId: "same", event: packet([1]), activate: true, generation: generation)
        #expect(protected.evictedSessions.isEmpty)
        worker.setOpened(host: b, sessionId: nil)
        let result = try await worker.ingest(host: a, sessionId: "same", event: packet([2]), activate: true, generation: generation)
        #expect(result.evictedSessions == [hostKeyPrefix(b): ["same"]])
        #expect(try await !worker.hasHistory(host: b, sessionId: "same"))
        #expect(try await worker.hasHistory(host: a, sessionId: "same"))
    }

    @Test func historyLRUProtectsOpenPagesAndArchiveClearsTheSelectedHistory() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root, maxBytes: 1), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        worker.setOpened(host: pairing, sessionId: "open")
        for id in ["open", "old", "new"] {
            _ = try await worker.ingest(host: pairing, sessionId: id, event: packet([1]), activate: true, generation: generation)
        }
        #expect(try await worker.hasHistory(host: pairing, sessionId: "open"))
        #expect(try await !worker.hasHistory(host: pairing, sessionId: "old"))
        try await worker.remove(host: pairing, sessionId: "open")
        #expect(try await worker.page(host: pairing, sessionId: "open").entries.isEmpty)
        #expect(try await worker.hasHistory(host: pairing, sessionId: "new"))
        _ = try await worker.ingest(host: pairing, sessionId: "open", event: packet([2]), activate: true, generation: generation)
        #expect(try await worker.page(host: pairing, sessionId: "open").entries.map(\.entryId) == ["e2"])
    }

    @Test func codexCatalogCacheIdsIsolateEqualNativeThreadIdsAcrossHomes() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        let terminalCache = "codex-history:" + String(repeating: "a", count: 64)
        let desktopCache = "codex-history:" + String(repeating: "b", count: 64)
        _ = try await worker.ingest(host: pairing, sessionId: "same-thread", cacheId: terminalCache,
            event: packet([1]), activate: true, generation: generation)
        _ = try await worker.ingest(host: pairing, sessionId: "same-thread", cacheId: desktopCache,
            event: packet([2]), activate: true, generation: generation)

        let terminal = try await worker.page(host: pairing, sessionId: "same-thread", cacheId: terminalCache, limit: 10)
        let desktop = try await worker.page(host: pairing, sessionId: "same-thread", cacheId: desktopCache, limit: 10)
        #expect(terminal.entries.map(\.entryId) == ["e1"])
        #expect(desktop.entries.map(\.entryId) == ["e2"])
        #expect(try await worker.page(host: pairing, sessionId: "same-thread", limit: 10).entries.isEmpty)
        #expect(try await worker.branches(host: pairing, sessionId: "same-thread", cacheId: terminalCache).map(\.leafId) == ["e1"])
        #expect(try await worker.branches(host: pairing, sessionId: "same-thread", cacheId: desktopCache).map(\.leafId) == ["e2"])
        #expect(try await worker.entry(host: pairing, sessionId: "same-thread", cacheId: terminalCache, entryId: "e2") == nil)
        #expect(try await worker.entry(host: pairing, sessionId: "same-thread", cacheId: desktopCache, entryId: "e2")?.entryId == "e2")
    }

    @Test func canonicalNativeArgumentsPreserveLargeIntegersThroughSQLiteAndGraphCoding() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let native = Data(#"{"entryId":"native","parentId":null,"type":"message","timestamp":"2026-10-29T00:00:00Z","data":{"role":"assistant","content":[{"type":"tool_call","toolCallId":"call","toolName":"native","arguments":{"signed":-9223372036854775808,"unsigned":18446744073709551615,"unsafe":9007199254740993,"fraction":1.25,"values":[true,false,null,"你好",{"id":9007199254740993}]}}]}}"#.utf8)
        let expected = try JSONDecoder().decode(RemoteJSONValue.self, from: native)
        let arguments = expected["data"]["content"]
        if case .array(let content) = arguments {
            #expect(content.first?["arguments"]["unsigned"] == .unsigned(UInt64.max))
            #expect(content.first?["arguments"]["unsafe"] == .integer(9_007_199_254_740_993))
        } else { Issue.record("canonical native content is not an array") }
        var event = try #require(JSONSerialization.jsonObject(with: packet([], leaf: "native")) as? [String: Any])
        event["entries"] = [try #require(JSONSerialization.jsonObject(with: native) as? [String: Any])]
        let wire = try JSONSerialization.data(withJSONObject: event)
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        let committed = try await worker.ingest(host: pairing, sessionId: "s", event: wire, activate: true, generation: generation)
        #expect(committed.committedEntries.first?.value == expected)
        let reopened = SessionHistoryWorker(root: root)
        let persisted = try #require(try await reopened.entry(host: pairing, sessionId: "s", entryId: "native"))
        #expect(persisted.value == expected)
        #expect(persisted.value["type"].string == "message")
        let decoded = try JSONDecoder().decode(CachedSessionGraph.self, from: JSONEncoder().encode(committed.graph))
        #expect(decoded.entries["native"]?.value == expected)
        let encoded = try JSONEncoder().encode(persisted.value)
        let text = try #require(String(data: encoded, encoding: .utf8))
        #expect(text.contains("18446744073709551615"))
        #expect(text.contains("9007199254740993"))
    }

    private func host(_ id: String = "one") -> HostPairing {
        HostPairing(hostId: id, hostName: id, hostPub: "key-" + id, pskRoot: "test", relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "device-" + id, credential: "test"), lan: [])
    }
    private func packet(_ ids: [Int], epoch: String = "source", seq: Int = 1, leaf: String? = nil, patchBase: Int? = nil) throws -> Data {
        let cursor: [String: Any] = ["leafId": leaf as Any? ?? ids.last.map { "e\($0)" } as Any? ?? NSNull()]
        var event: [String: Any] = ["type": "session.snapshot", "source": ["epoch": epoch, "seq": seq, "ready": true],
            "cursor": cursor, "checkpoint": ["head": cursor, "headCompleteness": "complete", "inventoryComplete": true],
            "live": ["complete": true, "messages": []], "entries": ids.map { row("e\($0)", parent: $0 > 1 ? "e\($0 - 1)" : nil) },
            "display": ["projectionVersion": 3, "entries": ids.map { ["entryId": "e\($0)", "message": message("m\($0)")] }]]
        if let patchBase { event["type"] = "session.patch"; event["baseSeq"] = patchBase; event["seq"] = seq; event["head"] = cursor; event["headCompleteness"] = "complete" }
        return try JSONSerialization.data(withJSONObject: event)
    }
    // Upgrading or rolling back the Host reuses canonical entries, but never mixes display encodings.
    @Test func switchingDisplayVersionAtSameSourceSequenceReplacesCachedRows() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        let legacy = try packet([1, 2])
        let initial = try await worker.ingest(host: pairing, sessionId: "s", event: legacy, activate: true, generation: generation)
        var next = try #require(JSONSerialization.jsonObject(with: packet([2])) as? [String: Any])
        next["display"] = ["projectionVersion": 4, "entries": [["entryId": "e2", "message": message("rich")]]]
        let rich = try JSONSerialization.data(withJSONObject: next)
        let activated = try await worker.ingest(host: pairing, sessionId: "s", event: rich, activate: true, generation: generation)
        #expect(activated.displayChanged && !activated.epochChanged)
        #expect(activated.graph.displayVersion == 4)
        #expect(activated.graph.entries["e1"] == initial.graph.entries["e1"])
        #expect(activated.graph.messages.map(\.messageId) == ["rich"])
        await #expect(throws: SessionHistoryError.self) {
            try await worker.ingest(host: pairing, sessionId: "s", event: legacy, activate: false, generation: generation)
        }
        let rolledBack = try await worker.ingest(host: pairing, sessionId: "s", event: legacy, activate: true, generation: generation)
        #expect(rolledBack.displayChanged && rolledBack.graph.displayVersion == 3)
        #expect(rolledBack.graph.messages.map(\.messageId) == ["m1", "m2"])
    }

    @Test func liveOnlyCommitsReuseHistoryButCorrectionsAndRollbackInvalidateIt() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        for page in 0..<6 {
            _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet(Array((page * 500 + 1)...((page + 1) * 500)),
                seq: page + 1, patchBase: page == 0 ? nil : page), activate: true, generation: generation)
        }
        let before = try await worker.workCounters()
        let started = ContinuousClock.now
        for seq in 7...26 {
            let committed = try await worker.ingest(host: pairing, sessionId: "s", event: packet([], seq: seq, leaf: "e3000", patchBase: seq - 1),
                activate: true, generation: generation)
            #expect(committed.page.targetCovered && committed.page.entries.count == 256)
            #expect(committed.page.messages.last?.messageId == "m3000")
        }
        let after = try await worker.workCounters()
        print("PERF-02 3000 entries / 20 live commits: \(started.duration(to: .now)), pageReads=\(after.pageReads - before.pageReads), coverageChecks=\(after.coverageChecks - before.coverageChecks), hits=\(after.committedPageHits - before.committedPageHits)")
        #expect(after.pageReads == before.pageReads && after.coverageChecks == before.coverageChecks)
        #expect(after.committedPageHits == before.committedPageHits + 20)
        var correction = try #require(JSONSerialization.jsonObject(with: packet([], seq: 27, leaf: "e3000", patchBase: 26)) as? [String: Any])
        correction["display"] = ["projectionVersion": 3, "entries": [["entryId": "e2990", "message": message("corrected")]]]
        let corrected = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: correction), activate: true, generation: generation)
        #expect(corrected.page.messages.contains { $0.messageId == "corrected" })
        let correctedWork = try await worker.workCounters()
        #expect(correctedWork.pageReads == after.pageReads + 1)
        // An invalid source version cannot be hidden by the cached page.
        await #expect(throws: (any Error).self) {
            try await worker.ingest(host: pairing, sessionId: "s", event: packet([], seq: 29, leaf: "e3000", patchBase: 28), activate: true, generation: generation)
        }
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet([], seq: 28, leaf: "e3000", patchBase: 27), activate: true, generation: generation)
        #expect(try await worker.workCounters().pageReads == correctedWork.pageReads + 1)
        // A branch-only change has no new rows but must change the page.
        let branch = try await worker.ingest(host: pairing, sessionId: "s", event: packet([], seq: 29, leaf: "e2900", patchBase: 28), activate: true, generation: generation)
        #expect(branch.page.entries.last?.entryId == "e2900")
        // Removal and reimport under the same identity may not resurrect a page cached in memory.
        try await worker.remove(host: pairing)
        worker.setGeneration(generation, host: pairing)
        let empty = try await worker.ingest(host: pairing, sessionId: "s", event: packet([], seq: 1), activate: true, generation: generation)
        #expect(empty.page.entries.isEmpty)
    }

    @Test func wrappedWireEventAndChangingTimingWindowOrHostNeverReuseStalePages() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        let raw = try JSONSerialization.jsonObject(with: packet(Array(1...30)))
        // The wire wrapper may exceed the old event-only limit without making the event invalid.
        let wrapped = try JSONSerialization.data(withJSONObject: ["type": "runtime.event", "runtimeId": "r",
            "padding": String(repeating: " ", count: 16 * 1024 * 1024), "event": raw])
        #expect(wrapped.count > 16 * 1024 * 1024)
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: wrapped, wrapped: true, activate: true, generation: generation)
        var update = try #require(JSONSerialization.jsonObject(with: packet([], seq: 2, leaf: "e30", patchBase: 1)) as? [String: Any])
        update["turnTimings"] = [["turnId": "turn", "startedAt": 1, "durationMs": 42, "messageId": "m30"]]
        let timed = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: update), activate: true, generation: generation)
        #expect(timed.page.turnTimings.first?.durationMs == 42)
        update = try #require(JSONSerialization.jsonObject(with: packet([], seq: 3, leaf: "e30", patchBase: 2)) as? [String: Any])
        update["display"] = ["projectionVersion": 3, "entries": [], "windowStart": "e20"]
        let compacted = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: update), activate: true, generation: generation)
        #expect(compacted.page.messages.first?.messageId == "m20")
        let other = host("other")
        worker.setGeneration(generation, host: other)
        let otherPage = try await worker.ingest(host: other, sessionId: "s", event: packet([1]), activate: true, generation: generation)
        #expect(otherPage.page.messages.map(\.messageId) == ["m1"])
        let epoch = try await worker.ingest(host: pairing, sessionId: "s", event: packet([1], epoch: "replacement"), activate: true, generation: generation)
        #expect(epoch.epochChanged && epoch.page.messages.map(\.messageId) == ["m1"])
    }

    @Test func sqliteIncrementalPagesStayBoundedAndLateRowsCannotOverwriteNewerFacts() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        let first = try await worker.ingest(host: pairing, sessionId: "s", event: packet(Array(1...500)), activate: true, generation: generation, limit: 64)
        #expect(first.page.entries.count == 64)
        #expect(first.graph.entries.count <= 564)
        let second = try await worker.ingest(host: pairing, sessionId: "s", event: packet(Array(501...1000), seq: 2, patchBase: 1), activate: true, generation: generation, limit: 64)
        #expect(second.page.entries.count == 64)
        #expect(second.page.targetCovered)
        let summaries = try await worker.listCachedSessions(host: pairing)
        #expect(summaries.first?.entryCount == 1000)
        var older = try #require(JSONSerialization.jsonObject(with: packet([10], seq: 0)) as? [String: Any])
        older["display"] = ["projectionVersion": 3, "entries": [["entryId": "e10", "message": message("stale")]]]
        let oldCommit = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: older), activate: false, generation: generation)
        #expect(oldCommit.committedDisplay["e10"]?.message?.messageId == "m10")
        let page = try await worker.page(host: pairing, sessionId: "s", leafId: "e1000", beforeEntryId: "e937", limit: 30)
        #expect(page.entries.first?.entryId == "e907")
        #expect(page.entries.last?.entryId == "e936")
        #expect(page.graph.entries.count == 30)
        #expect(page.targetCovered)
        #expect(page.displayComplete)
    }

    @Test func sqliteEpochReplacementAndInvalidCorrectionAreAtomic() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet([1, 2]), activate: true, generation: generation)
        var cycle = try #require(JSONSerialization.jsonObject(with: packet([1], seq: 2, leaf: "e2")) as? [String: Any])
        cycle["entries"] = [row("e1", parent: "e2")]
        await #expect(throws: (any Error).self) { try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: cycle), activate: true, generation: generation) }
        #expect(try await worker.page(host: pairing, sessionId: "s").messages.map(\.messageId) == ["m1", "m2"])
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet([], epoch: "replacement"), activate: true, generation: generation)
        #expect(try await worker.page(host: pairing, sessionId: "s").messages.isEmpty)
        await #expect(throws: (any Error).self) { try await worker.ingest(host: pairing, sessionId: "s", event: packet([1], seq: 3), activate: true, generation: generation) }
        #expect(try await worker.listCachedSessions(host: pairing).first?.epoch == "replacement")
        let other = host("two")
        #expect(try await !worker.hasHistory(host: other, sessionId: "s"))
    }

    @Test func runtimeWriteLeaseRejectsQueuedWorkAndRollsBackInvalidatedCommit() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        let expired = SessionHistoryWriteLease(); expired.invalidate()
        await #expect(throws: (any Error).self) {
            try await worker.ingest(host: pairing, sessionId: "never-written", event: packet([1]), activate: true, generation: generation, lease: expired)
        }
        #expect(try await !worker.hasHistory(host: pairing, sessionId: "never-written"))

        var baseline = try #require(JSONSerialization.jsonObject(with: packet([1, 2])) as? [String: Any])
        baseline["turnTimings"] = [["turnId": "old-turn", "startedAt": 1, "durationMs": 10, "messageId": "m2"]]
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: baseline), activate: true, generation: generation)
        let oldRuntimeLease = SessionHistoryWriteLease()
        let invalidatedAtCommit = SessionHistoryWorker(root: root, beforeCommit: { oldRuntimeLease.invalidate() })
        invalidatedAtCommit.setGeneration(generation, host: pairing)
        var replacement = try #require(JSONSerialization.jsonObject(with: packet([3], epoch: "replacement")) as? [String: Any])
        replacement["turnTimings"] = [["turnId": "new-turn", "startedAt": 2, "durationMs": 20, "messageId": "m3"]]
        // The hook runs after every row, source metadata and epoch retirement have been staged.
        // Runtime replacement at this precise point must reject and roll back the entire write.
        await #expect(throws: (any Error).self) {
            try await invalidatedAtCommit.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: replacement), activate: true, generation: generation, lease: oldRuntimeLease)
        }
        let after = try await worker.page(host: pairing, sessionId: "s")
        #expect(after.graph.epoch == "source")
        #expect(after.graph.leafId == "e2")
        #expect(after.messages.map(\.messageId) == ["m1", "m2"])
        #expect(after.turnTimings.map(\.turnId) == ["old-turn"])
        #expect(try await worker.entry(host: pairing, sessionId: "s", entryId: "e3") == nil)
        // A new Runtime with the same IDs owns a fresh lease. The failed epoch switch did not
        // retire its old source, so its legitimate same-epoch continuation remains writable.
        let newRuntimeLease = SessionHistoryWriteLease()
        let resumed = try await worker.ingest(host: pairing, sessionId: "s", event: packet([3], seq: 2, patchBase: 1), activate: true, generation: generation, lease: newRuntimeLease)
        #expect(resumed.page.graph.leafId == "e3")
        #expect(resumed.page.messages.map(\.messageId) == ["m1", "m2", "m3"])
    }

    @Test func sqliteMigrationTimingAndGenerationFencesSurviveReopening() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let pairing = host(), old = SessionHistoryCache(root: root)
        let event = try #require(JSONSerialization.jsonObject(with: packet(Array(1...60))) as? [String: Any])
        try old.save(CachedSessionGraph(sessionId: "s").merging(event, activate: true), host: pairing)
        let worker = SessionHistoryWorker(root: root), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        #expect(try await worker.page(host: pairing, sessionId: "s", limit: 10).entries.count == 10)
        var update = try #require(JSONSerialization.jsonObject(with: packet([61], seq: 2, patchBase: 1)) as? [String: Any])
        update["turnTimings"] = [["turnId": "turn", "startedAt": 10, "durationMs": 20, "messageId": "m61"]]
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: update), activate: true, generation: generation)
        let reopened = SessionHistoryWorker(root: root)
        let page = try await reopened.page(host: pairing, sessionId: "s", limit: 5)
        #expect(page.turnTimings.first?.durationMs == 20)
        #expect(page.messages.last?.messageId == "m61")
        worker.setGeneration(UUID(), host: pairing)
        await #expect(throws: (any Error).self) { try await worker.ingest(host: pairing, sessionId: "s", event: packet([62], seq: 3, patchBase: 2), activate: true, generation: generation) }
        #expect(try await reopened.entry(host: pairing, sessionId: "s", entryId: "e62") == nil)
    }

    @Test func boundedForwardCatchupAdvancesThePersistedFrontierUntilTheFixedTargetIsCovered() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        for scenario in ["canonical-hole", "compacted-prefix", "display-hole"] {
            let compacted = scenario == "compacted-prefix"
            var preview = try #require(JSONSerialization.jsonObject(with: packet(Array(480...500))) as? [String: Any])
            if scenario == "display-hole" { preview["entries"] = (1...500).map { row("e\($0)", parent: $0 == 1 ? nil : "e\($0 - 1)") } }
            if compacted {
                var display = try #require(preview["display"] as? [String: Any]); display["windowStart"] = "e480"; preview["display"] = display
            }
            _ = try await worker.ingest(host: pairing, sessionId: scenario, event: JSONSerialization.data(withJSONObject: preview), activate: true, generation: generation)
            var page = try await worker.page(host: pairing, sessionId: scenario, leafId: "e500", limit: 1)
            var responses = 0
            while let gap = page.coverageGap, responses < 5 {
                #expect(!page.targetCovered)
                #expect(gap.targetLeafId == "e479")
                let known = gap.knownLeafId.flatMap { Int($0.dropFirst()) } ?? 0
                #expect(known == responses * 128)
                let end = min(known + 128, 479)
                var event = try #require(JSONSerialization.jsonObject(with: packet(Array((known + 1)...end), leaf: gap.targetLeafId)) as? [String: Any])
                event["range"] = "catchup"; event["mode"] = known == 0 ? "replace" : "append"
                event["targetLeafId"] = gap.targetLeafId; event["hasOlder"] = false
                event["complete"] = end == 479; event["rangeStatus"] = end == 479 ? "complete" : "limit_reached"
                event["checkpoint"] = nil; event["live"] = nil
                if compacted { event["display"] = nil }
                let committed = try await worker.ingest(host: pairing, sessionId: scenario, event: JSONSerialization.data(withJSONObject: event), activate: false, generation: generation, limit: 1)
                #expect(committed.page.graph.leafId == "e500")
                #expect(committed.page.entries.count == 1)
                responses += 1
                // The frontier is derived from persisted rows, independent of the live worker.
                let reopened = SessionHistoryWorker(root: root)
                page = try await reopened.page(host: pairing, sessionId: scenario, leafId: "e500", limit: 1)
            }
            #expect(responses == 4)
            #expect(page.targetCovered)
            #expect(page.coverageGap == nil)
            #expect(try await worker.listCachedSessions(host: pairing).first(where: { $0.sessionId == scenario })?.leafId == "e500")
        }
    }

    @Test func sqliteDisplayExclusionProvesCompactionBeyondTheBoundedGraph() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet(Array(1...500)), activate: true, generation: generation)
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet(Array(501...1000), seq: 2, patchBase: 1), activate: true, generation: generation)
        #expect(try await worker.excludedDisplayEntries(host: pairing, sessionId: "s", entryIds: ["e1", "live"]).isEmpty)
        var event = try #require(JSONSerialization.jsonObject(with: packet([1001], seq: 3, patchBase: 2)) as? [String: Any])
        event["display"] = ["projectionVersion": 3, "windowStart": "e300", "entries": [
            ["entryId": "e300", "message": NSNull()], ["entryId": "e1001", "message": message("m1001")]]]
        let committed = try await worker.ingest(host: pairing, sessionId: "s", event: JSONSerialization.data(withJSONObject: event), activate: true, generation: generation, limit: 256)
        #expect(committed.graph.entries["e300"] == nil)
        #expect(committed.committedDisplay["e300"]?.message == nil)
        let candidates = (1...1001).map { "e\($0)" } + ["live", "not-canonical", "e1"]
        let excluded = try await worker.excludedDisplayEntries(host: pairing, sessionId: "s", entryIds: candidates)
        #expect(excluded == Set((1...299).map { "e\($0)" }))
        #expect(!excluded.contains("e300"))
        #expect(!excluded.contains("live"))
        let older = try await worker.page(host: pairing, sessionId: "s", leafId: "e1001", beforeEntryId: "e300", limit: 30)
        #expect(older.entries.count == 30)
        #expect(older.displayComplete)
        #expect(older.messages.isEmpty)
        // Repeated filters neither retain old temporary candidates nor cross namespaces.
        #expect(try await worker.excludedDisplayEntries(host: pairing, sessionId: "s", entryIds: ["e2"]) == ["e2"])
        #expect(try await worker.excludedDisplayEntries(host: pairing, sessionId: "s", entryIds: ["live"]).isEmpty)
        #expect(try await worker.excludedDisplayEntries(host: host("other"), sessionId: "s", entryIds: candidates).isEmpty)
        #expect(try await worker.excludedDisplayEntries(host: pairing, sessionId: "other", entryIds: candidates).isEmpty)

        // An unconnected prefix is not presumed to precede a window. Filling its missing link
        // later makes those same loaded IDs provably excluded, without changing the live head.
        var partial = try #require(JSONSerialization.jsonObject(with: packet([1, 2, 5, 6])) as? [String: Any])
        var display = try #require(partial["display"] as? [String: Any]); display["windowStart"] = "e6"; partial["display"] = display
        _ = try await worker.ingest(host: pairing, sessionId: "gap", event: JSONSerialization.data(withJSONObject: partial), activate: true, generation: generation)
        #expect(try await worker.excludedDisplayEntries(host: pairing, sessionId: "gap", entryIds: ["e1", "e2", "e5", "e6", "live"]) == ["e5"])
        _ = try await worker.ingest(host: pairing, sessionId: "gap", event: packet([3, 4]), activate: false, generation: generation)
        #expect(try await worker.excludedDisplayEntries(host: pairing, sessionId: "gap", entryIds: ["e1", "e2", "e5", "e6", "live"]) == ["e1", "e2", "e5"])
    }

    @Test func logicalReadHandoffPreservesOwnershipAndNewerSourceDemand() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)
        _ = try await worker.ingest(host: pairing, sessionId: "s", event: packet([2, 3]), activate: true, generation: generation)
        let page = try await worker.page(host: pairing, sessionId: "s", leafId: "e3", beforeEntryId: "e2")
        var reads = SessionReadOperations()
        let owner = SessionReadOwner(hostKey: "host", deviceId: "device", historyKey: "runtime", sessionId: "s", branchGeneration: 1, cacheEpoch: "source", connectionGeneration: generation, selected: true)
        let first = reads.begin(kind: .history, owner: owner, targetLeafId: "e3", beforeEntryId: "e2", id: "history")
        #expect(first.accepted)
        if case .requestHistory(let before, _) = reads.localResult("history", page: page, current: owner) { #expect(before == "e2") } else { Issue.record("missing parent must hand off to remote") }
        #expect(reads.operations["history"]?.phase == .waiting)
        let boundHistory = reads.bindRemote("history", commandId: "wire", current: owner)
        #expect(boundHistory)
        reads.finish("history", phase: .failed, error: "timeout")
        let late = reads.recoverLate("history", commandId: "wire", current: owner, newId: "late")
        let recovered = try #require(late)
        #expect(recovered == "late")
        #expect(reads.operations["history"]?.phase == .failed)
        reads.finish("late", phase: .cancelled)
        reads.requestSource(historyKey: "runtime")
        _ = reads.begin(kind: .source, owner: owner, targetLeafId: "e3", id: "source")
        let boundSource = reads.bindRemote("source", commandId: "source-wire", current: owner)
        #expect(boundSource)
        let newer = reads.requestSource(historyKey: "runtime")
        _ = reads.committedRemoteResult("source", commandId: "source-wire", page: page, current: owner, sourceConfirmed: true)
        #expect(reads.demands["runtime"] == newer)
        reads.finish("source", phase: .failed)
        #expect(reads.operations["source"]?.phase == .succeeded)
    }

    @Test func sqliteWalNormalPragmasAndPreparedStatementCacheSurviveRepeatedBatchesAndRollbacks() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        do {
            let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
            worker.setGeneration(generation, host: pairing)
            _ = try await worker.ingest(host: pairing, sessionId: "s", event: try packet(Array(1...60), seq: 1), activate: true, generation: generation)
            // Trigger a rollback inside ingest (stale seq < previous.sourceSeq) and verify cached statements stay clean for subsequent writes.
            let stalePacket = try packet([1, 2], seq: 0)
            await #expect(throws: SessionHistoryError.self) {
                _ = try await worker.ingest(host: pairing, sessionId: "s", event: stalePacket, activate: true, generation: generation)
            }
            let updated = try await worker.ingest(host: pairing, sessionId: "s", event: try packet(Array(1...65), seq: 2), activate: true, generation: generation)
            #expect(updated.page.entries.last?.entryId == "e65")

            var inspectConn: OpaquePointer?
            let dbPath = root.appendingPathComponent("history.sqlite3").path
            #expect(sqlite3_open_v2(dbPath, &inspectConn, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
            defer { sqlite3_close(inspectConn) }
            var stmt: OpaquePointer?
            #expect(sqlite3_prepare_v2(inspectConn, "PRAGMA journal_mode", -1, &stmt, nil) == SQLITE_OK)
            #expect(sqlite3_step(stmt) == SQLITE_ROW)
            let mode = String(cString: sqlite3_column_text(stmt, 0)).lowercased()
            sqlite3_finalize(stmt)
            #expect(mode == "wal")
        }
    }

    @Test func migratesLegacyV1DatabaseToWithoutRowidEntryEdgesAndPreservesAncestryQueries() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let dbPath = root.appendingPathComponent("history.sqlite3").path
        let pairing = host(), generation = UUID()

        // 1. Seed canonical rows using SessionHistoryWorker, then downgrade on-disk schema to legacy user_version=1 WITHOUT entry_edges
        do {
            let seeder = SessionHistoryWorker(root: root)
            seeder.setGeneration(generation, host: pairing)
            var raw = try #require(JSONSerialization.jsonObject(with: try packet([1, 2, 3, 4])) as? [String: Any])
            var disp = try #require(raw["display"] as? [String: Any])
            disp["windowStart"] = "e3"
            raw["display"] = disp
            _ = try await seeder.ingest(
                host: pairing,
                sessionId: "s-v1",
                event: try JSONSerialization.data(withJSONObject: raw),
                activate: true,
                generation: generation
            )
        }
        do {
            var legacyConn: OpaquePointer?
            #expect(sqlite3_open_v2(dbPath, &legacyConn, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
            defer { sqlite3_close(legacyConn) }
            #expect(sqlite3_exec(legacyConn, "DROP INDEX IF EXISTS entry_edge_parents; DROP TABLE IF EXISTS entry_edges; PRAGMA user_version=1;", nil, nil, nil) == SQLITE_OK)
        }

        // 2. Opening a fresh SessionHistoryWorker triggers automatic user_version 1 -> 2 backfill into WITHOUT ROWID entry_edges!
        let worker = SessionHistoryWorker(root: root)
        let loaded = try await worker.page(host: pairing, sessionId: "s-v1", leafId: "e4", limit: 10)
        #expect(loaded.entries.map(\.entryId) == ["e1", "e2", "e3", "e4"])
        let excluded = try await worker.excludedDisplayEntries(host: pairing, sessionId: "s-v1", entryIds: ["e1", "e2", "e3", "e4", "live"])
        #expect(excluded == ["e1", "e2"])

        var verifyConn: OpaquePointer?
        #expect(sqlite3_open_v2(dbPath, &verifyConn, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
        defer { sqlite3_close(verifyConn) }
        var verStmt: OpaquePointer?
        #expect(sqlite3_prepare_v2(verifyConn, "PRAGMA user_version", -1, &verStmt, nil) == SQLITE_OK)
        #expect(sqlite3_step(verStmt) == SQLITE_ROW)
        #expect(sqlite3_column_int64(verStmt, 0) == 2)
        sqlite3_finalize(verStmt)

        var ddlStmt: OpaquePointer?
        #expect(sqlite3_prepare_v2(verifyConn, "SELECT sql FROM sqlite_master WHERE type='table' AND name='entry_edges'", -1, &ddlStmt, nil) == SQLITE_OK)
        #expect(sqlite3_step(ddlStmt) == SQLITE_ROW)
        let ddl = String(cString: sqlite3_column_text(ddlStmt, 0)).uppercased()
        sqlite3_finalize(ddlStmt)
        #expect(ddl.contains("WITHOUT ROWID"))
    }

    @Test func foldedProcessSpansBridgePagingCoverageBranchesAndOnDemandExpansion() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root), pairing = host(), generation = UUID()
        worker.setGeneration(generation, host: pairing)

        let spanDict: [String: Any] = [
            "anchorEntryId": "p5-res",
            "firstEntryId": "p1-res",
            "parentEntryId": "p1-call",
            "entryCount": 8,
            "toolCount": 3,
            "thinkingCount": 1,
            "failed": false,
            "durationMs": 1_200,
            "breakdown": [["category": "read", "count": 2], ["category": "command", "count": 1]],
            "turnIds": ["t-fold"],
        ]
        let cursor: [String: Any] = ["leafId": "a1"]
        let snapshot: [String: Any] = [
            "type": "session.snapshot",
            "source": ["epoch": "ep-fold", "seq": 1, "ready": true],
            "cursor": cursor,
            "checkpoint": ["head": cursor, "headCompleteness": "complete", "inventoryComplete": true],
            "live": ["complete": true, "messages": []],
            "entries": [
                row("u1", parent: nil),
                row("p1-call", parent: "u1"),
                row("p5-res", parent: "p5-call"),
                row("a1", parent: "p5-res"),
            ],
            "display": [
                "projectionVersion": 4,
                "entries": [
                    ["entryId": "u1", "message": ["messageId": "u1", "role": "user", "timestamp": 10, "content": [["type": "text", "text": "检查仓库"]]]],
                    ["entryId": "p1-call", "message": ["messageId": "p1-call", "role": "assistant", "timestamp": 20, "content": [["type": "tool_call", "toolCallId": "tc-1", "toolName": "read_file"]]]],
                    ["entryId": "p5-res", "message": ["messageId": "p5-res", "role": "tool", "timestamp": 90, "toolCallId": "tc-5", "content": [["type": "text", "text": "ok-5"]]]],
                    ["entryId": "a1", "message": ["messageId": "a1", "role": "assistant", "timestamp": 100, "content": [["type": "text", "text": "全部完成"]]]],
                ],
            ],
            "foldedSpans": [spanDict],
            "turnTimings": [["turnId": "t-fold", "startedAt": 15, "durationMs": 1_500, "messageId": "p3-call"]],
        ]

        // 1. Ingest folded snapshot: full coverage holds via folded_spans effective parent without false missing_parent gap
        let committed = try await worker.ingest(
            host: pairing,
            sessionId: "s-fold",
            event: try JSONSerialization.data(withJSONObject: snapshot),
            activate: true,
            generation: generation
        )
        #expect(committed.page.targetCovered == true)
        #expect(committed.page.coverageGap == nil)
        #expect(committed.page.complete == true)
        #expect(committed.page.entries.map(\.entryId) == ["u1", "p1-call", "p5-res", "a1"])
        #expect(committed.page.turnTimings.map(\.turnId) == ["t-fold"])
        #expect(committed.page.graph.messages.map(\.messageId) == ["u1", "p1-call", "folded-process:p5-res", "p5-res", "a1"])

        // 2. Live preview worker (SessionChatProjectionWorker) also emits folded-process:p5-res before p5-res:
        let liveWorker = SessionChatProjectionWorker()
        let liveResolved = await liveWorker.resolve(SessionChatProjectionInput(
            event: snapshot, graph: nil, excludedEntries: [], messages: [],
            displayIds: [:], aliases: [:], liveIds: [], unfinishedIds: [], orders: [:]
        ))
        #expect(liveResolved.state.messages.map(\.messageId) == ["u1", "p1-call", "folded-process:p5-res", "p5-res", "a1"])

        // 3. Branch leaf detection must NOT treat p1-call (which is bridged via folded_spans.parent_id) as a second branch leaf:
        let branches = try await worker.branches(host: pairing, sessionId: "s-fold")
        #expect(branches.map(\.leafId) == ["a1"])

        // 4. Older paging before p5-res bridges seamlessly across folded_spans to ["u1", "p1-call"]:
        let older = try await worker.page(host: pairing, sessionId: "s-fold", leafId: "a1", beforeEntryId: "p5-res", limit: 10)
        #expect(older.entries.map(\.entryId) == ["u1", "p1-call"])
        #expect(older.complete == true)
        #expect(older.hasOlder == false)

        // 5. cachedFoldedRange is nil before expansion:
        let miss = try await worker.cachedFoldedRange(host: pairing, sessionId: "s-fold", anchorEntryId: "p5-res", firstEntryId: "p1-res")
        #expect(miss == nil)

        // 6. Multi-page expansion: page 1 expands p4-call..p5-call and leaves remainingSpan anchored at p4-call:
        var remainingDict = spanDict
        remainingDict["anchorEntryId"] = "p4-call"
        remainingDict["entryCount"] = 5
        remainingDict["toolCount"] = 2
        let page1Event: [String: Any] = [
            "type": "session.process.page",
            "sessionId": "s-fold",
            "anchorEntryId": "p5-res",
            "firstEntryId": "p1-res",
            "source": ["epoch": "ep-fold", "seq": 1, "ready": true],
            "entries": [
                row("p4-call", parent: "p3-res"),
                row("p4-res", parent: "p4-call"),
                row("p5-call", parent: "p4-res"),
            ],
            "display": [
                "projectionVersion": 4,
                "entries": [
                    ["entryId": "p4-call", "message": message("p4-call")],
                    ["entryId": "p4-res", "message": message("p4-res")],
                    ["entryId": "p5-call", "message": message("p5-call")],
                ],
            ],
            "complete": false,
            "remainingSpan": remainingDict,
        ]
        let p1Out = try await worker.ingestProcessPage(host: pairing, sessionId: "s-fold", event: page1Event, generation: generation)
        #expect(p1Out.entries.map(\.entryId) == ["p4-call", "p4-res", "p5-call"])
        #expect(p1Out.remainingSpan?.anchorEntryId == "p4-call")

        let afterPage1 = try await worker.page(host: pairing, sessionId: "s-fold", leafId: "a1", limit: 20)
        #expect(afterPage1.targetCovered == true)
        #expect(afterPage1.graph.foldedSpans.keys.sorted() == ["p4-call"])
        #expect(afterPage1.graph.messages.map(\.messageId) == [
            "u1", "p1-call", "folded-process:p4-call", "p4-call", "p4-res", "p5-call", "p5-res", "a1",
        ])

        // 7. Final expansion page: expands p1-res..p3-res, auto-retires folded_spans, and satisfies cachedFoldedRange offline:
        let page2Event: [String: Any] = [
            "type": "session.process.page",
            "sessionId": "s-fold",
            "anchorEntryId": "p4-call",
            "firstEntryId": "p1-res",
            "source": ["epoch": "ep-fold", "seq": 1, "ready": true],
            "entries": [
                row("p1-res", parent: "p1-call"),
                row("p2-call", parent: "p1-res"),
                row("p2-res", parent: "p2-call"),
                row("p3-call", parent: "p2-res"),
                row("p3-res", parent: "p3-call"),
            ],
            "display": [
                "projectionVersion": 4,
                "entries": [
                    ["entryId": "p1-res", "message": message("p1-res")],
                    ["entryId": "p2-call", "message": message("p2-call")],
                    ["entryId": "p2-res", "message": message("p2-res")],
                    ["entryId": "p3-call", "message": message("p3-call")],
                    ["entryId": "p3-res", "message": message("p3-res")],
                ],
            ],
            "complete": true,
        ]
        let p2Out = try await worker.ingestProcessPage(host: pairing, sessionId: "s-fold", event: page2Event, generation: generation)
        #expect(p2Out.remainingSpan == nil)

        let afterPage2 = try await worker.page(host: pairing, sessionId: "s-fold", leafId: "a1", limit: 20)
        #expect(afterPage2.targetCovered == true)
        #expect(afterPage2.graph.foldedSpans.isEmpty)
        #expect(afterPage2.graph.messages.map(\.messageId) == [
            "u1", "p1-call", "p1-res", "p2-call", "p2-res", "p3-call", "p3-res", "p4-call", "p4-res", "p5-call", "p5-res", "a1",
        ])

        let cachedHit = try await worker.cachedFoldedRange(host: pairing, sessionId: "s-fold", anchorEntryId: "p5-res", firstEntryId: "p1-res")
        #expect(cachedHit?.0.map(\.entryId) == ["p1-res", "p2-call", "p2-res", "p3-call", "p3-res", "p4-call", "p4-res", "p5-call"])
    }

}
