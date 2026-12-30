// Orbis 测试用途（场景与判定见本文件断言）：
// - OPT-04 `queueCancel`（V22）（V22）
// - OPT-05 `respond`（V07、V22）（V07、V22）
// - OPT-07 `config`（V12、V05）（V12、V05）
// - OPT-08 `launch`（V12、V10）（V12、V10）
import Foundation
import Observation
import Testing
@testable import OrbisCore

private final class MemorySecureStore: SecureStorage {
    var hosts: [HostPairing] = [HostPairing(hostId: "host-1", hostName: "Test Host", hostPub: "public-test-key",
        pskRoot: Base64URL.encode(Data(repeating: 1, count: 32)), relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "device-1", credential: "test-only"), lan: [])]
    func deviceIdentity() throws -> DeviceIdentity { .generate() }
    func savePairings(_ pairings: [HostPairing]) throws { hosts = pairings }
    func pairings() -> [HostPairing] { hosts }
}

@MainActor
private final class TestTransport: OrbisTransport {
    var sent: [[String: Any]] = []
    var drain: (() async -> Void)?
    var acceptsSends = true
    var receivedFeatureRoute: FeatureRoute?
    var featureControlRoute: FeatureRoute?
    var declarations: [FeatureRoute?] = []
    func sendDeviceFeatures(_ object: [String: Any], via route: FeatureRoute?) -> Bool {
        declarations.append(route)
        return send(object)
    }
    var onSend: (([String: Any]) -> Void)?
    var receive: (([String: Any], String?) -> Void)?
    var state: ((ConnectionState, String?) -> Void)?
    func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) { completion(.failure(PairingError.invalidQR)) }
    func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
        self.receive = receive; self.state = state; state(.connecting, nil)
    }
    func disconnect() {}
    func send(_ object: [String: Any]) -> Bool { if acceptsSends { sent.append(object); onSend?(object) }; return acceptsSends }
    func emit(_ message: [String: Any], channel: String? = "ctl") async { receive?(message, channel); await drain?() }
    var syncCommands: [[String: Any]] { sent.compactMap { $0["command"] as? [String: Any] }.filter { $0["type"] as? String == "session.sync" } }
    func ready(_ runtimes: [[String: Any]]) async { await emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "runtimes": runtimes]) }
    func enableHistoryWindow(accept: Bool = true) async throws {
        let request = try #require(sent.last { $0["type"] as? String == "session.history.capabilities.request" })
        await emit(["type": "session.history.capabilities", "requestId": request["requestId"]!, "format": "v1", "maxPageBytes": 65536])
        if accept { try await acceptHistoryInterest() }
    }
    func acceptHistoryInterest(_ id: Any? = nil) async throws {
        let requestId = try #require(id ?? sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        await emit(["type": "session.history.interest.result", "requestId": requestId, "accepted": true])
    }
    func event(_ payload: [String: Any], runtimeId: String = "a", sequence: Int = 1, channel: String = "msg") async {
        var value = payload
        if ["session.snapshot", "session.patch"].contains(value["type"] as? String ?? "") {
            var display = value["display"] as? [String: Any] ?? ["entries": []]
            var rows = display["entries"] as? [[String: Any]] ?? []
            for index in rows.indices where rows[index]["entryId"] == nil {
                rows[index]["entryId"] = (rows[index]["message"] as? [String: Any])?["messageId"]
            }
            display["entries"] = rows; display["projectionVersion"] = display["projectionVersion"] ?? 3; value["display"] = display
            var entries = value["entries"] as? [[String: Any]] ?? rows.compactMap { row -> [String: Any]? in
                guard let id = row["entryId"] as? String else { return nil }
                return ["entryId": id]
            }
            for index in entries.indices {
                entries[index]["type"] = entries[index]["type"] ?? "message"
                entries[index]["timestamp"] = entries[index]["timestamp"] ?? "2026-10-29T00:00:00Z"
            }
            value["entries"] = entries
            value["source"] = value["source"] ?? ["epoch": "fixture", "seq": 1, "ready": true]
            let source = value["source"] as? [String: Any] ?? [:]
            if value["type"] as? String == "session.snapshot" {
                let cursor = value["cursor"] as? [String: Any] ?? ["leafId": value["targetLeafId"] ?? entries.last?["entryId"] as Any? ?? NSNull()]
                value["cursor"] = cursor
                if !["history", "catchup"].contains(value["range"] as? String ?? "") { value["checkpoint"] = value["checkpoint"] ?? ["checkpointId": "fixture", "head": cursor, "headCompleteness": "complete", "inventoryComplete": true] }
                value["rangeStatus"] = value["rangeStatus"] ?? "complete"
            } else {
                value["seq"] = value["seq"] ?? source["seq"]
                value["headCompleteness"] = value["headCompleteness"] ?? "complete"
            }
            if value["selection"] as? String != "unchanged", !["history", "catchup"].contains(value["range"] as? String ?? "") { value["live"] = value["live"] ?? ["complete": true, "messages": []] }
        }
        await emit(["type": "runtime.event", "runtimeId": runtimeId, "sequence": sequence, "event": value], channel: channel)
    }
}

private final class SingleCommitGate: @unchecked Sendable {
    private let lock = NSLock()
    private var unused = true
    func claim() -> Bool { lock.lock(); defer { lock.unlock() }; guard unused else { return false }; unused = false; return true }
}

@Suite("Native app state") @MainActor
struct StoreTests {
    // A LAN write can succeed just before its socket disappears. Switch once,
    // ignore repeated RTT announcements, and stop retrying only on the confirmed view.
    @Test func pendingDeviceFeatureRouteFollowsFallbackUntilAcknowledged() async throws {
        let (store, transport) = setup()
        let lan = FeatureRoute.lan(UUID()), relay = FeatureRoute.relay(UUID())
        let initial: [String: Any] = ["type": "device.ready", "runtimes": [],
            "hostFeatures": ["device.features", hostSessionP2PFeature, hostP2PV2Feature]]
        transport.receivedFeatureRoute = lan
        transport.featureControlRoute = relay
        await transport.emit(["type": "device.path", "path": "lan"])
        await transport.emit(initial)
        #expect(transport.declarations == [lan])
        transport.receivedFeatureRoute = relay
        await transport.emit(["type": "device.path", "path": "relay"])
        await transport.emit(["type": "device.path", "path": "relay", "rttMs": 4])
        #expect(transport.declarations == [lan, relay])
        let declarations = transport.sent.filter { $0["type"] as? String == "device.features" }
        let features = try #require(declarations.first?["features"] as? [String])
        #expect(declarations.last?["features"] as? [String] == features)
        await transport.emit(initial.merging(["deviceFeatures": features, "dshDesktop": NSNull()]) { _, new in new })
        await transport.emit(["type": "device.path", "path": "p2p"])
        #expect(transport.declarations == [lan, relay])
        #expect(store.activePath == "p2p")
    }

    #if os(macOS)
    private static let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    // No synthetic ready, feature declaration or candidate injection: a real Relay and
    // HostService cut the old NIC and the phone's TCP socket while KCP is selected.
    @Test(.enabled(if: FileManager.default.fileExists(atPath: repo.appendingPathComponent("packages/host/dist/host-service.js").path)))
    func rehandshakeDeviceFeatureRouteRestoresOriginalKCP() async throws {
        let process = Process(), input = Pipe(), output = Pipe()
        process.currentDirectoryURL = Self.repo
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "packages/host/src/session-p2p-rehandshake.fixture.mjs"]
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        let transport = RelayTransport()
        let storage = MemorySecureStore()
        var store: OrbisStore?
        var report: [String: Any]?
        let reader = Task { @MainActor in
            for try await line in output.fileHandleForReading.bytes.lines {
                let message = try E2ECrypto.jsonObject(Data(line.utf8))
                guard let host = message["hostId"] as? String else { report = message; break }
                let device = try #require(message["deviceId"] as? String)
                let relay = RelayCredential(relayUrl: try #require(message["relayUrl"] as? String), deviceId: device, credential: device)
                storage.hosts = [HostPairing(hostId: host, hostName: "Mobile", hostPub: "test-key",
                    pskRoot: try #require(message["pskRoot"] as? String), relay: relay, lan: [])]
                store = OrbisStore(secure: storage, transport: transport, preferences: nil)
            }
        }
        defer {
            reader.cancel()
            transport.disconnect()
            try? input.fileHandleForWriting.close()
        }
        let deadline = ContinuousClock.now + .seconds(12)
        while report == nil && process.isRunning && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(store?.activePath == "p2p")
        let result = try #require(report)
        let events = try #require(result["events"] as? [String])
        #expect(try #require(result["elapsed"] as? Int) < 3600)
        #expect(events.last == "recovered")
        #expect(events.contains("filtered"))
        #expect(events.filter { ["initial-2", "confirmed-2", "candidates-2", "check", "nominate"].contains($0) }
            == ["initial-2", "confirmed-2", "candidates-2", "check", "nominate"])
        #expect(events.contains("kcp-up-2") && events.contains("kcp-down-2"))
        if let trace = ProcessInfo.processInfo.environment["ORBIS_REHANDSHAKE_REPORT"] {
            try JSONSerialization.data(withJSONObject: result).write(to: URL(fileURLWithPath: trace))
        }
    }
    #endif

    // Published Hosts can send translated labels; display names still follow the known wire kinds.
    @Test func agentExtensionsStayDormantByDefaultWhileRetainingSanitizedReducer() async throws {
        let offer: [String: Any] = ["hostFeatures": ["device.features", "agent.extensions.v1"], "dshDesktop": NSNull()]
        #expect(!mobileAgentExtensionsEnabled)
        #expect(!deviceAgentFeatures(offer).contains("agent.extensions.v1"))
        #expect(deviceAgentFeatures(offer, includeExtensions: true).contains("agent.extensions.v1"))
        #expect(!readyAdmitsAgentExtensions(offer))

        let (store, transport) = setup()
        let owner = store.activeConnection
        await transport.emit([
            "type": "device.ready",
            "runtimes": [],
            "dshDesktop": NSNull(),
            "hostFeatures": ["device.features", "agent.extensions.v1"],
            "deviceFeatures": [],
        ])
        #expect(!owner.agentExtensionsAvailable)
        #expect(!transport.sent.contains { $0["type"] as? String == "device.features" })
        #expect(!transport.sent.contains { $0["type"] as? String == "agent.extensions.read" })

        await transport.emit([
            "type": "device.ready",
            "runtimes": [],
            "dshDesktop": NSNull(),
            "hostFeatures": ["device.features", "agent.extensions.v1"],
            "deviceFeatures": ["agent.extensions.v1"],
        ])
        #expect(owner.agentExtensionsAvailable)
        let initialReadId = try #require(transport.sent.last { $0["type"] as? String == "agent.extensions.read" }?["requestId"] as? String)
        #expect(owner.agentExtensionsRequestId == initialReadId)

        func makeSnapshot(_ revision: Int, mcpState: String = "synced", skillState: String = "drifted") -> [String: Any] {
            [
                "revision": revision,
                "skillDeployMode": "auto",
                "targets": [[
                    "target": "claude",
                    "installed": true,
                    "remote": false,
                    "supportsMcp": true,
                    "supportsSkills": true,
                    "mcpReloadEffect": "next_session",
                    "skillReloadEffect": "next_session",
                ]],
                "skills": [[
                    "id": "code-review",
                    "directory": "code-review",
                    "name": "Code Review",
                    "source": "manual",
                    "targets": [["target": "claude", "enabled": true, "state": skillState]],
                ]],
                "mcpServers": [
                    [
                        "id": "ctx7",
                        "name": "Context7",
                        "transport": "stdio",
                        "endpointSummary": "stdio: npx",
                        "envKeys": ["CTX7_API_KEY"],
                        "headerKeys": [],
                        "source": "cc-switch",
                        "targets": [["target": "claude", "enabled": true, "state": mcpState]],
                    ],
                    [
                        "id": "node_repl",
                        "name": "node_repl",
                        "transport": "stdio",
                        "endpointSummary": "node_repl",
                        "envKeys": [],
                        "headerKeys": [],
                        "source": "cc-switch",
                        "origin": "builtin",
                        "targets": [["target": "claude", "enabled": true, "state": "drifted"]],
                    ],
                ],
                "unmanaged": [
                    [
                        "kind": "skill",
                        "target": "openclaw",
                        "id": "local-helper",
                        "name": "Local Helper",
                    ],
                    [
                        "kind": "skill",
                        "target": "codex",
                        "id": "skill-creator",
                        "name": "Skill Creator",
                        "origin": "builtin",
                    ],
                ],
            ]
        }

        await transport.emit(["type": "agent.extensions.snapshot", "requestId": initialReadId, "snapshot": makeSnapshot(4)])
        #expect(owner.agentExtensionsRequestId == nil)
        #expect(owner.agentExtensionsSnapshot?.revision == 4)
        #expect(owner.agentExtensionsSnapshot?.driftedCount == 1)
        #expect(owner.agentExtensionsSnapshot?.builtinCount == 2)
        #expect(owner.agentExtensionsSnapshot?.mcpServers.first?.origin == "user")
        #expect(owner.agentExtensionsSnapshot?.mcpServers.last?.origin == "builtin")
        #expect(owner.agentExtensionsSnapshot?.mcpServers.first?.envKeys == ["CTX7_API_KEY"])
        #expect(owner.agentExtensionsSnapshot?.unmanaged.first?.target == "openclaw")

        // Stale broadcast must not regress revision
        await transport.emit(["type": "agent.extensions.snapshot", "snapshot": makeSnapshot(2)])
        #expect(owner.agentExtensionsSnapshot?.revision == 4)

        // Toggle MCP sends expectedRevision = 4
        owner.toggleExtensionMcp(serverId: "ctx7", target: "claude", enabled: false)
        let toggleMsg = try #require(transport.sent.last { $0["type"] as? String == "agent.extensions.mcp.toggle" })
        #expect(toggleMsg["expectedRevision"] as? Int == 4)
        #expect(toggleMsg["serverId"] as? String == "ctx7")
        #expect(toggleMsg["enabled"] as? Bool == false)
        await transport.emit([
            "type": "agent.extensions.result",
            "requestId": toggleMsg["requestId"]!,
            "status": "applied",
            "snapshot": makeSnapshot(5, skillState: "drifted"),
        ])
        #expect(owner.agentExtensionsSnapshot?.revision == 5)
        #expect(owner.agentExtensionsRequestId == nil)

        // Resync sends expectedRevision = 5
        owner.resyncAgentExtensions(target: nil)
        let resyncMsg = try #require(transport.sent.last { $0["type"] as? String == "agent.extensions.resync" })
        #expect(resyncMsg["expectedRevision"] as? Int == 5)
        await transport.emit([
            "type": "agent.extensions.result",
            "requestId": resyncMsg["requestId"]!,
            "status": "conflict",
            "message": "扩展配置已在其他设备或桌面端更新，请刷新后重试",
            "snapshot": makeSnapshot(6, skillState: "synced"),
        ])
        #expect(owner.agentExtensionsSnapshot?.revision == 6)
        #expect(owner.agentExtensionsSnapshot?.driftedCount == 0)
        #expect(owner.agentExtensionsNotice == "扩展配置已在其他设备或桌面端更新，请刷新后重试")

        transport.state?(.offline, nil)
        #expect(!owner.agentExtensionsAvailable)
        #expect(owner.agentExtensionsSnapshot == nil)
    }

    @Test func agentExtensionsDualModeFilterSortsEnabledFirstAndSummarizesTargets() {
        let mcpItems = [
            AgentExtensionsSnapshotData.McpItem(
                id: "alpha",
                name: "Alpha MCP",
                transport: "stdio",
                endpointSummary: "npx alpha",
                envKeys: ["ALPHA_TOKEN"],
                headerKeys: [],
                description: "First server",
                source: "manual",
                origin: "user",
                targets: [
                    .init(target: "claude", enabled: false, state: "disabled", detail: nil),
                    .init(target: "codex", enabled: true, state: "drifted", detail: nil),
                ]
            ),
            AgentExtensionsSnapshotData.McpItem(
                id: "beta",
                name: "Beta Gateway",
                transport: "http",
                endpointSummary: "https://beta.example",
                envKeys: [],
                headerKeys: ["Authorization"],
                description: "Second server",
                source: "manual",
                origin: "user",
                targets: [
                    .init(target: "claude", enabled: true, state: "synced", detail: nil),
                    .init(target: "codex", enabled: false, state: "disabled", detail: nil),
                ]
            ),
            AgentExtensionsSnapshotData.McpItem(
                id: "node_repl",
                name: "Codex Builtin",
                transport: "stdio",
                endpointSummary: "node_repl",
                envKeys: [],
                headerKeys: [],
                description: "Builtin runtime",
                source: "cc-switch",
                origin: "builtin",
                targets: [
                    .init(target: "codex", enabled: true, state: "synced", detail: nil),
                ]
            ),
        ]

        let modeA = filterAndOrderMcpItems(mcpItems, showBuiltin: false, query: "", targetFilter: "")
        #expect(modeA.map(\.id) == ["alpha", "beta"])

        let modeBClaude = filterAndOrderMcpItems(mcpItems, showBuiltin: false, query: "", targetFilter: "claude")
        #expect(modeBClaude.map(\.id) == ["beta", "alpha"])

        let modeBCodex = filterAndOrderMcpItems(mcpItems, showBuiltin: true, query: "", targetFilter: "codex")
        #expect(modeBCodex.map(\.id) == ["alpha", "node_repl", "beta"])

        let searched = filterAndOrderMcpItems(mcpItems, showBuiltin: true, query: "alpha_token", targetFilter: "")
        #expect(searched.map(\.id) == ["alpha"])

        let alphaSummary = summarizeExtensionTargets(mcpItems[0].targets)
        #expect(alphaSummary.enabledTargets == ["codex"])
        #expect(alphaSummary.hasAttention)

        let betaSummary = summarizeExtensionTargets(mcpItems[1].targets)
        #expect(betaSummary.enabledTargets == ["claude"])
        #expect(!betaSummary.hasAttention)

        let skills = [
            AgentExtensionsSnapshotData.SkillItem(
                id: "deploy",
                directory: "deploy-helper",
                name: "Deploy Helper",
                description: "Release checklist",
                source: "local",
                origin: "user",
                targets: [.init(target: "pi", enabled: false, state: "disabled", detail: nil)]
            ),
            AgentExtensionsSnapshotData.SkillItem(
                id: "lint",
                directory: "lint-check",
                name: "Lint Check",
                description: "Static analysis",
                source: "local",
                origin: "user",
                targets: [.init(target: "pi", enabled: true, state: "synced", detail: nil)]
            ),
            AgentExtensionsSnapshotData.SkillItem(
                id: "sys",
                directory: "system-skill",
                name: "System Skill",
                description: "Built-in",
                source: "builtin",
                origin: "builtin",
                targets: [.init(target: "pi", enabled: true, state: "synced", detail: nil)]
            ),
        ]
        #expect(filterAndOrderSkillItems(skills, showBuiltin: false, query: "", targetFilter: "pi").map(\.id) == ["lint", "deploy"])
        #expect(filterAndOrderSkillItems(skills, showBuiltin: true, query: "deploy-helper", targetFilter: "").map(\.id) == ["deploy"])

        let unmanaged = [
            AgentExtensionsSnapshotData.UnmanagedItem(kind: "skill", target: "codex", itemId: "skill-creator", name: "Skill Creator", origin: "builtin", transport: nil, description: "Builtin"),
            AgentExtensionsSnapshotData.UnmanagedItem(kind: "skill", target: "openclaw", itemId: "browser", name: "Browser Helper", origin: "user", transport: nil, description: "Third party"),
        ]
        let userOnly = filterAndGroupUnmanagedItems(unmanaged, showBuiltin: false, query: "", targetFilter: "")
        #expect(userOnly.thirdParty.map(\.itemId) == ["browser"])
        #expect(userOnly.builtin.isEmpty)

        let allUnmanaged = filterAndGroupUnmanagedItems(unmanaged, showBuiltin: true, query: "", targetFilter: "")
        #expect(allUnmanaged.thirdParty.map(\.itemId) == ["browser"])
        #expect(allUnmanaged.builtin.map(\.itemId) == ["skill-creator"])
    }

    @Test func olderHostLabelsDoNotChangeDesktopProductNames() async throws {
        let (store, transport) = setup()
        await transport.emit(["type": "device.ready", "runtimes": [], "dshDesktop": NSNull(),
            "hostFeatures": ["device.features", "agent.enablement.v1"], "deviceFeatures": ["agent.enablement.v1"]])
        let read = try #require(transport.sent.last { $0["type"] as? String == "agent.enablement.read" }?["requestId"])
        let agents: [[String: Any]] = [
            ["kind": "codexDesktop", "label": "Codex 桌面版", "enabled": true],
            ["kind": "dshDesktop", "label": "DeepSeek 桌面版", "enabled": false],
            ["kind": "kimiCodeDesktop", "label": "Kimi Code 桌面版", "enabled": true],
            ["kind": "futureAgent", "label": "Future Agent", "enabled": false],
        ]
        await transport.emit(["type": "agent.enablement.snapshot", "requestId": read,
            "snapshot": ["revision": 1, "agents": agents]])
        let rows = store.activeConnection.agentEnablementRows
        #expect(rows.map(\.label) == ["Codex Desktop", "DeepSeek Desktop", "Kimi Code Desktop", "Future Agent"])
        #expect(rows.map(\.enabled) == [true, false, true, false])
    }

    @Test func agentEnablementWaitsForHostAndRejectsStaleSettings() async throws {
        let (store, transport) = setup()
        let owner = store.activeConnection
        await transport.ready([])
        #expect(!owner.agentEnablementAvailable)
        await transport.emit(["type": "device.ready", "runtimes": [], "dshDesktop": NSNull(),
            "hostFeatures": ["device.features", "agent.enablement.v1"], "deviceFeatures": ["agent.enablement.v1"]])
        let read = try #require(transport.sent.last { $0["type"] as? String == "agent.enablement.read" }?["requestId"])
        func snapshot(_ revision: Int, _ enabled: Bool) -> [String: Any] {
            ["revision": revision, "agents": [["kind": "futureAgent", "label": "Future Agent", "enabled": enabled]]]
        }
        await transport.emit(["type": "agent.enablement.snapshot", "requestId": read, "snapshot": snapshot(1, false)])
        #expect(owner.enabledAgentKinds == [])
        let oldCount = transport.sent.count
        owner.createSession(agentKind: "futureAgent", cwd: "/repo")
        #expect(transport.sent.count == oldCount)
        owner.setAgentEnabled("futureAgent", enabled: true, expectedRevision: 1)
        let write = try #require(transport.sent.last { $0["type"] as? String == "agent.enablement.write" })
        #expect(write["expectedRevision"] as? Int == 1)
        #expect(owner.agentEnablementRows.first?.enabled == false)
        await transport.emit(["type": "agent.enablement.result", "requestId": write["requestId"]!, "status": "applied", "snapshot": snapshot(2, true)])
        await transport.emit(["type": "agent.enablement.snapshot", "snapshot": snapshot(1, false)])
        #expect(owner.agentEnablementPending == nil)
        #expect(owner.agentEnablementRows.first?.enabled == true)
        #expect(owner.enabledAgentKinds == ["futureAgent"])
        transport.state?(.offline, nil)
        #expect(!owner.agentEnablementAvailable)
        #expect(owner.agentEnablementRows.isEmpty)
        #expect(owner.enabledAgentKinds == nil)
    }

    // AGENT-DIAL-01: correlated receipts settle presentation; a broadcast is immediately authoritative for policy.
    @Test func agentDialHoldsItsOwnPinAndDoesNotReplayAfterReconnect() async throws {
        let (store, transport) = setup()
        let owner = store.activeConnection
        let features = ["agent.enablement.v1", "agent.enablement.review.v1"]
        func ready() async {
            await transport.emit(["type": "device.ready", "runtimes": [], "dshDesktop": NSNull(),
                                  "hostFeatures": ["device.features"] + features, "deviceFeatures": features])
        }
        func snapshot(_ revision: Int, pi: Bool, codex: Bool) -> [String: Any] {
            ["revision": revision, "agents": [["kind": "pi", "label": "Pi", "enabled": pi], ["kind": "codex", "label": "Codex CLI", "enabled": codex]]]
        }
        await ready()
        let initialRead = try #require(owner.agentEnablementPending)
        await transport.emit(["type": "agent.enablement.snapshot", "requestId": initialRead, "snapshot": snapshot(1, pi: true, codex: false)])
        owner.setAgentEnabled("pi", enabled: false)
        let off = try #require(owner.agentEnablementPending)
        owner.setAgentEnabled("codex", enabled: true)
        #expect(owner.agentDialQueued("codex"))
        let applied = snapshot(2, pi: false, codex: false)
        await transport.emit(["type": "agent.enablement.snapshot", "snapshot": applied])
        #expect(owner.enabledAgentKinds == [])
        #expect(owner.agentDialVisualEnabled("pi", committed: false))
        #expect(owner.agentEnablementPending == off)
        await transport.emit(["type": "agent.enablement.result", "requestId": off, "status": "applied", "snapshot": applied])
        #expect(!owner.agentDialVisualEnabled("pi", committed: false))
        #expect(owner.agentDialNotice?.revision == 2)
        let enable = try #require(transport.sent.last { $0["type"] as? String == "agent.enablement.write" })
        #expect(enable["kind"] as? String == "codex")
        #expect(enable["expectedRevision"] as? Int == 2)
        owner.setAgentEnabled("pi", enabled: true, expectedRevision: 2)
        #expect(owner.agentDialQueued("pi"))
        transport.state?(.offline, nil)
        #expect(!owner.agentDialCanEdit && owner.agentDialQueue.isEmpty && owner.enabledAgentKinds == nil)
        #expect(owner.agentDialCached?.count == 2)
        await ready()
        let reread = try #require(owner.agentEnablementPending)
        let recovered = snapshot(3, pi: false, codex: true)
        await transport.emit(["type": "agent.enablement.result", "requestId": enable["requestId"]!, "status": "applied", "snapshot": recovered])
        #expect(owner.agentEnablementRevision == nil)
        #expect(!owner.agentDialCanEdit)
        await transport.emit(["type": "agent.enablement.snapshot", "requestId": reread, "snapshot": recovered])
        #expect(owner.agentDialCanEdit && owner.enabledAgentKinds == ["codex"])
        #expect(transport.sent.filter { $0["type"] as? String == "agent.enablement.write" }.count == 2)
    }

    @Test func lateAppliedReceiptCannotMoveThePolicyBehindANewerBroadcast() async throws {
        let (store, transport) = setup()
        let owner = store.activeConnection
        let features = ["agent.enablement.v1", "agent.enablement.review.v1"]
        await transport.emit(["type": "device.ready", "runtimes": [], "dshDesktop": NSNull(),
                              "hostFeatures": ["device.features"] + features, "deviceFeatures": features])
        let read = try #require(owner.agentEnablementPending)
        func snapshot(_ revision: Int, _ pi: Bool) -> [String: Any] {
            ["revision": revision, "agents": [["kind": "pi", "label": "Pi", "enabled": pi]]]
        }
        await transport.emit(["type": "agent.enablement.snapshot", "requestId": read, "snapshot": snapshot(1, true)])
        owner.setAgentEnabled("pi", enabled: false)
        let write = try #require(owner.agentEnablementPending)
        await transport.emit(["type": "agent.enablement.snapshot", "snapshot": snapshot(3, true)])
        #expect(owner.agentDialVisualEnabled("pi", committed: true))
        await transport.emit(["type": "agent.enablement.result", "requestId": write, "status": "applied", "snapshot": snapshot(2, false)])
        #expect(owner.enabledAgentKinds == ["pi"])
        #expect(owner.agentDialVisualEnabled("pi", committed: true))
        #expect(owner.agentDialNotice?.status == "conflict")
    }

    // AGENT-DIAL-01: a review holds the queue, and its approved write goes first at the reviewed revision.
    @Test func agentDialReviewIsScopedAndQueuedFirst() async throws {
        let (store, transport) = setup()
        let owner = store.activeConnection
        let features = ["agent.enablement.v1", "agent.enablement.review.v1"]
        await transport.emit(["type": "device.ready", "runtimes": [], "dshDesktop": NSNull(),
                              "hostFeatures": ["device.features"] + features, "deviceFeatures": features])
        let read = try #require(owner.agentEnablementPending)
        func snapshot(_ revision: Int) -> [String: Any] {
            ["revision": revision, "agents": [["kind": "pi", "label": "Pi", "enabled": true], ["kind": "codex", "label": "Codex CLI", "enabled": false]]]
        }
        await transport.emit(["type": "agent.enablement.snapshot", "requestId": read, "snapshot": snapshot(1)])
        owner.setAgentEnabled("pi", enabled: false)
        let write = try #require(owner.agentEnablementPending)
        owner.setAgentEnabled("codex", enabled: true)
        let token = String(repeating: "a", count: 64)
        await transport.emit(["type": "agent.enablement.review", "requestId": write,
                              "review": ["kind": "pi", "revision": 1, "token": token, "total": 1, "sessions": ["Working"]]])
        let review = try #require(owner.agentDialReview)
        #expect(review.sessions == ["Working"])
        #expect(owner.agentEnablementPending == nil && owner.agentDialQueued("codex"))
        owner.setAgentEnabled("pi", enabled: false, review: review)
        let confirmed = try #require(transport.sent.last { $0["type"] as? String == "agent.enablement.write" })
        #expect(confirmed["kind"] as? String == "pi" && confirmed["review"] as? String == token)
        #expect(confirmed["confirmDisable"] == nil)
        await transport.emit(["type": "agent.enablement.result", "requestId": confirmed["requestId"]!, "status": "conflict", "snapshot": snapshot(2)])
        #expect(owner.agentDialReview == nil && owner.enabledAgentKinds == ["pi"])
        #expect(transport.sent.last { $0["type"] as? String == "agent.enablement.write" }?["kind"] as? String == "codex")
    }

    @Test func pathAnnouncementsUpdateLatencyAndDisconnectClearsTheSample() async {
        let (store, transport) = setup()
        transport.state?(.secured, nil)
        await transport.emit(["type": "device.path", "path": "lan", "rttMs": 8])
        #expect(store.pathRTT == 8)
        await transport.emit(["type": "device.path", "path": "relay", "rttMs": 42])
        #expect(store.activePath == "relay")
        #expect(store.pathRTT == 42)
        await transport.emit(["type": "device.path", "path": "relay"])
        #expect(store.pathRTT == nil)
        await transport.emit(["type": "device.path", "path": "relay", "rttMs": 37])
        transport.state?(.offline, nil)
        #expect(store.pathRTT == nil)
    }

    @Test func obsoletePathOrderIsNeverSentAfterAuthenticatedReady() async throws {
        let key = "orbis-settings-test-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: key))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(key)
        defer { preferences.removePersistentDomain(forName: key); try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport()
        preferences.set(["relay", "lan"], forKey: "orbis.pathPreference")
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, autoConnect: false, preferences: preferences, transferRoot: root)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        #expect(transport.sent.isEmpty)
        store.connect(hostId: "host-1")
        await transport.ready([])
        #expect(!transport.sent.contains { $0["type"] as? String == "device.pathPreference" })
        await transport.emit(["type": "device.path", "protocolVersion": orbisProtocolVersion, "path": "lan"])
        await transport.emit(["type": "device.path", "protocolVersion": orbisProtocolVersion, "path": "unsupported"])
        #expect(store.activePath == "lan")
    }

    @Test func directoryProviderFactsRequireCurrentAuthenticatedRequest() async throws {
        let (store, transport) = setup()
        await transport.ready([])
        let id = try #require(transport.sent.last { $0["type"] as? String == "session.list" }?["requestId"] as? String)
        await transport.emit(["type": "session.list.result", "requestId": "old", "sessions": [],
                        "currentProviders": [["agentKind": "codex", "provider": "wrong"]]])
        #expect(store.currentProviders.isEmpty)
        await transport.emit(["type": "session.list.result", "requestId": id, "sessions": [],
                        "currentProviders": [["agentKind": "codex", "provider": "native-a"]]], channel: nil)
        #expect(store.currentProviders.isEmpty)
        await transport.emit(["type": "session.list.result", "requestId": id, "sessions": [],
                        "currentProviders": [["agentKind": "codex", "provider": "native-a"]]])
        var session = SessionSummary(sessionId: "different", cwd: "/repo", createdAt: 0, modifiedAt: 0, messageCount: 1, agentKind: "codex")
        session.modelProvider = "native-b"
        #expect(store.providerMismatch(session)?.contains("native-b") == true)
        store.activate(session)
        #expect(!transport.sent.contains { $0["type"] as? String == "session.activate" })
        #expect(store.connection == .secured)
    }
    /// Host 的 runtime 元数据没有 agentKind：Codex / DeepSeek 进程不能被显示成 Pi。
    @Test func runtimeAgentKindIsResolvedWithoutHostField() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("codex:thread-1", session: "thread-1"), runtime("dsh:web-2", session: "dsh:web-2"), runtime("6f0d-pi", session: "pi-session")])
        let kinds = { store.runtimes.map { store.agentKind($0) } }
        #expect(kinds() == ["codex", "dsh", nil])
        let id = try #require(transport.sent.last { $0["type"] as? String == "session.list" }?["requestId"] as? String)
        await transport.emit(["type": "session.list.result", "requestId": id, "sessions": [
            ["sessionId": "pi-session", "cwd": "/repo", "createdAt": 0, "modifiedAt": 0, "messageCount": 1, "agentKind": "pi"]
        ]])
        #expect(kinds() == ["codex", "dsh", "pi"])
    }
    private func runtime(_ id: String, session: String? = nil) -> [String: Any] {
        ["runtimeId": id, "name": "Agent \(id)", "cwd": "/repo", "status": "idle", "sessionId": session ?? "session-\(id)"]
    }
    private func message(_ id: String, text: String) -> [String: Any] {
        ["messageId": id, "role": "assistant", "timestamp": 100, "content": [["type": "text", "text": text]]]
    }
    private func snapshot(_ sync: [String: Any], text: String) -> [String: Any] {
        ["type": "session.snapshot", "sessionId": sync["sessionId"]!, "syncId": sync["syncId"]!, "mode": "replace",
         "display": ["entries": [["message": message(text, text: text)]]]]
    }
    @Test func downloadBrowserPathIsRememberedPerSelectedHost() throws {
        let suiteName = "orbis-download-browser-tests-\(UUID().uuidString)"
        let preferences = try #require(UserDefaults(suiteName: suiteName))
        defer { preferences.removePersistentDomain(forName: suiteName) }
        let first = DownloadBrowserPathStore(preferences: preferences)
        let second = DownloadBrowserPathStore(preferences: preferences)

        #expect(first.path(hostId: "host-1") == nil)
        first.remember("/Users/test/build", hostId: "host-1")
        #expect(second.path(hostId: "host-1") == "/Users/test/build")
        #expect(second.path(hostId: "host-2") == nil)
        second.remember("D:\\work", hostId: "host-2")
        #expect(first.path(hostId: "host-1") == "/Users/test/build")
        #expect(first.path(hostId: "host-2") == "D:\\work")
        second.remove(hostId: "host-1")
        #expect(first.path(hostId: "host-1") == nil)
    }

    /// FILE-BROWSER-02: only a successful listing on its original Host updates the next opening,
    /// including when the app's store is rebuilt from its persisted preferences.
    @Test func downloadBrowserReopensLastSuccessfulDirectoryWithoutMixingHostsOrPickers() async throws {
        let key = "orbis-download-resume-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: key))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(key)
        defer { preferences.removePersistentDomain(forName: key); try? FileManager.default.removeItem(at: root) }
        let secure = MemorySecureStore(), first = TestTransport(), second = TestTransport()
        secure.hosts.append(HostPairing(hostId: "host-2", hostName: "Second", hostPub: "second-public",
            pskRoot: Base64URL.encode(Data(repeating: 2, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "device-2", credential: "test-only"), lan: []))
        let store = OrbisStore(secure: secure, autoConnect: false, preferences: preferences, transferRoot: root,
            transportFactory: { $0.hostId == "host-1" ? first : second })
        first.drain = { [weak store] in await store?.waitForPendingEvents() }; second.drain = first.drain
        let paths = DownloadBrowserPathStore(preferences: preferences)

        func request(_ transport: TestTransport, path: String?) throws -> String {
            let request = try #require(transport.sent.last { $0["type"] as? String == "session.browse" })
            #expect(request["path"] as? String == path)
            #expect(Set(request.keys) == (path == nil ? ["type", "protocolVersion", "requestId"] : ["type", "protocolVersion", "requestId", "path"]))
            return try #require(request["requestId"] as? String)
        }
        func listing(_ id: String, path: String) -> [String: Any] {
            ["type": "session.browse.result", "requestId": id, "path": path, "entries": []]
        }

        store.connect(hostId: "host-1"); await first.ready([])
        let owner = store.activeConnection
        owner.openDownloadBrowser()
        let rootRead = try request(first, path: nil)
        await first.emit(listing(rootRead, path: ""))
        owner.browseDownloadDirectory("/tmp/../build output")
        let jump = try request(first, path: "/tmp/../build output")
        await first.emit(listing(jump, path: "/build output"))
        #expect(paths.path(hostId: "host-1") == "/build output")

        owner.browseDownloadDirectory("/unreadable")
        let failed = try request(first, path: "/unreadable")
        // Wrong request, missing fields, and an already rejected request must not settle the browse.
        await first.emit(listing(jump, path: "/late"))
        await first.emit(["type": "session.browse.result", "requestId": failed, "entries": []])
        #expect(owner.browse?.loading == true)
        await first.emit(["type": "protocol.error", "requestId": failed, "code": "session_request_failed", "message": "目录不可读"])
        await first.emit(listing(failed, path: "/late"))
        #expect(owner.browse?.error == "目录不可读")
        #expect(paths.path(hostId: "host-1") == "/build output")

        owner.dismissDownloadBrowser()
        owner.openDownloadBrowser()
        let reopening = try request(first, path: "/build output")
        store.connect(hostId: "host-2"); await second.ready([])
        let otherOwner = store.activeConnection
        otherOwner.openDownloadBrowser()
        let secondRoot = try request(second, path: nil)
        await first.emit(listing(reopening, path: "/late-on-first"))
        #expect(paths.path(hostId: "host-1") == "/build output")
        #expect(paths.path(hostId: "host-2") == nil)
        await second.emit(listing(secondRoot, path: ""))
        otherOwner.browseDownloadDirectory("D:\\work")
        let secondJump = try request(second, path: "D:\\work")
        await second.emit(listing(secondJump, path: "D:\\work"))

        store.selectHost("host-1")
        owner.browseDownloadDirectory("/Projects/orbis", rememberPath: false)
        let mentionBrowse = try request(first, path: "/Projects/orbis")
        await first.emit(listing(mentionBrowse, path: "/Projects/orbis"))
        #expect(owner.browse?.path == "/Projects/orbis")
        #expect(paths.path(hostId: "host-1") == "/build output")

        owner.browseDirectory("/new-session")
        let workspace = try request(first, path: "/new-session")
        await first.emit(listing(workspace, path: "/new-session"))
        owner.dismissDownloadBrowser() // A closing downloads sheet must not clear the workspace picker.
        #expect(owner.workDirectoryBrowse?.path == "/new-session")
        #expect(paths.path(hostId: "host-1") == "/build output")
        first.acceptsSends = false
        owner.browseDownloadDirectory("/not-sent")
        #expect(owner.browse?.loading == false)
        #expect(paths.path(hostId: "host-1") == "/build output")

        let afterRestart = TestTransport()
        let restored = OrbisStore(secure: secure, transport: afterRestart, autoConnect: false,
            preferences: try #require(UserDefaults(suiteName: key)), transferRoot: root)
        afterRestart.drain = { [weak restored] in await restored?.waitForPendingEvents() }
        restored.connect(hostId: "host-1"); await afterRestart.ready([])
        restored.activeConnection.openDownloadBrowser()
        _ = try request(afterRestart, path: "/build output")
        restored.unpair(hostId: "host-1"); await restored.waitForPendingEvents()
        #expect(paths.path(hostId: "host-1") == nil)
        #expect(paths.path(hostId: "host-2") == "D:\\work")
    }

    private func setup() -> (OrbisStore, TestTransport) {
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        return (store, transport)
    }

    /// A staged permission choice must stay local if current facts invalidate it;
    /// only a command accepted by the transport may dismiss the editing sheet.
    @Test func stagedPermissionSubmissionRechecksLiveFactsAndReportsAcceptance() async {
        func facts(disabled: Bool = false, includesProposed: Bool = true) -> [String: Any] {
            var setting: [String: Any] = ["id": "sandbox", "label": "文件范围", "currentValue": "read-only",
                "options": (includesProposed ? ["read-only", "workspace-write"] : ["read-only"]).map { ["value": $0, "label": $0] }]
            if disabled { setting["disabledReason"] = "当前权限不可调整" }
            return ["summary": "只读", "details": "当前会话的权限", "tone": "restricted", "settings": [setting]]
        }
        let (store, transport) = setup()
        var current = runtime("a"); current["permissionManagement"] = facts()
        await transport.ready([current])
        #expect(store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(!store.canUpdatePermission(settingId: "missing", value: "workspace-write"))

        await transport.event(["type": "runtime.metadata", "metadata": ["permissionManagement": facts(disabled: true)]], sequence: 1, channel: "ctl")
        #expect(!store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(!store.updatePermission(settingId: "sandbox", value: "workspace-write"))
        await transport.event(["type": "runtime.metadata", "metadata": ["permissionManagement": facts(includesProposed: false)]], sequence: 2, channel: "ctl")
        #expect(!store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(!store.updatePermission(settingId: "sandbox", value: "workspace-write"))
        await transport.event(["type": "runtime.metadata", "metadata": ["permissionManagement": facts(), "status": "running"]], sequence: 3, channel: "ctl")
        // S51 / SC73: native running and pending approvals do not forbid selecting subsequent settings.
        #expect(store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        await transport.event(["type": "runtime.metadata", "metadata": ["status": "idle"]], sequence: 4, channel: "ctl")
        let request: [String: Any] = ["runtimeId": "a", "requestId": "approval", "extensionId": "test", "kind": "confirm",
            "title": "允许操作？", "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + 60000]
        await transport.event(["type": "interaction.requested", "request": request], sequence: 5, channel: "ctl")
        #expect(store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        await transport.event(["type": "interaction.resolved", "requestId": "approval", "source": "remote"], sequence: 6, channel: "ctl")
        #expect(store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        transport.acceptsSends = false
        #expect(!store.updatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(store.pendingActionIds.isEmpty)
        transport.acceptsSends = true
        #expect(store.updatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(!store.canUpdatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(!store.updatePermission(settingId: "sandbox", value: "workspace-write"))
        #expect(transport.sent.compactMap { $0["command"] as? [String: Any] }.filter { $0["type"] as? String == "permissions.update" }.count == 1)
    }

    @Test func switchingRuntimesKeepsTheirOwnMessagesAndLoadsSelectedPreview() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a"), runtime("b")])
        #expect(transport.syncCommands.count == 1)
        let first = try #require(transport.syncCommands.last)
        await transport.event(snapshot(first, text: "History A"))
        #expect(store.messages.map(\.text) == ["History A"])
        store.selectRuntime("b")
        #expect(store.messages.isEmpty)
        await transport.event(snapshot(try #require(transport.syncCommands.last), text: "History B"), runtimeId: "b")
        // A message arriving for the background runtime is cached, not discarded.
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "source": ["epoch": "fixture", "seq": 2, "ready": true], "live": ["complete": true, "messages": [["message": message("new-a", text: "Live A")]]]], sequence: 2)
        #expect(store.messages.map(\.text) == ["History B"])
        store.selectRuntime("a")
        #expect(store.messages.map(\.text) == ["History A", "Live A"])
        #expect(store.isSyncing)
        #expect(transport.syncCommands.count == 3)
    }

    @Test func snapshotsAreAcknowledgedAndOldSessionsCannotReplaceNewOnes() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        let stale = try #require(transport.syncCommands.last)
        await transport.event(["type": "runtime.metadata", "metadata": ["sessionId": "new-session"]], sequence: 1, channel: "ctl")
        #expect(store.selectedRuntime?.name == "Agent a")
        #expect(store.selectedRuntime?.sessionId == "new-session")
        await transport.event(snapshot(stale, text: "stale"), sequence: 1)
        #expect(store.messages.isEmpty)
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
        let current = try #require(transport.syncCommands.last)
        await transport.event(snapshot(current, text: "current"), sequence: 2)
        #expect(store.messages.map(\.text) == ["current"])
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "applied")
        #expect(!store.isSyncing)
    }

    @Test func sequencesAreIndependentPerChannelAndResetAfterReconnect() async {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        await transport.event(["type": "message.started", "message": message("m", text: "Hello")], sequence: 1)
        #expect(store.streamingMessageIds == ["m"])
        await transport.event(["type": "runtime.status", "status": "running"], sequence: 10, channel: "ctl")
        await transport.event(["type": "message.delta", "messageId": "m", "delta": " world"], sequence: 2)
        await transport.event(["type": "message.delta", "messageId": "m", "delta": " duplicate"], sequence: 2)
        #expect(store.messages.first?.text == "Hello world")
        transport.state?(.connecting, nil)
        await transport.ready([runtime("a")])
        await transport.event(["type": "message.finished", "message": message("m", text: "After restart")], sequence: 1)
        #expect(store.messages.first?.text == "After restart")
        #expect(store.streamingMessageIds.isEmpty)
    }

    @Test func deltasCanArriveBeforeStartedAndRespectContentIndices() async {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        await transport.event(["type": "message.delta", "messageId": "m", "contentType": "thinking", "contentIndex": 1, "delta": "Reasoning"], sequence: 1)
        await transport.event(["type": "message.delta", "messageId": "m", "contentType": "text", "contentIndex": 2, "delta": "Answer"], sequence: 2)
        await transport.event(["type": "message.delta", "messageId": "m", "contentType": "text", "contentIndex": 2, "delta": " continues"], sequence: 3)
        #expect(store.messages.count == 1)
        #expect(store.messages.first?.content[2].text == "Answer continues")
    }

    @Test func sentMessagesShowImmediatelyAndReconcileByHostDeclaredIdentity() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        transport.acceptsSends = false
        #expect(!store.sendMessage("keep this draft"))
        #expect(store.messages.isEmpty)
        #expect(store.pendingSends.isEmpty)
        transport.acceptsSends = true
        #expect(!store.sendMessage("/unsupported"))
        #expect(store.activeConnection.composerError("a") != nil)
        #expect(store.sendMessage("valid message"))

        let sent = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })
        let command = try #require(sent["command"] as? [String: Any])
        let clientId = try #require(command["messageId"] as? String)
        // ADR-0049: the local row is visible before any Host event.
        #expect(store.messages.map(\.messageId) == [clientId])
        #expect(store.pendingSends.item(clientId)?.state == .sending)
        await transport.event(["type": "command.result", "commandId": sent["commandId"]!, "ok": true, "status": "success"], sequence: 1)
        #expect(store.pendingSends.item(clientId)?.state == .accepted)
        #expect(store.activeConnection.objectError("a") == nil, "a successful new send resolves the composer validation error")

        // Pi assigns a different streaming ID and declares the phone send with clientMessageId.
        await transport.event(["type": "message.started", "message": [
            "messageId": "host-message-id", "role": "user", "timestamp": 100, "clientMessageId": clientId,
            "content": [["type": "text", "text": "valid message"]],
        ]], sequence: 2)
        #expect(store.messages.map(\.messageId) == ["host-message-id"])
        #expect(store.pendingSends.isEmpty)
        await transport.event(["type": "message.finished", "message": [
            "messageId": "host-message-id", "role": "user", "timestamp": 100,
            "content": [["type": "text", "text": "valid message"]],
        ]], sequence: 3)
        #expect(store.messages.map(\.text) == ["valid message"])

        // Codex returns the App id as the live id.
        #expect(store.sendMessage("codex message"))
        let codexSend = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })
        let codexCommand = try #require(codexSend["command"] as? [String: Any])
        let codexMessageId = try #require(codexCommand["messageId"] as? String)
        #expect(store.messages.map(\.messageId) == ["host-message-id", codexMessageId])
        await transport.event(["type": "message.started", "message": [
            "messageId": codexMessageId, "role": "user", "timestamp": 101,
            "content": [["type": "text", "text": "codex message"]],
        ]], sequence: 4)
        #expect(store.messages.map(\.text) == ["valid message", "codex message"])
        #expect(store.pendingSends.isEmpty)

        // Identical text without a declared identity is a different message, never the local row.
        #expect(store.sendMessage("valid message"))
        let third = try #require((transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })?["command"] as? [String: Any])
        let thirdId = try #require(third["messageId"] as? String)
        await transport.event(["type": "message.finished", "message": [
            "messageId": "another-real-message", "role": "user", "timestamp": 102,
            "content": [["type": "text", "text": "valid message"]],
        ]], sequence: 5)
        #expect(store.messages.map(\.messageId) == ["host-message-id", codexMessageId, thirdId, "another-real-message"])
    }

    @Test func rejectedSendStaysVisibleAndCanBeRestoredOrResent() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        #expect(store.sendMessage("busy now"))
        let sent = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })
        let id = try #require((sent["command"] as? [String: Any])?["messageId"] as? String)
        await transport.event(["type": "command.result", "commandId": sent["commandId"]!, "ok": false, "status": "failure", "error": "runtime_busy"])
        #expect(store.pendingSends.item(id)?.state == .failed("会话正在运行，请选择插入或完成后发送"))
        #expect(store.errorMessage == nil, "the failure is shown on the row, not as a global banner")
        #expect(store.messages.map(\.messageId) == [id])

        #expect(store.resendPendingSend(id))
        let resent = try #require((transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })?["command"] as? [String: Any])
        let newId = try #require(resent["messageId"] as? String)
        #expect(newId != id)
        #expect(store.pendingSends.items.map(\.messageId) == [newId])

        transport.state?(.connecting, nil)
        #expect(store.pendingSends.item(newId)?.state == .unconfirmed)
        #expect(store.restorePendingSend(newId) == "busy now")
        #expect(store.pendingSends.isEmpty)
    }

    @Test func commandFailuresDoNotMarkTheSecureConnectionBroken() async {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        await transport.emit(["type": "protocol.error", "commandId": "command-1", "code": "busy", "message": "Agent busy"])
        #expect(store.connection == .secured)
        #expect(store.errorMessage == nil) // SC94: an unknown command has no visible owner.
    }

    // SC96: a correlated Host version refusal is final for its operation even
    // though Host keeps the encrypted connection open and the version banner remains.
    @Test func correlatedVersionRefusalFailsTheSendAndKeepsTheBanner() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        #expect(store.sendMessage("keep the failed sentence"))
        let sent = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "user_message" })
        let messageId = try #require((sent["command"] as? [String: Any])?["messageId"] as? String)
        await transport.emit(["type": "protocol.error", "commandId": sent["commandId"]!, "code": "protocol_version_mismatch", "message": "仅支持已实现的协议 18 / 19"])
        #expect(store.pendingSends.item(messageId)?.state == .failed("仅支持已实现的协议 18 / 19"))
        #expect(store.feedback.banner?.action == .update)
        #expect(store.connection == .secured)
    }

    // SC96: close is ledger-owned; a connection banner cannot replace its receipt.
    @Test func correlatedVersionRefusalSettlesTheLedgerOperation() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [["name": "quit", "source": "builtin"]]]])
        #expect(store.activeConnection.closeRuntimes(["a"]) == ["a"])
        let command = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["name"] as? String == "quit" })
        await transport.emit(["type": "protocol.error", "commandId": command["commandId"]!, "code": "protocol_version_mismatch", "message": "仅支持已实现的协议 18 / 19"])
        #expect(store.activeConnection.closingRuntimeIds.isEmpty)
        #expect(store.activeConnection.objectError("a") != nil)
        #expect(store.feedback.banner?.action == .update)
    }

    // SC96: a known reader reply can lose its owner before device.ready or during
    // reconnect. Only a genuinely unknown top-level type signals a version defect.
    @Test func unownedKnownStateRepliesStayDiagnosticBeforeReadyAndDuringReconnect() async throws {
        let (store, transport) = setup()
        for type in ["provider.subscription.result", "provider.result", "provider.changed", "diagnostics.page", "agent.state.range.page"] {
            await transport.emit(["type": type])
            #expect(store.feedback.banner == nil, "known reply before ready: \(type)")
        }
        await transport.ready([runtime("a")])
        transport.state?(.connecting, nil)
        for scope in ["host", "agent", "device", "retired-scope"] {
            await transport.emit(["type": "agent.state.snapshot", "requestId": "retired", "scope": scope])
            #expect(store.feedback.banner == nil, "known snapshot during reconnect: \(scope)")
        }
        await transport.emit(["type": "unknown.state.reply"])
        #expect(store.feedback.banner?.action == .update)
    }

    // SC97: editor validation belongs to the composer, not runtime cards or the
    // directory. Editing clears that validation without requiring another send.
    @Test func composerValidationDoesNotBecomeARuntimeOperationFailure() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        #expect(!store.sendMessage("/unsupported"))
        #expect(ChatScreenSnapshot(store: store).inputError == L10n.tr("请从命令菜单选择斜杠命令。"))
        #expect(store.activeConnection.objectError("a") == nil)
        #expect(store.activeConnection.sessionOperationErrors.isEmpty)
        store.activeConnection.editDraft("fixed", for: try #require(store.selectedRuntime))
        #expect(ChatScreenSnapshot(store: store).inputError == nil)
    }

    // FEEDBACK-POSITION-01: a picker failure belongs to its initiating composer, never Downloads or the next session.
    @Test func attachmentPickerFailureStaysInItsComposer() async {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        let actions = ChatSessionActions(store: store, target: .capture(store))
        let reason = L10n.tr("无法读取所选照片")
        actions.uploadFailed(reason)
        #expect(ChatScreenSnapshot(store: store).inputError == reason)
        #expect(store.activeConnection.transfers.error == nil)
        store.selectRuntime("b")
        actions.uploadFailed("stale result")
        #expect(ChatScreenSnapshot(store: store).inputError == nil)
        store.selectRuntime("a")
        #expect(ChatScreenSnapshot(store: store).inputError == reason)
    }

    @Test func activatingAnOnlineSessionDoesNotLaunchADuplicateRuntime() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a"), runtime("b")])
        let session = SessionSummary(sessionId: "session-b", name: "B", cwd: "/repo", firstMessage: nil,
            createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: "pi", archived: false)
        store.activate(session)
        #expect(store.selectedRuntimeId == "b")
        #expect(!transport.sent.contains { $0["type"] as? String == "session.activate" })
    }

    @Test func oldConnectionCallbacksAndPlaintextHostStateAreIgnored() async {
        let (store, transport) = setup()
        let oldReceiver = transport.receive
        store.reconnectSelectedHost()
        oldReceiver?(["type": "device.ready", "runtimes": [runtime("old")]], "ctl")
        #expect(store.runtimes.isEmpty)
        await transport.emit(["type": "device.ready", "runtimes": [runtime("untrusted")]], channel: nil)
        #expect(store.runtimes.isEmpty)
        await transport.ready([runtime("a")])
        #expect(store.selectedRuntimeId == "a")
    }

    @Test func onlyUnfinishedLiveAssistantMessagesEnableStreaming() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        let sync = try #require(transport.syncCommands.last)
        var initial = snapshot(sync, text: "History")
        var user = message("user", text: "Question")
        user["role"] = "user"
        initial["live"] = ["complete": true, "messages": [
            ["message": message("live", text: "Reply"), "finished": false],
            ["message": message("done", text: "Finished reply"), "finished": true],
            ["message": user, "finished": false]
        ]]
        await transport.event(initial)
        #expect(store.streamingMessageIds == ["live"])
        // Completion can change only metadata, with no new text to trigger a view update.
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1,
            "source": ["epoch": "fixture", "seq": 2, "ready": true],
            "live": ["complete": true, "messages": [
                ["message": message("live", text: "Reply"), "finished": true]
            ]]], sequence: 2)
        #expect(store.messages.map(\.text) == ["History", "Reply"])
        #expect(store.streamingMessageIds.isEmpty)
    }

    @Test func claudeStepHandoffPreservesIdenticalTextFromTheNextTurn() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        var initial = snapshot(try #require(transport.syncCommands.last), text: "History")
        initial["live"] = ["complete": true, "messages": [["message": message("turn:0", text: "Same reply"), "finished": false]]]
        await transport.event(initial)
        #expect(store.messages.map(\.text) == ["History", "Same reply"])
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1,
            "source": ["epoch": "fixture", "seq": 2, "ready": true],
            "display": ["entries": [["entryId": "native-1", "message": message("native-1", text: "Same reply")]]],
            "live": ["complete": true, "messages": [["message": message("next:0", text: "Same reply"), "finished": false]]]], sequence: 2)
        #expect(store.messages.map(\.text) == ["History", "Same reply", "Same reply"])
        #expect(store.messages.filter { $0.text == "Same reply" }.count == 2)
        #expect(store.streamingMessageIds == ["next:0"])
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 2,
            "source": ["epoch": "fixture", "seq": 3, "ready": true],
            "display": ["entries": [["entryId": "native-2", "message": message("native-2", text: "Same reply")]]],
            "live": ["complete": true, "messages": []]], sequence: 3)
        #expect(store.messages.map(\.text) == ["History", "Same reply", "Same reply"])
        #expect(store.streamingMessageIds.isEmpty)
    }

    @Test func authoritativeLiveInventoryReplacesTemporaryMessagesWhenPersisted() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        let sync = try #require(transport.syncCommands.last)
        var initial = snapshot(sync, text: "History")
        initial["source"] = ["epoch": "epoch-1", "seq": 1, "ready": true]
        initial["live"] = ["complete": true, "messages": [["message": message("temporary", text: "Streaming"), "finished": false]]]
        await transport.event(initial)
        #expect(store.messages.map(\.text) == ["History", "Streaming"])
        #expect(store.streamingMessageIds == ["temporary"])
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1,
            "source": ["epoch": "epoch-1", "seq": 2, "ready": true],
            "display": ["entries": [["entryId": "entry-2", "message": message("persisted", text: "Finished")]]],
            "live": ["complete": true, "messages": [["persistedEntryId": "entry-2", "message": message("temporary", text: "Finished")]]]], sequence: 2)
        #expect(store.messages.map(\.text) == ["History", "Finished"])
        #expect(store.messages.map(\.messageId) == ["History", "persisted"])
        #expect(store.streamingMessageIds.isEmpty)
        // A missing source transition must recover via a preview, never append guessed state.
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 5,
            "source": ["epoch": "epoch-1", "seq": 6, "ready": true]], sequence: 3)
        #expect(transport.syncCommands.count == 2)
        #expect(store.isSyncing)
    }
    /// Codex 用 App 的 clientId 广播用户消息，落盘 entry 用原生 item id；两者只能靠运行时给的映射合并。
    @Test func lifecycleRowsWithTemporaryIdsRetireOnceTheirEntryIsProjected() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        let sync = try #require(transport.syncCommands.last)
        var initial = snapshot(sync, text: "History")
        initial["source"] = ["epoch": "epoch-1", "seq": 1, "ready": true]
        initial["live"] = ["complete": true, "messages": []]
        await transport.event(initial)
        func user(_ id: String) -> [String: Any] {
            ["messageId": id, "role": "user", "timestamp": 101, "content": [["type": "text", "text": "hello"]]]
        }
        await transport.event(["type": "message.started", "message": user("client-1")], sequence: 2)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1,
            "source": ["epoch": "epoch-1", "seq": 2, "ready": true],
            "live": ["complete": true, "messages": [["message": user("native-1")]]]], sequence: 3)
        await transport.event(["type": "message.finished", "message": user("client-1")], sequence: 4)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 2,
            "source": ["epoch": "epoch-1", "seq": 3, "ready": true],
            "display": ["entries": [["entryId": "native-1", "message": user("native-1")]]],
            "live": ["complete": true, "messages": []]], sequence: 5)
        await transport.event(["type": "turn.finished", "turnId": "turn-1", "startedAt": 100, "durationMs": 1,
            "persistedMessages": [["messageId": "client-1", "entryId": "native-1"]]], sequence: 6)
        #expect(store.messages.map(\.messageId) == ["History", "native-1"])
        // A late lifecycle replay of the retired id must not bring the row back.
        await transport.event(["type": "message.finished", "message": user("client-1")], sequence: 7)
        #expect(store.messages.map(\.messageId) == ["History", "native-1"])

        // Without any mapping, a complete live inventory still retires a lifecycle-only row.
        await transport.event(["type": "message.finished", "message": user("orphan")], sequence: 8)
        #expect(store.messages.map(\.messageId) == ["History", "native-1"])
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 3,
            "source": ["epoch": "epoch-1", "seq": 4, "ready": true],
            "display": ["entries": [["entryId": "native-2", "message": user("native-2")]]],
            "live": ["complete": true, "messages": []]], sequence: 9)
        #expect(store.messages.map(\.messageId) == ["History", "native-1", "native-2"])
    }

    /// Pi/DSH 在提交 entry 的同一版 patch 里去掉流式行；运行中（complete=false）也不能并排显示两行。
    @Test func streamedRowsLeaveWithTheirLiveInventoryWhileTheTurnIsStillRunning() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        let sync = try #require(transport.syncCommands.last)
        var initial = snapshot(sync, text: "History")
        initial["source"] = ["epoch": "epoch-1", "seq": 1, "ready": true]
        initial["live"] = ["complete": true, "messages": []]
        await transport.event(initial)
        func user(_ id: String) -> [String: Any] {
            ["messageId": id, "role": "user", "timestamp": 101, "content": [["type": "text", "text": "hello"]]]
        }
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1,
            "source": ["epoch": "epoch-1", "seq": 2, "ready": true],
            "live": ["complete": true, "messages": [["message": user("stream-1")]]]], sequence: 2)
        #expect(store.messages.map(\.messageId) == ["History", "stream-1"])
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 2,
            "source": ["epoch": "epoch-1", "seq": 3, "ready": true],
            "display": ["entries": [["entryId": "entry-1", "message": user("entry-1")]]],
            "live": ["complete": true, "messages": [["message": message("reply", text: "Thinking more")]]]], sequence: 3)
        #expect(store.messages.map(\.messageId) == ["History", "entry-1", "reply"])
        #expect(store.messages.map(\.text) == ["History", "hello", "Thinking more"])
    }

    @Test func draftsSurviveRuntimeNavigationAndFollowSessionIdentity() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a"), runtime("b")])
        let a = try #require(store.selectedRuntime)
        store.saveDraft("保留草稿", for: a)
        store.selectRuntime("b")
        #expect(store.draft(for: try #require(store.selectedRuntime)).isEmpty)
        store.selectRuntime("a")
        #expect(store.draft(for: a) == "保留草稿")
        #expect(store.displayName(a) == "session-a")
        await transport.event(["type": "runtime.metadata", "metadata": ["sessionId": "new-session"]], sequence: 1, channel: "ctl")
        let next = try #require(store.selectedRuntime)
        #expect(store.draft(for: next).isEmpty)
        #expect(store.draft(for: a) == "保留草稿")
    }

    @Test func directoryResponsesAreBoundToTheCurrentRequestAndErrorsStayInline() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.browseDirectory("/first")
        let old = try #require(transport.sent.last?["requestId"] as? String)
        store.browseDirectory("/second")
        let current = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit(["type": "session.browse.result", "requestId": old, "path": "/first", "entries": []])
        #expect(store.browse?.path == "/second")
        #expect(store.browse?.loading == true)
        await transport.emit(["type": "protocol.error", "requestId": current, "code": "access_denied", "message": "目录不可读"])
        #expect(store.browse?.error == "目录不可读")
        #expect(store.browse?.loading == false)
        #expect(store.errorMessage == nil)
        store.dismissBrowse()
        await transport.emit(["type": "session.browse.result", "requestId": current, "path": "/second", "entries": []])
        #expect(store.browse == nil)
    }

    @Test func slashExecutionUsesPublishedCommandsAndTracksFailures() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        #expect(!store.executeSlash("model", args: "missing"))
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [
            ["name": "model", "source": "builtin", "argument": ["kind": "select", "required": true, "options": [["value": "m", "label": "Model"]]]]
        ]]], sequence: 1, channel: "ctl")
        #expect(!store.executeSlash("model"))
        #expect(store.executeSlash("model", args: "m"))
        let sent = try #require(transport.sent.last)
        #expect((sent["command"] as? [String: Any])?["type"] as? String == "slash.execute")
        // ADR-0049 §6.7：模型选择条件乐观，所选值带“切换中”；失败回到确认值并说明原因。
        #expect(store.configStatus("a", setting: "model")?.mark == "切换中")
        await transport.event(["type": "command.result", "commandId": sent["commandId"]!, "ok": false, "error": "模型不可用"], sequence: 2, channel: "ctl")
        #expect(store.configStatus("a", setting: "model") == nil)
        #expect(store.sessionConfigFailure("a")?.message == "模型不可用")
        #expect(store.errorMessage == nil)
    }

    @Test func composerSlashRetainsArgumentsForFailureAndUnknownAndOnlyClearsTheSubmittedDraftOnSuccess() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [
            ["name": "skill", "source": "builtin", "argument": ["kind": "text", "required": true]]
        ]]], sequence: 1, channel: "ctl")
        let selected = try #require(store.selectedRuntime)
        store.saveDraft("/skill preserve this", for: selected)
        for (offset, status) in ["failure", "unconfirmed", "success"].enumerated() {
            #expect(store.executeSlash("skill", args: "preserve this", composerDraft: store.draft(for: selected)))
            #expect(store.draft(for: selected) == "/skill preserve this")
            let id = try #require(transport.sent.last?["commandId"])
            await transport.event(["type": "command.result", "commandId": id, "ok": status == "success", "status": status], sequence: offset + 2, channel: "ctl")
            #expect(store.draft(for: selected) == (status == "success" ? "" : "/skill preserve this"))
        }
        store.saveDraft("/skill old", for: selected)
        #expect(store.executeSlash("skill", args: "old", composerDraft: "/skill old"))
        let id = try #require(transport.sent.last?["commandId"])
        store.saveDraft("new draft", for: selected)
        await transport.event(["type": "command.result", "commandId": id, "ok": true], sequence: 5, channel: "ctl")
        #expect(store.draft(for: selected) == "new draft")
    }

    @Test func messageRewindUsesCanonicalTargetAndRestoresDraftOnlyAfterSuccess() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        transport.state?(.secured, nil)
        let selected = try #require(store.selectedRuntime)
        #expect(store.userMessageRewindOptions(for: selected).isEmpty)
        let sync = try #require(transport.syncCommands.last)
        var user = message("display-user", text: "original prompt")
        user["role"] = "user"
        await transport.event([
            "type": "session.snapshot", "sessionId": "session-a", "syncId": sync["syncId"]!, "mode": "replace",
            "display": ["entries": [["entryId": "canonical-user", "message": user]]]
        ])
        let option: [String: Any] = ["value": "canonical-user", "label": "original prompt", "tree": [
            "entryType": "message", "role": "user", "defaultHidden": false, "isCurrent": true, "isOnActivePath": true
        ]]
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [
            ["name": "tree", "source": "builtin", "argument": ["kind": "tree", "required": true, "options": [option]]]
        ]]], sequence: 2, channel: "ctl")
        let target = try #require(store.userMessageRewindOptions(for: selected)["display-user"])
        #expect(target.value == "canonical-user")
        #expect(store.userMessageRewindOptions(for: selected)["canonical-user"] == nil)
        store.saveDraft("existing draft", for: selected)
        #expect(store.moveHistory(to: target, fallbackText: "original prompt"))
        #expect(!store.moveHistory(to: target, fallbackText: "duplicate"))
        let failed = try #require(transport.sent.last)
        #expect((failed["command"] as? [String: Any])?["args"] as? String == "canonical-user")
        #expect(store.draft(for: selected) == "existing draft")
        await transport.event(["type": "command.result", "commandId": failed["commandId"]!, "ok": false, "error": "busy"], sequence: 3, channel: "ctl")
        #expect(store.draft(for: selected) == "existing draft")
        #expect(store.moveHistory(to: target, fallbackText: "original prompt"))
        let succeeded = try #require(transport.sent.last)
        let syncCount = transport.syncCommands.count
        await transport.event(["type": "command.result", "commandId": succeeded["commandId"]!, "ok": true], sequence: 4, channel: "ctl")
        #expect(store.draft(for: selected) == "original prompt")
        #expect(store.historyRevision == 1)
        #expect(transport.syncCommands.count > syncCount)
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": []]], sequence: 5, channel: "ctl")
        #expect(store.userMessageRewindOptions(for: selected).isEmpty)
        #expect(!store.moveHistory(to: target))
    }

    @Test func activationStaysPendingUntilItsRuntimeIsOnline() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.createSession(agentKind: "codex", cwd: "/new-project")
        let request = try #require(transport.sent.last?["requestId"] as? String)
        #expect(store.activatingSessionId == "new")
        await transport.emit(["type": "session.activated", "requestId": request, "sessionId": "new-session", "agentKind": "codex", "spawnMode": "tui"])
        #expect(store.activatingSessionId == "new-session")
        // ADR-0049 §6.8：立即进入启动中的聊天页（占位身份），上线后切到真实会话。
        #expect(store.selectedRuntimeId?.hasPrefix("launch:") == true)
        #expect(store.selectedRuntime?.status == "starting")
        #expect(store.activationRevision == 1)
        await transport.emit(["type": "runtime.online", "runtime": runtime("new-runtime", session: "new-session")])
        #expect(store.selectedRuntimeId == "new-runtime")
        #expect(store.activatingSessionId == nil)
        #expect(store.activationRevision == 2)
    }

    @Test func gitBranchResponsesCannotOverwriteAnotherSession() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.refreshWorkingBranch()
        let request = try #require(transport.sent.last?["requestId"] as? String)
        await transport.emit(["type": "runtime.git", "runtimeId": "a", "requestId": request, "sessionId": "wrong", "cwd": "/repo", "branch": "wrong"])
        #expect(store.workingBranches["a"]?.branch == nil)
        await transport.emit(["type": "runtime.git", "runtimeId": "a", "requestId": request, "sessionId": "session-a", "cwd": "/repo", "branch": "main"])
        #expect(store.workingBranches["a"]?.branch == "main")
    }

    @Test func interactionsWaitForResolutionRejectDuplicateAndExpiredResponses() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let request: [String: Any] = ["runtimeId": "a", "requestId": "approval", "extensionId": "test", "kind": "confirm", "title": "允许操作？", "expiresAt": Int64(Date().timeIntervalSince1970 * 1000) + 60000]
        await transport.event(["type": "interaction.requested", "request": request], sequence: 1, channel: "ctl")
        let pending = try #require(store.interactions["a"]?.first)
        #expect(store.respond(pending, response: ["kind": "confirm", "value": true]))
        #expect(!store.respond(pending, response: ["kind": "confirm", "value": true]))
        #expect(store.respondingRequestIds("a") == ["approval"])
        #expect(store.interactionStatus("a")?.text == L10n.tr("正在发送…"))
        let command = try #require(transport.sent.last?["commandId"] as? String)
        await transport.event(["type": "command.result", "commandId": command, "ok": true], sequence: 2, channel: "ctl")
        #expect(store.interactionStatus("a")?.text == L10n.tr("已提交，等待处理结果…"))
        #expect(store.interactions["a"]?.count == 1)
        await transport.event(["type": "interaction.resolved", "requestId": "approval", "source": "remote"], sequence: 3, channel: "ctl")
        #expect(store.interactions["a"]?.isEmpty == true)
        #expect(store.respondingRequestIds("a").isEmpty)
        #expect(store.interactionStatus("a")?.text == "已允许")
        var expired = request; expired["expiresAt"] = 1
        await transport.event(["type": "interaction.requested", "request": expired], sequence: 4, channel: "ctl")
        #expect(!store.respond(try #require(store.interactions["a"]?.first), response: ["kind": "confirm", "value": true]))
    }

    @Test func homeWaitsForCardFactsAndPersistsIdentityBeforeCatalogArrives() async throws {
        let key = "orbis-home-test-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: key))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(key)
        defer { preferences.removePersistentDomain(forName: key); try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, autoConnect: false, preferences: preferences, transferRoot: root)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        store.connect(hostId: "host-1")
        await transport.ready([runtime("a"), runtime("b")])
        let host = try #require(store.hosts.first?.connection)
        #expect(host.homeRuntimesLoading)
        #expect(host.homeRuntimes.isEmpty)
        func send(_ id: String, _ name: String, _ value: [String: Any]) async throws {
            let request = try #require(transport.sent.last { $0["type"] as? String == "agent.state.request" && $0["runtimeId"] as? String == id })
            await transport.emit(["type": "agent.state.snapshot", "scope": "agent", "requestId": request["requestId"]!,
                "runtimeId": id, "sessionId": "session-" + id, "agentKind": "claude", "modelEpoch": "epoch",
                "stateFormat": request["stateFormat"] ?? NSNull(),
                "domains": [["domain": name, "modelEpoch": "epoch", "revision": 1, "availability": "ready",
                    "completeness": "complete", "checkedAt": 100, "value": value,
                    "source": ["producer": "host", "sourceId": "host-1", "sourceEpoch": "native", "sourceRevision": 1]]],
                "missing": [], "truncated": false])
        }
        for id in ["a", "b"] {
            try await send(id, "identity", ["runtimeId": id, "sessionId": "session-" + id, "name": "Agent",
                "cwd": "/repo", "agentKind": "claude"])
            try await send(id, "execution", ["phase": "running"])
            #expect(host.homeRuntimes.isEmpty)
            try await send(id, "interactions", [:])
            if id == "a" { #expect(host.homeRuntimes.isEmpty) }
        }
        #expect(!host.homeRuntimesLoading)
        #expect(host.homeRuntimes.count == 2)
        #expect(host.homeRuntimes.allSatisfy { $0.agentKind == "claude" && $0.status == "running" })
        let restored = OrbisStore(secure: MemorySecureStore(), transport: TestTransport(), autoConnect: false, preferences: preferences, transferRoot: root)
        restored.connect(hostId: "host-1")
        // Cold cache hydration is asynchronous; its durable contents stay the same.
        await restored.waitForPendingEvents()
        #expect(Set(restored.sessions.map(\.sessionId)) == ["session-a", "session-b"])
        #expect(restored.sessions.allSatisfy { $0.cwd == "/repo" && $0.agentKind == "claude" })
        #expect(restored.activeConnection.homePresentation == .preparing)
        #expect(restored.activeConnection.homeCards.isEmpty)
        await transport.emit(["type": "runtime.online", "runtime": runtime("a", session: "replacement")])
        #expect(!host.homeRuntimesLoading)
        #expect(Set(host.homeRuntimes.compactMap(\.sessionId)) == ["session-a", "session-b"])
    }

    @Test func sessionDirectoryIsCachedPerHostUntilUnpaired() async throws {
        let key = "orbis-directory-test-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: key))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(key)
        defer { preferences.removePersistentDomain(forName: key); try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, autoConnect: false, preferences: preferences, transferRoot: root)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        store.connect(hostId: "host-1"); await transport.ready([])
        let id = try #require(transport.sent.last { $0["type"] as? String == "session.list" }?["requestId"] as? String)
        await transport.emit(["type": "session.list.result", "requestId": id, "sessions": [
            ["sessionId": "cached", "cwd": "/repo", "createdAt": 0, "modifiedAt": 0, "messageCount": 1, "agentKind": "pi"]
        ]])
        let secure = MemorySecureStore()
        let restored = OrbisStore(secure: secure, transport: TestTransport(), autoConnect: false, preferences: preferences, transferRoot: root)
        #expect(restored.sessions.isEmpty)
        restored.connect(hostId: "host-1")
        await restored.waitForPendingEvents()
        #expect(restored.sessions.map(\.sessionId) == ["cached"])
        // A reconnect reuses the hydrated snapshot without flashing an empty directory.
        restored.reconnectSelectedHost()
        #expect(restored.sessions.map(\.sessionId) == ["cached"])
        await restored.waitForPendingEvents()
        restored.unpair(hostId: "host-1")
        await restored.waitForPendingEvents()
        let afterUnpair = OrbisStore(secure: MemorySecureStore(), transport: TestTransport(), autoConnect: false, preferences: preferences, transferRoot: root)
        afterUnpair.connect(hostId: "host-1")
        await afterUnpair.waitForPendingEvents()
        #expect(afterUnpair.sessions.isEmpty)
    }

    @Test func unpairingClearsOnlyTheSelectedPairingsLocalState() async throws {
        let secure = MemorySecureStore()
        secure.hosts.append(HostPairing(hostId: "host-2", hostName: "Second", hostPub: "public-test-key", pskRoot: Base64URL.encode(Data(repeating: 1, count: 32)), relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "device-2", credential: "test-only"), lan: []))
        let transport = TestTransport(), other = TestTransport()
        let store = OrbisStore(secure: secure, preferences: nil, transportFactory: { $0.hostId == "host-1" ? transport : other })
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }; other.drain = transport.drain
        await transport.ready([runtime("a")]); let first = try #require(store.selectedRuntime)
        store.saveDraft("first", for: first)
        store.connect(hostId: "host-2"); await other.ready([runtime("a")]); let second = try #require(store.selectedRuntime)
        #expect(store.draft(for: second).isEmpty)
        store.saveDraft("second", for: second)
        store.unpair(hostId: "host-1")
        #expect(store.draft(for: second) == "second")
        #expect(secure.hosts.map(\.hostId) == ["host-2"])
        store.unpair(hostId: "host-2")
        #expect(store.pairings.isEmpty); #expect(store.drafts.isEmpty)
        #expect(store.selectedHostId == nil); #expect(store.connection == .offline)
    }

    @Test func botStartupReleasesAfterFilteredTranscriptCommit() async throws {
        let (store, transport) = setup()
        await transport.ready([runtime("a")])
        let sync = try #require(transport.syncCommands.last)
        var checkpoint = snapshot(sync, text: "result")
        var result = message("result", text: "done")
        result["role"] = "tool"; result["toolCallId"] = "missing"; result["toolName"] = "read"
        checkpoint["display"] = ["entries": [["message": result]]]
        await transport.event(checkpoint)
        let page = store.chatScreens.transcript
        #expect(store.messages.map(\.messageId) == ["result"])
        #expect(page.transcript.rows.isEmpty)
        #expect(page.hasConfirmedBaseline)
        #expect(!page.hasUnprojectedContent)
        #expect(store.activeConnection.hasUnprojectedTranscript("other"))
        #expect(botFirstPageReady(hasRows: !page.transcript.rows.isEmpty,
            hasUnprojectedContent: page.hasUnprojectedContent,
            confirmed: page.hasConfirmedBaseline && !page.syncing && !page.historyLoading, failed: false))
    }

    @Test func olderHistoryPrependsWithoutReplacingLiveMessagesOrAdvancingSource() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let initial = try #require(transport.syncCommands.last)
        var checkpoint = snapshot(initial, text: "recent")
        checkpoint["entries"] = [["entryId": "e2", "parentId": "e1"], ["entryId": "e3", "parentId": "e2"]]
        checkpoint["display"] = ["entries": [["entryId": "e2", "message": message("recent", text: "recent")], ["entryId": "e3", "message": NSNull()]]]
        checkpoint["cursor"] = ["leafId": "e3"]
        checkpoint["source"] = ["epoch": "source", "seq": 2, "ready": true]
        checkpoint["hasOlder"] = true
        await transport.event(checkpoint)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 2, "source": ["epoch": "source", "seq": 3, "ready": true], "live": ["complete": true, "messages": [["message": message("live", text: "live")]]]], sequence: 2)
        #expect(store.loadOlderHistory())
        await store.waitForPendingEvents()
        #expect(!store.loadOlderHistory())
        await store.waitForPendingEvents()
        let history = try #require(transport.syncCommands.last)
        #expect(history["range"] as? String == "history")
        #expect(history["beforeEntryId"] as? String == "e2")
        #expect(history["targetLeafId"] as? String == "e3")
        await transport.event(["type": "session.snapshot", "syncId": history["syncId"]!, "sessionId": "session-a", "range": "history", "mode": "prepend", "beforeEntryId": "e2", "targetLeafId": "e3", "entries": [["entryId": "e1"]], "hasOlder": false,
            "source": ["epoch": "source", "seq": 1, "ready": true], "display": ["entries": [["entryId": "e1", "message": message("older", text: "older")]]]], sequence: 3)
        #expect(store.messages.map(\.text) == ["older", "recent", "live"])
        #expect(store.hasOlderHistory["a"] == false)
        #expect(store.historyLoading.isEmpty)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 3, "source": ["epoch": "source", "seq": 4, "ready": true],
            "display": ["entries": [["message": message("new", text: "new")]]]], sequence: 4)
        #expect(store.messages.last?.text == "new")
        #expect(transport.syncCommands.filter { $0["range"] as? String != "catchup" }.count == 2)
    }

    @Test func invalidToolScopeRejectsSnapshotBeforeReplacingMessages() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        var checkpoint = snapshot(try #require(transport.syncCommands.last), text: "untrusted")
        checkpoint["live"] = ["complete": true, "messages": [], "toolInventory": ["projectionVersion": 1,
            "agent": ["hostId": "another-computer", "agentKind": "codex", "sessionId": "session-a"], "version": ["epoch": "e", "revision": 1], "source": ["epoch": "s", "seq": 1], "totalCount": 0, "summaryBytes": 0]]
        await transport.event(checkpoint)
        #expect(store.messages.isEmpty)
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
    }

    @Test func stalePreviewCannotRollBackANewerLiveSource() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        var first = snapshot(try #require(transport.syncCommands.last), text: "first")
        first["source"] = ["epoch": "source", "seq": 1, "ready": true]
        await transport.event(first)
        store.refresh()
        let refresh = try #require(transport.syncCommands.last)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1,
            "source": ["epoch": "source", "seq": 2, "ready": true], "display": ["entries": [["message": message("new", text: "new")]]]], sequence: 2)
        var stale = snapshot(refresh, text: "stale")
        stale["source"] = ["epoch": "source", "seq": 1, "ready": true]
        await transport.event(stale, sequence: 3)
        #expect(store.messages.map(\.text) == ["first", "new"])
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
    }

    private func checkpoint(_ sync: [String: Any], ids: [Int], seq: Int = 1, hasOlder: Bool = false) -> [String: Any] {
        let leaf = ids.last.map { "e\($0)" }
        return ["type": "session.snapshot", "sessionId": sync["sessionId"]!, "syncId": sync["syncId"]!,
            "range": "preview", "mode": "replace", "selection": "snapshot", "complete": true,
            "source": ["epoch": "source", "seq": seq, "ready": true], "cursor": ["leafId": leaf as Any? ?? NSNull()],
            "checkpoint": ["checkpointId": "source:\(seq)", "head": ["leafId": leaf as Any? ?? NSNull()], "headCompleteness": "complete", "inventoryComplete": true],
            "entries": ids.map { n in ["entryId": "e\(n)", "parentId": n > 1 ? "e\(n - 1)" as Any : NSNull(), "type": "message", "timestamp": "2026-10-29T00:00:00Z", "data": [:]] as [String: Any] },
            "display": ["projectionVersion": 3, "entries": ids.map { ["entryId": "e\($0)", "message": message("m\($0)", text: "row \($0)")] }],
            "live": ["complete": true, "messages": []], "rangeStatus": hasOlder ? "older_available" : "complete", "hasOlder": hasOlder]
    }

    @Test func syncRetriesReuseImmutableIdentityAndLateResultsRemainCorrelated() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let original = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "session.sync" })
        let command = try #require(original["command"] as? [String: Any])
        store.advanceSessionSyncs(now: Date().addingTimeInterval(31))
        let retry = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["type"] as? String == "session.sync" })
        #expect(retry["commandId"] as? String == original["commandId"] as? String)
        #expect(try JSONSerialization.data(withJSONObject: retry["command"]!, options: .sortedKeys) == JSONSerialization.data(withJSONObject: command, options: .sortedKeys))
        store.advanceSessionSyncs(now: Date().addingTimeInterval(151))
        #expect(!store.isSyncing)
        await transport.event(checkpoint(command, ids: [1]))
        #expect(store.messages.map(\.messageId) == ["m1"])
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "applied")
    }

    @Test func pendingLeaseSuppressesBlindRetriesAndIsBoundToRuntime() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        let sync = try #require(transport.syncCommands.last)
        await transport.event(["type": "session.sync.pending", "syncId": sync["syncId"]!, "leaseMs": 120_000], sequence: 1, channel: "ctl")
        store.advanceSessionSyncs(now: Date().addingTimeInterval(61))
        #expect(transport.syncCommands.count == 1)
        #expect(store.isSyncing)
        // Another runtime cannot extend ownership of this transaction.
        await transport.event(["type": "session.sync.pending", "syncId": sync["syncId"]!, "leaseMs": 600_000], runtimeId: "b", sequence: 1, channel: "ctl")
        store.advanceSessionSyncs(now: Date().addingTimeInterval(151))
        #expect(!store.isSyncing)
    }

    @Test func onlyCommittedCompleteCheckpointsCanRequestConditionalState() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.refresh()
        let sync = try #require(transport.syncCommands.last)
        let known = try #require(sync["knownState"] as? [String: Any])
        #expect(known["seq"] as? Int64 == 1)
        #expect((known["head"] as? [String: Any])?["leafId"] as? String == "e1")
        var unchanged = checkpoint(sync, ids: [1])
        unchanged["mode"] = "append"; unchanged["selection"] = "unchanged"; unchanged["entries"] = []
        unchanged.removeValue(forKey: "live"); unchanged["display"] = ["entries": []]
        await transport.event(unchanged, sequence: 2)
        #expect(store.messages.map(\.messageId) == ["m1"])
        #expect(!store.isSyncing)
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "applied")
        store.refresh()
        var invalid = checkpoint(try #require(transport.syncCommands.last), ids: [3], seq: 2)
        invalid["mode"] = "append"; invalid["selection"] = "delta"
        // e3 depends on e2, so it cannot extend the committed e1 baseline.
        await transport.event(invalid, sequence: 3)
        #expect(store.messages.map(\.messageId) == ["m1"])
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
    }

    @Test func newerCommittedPatchSupersedesAnOlderPreviewWithoutShowingTheHostEcho() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.refresh()
        let request = try #require(transport.syncCommands.last)
        let commandId = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["syncId"] as? String == request["syncId"] as? String }?["commandId"] as? String)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 3,
            "source": ["epoch": "source", "seq": 3, "ready": true], "head": ["leafId": "e2"],
            "entries": [["entryId": "e2", "parentId": "e1"]],
            "display": ["entries": [["entryId": "e2", "message": message("m2", text: "newer")]]],
            "live": ["complete": true, "messages": []]], sequence: 2)
        await transport.event(checkpoint(request, ids: [1], seq: 2), sequence: 3)
        #expect(store.messages.map(\.text) == ["row 1", "newer"])
        #expect(!store.isSyncing)
        #expect(store.activeConnection.sessionReads.latest(historyKey: "a", kind: .source)?.phase == .superseded)
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
        await transport.emit(["type": "protocol.error", "commandId": commandId,
            "code": "session_sync_device_rejected", "message": "session_sync_device_rejected"])
        #expect(store.errorMessage == nil)
        store.refresh()
        let known = try #require(transport.syncCommands.last?["knownState"] as? [String: Any])
        #expect(known["seq"] as? Int64 == 3)
        #expect((known["head"] as? [String: Any])?["leafId"] as? String == "e2")
    }

    @Test func stalePreviewWithoutACompleteAppliedBaselineKeepsAVisibleRecoveryError() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.refresh()
        let request = try #require(transport.syncCommands.last)
        let commandId = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["syncId"] as? String == request["syncId"] as? String }?["commandId"] as? String)
        let agent: [String: Any] = ["hostId": "host-1", "agentKind": "pi", "sessionId": "session-a"]
        let reference: [String: Any] = ["projectionVersion": 1, "agent": agent,
            "version": ["epoch": "tools", "revision": 1], "source": ["epoch": "source", "seq": 3],
            "totalCount": 1, "summaryBytes": 256]
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 3,
            "source": ["epoch": "source", "seq": 3, "ready": true], "head": ["leafId": "e1"],
            "live": ["complete": true, "messages": [], "toolInventory": reference]], sequence: 2)
        await transport.event(checkpoint(request, ids: [1], seq: 2), sequence: 3)
        let reason = try #require(store.historyErrors["a"])
        #expect(reason.contains("落后"))
        #expect(store.activeConnection.sessionReads.latest(historyKey: "a", kind: .source)?.phase == .failed)
        await transport.emit(["type": "protocol.error", "commandId": commandId,
            "code": "session_sync_device_rejected", "message": "session_sync_device_rejected"])
        #expect(store.historyErrors["a"] == reason)
        store.activeConnection.shutdown()
    }

    @Test func hostRejectionEchoPreservesTheSpecificLocalFailureAndOtherErrorsRemainVisible() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let sync = try #require(transport.syncCommands.last)
        let commandId = try #require(transport.sent.last { ($0["command"] as? [String: Any])?["syncId"] as? String == sync["syncId"] as? String }?["commandId"] as? String)
        var invalid = checkpoint(sync, ids: [1])
        invalid["checkpoint"] = ["checkpointId": "invalid", "headCompleteness": "unknown"]
        await transport.event(invalid)
        let reason = try #require(store.historyErrors["a"])
        #expect(reason.contains("检查点"))
        await transport.emit(["type": "protocol.error", "commandId": commandId,
            "code": "session_sync_device_rejected", "message": "session_sync_device_rejected"])
        #expect(store.historyErrors["a"] == reason)
        await transport.emit(["type": "protocol.error", "commandId": "unrelated",
            "code": "session_sync_device_rejected", "message": "unrelated failure"])
        #expect(store.historyErrors["a"] == reason)
        #expect(store.errorMessage == nil)
        await transport.emit(["type": "protocol.error", "commandId": commandId,
            "code": "session_sync_backend_failed", "message": "backend failure"])
        #expect(store.historyErrors["a"] == reason)
        #expect(store.errorMessage == nil)
    }

    @Test func cyclicAndNonAdvancingHistoryNeverMutateTheConversation() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [2, 3], hasOlder: true))
        #expect(store.loadOlderHistory())
        await store.waitForPendingEvents()
        let request = try #require(transport.syncCommands.last)
        await transport.event(["type": "session.snapshot", "syncId": request["syncId"]!, "sessionId": "session-a", "range": "history", "mode": "prepend", "beforeEntryId": "e2", "targetLeafId": "e3", "entries": [], "hasOlder": true, "rangeStatus": "older_available"], sequence: 2)
        #expect(store.messages.map(\.messageId) == ["m2", "m3"])
        #expect(store.historyErrors["a"] != nil)
        #expect(store.historyLoading.isEmpty)
        store.refresh()
        var cycle = checkpoint(try #require(transport.syncCommands.last), ids: [4, 5], seq: 2)
        cycle["entries"] = [["entryId": "e4", "parentId": "e5"], ["entryId": "e5", "parentId": "e4"]]
        await transport.event(cycle, sequence: 3)
        #expect(store.messages.map(\.messageId) == ["m2", "m3"])
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
    }

    @Test func selectedCodexRuntimeProtectsItsResolvedDirectoryIdentity() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let worker = SessionHistoryWorker(root: root.appendingPathComponent("SessionHistory"), maxBytes: 1)
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: nil, transferRoot: root, historyWorker: worker)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        var codex = runtime("a")
        codex["agentKind"] = "codex"
        await transport.ready([codex])
        let owner = store.activeConnection, host = try #require(owner.selectedHost)
        owner.selectRuntime("a")
        let catalog = "codex-history:" + String(repeating: "a", count: 64)
        codex["codexCatalogId"] = catalog
        await transport.emit(["type": "runtime.online", "runtime": codex])
        #expect(owner.selectedRuntime?.directorySessionId == catalog)
        let generation = UUID()
        worker.setGeneration(generation, host: host)
        let event = try JSONSerialization.data(withJSONObject: checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        for id in [catalog, "other"] {
            _ = try await worker.ingest(host: host, sessionId: "session-a", cacheId: id, event: event, activate: true, generation: generation)
        }
        #expect(try await worker.hasHistory(host: host, sessionId: catalog))
        owner.clearRuntimeSelection()
        _ = try await worker.ingest(host: host, sessionId: "session-a", cacheId: "other", event: event, activate: true, generation: generation)
        #expect(try await !worker.hasHistory(host: host, sessionId: catalog))
    }

    @Test func sharedHistoryEvictionDropsOnlyTheOtherHostsBaselineAndReopensCold() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let secure = MemorySecureStore(), first = TestTransport(), second = TestTransport()
        secure.hosts.append(HostPairing(hostId: "host-2", hostName: "Second", hostPub: "second-public",
            pskRoot: Base64URL.encode(Data(repeating: 2, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "device-2", credential: "test-only"), lan: []))
        let worker = SessionHistoryWorker(root: root.appendingPathComponent("SessionHistory"), maxBytes: 1)
        let store = OrbisStore(secure: secure, autoConnect: false, preferences: nil, transferRoot: root,
            transportFactory: { $0.hostId == "host-1" ? first : second }, historyWorker: worker)
        first.drain = { [weak store] in await store?.waitForPendingEvents() }; second.drain = first.drain
        store.connect(hostId: "host-2")
        await second.ready([runtime("a")])
        let peer = try #require(store.connection(for: "host-2"))
        if peer.selectedRuntimeId == nil { peer.selectRuntime("a") }
        await second.event(checkpoint(try #require(second.syncCommands.last), ids: [1]))
        #expect(peer.cachedSessionIds.contains("session-a"))
        #expect(peer.hasConfirmedBaseline("a"))
        peer.clearRuntimeSelection()
        store.connect(hostId: "host-1")
        await first.ready([runtime("a")])
        let writer = try #require(store.connection(for: "host-1"))
        if writer.selectedRuntimeId == nil { writer.selectRuntime("a") }
        await first.event(checkpoint(try #require(first.syncCommands.last), ids: [1]))
        #expect(writer.cachedSessionIds.contains("session-a"))
        #expect(!peer.cachedSessionIds.contains("session-a"))
        #expect(try await !worker.hasHistory(host: secure.hosts[1], sessionId: "session-a"))
        #expect(!peer.hasConfirmedBaseline("a"))
        let requests = second.syncCommands.count
        peer.selectRuntime("a")
        #expect(second.syncCommands.count == requests + 1)
        #expect(second.syncCommands.last?["knownState"] == nil)
    }

    @Test(arguments: [true, false])
    func confirmedArchiveRemovesHistoryButRestoreDoesNot(kindFromCatalog: Bool) async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: nil, transferRoot: root)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        var live = runtime("a")
        if !kindFromCatalog { live["agentKind"] = "pi" }
        await transport.ready([live])
        if kindFromCatalog {
            let request = try #require(transport.sent.last { $0["type"] as? String == "session.list" }?["requestId"])
            await transport.emit(["type": "session.list.result", "requestId": request, "sessions": [
                ["sessionId": "session-a", "cwd": "/repo", "createdAt": 0, "modifiedAt": 0, "messageCount": 1, "agentKind": "pi"]
            ]])
        }
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1], seq: 1))
        let owner = store.activeConnection, host = try #require(owner.selectedHost)
        #expect(try await owner.historyWorker.hasHistory(host: host, sessionId: "session-a"))
        for kind in [nil, "", "codex"] as [String?] {
            var change: [String: Any] = ["type": "session.archive.changed", "sessionId": "session-a", "archived": true]
            change["agentKind"] = kind
            await transport.emit(change)
            #expect(owner.cachedSessionIds.contains("session-a"))
            #expect(try await owner.historyWorker.hasHistory(host: host, sessionId: "session-a"))
        }
        for archived in [false, true] {
            await transport.emit(["type": "session.archive.changed", "agentKind": "pi", "sessionId": "session-a", "archived": archived])
            let present = try await owner.historyWorker.hasHistory(host: host, sessionId: "session-a")
            #expect(present == !archived)
        }
        #expect(!owner.cachedSessionIds.contains("session-a"))
        store.selectRuntime("a")
        #expect(transport.syncCommands.last?["knownState"] == nil)
    }

    @Test func unifiedCodexArchiveClearsTheDesktopCatalogHistory() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: nil, transferRoot: root)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        let catalog = "codex-history:" + String(repeating: "a", count: 64)
        var desktop = runtime("a", session: "native")
        desktop["agentKind"] = "codexDesktop"; desktop["codexCatalogId"] = catalog
        await transport.emit(["type": "device.ready", "runtimes": [desktop], "hostFeatures": [codexUnifiedHistoryFeature],
                              "deviceFeatures": [codexUnifiedHistoryFeature]])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        let owner = store.activeConnection, pairing = try #require(owner.selectedHost)
        try #require(owner.cachedSessionIds.contains(catalog))
        await transport.emit(["type": "session.archive.changed", "agentKind": "codexDesktop", "sessionId": catalog, "archived": true])
        #expect(owner.cachedSessionIds.contains(catalog))
        await transport.emit(["type": "session.archive.changed", "agentKind": "codex", "sessionId": catalog, "archived": true])
        #expect(!owner.cachedSessionIds.contains(catalog))
        #expect(try await !owner.historyWorker.hasHistory(host: pairing, sessionId: catalog))
        let sent = transport.syncCommands.count
        store.selectRuntime("a")
        #expect(transport.syncCommands.count == sent + 1)
        let sync = try #require(transport.syncCommands.last)
        #expect(sync["knownState"] == nil)
        await transport.event(checkpoint(sync, ids: [1]), sequence: 2)
        #expect(owner.cachedSessionIds.contains(catalog))
        #expect(try await owner.historyWorker.hasHistory(host: pairing, sessionId: catalog))
    }

    @Test func canonicalHistorySurvivesRelaunchAndUsesCachedAncestorPages() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let firstTransport = TestTransport()
        let first = OrbisStore(secure: MemorySecureStore(), transport: firstTransport, preferences: nil, transferRoot: root)
        firstTransport.drain = { [weak first] in await first?.waitForPendingEvents() }
        await firstTransport.ready([runtime("a")])
        await firstTransport.event(checkpoint(try #require(firstTransport.syncCommands.last), ids: Array(6...35), seq: 5, hasOlder: true))
        #expect(first.loadOlderHistory())
        await first.waitForPendingEvents()
        let history = try #require(firstTransport.syncCommands.last)
        var older = checkpoint(history, ids: Array(1...5), seq: 4)
        older["range"] = "history"; older["mode"] = "prepend"; older.removeValue(forKey: "selection")
        older["beforeEntryId"] = "e6"; older["targetLeafId"] = "e35"; older["cursor"] = ["leafId": "e35"]
        await firstTransport.event(older, sequence: 2)
        #expect(first.messages.count == 35)
        let secondTransport = TestTransport()
        let second = OrbisStore(secure: MemorySecureStore(), transport: secondTransport, preferences: nil, transferRoot: root)
        secondTransport.drain = { [weak second] in await second?.waitForPendingEvents() }
        await secondTransport.ready([runtime("other-runtime", session: "session-a")])
        #expect(second.messages.count == 30)
        #expect(second.messages.first?.messageId == "m6")
        let preview = try #require(secondTransport.syncCommands.last)
        #expect(preview["knownState"] == nil)
        await secondTransport.event(checkpoint(preview, ids: Array(6...35), seq: 5, hasOlder: true), runtimeId: "other-runtime")
        let networkCount = secondTransport.syncCommands.count
        #expect(second.loadOlderHistory())
        await second.waitForPendingEvents()
        #expect(secondTransport.syncCommands.count == networkCount)
        #expect(second.messages.count == 35)
        #expect(second.hasOlderHistory["other-runtime"] == false)
        second.unpair(hostId: "host-1")
        await second.waitForPendingEvents()
        let thirdTransport = TestTransport()
        let third = OrbisStore(secure: MemorySecureStore(), transport: thirdTransport, preferences: nil, transferRoot: root)
        thirdTransport.drain = { [weak third] in await third?.waitForPendingEvents() }
        await thirdTransport.ready([runtime("a")])
        #expect(third.messages.isEmpty)
    }

    @Test func failedDurableCommitRejectsBeforePublishingAnyMessages() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data("block directory creation".utf8).write(to: root.appendingPathComponent("SessionHistory"))
        let transport = TestTransport()
        let observed = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: nil, transferRoot: root)
        transport.drain = { [weak observed] in await observed?.waitForPendingEvents() }
        await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        #expect(observed.messages.isEmpty)
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
    }

    @Test func overflowRecoveryIsThrottledAndPreservesOutstandingDemand() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let first = try #require(transport.syncCommands.last)
        await transport.emit(["type": "_transport.overflow"])
        await transport.emit(["type": "_transport.overflow"])
        #expect(transport.syncCommands.count == 1)
        await transport.event(checkpoint(first, ids: [1]))
        #expect(transport.syncCommands.count == 2)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]), sequence: 2)
        #expect(!store.isSyncing)
        await transport.emit(["type": "_transport.overflow"])
        #expect(transport.syncCommands.count == 2)
    }

    @Test func manualRetryAfterLocalExhaustionKeepsTheCoordinatorIdentity() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let first = try #require(transport.syncCommands.last)
        store.advanceSessionSyncs(now: Date().addingTimeInterval(151))
        #expect(!store.isSyncing)
        store.refresh()
        #expect(transport.syncCommands.last?["syncId"] as? String == first["syncId"] as? String)
        await transport.event(checkpoint(first, ids: [1]))
        let count = transport.syncCommands.count
        await transport.event(checkpoint(first, ids: [1]), sequence: 2)
        #expect(store.messages.count == 1)
        #expect(transport.syncCommands.count == count)
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "applied")
    }

    @Test func incompleteSourceTransactionsAndLateLifecycleEventsCannotMutateHistory() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        await transport.event(["type": "message.delta", "messageId": "m1", "delta": " stale"], sequence: 2)
        #expect(store.messages.first?.text == "row 1")
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 2,
            "source": ["epoch": "source", "seq": 2, "ready": true], "headCompleteness": "unknown",
            "display": ["entries": [["entryId": "e1", "message": message("m1", text: "invalid")]]],
            "live": ["complete": true, "messages": []]], sequence: 3)
        #expect(store.messages.first?.text == "row 1")
        let pending = try #require(transport.syncCommands.last)
        var missing = checkpoint(pending, ids: [2], seq: 3)
        missing.removeValue(forKey: "source")
        // Bypass the complete fixture helper to exercise the actual missing-source wire boundary.
        await transport.emit(["type": "runtime.event", "runtimeId": "a", "sequence": 4, "event": missing], channel: "msg")
        #expect(store.messages.first?.text == "row 1")
        #expect((transport.sent.last?["command"] as? [String: Any])?["result"] as? String == "rejected")
    }

    @Test func emptyNewSourceEpochReplacesPersistedHistory() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: nil, transferRoot: root)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.refresh()
        var empty = checkpoint(try #require(transport.syncCommands.last), ids: [])
        empty["source"] = ["epoch": "replacement", "seq": 1, "ready": true]
        await transport.event(empty, sequence: 2)
        #expect(store.messages.isEmpty)
        let restoredTransport = TestTransport()
        let restored = OrbisStore(secure: MemorySecureStore(), transport: restoredTransport, preferences: nil, transferRoot: root)
        restoredTransport.drain = { [weak restored] in await restored?.waitForPendingEvents() }
        await restoredTransport.ready([runtime("a")])
        #expect(restored.messages.isEmpty)
    }

    @Test func queueCancellationWaitsForAMatchingRuntimeReceiptAndAuthoritativeState() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        await transport.event(["type": "message.queued", "queueId": "queue-1", "text": "later", "delivery": "followUp", "state": "accepted"], channel: "ctl")
        #expect(store.cancelQueuedMessage("queue-1"))
        #expect(!store.cancelQueuedMessage("queue-1"))
        let commandId = try #require(transport.sent.last?["commandId"] as? String)
        #expect((transport.sent.last?["command"] as? [String: Any])?["messageId"] as? String == "queue-1")
        // ADR-0049 §6.3：回执只认同一 Runtime；成功回执后仍等 Host 队列体现结果，队列项不闪回。
        await transport.event(["type": "command.result", "commandId": commandId, "ok": true], runtimeId: "b", sequence: 2, channel: "ctl")
        #expect(store.activeConnection.ledger.operation(commandId)?.succeeded == false)
        #expect(store.queuePanelItems("a").isEmpty)
        await transport.event(["type": "command.result", "commandId": commandId, "ok": true], sequence: 2, channel: "ctl")
        #expect(store.activeConnection.ledger.operation(commandId)?.succeeded == true)
        #expect(store.queuedMessages["a"]?.first?.state == "accepted")
        #expect(store.queuePanelItems("a").isEmpty)
        await transport.event(["type": "message.queued", "queueId": "queue-1", "text": "later", "delivery": "followUp", "state": "cancelled"], sequence: 3, channel: "ctl")
        #expect(store.queuedMessages["a"]?.first?.state == "cancelled")
        #expect(store.activeConnection.ledger.operations.isEmpty)
        #expect(store.queuePanelItems("a").isEmpty)
    }

    @Test func lastSessionSelectionSurvivesRuntimeRoutingChangesWithoutActivation() async throws {
        let key = "orbis-last-session-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: key))
        defer { preferences.removePersistentDomain(forName: key) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: preferences)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.ready([runtime("a"), runtime("b")]); store.selectRuntime("b")
        let restoredTransport = TestTransport()
        let restored = OrbisStore(secure: MemorySecureStore(), transport: restoredTransport, preferences: preferences)
        restoredTransport.drain = { [weak restored] in await restored?.waitForPendingEvents() }
        await restoredTransport.ready([runtime("a"), runtime("reconnected", session: "session-b")])
        #expect(restored.selectedRuntimeId == "reconnected")
        #expect(!restoredTransport.sent.contains { $0["type"] as? String == "session.activate" })
    }

    private func rangeSnapshot(_ request: [String: Any], ids: [Int], seq: Int = 1, complete: Bool = true) -> [String: Any] {
        var result = checkpoint(request, ids: ids, seq: seq)
        result["range"] = request["range"]
        result["mode"] = request["range"] as? String == "history" ? "prepend" : (request["knownLeafId"] == nil ? "replace" : "append")
        result["targetLeafId"] = request["targetLeafId"]
        result["cursor"] = ["leafId": request["targetLeafId"] as Any? ?? NSNull()]
        result["beforeEntryId"] = request["beforeEntryId"]
        result["complete"] = complete
        result["rangeStatus"] = complete ? "complete" : "limit_reached"
        result.removeValue(forKey: "selection"); result.removeValue(forKey: "live"); result.removeValue(forKey: "checkpoint")
        return result
    }

    @Test func previewDoesNotBackfillAncestorsAndStillTracksTheCurrentLiveHead() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [3, 4], hasOlder: true))
        #expect(transport.syncCommands.filter { $0["range"] as? String == "catchup" }.isEmpty)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 2,
            "source": ["epoch": "source", "seq": 2, "ready": true], "head": ["leafId": "e5"],
            "entries": [["entryId": "e5", "parentId": "e4"]],
            "display": ["entries": [["entryId": "e5", "message": message("m5", text: "row 5")]]]], sequence: 2)
        #expect(store.messages.map(\.text) == ["row 3", "row 4", "row 5"])
        store.refresh()
        let known = try #require(transport.syncCommands.last?["knownState"] as? [String: Any])
        #expect(known["seq"] as? Int64 == 2)
        #expect((known["head"] as? [String: Any])?["leafId"] as? String == "e5")
    }

    @Test(arguments: ["msg", "history"]) func historyPageSurvivesLiveAppendAndKeepsTheNewerHead(channel: String) async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [2, 3], hasOlder: true))
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        let history = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 2,
            "source": ["epoch": "source", "seq": 2, "ready": true], "head": ["leafId": "e4"],
            "entries": [["entryId": "e4", "parentId": "e3"]],
            "display": ["entries": [["entryId": "e4", "message": message("m4", text: "row 4")]]]], sequence: 2)
        await transport.event(rangeSnapshot(history, ids: [1]), sequence: 3, channel: channel)
        #expect(store.messages.map(\.text) == ["row 1", "row 2", "row 3", "row 4"])
        #expect(store.historyErrors["a"] == nil)
        #expect(store.historyLoading.isEmpty)
        store.refresh()
        let known = try #require(transport.syncCommands.last?["knownState"] as? [String: Any])
        #expect((known["head"] as? [String: Any])?["leafId"] as? String == "e4")
    }

    @Test func offlineBranchBrowsingAndPagingNeverActivateOrSendCommands() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1, 2]))
        store.refresh()
        var branch = checkpoint(try #require(transport.syncCommands.last), ids: [3], seq: 2)
        branch["entries"] = [["entryId": "e3", "parentId": "e1"]]
        await transport.event(branch, sequence: 2)
        transport.state?(.offline, nil)
        let count = transport.sent.count
        let session = SessionSummary(sessionId: "session-a", cwd: "/repo", createdAt: 0, modifiedAt: 0, messageCount: 3)
        #expect(store.openCachedSession(session)); await store.waitForPendingEvents()
        #expect(store.isViewingCachedSession)
        #expect(store.messages.map(\.text) == ["row 1", "row 3"])
        #expect(store.cachedHistoryOptions.contains { $0.value == "e2" })
        store.selectCachedBranch("e2"); await store.waitForPendingEvents()
        #expect(store.messages.map(\.text) == ["row 1", "row 2"])
        #expect(!store.canSend)
        #expect(transport.sent.count == count)

        // IOS-CHAT-08: history preview/retry keeps its cached path even when a
        // detail reader cannot send, while a retained old page cannot retarget it.
        let actions = ChatSessionActions(store: store, target: .capture(store), canRead: false)
        let first = try #require(actions.previewHistoryEntry("e2"))
        await store.waitForPendingEvents()
        #expect(first.owner.entryPreview?.message?.text == "row 2")
        let retried = try #require(actions.retryHistoryEntry(first))
        #expect(retried != first)
        await store.waitForPendingEvents()
        #expect(retried.owner.entryPreview?.message?.text == "row 2")
        #expect(transport.sent.count == count)

        store.selectRuntime("a")
        let retained = first.owner.currentEntryPreviewHandle
        #expect(!actions.isCurrent)
        #expect(actions.previewHistoryEntry("e1") == nil)
        #expect(actions.retryHistoryEntry(retried) == nil)
        #expect(first.owner.currentEntryPreviewHandle == retained)
        #expect(transport.sent.count == count)
    }

    // SYNC-LEASE-01: more than ten advancing deliveries are not ten idle notices.
    @Test func slowWritesExtendOnlyTheirOwnTransaction() {
        let start = Date(timeIntervalSince1970: 0)
        var task = SessionSyncTransaction(runtimeId: "r", sessionId: "s", commandId: "c", range: "preview",
            boundary: nil, leaf: nil, command: [:], known: nil, historyPrefetch: nil,
            firstSentAt: start, sentAt: start, deadline: start.addingTimeInterval(150))
        for n in 1...12 {
            let now = start.addingTimeInterval(Double(n * 40))
            let renewed = task.renew(stage: "sending", lease: 60, now: now)
            #expect(renewed)
            #expect(task.deadline > now)
        }
        #expect(task.deadline == start.addingTimeInterval(570))
        task.exhausted = true
        let late = task.renew(stage: "sending", lease: 60, now: start.addingTimeInterval(600))
        #expect(!late)
    }

    @Test func pendingNoticesCannotExtendALeaseForever() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let request = try #require(transport.syncCommands.last)
        for sequence in 1...12 {
            await transport.event(["type": "session.sync.pending", "syncId": request["syncId"]!, "leaseMs": 1_000,
                "phase": "processing"], sequence: sequence, channel: "ctl")
        }
        store.advanceSessionSyncs(now: Date().addingTimeInterval(151))
        #expect(!store.isSyncing)
        let child = try #require(store.connection(for: "host-1"))
        #expect(child.sessionReads.latest(historyKey: "a", kind: .source)?.phase == .failed)
    }

    @Test func automaticHistoryPrefetchReservesSixtyEntriesFromTheCachedBoundary() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.setHistoryWindowVisible(true)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 2)
        #expect(transport.syncCommands.filter { $0["range"] as? String == "catchup" }.isEmpty)
        #expect(store.messages.map(\.text) == ["row 499", "row 500"])
        let first = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        #expect(first["beforeEntryId"] as? String == "e499")
        #expect(first["targetLeafId"] as? String == "e500")
        #expect(first["maxEntries"] as? Int == 30)
        var firstPage = rangeSnapshot(first, ids: Array(469...498), complete: false)
        firstPage["hasOlder"] = true; firstPage["rangeStatus"] = "older_available"
        await transport.event(firstPage, sequence: 3)
        await store.waitForPendingEvents()
        let second = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        #expect(second["beforeEntryId"] as? String == "e469")
        #expect(second["targetLeafId"] as? String == "e500")
        var secondPage = rangeSnapshot(second, ids: Array(439...468), complete: false)
        secondPage["hasOlder"] = true; secondPage["rangeStatus"] = "older_available"
        await transport.event(secondPage, sequence: 4)
        await store.waitForPendingEvents()
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 2)
        // Reserved pages are cached only; the visible conversation stays at its original tail.
        #expect(store.messages.count == 2)
        #expect(store.messages.first?.text == "row 499")
        #expect(store.historyLoading.isEmpty)
        #expect(transport.syncCommands.filter { $0["range"] as? String == "catchup" }.isEmpty)
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        #expect(store.messages.count == 32)
        #expect(store.messages.first?.text == "row 469")
        // The explicit read uses the reserved disk page. Its new anchor may reserve the next
        // bounded page; it must never fetch that same range again or start a root catchup.
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" && $0["beforeEntryId"] as? String == "e499" }.count == 1)
    }

    // FT-G12-RESUME-01: a new source demand arriving during a reserved history
    // page must run before its automatic successor and preserve the spent budget.
    @Test func pendingSourceRefreshPrecedesTheNextAutomaticHistoryPage() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.setHistoryWindowVisible(true)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 2)
        let first = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        store.refresh()
        var page = rangeSnapshot(first, ids: Array(469...498), complete: false)
        page["hasOlder"] = true; page["rangeStatus"] = "older_available"
        await transport.event(page, sequence: 3)
        await store.waitForPendingEvents()
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 1)
        let source = try #require(transport.syncCommands.last)
        #expect(source["range"] as? String == "preview")
        await transport.event(checkpoint(source, ids: [499, 500], hasOlder: true), sequence: 4)
        await store.waitForPendingEvents()
        let next = try #require(transport.syncCommands.last)
        #expect(next["range"] as? String == "history")
        #expect(next["beforeEntryId"] as? String == "e469")
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 2)
    }

    // The preview ACK is written after its local reserve has been registered but
    // before its disk worker returns. Inject a source demand at that exact edge.
    @Test func sourceDemandDuringLocalPrefetchDoesNotDispatchReservedPage() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.setHistoryWindowVisible(true)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        try await transport.enableHistoryWindow()
        let before = transport.syncCommands.count
        transport.onSend = { [weak store, weak transport] object in
            guard (object["command"] as? [String: Any])?["type"] as? String == "session.snapshot.ack" else { return }
            transport?.onSend = nil
            store?.refresh()
        }
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 2)
        await store.waitForPendingEvents()
        #expect(transport.syncCommands.count == before + 1)
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.isEmpty)
        let source = try #require(transport.syncCommands.last)
        #expect(source["range"] as? String == "preview")
        await transport.event(checkpoint(source, ids: [499, 500], hasOlder: true), sequence: 3)
        await store.waitForPendingEvents()
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 1)
        #expect(transport.syncCommands.last?["beforeEntryId"] as? String == "e499")
    }

    @Test func automaticHistoryPrefetchStopsAfterFourSmallPagesAndAcknowledgesDuplicates() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.setHistoryWindowVisible(true)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 2)
        for page in 0..<4 {
            let request = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
            #expect(request["beforeEntryId"] as? String == "e\(499 - page)")
            #expect(request["targetLeafId"] as? String == "e500")
            var response = rangeSnapshot(request, ids: [498 - page], complete: false)
            response["hasOlder"] = true; response["rangeStatus"] = "older_available"
            await transport.event(response, sequence: page * 2 + 3)
            await transport.event(response, sequence: page * 2 + 4)
        }
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 4)
        #expect(store.messages.map(\.text) == ["row 499", "row 500"])
        #expect(store.historyLoading.isEmpty)
    }

    // Actual envelope bytes constrain the next request, including JSON overhead. Re-entering
    // a backgrounded window must not create a fresh budget or publish its delayed reserve.
    @Test func automaticHistoryBudgetShrinksAndBackgroundCancelsTheOwnedRead() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.setHistoryWindowVisible(true)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 2)
        for page in 0..<2 {
            let request = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
            var response = rangeSnapshot(request, ids: [498 - page], complete: false)
            response["hasOlder"] = true; response["rangeStatus"] = "older_available"
            var display = try #require(response["display"] as? [String: Any])
            var rows = try #require(display["entries"] as? [[String: Any]])
            rows[0]["message"] = message("m\(498 - page)", text: String(repeating: "界", count: 16_000))
            display["entries"] = rows; response["display"] = display
            await transport.event(response, sequence: page + 3)
        }
        let pending = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        let window = try #require(pending["historyWindow"] as? [String: Any])
        #expect((window["maxBytes"] as? Int ?? 0) > 8192)
        #expect((window["maxBytes"] as? Int ?? 65536) < 40 * 1024)
        #expect(window["maxDeliveries"] as? Int == 1)
        store.setHistoryWindowVisible(false)
        var delayed = rangeSnapshot(pending, ids: [496], complete: false)
        delayed["hasOlder"] = true; delayed["rangeStatus"] = "older_available"
        await transport.event(delayed, sequence: 5)
        store.setHistoryWindowVisible(true); try await transport.acceptHistoryInterest()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 6)
        await store.waitForPendingEvents()
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 3)
        #expect(store.messages.map(\.text) == ["row 499", "row 500"])
        #expect(store.historyLoading.isEmpty)
    }

    @Test func rejectedHistoryInterestCanBeRegisteredAgain() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow(accept: false)
        let request = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" })
        await transport.emit(["type": "session.history.interest.result", "requestId": request["requestId"]!, "accepted": false])
        store.setHistoryWindowVisible(true)
        #expect(transport.sent.filter { $0["type"] as? String == "session.history.interest" }.count == 2)
    }

    /// SC91: every authenticated device.ready re-probes, so the previous probe's reply arrives late. Neither
    /// a new Host's capability reply nor v0.1.19's correlated invalid_request may surface as an error.
    @Test func lateCapabilityRepliesAfterReprobeStaySilent() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let first = try #require(transport.sent.last { $0["type"] as? String == "session.history.capabilities.request" })
        await transport.ready([runtime("a")])
        let id = try #require(first["requestId"] as? String)
        #expect(id.hasPrefix("conn:"))
        await transport.emit(["type": "session.history.capabilities", "requestId": id, "format": "v1", "maxPageBytes": 65536])
        await transport.emit(["type": "protocol.error", "requestId": id, "code": "invalid_request", "message": "请求格式无效或当前版本不支持"])
        #expect(store.errorMessage == nil)
        await transport.emit(["type": "protocol.error", "requestId": "other", "code": "invalid_request", "message": "请求格式无效或当前版本不支持"])
        #expect(store.errorMessage == nil)
        // A fatal code means the whole link is unusable, even when the Host echoes a connection-owned id.
        store.dismissFeedbackBanner()
        await transport.emit(["type": "protocol.error", "requestId": id, "code": "protocol_version_mismatch", "message": "仅支持已实现的协议 18 / 19"])
        #expect(store.errorMessage != nil)
    }

    @Test func legacyHostDoesNotStartAutomaticHistoryAndCapabilityProbeFailureIsSilent() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let request = try #require(transport.sent.last { $0["type"] as? String == "session.history.capabilities.request" })
        await transport.emit(["type": "protocol.error", "requestId": request["requestId"]!, "code": "unsupported_message"])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        #expect(store.errorMessage == nil)
        #expect(transport.syncCommands.filter { $0["range"] as? String != "preview" }.isEmpty)
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        let history = try #require(transport.syncCommands.last)
        #expect(history["range"] as? String == "history")
        #expect(history["historyWindow"] == nil)
    }

    @Test func closingTheHistoryWindowCancelsItsReservationAndPreservesTheNewConversation() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        store.setHistoryWindowVisible(true)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true))
        try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [499, 500], hasOlder: true), sequence: 2)
        let old = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        store.selectRuntime("b"); await store.waitForPendingEvents()
        var delayed = rangeSnapshot(old, ids: Array(469...498), complete: false)
        delayed["hasOlder"] = true; delayed["rangeStatus"] = "older_available"
        await transport.event(delayed, sequence: 3)
        #expect(store.selectedRuntimeId == "b")
        #expect(store.messages.isEmpty)
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 1)
    }

    @Test func toolInventoryFailureRejectsAckAndReleasesSourceRead() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        var event = checkpoint(try #require(transport.syncCommands.last), ids: [1])
        event["live"] = ["complete": true, "messages": [], "toolInventory": ["projectionVersion": 1,
            "agent": ["hostId": "host-1", "agentKind": "pi", "sessionId": "session-a"],
            "version": ["epoch": "tools", "revision": 1], "source": ["epoch": "source", "seq": 1],
            "totalCount": 0, "summaryBytes": 0]]
        await transport.event(event)
        #expect(store.isSyncing)
        let command = try #require(transport.sent.compactMap { $0["command"] as? [String: Any] }.last { $0["type"] as? String == "session.tools.open" })
        await transport.event(["type": "session.tool.read.failed", "runtimeId": "a", "requestId": command["requestId"]!, "reason": "snapshot_expired"], sequence: 2)
        #expect(!store.isSyncing)
        let ack = try #require(transport.sent.compactMap { $0["command"] as? [String: Any] }.last { $0["type"] as? String == "session.snapshot.ack" })
        #expect(ack["result"] as? String == "rejected")
        store.refresh()
        #expect(transport.syncCommands.last?["knownState"] == nil)
    }

    @Test func committedTimingsAreScopedToSelectedSession() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        var first = checkpoint(try #require(transport.syncCommands.last), ids: [1])
        first["turnTimings"] = [["turnId": "same-turn", "startedAt": 100, "durationMs": 12, "messageId": "m1"]]
        await transport.event(first)
        #expect(store.turnTimings.first?.durationMs == 12)
        store.selectRuntime("b"); await store.waitForPendingEvents()
        #expect(store.turnTimings.isEmpty)
        var second = checkpoint(try #require(transport.syncCommands.last), ids: [1])
        second["turnTimings"] = [["turnId": "same-turn", "startedAt": 200, "durationMs": 34, "messageId": "m1"]]
        await transport.event(second, runtimeId: "b")
        #expect(store.turnTimings.first?.durationMs == 34)
        store.selectRuntime("a"); await store.waitForPendingEvents()
        #expect(store.turnTimings.first?.durationMs == 12)
    }

    /// ADR-0076 DSH-DESKTOP-06: the Host's filtered first view (no `dshDesktop` key) is answered with
    /// `device.features` and replaced by the full view, so a Desktop session is never dropped in between.
    @Test func declaresDesktopFeatureAndAppliesOnlyTheFullReady() async throws {
        let (store, transport) = setup()
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "deviceId": "device-1",
            "runtimes": [runtime("dsh:web")], "hostFeatures": ["device.features"]])
        let declaration = try #require(transport.sent.last { $0["type"] as? String == "device.features" })
        #expect(declaration["features"] as? [String] == ["agent.dshDesktop"])
        #expect(store.runtimes.isEmpty)
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "deviceId": "device-1",
            "runtimes": [runtime("dsh:web"), runtime("dsh-desktop:desk")], "hostFeatures": ["device.features"],
            "dshDesktop": ["state": "attached", "reason": "attached"], "launchableAgents": ["dsh", "dshDesktop"]])
        #expect(store.runtimes.map(\.runtimeId).sorted() == ["dsh-desktop:desk", "dsh:web"])
        #expect(store.launchableAgents == ["dsh", "dshDesktop"])
        #expect(transport.sent.filter { $0["type"] as? String == "device.features" }.count == 1)
        // A Host without the negotiation is applied as before.
        await transport.ready([runtime("pi-a")])
        #expect(store.runtimes.map(\.runtimeId) == ["pi-a"])
    }

    // OPENCLAW-03: an offline Gateway does not cause repeated declarations; a
    // later advertisement or fresh handshake can still introduce the backend.
    @Test func negotiatesOpenClawOnAuthenticatedReadyEvenWhenGatewayIsOffline() async throws {
        let (store, transport) = setup()
        let hello: [String: Any] = ["type": "device.ready", "modelEpoch": "m", "runtimes": [],
            "hostFeatures": ["device.features", "agent.openclaw"], "sessionConfiguration": 1, "agents": ["pi"], "launchableAgents": ["pi"]]
        await transport.emit(hello, channel: nil)
        #expect(transport.sent.allSatisfy { $0["type"] as? String != "device.features" })
        await transport.emit(hello)
        await transport.emit(hello)
        func declarations() -> [[String: Any]] { transport.sent.filter { $0["type"] as? String == "device.features" } }
        #expect(declarations().count == 1)
        #expect(declarations().first?["features"] as? [String] == ["agent.dshDesktop", "agent.openclaw"])
        #expect(!store.openClawNegotiated)
        let offline = hello.merging(["deviceFeatures": ["agent.dshDesktop", "agent.openclaw"], "dshDesktop": NSNull()]) { _, new in new }
        await transport.emit(offline)
        await transport.emit(offline)
        #expect(store.openClawNegotiated)
        #expect(store.launchableAgents == ["pi"])
        #expect(declarations().count == 1)
        let claw = runtime("openclaw:fixture", session: "openclaw:session")
        await transport.emit(offline.merging(["runtimes": [claw], "agents": ["pi", "openclaw"], "launchableAgents": ["pi", "openclaw"]]) { _, new in new })
        #expect(store.launchableAgents == ["pi", "openclaw"])
        #expect(store.runtimes.first?.agentKind == "openclaw")
        transport.state?(.connecting, nil)
        await transport.emit(hello)
        #expect(declarations().count == 2)
        await transport.ready([])
        #expect(!store.openClawNegotiated)
        #expect(!store.supportsSessionConfiguration(for: "openclaw"))
    }

    // HERMES-UI-01: negotiated ready keeps the native Hermes identity rather than treating it as Pi.
    @Test func appliesNegotiatedHermesRuntime() async throws {
        let (store, transport) = setup()
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "deviceId": "device-1",
            "runtimes": [], "hostFeatures": ["device.features", "agent.hermes"]])
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "deviceId": "device-1",
            "runtimes": [runtime("hermes:fixture")], "hostFeatures": ["device.features", "agent.hermes"],
            "dshDesktop": NSNull(), "launchableAgents": ["hermes"]])
        #expect(store.launchableAgents == ["hermes"])
        #expect(store.runtimes.map(\.runtimeId) == ["hermes:fixture"])
    }

    @Test func authenticatedDesktopAvailabilityClearsWhenOmitted() async throws {
        let (store, transport) = setup()
        await transport.emit(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "runtimes": [],
            "codexDesktop": ["state": "closed", "reason": "Open the desktop app"]])
        #expect(store.codexDesktop?.state == "closed")
        #expect(store.codexDesktop?.reason == "Open the desktop app")
        await transport.ready([])
        #expect(store.codexDesktop == nil)
    }

    @Test func byteBoundedHistoryPagesCommitAndContinueInsteadOfFailing() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [40, 41], hasOlder: true))
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        let history = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        var page = rangeSnapshot(history, ids: Array(30...39), complete: false)
        page["hasOlder"] = true; page["rangeStatus"] = "older_available"
        await transport.event(page, sequence: 2)
        #expect(store.messages.count == 12)
        #expect(store.messages.first?.text == "row 30")
        #expect(store.historyErrors["a"] == nil)
        #expect(store.hasOlderHistory["a"] == true)
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        let next = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        #expect(next["beforeEntryId"] as? String == "e30")
    }

    @Test func compactionWindowOutsideTheBoundedGraphRemovesOldDisplayedMessages() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: Array(1...500)))
        var patch: [String: Any] = ["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 2,
            "source": ["epoch": "source", "seq": 2, "ready": true], "head": ["leafId": "e500"],
            "entries": [], "display": ["projectionVersion": 3, "windowStart": "e200", "entries": []]]
        await transport.event(patch, sequence: 2)
        #expect(store.messages.count == 301)
        #expect(store.messages.first?.text == "row 200")
        patch["baseSeq"] = 2; patch["seq"] = 3; patch["source"] = ["epoch": "source", "seq": 3, "ready": true]
        patch["display"] = ["projectionVersion": 3, "windowStart": "e220", "entries": [["entryId": "e220", "message": NSNull()]]]
        await transport.event(patch, sequence: 3)
        #expect(store.messages.first?.text == "row 221")
        #expect(!store.messages.contains { $0.text == "row 1" || $0.text == "row 200" })
    }

    @Test func fullEntryRequestsResolveDisplayMessageIdsToCanonicalEntries() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.previewEntry("m1")
        let request = try #require(transport.sent.last?["command"] as? [String: Any])
        #expect(request["type"] as? String == "session.entry.request")
        #expect(request["entryId"] as? String == "e1")
    }

    /// IOS-CHAT-05: the initial Host binding exists before an offline page can
    /// retain domains, so its first authenticated connection keeps that lease.
    @Test func offlinePageLeaseSurvivesTheInitialHostConnection() async throws {
        let transport = TestTransport()
        let source = HostConnection(secure: MemorySecureStore(), transport: transport, autoConnect: false, preferences: nil)
        transport.drain = { [weak source] in await source?.waitForPendingEvents() }
        let summary = try JSONDecoder().decode(RuntimeSummary.self, from: JSONSerialization.data(withJSONObject: runtime("a")))
        let lease = try #require(source.agentState.retainInterest(runtime: summary, domains: AgentState.chatDomains))
        source.connect(hostId: "host-1")
        await transport.ready([runtime("a")])
        let request = try #require(transport.sent.last {
            $0["type"] as? String == "agent.state.request" && $0["scope"] as? String == "agent" && $0["runtimeId"] as? String == "a"
        })
        #expect(AgentState.chatDomains.isSubset(of: Set(request["domains"] as? [String] ?? [])))
        source.releaseChatInterest(lease)
        let released = try #require(transport.sent.last {
            $0["type"] as? String == "agent.state.request" && $0["scope"] as? String == "agent" && $0["runtimeId"] as? String == "a"
        })
        #expect(Set(released["domains"] as? [String] ?? []) == AgentState.homeDomains)
        source.shutdown()
    }

    /// A stale page releases against the original source's current runtime,
    /// never by replaying the session captured before catalog replacement.
    @Test func chatInterestCleanupDoesNotReplayAReplacedSession() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let source = try #require(store.connection(for: "host-1"))
        let lease = try #require(source.acquireChatInterest(runtimeId: "a", sessionId: "session-a"))
        await transport.ready([runtime("a", session: "replacement")])
        let count = transport.sent.count
        source.releaseChatInterest(lease)
        #expect(transport.sent.count == count)
        let request = try #require(transport.sent.last { $0["type"] as? String == "agent.state.request" })
        #expect(request["sessionId"] as? String == "replacement")
        #expect(Set(request["domains"] as? [String] ?? []) == AgentState.homeDomains)
    }

    /// Retry rotates the exact read while preserving the canonical entry. Old
    /// completion, close and retry callbacks cannot consume the replacement.
    @Test func entryPreviewHandlesFenceRetriesCompletionAndCleanup() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        let source = try #require(store.connection(for: "host-1"))
        let first = try #require(source.previewEntry("m1"))
        let retried = try #require(source.retryPreview(expected: first))
        #expect(first != retried)
        #expect(retried.entryId == "e1")
        let retryCommand = try #require(transport.sent.last?["command"] as? [String: Any])
        #expect(retryCommand["entryId"] as? String == "e1")
        let count = transport.sent.count
        source.dismissPreview(expected: first)
        #expect(source.retryPreview(expected: first) == nil)
        #expect(transport.sent.count == count)
        await transport.event(["type": "session.entry.result", "requestId": first.requestId, "entryId": "e1",
            "entry": ["data": ["message": message("old", text: "stale")]]], sequence: 2)
        #expect(source.entryPreview?.message == nil)
        await transport.event(["type": "session.entry.result", "requestId": retried.requestId, "entryId": "e1",
            "entry": ["data": ["message": message("current", text: "fresh")]]], sequence: 3)
        #expect(source.entryPreview?.message?.text == "fresh")
        let newer = try #require(source.previewEntry("other"))
        source.dismissPreview(expected: retried)
        #expect(source.ownsEntryPreview(newer))
        #expect(source.retryPreview(expected: retried) == nil)
        source.dismissPreview(expected: newer)
        #expect(source.entryPreview == nil)
    }

    @Test func refreshDuringToolInventoryReadWaitsAndVerifiedOldReferenceFinishes() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        func tool(_ revision: Int) -> [String: Any] {
            ["projectionVersion": 1, "tool": ["agent": ["hostId": "host-1", "agentKind": "pi", "sessionId": "session-a"], "toolCallId": "call"],
             "toolName": "shell", "phase": "running", "order": revision, "contents": []]
        }
        func reference(_ revision: Int) throws -> [String: Any] {
            ["projectionVersion": 1, "agent": ["hostId": "host-1", "agentKind": "pi", "sessionId": "session-a"],
             "version": ["epoch": "tools", "revision": revision], "source": ["epoch": "source", "seq": revision],
             "totalCount": 1, "summaryBytes": try JSONSerialization.data(withJSONObject: tool(revision), options: [.withoutEscapingSlashes]).count]
        }
        let first = try reference(1), second = try reference(2)
        var event = checkpoint(try #require(transport.syncCommands.last), ids: [1])
        event["live"] = ["complete": true, "messages": [], "toolInventory": first]
        await transport.event(event)
        await transport.event(event, sequence: 2)
        #expect(!transport.sent.compactMap { $0["command"] as? [String: Any] }.contains { $0["type"] as? String == "session.snapshot.ack" && $0["result"] as? String == "rejected" })
        store.refresh()
        #expect(transport.syncCommands.count == 1)
        await transport.event(["type": "session.patch", "sessionId": "session-a", "baseSeq": 1, "seq": 2,
            "source": ["epoch": "source", "seq": 2, "ready": true], "head": ["leafId": "e1"],
            "live": ["complete": true, "messages": [], "toolInventory": second]], sequence: 3)
        await transport.event(["type": "session.tools.patch", "runtimeId": "a", "agent": first["agent"]!,
            "version": second["version"]!, "source": second["source"]!, "baseRevision": 1, "upserts": [tool(2)], "removes": []], sequence: 4)
        let open = try #require(transport.sent.compactMap { $0["command"] as? [String: Any] }.last { $0["type"] as? String == "session.tools.open" })
        let descriptor: [String: Any] = ["snapshotId": "fixed", "agent": first["agent"]!, "version": first["version"]!, "source": first["source"]!, "totalCount": 1]
        await transport.event(["type": "session.tools.opened", "runtimeId": "a", "requestId": open["requestId"]!, "snapshot": descriptor], sequence: 5)
        let read = try #require(transport.sent.compactMap { $0["command"] as? [String: Any] }.last { $0["type"] as? String == "session.tools.read" })
        await transport.event(["type": "session.tools.page", "runtimeId": "a", "requestId": read["requestId"]!, "snapshot": descriptor,
            "startIndex": 0, "endIndex": 1, "tools": [tool(1)], "nextCursor": NSNull()], sequence: 6)
        #expect(transport.syncCommands.count == 2)
        let latest = try #require(transport.syncCommands.last?["knownState"] as? [String: Any])
        #expect(latest["seq"] as? Int64 == 2)
        #expect(transport.sent.compactMap { $0["command"] as? [String: Any] }.contains { $0["type"] as? String == "session.snapshot.ack" && $0["result"] as? String == "applied" })
        let child = try #require(store.connection(for: "host-1"))
        #expect(child.sessionReads.operations.values.contains { $0.kind == .source && $0.phase == .succeeded })
    }

    @Test func reconnectDropsObsoleteToolDependenciesAndRequestsFreshSource() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        var event = checkpoint(try #require(transport.syncCommands.last), ids: [1])
        event["live"] = ["complete": true, "messages": [], "toolInventory": ["projectionVersion": 1,
            "agent": ["hostId": "host-1", "agentKind": "pi", "sessionId": "session-a"],
            "version": ["epoch": "tools", "revision": 1], "source": ["epoch": "source", "seq": 1],
            "totalCount": 0, "summaryBytes": 0]]
        await transport.event(event)
        #expect(store.isSyncing)
        transport.state?(.offline, nil)
        await transport.ready([runtime("a")])
        #expect(transport.syncCommands.count == 2)
        #expect(transport.syncCommands.last?["knownState"] == nil)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [2]), sequence: 1)
        #expect(store.messages.map(\.text) == ["row 2"])
        #expect(!store.isSyncing)
    }

    @Test func unsentHistoryFallbackReleasesLoadingAndCanRetry() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [2, 3], hasOlder: true))
        transport.acceptsSends = false
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        #expect(store.historyLoading.isEmpty)
        #expect(store.historyErrors["a"]?.contains("未送达") == true)
        transport.acceptsSends = true
        #expect(store.loadOlderHistory()); await store.waitForPendingEvents()
        #expect(transport.syncCommands.last?["range"] as? String == "history")
    }

    // PERF-08: queued payloads retain the ownership at admission, even when an
    // offline/online pair reuses the same runtime and session IDs before draining.
    @Test func queuedRuntimeEventsCannotCrossAnOwnershipBoundary() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        transport.receive?(["type": "runtime.event", "runtimeId": "a", "sequence": 1,
            "event": ["type": "message.started", "message": ["messageId": "old", "role": "assistant",
                "content": [["type": "text", "text": "old owner"]], "timestamp": 1]]], "msg")
        transport.receive?(["type": "runtime.offline", "runtimeId": "a"], "ctl")
        transport.receive?(["type": "runtime.online", "runtime": runtime("a")], "ctl")
        await store.waitForPendingEvents()
        #expect(store.messages.isEmpty)
        await transport.event(["type": "message.started", "message": ["messageId": "new", "role": "assistant",
            "content": [["type": "text", "text": "new owner"]], "timestamp": 2]])
        #expect(store.messages.map(\.text) == ["new owner"])
    }

    @Test func runtimeReplacementDuringDiskCommitCannotPublishOrPersistTheOldSnapshot() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let transport = TestTransport(), secure = MemorySecureStore(), gate = SingleCommitGate()
        let replacement = runtime("a")
        let worker = SessionHistoryWorker(root: root.appendingPathComponent("SessionHistory"), beforeCommit: {
            guard gate.claim() else { return }
            let resumed = DispatchSemaphore(value: 0)
            Task { @MainActor in
                transport.receive?(["type": "runtime.offline", "runtimeId": "a"], "ctl")
                transport.receive?(["type": "runtime.online", "runtime": replacement], "ctl")
                resumed.signal()
            }
            _ = resumed.wait(timeout: .now() + 5)
        })
        let pairing = try #require(secure.hosts.first)
        let child = HostConnection(secure: secure, transport: transport, preferences: nil, transferRoot: root,
            initialPairing: pairing, isolated: true, historyWorker: worker)
        transport.drain = { [weak child] in await child?.waitForPendingEvents() }
        await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        #expect(child.messages.isEmpty)
        #expect(try await worker.entry(host: pairing, sessionId: "session-a", entryId: "e1") == nil)
        #expect(transport.syncCommands.count >= 2)
        var fresh = checkpoint(try #require(transport.syncCommands.last), ids: [2])
        fresh["entries"] = [["entryId": "e2", "parentId": NSNull()]]
        await transport.event(fresh, sequence: 2)
        #expect(child.messages.map(\.text) == ["row 2"])
        #expect(!child.isSyncing)
        child.shutdown()
    }

    // FT-G12-RESUME-01: a hidden window can miss its final reply. Its accepted
    // subscription reconciles immediately, independent of the periodic cooldown.
    @Test func returningHistoryInterestReconcilesLatestTailOnce() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]), sequence: 2)
        store.setHistoryWindowVisible(false); try await transport.acceptHistoryInterest()
        let before = transport.syncCommands.count
        store.setHistoryWindowVisible(true)
        let interest = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        try await transport.acceptHistoryInterest(interest)
        #expect(transport.syncCommands.count == before + 1)
        try await transport.acceptHistoryInterest(interest)
        store.setHistoryWindowVisible(true); store.reconcileHistoryWindow()
        #expect(transport.syncCommands.count == before + 1)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1, 2], seq: 2), sequence: 3)
        #expect(store.messages.map(\.text) == ["row 1", "row 2"])
    }

    // A preview started before the window reopened cannot satisfy the newer
    // demand, including an unchanged response. Keep a single successor read.
    @Test func returningHistoryInterestSurvivesAnOlderInflightPreview() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow()
        let old = try #require(transport.syncCommands.last)
        store.setHistoryWindowVisible(false)
        store.setHistoryWindowVisible(true); try await transport.acceptHistoryInterest()
        let count = transport.syncCommands.count
        var unchanged = checkpoint(old, ids: [1]); unchanged["selection"] = "unchanged"
        await transport.event(unchanged, sequence: 2)
        #expect(transport.syncCommands.count == count + 1)
        #expect(transport.syncCommands.last?["syncId"] as? String != old["syncId"] as? String)
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1, 2], seq: 2), sequence: 3)
        #expect(store.messages.map(\.text) == ["row 1", "row 2"])
        #expect(!store.isSyncing)
    }

    // An exhausted preview retains its immutable identity for a late reply. A
    // resumed subscription still needs a successor source read before prefetch.
    @Test(arguments: ["unchanged", "snapshot"])
    func returningHistoryInterestSurvivesAnExhaustedPreview(selection: String) async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [2, 3], hasOlder: true))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow()
        let old = try #require(transport.syncCommands.last)
        store.setHistoryWindowVisible(false); try await transport.acceptHistoryInterest()
        store.advanceSessionSyncs(now: Date().addingTimeInterval(151))
        #expect(!store.isSyncing)
        store.setHistoryWindowVisible(true); try await transport.acceptHistoryInterest()
        let count = transport.syncCommands.count
        #expect(transport.syncCommands.last?["syncId"] as? String == old["syncId"] as? String)

        var late = checkpoint(old, ids: [2, 3], hasOlder: true); late["selection"] = selection
        await transport.event(late, sequence: 2)
        #expect(transport.syncCommands.count == count + 1)
        let successor = try #require(transport.syncCommands.last)
        #expect(successor["syncId"] as? String != old["syncId"] as? String)
        #expect(successor["range"] as? String == "preview")
        #expect(store.isSyncing)

        await transport.event(checkpoint(successor, ids: [2, 3, 4], seq: 2, hasOlder: true), sequence: 3)
        #expect(store.messages.map(\.text) == ["row 2", "row 3", "row 4"])
        #expect(!store.isSyncing)
        #expect(transport.syncCommands.count == count + 2)
        #expect(transport.syncCommands.last?["range"] as? String == "history")
        #expect(transport.syncCommands.last?["historyWindow"] != nil)
    }

    // Closing, switching the runtime or reconnecting retires old subscription
    // acknowledgements; they cannot enqueue a read for another window.
    @Test func obsoleteHistoryInterestCannotRefreshClosedOrReplacedWindows() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow(accept: false)
        let old = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        store.setHistoryWindowVisible(false)
        let closedCount = transport.syncCommands.count
        try await transport.acceptHistoryInterest(old); try await transport.acceptHistoryInterest()
        #expect(transport.syncCommands.count == closedCount)
        store.setHistoryWindowVisible(true)
        let previous = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        store.selectRuntime("b"); await store.waitForPendingEvents()
        let switchedCount = transport.syncCommands.count
        try await transport.acceptHistoryInterest(previous)
        #expect(transport.syncCommands.count == switchedCount)
        #expect(store.selectedRuntimeId == "b")
        let beforeReconnect = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        transport.state?(.offline, nil); await transport.ready([runtime("b")])
        let reconnectCount = transport.syncCommands.count
        try await transport.acceptHistoryInterest(beforeReconnect)
        #expect(transport.syncCommands.count == reconnectCount)
    }

    // Interest results require the same authenticated envelope as source reads;
    // a bare relay frame must not consume the current acknowledgement owner.
    @Test func unauthenticatedHistoryInterestCannotConsumeTheCurrentRequest() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow(accept: false)
        let id = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        let before = transport.syncCommands.count
        await transport.emit(["type": "session.history.interest.result", "requestId": id, "accepted": true], channel: nil)
        #expect(transport.syncCommands.count == before)
        try await transport.acceptHistoryInterest(id)
        #expect(transport.syncCommands.count == before + 1)
    }

    // Runtime metadata may legally omit a session. Interest must close both
    // target fields together when selection or offline fallback reaches it.
    @Test func runtimeWithoutSessionClosesHistoryInterestWithBothNullTargets() async throws {
        let (store, transport) = setup()
        var pending = runtime("pending"); pending["sessionId"] = nil
        await transport.ready([runtime("a"), pending])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow()
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]), sequence: 2)
        let before = transport.syncCommands.count
        store.selectRuntime("pending")
        #expect(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["runtimeId"] is NSNull)
        store.setHistoryWindowVisible(true)
        let closed = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" })
        #expect(closed["runtimeId"] is NSNull)
        #expect(closed["sessionId"] is NSNull)
        try await transport.acceptHistoryInterest(closed["requestId"])
        #expect(transport.syncCommands.count == before)
        store.selectRuntime("a")
        await transport.emit(["type": "runtime.offline", "runtimeId": "a"])
        #expect(store.selectedRuntimeId == "pending")
        #expect(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["runtimeId"] is NSNull)
    }

    // Lost ACKs are retried even while the last source confirmation is inside
    // its 60-second cooldown. A late ACK from the first attempt is ignored.
    @Test func lostHistoryInterestAcknowledgementCanRecoverInsideCooldown() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [1]))
        store.setHistoryWindowVisible(true); try await transport.enableHistoryWindow(accept: false)
        let old = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"])
        let child = try #require(store.connection(for: "host-1"))
        child.reconcileHistoryWindow(now: Date().addingTimeInterval(21))
        let next = try #require(transport.sent.last { $0["type"] as? String == "session.history.interest" }?["requestId"] as? String)
        #expect(next != old as? String)
        let before = transport.syncCommands.count
        try await transport.acceptHistoryInterest(old)
        #expect(transport.syncCommands.count == before)
        try await transport.acceptHistoryInterest(next)
        #expect(transport.syncCommands.count == before + 1)
    }

    @Test func hiddenToolModeChainsHistoryPagesWithPacingUntilVisibleMessageOrFuse() async throws {
        let (store, transport) = setup()
        store.activeConnection.setShowToolOutput(false)
        // Exercise both freePages (1..3 at 0ms) and page 4+ paced delay cleanly in unit tests.
        store.activeConnection.hiddenToolHistoryDelayNanoseconds = 5_000_000
        await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [10], hasOlder: true))
        #expect(store.chatTranscript.rows.count == 1)

        func toolRangeSnapshot(_ request: [String: Any], entryId: Int, hasOlder: Bool = true) -> [String: Any] {
            var snap = rangeSnapshot(request, ids: [entryId])
            snap["hasOlder"] = hasOlder
            snap["rangeStatus"] = hasOlder ? "older_available" : "complete"
            snap["entries"] = [["entryId": "e\(entryId)", "parentId": entryId > 1 ? "e\(entryId - 1)" as Any : NSNull(),
                                "type": "message", "timestamp": "2026-10-29T00:00:00Z", "data": [:]]]
            snap["display"] = ["projectionVersion": 3, "entries": [[
                "entryId": "e\(entryId)",
                "message": [
                    "messageId": "m\(entryId)",
                    "role": "tool",
                    "toolCallId": "tc-\(entryId)",
                    "toolName": "bash",
                    "content": [["type": "text", "text": "tool output \(entryId)"]],
                    "timestamp": entryId,
                ],
            ]]]
            return snap
        }

        // Single user pull chains across 4 tool-only pages (e9, e8, e7, e6) automatically,
        // keeping historyLoading active, and stops immediately once e5 brings a visible message.
        #expect(store.loadOlderHistory())
        await store.waitForPendingEvents()
        var seq = 2
        for toolId in [9, 8, 7, 6] {
            #expect(store.historyLoading.contains("a"))
            let req = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
            #expect(req["beforeEntryId"] as? String == "e\(toolId + 1)")
            await transport.event(toolRangeSnapshot(req, entryId: toolId, hasOlder: true), sequence: seq)
            seq += 1
        }
        // After 4 hidden-tool pages (past freePages = 3), it is still loading and already requested e5.
        #expect(store.historyLoading.contains("a"))
        let visibleReq = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        #expect(visibleReq["beforeEntryId"] as? String == "e6")
        let countBeforeVisible = transport.syncCommands.count
        var visibleSnap = rangeSnapshot(visibleReq, ids: [5])
        visibleSnap["hasOlder"] = true
        visibleSnap["rangeStatus"] = "older_available"
        await transport.event(visibleSnap, sequence: seq)
        seq += 1

        // Settled immediately upon receiving visible e5 — no extra request emitted, loading cleared!
        #expect(store.historyLoading.isEmpty)
        #expect(transport.syncCommands.count == countBeforeVisible)
        #expect(store.chatTranscript.rows.count == 2)
        #expect(store.chatTranscript.rows.map { $0.messages.first?.text ?? "" } == ["row 5", "row 10"])

        // Safety fuse cap stops cleanly without hanging historyLoading, and next pull gets a fresh budget.
        store.activeConnection.maxHiddenToolHistoryEntries = 2
        #expect(store.loadOlderHistory())
        await store.waitForPendingEvents()
        for toolId in [4, 3] {
            let req = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
            #expect(req["beforeEntryId"] as? String == "e\(toolId + 1)")
            await transport.event(toolRangeSnapshot(req, entryId: toolId, hasOlder: true), sequence: seq)
            seq += 1
        }
        #expect(store.historyLoading.isEmpty)

        // Re-enabling showToolOutput immediately restores all intermediate tool entries with zero data loss.
        store.activeConnection.setShowToolOutput(true)
        await store.waitForPendingEvents()
        #expect(store.messages.map(\.messageId) == ["m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10"])
    }

    @Test func hiddenToolPacingSleepKeepsHistoryLoadingTrueAndMergesConcurrentPulls() async throws {
        let (store, transport) = setup()
        store.activeConnection.setShowToolOutput(false)
        // Use a 120ms sleep on page 4+ so we can inspect state mid-sleep before waitForPendingEvents drains it.
        store.activeConnection.hiddenToolHistoryDelayNanoseconds = 120_000_000
        await transport.ready([runtime("a")])
        await transport.event(checkpoint(try #require(transport.syncCommands.last), ids: [10], hasOlder: true))

        func blankPlusToolRangeSnapshot(_ request: [String: Any], entryId: Int, hasOlder: Bool = true) -> [String: Any] {
            var snap = rangeSnapshot(request, ids: [entryId])
            snap["hasOlder"] = hasOlder
            snap["rangeStatus"] = hasOlder ? "older_available" : "complete"
            snap["entries"] = [["entryId": "e\(entryId)", "parentId": entryId > 1 ? "e\(entryId - 1)" as Any : NSNull(),
                                "type": "message", "timestamp": "2026-10-29T00:00:00Z", "data": [:]]]
            snap["display"] = ["projectionVersion": 3, "entries": [[
                "entryId": "e\(entryId)",
                "message": [
                    "messageId": "m\(entryId)",
                    "role": "assistant",
                    "content": [
                        ["type": "text", "text": "  \n "],
                        ["type": "tool_call", "toolCallId": "tc-\(entryId)", "toolName": "bash"],
                    ],
                    "timestamp": entryId,
                ],
            ]]]
            return snap
        }

        #expect(store.loadOlderHistory())
        await store.waitForPendingEvents()
        var seq = 2
        // Pages 1..2 (e9, e8) run with 0ms pacing.
        for entryId in [9, 8] {
            #expect(store.historyLoading.contains("a"))
            let req = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
            #expect(req["beforeEntryId"] as? String == "e\(entryId + 1)")
            await transport.event(blankPlusToolRangeSnapshot(req, entryId: entryId, hasOlder: true), sequence: seq)
            seq += 1
        }

        // Disable automatic test draining on page 3 (e7, continuationPages becomes 3 >= freePages),
        // so we can observe the Store while the 120ms Task.sleep is still suspended!
        let savedDrain = transport.drain
        transport.drain = nil
        let req7 = try #require(transport.syncCommands.last { $0["range"] as? String == "history" })
        #expect(req7["beforeEntryId"] as? String == "e8")
        await transport.event(blankPlusToolRangeSnapshot(req7, entryId: 7, hasOlder: true), sequence: seq)
        seq += 1

        // Give eventTask + installCachedPage a few ms to enter the 120ms Task.sleep, without letting 120ms elapse.
        try await Task.sleep(nanoseconds: 25_000_000)
        // P1-1 verification: during the 120ms pacing sleep (after finishSync(readPhase: nil)),
        // historyLoading MUST stay true with zero false flicker, and e6 has not been requested yet!
        #expect(store.historyLoading.contains("a"))
        let sentBeforeWake = transport.syncCommands.filter { $0["range"] as? String == "history" }.count
        #expect(sentBeforeWake == 3)

        // Calling loadOlderHistory() during WAITING sleep must not spawn a duplicate concurrent hop.
        let duplicateResult = store.loadOlderHistory()
        #expect(!duplicateResult)
        #expect(store.historyLoading.contains("a"))
        #expect(transport.syncCommands.filter { $0["range"] as? String == "history" }.count == 3)

        // Now let the 120ms sleep finish and verify exactly ONE request for e6 was emitted.
        transport.drain = savedDrain
        await store.waitForPendingEvents()
        let historyRequestsAfterWake = transport.syncCommands.filter { $0["range"] as? String == "history" }
        #expect(historyRequestsAfterWake.count == 4)
        let req6 = try #require(historyRequestsAfterWake.last)
        #expect(req6["beforeEntryId"] as? String == "e7")
        #expect(store.historyLoading.contains("a"))

        // Respond with visible message e6 -> historyLoading remains true until installCachedPage
        // completes inside applyReadEffect, then settles cleanly to false with zero leak!
        transport.drain = nil
        var visibleSnap = rangeSnapshot(req6, ids: [6])
        visibleSnap["hasOlder"] = true
        visibleSnap["rangeStatus"] = "older_available"
        await transport.event(visibleSnap, sequence: seq)
        transport.drain = savedDrain
        await store.waitForPendingEvents()
        #expect(store.historyLoading.isEmpty)
        #expect(store.messages.map(\.messageId) == ["m6", "m7", "m8", "m9", "m10"])
        #expect(store.chatTranscript.rows.map { $0.messages.first?.text ?? "" } == ["row 6", "row 10"])
    }

    @Test func generationOrBranchTurnoverDuringLocalHopAndOfflineReconnectClearsHistoryLoading() async throws {
        let (store, transport) = setup()
        store.activeConnection.setShowToolOutput(false)
        store.activeConnection.hiddenToolHistoryDelayNanoseconds = 150_000_000
        await transport.ready([runtime("a")])

        // Seed 35 entries in SQLite cache (e1 visible, e2..e5 blank+tool, e6..e35 visible preview window)
        // so offline history paging hits local disk pages and enters WAITING sleep.
        let initialReq = try #require(transport.syncCommands.last)
        var allEntries: [[String: Any]] = []
        var allDisplay: [[String: Any]] = []
        for i in 1...35 {
            allEntries.append([
                "entryId": "e\(i)",
                "parentId": i > 1 ? "e\(i - 1)" as Any : NSNull(),
                "type": "message",
                "timestamp": "2026-10-29T00:00:00Z",
                "data": [:],
            ])
            if (2...5).contains(i) {
                allDisplay.append([
                    "entryId": "e\(i)",
                    "message": [
                        "messageId": "m\(i)",
                        "role": "assistant",
                        "content": [["type": "tool_call", "toolCallId": "tc-\(i)", "toolName": "read"]],
                        "timestamp": i,
                    ],
                ])
            } else {
                allDisplay.append([
                    "entryId": "e\(i)",
                    "message": message("m\(i)", text: "row \(i)"),
                ])
            }
        }
        var fullSeed = snapshot(initialReq, text: "seed")
        fullSeed["entries"] = allEntries
        fullSeed["display"] = ["projectionVersion": 3, "entries": allDisplay]
        fullSeed["cursor"] = ["leafId": "e35"]
        fullSeed["hasOlder"] = false
        await transport.event(fullSeed, sequence: 1)

        // Go offline and open the cached session (firstPage loads the latest 30 entries: e6..e35, hasOlder == true).
        transport.state?(.offline, nil)
        let session = SessionSummary(sessionId: "session-a", cwd: "/repo", createdAt: 0, modifiedAt: 0, messageCount: 35)
        #expect(store.openCachedSession(session))
        await store.waitForPendingEvents()
        let cachedKey = "cached:session-a"
        #expect(store.selectedRuntimeId == cachedKey)
        #expect(store.hasOlderHistory[cachedKey] == true)

        // Case A (P1-2.1): Trigger local history read, and immediately rotate branch before the local actor hop returns.
        #expect(store.loadOlderHistory())
        #expect(store.historyLoading.contains(cachedKey))
        store.selectCachedBranch("e34")
        await store.waitForPendingEvents()
        #expect(!store.historyLoading.contains(cachedKey))

        // Re-open cached session at e35 (where e2..e5 are tool-only) and trigger background reconnect (.secured)
        // right while applyReadEffect / local hop is active (P1-2.2: historyGeneration changes without clearSyncs()).
        #expect(store.openCachedSession(session))
        await store.waitForPendingEvents()
        #expect(store.hasOlderHistory[cachedKey] == true)
        #expect(store.loadOlderHistory())
        #expect(store.historyLoading.contains(cachedKey))
        transport.state?(.secured, nil)
        await store.waitForPendingEvents()
        #expect(!store.historyLoading.contains(cachedKey))

        // Also verify P3-1 & P3-NEW-1: a preview HostConnection (preferences == nil, followsSharedDisplaySettings == true)
        // inherits OrbisDisplaySettings.shared.showToolOutput AND dynamically tracks runtime toggles (stopping after shutdown()),
        // while isolated test connections (followsSharedDisplaySettings == false) remain hermetically decoupled from global singleton writes.
        let previousShared = OrbisDisplaySettings.shared.showToolOutput
        defer { OrbisDisplaySettings.shared.setShowToolOutput(previousShared) }
        OrbisDisplaySettings.shared.setShowToolOutput(false)
        let isolatedTestConn = HostConnection(secure: MemorySecureStore(), transport: TestTransport(), autoConnect: false, preferences: nil, isolated: true)
        #expect(isolatedTestConn.showToolOutput == true)
        let previewTransport = TestTransport()
        let previewConn = HostConnection(secure: MemorySecureStore(), transport: previewTransport, autoConnect: false, preferences: nil, isolated: true, followsSharedDisplaySettings: true)
        #expect(previewConn.showToolOutput == false)
        OrbisDisplaySettings.shared.setShowToolOutput(true)
        await previewConn.waitForPendingEvents()
        #expect(previewConn.showToolOutput == true)
        OrbisDisplaySettings.shared.setShowToolOutput(false)
        await previewConn.waitForPendingEvents()
        #expect(previewConn.showToolOutput == false)
        #expect(isolatedTestConn.showToolOutput == true)
        previewConn.shutdown()
        isolatedTestConn.shutdown()
        OrbisDisplaySettings.shared.setShowToolOutput(true)
        #expect(previewConn.showToolOutput == false)
    }

}

/// PERF-12: a keystroke used to publish the whole Host connection, re-rendering every mounted
/// page (iPad: drawer, three root pages and the chat). Android keeps the editor text local and
/// only persists it; iOS must do the same while store-originated draft writes still reach a
/// visible composer.
extension StoreTests {
    private final class PublicationCount { var value = 0 }

    /// Lets the hub's coalesced publication (scheduled after a yield) run if anything was scheduled.
    private func settlePublications(_ store: OrbisStore) async {
        for _ in 0..<5 { await Task.yield() }
        await store.waitForPendingEvents()
        for _ in 0..<5 { await Task.yield() }
    }

    @Test func keystrokeDraftEditsPersistWithoutPublishingScreens() async throws {
        let suite = "orbis-composer-draft-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let transport = TestTransport()
        let store = OrbisStore(secure: MemorySecureStore(), transport: transport, preferences: preferences)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }
        await transport.ready([runtime("a")])
        await settlePublications(store)
        let selected = try #require(store.selectedRuntime)
        let hub = PublicationCount(), connection = PublicationCount()
        let observers = [store.objectWillChange.sink { _ in hub.value += 1 },
                         store.activeConnection.objectWillChange.sink { _ in connection.value += 1 }]
        defer { observers.forEach { $0.cancel() } }
        let revision = store.draftRevision
        let sessionKey = localSessionKey(host: store.selectedHost, runtime: selected)
        for marked in ["n", "ni", "ni h", "ni ha", "ni hao"] {
            store.editDraft(marked, for: selected, persist: false)
            #expect(store.draft(for: selected) == marked)
        }
        let uncommitted = preferences.dictionary(forKey: "orbis.sessionDrafts") as? [String: String]
        #expect(uncommitted?[sessionKey] == nil)
        for text in ["h", "he", "hel", "hello", "", "你", "你好"] {
            store.editDraft(text, for: selected)
            #expect(store.draft(for: selected) == text)
        }
        await settlePublications(store)
        #expect(connection.value == 0)
        #expect(hub.value == 0)
        #expect(store.draftRevision == revision)
        // Persisted immediately on committed edits in the existing format, like Android's per-key apply().
        let stored = preferences.dictionary(forKey: "orbis.sessionDrafts") as? [String: String]
        #expect(stored?[sessionKey] == "你好")
    }

    @Test func storeOriginatedDraftWritesAdvanceTheComposerRevision() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [
            ["name": "skill", "source": "builtin", "argument": ["kind": "text", "required": true]]
        ]]], sequence: 1, channel: "ctl")
        let selected = try #require(store.selectedRuntime)
        store.editDraft("/skill keep", for: selected)
        let typed = store.draftRevision
        #expect(store.executeSlash("skill", args: "keep", composerDraft: store.draft(for: selected)))
        let id = try #require(transport.sent.last?["commandId"])
        await transport.event(["type": "command.result", "commandId": id, "ok": true], sequence: 2, channel: "ctl")
        #expect(store.draft(for: selected).isEmpty)
        #expect(store.draftRevision != typed, "A visible composer must reload the cleared draft")
        let cleared = store.draftRevision
        store.saveDraft("restored by the store", for: selected)
        #expect(store.draftRevision != cleared)
        #expect(store.draft(for: selected) == "restored by the store")
    }
}

/// IOS-CHAT-02: source observations, page targets and regional publications are tested
/// against the real Hub/HostConnection, including Published's pre-mutation delivery.
extension StoreTests {
    @Test func chatPublicationObservesAllFourSourcesAndCoalescesOneEvent() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await settlePublications(store)
        let screens = store.chatScreens, source = store.activeConnection
        let channels = ChatRegionCounter.observe(screens)
        let publishers = [source.objectWillChange, source.agentState.objectWillChange,
                          source.transfers.objectWillChange, source.notifications.objectWillChange]
        // All four sources are captured, but an equal region never invalidates its reader.
        for publisher in publishers {
            let captured = screens.captureRevision
            publisher.send()
            await screens.waitForPending()
            #expect(screens.captureRevision > captured)
            #expect(channels.allSatisfy { $0.revision == 0 })
        }
        await settlePublications(store)
        let captured = screens.captureRevision
        for publisher in publishers { publisher.send() }
        await screens.waitForPending()
        #expect(screens.captureRevision == captured + 1)
        #expect(channels.allSatisfy { $0.revision == 0 })
    }

    @Test func chatComposerPublishesFinalDraftAfterInstallingEverySnapshot() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await settlePublications(store)
        let screens = store.chatScreens, selected = try #require(store.selectedRuntime)
        let channels = ChatRegionCounter.observe(screens)
        for draft in ["one", "two", "final"] { store.saveDraft(draft, for: selected) }
        #expect(screens.snapshot.draft != "final", "willChange must not capture the pre-mutation value")
        await screens.waitForPending()
        #expect(screens.snapshot.draft == "final")
        #expect(screens.composer.identity == screens.navigation.runtimeIdentity)
        #expect(screens.composer.target.owner === screens.navigation.source)
        #expect(channels.map(\.revision) == [0, 0, 0, 0, 1, 0, 0])
    }

    @Test func chatHoldFreezesSamePageButHandsOffANewSessionAtomically() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        store.selectRuntime("a"); await settlePublications(store)
        let screens = store.chatScreens, old = screens.navigation.actionContext
        let selected = try #require(store.selectedRuntime), previous = screens.snapshot.draft
        store.holdScreenPublications(true)
        store.saveDraft("held-a", for: selected)
        await screens.waitForPending()
        #expect(screens.snapshot.draft == previous)
        store.selectRuntime("b")
        #expect(!ChatSessionActions(store: store, target: old).isCurrent, "a late A editor callback is invalid before the queued handoff")
        #expect(screens.snapshot.runtime?.runtimeId == "b")
        #expect(screens.navigation.runtime?.runtimeId == "b")
        await screens.waitForPending()
        #expect(screens.snapshot.runtime?.runtimeId == "b")
        #expect(screens.navigation.runtime?.runtimeId == "b")
        #expect(screens.snapshot.identity == screens.navigation.runtimeIdentity)
        #expect(!ChatSessionActions(store: store, target: old).isCurrent, "reusing the bridge cannot reactivate an A callback")
        let current = screens.navigation.actionContext
        #expect(ChatSessionActions(store: store, target: current).isCurrent)
        let nextRuntime = try #require(store.selectedRuntime), currentDraft = screens.snapshot.draft
        store.saveDraft("held-b", for: nextRuntime)
        await screens.waitForPending()
        #expect(screens.snapshot.draft == currentDraft)
        store.holdScreenPublications(false)
        await screens.waitForPending()
        #expect(screens.snapshot.draft == "held-b")
        #expect(ChatSessionActions(store: store, target: current).isCurrent)
    }

    @Test func replacedChatOwnerRejectsOldCallbacksAndOldSourcePublications() async throws {
        let secure = MemorySecureStore(), first = TestTransport(), second = TestTransport()
        secure.hosts.append(HostPairing(hostId: "host-2", hostName: "Second", hostPub: "second-public",
            pskRoot: Base64URL.encode(Data(repeating: 2, count: 32)),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "device-2", credential: "test-only"), lan: []))
        let store = OrbisStore(secure: secure, preferences: nil, transportFactory: { $0.hostId == "host-1" ? first : second })
        first.drain = { [weak store] in await store?.waitForPendingEvents() }
        second.drain = { [weak store] in await store?.waitForPendingEvents() }
        await first.ready([runtime("a")]); await settlePublications(store)
        let screens = store.chatScreens, old = screens.navigation.actionContext
        let oldRuntime = try #require(store.selectedRuntime)
        old.owner.objectWillChange.send() // A callback was already queued when the owner changed.
        store.selectHost("host-2")
        #expect(!ChatSessionActions(store: store, target: old).isCurrent)
        #expect(ChatSessionActions(store: store, target: old).ownsRuntime, "switching Hosts still permits cleanup on the original owner")
        await screens.waitForPending()
        #expect(screens.snapshot.owner === store.activeConnection)
        let captured = screens.captureRevision
        old.owner.saveDraft("late callback", for: oldRuntime)
        old.owner.agentState.objectWillChange.send()
        old.owner.transfers.objectWillChange.send()
        old.owner.notifications.objectWillChange.send()
        await settlePublications(store)
        #expect(screens.captureRevision == captured)
        #expect(screens.snapshot.owner !== old.owner)
        #expect(screens.snapshot.draft != "late callback")
    }

    @Test func reusedRuntimeIdCannotAuthorizeAnOldSessionActionOrMenuCleanup() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a", session: "first")])
        await settlePublications(store)
        let screens = store.chatScreens, old = screens.navigation.actionContext
        #expect(ChatSessionActions(store: store, target: old).isCurrent); #expect(ChatSessionActions(store: store, target: old).ownsRuntime)
        await transport.ready([runtime("a", session: "replacement")])
        await screens.waitForPending()
        #expect(store.selectedRuntime?.runtimeId == "a")
        #expect(screens.snapshot.runtime?.sessionId == "replacement")
        #expect(!ChatSessionActions(store: store, target: old).isCurrent)
        #expect(!ChatSessionActions(store: store, target: old).ownsRuntime, "old onDisappear cannot cancel the replacement session's menu read")
        #expect(screens.actions.isCurrent)
    }

    @Test func chatNotificationSourceOnlyPublishesNoticesAndHubMetadataOnlyNavigation() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let selected = try #require(store.selectedRuntime), notifications = store.activeConnection.notifications
        notifications.ready(epoch: "notice-epoch", runtimes: [selected])
        await settlePublications(store)
        let screens = store.chatScreens
        let channels = ChatRegionCounter.observe(screens)
        #expect(notifications.consume(["type": "notification.snapshot", "protocolVersion": orbisProtocolVersion,
            "hostEpoch": "notice-epoch", "runtimeId": selected.runtimeId, "sessionId": selected.sessionId!,
            "revision": 1, "complete": true, "verification": "confirmed", "notifications": []]))
        await screens.waitForPending()
        #expect(screens.notices.notice?.revision == 1)
        #expect(channels.map(\.revision) == [0, 0, 0, 0, 0, 1, 0])
        let next = ChatRegionCounter.observe(screens)
        store.pair(from: "invalid pairing code")
        await screens.waitForPending()
        #expect(store.pairingError != nil)
        #expect(screens.navigation.error == nil)
        #expect(next.map(\.revision) == [0, 0, 0, 0, 0, 0, 0])
    }

    @Test func chatRewindPreparationReusesLargeOptionsUntilCapabilitiesChange() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let selected = try #require(store.selectedRuntime)
        let options: [[String: Any]] = (0..<2000).map { index in
            ["value": "entry-\(index)", "label": "Question \(index)", "tree": [
                "entryType": "message", "role": "user", "defaultHidden": false, "isCurrent": false, "isOnActivePath": true]]
        }
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [
            ["name": "tree", "source": "builtin", "argument": ["kind": "tree", "required": true, "options": options]]
        ]]], sequence: 1, channel: "ctl")
        #expect(store.userMessageRewindOptions(for: selected).count == 2000)
        let owner = store.activeConnection, prepared = owner.rewindPreparationCount
        for _ in 0..<50 { #expect(store.userMessageRewindOptions(for: selected).count == 2000) }
        #expect(owner.rewindPreparationCount == prepared)
        let target = store.chatScreens.navigation.actionContext
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": []]], sequence: 2, channel: "ctl")
        #expect(store.userMessageRewindOptions(for: selected).isEmpty)
        #expect(ChatSessionActions(store: store, target: target).isCurrent, "capability/branch facts do not recreate the editor target")
    }
    // SC94: explicit actions keep their failure on the original object; no shared banner is produced.
    @Test func rejectedStopAndOfflineCloseStayOnTheirRuntimeCards() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a"), runtime("b")])
        transport.acceptsSends = false
        #expect(!store.stopRuntime())
        #expect(store.activeConnection.objectError("a") == L10n.tr("操作未送达，请连接后重试。"))
        #expect(store.errorMessage == nil)
        transport.state?(.offline, nil)
        #expect(store.activeConnection.closeRuntimes(["b"]).isEmpty)
        #expect(store.activeConnection.objectError("b") == L10n.tr("关闭会话未发送：请先连接电脑。"))
        store.selectRuntime("b")
        #expect(ChatScreenSnapshot(store: store).inputError == nil)
        if let runtime = store.selectedRuntime { store.activeConnection.editDraft("draft", for: runtime) }
        #expect(store.activeConnection.objectError("b") != nil)
        #expect(store.activeConnection.closeRuntimes(["gone"]).isEmpty)
        #expect(ChatScreenSnapshot(store: store).inputError == nil)
    }

    // SC93: typed Relay rejection reasons choose a solving action instead of displaying remote codes.
    @Test func relayRejectionsUseTheirConditionAndDismissedConditionsStayHidden() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.emit(["type": "protocol.error", "code": "host_disabled", "message": "host_disabled"], channel: nil)
        #expect(store.feedback.banner?.text == L10n.tr("连接无法继续，请重新连接"))
        #expect(store.feedback.banner?.action == .reconnect)
        await transport.emit(["type": "protocol.error", "code": "unauthorized", "message": "unauthorized"], channel: nil)
        #expect(store.feedback.banner?.action == .pair)
        store.dismissFeedbackBanner()
        await transport.emit(["type": "protocol.error", "code": "unauthorized", "message": "unauthorized"], channel: nil)
        #expect(store.feedback.banner?.action == .reconnect)
        store.presentFeedback(.banner, L10n.tr("电脑端 Orbis 未打开，打开后会自动连接"), condition: .computerClosed, action: .reconnect)
        #expect(store.feedback.banner?.text == L10n.tr("电脑端 Orbis 未打开，打开后会自动连接"))
        await transport.ready([runtime("a")])
        #expect(store.feedback.banner == nil)
    }

    // SC95: the reader consumes its nonfatal error before the stale conn: policy, then the menu owns recovery.
    @Test func menuProtocolFailureStaysInlineAndLateDuplicateIsSilent() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        await transport.event(["type": "runtime.capabilities", "capabilities": ["commands": [
            ["name": "tree", "source": "builtin", "argument": ["kind": "tree", "required": true, "optionCatalog": ["id": "options", "count": 2]]]
        ]]], channel: "ctl")
        store.loadMenuOptions(runtimeId: "a", name: "tree")
        let request = try #require(transport.sent.last { $0["type"] as? String == "agent.menu.options.read" })
        #expect((request["requestId"] as? String)?.hasPrefix("conn:") == true)
        let error: [String: Any] = ["type": "protocol.error", "requestId": request["requestId"]!, "code": "invalid_request"]
        await transport.emit(error)
        #expect(store.activeConnection.menuErrors["a\u{0}tree"] != nil)
        #expect(store.errorMessage == nil)
        await transport.emit(error)
        #expect(store.errorMessage == nil)
        store.loadMenuOptions(runtimeId: "a", name: "tree")
        #expect(store.activeConnection.menuErrors["a\u{0}tree"] == nil)
    }


    // SC93/SC94: a legal binary adapter frame has a file-reader owner; a truly unknown top-level type is still F4.
    @Test func binaryAdapterFramesAreClaimedBeforeUnknownTopLevelValidation() async throws {
        let (store, transport) = setup(); await transport.ready([runtime("a")])
        let frame = try ArtifactChunk(runtimeId: "host-1", transferId: "not-active", offset: 0, bytes: Data([1])).encoded()
        await transport.emit(["type": "_artifact.chunk", "data": frame], channel: "bulk")
        #expect(store.feedback.banner == nil)
        for type in ["artifact.started", "artifact.failed", "artifact.read.failed", "file.upload.ready", "file.upload.read", "file.upload.progress", "file.upload.finished", "file.upload.failed"] {
            await transport.emit(["type": type], channel: "ctl")
            #expect(store.feedback.banner == nil, "the file reader owns \(type)")
        }
        for type in ["file.upload.future", "unexpected.top.level"] {
            transport.state?(.secured, nil)
            await transport.emit(["type": type], channel: "ctl")
            #expect(store.feedback.banner?.action == .update)
        }
    }

    @Test func composerPredictionsNegotiationProjectionAndGating() async throws {
        let suite = "orbis-prompt-suggestions-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(OrbisChatPreferences.showPromptSuggestions(in: defaults) == true)
        OrbisChatPreferences.setShowPromptSuggestions(false, in: defaults)
        #expect(OrbisChatPreferences.showPromptSuggestions(in: defaults) == false)
        OrbisChatPreferences.setShowPromptSuggestions(true, in: defaults)
        #expect(OrbisChatPreferences.showPromptSuggestions(in: defaults) == true)

        let readyPayload: [String: Any] = [
            "hostFeatures": ["device.features", promptSuggestionsFeature],
        ]
        #expect(deviceAgentFeatures(readyPayload, includePromptSuggestions: true).contains(promptSuggestionsFeature))
        #expect(!deviceAgentFeatures(readyPayload, includePromptSuggestions: false).contains(promptSuggestionsFeature))

        let sample = PromptSuggestion(turnId: "turn-1", text: "跑一下测试并提交")
        #expect(visiblePromptSuggestion(
            runtimeStatus: "idle",
            suggestion: sample,
            showPromptSuggestions: true,
            currentDraft: "",
            hasAttachments: false,
            hasPendingActions: false,
            hasQueuedMessages: false,
            isVoiceActive: false,
            dismissedTurnId: nil
        ) == sample)
        #expect(visiblePromptSuggestion(
            runtimeStatus: "running",
            suggestion: sample,
            showPromptSuggestions: true,
            currentDraft: "",
            hasAttachments: false,
            hasPendingActions: false,
            hasQueuedMessages: false,
            isVoiceActive: false,
            dismissedTurnId: nil
        ) == nil)
        #expect(visiblePromptSuggestion(
            runtimeStatus: "idle",
            suggestion: sample,
            showPromptSuggestions: true,
            currentDraft: " ",
            hasAttachments: false,
            hasPendingActions: false,
            hasQueuedMessages: false,
            isVoiceActive: false,
            dismissedTurnId: nil
        ) == nil)
        #expect(visiblePromptSuggestion(
            runtimeStatus: "idle",
            suggestion: sample,
            showPromptSuggestions: true,
            currentDraft: "",
            hasAttachments: false,
            hasPendingActions: false,
            hasQueuedMessages: false,
            isVoiceActive: false,
            dismissedTurnId: "turn-1"
        ) == nil)

        let (store, transport) = setup()
        await transport.ready([runtime("codex:1", session: "thr-1")])
        await transport.event([
            "type": "runtime.metadata",
            "metadata": [
                "runtimeId": "codex:1",
                "name": "Codex",
                "cwd": "/repo",
                "status": "idle",
                "sessionId": "thr-1",
                "promptSuggestion": ["turnId": "turn-1", "text": "补齐 Android 端测试"],
            ],
        ], runtimeId: "codex:1", channel: "ctl")
        #expect(store.selectedRuntime?.promptSuggestion == PromptSuggestion(turnId: "turn-1", text: "补齐 Android 端测试"))

        // Omitting promptSuggestion on next metadata refresh clears it cleanly.
        await transport.event([
            "type": "runtime.metadata",
            "metadata": [
                "runtimeId": "codex:1",
                "name": "Codex",
                "cwd": "/repo",
                "status": "running",
                "sessionId": "thr-1",
            ],
        ], runtimeId: "codex:1", sequence: 2, channel: "ctl")
        #expect(store.selectedRuntime?.promptSuggestion == nil)
    }

}


// IOS-CHAT-07: observe each rendered value independently, without test-only publishers.
private final class ChatRegionCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var revision: Int { lock.lock(); defer { lock.unlock() }; return count }
    private func changed() { lock.lock(); count += 1; lock.unlock() }
    @MainActor static func observe(_ model: ChatScreenModel) -> [ChatRegionCounter] {
        let paths: [PartialKeyPath<ChatScreenModel>] = [\.navigation, \.shell, \.header, \.transcript, \.composer, \.notices, \.workspace]
        return paths.map { path in
            let counter = ChatRegionCounter()
            withObservationTracking { _ = model[keyPath: path] } onChange: { counter.changed() }
            return counter
        }
    }

}
