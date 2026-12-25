// Orbis 测试用途（场景与判定见本文件断言）：
// - OPT-03 `archive`（V22）（V22）
import Foundation
import Testing
@testable import OrbisCore

/// ADR-0049 §6.4 `archive`：归档 / 取消归档经操作账本结算。Android `ArchiveLedgerTest.kt` 与本文件用例一一对应。
@Suite("Session archive through the operation ledger (ADR-0049 §6.4)") @MainActor
struct ArchiveLedgerTests {
    private final class Storage: SecureStorage {
        var hosts = [HostPairing(hostId: "host-1", hostName: "Test Host", hostPub: "test-public-key",
            pskRoot: Base64URL.encode(Data(repeating: 1, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "test-device", credential: "test-only"), lan: [])]
        func deviceIdentity() throws -> DeviceIdentity { .generate() }
        func savePairings(_ pairings: [HostPairing]) throws { hosts = pairings }
        func pairings() -> [HostPairing] { hosts }
    }

    @MainActor private final class Transport: OrbisTransport {
        var sent: [[String: Any]] = []
        var drain: (() async -> Void)?
        var receive: (([String: Any], String?) -> Void)?
        var state: ((ConnectionState, String?) -> Void)?
        func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) {
            completion(.failure(PairingError.invalidQR))
        }
        func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
            self.receive = receive; self.state = state; state(.connecting, nil)
        }
        func disconnect() {}
        func send(_ object: [String: Any]) -> Bool { sent.append(object); return true }
        func emit(_ object: [String: Any]) async { receive?(object, "ctl"); await drain?() }
        func ready() async { await emit(["type": "device.ready", "modelEpoch": "epoch", "runtimes": []]) }
        /// 回复最近一次 `session.list`：完整目录。
        func catalog(_ archived: [String: Bool], kind: String = "codex") async throws {
            let request = try #require(sent.last { $0["type"] as? String == "session.list" })
            await emit(["type": "session.list.result", "requestId": request["requestId"]!, "sessions": archived.keys.sorted().map { id in
                ["sessionId": id, "cwd": "/repo", "createdAt": 1, "modifiedAt": 1, "messageCount": 0, "agentKind": kind, "archived": archived[id]!] as [String: Any]
            }])
        }
        var archiveIds: [String] { sent.filter { $0["type"] as? String == "session.archive" }.compactMap { $0["requestId"] as? String } }
        var reads: [[String: Any]] { sent.filter { $0["type"] as? String == "agent.state.request" && $0["scope"] as? String == "device" } }
        func answerRead(_ receipts: [String: String]) async throws {
            let request = try #require(reads.last)
            let items = Dictionary(uniqueKeysWithValues: receipts.map { id, state in
                (id, ["operationId": id, "runtimeId": "host-1", "requestId": id, "state": state, "at": 1, "detail": "agent_unsupported"] as [String: Any])
            })
            await emit(["type": "agent.state.snapshot", "requestId": request["requestId"]!, "scope": "device", "modelEpoch": "epoch",
                        "domains": [["domain": "operations", "modelEpoch": "epoch", "revision": 1, "availability": "ready",
                                     "completeness": "partial", "checkedAt": 1, "value": items,
                                     "source": ["producer": "host", "sourceId": "host:device-operations", "sourceEpoch": "e", "sourceRevision": 1]]],
                        "missing": [], "truncated": false])
        }
    }

    @MainActor private final class Fixture {
        let transport = Transport()
        let store: OrbisStore
        var host: HostConnection { store.activeConnection }
        init(root: URL? = nil) {
            store = OrbisStore(secure: Storage(), transport: transport, preferences: nil, transferRoot: root)
            transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        }
    }

    private func setup(_ catalog: [String: Bool] = ["s1": false, "s2": false]) async throws -> (HostConnection, Transport, Fixture) {
        let fixture = Fixture()
        await fixture.transport.ready()
        try await fixture.transport.catalog(catalog)
        return (fixture.host, fixture.transport, fixture)
    }

    private func session(_ host: HostConnection, _ id: String) throws -> SessionSummary {
        try #require(host.sessions.first { $0.sessionId == id })
    }
    private func archived(_ host: HostConnection, _ id: String) -> Bool {
        host.visibleSessions.first { $0.sessionId == id }?.archived == true
    }
    private func reconnect(_ host: HostConnection, _ transport: Transport) async {
        transport.state?(.offline, nil)
        host.reconnectSelectedHost()
        await transport.ready()
    }

    // CODEX-ARCHIVE-SYNC-01: Desktop changes have no phone request or optimistic override.
    @Test func desktopArchiveAndRestoreMoveTheExistingRowWithoutAFullCatalog() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        for (kind, value, expected) in [("pi", true, false), ("codex", true, true), ("codex", false, false)] {
            await transport.emit(["type": "session.archive.changed", "agentKind": kind, "sessionId": "s1", "archived": value])
            #expect(try session(host, "s1").archived == expected)
            #expect(!archived(host, "s2"))
        }
    }

    // A complete active catalog can retire stale directory rows, not their chat data or another view.
    @Test func missedDesktopArchiveReconcilesEvenWithLocalHistory() async {
        let worker = SessionCatalogPreparationWorker()
        let ids = ["codex-history:old", "codex-history:live", "legacy"]
        let rows = ids.map { SessionSummary(sessionId: $0, cwd: "/repo", createdAt: 1, modifiedAt: 2, messageCount: 4, agentKind: "codex") }
        for complete in [false, true] {
            let result = await worker.merge(current: rows, incoming: [], completeKinds: complete ? ["codex"] : [],
                retained: Set(ids), onlineDirectoryIds: [ids[1]], cacheLoaded: true, unifiedCodex: true, keepOtherCodexView: true)
            #expect(Set(result.index.keys) == (complete ? Set(ids.dropFirst()) : Set(ids)))
        }
    }

    @Test func archiveMovesAtOnceAndLandsWhenTheCatalogShowsIt() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        #expect(archived(host, "s1"))
        #expect(host.isArchiving("s1"))
        let id = try #require(transport.archiveIds.last)
        await transport.emit(["type": "session.archive.changed", "requestId": id, "agentKind": "codex", "sessionId": "s1", "archived": true])
        // 变更通知只说明 Host 已完成；目录刷新前卡片不闪回原列表。
        #expect(host.ledger.operation(id)?.succeeded == true)
        #expect(archived(host, "s1"))
        try await transport.catalog(["s1": true, "s2": false])
        #expect(host.ledger.operations.isEmpty)
        #expect(archived(host, "s1"))
        #expect(host.errorMessage == nil)
    }

    @Test func aCatalogAlreadyShowingTheTargetLands() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        host.reconnectSelectedHost() // 只为再发一次 session.list
        await transport.ready()
        try await transport.catalog(["s1": true, "s2": false])
        #expect(host.ledger.operations.isEmpty)
        #expect(archived(host, "s1"))
    }

    @Test func aRejectionReturnsTheCardWithItsReason() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        let id = try #require(transport.archiveIds.last)
        await transport.emit(["type": "protocol.error", "code": "agent_unsupported", "message": "对应的 agent 后端未就绪", "requestId": id])
        #expect(!archived(host, "s1"))
        #expect(host.ledger.operations.isEmpty)
        #expect(host.sessionOperationErrors["s1"] == "归档未完成：所选助手尚未就绪，请在电脑端检查")
        #expect(host.connection == .secured)
    }

    @Test func restoringFromTheArchiveUsesItsOwnWording() async throws {
        let (host, transport, fixture) = try await setup(["s1": true]); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: false)
        #expect(!archived(host, "s1"))
        let id = try #require(transport.archiveIds.last)
        await transport.emit(["type": "protocol.error", "code": "failed", "message": "磁盘只读", "requestId": id])
        #expect(archived(host, "s1"))
        #expect(host.sessionOperationErrors["s1"] == "恢复未完成：磁盘只读")
    }

    @Test func disconnectKeepsTheTargetListAndTheDeviceReceiptDecides() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        let id = try #require(transport.archiveIds.last)
        transport.state?(.offline, nil)
        #expect(archived(host, "s1"))
        host.reconnectSelectedHost()
        await transport.ready()
        try await transport.answerRead([id: "success"])
        #expect(host.ledger.operation(id)?.succeeded == true)
        #expect(host.isArchiving("s1"))
        try await transport.catalog(["s1": true, "s2": false])
        #expect(host.ledger.operations.isEmpty)
        #expect(host.errorMessage == nil)
    }

    @Test(arguments: ["receipt", "catalog", "failure", "unconfirmed", "restore", "wrongKind", "wrongCatalog"])
    func reconnectReconcilesOnlyConfirmedArchiveHistory(outcome: String) async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = Fixture(root: root), host = fixture.host, transport = fixture.transport
        defer { withExtendedLifetime(fixture) {} }
        let pairing = try #require(host.selectedHost)
        let other = HostPairing(hostId: "host-2", hostName: "Other", hostPub: "other-key", pskRoot: pairing.pskRoot, relay: pairing.relay, lan: [])
        let sessions = ["s1", "s2"]
        await transport.emit(["type": "device.ready", "modelEpoch": "epoch", "runtimes": sessions.map {
            ["runtimeId": "codex:" + $0, "name": "Test", "sessionId": $0, "agentKind": "codex", "cwd": "/repo", "status": "idle"]
        }])
        let restore = outcome == "restore"
        try await transport.catalog(["s1": restore, "s2": false])
        for id in sessions {
            host.selectRuntime("codex:" + id)
            let sync = try #require(transport.sent.compactMap { $0["command"] as? [String: Any] }.last { $0["type"] as? String == "session.sync" })
            let snapshot: [String: Any] = ["type": "session.snapshot", "sessionId": id, "syncId": sync["syncId"]!,
                "range": "preview", "mode": "replace", "selection": "snapshot", "complete": true,
                "source": ["epoch": "source", "seq": 1, "ready": true], "cursor": ["leafId": "e1"],
                "checkpoint": ["checkpointId": "source:1", "head": ["leafId": "e1"], "headCompleteness": "complete", "inventoryComplete": true],
                "entries": [["entryId": "e1", "parentId": NSNull(), "type": "message", "timestamp": "2026-10-29T00:00:00Z", "data": [:]]],
                "display": ["projectionVersion": 3, "entries": []], "live": ["complete": true, "messages": []], "rangeStatus": "complete"]
            await transport.emit(["type": "runtime.event", "runtimeId": "codex:" + id, "sequence": 1, "event": snapshot])
            try #require(host.cachedSessionIds.contains(id))
            try #require(try await host.historyWorker.hasHistory(host: pairing, sessionId: id))
            if id == "s1" {
                let generation = UUID()
                host.historyWorker.setGeneration(generation, host: other)
                _ = try await host.historyWorker.ingest(host: other, sessionId: id, event: JSONSerialization.data(withJSONObject: snapshot),
                                                        activate: true, generation: generation)
            }
        }
        host.archive(try session(host, "s1"), archived: !restore)
        let id = try #require(transport.archiveIds.last)
        await reconnect(host, transport) // session.archive.changed was lost.
        #expect(host.cachedSessionIds.contains("s1"))
        if outcome == "wrongKind" { try await transport.catalog(["s1": false], kind: "pi") }
        if outcome != "catalog" && outcome != "wrongCatalog" {
            try await transport.answerRead(outcome == "unconfirmed" ? [:] : [id: outcome == "failure" ? "failure" : "success"])
            // The active-only catalog need not contain the archived item. A private success suffices.
            #expect(host.cachedSessionIds.contains("s1") == (outcome != "receipt"))
            #expect(try await host.historyWorker.hasHistory(host: pairing, sessionId: "s1") == (outcome != "receipt"))
        }
        let confirmed = outcome == "receipt" || outcome == "catalog"
        if outcome != "wrongKind" {
            try await transport.catalog(["s1": confirmed || outcome == "wrongCatalog", "s2": true], kind: outcome == "wrongCatalog" ? "pi" : "codex")
        }
        #expect(host.cachedSessionIds.contains("s1") == !confirmed)
        let persisted = try await host.historyWorker.hasHistory(host: pairing, sessionId: "s1")
        #expect(persisted == !confirmed)
        #expect(host.cachedSessionIds.contains("s2"))
        #expect(try await host.historyWorker.hasHistory(host: pairing, sessionId: "s2"))
        #expect(try await host.historyWorker.hasHistory(host: other, sessionId: "s1"))
    }

    @Test func batchRejectionsAfterReconnectRemainOnEachSession() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        host.archive(try session(host, "s2"), archived: true)
        let ids = transport.archiveIds
        await reconnect(host, transport)
        try await transport.answerRead([ids[0]: "failure", ids[1]: "failure"])
        #expect(!archived(host, "s1") && !archived(host, "s2"))
        #expect(host.sessionOperationErrors["s1"] == "归档未完成：所选助手尚未就绪，请在电脑端检查")
        #expect(host.sessionOperationErrors["s2"] == host.sessionOperationErrors["s1"])
        #expect(host.errorMessage == nil)
    }

    @Test func noReceiptAndTheOldCatalogAfterReconnectRestoreAsUnconfirmed() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        await reconnect(host, transport)
        try await transport.catalog(["s1": false, "s2": false])
        try await transport.answerRead([:])
        #expect(!archived(host, "s1"))
        #expect(host.sessionOperationErrors["s1"] == "归档未完成：电脑上的会话目录仍是原状态")
    }

    // SC99: without a fresh catalog a rejected read cannot settle an archive.
    // The read still ends: a later receipt replay under its old ID is ignored.
    @Test(arguments: ["invalid_message", "invalid_request"])
    func rejectedVerificationReadEndsWithoutInventingAWriteRejection(code: String) async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        let id = try #require(transport.archiveIds.last)
        await reconnect(host, transport)
        let request = try #require(transport.reads.last)
        #expect(host.ledger.operation(id)?.phase == .unknown)
        let error: [String: Any] = ["type": "protocol.error", "code": code, "message": "read rejected",
            "requestId": request["requestId"]!, "commandId": id]
        await transport.emit(error)
        #expect(host.ledger.operation(id)?.phase == .unknown)
        #expect(host.isArchiving("s1"))
        #expect(host.sessionOperationErrors["s1"] == nil)
        await transport.emit(error)
        #expect(host.ledger.operation(id)?.phase == .unknown)
        #expect(host.sessionOperationErrors["s1"] == nil)
        try await transport.answerRead([id: "failure"])
        #expect(host.ledger.operation(id)?.phase == .unknown)
        #expect(host.sessionOperationErrors["s1"] == nil)
        #expect((host.feedback.banner != nil) == (code == "invalid_message"))
    }

    @Test func aSecondArchiveOfTheSameSessionIsBlockedUntilSettled() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        host.archive(try session(host, "s1"), archived: false)
        #expect(transport.archiveIds.count == 1)
        #expect(archived(host, "s1"))
    }

    @Test func noReceiptWithinTheBudgetAsksForARead() async throws {
        let (host, transport, fixture) = try await setup(); defer { withExtendedLifetime(fixture) {} }
        host.archive(try session(host, "s1"), archived: true)
        let reads = transport.reads.count
        host.advanceLedgerClock(to: Date().addingTimeInterval(61))
        #expect(transport.reads.count == reads + 1)
        #expect(archived(host, "s1"))
    }
}
