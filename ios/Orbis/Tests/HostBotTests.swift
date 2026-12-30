import Foundation
import Testing
@testable import OrbisCore

@Suite("HostBot (ADR-0107 v2)")
struct HostBotTests {
    @Test("Workbench cards reject reassigned runtimes and never infer a target from task metadata")
    func workbenchSessionIdentity() {
        let live = RuntimeSummary(runtimeId: "r", name: "worker", cwd: "/repo", status: "running",
                                  sessionId: "native", codexCatalogId: "codex-history:original")
        func target(_ runtimeId: String?, _ sessionId: String?, secured: Bool = true) -> WorkbenchTarget? {
            WorkbenchTarget.resolve(runtimeId: runtimeId, sessionId: sessionId, runtimes: [live],
                                    secured: secured, cached: ["cached"])
        }
        #expect(target("r", nil) == .live(live))
        #expect(target("r", "native") == .live(live))
        #expect(target("r", "codex-history:original") == .live(live))
        #expect(target("r", "original") == .saved("original"))
        #expect(target(nil, "original") == .saved("original"))
        #expect(target("missing", "  ") == nil)
        #expect(target(nil, nil) == nil)
        #expect(target(nil, "original", secured: false) == nil)
        #expect(target(nil, "cached", secured: false) == .saved("cached"))
    }

    @Test("Receipt recovery reaches the existing selection dock even with approval delegation")
    func receiptSelection() throws {
        let item: [String: Any] = ["id": "worker", "title": "Check", "agentKind": "codex", "repoPath": "/repo", "cwd": "/repo",
            "status": "needs_you", "createdAt": 10, "updatedAt": 12,
            "pendingAction": ["requestId": "receipt-1", "kind": "select", "title": "Check", "prompt": "尚未收到本轮有效回执。",
                "options": [["id": "resubmit_receipt", "label": "重新提交回执", "tone": "primary"]]]]
        let snap = try #require(parseHostBotSnapshot(["revision": 1, "name": "Bot", "enabled": true, "homeDir": "/bot",
            "status": "needs_you", "items": [item], "allowApprovalDelegation": true]))
        #expect(snap.workbench.personalCount == 1)
        let action = try #require(snap.workbench.visibleItems.first?.pendingAction)
        let opt = try #require(action.options.first)
        #expect(opt.label == "重新提交回执")
        let msg = buildHostBotRespondMessage(protocolVersion: 19, requestId: "request", itemId: "worker",
            actionRequestId: action.requestId, decision: "select", optionId: opt.id)
        #expect(msg["actionRequestId"] as? String == "receipt-1")
        #expect(msg["optionId"] as? String == "resubmit_receipt")
    }

    @Test("One-shot delegation must not hide a cross-session decision")
    func explicitPersistentDecision() throws {
        let item: [String: Any] = ["id": "worker", "title": "Check", "agentKind": "codex", "repoPath": "/repo", "cwd": "/repo",
            "status": "needs_you", "createdAt": 10, "updatedAt": 12,
            "pendingAction": ["requestId": "act-apps", "kind": "approval", "title": "Check", "prompt": "app_test · example",
                "options": [["id": "delegate_mcp_always", "label": "委托 Bot 判断始终允许", "tone": "primary"]]]]
        let snap = try #require(parseHostBotSnapshot(["revision": 1, "name": "Bot", "enabled": true, "homeDir": "/bot",
            "status": "needs_you", "items": [item], "allowApprovalDelegation": true]))
        #expect(snap.workbench.personalCount == 1)
        #expect(snap.workbench.visibleItems.first?.pendingAction?.options.first?.id == "delegate_mcp_always")
    }

    @Test("Workbench entry highlights human decisions, not delegated permission prompts")
    func workbenchHint() throws {
        func item(_ id: String, _ kind: String) -> [String: Any] {
            ["id": id, "title": "Check", "agentKind": "codex", "repoPath": "/repo", "cwd": "/repo",
             "status": "needs_you", "pipelineGroupId": "g", "createdAt": 10, "updatedAt": 12,
             "pendingAction": ["requestId": id, "kind": kind, "title": "Check"]]
        }
        let permissions = [item("a", "approval"), item("b", "approval")]
        var raw: [String: Any] = ["revision": 1, "name": "Bot", "enabled": true, "homeDir": "/bot", "status": "needs_you",
            "items": permissions, "allowApprovalDelegation": true, "collabGroups": [
                ["groupId": "g", "title": "pair", "mode": "review_loop", "status": "needs_you", "nodes": []],
                ["groupId": "h", "title": "parallel", "mode": "race", "status": "running", "nodes": []]]]
        let snap = try #require(parseHostBotSnapshot(raw))
        #expect(snap.workbench.personalCount == 0 && snap.workbench.hintCount == 2)
        #expect(snap.workbench.needsYouCount == 1 && snap.workbench.groups.first?.members.count == 2)
        #expect(botTabBadgeTone(snap) != "warning")
        raw["items"] = permissions + [item("question", "worker_ask")]
        let ask = try #require(parseHostBotSnapshot(raw))
        #expect(ask.workbench.personalCount == 1 && ask.workbench.hintCount == 1)
        #expect(botTabBadgeTone(ask) == "warning")
        raw["items"] = permissions
        raw["allowApprovalDelegation"] = false
        #expect(try #require(parseHostBotSnapshot(raw)).workbench.personalCount == 1)
        #expect(BotWorkbench(items: [], groups: []).hintCount == 0)
    }

    @Test("Workbench labels only real creation or watch times, including older dates")
    func workbenchCreationTime() throws {
        let date = try #require(Calendar.current.date(from: DateComponents(year: 2024, month: 2, day: 3, hour: 9, minute: 7)))
        let created = Int64(date.timeIntervalSince1970 * 1000)
        let label = try #require(botWorkbenchTime(created))
        #expect(label.contains("2024") && label.hasSuffix("09:07"))
        #expect(botWorkbenchTime(created, watched: true) != label)
        #expect(botWorkbenchTime(0) == nil && botWorkbenchTime(-1) == nil)
    }

    @Test("A single dispatch becomes a live graph; queued nodes have no session, each live member opens its own")
    func incrementalWorkbench() throws {
        func item(_ id: String) -> [String: Any] {
            ["id": id, "title": "same", "repoPath": "/repo", "cwd": "/repo", "agentKind": "codex",
             "status": "completed", "sessionId": "s-" + id]
        }
        var raw: [String: Any] = ["revision": 1, "name": "Bot", "enabled": true, "homeDir": "/bot", "status": "running", "items": [item("A")]]
        #expect(try #require(parseHostBotSnapshot(raw)).workbench.items.count == 1)
        let a: [String: Any] = ["nodeId": "dispatch:A", "itemId": "A", "title": "same", "role": "implementer", "agentKind": "codex", "status": "completed"]
        var b: [String: Any] = ["nodeId": "dispatch:B", "title": "same", "role": "reviewer", "agentKind": "codex", "status": "queued", "dependsOn": ["dispatch:A"]]
        func snapshot() throws -> BotWorkbench {
            raw["collabGroups"] = [["groupId": "dispatch:A", "title": "same", "mode": "graph", "status": "running", "nodes": [a, b],
                "edges": [["fromNodeId": "dispatch:A", "toNodeId": "dispatch:B", "kind": "depends_on"]]]]
            return try #require(parseHostBotSnapshot(raw)).workbench
        }
        let queued = try snapshot()
        #expect(queued.items.isEmpty && queued.groups.count == 1 && queued.runningCount == 1)
        let card = try #require(queued.groups.first)
        #expect(card.group.edges.count == 1 && card.sequence.count == 2)
        #expect(card.sequence[1].isDispatchNode && card.sequence[1].originalItem(in: card.members) == nil)
        b["itemId"] = "B"
        raw["items"] = [item("B"), item("A")]
        let stale = try #require(snapshot().groups.first)
        #expect(stale.sequence[1].originalItem(in: stale.members) == nil)
        b["status"] = "completed"
        let live = try #require(snapshot().groups.first)
        #expect(live.sequence.compactMap { $0.originalItem(in: live.members)?.sessionId } == ["s-A", "s-B"])
        #expect(live.sequence[0].originalItem(in: live.members + live.members) == nil)
    }

    @Test("Workbench counts cards, not node tasks, and keeps all worker rounds addressable")
    func groupedWorkbench() throws {
        func item(_ id: String, _ status: String, _ owner: String? = nil, watched: Bool = false) -> [String: Any] {
            var row: [String: Any] = ["id": id, "title": "same", "repoPath": "/repo", "cwd": "/repo",
                "agentKind": "codex", "status": status, "origin": watched ? "watched" : "dispatched"]
            if let owner { row["pipelineGroupId"] = owner }
            return row
        }
        let review: [String: Any] = ["groupId": "loop", "title": "same", "mode": "review_loop", "status": "running",
            "nodes": [["nodeId": "write", "itemId": "impl", "title": "same", "role": "implementer",
                       "agentKind": "codex", "status": "completed"],
                      ["nodeId": "read", "itemId": "review", "title": "same", "role": "reviewer",
                       "agentKind": "claude", "status": "running", "dependsOn": ["write"]]]]
        let workers = [item("impl", "completed"), item("review", "running", "loop")]
        var raw: [String: Any] = ["revision": 1, "name": "Bot", "enabled": true, "homeDir": "/bot", "status": "running",
                                  "items": workers, "collabGroups": [review]]
        let one = try #require(parseHostBotSnapshot(raw)).workbench
        #expect(one.groups.count == 1 && one.items.isEmpty)
        #expect(one.groups.first?.sequence.map(\.agentKind) == ["codex", "claude"])
        #expect(one.runningCount == 1 && one.needsYouCount == 0)

        var graph = review
        graph["groupId"] = "graph"
        graph["mode"] = "graph"
        graph["nodes"] = []
        graph["status"] = "needs_you"
        var draft = graph
        draft["groupId"] = "draft"
        draft["status"] = "draft"
        raw["collabGroups"] = [review, graph, draft, graph]
        raw["items"] = workers + [item("old", "failed", "loop"), item("a", "needs_you", "graph"),
            item("b", "needs_you", "graph"), item("solo", "running"), item("watch", "running", "loop", watched: true),
            item("orphan", "failed", "truncated")]
        raw["needsYouCount"] = 5
        let snapshot = try #require(parseHostBotSnapshot(raw))
        let mixed = snapshot.workbench
        #expect(mixed.groups.map(\.id) == ["loop", "graph", "draft"])
        #expect(Set(snapshot.workbenchCloseTargets.map(\.itemId)) == ["solo", "watch", "orphan"])
        #expect(mixed.items.map(\.id) == ["solo", "watch", "orphan"])
        #expect(mixed.watchedCount == 1 && mixed.runningCount == 3 && mixed.needsYouCount == 2)
        #expect(mixed.groups.first?.members.map(\.id) == ["impl", "review", "old"])
        #expect(snapshot.items.first { $0.status == "needs_you" }?.id == "a")
        #expect(snapshot.items.count == 8 && snapshot.needsYouCount == 5)
        raw["items"] = [item("impl", "running", "missing"), item("review", "needs_you", "loop")]
        let stale = try #require(parseHostBotSnapshot(raw)).workbench
        #expect(stale.items.map(\.id) == ["impl"])
        #expect(stale.groups.first?.status == "needs_you")

        // An old Host can still send a cancelled group with a pending node and prior rounds.
        var stopped = review
        stopped["status"] = "cancelled"
        raw["collabGroups"] = [stopped, graph, draft]
        raw["items"] = workers + [item("old", "needs_you", "loop"), item("a", "needs_you", "graph"),
            item("watch", "running", "loop", watched: true), item("orphan", "failed", "truncated")]
        let afterStop = try #require(parseHostBotSnapshot(raw)).workbench
        #expect(afterStop.groups.map(\.id) == ["graph", "draft"])
        #expect(afterStop.items.map(\.id) == ["watch", "orphan"])
        #expect(afterStop.visibleItems.map(\.id) == ["a", "watch", "orphan"])
        #expect(afterStop.runningCount == 1 && afterStop.personalCount == 2 && afterStop.needsYouCount == 2)
    }

    @Test func decisionModeIsOptInAndCanBeRevoked() {
        var data: [String: Any] = ["name":"Test", "revision":7, "enabled":true, "status":"idle", "homeDir":"/bot", "allowApprovalDelegation":true]
        #expect(parseHostBotSnapshot(data)?.decisionMode == nil)
        for mode in ["smart", "full", "manual"] {
            data["decisionMode"] = mode
            #expect(parseHostBotSnapshot(data)?.decisionMode == mode)
            let patch = buildHostBotConfigureMessage(protocolVersion: orbisProtocolVersion, requestId: "d", expectedRevision: 7, decisionMode: mode, botId: "other")
            #expect(patch["decisionMode"] as? String == mode)
            #expect(patch["botId"] as? String == "other")
            #expect(patch["allowApprovalDelegation"] == nil)
        }
    }

    private final class Storage: SecureStorage {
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
        var readable = true
        func pairings() -> [HostPairing] { readable ? hosts : [] }
        func confirmedPairings() -> [HostPairing]? { readable ? hosts : nil }
    }

    @MainActor
    private final class Transport: OrbisTransport {
        var sent: [[String: Any]] = []
        var sendSucceeds = true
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
            return sendSucceeds
        }
        func emit(_ object: [String: Any], channel: String? = "ctl") async {
            receive?(object, channel)
            await drain?()
        }
    }

    @Test("BOT-STARTUP-01: keychain retry and secured/filtered ready do not authorize intermediate destinations")
    @MainActor
    func startupWaitsForAuthenticatedDirectoryAndTranscript() async throws {
        let secure = Storage(), transport = Transport()
        secure.readable = false
        let store = OrbisStore(secure: secure, transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        #expect(!store.chatScreens.navigation.pairingInventoryConfirmed)
        store.retryPairingInventory()
        #expect(!store.chatScreens.navigation.pairingInventoryConfirmed)
        secure.readable = true
        store.retryPairingInventory()
        #expect(store.chatScreens.navigation.pairings.count == 1)
        #expect(store.chatScreens.navigation.pairingInventoryConfirmed)
        transport.state?(.secured, nil)
        await store.waitForPendingEvents()
        #expect(!store.chatScreens.navigation.capabilitiesKnown)
        var ready: [String: Any] = ["type": "device.ready", "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", hostBotFeature], "dshDesktop": NSNull(), "runtimes": []]
        await transport.emit(ready)
        #expect(!store.chatScreens.navigation.capabilitiesKnown)
        #expect(transport.sent.contains { $0["type"] as? String == "device.features" })
        ready["deviceFeatures"] = [hostBotFeature]
        await transport.emit(ready)
        #expect(store.chatScreens.navigation.capabilitiesKnown)
        #expect(store.chatScreens.navigation.supportsHostBot)
        #expect(store.botSnapshot == nil)
        await transport.emit(["type": "host.bot.snapshot", "requestId": "first", "snapshot": Self.makeSnapshotRaw()])
        let rt = try #require(resolveEffectiveBotRuntime(runtimes: store.runtimes, snapshot: store.botSnapshot))
        store.selectRuntime(rt.runtimeId)
        #expect(store.chatScreens.transcript.transcript.rows.isEmpty)
        #expect(!store.chatScreens.transcript.hasConfirmedBaseline)
        await transport.emit(["type": "runtime.event", "runtimeId": rt.runtimeId, "sequence": 1,
            "event": ["type": "message.finished", "message": ["messageId": "first", "role": "assistant",
                "timestamp": 1000, "content": [["type": "text", "text": "first Bot row"]]]]])
        #expect(!store.chatScreens.transcript.transcript.rows.isEmpty)
        #expect(store.chatScreens.transcript.target.runtimeId == rt.runtimeId)
    }

    @Test("Bot fallback survives reconnect until a new authoritative snapshot")
    @MainActor
    func startupRetainsConfirmedDestination() async {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        func showsBot() -> Bool {
            let nav = store.chatScreens.navigation
            return resolveEffectiveBotMode(storedMode: "bot", supportsHostBot: nav.supportsHostBot,
                botSnapshot: nav.botSnapshot, capabilitiesKnown: nav.capabilitiesKnown,
                lastConfirmedBotAvailability: nav.lastConfirmedBotAvailability)
        }
        let unsupported: [String: Any] = ["type": "device.ready", "protocolVersion": orbisProtocolVersion,
                                         "dshDesktop": NSNull(), "runtimes": []]
        var supported = unsupported
        supported["hostFeatures"] = ["device.features", hostBotFeature]
        supported["deviceFeatures"] = [hostBotFeature]
        transport.state?(.secured, nil)
        await store.waitForPendingEvents()
        #expect(showsBot())
        await transport.emit(unsupported)
        #expect(!showsBot())
        for enabled in [false, true] {
            transport.state?(.offline, nil)
            await store.waitForPendingEvents()
            #expect(!showsBot())
            #expect(!store.supportsHostBot)
            transport.state?(.secured, nil)
            await store.waitForPendingEvents()
            #expect(!showsBot())
            await transport.emit(supported)
            #expect(store.supportsHostBot)
            #expect(!showsBot())
            var raw = Self.makeSnapshotRaw()
            raw["enabled"] = enabled
            await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
            #expect(showsBot() == enabled)
        }
        transport.state?(.offline, nil)
        await store.waitForPendingEvents()
        #expect(showsBot())
        #expect(!store.supportsHostBot)
    }

    @Test("Initial read send failure, retry, protocol rejection and late replies are request scoped")
    @MainActor
    func startupReadRetry() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        transport.state?(.secured, nil)
        await store.waitForPendingEvents()
        transport.sendSucceeds = false
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", hostBotFeature], "deviceFeatures": [hostBotFeature],
            "dshDesktop": NSNull(), "runtimes": []])
        func reads() -> [String] {
            transport.sent.filter { $0["type"] as? String == "host.bot.read" }.compactMap { $0["requestId"] as? String }
        }
        let first = try #require(reads().last)
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false, connected: true,
            supportsHostBot: store.supportsHostBot, botSnapshot: store.botSnapshot, botBusy: store.botBusy,
            botError: store.botError) == .error)
        transport.sendSucceeds = true
        store.refreshHostBot(); store.refreshHostBot()
        #expect(reads().count == 2)
        let second = try #require(reads().last)
        await transport.emit(["type": "protocol.error", "requestId": first, "message": "late", "code": "bot_operation_failed"])
        #expect(store.botError == nil)
        await transport.emit(["type": "protocol.error", "requestId": second, "message": "denied", "code": "bot_operation_failed"])
        #expect(store.botError == "denied")
        store.refreshHostBot()
        let third = try #require(reads().last)
        #expect(third != second)
        #expect(store.botError == nil)
        await transport.emit(["type": "host.bot.snapshot", "requestId": third, "snapshot": Self.makeSnapshotRaw()])
        await transport.emit(["type": "protocol.error", "requestId": third, "message": "late", "code": "bot_operation_failed"])
        #expect(store.botSnapshot != nil)
        #expect(store.botError == nil)
        #expect(!transport.sent.contains { $0["type"] as? String == "host.bot.open" })
    }

    private static func makeSnapshotRaw(sessionId: String? = "s-bot-active", runtimeId: String? = "rt-bot-active") -> [String: Any] {
        var dict: [String: Any] = [
            "revision": 3,
            "enabled": true,
            "name": "电脑总管",
            "availableAgents": ["claude", "codex"],
            "homeDir": "/Users/test/.orbis/bot/home",
            "status": "idle",
            "soul": "Rule",
            "memory": "Fact",
            "runningCount": 0,
            "needsYouCount": 0,
            "managedRuntimeIds": [],
            "managedSessionIds": [],
            "items": [],
        ]
        if let sessionId { dict["sessionId"] = sessionId }
        if let runtimeId { dict["runtimeId"] = runtimeId }
        return dict
    }

    @Test("Negotiates host.bot.v2, parses workbench/deskDigest/settledRecords, and preserves watched session independence")
    func negotiateParseAndIsolate() throws {
        let ready: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", "host.bot.v2"],
            "deviceFeatures": ["host.bot.v2"],
        ]
        #expect(deviceAgentFeatures(ready).contains("host.bot.v2"))
        #expect(readyAdmitsHostBot(ready))

        let snap = parseHostBotSnapshot([
            "revision": 3,
            "enabled": true,
            "name": "电脑总管",
            "availableAgents": ["claude", "codex"],
            "homeDir": "/Users/test/.orbis/bot/home",
            "sessionId": "s-bot-active",
            "runtimeId": "rt-bot-active",
            "status": "needs_you",
            "soul": "Rule",
            "memory": "Fact",
            "runningCount": 1,
            "needsYouCount": 1,
            "managedRuntimeIds": ["rt-bot-retired"],
            "managedSessionIds": ["s-bot-retired"],
            "modelLabel": "Claude Sonnet 4.5",
            "modelReady": true,
            "deskDigest": [
                "generatedAt": 100,
                "gitReady": true,
                "externalSessions": [[
                    "runtimeId": "rt-ext-1",
                    "sessionId": "s-ext-1",
                    "agentKind": "codex",
                    "title": "外部独立会话",
                    "cwd": "/Users/test/app",
                    "status": "running",
                    "watched": true,
                    "updatedAt": 99,
                ]],
                "recentWorkspaces": [],
            ],
            "settledRecords": [[
                "id": "settled-1",
                "origin": "dispatched",
                "title": "整理日志",
                "summary": "已合回并清理工作树",
                "settledAt": 88,
                "worktreeCleaned": true,
            ]],
            "items": [
                [
                    "id": "item-1", "title": "修复界面", "repoPath": "/repo", "cwd": "/wt/fix",
                    "agentKind": "codex", "sessionId": "s-worker-1", "runtimeId": "rt-worker-1",
                    "status": "needs_you", "pendingPrompt": "确认提交", "origin": "dispatched",
                    "orchestrator": "gemini_mcp",
                    "activityLog": ["已派发", "仅本次"], "round": 2,
                    "pendingAction": [
                        "requestId": "act-1", "kind": "approval", "title": "修改文件",
                        "prompt": "允许修改视图文件", "options": [["id": "approve_once", "label": "批准一次", "tone": "primary"]],
                        "createdAt": 20,
                    ],
                    "createdAt": 10, "updatedAt": 20,
                ],
                [
                    "id": "watch-1", "title": "外部独立会话", "repoPath": "/Users/test/app", "cwd": "/Users/test/app",
                    "agentKind": "codex", "sessionId": "s-ext-1", "runtimeId": "rt-ext-1",
                    "status": "running", "origin": "watched",
                    "createdAt": 15, "updatedAt": 25,
                ],
            ],
        ])
        #expect(snap?.name == "电脑总管")
        #expect(snap?.needsYouCount == 1)
        #expect(botTabBadgeTone(snap) == "warning")
        #expect(snap?.deskDigest?.externalSessions.count == 1)
        #expect(snap?.settledRecords.count == 1)
        let worker = BotWorkspaceOpen(hostId: "host-1", sessionId: "s-worker-1")
        #expect(worker.page(host: "host-1", snapshot: nil) == nil)
        #expect(worker.page(host: "other", snapshot: snap) == nil)
        #expect(worker.page(host: "host-1", snapshot: snap) == .workbench)
        #expect(BotWorkspaceOpen(hostId: "host-1", runtimeId: "rt-worker-1").page(host: "host-1", snapshot: snap) == .workbench)
        #expect(BotWorkspaceOpen(hostId: "host-1", sessionId: "main").page(host: "host-1", snapshot: snap) == .chat)
        #expect(BotWorkspaceOpen(hostId: "host-1").page(host: "host-1", snapshot: snap) == .chat)
        #expect(snap?.items.first?.pendingAction?.requestId == "act-1")
        #expect(snap?.items.first?.round == 2)
        #expect(snap?.items.first?.orchestrator == "gemini_mcp")
        #expect(snap?.items.first?.isGeminiMcp == true)
        #expect(snap?.items.last?.isGeminiMcp == false)
        #expect(snap?.items.first?.activityLog == ["已派发", "仅本次"])
        #expect(snap?.items.last?.activityLog.isEmpty == true)
        #expect(OrbisAppMode.defaultMode == .classic)
        let suiteName = "orbis.test.appMode.\(UUID().uuidString)"
        let isolatedDefaults = try #require(UserDefaults(suiteName: suiteName))
        defer { isolatedDefaults.removePersistentDomain(forName: suiteName) }
        let pref = OrbisAppModePreference(defaults: isolatedDefaults)
        #expect(pref.mode == .classic)
        pref.select(.bot)
        #expect(pref.mode == .bot)
        isolatedDefaults.removeObject(forKey: OrbisAppMode.storageKey)
        pref.reload()
        #expect(pref.mode == .classic)
        #expect(resolveEffectiveBotMode(storedMode: nil, supportsHostBot: true, botSnapshot: snap) == false)
        #expect(resolveEffectiveBotMode(storedMode: "classic", supportsHostBot: true, botSnapshot: snap) == false)
        #expect(resolveEffectiveBotMode(storedMode: "bot", supportsHostBot: true, botSnapshot: snap) == true)
        #expect(resolveEffectiveBotMode(storedMode: "bot", supportsHostBot: false, botSnapshot: nil, capabilitiesKnown: false) == true)
        #expect(resolveEffectiveBotMode(storedMode: "bot", supportsHostBot: false, botSnapshot: nil, capabilitiesKnown: true) == false)

        // Loading phase resolution never flashes the default welcome page while connecting,
        // waiting for the snapshot, waking an existing session, or binding ChatView.
        #expect(resolveBotChatPresentationPhase(hasReadyChat: true, hasActiveRuntime: true, connected: true, supportsHostBot: true, botSnapshot: snap, botBusy: false, botError: nil) == .activeChat)
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: true, connected: true, supportsHostBot: true, botSnapshot: snap, botBusy: false, botError: nil) == .loading)
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false, connected: false, supportsHostBot: false, botSnapshot: nil, botBusy: false, botError: nil) == .loading)
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false, connected: true, supportsHostBot: true, botSnapshot: nil, botBusy: false, botError: nil) == .loading)
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false, connected: true, supportsHostBot: true, botSnapshot: snap, botBusy: false, botError: nil) == .loading)
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false, connected: true, supportsHostBot: true, botSnapshot: snap, botBusy: false, botError: "wake failed") == .error)
        let freshEmptySnap = HostBotSnapshotUi(revision: 1, enabled: true, name: "Orbis Bot", availableAgents: ["pi"], homeDir: "/tmp", worktreeRoot: nil, sessionId: nil, runtimeId: nil, status: "idle", soul: "", memory: "", runningCount: 0, needsYouCount: 0, items: [])
        #expect(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false, connected: true, supportsHostBot: true, botSnapshot: freshEmptySnap, botBusy: false, botError: nil) == .coldEmpty)

        let legacyV1Ready: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", "host.bot.v1"],
            "deviceFeatures": ["host.bot.v1"],
        ]
        #expect(!deviceAgentFeatures(legacyV1Ready).contains("host.bot.v1"))
        #expect(!readyAdmitsHostBot(legacyV1Ready))

        let frameZeroWorker = RuntimeSummary(runtimeId: "codex:worker-0", name: "W", cwd: "/wt", status: "running", sessionId: "s-w0", agentKind: "codex", botRole: "worker")
        #expect(isBotOwnedRuntime(frameZeroWorker, snapshot: nil) == true)

        let botMain = RuntimeSummary(runtimeId: "rt-bot-active", name: "Bot", cwd: "/Users/test/.orbis/bot/home", status: "idle", sessionId: "s-bot-active", agentKind: "pi")
        let workerRt = RuntimeSummary(runtimeId: "rt-worker-1", name: "Worker", cwd: "/wt/fix", status: "running", sessionId: "s-worker-1", agentKind: "codex")
        let watchedExtRt = RuntimeSummary(runtimeId: "rt-ext-1", name: "External", cwd: "/Users/test/app", status: "running", sessionId: "s-ext-1", agentKind: "codex")

        #expect(isBotMainRuntime(botMain, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(workerRt, snapshot: snap) == true)
        // Non-invasive watched external session remains owned by user in Classic mode
        #expect(isBotOwnedRuntime(watchedExtRt, snapshot: snap) == false)
        let disabledSnap = HostBotSnapshotUi(
            revision: 2, enabled: false, name: "电脑总管", availableAgents: ["codex"],
            homeDir: "/Users/test/.orbis/bot/home", worktreeRoot: nil,
            sessionId: "s-bot-active", runtimeId: "rt-bot-active", status: "running",
            soul: "", memory: "", runningCount: 1, needsYouCount: 1,
            items: snap?.items ?? [],
            managedRuntimeIds: ["rt-bot-active", "rt-worker-1"],
            managedSessionIds: ["s-bot-active", "s-worker-1"]
        )
        let taggedMcpWorker = RuntimeSummary(runtimeId: "rt-worker-1", name: "Worker", cwd: "/wt/fix", status: "running", sessionId: "s-worker-1", agentKind: "codex", botRole: "worker")
        #expect(isBotOwnedRuntime(taggedMcpWorker, snapshot: disabledSnap) == false)
        #expect(isBotOwnedSession(sessionId: "codex-history:s-worker-1", cwd: "/wt/fix", snapshot: disabledSnap) == false)
        #expect(isBotOwnedRuntime(botMain, snapshot: disabledSnap) == true)

        let watchMsg = buildHostBotWatchMessage(protocolVersion: orbisProtocolVersion, requestId: "w1", runtimeId: "rt-ext-1", watch: true)
        #expect(watchMsg["type"] as? String == "host.bot.watch")
        #expect(watchMsg["watch"] as? Bool == true)

        let respondMsg = buildHostBotRespondMessage(protocolVersion: orbisProtocolVersion, requestId: "r1", itemId: "item-1", actionRequestId: "act-1", decision: "approve_once")
        #expect(respondMsg["type"] as? String == "host.bot.respond")
        #expect(respondMsg["decision"] as? String == "approve_once")

        let ctrlMsg = buildHostBotControlMessage(protocolVersion: orbisProtocolVersion, requestId: "c1", action: "settle_item", itemId: "watch-1")
        #expect(ctrlMsg["type"] as? String == "host.bot.control")
        #expect(ctrlMsg["action"] as? String == "settle_item")
    }

    @Test("OrbisStore clears botBusy and surfaces error on protocol.error and wake timeout")
    @MainActor
    func botWakeProtocolErrorAndTimeoutConverge() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.bot.v2"],
            "deviceFeatures": ["host.bot.v2"],
            "dshDesktop": NSNull(),
        ])
        #expect(store.connection == .secured)
        #expect(store.supportsHostBot)

        var callbackValues: [String?] = []
        store.openHostBot(prompt: nil) { rid in
            callbackValues.append(rid)
        }
        #expect(store.botBusy)
        let openReq = try #require(transport.sent.last { $0["type"] as? String == "host.bot.open" })
        let reqId = try #require(openReq["requestId"] as? String)

        await transport.emit([
            "type": "protocol.error",
            "protocolVersion": orbisProtocolVersion,
            "requestId": reqId,
            "code": "bot_operation_failed",
            "message": "无法连接总管运行核",
        ])
        #expect(!store.botBusy)
        #expect(store.botError == "无法连接总管运行核")
        #expect(callbackValues.count == 1)
        #expect(callbackValues[0] == nil)

        store.activeConnection.botOpenTimeoutNanoseconds = 30_000_000
        store.openHostBot(prompt: nil) { rid in
            callbackValues.append(rid)
        }
        #expect(store.botBusy)
        for _ in 0..<50 where store.botBusy {
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(!store.botBusy)
        #expect(store.botError != nil)
        #expect(callbackValues.count == 2)
        #expect(callbackValues[1] == nil)
    }

    @Test("host.bot.result injects provisional Bot runtime and externalImportChoices prioritizes Bot in Bot mode")
    @MainActor
    func botResultAndExternalImportPriority() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [[
                "runtimeId": "rt-user-1",
                "name": "App Repo",
                "cwd": "/Users/test/app",
                "status": "idle",
                "sessionId": "s-user-1",
                "agentKind": "claude",
            ]],
            "hostFeatures": ["device.features", "host.bot.v2"],
            "deviceFeatures": ["host.bot.v2"],
            "dshDesktop": NSNull(),
        ])
        store.selectRuntime("rt-user-1")

        var callbackRuntimeId: String?
        store.openHostBot(prompt: nil) { rid in
            callbackRuntimeId = rid
            if let rid { store.selectRuntime(rid) }
        }
        let openReq = try #require(transport.sent.last { $0["type"] as? String == "host.bot.open" })
        let reqId = try #require(openReq["requestId"] as? String)

        await transport.emit([
            "type": "host.bot.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": reqId,
            "status": "applied",
            "activated": [
                "sessionId": "s-bot-live",
                "runtimeId": "rt-bot-live",
            ],
            "snapshot": Self.makeSnapshotRaw(sessionId: "s-bot-live", runtimeId: "rt-bot-live"),
        ])

        #expect(!store.botBusy)
        #expect(callbackRuntimeId == "rt-bot-live")
        #expect(store.selectedRuntimeId == "rt-bot-live")

        let dummyHost = HostPairing(
            hostId: "host-1", hostName: "Mac", hostPub: "pub", pskRoot: "psk",
            relay: RelayCredential(relayUrl: "wss://r", deviceId: "d", credential: "c"), lan: []
        )
        let normalChoice = ExternalImportChoice(
            destination: ExternalImportDestination(target: .init(hostId: "host-1", pairingKey: "pk", sessionId: "s-user-1", cwd: "/app"), hostName: "Mac", sessionName: "App Repo"),
            agentKind: "claude", running: false, current: true, isBotMain: false
        )
        let botChoice = ExternalImportChoice(
            destination: ExternalImportDestination(target: .init(hostId: "host-1", pairingKey: "pk", sessionId: "s-bot-live", cwd: "/bot"), hostName: "Mac", sessionName: "Orbis Bot"),
            agentKind: "codex", running: false, current: false, isBotMain: true
        )
        let orderedInBotMode = ExternalImportChoice.ordered([normalChoice, botChoice], recent: normalChoice.destination.target, preferBot: true)
        #expect(orderedInBotMode.first?.first?.isBotMain == true)
        _ = dummyHost
    }

    @Test("Dispatch pool negotiates, parses, and serializes configure payload")
    func dispatchPoolSnapshotAndConfigureRoundTrip() {
        let ready: [String: Any] = [
            "hostFeatures": ["device.features", hostBotFeature, hostBotDispatchPoolFeature],
            "deviceFeatures": [hostBotFeature, hostBotDispatchPoolFeature],
        ]
        #expect(deviceAgentFeatures(ready).contains(hostBotDispatchPoolFeature))
        #expect(readyAdmitsHostBotDispatchPool(ready))

        var raw = Self.makeSnapshotRaw()
        raw["dispatchPool"] = [
            "config": [
                "enabledAgents": ["claude", "codex"],
                "allowedModels": ["codex": ["gpt-5.4"]],
                "defaultWorker": ["agentKind": "codex", "model": "gpt-5.4"],
            ],
            "agents": [
                [
                    "agentKind": "claude",
                    "enabled": true,
                    "nativeReadOnlySandbox": false,
                    "livePermissionChange": true,
                    "liveModelChange": true,
                    "models": [
                        ["id": "claude-sonnet-4-6", "label": "Sonnet 4.6", "family": "anthropic", "thinkingLevels": ["medium", "high"]]
                    ],
                ],
                [
                    "agentKind": "codex",
                    "enabled": true,
                    "nativeReadOnlySandbox": true,
                    "livePermissionChange": true,
                    "liveModelChange": true,
                    "models": [
                        ["id": "gpt-5.4", "label": "GPT-5.4", "family": "openai"]
                    ],
                ],
            ],
        ]
        let snap = parseHostBotSnapshot(raw)
        #expect(snap?.dispatchPool?.config.enabledAgents == ["claude", "codex"])
        #expect(snap?.dispatchPool?.config.allowedModels?["codex"] == ["gpt-5.4"])
        #expect(snap?.dispatchPool?.config.defaultWorker?.agentKind == "codex")
        #expect(snap?.dispatchPool?.agents.count == 2)
        #expect(snap?.dispatchPool?.agents.last?.nativeReadOnlySandbox == true)

        let cfg = BotDispatchPoolConfigUi(
            enabledAgents: ["claude"],
            allowedModels: nil,
            defaultWorker: nil
        )
        let msg = buildHostBotConfigureMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cfg-pool",
            expectedRevision: 3,
            dispatchPool: cfg
        )
        let poolWire = msg["dispatchPool"] as? [String: Any]
        #expect(poolWire?["enabledAgents"] as? [String] == ["claude"])
        #expect(poolWire?["allowedModels"] is NSNull)
        #expect(poolWire?["defaultWorker"] is NSNull)

        // Empty model allowlist ("未开放模型") round-trip
        var emptyAllowRaw = Self.makeSnapshotRaw()
        emptyAllowRaw["dispatchPool"] = [
            "config": [
                "enabledAgents": ["codex"],
                "allowedModels": ["codex": [String]()],
            ],
            "agents": [["agentKind": "codex", "enabled": true]],
        ]
        let emptySnap = parseHostBotSnapshot(emptyAllowRaw)
        #expect(emptySnap?.dispatchPool?.config.allowedModels?["codex"] == [])
        let emptyMsg = buildHostBotConfigureMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cfg-empty-models",
            expectedRevision: 4,
            dispatchPool: BotDispatchPoolConfigUi(enabledAgents: ["codex"], allowedModels: ["codex": []], defaultWorker: nil)
        )
        let emptyPoolWire = emptyMsg["dispatchPool"] as? [String: Any]
        #expect((emptyPoolWire?["allowedModels"] as? [String: [String]])?["codex"] == [])
    }

    @Test("refresh_dispatch_pool updates snapshot during in-flight save without bumping botResultSequence or clearing botError")
    @MainActor
    func refreshDispatchPoolDoesNotPrematurelyCompleteSave() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [],
            "hostFeatures": ["device.features", hostBotFeature, hostBotDispatchPoolFeature],
            "deviceFeatures": [hostBotFeature, hostBotDispatchPoolFeature],
            "dshDesktop": NSNull(),
        ])

        var initialSnap = Self.makeSnapshotRaw()
        initialSnap["dispatchPool"] = [
            "config": ["enabledAgents": ["codex"]],
            "agents": [["agentKind": "codex", "enabled": true]],
        ]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": initialSnap])

        store.controlHostBot(action: "refresh_dispatch_pool")
        let refreshReq = try #require(transport.sent.last { ($0["action"] as? String) == "refresh_dispatch_pool" })
        let refreshReqId = try #require(refreshReq["requestId"] as? String)
        #expect(refreshReqId.hasPrefix("host-bot-pool:"))

        store.configureHostBot(expectedRevision: 1, soul: "Updated soul")
        let seqAtSaveStart = store.botResultSequence
        #expect(store.botBusy)

        var refreshedSnap = initialSnap
        refreshedSnap["dispatchPool"] = [
            "config": ["enabledAgents": ["codex"]],
            "agents": [[
                "agentKind": "codex",
                "enabled": true,
                "models": [["id": "gpt-5.4", "label": "GPT-5.4", "family": "openai"]],
            ]],
        ]
        await transport.emit([
            "type": "host.bot.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": refreshReqId,
            "status": "applied",
            "snapshot": refreshedSnap,
        ])

        // Model list updated, while in-flight save stays pending and botResultSequence did NOT advance!
        #expect(store.botSnapshot?.dispatchPool?.agents.first?.models.first?.id == "gpt-5.4")
        #expect(store.botBusy)
        #expect(store.botResultSequence == seqAtSaveStart)
    }

    @Test("Codex worker presets are optional, opaque and explicitly resettable")
    func workerPermissions() {
        var raw = Self.makeSnapshotRaw()
        #expect(parseHostBotSnapshot(raw)?.codexWorkerPermissionSettings.isEmpty == true)
        raw["codexWorkerPermissionSettings"] = [["id": "sandbox", "label": "Files", "currentValue": "saved",
            "options": [["value": "saved", "label": "Saved"], ["value": "", "label": "Default"]]]]
        let snap = parseHostBotSnapshot(raw)
        #expect(snap?.codexWorkerPermissions == ["sandbox": "saved"])
        func patch(_ values: [String: String]?) -> [String: String]? {
            buildHostBotConfigureMessage(protocolVersion: 1, requestId: "worker", expectedRevision: 1,
                codexWorkerPermissions: values)["codexWorkerPermissions"] as? [String: String]
        }
        #expect(patch(nil) == nil)
        #expect(patch(["sandbox": ""]) == [:])
        #expect(patch(["sandbox": "dangerFullAccess", "approvals": ""]) == ["sandbox": "dangerFullAccess"])
        #expect(patch(["sandbox": "readOnly"]) == ["sandbox": "readOnly"])
        #expect(patch(["sandbox": "saved", "network": ""]) == ["sandbox": "saved"])
    }

    @Test("Parses Pi Core availableModels and serializes botModelAutoSentinel as NSNull")
    func piCoreModelOptionsParseAndAutoResetSerializesNull() {
        let snap = parseHostBotSnapshot([
            "revision": 7,
            "enabled": true,
            "name": "Orbis Bot",
            "homeDir": "/Users/test/.orbis/bots/default",
            "status": "idle",
            "soul": "",
            "memory": "",
            "runningCount": 0,
            "needsYouCount": 0,
            "items": [],
            "modelId": "linkbus/gpt-6-astra",
            "modelLabel": "GPT-6 Astra",
            "modelReady": true,
            "availableModels": [
                [
                    "id": "linkbus/gpt-6-astra",
                    "provider": "linkbus",
                    "providerLabel": "Pi · LinkBus",
                    "modelId": "gpt-6-astra",
                    "label": "GPT-6 Astra",
                ],
                [
                    "id": "orbis-claude/claude-sonnet-4-6",
                    "provider": "orbis-claude",
                    "providerLabel": "Claude · LinkBus Relay",
                    "modelId": "claude-sonnet-4-6",
                    "label": "claude-sonnet-4-6",
                ],
            ],
        ])
        #expect(snap?.modelId == "linkbus/gpt-6-astra")
        #expect(snap?.availableModels.count == 2)
        #expect(snap?.availableModels.first?.providerLabel == "Pi · LinkBus")

        let pinMsg = buildHostBotConfigureMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cfg-1",
            expectedRevision: 7,
            modelId: "orbis-claude/claude-sonnet-4-6",
            thinkingLevel: "high"
        )
        #expect(pinMsg["modelId"] as? String == "orbis-claude/claude-sonnet-4-6")
        #expect(pinMsg["thinkingLevel"] as? String == "high")

        let resetMsg = buildHostBotConfigureMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cfg-2",
            expectedRevision: 8,
            modelId: botModelAutoSentinel
        )
        #expect(resetMsg["modelId"] is NSNull)
    }

    @Test("resolveBotChatIdentity resolves ceramic mascot avatar and bot name instead of standalone Pi")
    func resolveBotChatIdentityDistinguishesBotFromUserPi() {
        let snap = parseHostBotSnapshot([
            "enabled": true,
            "revision": 3,
            "name": "小柴总管",
            "avatarId": "rocket",
            "status": "idle",
            "runtimeId": "orbis-bot",
            "sessionId": "orbis-bot",
            "homeDir": "/tmp/bot",
            "bots": [
                [
                    "id": "default",
                    "name": "小柴总管",
                    "avatarId": "rocket",
                    "enabled": true,
                    "status": "idle",
                    "runtimeId": "orbis-bot",
                    "sessionId": "orbis-bot",
                    "homeDir": "/tmp/bot",
                ],
                [
                    "id": "reviewer",
                    "name": "猫头鹰审校",
                    "avatarId": "pixel",
                    "enabled": true,
                    "status": "idle",
                    "runtimeId": "orbis-bot:reviewer",
                    "sessionId": "orbis-bot:reviewer",
                    "homeDir": "/tmp/bots/reviewer",
                ],
            ],
        ])
        #expect(snap != nil)

        let defaultRt = RuntimeSummary(
            runtimeId: "orbis-bot",
            name: "pi",
            cwd: "/tmp/bot",
            status: "idle",
            sessionId: "orbis-bot",
            agentKind: "pi",
            botRole: "foreman"
        )
        let defaultId = resolveBotChatIdentity(runtimeId: "orbis-bot", runtime: defaultRt, snapshot: snap)
        #expect(defaultId == OrbisBotChatIdentity(name: "小柴总管", avatarId: "rocket"))

        let reviewerRt = RuntimeSummary(
            runtimeId: "orbis-bot:reviewer",
            name: "pi",
            cwd: "/tmp/bots/reviewer",
            status: "idle",
            sessionId: "orbis-bot:reviewer",
            agentKind: "pi",
            botRole: "foreman"
        )
        let reviewerId = resolveBotChatIdentity(runtimeId: "orbis-bot:reviewer", runtime: reviewerRt, snapshot: snap)
        #expect(reviewerId == OrbisBotChatIdentity(name: "猫头鹰审校", avatarId: "pixel"))

        let userPi = RuntimeSummary(
            runtimeId: "pi-user-1",
            name: "pi",
            cwd: "/Users/dev/app",
            status: "idle",
            sessionId: "sess-user-pi",
            agentKind: "pi",
            botRole: "user"
        )
        #expect(resolveBotChatIdentity(runtimeId: "pi-user-1", runtime: userPi, snapshot: snap) == nil)
    }

    @Test("selectHostBot projects optimistic snapshot and runtime synchronously without cold-shell flash or stale snapback")
    @MainActor
    func optimisticBotSwitchStaysMountedAndIgnoresStaleSnapshots() async {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.bot.v2"],
            "deviceFeatures": ["host.bot.v2"],
            "dshDesktop": NSNull(),
        ])

        await transport.emit([
            "type": "host.bot.snapshot",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "init-default",
            "snapshot": [
                "revision": 2,
                "enabled": true,
                "botId": "default",
                "name": "主总管",
                "avatarId": "mochi",
                "homeDir": "/tmp/bot",
                "runtimeId": "orbis-bot",
                "sessionId": "orbis-bot",
                "status": "idle",
                "soul": "",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
                "bots": [
                    [
                        "id": "default",
                        "name": "主总管",
                        "avatarId": "mochi",
                        "enabled": true,
                        "status": "idle",
                        "runtimeId": "orbis-bot",
                        "sessionId": "orbis-bot",
                        "homeDir": "/tmp/bot",
                        "runningCount": 0,
                        "needsYouCount": 0,
                        "isDefault": true,
                    ],
                    [
                        "id": "reviewer",
                        "name": "审校专员",
                        "avatarId": "pixel",
                        "enabled": true,
                        "status": "running",
                        "runtimeId": "orbis-bot:reviewer",
                        "sessionId": "orbis-bot:reviewer",
                        "homeDir": "/tmp/bots/reviewer",
                        "runningCount": 1,
                        "needsYouCount": 0,
                        "isDefault": false,
                    ],
                ],
            ],
        ])
        store.selectRuntime("orbis-bot")
        #expect(store.selectedRuntimeId == "orbis-bot")

        // Tap 'reviewer' -> synchronous 0ms switch before network response arrives!
        store.selectHostBot("reviewer")
        #expect(store.botSnapshot?.botId == "reviewer")
        #expect(store.botSnapshot?.name == "审校专员")
        #expect(store.botSnapshot?.avatarId == "pixel")
        #expect(store.selectedRuntimeId == "orbis-bot:reviewer")
        #expect(store.activeConnection.runtimes.contains(where: { $0.runtimeId == "orbis-bot:reviewer" }))

        // Late out-of-order snapshot for 'default' arrives with requestId -> cached, does NOT hijack active 'reviewer'!
        await transport.emit([
            "type": "host.bot.snapshot",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "late-default",
            "snapshot": [
                "revision": 3,
                "enabled": true,
                "botId": "default",
                "name": "主总管",
                "avatarId": "mochi",
                "homeDir": "/tmp/bot",
                "runtimeId": "orbis-bot",
                "sessionId": "orbis-bot",
                "status": "idle",
                "soul": "",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
                "bots": [
                    [
                        "id": "default",
                        "name": "主总管",
                        "avatarId": "mochi",
                        "enabled": true,
                        "status": "idle",
                        "runtimeId": "orbis-bot",
                        "sessionId": "orbis-bot",
                        "homeDir": "/tmp/bot",
                        "runningCount": 0,
                        "needsYouCount": 0,
                        "isDefault": true,
                    ],
                    [
                        "id": "reviewer",
                        "name": "审校专员",
                        "avatarId": "pixel",
                        "enabled": true,
                        "status": "running",
                        "runtimeId": "orbis-bot:reviewer",
                        "sessionId": "orbis-bot:reviewer",
                        "homeDir": "/tmp/bots/reviewer",
                        "runningCount": 1,
                        "needsYouCount": 0,
                        "isDefault": false,
                    ],
                ],
            ],
        ])
        #expect(store.botSnapshot?.botId == "reviewer")
        #expect(store.selectedRuntimeId == "orbis-bot:reviewer")
        #expect(store.chatScreens.actions.runtime?.runtimeId == "orbis-bot:reviewer")

        // Synchronous ChatScreenModel projection on selectHostBot (0-frame lag, never drops to coldShell):
        store.selectHostBot("default")
        #expect(store.selectedRuntimeId == "orbis-bot")
        #expect(store.chatScreens.actions.runtime?.runtimeId == "orbis-bot")

        store.selectHostBot("reviewer")
        #expect(store.selectedRuntimeId == "orbis-bot:reviewer")
        #expect(store.chatScreens.actions.runtime?.runtimeId == "orbis-bot:reviewer")

        // Even if a warming secondary bot snapshot arrives with nil runtimeId while enabled == true,
        // selectedRuntimeId and effectiveBotRuntime stay locked to "orbis-bot:reviewer".
        await transport.emit([
            "type": "host.bot.snapshot",
            "protocolVersion": orbisProtocolVersion,
            "requestId": "warming-reviewer",
            "snapshot": [
                "revision": 4,
                "enabled": true,
                "botId": "reviewer",
                "name": "审校专员",
                "avatarId": "pixel",
                "homeDir": "/tmp/bots/reviewer",
                "status": "idle",
                "soul": "",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
            ],
        ])
        #expect(store.selectedRuntimeId == "orbis-bot:reviewer")
        #expect(resolveEffectiveBotRuntime(runtimes: store.runtimes, snapshot: store.botSnapshot)?.runtimeId == "orbis-bot:reviewer")

        // Populate messages in both Bots (including background message arrival while viewing the other Bot)
        // and verify Frame-0 synchronous switch NEVER flashes empty chatTranscript.rows!
        await transport.emit([
            "type": "runtime.event",
            "runtimeId": "orbis-bot:reviewer",
            "sequence": 1,
            "event": [
                "type": "message.finished",
                "message": [
                    "messageId": "msg-rev-1",
                    "role": "assistant",
                    "timestamp": 1000,
                    "content": [["type": "text", "text": "审校结果已生成"]],
                ],
            ],
        ], channel: "msg")
        await transport.emit([
            "type": "runtime.event",
            "runtimeId": "orbis-bot",
            "sequence": 1,
            "event": [
                "type": "message.finished",
                "message": [
                    "messageId": "msg-def-1",
                    "role": "assistant",
                    "timestamp": 2000,
                    "content": [["type": "text", "text": "主总管汇报完毕"]],
                ],
            ],
        ], channel: "msg")
        #expect(!store.chatTranscript.rows.isEmpty)

        // Switch synchronously without awaiting any async actor hop: rows must be non-empty on Frame 0!
        store.selectHostBot("default")
        #expect(store.selectedRuntimeId == "orbis-bot")
        #expect(!store.chatTranscript.rows.isEmpty)
        #expect(!store.chatScreens.transcript.transcript.rows.isEmpty)

        store.selectHostBot("reviewer")
        #expect(store.selectedRuntimeId == "orbis-bot:reviewer")
        #expect(!store.chatTranscript.rows.isEmpty)
        #expect(!store.chatScreens.transcript.transcript.rows.isEmpty)
    }

    @Test("ADR-0110 formation prefixes, orthogonal graph parsing, pick_one candidates, and control agentKind")
    func adr0110FormationPrefixesAndOrthogonalGraphParsing() {
        #expect(applyBotFormationPrefix(.auto, rawInput: "重构网络层") == "重构网络层")
        #expect(applyBotFormationPrefix(.review, rawInput: "重构网络层") == "[协作：写+审] 重构网络层")
        #expect(applyBotFormationPrefix(.compare, rawInput: "重构网络层") == "[协作：双模型比稿] 重构网络层")
        #expect(applyBotFormationPrefix(.decompose, rawInput: "重构网络层") == "[协作：拆解并行] 重构网络层")
        #expect(applyBotFormationPrefix(.review, rawInput: "/status") == "/status")
        #expect(applyBotFormationPrefix(.review, rawInput: "[协作：双模型比稿] 重构网络层") == "[协作：双模型比稿] 重构网络层")

        let swapMsg = buildHostBotControlMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "ctrl-swap-1",
            action: "set_collab_node_agent",
            groupId: "g-1",
            nodeId: "impl",
            agentKind: "claude"
        )
        #expect(swapMsg["action"] as? String == "set_collab_node_agent")
        #expect(swapMsg["agentKind"] as? String == "claude")

        let snap = parseHostBotSnapshot([
            "revision": 9,
            "enabled": true,
            "name": "总管",
            "homeDir": "/tmp/bot",
            "status": "needs_you",
            "items": [[
                "id": "item-standalone",
                "title": "独立任务",
                "repoPath": "/repo",
                "cwd": "/wt/1",
                "agentKind": "codex",
                "status": "completed",
                "createdAt": 1,
                "updatedAt": 2,
            ]],
            "collabGroups": [[
                "groupId": "g-graph-1",
                "title": "混合自由拓扑",
                "mode": "graph",
                "status": "needs_you",
                "repoPath": "/repo",
                "maxRounds": 3,
                "currentRound": 2,
                "nodes": [
                    [
                        "nodeId": "c1", "title": "候选 A", "role": "contestant", "agentKind": "codex",
                        "status": "completed", "layer": 0, "dependsOn": [], "joinMode": "all",
                    ],
                    [
                        "nodeId": "c2", "title": "候选 B", "role": "contestant", "agentKind": "claude",
                        "status": "completed", "layer": 0, "dependsOn": [], "joinMode": "all",
                    ],
                    [
                        "nodeId": "gate", "title": "集成定标", "role": "integrator", "agentKind": "claude",
                        "status": "queued", "layer": 1, "dependsOn": ["c1", "c2"], "joinMode": "pick_one",
                    ],
                    [
                        "nodeId": "rev", "title": "安全审查", "role": "reviewer", "agentKind": "pi",
                        "status": "needs_you", "layer": 2, "dependsOn": ["gate"], "joinMode": "all",
                        "workspaceFrom": "gate", "readOnly": true,
                        "reworkTarget": ["nodeId": "gate", "maxRounds": 2],
                    ],
                ],
                "edges": [],
                "sharedArtifacts": [],
            ]],
        ])
        let group = snap?.collabGroups.first
        #expect(group?.mode == "graph")
        #expect(snap?.items.first?.pipelineGroupId == nil)
        let revNode = group?.nodes.first { $0.nodeId == "rev" }
        #expect(revNode?.workspaceFrom == "gate")
        #expect(revNode?.readOnly == true)
        #expect(revNode?.reworkTargetNodeId == "gate")
        #expect(revNode?.reworkMaxRounds == 2)
        if let group {
            let winners = pendingWinnerCandidates(group)
            #expect(winners.map(\.nodeId) == ["c1", "c2"])
            #expect(pendingEscalatedReviewer(group)?.nodeId == "rev")
        }
    }

    @Test("ADR-0111 projectDirs, knownDirectories, scope summary, and optimistic project scope switch")
    func adr0111ProjectDirsAndScopeFormatting() {
        #expect(formatBotProjectScope([]) == nil)
        #expect(formatBotProjectScope(["/Users/dev/orbis"]) == "orbis")
        #expect(formatBotProjectScope(["/Users/dev/api-server/", "/Users/dev/web-app"]) == "api-server · web-app")
        #expect(formatBotProjectScope(["/a/one", "/a/two", "/a/three"])?.contains("3") == true)

        let createMsg = buildHostBotCreateMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cr-1",
            name: "电商后台",
            avatarId: "rocket",
            projectDirs: [" /Users/dev/api-server ", "/Users/dev/web-app", "  "]
        )
        #expect(createMsg["type"] as? String == "host.bot.create")
        #expect(createMsg["name"] as? String == "电商后台")
        #expect(createMsg["projectDirs"] as? [String] == ["/Users/dev/api-server", "/Users/dev/web-app"])
        #expect(createMsg["templateId"] == nil)

        let cfgClearMsg = buildHostBotConfigureMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cfg-dirs-1",
            expectedRevision: 4,
            projectDirs: []
        )
        #expect(cfgClearMsg["projectDirs"] as? [String] == [])

        let snap = parseHostBotSnapshot([
            "revision": 5,
            "enabled": true,
            "botId": "default",
            "name": "Orbis Bot",
            "homeDir": "/tmp/bot",
            "status": "idle",
            "items": [],
            "projectDirs": [],
            "knownDirectories": ["/Users/dev/api-server", "/Users/dev/web-app", "/Users/dev/other-repo"],
            "bots": [
                [
                    "id": "default",
                    "name": "Orbis Bot",
                    "specialty": "全部工作区",
                    "enabled": true,
                    "status": "idle",
                    "runtimeId": "orbis-bot",
                    "isDefault": true,
                    "projectDirs": [],
                ],
                [
                    "id": "proj-shop",
                    "name": "电商后台",
                    "specialty": "api-server · web-app",
                    "enabled": true,
                    "status": "idle",
                    "runtimeId": "orbis-bot:proj-shop",
                    "isDefault": false,
                    "projectDirs": ["/Users/dev/api-server", "/Users/dev/web-app"],
                ],
            ],
        ])
        #expect(snap?.knownDirectories == ["/Users/dev/api-server", "/Users/dev/web-app", "/Users/dev/other-repo"])
        #expect(snap?.bots.count == 2)
        #expect(snap?.bots.last?.projectDirs == ["/Users/dev/api-server", "/Users/dev/web-app"])

        let projected = projectOptimisticBotSnapshot(current: snap, cachedById: [:], targetBotId: "proj-shop")
        #expect(projected?.botId == "proj-shop")
        #expect(projected?.projectDirs == ["/Users/dev/api-server", "/Users/dev/web-app"])
        #expect(projected?.knownDirectories.count == 3)

        var staleDefault = snap!
        staleDefault.projectDirs = ["/Users/dev/stale-dir"]
        let switchedBackToUnrestricted = projectOptimisticBotSnapshot(
            current: projected,
            cachedById: ["default": staleDefault],
            targetBotId: "default"
        )
        #expect(switchedBackToUnrestricted?.botId == "default")
        #expect(switchedBackToUnrestricted?.projectDirs == [])
    }
}

extension HostBotTests {
    @Test("Workspace requires a live Bot and absolute Host folder; duplicates and limits are not additions")
    func workspaceBotFolderTarget() throws {
        var raw = Self.makeSnapshotRaw(runtimeId: "orbis-bot")
        raw["botId"] = "default"
        func target(_ path: String, _ runtime: String = "orbis-bot") -> BotFolderTarget? {
            BotFolderTarget(hostId: "host-1", runtimeId: runtime, snapshot: parseHostBotSnapshot(raw), currentPath: path)
        }
        #expect(target("/app") == nil) // old Host without projectDirs
        raw["projectDirs"] = [String]()
        raw["botId"] = " "
        #expect(target("/app") == nil)
        raw["botId"] = "default"
        let initial = try #require(target("/app"))
        #expect(BotFolderSave(target: initial, path: "/app").confirmation.contains(L10n.tr("当前负责全部工作区。添加后，负责范围将缩小为仅此目录。")))
        for bad in ["", ":drives:", "relative", "C:relative", "/a/../b", "/a ", "/a\0b"] { #expect(target(bad) == nil) }
        #expect(target("/app", "pi-session") == nil)
        #expect(target("/app", "orbis-bot:other") == nil)
        raw["projectDirs"] = ["/src", #"C:\Dev\Api\"#, #"\\share\team\app"#]
        let active = try #require(target("/app"))
        #expect(active.disabledReason("/src/") != nil)
        #expect(active.disabledReason("/SRC") == nil)
        #expect(active.disabledReason("c:/dev/api") != nil)
        #expect(active.disabledReason(#"\\SHARE\team\App"#) != nil)
        raw["projectDirs"] = (0..<16).map { "/dir-\($0)" }
        #expect(target("/app")?.disabledReason("/app") != nil)
        raw["enabled"] = false
        #expect(target("/app") == nil)
    }

    @Test("Folder-only configure revalidates the selection, handles conflict and never switches back on late response")
    @MainActor
    func workspaceBotFolderReceipts() async throws {
        let (store, transport, rawSnapshot) = await workspaceFixture()
        let host = store.activeConnection
        var raw = rawSnapshot
        let runtime = "orbis-bot:dev"
        #expect(host.botFolderTarget(runtimeId: runtime) == nil)
        host.listSharedWorkspace(path: "/projects")
        #expect(host.botFolderTarget(runtimeId: runtime) == nil)
        let req = try #require(transport.sent.last { $0["type"] as? String == "host.shared_workspace.list" })
        await transport.emit(["type": "host.shared_workspace.list.result", "requestId": req["requestId"]!, "ok": true,
                              "path": "/projects", "entries": [["path": "/projects/shared", "name": "shared", "kind": "directory"],
                                                               ["path": "/projects/file", "name": "file", "kind": "file"]]])
        let target = try #require(host.botFolderTarget(runtimeId: runtime))
        #expect(!host.addBotFolder(BotFolderSave(target: target, path: "/projects/file")))
        #expect(!host.addBotFolder(BotFolderSave(target: target, path: "/injected")))
        transport.sendSucceeds = false
        #expect(host.addBotFolder(BotFolderSave(target: target, path: "/projects/shared")))
        #expect(host.botFolderSave?.feedback == L10n.tr("负责目录保存失败，请重试"))
        #expect(host.botSnapshot?.projectDirs == ["/api", "/web"])
        transport.sendSucceeds = true
        let save = BotFolderSave(target: target, path: "/projects/shared")
        #expect(host.addBotFolder(save))
        #expect(!host.addBotFolder(save))
        let outgoing = try #require(transport.sent.last)
        #expect(Set(outgoing.keys) == ["type", "botId", "projectDirs", "expectedRevision", "requestId", "protocolVersion"])
        #expect(outgoing["botId"] as? String == "dev")
        #expect(outgoing["expectedRevision"] as? Int == 3)
        #expect(outgoing["projectDirs"] as? [String] == ["/api", "/web", "/projects/shared"])
        #expect(host.botSnapshot?.projectDirs == ["/api", "/web"])
        raw["revision"] = 4
        raw["projectDirs"] = ["/api", "/web", "/extra"]
        await transport.emit(["type": "host.bot.result", "requestId": save.id, "status": "conflict", "message": "changed", "snapshot": raw])
        #expect(host.botFolderSave?.feedback == "changed")
        #expect(host.botSnapshot?.projectDirs.last == "/extra")
        #expect(!host.addBotFolder(save))
        let retry = BotFolderSave(target: try #require(host.botFolderTarget(runtimeId: runtime)), path: "/projects/shared")
        #expect(host.addBotFolder(retry))
        raw["revision"] = 5
        raw["projectDirs"] = retry.dirs
        await transport.emit(["type": "host.bot.result", "requestId": retry.id, "status": "applied", "snapshot": raw])
        #expect(host.botFolderSave?.feedback == L10n.tr("已添加到此 Bot 的负责目录"))
        #expect(host.botSnapshot?.projectDirs == retry.dirs)
        #expect(host.sharedWorkspaceCurrentPath == "/projects")
        let addParent = BotFolderSave(target: try #require(host.botFolderTarget(runtimeId: runtime)), path: "/projects")
        #expect(host.addBotFolder(addParent))
        await transport.emit(["type": "protocol.error", "requestId": addParent.id, "code": "agent_feature_required", "message": "denied"])
        #expect(host.botFolderSave?.feedback == "denied")
        let timedOut = BotFolderSave(target: addParent.target, path: addParent.path)
        let normalTimeout = host.botControlTimeoutNanoseconds
        host.botControlTimeoutNanoseconds = 5_000_000
        #expect(host.addBotFolder(timedOut))
        host.botControlTimeoutNanoseconds = normalTimeout
        for _ in 0..<50 where host.botFolderSave?.pending == true {
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(host.botFolderSave?.feedback == L10n.tr("未收到保存确认，请刷新后核对负责目录"))
        #expect(transport.sent.last?["type"] as? String == "host.bot.read")
        #expect(host.botSnapshot?.projectDirs == retry.dirs)
        await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
        let stale = BotFolderSave(target: addParent.target, path: addParent.path)
        #expect(host.addBotFolder(stale))
        var old = raw
        old["projectDirs"] = stale.dirs
        await transport.emit(["type": "host.bot.result", "requestId": stale.id, "status": "applied", "snapshot": old])
        #expect(host.botSnapshot?.projectDirs == retry.dirs)
        #expect(host.botFolderSave?.feedback != L10n.tr("已添加到此 Bot 的负责目录"))
        let late = BotFolderSave(target: addParent.target, path: addParent.path)
        #expect(host.addBotFolder(late))
        host.selectHostBot("default")
        var other = Self.makeSnapshotRaw(runtimeId: "orbis-bot")
        other["botId"] = "default"
        other["projectDirs"] = [String]()
        await transport.emit(["type": "host.bot.snapshot", "snapshot": other])
        raw["revision"] = 6
        raw["projectDirs"] = late.dirs
        await transport.emit(["type": "host.bot.result", "requestId": late.id, "status": "applied", "snapshot": raw])
        #expect(host.selectedBotId == "default")
        #expect(host.botSnapshot?.projectDirs == [])
        #expect(!host.addBotFolder(late))
    }

    @MainActor
    private func workspaceFixture() async -> (OrbisStore, Transport, [String: Any]) {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion,
                              "modelEpoch": "epoch-1", "runtimes": [], "dshDesktop": NSNull(),
                              "hostFeatures": ["device.features", hostBotFeature, hostSharedWorkspaceFeature],
                              "deviceFeatures": [hostBotFeature, hostSharedWorkspaceFeature]])
        var raw = Self.makeSnapshotRaw(runtimeId: "orbis-bot:dev")
        raw["botId"] = "dev"
        raw["projectDirs"] = ["/api", "/web"]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
        return (store, transport, raw)
    }

    @Test("Workspace listings accept a pending ID exactly once, never after replacement or timeout")
    @MainActor
    func workspaceListOrdering() async throws {
        let (store, transport, _) = await workspaceFixture()
        let host = store.activeConnection
        let runtime = "orbis-bot:dev"
        func list(_ path: String) throws -> String {
            host.listSharedWorkspace(path: path)
            return try #require(transport.sent.last?["requestId"] as? String)
        }
        func reply(_ id: String?, _ path: String, ok: Bool = true) async {
            var message: [String: Any] = ["type": "host.shared_workspace.list.result", "ok": ok,
                                          "path": path, "entries": []]
            if let id { message["requestId"] = id }
            await transport.emit(message)
        }
        let a = try list("/A")
        let b = try list("/B")
        await reply(a, "/A")
        await reply(nil, "/no-id")
        #expect(host.sharedWorkspaceLoading)
        #expect(host.botFolderTarget(runtimeId: runtime) == nil)
        await reply(b, "/B")
        let target = try #require(host.botFolderTarget(runtimeId: runtime))
        #expect(target.currentPath == "/B")
        await reply(a, "/A")
        await reply(b, "/duplicate", ok: false)
        #expect(host.sharedWorkspaceCurrentPath == "/B")
        #expect(host.botFolderTarget(runtimeId: runtime) == target)
        host.sharedWorkspaceListTimeout = .milliseconds(5)
        let c = try list("/C")
        for _ in 0..<50 where host.sharedWorkspaceLoading { try await Task.sleep(for: .milliseconds(20)) }
        #expect(!host.sharedWorkspaceLoading)
        await reply(c, "/late")
        #expect(host.sharedWorkspaceCurrentPath == "/C")
        #expect(host.botFolderTarget(runtimeId: runtime) == nil)
    }

    @Test("A new connection accepts the Host's restored lower revision, but not a stale live read")
    @MainActor
    func workspaceRestoredRevision() async throws {
        let (store, transport, _) = await workspaceFixture()
        let host = store.activeConnection
        var raw = Self.makeSnapshotRaw(runtimeId: "orbis-bot")
        raw["botId"] = "default"
        raw["projectDirs"] = ["/original"]
        raw["revision"] = 9
        host.selectHostBot("default")
        await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
        #expect(host.botSnapshot?.revision == 9)
        raw["revision"] = 2
        raw["projectDirs"] = ["/restored"]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
        #expect(host.botSnapshot?.revision == 9)
        transport.state?(.offline, nil)
        transport.state?(.connecting, nil)
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion,
                              "modelEpoch": "epoch-2", "runtimes": [], "dshDesktop": NSNull(),
                              "hostFeatures": ["device.features", hostBotFeature, hostSharedWorkspaceFeature],
                              "deviceFeatures": [hostBotFeature, hostSharedWorkspaceFeature]])
        await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
        #expect(host.botSnapshot?.revision == 2)
        #expect(host.botSnapshot?.projectDirs == ["/restored"])
    }

    @Test("Forward UNC needs Windows host evidence; Unix double slash remains case sensitive")
    func workspaceForwardUNCReceipt() throws {
        var raw = Self.makeSnapshotRaw(runtimeId: "orbis-bot")
        raw["botId"] = "default"
        raw["projectDirs"] = ["//Server/Share", "//Server/Other/Team"]
        func target(_ path: String) -> BotFolderTarget? {
            BotFolderTarget(hostId: "host-1", runtimeId: "orbis-bot", snapshot: parseHostBotSnapshot(raw), currentPath: path)
        }
        raw["homeDir"] = #"C:\Users\bot"#
        let windows = try #require(target("//Server/New"))
        let save = BotFolderSave(target: windows, path: windows.currentPath)
        #expect(windows.disabledReason(#"\\SERVER\share\"#) != nil)
        #expect(save.matchesScope([#"\\server\share\"#, #"\\Server\Other\Team"#, #"\\Server\New\"#]))
        #expect(!save.matchesScope(["/Server/Share", "//Server/Other/Team", "//Server/New"]))
        #expect(target("//server") == nil)
        raw["homeDir"] = "/home/bot"
        let unix = try #require(target("//Server/New"))
        let unixSave = BotFolderSave(target: unix, path: unix.currentPath)
        #expect(unix.disabledReason("/server/share") == nil)
        #expect(unixSave.matchesScope(["/Server/Share", "/Server/Other/Team", "/Server/New"]))
        #expect(!unixSave.matchesScope([#"\\Server\Share"#, "/Server/Other/Team", "/Server/New"]))
    }

    @Test("A Windows Host can normalize a stored slash path and a UNC root on save")
    @MainActor
    func workspaceNormalizedWindowsReceipt() async throws {
        let (store, transport, snapshot) = await workspaceFixture()
        let host = store.activeConnection
        var raw = snapshot
        raw["projectDirs"] = ["C:/Team/api", "//server/legacy"]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": raw])
        let path = #"\\server\share"#
        host.listSharedWorkspace(path: path)
        let id = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit(["type": "host.shared_workspace.list.result", "requestId": id, "ok": true, "path": path, "entries": []])
        let target = try #require(host.botFolderTarget(runtimeId: "orbis-bot:dev"))
        let save = BotFolderSave(target: target, path: path)
        #expect(host.addBotFolder(save))
        raw["revision"] = target.revision + 1
        raw["projectDirs"] = [#"C:\Team\api"#, #"\\server\legacy\"#, #"\\server\share\"#]
        await transport.emit(["type": "host.bot.result", "requestId": save.id, "status": "applied", "snapshot": raw])
        #expect(host.botFolderSave?.feedback == L10n.tr("已添加到此 Bot 的负责目录"))
        #expect(host.botSnapshot?.projectDirs == raw["projectDirs"] as? [String])
    }

    @Test("Parses memoryTopics, serializes topic edits/deletions, and surfaces conflict results")
    @MainActor
    func memoryTopicsAndConflictResultHandling() async throws {
        let snap = parseHostBotSnapshot([
            "revision": 7,
            "enabled": true,
            "name": "Orbis Bot",
            "homeDir": "/tmp/bot",
            "status": "idle",
            "soul": "Keep it brief",
            "memory": "- 2026-12-13 Rule: use worktree\n",
            "memoryTopics": [
                ["topic": "orbis", "content": "- 2026-12-13 Fact: main branch\n"],
            ],
            "items": [],
        ])
        #expect(snap?.memoryTopics == [HostBotMemoryTopicUi(topic: "orbis", content: "- 2026-12-13 Fact: main branch\n")])

        let msg = buildHostBotConfigureMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "cfg-topics",
            expectedRevision: 7,
            memory: "- updated\n",
            memoryTopics: [
                HostBotMemoryTopicPatch(topic: "orbis", content: "- edited\n"),
                HostBotMemoryTopicPatch(topic: "old", content: nil),
            ]
        )
        let topics = try #require(msg["memoryTopics"] as? [[String: Any]])
        #expect(topics.count == 2)
        #expect(topics[0]["topic"] as? String == "orbis")
        #expect(topics[0]["content"] as? String == "- edited\n")
        #expect(topics[1]["topic"] as? String == "old")
        #expect(topics[1]["content"] is NSNull)

        let (store, transport, snapshot) = await workspaceFixture()
        let host = store.activeConnection
        let seqBefore = host.botResultSequence
        await transport.emit([
            "type": "host.bot.result",
            "requestId": "host-bot-cfg:1",
            "status": "conflict",
            "message": "Bot 配置已在其他端更新",
            "snapshot": snapshot,
        ])
        #expect(host.botResultSequence == seqBefore + 1)
        #expect(host.botLastResultStatus == "conflict")
        #expect(host.botError == "Bot 配置已在其他端更新")
    }
}

extension HostBotTests {
    @Test("M10: 40% arms, 4% relative hysteresis; a release cannot arm a fling")
    func workbenchSwipeThreshold() {
        func drag(_ left: CGFloat) -> CardCloseSwipe { CardCloseSwipe(width: 250, horizontal: -left) }
        #expect(CardCloseSwipe.starts(horizontal: -12, vertical: 6))
        #expect(!CardCloseSwipe.starts(horizontal: 12, vertical: 6))
        #expect(!CardCloseSwipe.starts(horizontal: -5, vertical: -12))
        #expect(!drag(99).armed(previously: false))
        #expect(drag(100).armed(previously: false))
        #expect(drag(96).commits(wasArmed: true))
        #expect(!drag(95).commits(wasArmed: true))
        #expect(!drag(110).commits(wasArmed: false))
        #expect(drag(150).offset == -120 && drag(150).progress == 1)
        #expect(drag(50).progress == 0.5 && drag(-30).offset == 0)
    }

    private func closeSnapshot(_ raw: [String: Any]) -> [String: Any] {
        var snapshot = raw
        let row: [String: Any] = ["title": "test", "cwd": "/test", "agentKind": "pi", "repoPath": "/test"]
        snapshot["items"] = [
            ["id": "a", "status": "completed"], ["id": "b", "status": "failed"],
            ["id": "c", "status": "running", "runtimeId": "r", "sessionId": "s"],
            ["id": "d", "status": "needs_you"],
            ["id": "w", "status": "needs_you", "origin": "watched", "runtimeId": "rw", "sessionId": "sw"],
        ].map { row.merging($0) { _, new in new } }
        snapshot["settledRecords"] = [["id": "a", "title": "an older record"]]
        return snapshot
    }

    @Test("A mixed batch binds both session IDs, confirms once and reconciles partial failure by namespace")
    @MainActor func workbenchMixedClose() async throws {
        let (store, transport, raw) = await workspaceFixture()
        var snapshot = closeSnapshot(raw)
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let targets = try #require(store.botSnapshot?.workbenchCloseTargets)
        let plan = WorkbenchClosePlan(hostId: try #require(store.selectedHostId), botId: "dev", targets: targets)
        #expect(plan.needsConfirmation)
        let before = transport.sent.count
        #expect(!store.closeWorkbenchCards(plan))
        #expect(transport.sent.count == before)
        #expect(store.closeWorkbenchCards(plan, confirmed: true))
        #expect(transport.sent.count == before + 1)
        #expect(store.closingWorkbenchCards == targets)
        #expect(store.botSnapshot?.items.count == 5) // Do not remove approval data optimistically.
        let sent = try #require(transport.sent.last)
        #expect(sent["type"] as? String == "host.bot.control")
        #expect(sent["action"] as? String == "close_workbench_cards")
        #expect(sent["protocolVersion"] as? Int == orbisProtocolVersion)
        #expect(sent["botId"] as? String == "dev")
        let payload = try #require(sent["targets"] as? [[String: String]])
        #expect(payload.count == 6)
        #expect(payload.contains(["itemId": "a", "kind": "dismiss"]))
        #expect(payload.contains(["itemId": "b", "kind": "dismiss"]))
        #expect(payload.contains(["itemId": "w", "kind": "unwatch", "runtimeId": "rw", "sessionId": "sw"]))
        #expect(payload.contains(["itemId": "c", "kind": "stop", "runtimeId": "r", "sessionId": "s"]))
        #expect(payload.contains(["itemId": "d", "kind": "stop"]))
        #expect(payload.contains(["itemId": "a", "kind": "settled"]))
        snapshot["items"] = [[String: Any]]()
        await transport.emit(["type": "host.bot.result", "requestId": sent["requestId"]!, "status": "applied", "snapshot": snapshot])
        #expect(store.closingWorkbenchCards.isEmpty)
        #expect(store.botSnapshot?.items.isEmpty == true)
        #expect(store.botSnapshot?.settledRecords.first?.id == "a")
        #expect(store.activeConnection.feedback.toast?.text == L10n.tr("关闭未完成，请重试"))
    }

    @Test("A legacy worker is closable only while standalone; a returning group invalidates the whole selection")
    @MainActor func workbenchLegacyGroupMembership() async throws {
        let (store, transport, raw) = await workspaceFixture()
        var snapshot = closeSnapshot(raw)
        let legacy: [String: Any] = ["id": "legacy", "title": "Old worker", "agentKind": "pi", "repoPath": "/test",
                                     "cwd": "/test", "status": "running", "pipelineGroupId": "old-group",
                                     "runtimeId": "worker", "sessionId": "original"]
        snapshot["items"] = [legacy]
        snapshot["collabGroups"] = []
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let standalone = try #require(store.botSnapshot)
        let item = try #require(standalone.workbench.items.first)
        let target = WorkbenchCloseTarget(item)
        #expect(standalone.workbenchCloseTargets.contains(target))
        let host = try #require(store.selectedHostId)
        let single = WorkbenchClosePlan(hostId: host, botId: "dev", targets: [target])
        let batch = WorkbenchClosePlan(hostId: host, botId: "dev", targets: standalone.workbenchCloseTargets)
        #expect(batch.targets.count == 2 && batch.needsConfirmation) // worker plus one settled record
        #expect(!store.closeWorkbenchCards(single))

        // The same worker is now under a group, even if the group is collapsed.
        snapshot["revision"] = 4
        snapshot["collabGroups"] = [["groupId": "old-group", "title": "Old group", "mode": "graph",
                                      "status": "running", "nodes": []]]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let grouped = try #require(store.botSnapshot)
        #expect(grouped.workbench.groups.first?.members == [item])
        #expect(!grouped.workbenchCloseTargets.contains(target))
        let before = transport.sent.count
        #expect(!store.closeWorkbenchCards(single, confirmed: true))
        #expect(!store.closeWorkbenchCards(batch, confirmed: true))
        #expect(transport.sent.count == before && store.closingWorkbenchCards.isEmpty)

        snapshot["revision"] = 5
        snapshot["collabGroups"] = []
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        #expect(store.closeWorkbenchCards(batch, confirmed: true))
        #expect(store.closingWorkbenchCards == batch.targets)
    }

    @Test("Projected dispatch topology groups (including Gemini MCP and queued nodes) are closable individually and as a whole")
    @MainActor func workbenchDispatchGroupClose() async throws {
        let (store, transport, raw) = await workspaceFixture()
        var snapshot = closeSnapshot(raw)
        let impl: [String: Any] = ["id": "impl", "title": "Impl", "agentKind": "codex", "repoPath": "/test",
                                   "cwd": "/test", "status": "running", "orchestrator": "gemini_mcp",
                                   "runtimeId": "rt-impl", "sessionId": "s-impl"]
        let rev: [String: Any] = ["id": "rev", "title": "Review", "agentKind": "claude", "repoPath": "/test",
                                  "cwd": "/test", "status": "running", "orchestrator": "gemini_mcp"]
        let implNode: [String: Any] = ["nodeId": "dispatch:impl", "itemId": "impl", "title": "Impl",
                                       "role": "implementer", "agentKind": "codex", "status": "running"]
        let revNode: [String: Any] = ["nodeId": "dispatch:rev", "itemId": "rev", "title": "Review",
                                      "role": "reviewer", "agentKind": "claude", "status": "queued",
                                      "dependsOn": ["dispatch:impl"]]
        snapshot["items"] = [impl, rev]
        snapshot["settledRecords"] = []
        snapshot["collabGroups"] = [["groupId": "dispatch:impl", "title": "Impl", "mode": "review_loop",
                                     "status": "running", "nodes": [implNode, revNode]]]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let snap = try #require(store.botSnapshot)
        let card = try #require(snap.workbench.groups.first)
        #expect(card.group.isDispatchGroup)
        #expect(card.members.count == 2)
        let queuedNode = try #require(card.group.nodes.first(where: { $0.nodeId == "dispatch:rev" }))
        #expect(queuedNode.originalItem(in: card.members) == nil)
        #expect(queuedNode.closeableItem(in: card.members)?.id == "rev")

        let groupTargets = card.closeTargets
        #expect(groupTargets.count == 2)
        #expect(snap.workbenchCloseTargets == groupTargets)
        let host = try #require(store.selectedHostId)
        let singleTarget = try #require(groupTargets.first(where: { $0.itemId == "rev" }))
        let singlePlan = WorkbenchClosePlan(hostId: host, botId: "dev", targets: [singleTarget])
        #expect(singlePlan.needsConfirmation)
        #expect(!store.closeWorkbenchCards(singlePlan))

        let groupPlan = WorkbenchClosePlan(hostId: host, botId: "dev", targets: groupTargets)
        let before = transport.sent.count
        #expect(store.closeWorkbenchCards(groupPlan, confirmed: true))
        #expect(transport.sent.count == before + 1)
        #expect(store.closingWorkbenchCards == groupTargets)
        let sent = try #require(transport.sent.last)
        #expect(sent["action"] as? String == "close_workbench_cards")
        let payload = try #require(sent["targets"] as? [[String: String]])
        #expect(payload.count == 2)
        #expect(payload.contains(["itemId": "impl", "kind": "stop", "runtimeId": "rt-impl", "sessionId": "s-impl"]))
        #expect(payload.contains(["itemId": "rev", "kind": "stop"]))

        snapshot["revision"] = 4
        snapshot["items"] = []
        snapshot["collabGroups"] = []
        await transport.emit(["type": "host.bot.result", "requestId": sent["requestId"]!, "status": "applied", "snapshot": snapshot])
        #expect(store.closingWorkbenchCards.isEmpty)
        #expect(store.botSnapshot?.workbench.groups.isEmpty == true)
    }

    @Test("Selections cannot turn into stops or transfer to a replacement runtime, computer or Bot")
    @MainActor func workbenchStalePlan() async throws {
        let (store, transport, raw) = await workspaceFixture()
        var snapshot = closeSnapshot(raw)
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let targets = try #require(store.botSnapshot?.workbenchCloseTargets)
        let host = try #require(store.selectedHostId)
        let before = transport.sent.count
        #expect(!store.closeWorkbenchCards(.init(hostId: "other", botId: "dev", targets: targets), confirmed: true))
        #expect(!store.closeWorkbenchCards(.init(hostId: host, botId: "other", targets: targets), confirmed: true))
        var items = try #require(snapshot["items"] as? [[String: Any]])
        items[0]["status"] = "running"
        items[2]["sessionId"] = "replacement"
        items[4]["runtimeId"] = "replacement"
        snapshot["items"] = items
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        for id in ["a", "c", "w"] {
            let stale = targets.filter { $0.itemId == id || $0.itemId == "b" }
            #expect(!store.closeWorkbenchCards(.init(hostId: host, botId: "dev", targets: stale), confirmed: true))
        }
        #expect(transport.sent.count == before)
        #expect(store.closingWorkbenchCards.isEmpty)
    }

    @Test("After a partial conflict, the newer broadcast decides retry feedback, not a delayed receipt", arguments: [false, true])
    @MainActor func workbenchCloseSnapshotOrdering(latestHasCard: Bool) async throws {
        let (store, transport, raw) = await workspaceFixture()
        var snapshot = closeSnapshot(raw)
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let targets = try #require(store.botSnapshot?.workbenchCloseTargets)
        let host = try #require(store.selectedHostId)
        let batch = WorkbenchClosePlan(hostId: host, botId: "dev", targets: targets.filter { $0.itemId == "a" })
        #expect(store.closeWorkbenchCards(batch))
        let id = try #require(transport.sent.last?["requestId"] as? String)
        snapshot["settledRecords"] = [[String: Any]]()
        snapshot["revision"] = 4
        await transport.emit(["type": "host.bot.result", "requestId": id, "status": "conflict", "snapshot": snapshot])
        #expect(store.botSnapshot?.settledRecords.isEmpty == true)
        #expect(store.botSnapshot?.items.first?.id == "a")
        #expect(store.activeConnection.feedback.toast?.text == L10n.tr("关闭未完成，请重试"))
        // An identical toast is deduplicated while visible. Isolate the retry's feedback.
        store.dismissFeedbackToast()
        #expect(store.activeConnection.feedback.toast == nil)
        let retry = WorkbenchClosePlan(hostId: host, botId: "dev", targets: batch.targets.filter { $0.kind == .dismiss })
        #expect(store.closeWorkbenchCards(retry))
        let second = try #require(transport.sent.last?["requestId"] as? String)
        var newer = snapshot
        newer["revision"] = 5
        // Make the two revisions disagree in both directions.
        if latestHasCard { snapshot["items"] = [[String: Any]]() }
        else { newer["items"] = [[String: Any]]() }
        await transport.emit(["type": "host.bot.snapshot", "snapshot": newer])
        await transport.emit(["type": "host.bot.result", "requestId": second, "status": "applied", "snapshot": snapshot])
        #expect(store.botSnapshot?.revision == 5)
        #expect(store.botSnapshot?.items.contains { $0.id == "a" } == latestHasCard)
        #expect(store.closingWorkbenchCards.isEmpty)
        #expect(store.activeConnection.feedback.toast?.text == (latestHasCard ? L10n.tr("关闭未完成，请重试") : nil))
    }

    @Test("Independent requests roll back on send failure, rejection and timeout without switching Bot on a late reply")
    @MainActor func workbenchCloseReceipts() async throws {
        let (store, transport, raw) = await workspaceFixture()
        let snapshot = closeSnapshot(raw)
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        let targets = try #require(store.botSnapshot?.workbenchCloseTargets)
        let host = try #require(store.selectedHostId)
        let archive = WorkbenchClosePlan(hostId: host, botId: "dev", targets: targets.filter { $0.kind == .settled })
        let watch = WorkbenchClosePlan(hostId: host, botId: "dev", targets: targets.filter { $0.kind == .unwatch })
        transport.sendSucceeds = false
        #expect(!store.closeWorkbenchCards(watch))
        #expect(store.closingWorkbenchCards.isEmpty)
        #expect(store.activeConnection.feedback.toast != nil)
        transport.sendSucceeds = true
        #expect(store.closeWorkbenchCards(archive))
        let id = try #require(transport.sent.last?["requestId"] as? String)
        #expect(store.closeWorkbenchCards(watch))
        let watchId = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit(["type": "protocol.error", "requestId": watchId, "code": "agent_feature_required"])
        #expect(store.closingWorkbenchCards == archive.targets)
        await transport.emit(["type": "host.bot.result", "requestId": id, "status": "error", "snapshot": snapshot])
        #expect(store.closingWorkbenchCards.isEmpty)
        #expect(store.botSnapshot?.workbenchCloseTargets == targets)
        store.activeConnection.botControlTimeoutNanoseconds = 5_000_000
        #expect(store.closeWorkbenchCards(watch))
        for _ in 0..<50 where !store.closingWorkbenchCards.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        #expect(store.closingWorkbenchCards.isEmpty)
        #expect(transport.sent.last?["type"] as? String == "host.bot.read")
        store.activeConnection.botControlTimeoutNanoseconds = 20_000_000_000
        #expect(store.closeWorkbenchCards(archive))
        let late = try #require(transport.sent.last?["requestId"] as? String)
        store.selectHostBot("other")
        var result = snapshot
        result["settledRecords"] = [[String: Any]]()
        await transport.emit(["type": "host.bot.result", "requestId": late, "status": "applied", "snapshot": result])
        #expect(store.activeConnection.selectedBotId == "other")
        store.selectHostBot("dev")
        #expect(store.botSnapshot?.settledRecords.isEmpty == true)
        #expect(store.botSnapshot?.items.count == 5)
    }
}

extension HostBotTests {
    @Test("Workspace references append to the current cold or live draft without changing existing text")
    func appendWorkspaceReference() {
        #expect(ComputerPathMention.appendingReference("/src", to: "") == "@/src ")
        #expect(ComputerPathMention.appendingReference("/my file.txt", to: "draft") == "draft @\"/my file.txt\" ")
        #expect(ComputerPathMention.appendingReference("/src", to: "draft\n") == "draft\n@/src ")
    }

    @Test("Cold prompt waits for the same open receipt; failure, timeout, or an edit preserves the input")
    @MainActor
    func botOpeningDraftRecovery() async throws {
        let (store, transport, snapshot) = await workspaceFixture()
        let host = store.activeConnection
        let key = try #require(host.botOpeningDraftKey)
        let text = "  待检查\n截图  "
        host.editBotOpeningDraft(text, key: key)
        transport.sendSucceeds = false
        host.sendBotOpeningDraft(formation: .review)
        #expect(!host.botBusy && host.botOpeningDraft == text && host.botError != nil)
        transport.sendSucceeds = true
        func send() throws -> String {
            host.sendBotOpeningDraft(formation: .review)
            let open = try #require(transport.sent.last { $0["type"] as? String == "host.bot.open" })
            #expect(open["botId"] as? String == "dev")
            #expect(host.botBusy)
            return try #require(open["requestId"] as? String)
        }
        func reply(_ request: String, status: String) async {
            await transport.emit(["type": "host.bot.result", "requestId": request, "snapshot": snapshot, "status": status,
                                  "activated": ["runtimeId": "orbis-bot:dev", "sessionId": "s-bot-active"]])
        }
        let first = try send()
        #expect(transport.sent.last?["prompt"] as? String == "[协作：写+审] 待检查\n截图")
        await reply(first, status: "error")
        #expect(!host.botBusy && host.botOpeningDraft == text)
        let second = try send()
        await reply(first, status: "applied")
        #expect(host.botBusy && host.botOpeningDraft == text)
        host.editBotOpeningDraft("newer edit", key: key)
        await reply(second, status: "applied")
        #expect(host.botOpeningDraft == "newer edit")
        let third = try send()
        await reply(third, status: "applied")
        #expect(host.botOpeningDraft.isEmpty && !host.botBusy)
    }

    @Test("Cold drafts transfer exactly once to their selected Bot without replacing a session draft")
    @MainActor
    func botDraftHandoffAndIsolation() async throws {
        let (store, transport, snapshot) = await workspaceFixture()
        let host = store.activeConnection
        let key = try #require(host.botOpeningDraftKey)
        host.editBotOpeningDraft("opening", key: key)
        host.selectHostBot("another")
        #expect(host.botOpeningDraft.isEmpty)
        host.editBotOpeningDraft("stale", key: key)
        #expect(host.botOpeningDraft.isEmpty)
        host.selectHostBot("dev")
        await transport.emit(["type": "host.bot.snapshot", "snapshot": snapshot])
        host.selectRuntime("orbis-bot:dev")
        let runtime = try #require(host.selectedRuntime)
        host.saveDraft("session", for: runtime)
        host.sendBotOpeningDraft(formation: .auto, quickPrompt: "quick")
        host.adoptBotOpeningDraft()
        #expect(host.botOpeningDraft == "opening")
        let request = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit(["type": "host.bot.result", "requestId": request, "snapshot": snapshot, "status": "applied",
                              "activated": ["runtimeId": "orbis-bot:dev", "sessionId": "s-bot-active"]])
        host.adoptBotOpeningDraft()
        host.adoptBotOpeningDraft()
        #expect(host.botOpeningDraft.isEmpty)
        #expect(host.draft(for: runtime) == "session\n\nopening")
    }

    @Test("A stale wake receipt cannot replace another Bot or submit the first prompt twice")
    @MainActor
    func botWakeDoesNotStealSelection() async throws {
        let (store, transport, snapshot) = await workspaceFixture()
        let host = store.activeConnection
        let key = try #require(host.botOpeningDraftKey)
        host.editBotOpeningDraft("pending", key: key)
        host.sendBotOpeningDraft(formation: .auto)
        let request = try #require(transport.sent.last?["requestId"] as? String)
        host.selectHostBot("other")
        await transport.emit(["type": "host.bot.result", "requestId": request, "snapshot": snapshot, "status": "applied",
                              "activated": ["runtimeId": "orbis-bot:dev", "sessionId": "s-bot-active"]])
        #expect(host.selectedBotId == "other" && !host.botBusy && host.botOpeningDraft.isEmpty)
        host.selectHostBot("dev")
        #expect(host.botOpeningDraft == "pending")
        #expect(transport.sent.filter { $0["type"] as? String == "host.bot.open" }.count == 1)
    }

    @Test("Bot messages, optimistic outbox, delivery and interrupt use the captured session")
    @MainActor
    func botSessionActionsAreScoped() async throws {
        let (store, transport, _) = await workspaceFixture()
        store.selectRuntime("orbis-bot:dev")
        let actions = ChatSessionActions(store: store, target: ChatActionContext.capture(store))
        actions.editDraft("check")
        transport.sendSucceeds = false
        #expect(!actions.sendMessage("check"))
        #expect(actions.draft == "check" && actions.pendingSends.items.isEmpty)
        transport.sendSucceeds = true
        #expect(actions.sendMessage("check", delivery: "followUp"))
        let sent = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })
        #expect(sent["runtimeId"] as? String == "orbis-bot:dev")
        #expect((sent["command"] as? [String: Any])?["delivery"] as? String == "followUp")
        #expect(actions.pendingSends.items.contains { $0.text == "check" })
        #expect(actions.stopRuntime())
        #expect((transport.sent.last?["command"] as? [String: Any])?["type"] as? String == "stop")
        store.clearRuntimeSelection()
        let count = transport.sent.count
        #expect(!actions.stopRuntime() && !actions.sendMessage("stale"))
        #expect(transport.sent.count == count)
    }

    @Test("Bot search follows visible cards and their stable scroll targets, not branch commands")
    func botHistoryMatches() throws {
        func message(_ id: String, _ role: String, _ text: String) -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: [ChatContent(type: "text", text: text, toolName: nil, artifact: nil)], timestamp: 1, isError: nil)
        }
        let transcript = ChatTranscript(messages: [message("q1", "user", "检查一下"), message("a", "assistant", "```swift\ntrue\n```"),
            message("q2", "user", "检查一下"), message("b", "assistant", "file.md")], turnTimings: [:])
        let rows = BotHistoryEntry.entries(in: transcript, matching: "")
        #expect(rows.map(\.id) == transcript.rows.reversed().map(\.id))
        #expect(BotHistoryEntry.entries(in: transcript, matching: "检查").map(\.id) == ["q2", "q1"])
        let match = try #require(BotHistoryEntry.entries(in: transcript, matching: " SWIFT ").first)
        #expect(!match.isUser && transcript.rowIndex[match.id] == 1)
        #expect(BotHistoryEntry.entries(in: transcript, matching: "other").isEmpty)
    }

    @Test("Only attached uploads staged in the current pairing and session are previewable")
    @MainActor
    func botAttachmentPreviewOwnership() throws {
        let host = try #require(Storage().hosts.first)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let transfers = FileTransfers(root: root, pairing: host)
        transfers.setConnection(host, connected: true)
        let id = UUID().uuidString
        var task = FileTransfer(id: id, hostKey: transfers.hostKey, hostId: host.hostId, runtimeId: "orbis-bot:dev", sessionId: "s",
                                direction: "upload", name: "file.md", localPath: root.appendingPathComponent(id + ".upload").path)
        transfers.previewBeginUpload(task)
        #expect(transfers.stagedAttachment(id, runtimeId: "orbis-bot:dev", sessionId: "s") == task)
        #expect(transfers.stagedAttachment(id, runtimeId: "orbis-bot:other", sessionId: "s") == nil)
        #expect(transfers.stagedAttachment(id, runtimeId: "orbis-bot:dev", sessionId: "another") == nil)
        task.localPath = root.deletingLastPathComponent().appendingPathComponent(id + ".upload").path
        transfers.previewBeginUpload(task)
        #expect(transfers.stagedAttachment(id, runtimeId: "orbis-bot:dev", sessionId: "s") == nil)
    }
}

extension HostBotTests {
    @Test("Parses bot engineKind & availableEngines with safe orbis defaults and display names")
    func botEngineParsingAndDefaults() throws {
        #expect(orbisBotEngineDisplayName("orbis") == "Orbis Bot")
        #expect(orbisBotEngineDisplayName("claude") == "Claude Code")
        #expect(orbisBotEngineDisplayName("codex") == "Codex")
        #expect(orbisBotEngineDisplayName("agy") == "Antigravity")
        #expect(orbisBotEngineDisplayName("pi") == "Pi")

        let legacySnap = try #require(parseHostBotSnapshot([
            "revision": 1,
            "enabled": true,
            "name": "Legacy Bot",
            "homeDir": "/tmp/bot",
            "status": "idle",
            "items": [],
        ]))
        #expect(legacySnap.engineKind == "orbis")
        #expect(legacySnap.availableEngines == [
            BotEngineOptionUi(kind: "orbis", label: "Orbis Bot", ready: true, reason: nil),
        ])
        #expect(orbisBotEngineUnavailableReason(legacySnap) == nil)

        let multiSnap = try #require(parseHostBotSnapshot([
            "revision": 2,
            "enabled": true,
            "botId": "coder",
            "name": "Coder Bot",
            "homeDir": "/tmp/bots/coder",
            "status": "idle",
            "items": [],
            "engineKind": "claude",
            "availableEngines": [
                ["kind": "orbis", "label": "Orbis Bot", "ready": true],
                ["kind": "claude", "label": "Claude Code", "ready": true],
                ["kind": "codex", "label": "Codex", "ready": false, "reason": "未安装"],
                ["kind": "agy", "label": "Antigravity", "ready": false, "reason": "待登录"],
                ["kind": "pi", "label": "Pi", "ready": false, "reason": "未启用"],
            ],
        ]))
        #expect(multiSnap.engineKind == "claude")
        #expect(multiSnap.availableEngines.count == 5)
        #expect(multiSnap.availableEngines[0] == BotEngineOptionUi(kind: "orbis", label: "Orbis Bot", ready: true, reason: nil))
        #expect(multiSnap.availableEngines[2] == BotEngineOptionUi(kind: "codex", label: "Codex", ready: false, reason: "未安装"))
        #expect(multiSnap.availableEngines[3].reason == "待登录")
        #expect(orbisBotEngineUnavailableReason(multiSnap) == nil)

        var unreadyCodex = multiSnap
        unreadyCodex.engineKind = "codex"
        #expect(orbisBotEngineUnavailableReason(unreadyCodex) == L10n.tr("未安装"))

        let summaries = parseBotSummaries([
            ["id": "default", "name": "Main", "enabled": true, "status": "idle", "runtimeId": "orbis-bot"],
            ["id": "coder", "name": "Coder", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:coder", "engineKind": "codex"],
        ])
        #expect(summaries.count == 2)
        #expect(summaries[0].engineKind == "orbis")
        #expect(summaries[1].engineKind == "codex")
    }

    @Test("projectOptimisticBotSnapshot carries engineKind from cached ?? summary and preserves availableEngines from current")
    func optimisticBotSwitchPreservesEngineKindAndAvailableEngines() throws {
        let engines: [[String: Any]] = [
            ["kind": "orbis", "label": "Orbis Bot", "ready": true],
            ["kind": "claude", "label": "Claude Code", "ready": true],
            ["kind": "codex", "label": "Codex", "ready": true],
        ]
        let current = try #require(parseHostBotSnapshot([
            "revision": 4,
            "enabled": true,
            "botId": "default",
            "name": "Main",
            "homeDir": "/tmp/bot",
            "status": "idle",
            "items": [],
            "engineKind": "orbis",
            "availableEngines": engines,
            "bots": [
                ["id": "default", "name": "Main", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "engineKind": "orbis"],
                ["id": "coder", "name": "Coder", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:coder", "engineKind": "claude"],
            ],
        ]))

        let fromSummary = try #require(projectOptimisticBotSnapshot(current: current, cachedById: [:], targetBotId: "coder"))
        #expect(fromSummary.engineKind == "claude")
        #expect(fromSummary.availableEngines == current.availableEngines)

        let cachedCoder = try #require(parseHostBotSnapshot([
            "revision": 6,
            "enabled": true,
            "botId": "coder",
            "name": "Coder",
            "homeDir": "/tmp/bots/coder",
            "status": "idle",
            "items": [],
            "engineKind": "codex",
        ]))
        let fromCache = try #require(projectOptimisticBotSnapshot(current: current, cachedById: ["coder": cachedCoder], targetBotId: "coder"))
        #expect(fromCache.engineKind == "codex")
        #expect(fromCache.availableEngines == current.availableEngines)
    }

    @Test("host.bot.create and host.bot.configure serialize engineKind only when provided")
    func botCreateAndConfigureEngineKindEncoding() {
        let createDefault = buildHostBotCreateMessage(protocolVersion: orbisProtocolVersion, requestId: "cr-default", name: "Default")
        #expect(createDefault["engineKind"] == nil)

        let createBlank = buildHostBotCreateMessage(protocolVersion: orbisProtocolVersion, requestId: "cr-blank", name: "Blank", engineKind: "  ")
        #expect(createBlank["engineKind"] == nil)

        let createClaude = buildHostBotCreateMessage(protocolVersion: orbisProtocolVersion, requestId: "cr-claude", name: "Claude Bot", engineKind: "claude")
        #expect(createClaude["engineKind"] as? String == "claude")

        let cfgOmitted = buildHostBotConfigureMessage(protocolVersion: orbisProtocolVersion, requestId: "cfg-omit", expectedRevision: 3, soul: "Rule")
        #expect(cfgOmitted["engineKind"] == nil)

        let cfgBlank = buildHostBotConfigureMessage(protocolVersion: orbisProtocolVersion, requestId: "cfg-blank", expectedRevision: 3, engineKind: "")
        #expect(cfgBlank["engineKind"] == nil)

        let cfgCodex = buildHostBotConfigureMessage(protocolVersion: orbisProtocolVersion, requestId: "cfg-codex", expectedRevision: 3, engineKind: "codex")
        #expect(cfgCodex["engineKind"] as? String == "codex")
    }

    @Test("OrbisStore merges fleet availableEngines from non-selected bot snapshots and forwards engineKind on create/configure")
    @MainActor
    func storeMergesAvailableEnginesAndForwardsEngineKind() async throws {
        let (store, transport, raw) = await workspaceFixture()
        let botsRaw: [[String: Any]] = [
            ["id": "dev", "name": "Dev", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:dev", "engineKind": "orbis"],
            ["id": "other", "name": "Other", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:other", "engineKind": "claude"],
        ]
        var active = raw
        active["revision"] = 4
        active["bots"] = botsRaw
        await transport.emit(["type": "host.bot.snapshot", "snapshot": active])
        #expect(store.botSnapshot?.botId == "dev")
        #expect(store.botSnapshot?.availableEngines.count == 1)

        let otherSnap: [String: Any] = [
            "revision": 2,
            "enabled": true,
            "botId": "other",
            "name": "Other",
            "homeDir": "/tmp/bots/other",
            "status": "idle",
            "items": [],
            "engineKind": "claude",
            "availableEngines": [
                ["kind": "orbis", "label": "Orbis Bot", "ready": true],
                ["kind": "claude", "label": "Claude Code", "ready": true],
                ["kind": "codex", "label": "Codex", "ready": false, "reason": "未安装"],
            ],
            "bots": botsRaw,
        ]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": otherSnap])
        #expect(store.botSnapshot?.botId == "dev")
        #expect(store.botSnapshot?.availableEngines.map(\.kind) == ["orbis", "claude", "codex"])

        let minimalOther: [String: Any] = [
            "revision": 3,
            "enabled": true,
            "botId": "other",
            "name": "Other",
            "homeDir": "/tmp/bots/other",
            "status": "idle",
            "items": [],
            "bots": botsRaw,
        ]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": minimalOther])
        #expect(store.botSnapshot?.availableEngines.map(\.kind) == ["orbis", "claude", "codex"])

        store.createHostBot(name: "Pi Bot", avatarId: "rocket", projectDirs: ["/repo"], engineKind: "pi")
        let createSent = try #require(transport.sent.last { $0["type"] as? String == "host.bot.create" })
        #expect(createSent["engineKind"] as? String == "pi")

        store.configureHostBot(expectedRevision: 4, engineKind: "agy")
        let cfgSent = try #require(transport.sent.last { $0["type"] as? String == "host.bot.configure" })
        #expect(cfgSent["engineKind"] as? String == "agy")
    }

    @Test("host.bot.result preserves availableEngines when omitted, guards stale/error results for other Bots, and maps config protocol.error fallback")
    @MainActor
    func botResultPreservesEnginesGuardsStaleAndMapsConfigErrorFallback() async throws {
        let (store, transport, raw) = await workspaceFixture()
        let host = store.activeConnection
        let botsRaw: [[String: Any]] = [
            ["id": "dev", "name": "Dev", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:dev", "engineKind": "orbis"],
            ["id": "other", "name": "Other", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:other", "engineKind": "claude"],
        ]
        let fullEngines: [[String: Any]] = [
            ["kind": "orbis", "label": "Orbis Bot", "ready": true],
            ["kind": "claude", "label": "Claude Code", "ready": true],
            ["kind": "codex", "label": "Codex", "ready": true],
            ["kind": "agy", "label": "Antigravity", "ready": false, "reason": "待登录"],
            ["kind": "pi", "label": "Pi", "ready": false, "reason": "未安装"],
        ]
        var active = raw
        active["revision"] = 4
        active["bots"] = botsRaw
        active["availableEngines"] = fullEngines
        await transport.emit(["type": "host.bot.snapshot", "snapshot": active])
        #expect(store.botSnapshot?.botId == "dev")
        #expect(store.botSnapshot?.availableEngines.map(\.kind) == ["orbis", "claude", "codex", "agy", "pi"])

        // (a) host.bot.result omitting availableEngines preserves existing fleet availableEngines
        var resultWithoutEngines = raw
        resultWithoutEngines["revision"] = 5
        resultWithoutEngines["bots"] = botsRaw
        resultWithoutEngines.removeValue(forKey: "availableEngines")
        await transport.emit([
            "type": "host.bot.result",
            "requestId": "host-bot-cfg:preserve",
            "status": "applied",
            "snapshot": resultWithoutEngines,
        ])
        #expect(store.botSnapshot?.botId == "dev")
        #expect(store.botSnapshot?.revision == 5)
        #expect(store.botSnapshot?.availableEngines.map(\.kind) == ["orbis", "claude", "codex", "agy", "pi"])

        // (b1) Stale non-pending host.bot.result for another Bot caches & merges fleet fields without overwriting selection
        var updatedEngines = fullEngines
        updatedEngines[4] = ["kind": "pi", "label": "Pi", "ready": true]
        let otherResultSnap: [String: Any] = [
            "revision": 9,
            "enabled": true,
            "botId": "other",
            "name": "Other",
            "homeDir": "/tmp/bots/other",
            "status": "idle",
            "soul": "Other Soul",
            "items": [],
            "engineKind": "claude",
            "knownDirectories": ["/Users/dev/merged-repo"],
            "availableEngines": updatedEngines,
            "bots": botsRaw,
        ]
        await transport.emit([
            "type": "host.bot.result",
            "requestId": "host-bot-cfg:stale-other",
            "status": "applied",
            "snapshot": otherResultSnap,
        ])
        #expect(host.selectedBotId == "dev")
        #expect(store.botSnapshot?.botId == "dev")
        #expect(store.botSnapshot?.knownDirectories == ["/Users/dev/merged-repo"])
        #expect(store.botSnapshot?.availableEngines.first(where: { $0.kind == "pi" })?.ready == true)

        // (b2) status == "error" for another Bot (even matching a pending request) never clobbers botSnapshot
        store.deleteHostBot("other")
        let delReqId = try #require(transport.sent.last { $0["type"] as? String == "host.bot.delete" }?["requestId"] as? String)
        await transport.emit([
            "type": "host.bot.result",
            "requestId": delReqId,
            "status": "error",
            "message": "删除失败",
            "snapshot": otherResultSnap,
        ])
        #expect(!store.botBusy)
        #expect(store.botError == "删除失败")
        #expect(host.selectedBotId == "dev")
        #expect(store.botSnapshot?.botId == "dev")

        // (b3) protocol.error without detail on cfg/create/del/rst uses "保存 Bot 设置失败" fallback
        store.configureHostBot(expectedRevision: 5, engineKind: "claude")
        let cfgReqId = try #require(transport.sent.last { $0["type"] as? String == "host.bot.configure" }?["requestId"] as? String)
        await transport.emit(["type": "protocol.error", "requestId": cfgReqId, "code": "bot_operation_failed"])
        #expect(!store.botBusy)
        #expect(store.botError == L10n.tr("保存 Bot 设置失败"))

        store.createHostBot(name: "Retry Bot", projectDirs: ["/repo"], engineKind: "claude")
        let createReqId = try #require(transport.sent.last { $0["type"] as? String == "host.bot.create" }?["requestId"] as? String)
        await transport.emit(["type": "protocol.error", "requestId": createReqId, "code": "bot_operation_failed"])
        #expect(store.botError == L10n.tr("保存 Bot 设置失败"))

        store.resetHostBotSession()
        let rstReqId = try #require(transport.sent.last { $0["type"] as? String == "host.bot.reset" }?["requestId"] as? String)
        await transport.emit(["type": "protocol.error", "requestId": rstReqId, "code": "bot_operation_failed"])
        #expect(store.botError == L10n.tr("保存 Bot 设置失败"))
    }

    @Test("projectOptimisticBotSnapshot resets uncached per-Bot fields instead of leaking previous Bot state")
    func optimisticBotSwitchResetsUncachedPerBotFields() throws {
        let current = try #require(parseHostBotSnapshot([
            "revision": 8,
            "enabled": true,
            "botId": "default",
            "name": "Main",
            "homeDir": "/tmp/bot",
            "status": "idle",
            "soul": "Previous Soul",
            "memory": "Previous Memory",
            "memoryTopics": [["topic": "arch", "content": "Previous Topic"]],
            "modelId": "openai/gpt-5",
            "modelLabel": "GPT-5",
            "modelReady": false,
            "thinkingLevel": "high",
            "items": [],
            "engineKind": "orbis",
            "bots": [
                ["id": "default", "name": "Main", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "engineKind": "orbis"],
                ["id": "coder", "name": "Coder", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:coder", "engineKind": "claude"],
                ["id": "writer", "name": "Writer", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:writer", "engineKind": "orbis", "modelLabel": "Claude Sonnet"],
            ],
        ]))

        let uncachedCoder = try #require(projectOptimisticBotSnapshot(current: current, cachedById: [:], targetBotId: "coder"))
        #expect(uncachedCoder.soul == "")
        #expect(uncachedCoder.memory == "")
        #expect(uncachedCoder.memoryTopics.isEmpty)
        #expect(uncachedCoder.modelId == nil)
        #expect(uncachedCoder.modelLabel == nil)
        #expect(uncachedCoder.modelReady == true)
        #expect(uncachedCoder.thinkingLevel == "medium")
        #expect(uncachedCoder.engineKind == "claude")

        let uncachedWriter = try #require(projectOptimisticBotSnapshot(current: current, cachedById: [:], targetBotId: "writer"))
        #expect(uncachedWriter.soul == "")
        #expect(uncachedWriter.memory == "")
        #expect(uncachedWriter.memoryTopics.isEmpty)
        #expect(uncachedWriter.modelId == nil)
        #expect(uncachedWriter.modelLabel == "Claude Sonnet")
        #expect(uncachedWriter.modelReady == true)
        #expect(uncachedWriter.thinkingLevel == "medium")
    }

    @Test("Parses async decision cards and encodes host.bot.decision.respond payloads (BOT-DECISION-01)")
    func parsesAsyncDecisionsAndEncodesResponses() throws {
        let snap = try #require(parseHostBotSnapshot([
            "revision": 12,
            "enabled": true,
            "botId": "default",
            "name": "Orbis Bot",
            "homeDir": "/tmp/bot",
            "status": "running",
            "soul": "Rule",
            "memory": "",
            "items": [],
            "asyncDecisions": [
                [
                    "decisionId": "dec-1",
                    "title": "是否同步修改 Android",
                    "prompt": "我先修 iOS，你顺手定一下要不要同步改 Android",
                    "selectionMode": "multi",
                    "allowCustomInput": true,
                    "defaultHint": "默认先修 iOS",
                    "createdAt": 1000,
                    "updatedAt": 1001,
                    "options": [
                        ["id": "both", "label": "双端一起改", "description": "保持一致", "recommended": true, "tone": "primary"],
                        ["id": "ios_only", "label": "先只改 iOS"],
                    ],
                ],
            ],
            "bots": [
                ["id": "default", "name": "Orbis Bot", "enabled": true, "status": "running", "runtimeId": "orbis-bot", "asyncDecisionCount": 1],
            ],
        ]))

        #expect(snap.asyncDecisions.count == 1)
        let card = try #require(snap.asyncDecisions.first)
        #expect(card.decisionId == "dec-1")
        #expect(card.isMultiSelect)
        #expect(card.defaultHint == "默认先修 iOS")
        #expect(card.options.count == 2)
        #expect(card.options[0].recommended == true)
        #expect(snap.bots.first?.asyncDecisionCount == 1)

        // Switching to an uncached Bot clears async decisions
        let switched = try #require(projectOptimisticBotSnapshot(current: snap, cachedById: [:], targetBotId: "default"))
        #expect(switched.asyncDecisions.isEmpty)

        let selectMsg = buildHostBotDecisionRespondMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "req-1",
            decisionId: "dec-1",
            action: "select",
            optionIds: ["both", "ios_only"],
            botId: "default"
        )
        #expect(selectMsg["type"] as? String == "host.bot.decision.respond")
        #expect(selectMsg["decisionId"] as? String == "dec-1")
        #expect(selectMsg["action"] as? String == "select")
        #expect(selectMsg["optionIds"] as? [String] == ["both", "ios_only"])

        let customMsg = buildHostBotDecisionRespondMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "req-2",
            decisionId: "dec-1",
            action: "custom",
            note: "顺便检查桌面端",
            botId: "default"
        )
        #expect(customMsg["action"] as? String == "custom")
        #expect(customMsg["note"] as? String == "顺便检查桌面端")
        #expect(customMsg["optionIds"] == nil)

        let dismissMsg = buildHostBotDecisionRespondMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "req-3",
            decisionId: "dec-1",
            action: "dismiss"
        )
        #expect(dismissMsg["action"] as? String == "dismiss")
        #expect(dismissMsg["optionIds"] == nil)
    }

    @Test("Only the exact connector upsert can close its draft, even after another Bot operation succeeds")
    @MainActor
    func connectorSaveReceipts() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion,
                              "modelEpoch": "epoch-1", "runtimes": [], "dshDesktop": NSNull(),
                              "hostFeatures": ["device.features", hostBotFeature, hostBotConnectorsFeature],
                              "deviceFeatures": [hostBotFeature, hostBotConnectorsFeature]])
        await transport.emit(["type": "host.bot.snapshot", "snapshot": Self.makeSnapshotRaw()])
        let host = store.activeConnection
        let draft: [String: Any] = ["config": ["kind": "email", "address": "a@b", "preset": "qq"]]
        host.botControlTimeoutNanoseconds = 150_000_000
        let first = try #require(host.upsertBotConnector(draft))
        #expect(transport.sent.last?["requestId"] as? String == first)
        host.botControlTimeoutNanoseconds = 20_000_000_000
        await transport.emit(["type": "host.bot.result", "requestId": "host-bot-sched:other", "status": "applied"])
        #expect(host.botLastResultStatus == "applied")
        #expect(host.connectorSaveResult == nil)
        for _ in 0..<100 where host.connectorSaveResult == nil { try await Task.sleep(nanoseconds: 10_000_000) }
        let timeout = try #require(host.connectorSaveResult)
        #expect(timeout.requestId == first)
        #expect(timeout.error == L10n.tr("操作未完成，请稍后重试"))
        let second = try #require(host.upsertBotConnector(draft))
        await transport.emit(["type": "host.bot.result", "requestId": first, "status": "applied"])
        #expect(host.botBusy && host.connectorSaveResult == timeout)
        await transport.emit(["type": "protocol.error", "requestId": second, "code": "agent_feature_required", "message": "denied"])
        #expect(host.connectorSaveResult?.requestId == second)
        #expect(host.connectorSaveResult?.error == "denied")
        let retry = try #require(host.upsertBotConnector(draft))
        await transport.emit(["type": "host.bot.result", "requestId": retry, "status": "unchanged"])
        #expect(host.connectorSaveResult?.requestId == retry)
        #expect(host.connectorSaveResult?.error == nil)
    }

    @Test("Connector draft rejects invalid limits before save and test, preserving XOAUTH2")
    func connectorDraftBoundaries() throws {
        let existing = try #require(parseBotConnectors([["id": "mail", "kind": "email",
            "config": ["kind": "email", "preset": "qq", "authMethod": "xoauth2"]]]).first)
        func build(_ fields: [String: String] = [:], label: String = "", token: String = "") -> [String: Any]? {
            let draft = BotConnectorDraft(existing: existing, kind: "email", draftRevision: 2, label: label, enabled: true,
                values: ["address": "a@b", "preset": "qq"].merging(fields) { _, new in new }, flags: [:],
                secrets: ["oauthAccessToken": token, "password": "ignored"])
            var issue: String?
            let result = draft.buildPayload(error: &issue)
            #expect((result == nil) == (issue != nil))
            return result
        }
        for invalid in ["@", "a@", "@b", "a@@b", "a b@c", String(repeating: "a", count: 255) + "@b"] {
            #expect(build(["address": invalid]) == nil)
        }
        #expect(build(label: String(repeating: "a", count: 129)) == nil)
        #expect(build(label: String(repeating: "😀", count: 65)) == nil)
        for (key, limit) in [("ownerIds", 32), ("whoCanAsk", 256), ("allowedChatIds", 128), ("allowedSenders", 128)] {
            let ids = (0..<limit).map(String.init).joined(separator: ",")
            #expect(build([key: ids]) != nil)
            #expect(build([key: ids + ",extra"]) == nil)
        }
        for (key, value) in [("ownerIds", String(repeating: "a", count: 161)), ("imapPort", "0"), ("smtpPort", "65536"),
                             ("pollIntervalMinutes", "1441"), ("username", String(repeating: "a", count: 257))] {
            #expect(build([key: value]) == nil)
        }
        #expect(build()?["secrets"] == nil)
        let token = String(repeating: "t", count: 4096)
        let payload = try #require(build(token: token))
        let messages = [
            buildHostBotConnectorUpsertMessage(protocolVersion: orbisProtocolVersion, requestId: "save", expectedRevision: 2, connector: payload),
            buildHostBotConnectorTestMessage(protocolVersion: orbisProtocolVersion, requestId: "test", connectorId: existing.id, connector: payload),
        ]
        for message in messages {
            #expect(JSONSerialization.isValidJSONObject(message))
            #expect((message["config"] as? [String: Any])?["authMethod"] as? String == "xoauth2")
            #expect(message["secrets"] as? [String: String] == ["oauthAccessToken": token])
        }
        #expect(build(token: token + "t") == nil)
    }

    @Test("Negotiates host.bot.connectors.v1, parses connector snapshots/results, and builds upsert/remove/test payloads (ADR-0117)")
    func botConnectorsProtocolAndParsing() throws {
        let readyWith: [String: Any] = [
            "hostFeatures": ["device.features", hostBotFeature, hostBotConnectorsFeature],
            "deviceFeatures": [hostBotFeature, hostBotConnectorsFeature],
        ]
        #expect(readyAdmitsHostBotConnectors(readyWith))
        #expect(deviceAgentFeatures(readyWith).contains(hostBotConnectorsFeature))

        let readyLegacy: [String: Any] = [
            "hostFeatures": ["device.features", hostBotFeature],
            "deviceFeatures": [hostBotFeature],
        ]
        #expect(!readyAdmitsHostBotConnectors(readyLegacy))

        let snap = try #require(parseHostBotSnapshot([
            "revision": 15,
            "enabled": true,
            "botId": "default",
            "name": "Orbis Bot",
            "homeDir": "/tmp/bot",
            "status": "idle",
            "items": [],
            "connectors": [
                [
                    "id": "conn-email-1",
                    "kind": "email",
                    "label": "QQ 邮箱",
                    "enabled": true,
                    "status": "connected",
                    "howToAsk": "直接向 me@qq.com 发邮件或在草稿箱查看回复",
                    "config": [
                        "kind": "email",
                        "allowedSenders": ["friend@example.com"],
                        "imapPort": 993,
                        "preset": "qq",
                        "address": "me@qq.com",
                        "allowDirectSend": false,
                    ],
                    "access": [
                        "whoCanAsk": ["friend"],
                        "ownerIds": ["me@qq.com"],
                        "nonOwnerDecisionMode": "manual",
                    ],
                    "configuredSecretKeys": ["password"],
                    "hasSecrets": true,
                ],
            ],
            "bots": [
                ["id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot", "connectorCount": 1],
            ],
        ]))

        #expect(snap.connectors.count == 1)
        let c = try #require(snap.connectors.first)
        #expect(c.id == "conn-email-1")
        #expect(c.kind == "email")
        #expect(c.emailPreset == "qq")
        #expect(c.emailAddress == "me@qq.com")
        #expect(c.allowDirectSend == false)
        #expect(c.hasSecret == true)
        #expect(snap.bots.first?.connectorCount == 1)

        let testRes = try #require(parseBotConnectorTestResult([
            "ok": true,
            "detail": "IMAP & SMTP 认证通过",
            "latencyMs": 142,
        ]))
        #expect(testRes.ok == true)
        #expect(testRes.detail == "IMAP & SMTP 认证通过")
        #expect(testRes.latencyMs == 142)

        // A toggle must preserve the complete public record and policy without sending a secret.
        #expect(c.account == "me@qq.com")
        #expect(c.whoCanAsk == ["friend"])
        #expect(c.config["allowedSenders"] as? [String] == ["friend@example.com"])
        #expect(c.config["imapPort"] as? Int == 993)
        let upsertMsg = buildHostBotConnectorUpsertMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "req-up", expectedRevision: snap.revision,
            botId: "default",
            connector: ["connectorId": c.id, "enabled": false, "config": c.config, "access": c.access]
        )
        #expect(upsertMsg["type"] as? String == "host.bot.connector.upsert")
        #expect(upsertMsg["botId"] as? String == "default")

        #expect(upsertMsg["expectedRevision"] as? Int == 15)
        #expect(upsertMsg["connector"] == nil && upsertMsg["secrets"] == nil)
        #expect(upsertMsg["connectorId"] as? String == c.id)
        #expect(JSONSerialization.isValidJSONObject(upsertMsg))
        let json = try JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: upsertMsg)) as? [String: Any]
        #expect((json?["config"] as? [String: Any])?["address"] as? String == "me@qq.com")
        #expect((json?["access"] as? [String: Any])?["whoCanAsk"] as? [String] == ["friend"])
        let removeMsg = buildHostBotConnectorRemoveMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "req-rm", expectedRevision: snap.revision,
            connectorId: "conn-email-1",
            botId: "default"
        )
        #expect(removeMsg["type"] as? String == "host.bot.connector.remove")
        #expect(removeMsg["connectorId"] as? String == "conn-email-1")

        #expect(removeMsg["expectedRevision"] as? Int == 15)
        let testMsg = buildHostBotConnectorTestMessage(
            protocolVersion: orbisProtocolVersion,
            requestId: "req-test",
            botId: "default",
            connectorId: "conn-email-1",
            connector: ["config": c.config, "secrets": ["password": "fixture"], "enabled": true, "access": c.access]
        )
        #expect(testMsg["access"] == nil && testMsg["enabled"] == nil && testMsg["connector"] == nil)
        #expect((testMsg["secrets"] as? [String: String])?["password"] == "fixture")
        #expect(testMsg["config"] != nil)
        #expect(testMsg["type"] as? String == "host.bot.connector.test")
        #expect(testMsg["connectorId"] as? String == "conn-email-1")
    }

    @Test("Negotiates host.bot.schedules.v1, re-requests filtered device.ready, and gates schedule controls against v0.1.34 Hosts (ADR-0118)")
    @MainActor
    func botSchedulesFeatureNegotiationAndGating() async throws {
        let v0134Ready: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", hostBotFeature],
            "deviceFeatures": [hostBotFeature],
            "dshDesktop": NSNull(),
            "runtimes": [],
        ]
        #expect(deviceAgentFeatures(v0134Ready).contains(hostBotFeature))
        #expect(!deviceAgentFeatures(v0134Ready).contains(hostBotSchedulesFeature))
        #expect(readyAdmitsHostBot(v0134Ready))
        #expect(!readyAdmitsHostBotSchedules(v0134Ready))

        var unnegotiatedSchedulesReady: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "hostFeatures": ["device.features", hostBotFeature, hostBotSchedulesFeature],
            "deviceFeatures": [hostBotFeature],
            "dshDesktop": NSNull(),
            "runtimes": [],
        ]
        #expect(deviceAgentFeatures(unnegotiatedSchedulesReady).contains(hostBotSchedulesFeature))
        #expect(!readyAdmitsHostBotSchedules(unnegotiatedSchedulesReady))

        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        transport.state?(.secured, nil)
        await store.waitForPendingEvents()

        // Connect to older v0.1.34 Host: supportsHostBot is true, supportsHostBotSchedules is false, controls are suppressed.
        await transport.emit(v0134Ready)
        #expect(store.supportsHostBot)
        #expect(!store.supportsHostBotSchedules)
        let sentBeforeGated = transport.sent.count
        store.upsertBotSchedule(BotScheduleUpsertDraft(name: "巡检", triggerKind: "recurring", preset: "daily", hour: 9, minute: 0, actionKind: "foreman", prompt: "检查"))
        store.toggleBotSchedule(scheduleId: "sched-1", enabled: false)
        store.deleteBotSchedule(scheduleId: "sched-1")
        store.runBotScheduleNow(scheduleId: "sched-1")
        #expect(transport.sent.count == sentBeforeGated)

        // Upgrade Host to advertise host.bot.schedules.v1 without deviceFeatures -> sends device.features re-negotiation.
        await transport.emit(unnegotiatedSchedulesReady)
        let featReq = try #require(transport.sent.last { $0["type"] as? String == "device.features" })
        let requestedFeatures = try #require(featReq["features"] as? [String])
        #expect(requestedFeatures.contains(hostBotFeature))
        #expect(requestedFeatures.contains(hostBotSchedulesFeature))

        unnegotiatedSchedulesReady["deviceFeatures"] = [hostBotFeature, hostBotSchedulesFeature]
        await transport.emit(unnegotiatedSchedulesReady)
        #expect(store.supportsHostBot)
        #expect(store.supportsHostBotSchedules)
    }

    @Test("Parses Bot schedules & recentRuns, formats summaries without middle dots, preserves schedules across background merges, and encodes control payloads (ADR-0118)")
    @MainActor
    func botSchedulesParsingFormattingMergingAndControlPayloads() async throws {
        let nowDate = Date(timeIntervalSince1970: 1_800_000_000)
        let nextMs: Int64 = 1_800_086_400_000
        let lastMs: Int64 = 1_799_913_600_000

        let rawSchedule1: [String: Any] = [
            "id": "sched-morning",
            "name": "晨间单测巡检",
            "enabled": true,
            "triggerKind": "recurring",
            "expression": "0 9 * * 1-5",
            "onceAt": NSNull(),
            "timezone": "America/Los_Angeles",
            "preset": "weekdays",
            "hour": 9,
            "minute": 0,
            "actionKind": "foreman",
            "prompt": "检查 main 分支单测与脏工作树",
            "precheckCommand": "git status --porcelain | grep -q .",
            "precheckTimeoutSeconds": 60,
            "missedRunGraceMinutes": 120,
            "nextRunAt": nextMs,
            "lastRunAt": lastMs,
            "lastRunStatus": "skipped_precheck",
            "consecutiveFailures": 0,
            "recentRuns": [
                [
                    "runId": "run-1",
                    "trigger": "scheduled",
                    "status": "skipped_precheck",
                    "scheduledFor": lastMs,
                    "startedAt": lastMs + 1000,
                    "finishedAt": lastMs + 1200,
                    "summary": "工作区干净跳过",
                    "exitCode": 1,
                ],
                [
                    "runId": "run-0",
                    "trigger": "manual",
                    "status": "succeeded",
                    "scheduledFor": lastMs - 3600_000,
                    "startedAt": lastMs - 3600_000,
                    "finishedAt": lastMs - 3590_000,
                    "itemId": "item-w1",
                    "sessionId": "sess-w1",
                ],
            ],
            "createdAt": 1_799_000_000_000,
            "updatedAt": lastMs + 1200,
        ]

        let rawSchedule2: [String: Any] = [
            "id": "sched-weekly-worker",
            "name": "每周依赖安全审计",
            "enabled": false,
            "triggerKind": "recurring",
            "expression": "30 14 * * 3",
            "timezone": "UTC",
            "preset": "weekly",
            "hour": 14,
            "minute": 30,
            "dayOfWeek": 3,
            "actionKind": "worker",
            "prompt": "执行依赖审计并修复高危漏洞",
            "cwd": "/Projects/orbis",
            "agentKind": "codex",
            "worktreeMode": "isolated",
            "lastRunAt": lastMs,
            "lastRunStatus": "failed",
            "consecutiveFailures": 5,
            "autoDisabledReason": "consecutive_failures",
            "createdAt": 1_799_000_000_000,
            "updatedAt": lastMs,
        ]

        let snap = try #require(parseHostBotSnapshot([
            "revision": 12,
            "enabled": true,
            "botId": "default",
            "name": "Orbis Bot",
            "availableAgents": ["claude", "codex"],
            "homeDir": "/tmp/bot",
            "status": "idle",
            "items": [],
            "schedules": [rawSchedule1, rawSchedule2],
            "bots": [
                ["id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot"],
                ["id": "other", "name": "Other Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:other"],
            ],
        ]))

        #expect(snap.schedules.count == 2)
        let s1 = snap.schedules[0]
        #expect(s1.id == "sched-morning")
        #expect(s1.name == "晨间单测巡检")
        #expect(s1.preset == "weekdays")
        #expect(s1.hour == 9 && s1.minute == 0)
        #expect(s1.precheckCommand == "git status --porcelain | grep -q .")
        #expect(s1.recentRuns.count == 2)
        #expect(s1.recentRuns[0].status == "skipped_precheck")
        #expect(s1.recentRuns[0].exitCode == 1)
        #expect(s1.recentRuns[0].summary == "工作区干净跳过")
        #expect(s1.recentRuns[1].trigger == "manual")
        #expect(s1.recentRuns[1].itemId == "item-w1")
        #expect(!s1.isAutoDisabled)

        let s2 = snap.schedules[1]
        #expect(s2.isAutoDisabled)
        #expect(s2.agentKind == "codex")
        #expect(s2.worktreeMode == "isolated")

        let hourly = BotScheduleUi(id: "h", name: "H", enabled: true, triggerKind: "recurring", expression: "15 * * * *", onceAt: nil, timezone: "UTC", preset: "hourly", minute: 15, actionKind: "command", command: "echo ok", nextRunAt: nextMs)
        let daily = BotScheduleUi(id: "d", name: "D", enabled: true, triggerKind: "recurring", expression: "5 8 * * *", onceAt: nil, timezone: "UTC", preset: "daily", hour: 8, minute: 5, actionKind: "foreman", prompt: "hi", nextRunAt: nextMs)
        let once = BotScheduleUi(id: "o", name: "O", enabled: true, triggerKind: "once", expression: nil, onceAt: nextMs, timezone: "UTC", preset: "once", actionKind: "foreman", prompt: "once", nextRunAt: nextMs)
        let custom = BotScheduleUi(id: "c", name: "C", enabled: true, triggerKind: "recurring", expression: "*/20 * * * *", onceAt: nil, timezone: "UTC", preset: "custom", actionKind: "command", command: "ls", nextRunAt: nextMs)

        for candidate in [s1, s2, hourly, daily, once, custom] {
            let summary = formatBotScheduleSummary(candidate, now: nowDate)
            #expect(!summary.isEmpty)
            #expect(!summary.contains("·"))
        }
        #expect(formatBotScheduleCadence(hourly, now: nowDate).contains("15"))
        #expect(formatBotScheduleCadence(daily, now: nowDate).contains("08:05"))
        #expect(formatBotScheduleCadence(custom, now: nowDate) == "*/20 * * * *")

        // Optimistic switch to uncached Bot clears schedules, switching back restores cached schedules.
        let uncachedOther = try #require(projectOptimisticBotSnapshot(current: snap, cachedById: [:], targetBotId: "other"))
        #expect(uncachedOther.schedules.isEmpty)
        let restoredDefault = try #require(projectOptimisticBotSnapshot(current: uncachedOther, cachedById: ["default": snap], targetBotId: "default"))
        #expect(restoredDefault.schedules.count == 2)

        // Store integration: background snapshot for non-selected Bot preserves curSnap.schedules, and store methods emit strict host.bot.control payloads.
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-sched",
            "runtimes": [],
            "dshDesktop": NSNull(),
            "hostFeatures": ["device.features", hostBotFeature, hostBotSchedulesFeature],
            "deviceFeatures": [hostBotFeature, hostBotSchedulesFeature],
        ])
        var activeRaw = Self.makeSnapshotRaw(runtimeId: "orbis-bot")
        activeRaw["botId"] = "default"
        activeRaw["schedules"] = [rawSchedule1]
        activeRaw["bots"] = [
            ["id": "default", "name": "Orbis Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot"],
            ["id": "other", "name": "Other Bot", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:other"],
        ]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": activeRaw])
        #expect(store.botSnapshot?.schedules.count == 1)

        // Non-selected Bot background snapshot without schedules must NOT wipe active Bot schedules!
        var otherRaw = Self.makeSnapshotRaw(runtimeId: "orbis-bot:other")
        otherRaw["botId"] = "other"
        otherRaw["schedules"] = []
        otherRaw["knownDirectories"] = ["/Projects/merged"]
        otherRaw["bots"] = activeRaw["bots"]
        await transport.emit(["type": "host.bot.snapshot", "snapshot": otherRaw])
        #expect(store.botSnapshot?.botId == "default")
        #expect(store.botSnapshot?.schedules.count == 1)
        #expect(store.botSnapshot?.knownDirectories == ["/Projects/merged"])

        // 1. upsert_schedule
        let draft = BotScheduleUpsertDraft(
            id: "sched-morning",
            name: "  晨间单测巡检  ",
            enabled: true,
            triggerKind: "recurring",
            timezone: "America/Los_Angeles",
            preset: "weekdays",
            hour: 9,
            minute: 30,
            actionKind: "worker",
            prompt: "运行测试",
            cwd: "/Projects/orbis",
            agentKind: "codex",
            worktreeMode: "isolated",
            clearPrecheckCommand: true
        )
        store.upsertBotSchedule(draft)
        let upsertSent = try #require(transport.sent.last)
        #expect(upsertSent["type"] as? String == "host.bot.control")
        #expect(upsertSent["action"] as? String == "upsert_schedule")
        #expect(upsertSent["botId"] as? String == "default")
        #expect(upsertSent["scheduleId"] == nil)
        #expect(upsertSent["enabled"] == nil)
        let wireSchedule = try #require(upsertSent["schedule"] as? [String: Any])
        #expect(wireSchedule["id"] as? String == "sched-morning")
        #expect(wireSchedule["name"] as? String == "晨间单测巡检")
        #expect(wireSchedule["triggerKind"] as? String == "recurring")
        #expect(wireSchedule["preset"] as? String == "weekdays")
        #expect(wireSchedule["hour"] as? Int == 9)
        #expect(wireSchedule["minute"] as? Int == 30)
        #expect(wireSchedule["actionKind"] as? String == "worker")
        #expect(wireSchedule["agentKind"] as? String == "codex")
        #expect(wireSchedule["worktreeMode"] as? String == "isolated")
        #expect(wireSchedule["precheckCommand"] is NSNull)

        // 2. toggle_schedule
        store.toggleBotSchedule(scheduleId: "sched-morning", enabled: false)
        let toggleSent = try #require(transport.sent.last)
        #expect(toggleSent["action"] as? String == "toggle_schedule")
        #expect(toggleSent["scheduleId"] as? String == "sched-morning")
        #expect(toggleSent["enabled"] as? Bool == false)
        #expect(toggleSent["schedule"] == nil)

        // 3. run_schedule_now
        store.runBotScheduleNow(scheduleId: "sched-morning")
        let runSent = try #require(transport.sent.last)
        #expect(runSent["action"] as? String == "run_schedule_now")
        #expect(runSent["scheduleId"] as? String == "sched-morning")
        #expect(runSent["enabled"] == nil)
        #expect(runSent["schedule"] == nil)

        // 4. delete_schedule
        store.deleteBotSchedule(scheduleId: "sched-morning")
        let delSent = try #require(transport.sent.last)
        #expect(delSent["action"] as? String == "delete_schedule")
        #expect(delSent["scheduleId"] as? String == "sched-morning")
        #expect(delSent["enabled"] == nil)
        #expect(delSent["schedule"] == nil)
    }
}
