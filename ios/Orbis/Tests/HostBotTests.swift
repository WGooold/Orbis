import Foundation
import Testing
@testable import OrbisCore

@Suite("HostBot (ADR-0102)")
struct HostBotTests {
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
        func pairings() -> [HostPairing] { hosts }
    }

    @MainActor
    private final class Transport: OrbisTransport {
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
        func emit(_ object: [String: Any]) async {
            receive?(object, "ctl")
            await drain?()
        }
    }

    private static func makeSnapshotRaw(sessionId: String? = "s-bot-active", runtimeId: String? = "rt-bot-active") -> [String: Any] {
        var dict: [String: Any] = [
            "revision": 3,
            "enabled": true,
            "name": "电脑总管",
            "agentKind": "codex",
            "availableAgents": ["claude", "codex"],
            "spawnMode": "auto",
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

    @Test("Negotiates host.bot.v1, parses managed IDs, and isolates Bot/Worker runtimes and sessions")
    func negotiateParseAndIsolate() {
        let ready: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": 19,
            "hostFeatures": ["device.features", "host.bot.v1"],
            "deviceFeatures": ["host.bot.v1"],
        ]
        #expect(deviceAgentFeatures(ready).contains("host.bot.v1"))
        #expect(readyAdmitsHostBot(ready))

        let snap = parseHostBotSnapshot([
            "revision": 3,
            "enabled": true,
            "name": "电脑总管",
            "agentKind": "claude",
            "availableAgents": ["claude", "codex"],
            "spawnMode": "auto",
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
            "items": [[
                "id": "item-1", "title": "修复界面", "repoPath": "/repo", "cwd": "/wt/fix",
                "agentKind": "codex", "sessionId": "s-worker-1", "runtimeId": "rt-worker-1",
                "status": "needs_you", "pendingPrompt": "确认提交",
                "createdAt": 10, "updatedAt": 20,
            ]],
        ])
        #expect(snap?.name == "电脑总管")
        #expect(snap?.needsYouCount == 1)
        #expect(botTabBadgeTone(snap) == "warning")
        #expect(snap?.managedRuntimeIds.contains("rt-bot-retired") == true)
        #expect(snap?.managedRuntimeIds.contains("rt-worker-1") == true)
        #expect(snap?.managedSessionIds.contains("s-bot-retired") == true)

        let botMain = RuntimeSummary(runtimeId: "rt-bot-active", name: "Bot", cwd: "/Users/test/.orbis/bot/home", status: "idle", sessionId: "s-bot-active", agentKind: "claude")
        let workerRt = RuntimeSummary(runtimeId: "rt-worker-1", name: "Worker", cwd: "/wt/fix", status: "running", sessionId: "s-worker-1", agentKind: "codex")
        let retiredRt = RuntimeSummary(runtimeId: "rt-bot-retired", name: "Old Bot", cwd: "/Users/test/.orbis/bot/home", status: "idle", sessionId: "s-bot-retired", agentKind: "codex")
        let normalRt = RuntimeSummary(runtimeId: "rt-user-1", name: "User App", cwd: "/Users/test/app", status: "idle", sessionId: "s-user-1", agentKind: "claude")

        #expect(isBotMainRuntime(botMain, snapshot: snap) == true)
        #expect(isBotMainRuntime(workerRt, snapshot: snap) == false)
        #expect(isBotOwnedRuntime(botMain, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(workerRt, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(retiredRt, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(normalRt, snapshot: snap) == false)

        #expect(isBotOwnedSession(sessionId: "s-bot-active", cwd: "/Users/test/.orbis/bot/home", snapshot: snap) == true)
        #expect(isBotOwnedSession(sessionId: "codex-history:s-worker-1", cwd: "/wt/fix", snapshot: snap) == true)
        #expect(isBotOwnedSession(sessionId: "s-bot-retired", cwd: "/other", snapshot: snap) == true)
        #expect(isBotOwnedSession(sessionId: "s-user-1", cwd: "/Users/test/app", snapshot: snap) == false)

        let desktopInBotHome = RuntimeSummary(runtimeId: "codex-desktop:user-in-bot-home", name: "Codex", cwd: "/Users/test/.orbis/bot/home", status: "idle", sessionId: "codex-desktop:user-in-bot-home", agentKind: "codexDesktop")
        #expect(isBotMainRuntime(desktopInBotHome, snapshot: snap) == false)
        #expect(isBotOwnedRuntime(desktopInBotHome, snapshot: snap) == false)
        #expect(isBotOwnedSession(sessionId: desktopInBotHome.sessionId, cwd: desktopInBotHome.cwd, snapshot: snap) == false)

        let dismissSingle = buildHostBotDismissMessage(protocolVersion: 19, requestId: "r1", itemId: "item-1")
        #expect(dismissSingle["itemId"] as? String == "item-1")
        #expect(dismissSingle["clearCompleted"] == nil)
        let dismissCompleted = buildHostBotDismissMessage(protocolVersion: 19, requestId: "r2", clearCompleted: true)
        #expect(dismissCompleted["clearCompleted"] as? Bool == true)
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
            "hostFeatures": ["device.features", "host.bot.v1"],
            "deviceFeatures": ["host.bot.v1"],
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
            "message": "无法打开 Codex 终端窗口",
        ])
        #expect(!store.botBusy)
        #expect(store.botError == "无法打开 Codex 终端窗口")
        #expect(callbackValues.count == 1)
        #expect(callbackValues[0] == nil)

        // Timeout convergence when Host never responds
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

    @Test("host.bot.result injects provisional Bot runtime and selects it even before runtime.online arrives")
    @MainActor
    func botResultBeforeRuntimeOnlineSelectsBotImmediately() async throws {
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
            "hostFeatures": ["device.features", "host.bot.v1"],
            "deviceFeatures": ["host.bot.v1"],
            "dshDesktop": NSNull(),
        ])
        store.selectRuntime("rt-user-1")
        #expect(store.selectedRuntimeId == "rt-user-1")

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
                "agentKind": "codex",
                "sessionId": "s-bot-live",
                "runtimeId": "rt-bot-live",
            ],
            "snapshot": Self.makeSnapshotRaw(sessionId: "s-bot-live", runtimeId: "rt-bot-live"),
        ])

        #expect(!store.botBusy)
        #expect(store.botError == nil)
        #expect(callbackRuntimeId == "rt-bot-live")
        #expect(store.selectedRuntimeId == "rt-bot-live")
        #expect(store.runtimes.contains(where: { $0.runtimeId == "rt-bot-live" }))

        await transport.emit([
            "type": "runtime.online",
            "protocolVersion": orbisProtocolVersion,
            "runtime": [
                "runtimeId": "rt-bot-live",
                "name": "电脑总管",
                "cwd": "/Users/test/.orbis/bot/home",
                "status": "idle",
                "sessionId": "s-bot-live",
                "agentKind": "codex",
            ],
        ])
        #expect(store.runtimes.filter { $0.runtimeId == "rt-bot-live" }.count == 1)
        #expect(store.selectedRuntimeId == "rt-bot-live")
    }
}
