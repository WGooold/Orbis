import Foundation
import Testing
@testable import OrbisCore

@Suite("Host resource manager protocol and store integration")
@MainActor
struct HostResourcesTests {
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

    private static var sampleSnapshotRaw: [String: Any] {
        [
            "timestamp": Int64(1_700_000_000_000),
            "platform": "darwin",
            "summary": [
                "metricKind": "footprint",
                "trackedBytes": Int64(536_870_912),
                "totalBytes": Int64(17_179_869_184),
                "availableBytes": Int64(8_589_934_592),
                "usedBytes": Int64(8_589_934_592),
                "usedRatio": 0.5,
                "cpuCores": 8,
                "totalCpuPercent": 12.4,
                "loadAvg1m": 1.5,
                "ownerSplit": [
                    "hostBytes": Int64(134_217_728),
                    "agentBytes": Int64(268_435_456),
                    "terminalBytes": Int64(134_217_728),
                ],
            ],
            "hostSelf": [
                "total": ["pidCount": 2, "cpuPercent": 2.0, "memoryBytes": Int64(134_217_728)],
                "history": [Int64(120_000_000), Int64(134_217_728)],
                "core": ["pid": 200, "pidCount": 1, "cpuPercent": 1.5, "memoryBytes": Int64(100_000_000)],
                "helpers": ["pidCount": 1, "cpuPercent": 0.5, "memoryBytes": Int64(34_217_728)],
            ],
            "workspaces": [
                [
                    "id": "/Users/dev/Orbis",
                    "cwd": "/Users/dev/Orbis",
                    "name": "Orbis",
                    "isUnattributed": false,
                    "cpuPercent": 10.4,
                    "memoryBytes": Int64(268_435_456),
                    "history": [Int64(250_000_000), Int64(268_435_456)],
                    "sessions": [
                        [
                            "id": "session:pi-1",
                            "runtimeId": "pi-1",
                            "sessionId": "s-1",
                            "agentKind": "pi",
                            "title": "Resource Manager",
                            "cwd": "/Users/dev/Orbis",
                            "status": "running",
                            "pid": 301,
                            "pidCount": 1,
                            "cpuPercent": 10.4,
                            "memoryBytes": Int64(268_435_456),
                            "canTerminate": true,
                            "terminateMode": "process",
                        ]
                    ],
                    "processes": [],
                ]
            ],
            "sharedServices": [],
            "processes": [],
            "orphanCount": 1,
        ]
    }

    @Test("Negotiates host.resources.v1 and parses snapshot")
    func negotiatesFeatureAndParsesSnapshot() {
        let ready: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": 19,
            "hostFeatures": ["device.features", "host.resources.v1"],
            "deviceFeatures": ["host.resources.v1"],
            "dshDesktop": NSNull(),
        ]
        #expect(readyAdmitsHostResources(ready))
        #expect(deviceAgentFeatures(ready).contains("host.resources.v1"))

        let parsed = parseHostResourceSnapshot(Self.sampleSnapshotRaw)
        #expect(parsed != nil)
        #expect(parsed?.platform == "darwin")
        #expect(parsed?.workspaces.first?.name == "Orbis")
        #expect(parsed?.resolvedAgentGroups.first?.agentKind == "pi")
        #expect(parsed?.resolvedAgentGroups.first?.memoryBytes == 268_435_456)
        #expect(parsed?.orphanCount == 1)
        #expect(formatResourceBytes(536_870_912) == "512 MB")
        #expect(formatResourceBytes(17_179_869_184) == "16.0 GB")
        #expect(formatResourceCpu(12.4) == "12.4%")

        // Legacy fallback merges Codex Desktop shared service and its workspace session into one Agent group
        var legacyCodex = Self.sampleSnapshotRaw
        legacyCodex["sharedServices"] = [[
            "id": "service:codexDesktop",
            "agentKind": "codexDesktop",
            "label": "Codex Desktop",
            "pid": 9001,
            "pidCount": 3,
            "status": "attached",
            "cpuPercent": 4.2,
            "memoryBytes": Int64(400_000_000),
            "canTerminate": false,
            "canRestart": false,
        ]]
        legacyCodex["workspaces"] = [[
            "id": "/Users/dev/Orbis",
            "cwd": "/Users/dev/Orbis",
            "name": "Orbis",
            "isUnattributed": false,
            "cpuPercent": 0.0,
            "memoryBytes": Int64(0),
            "history": [],
            "sessions": [[
                "id": "session:codex-desktop:1",
                "runtimeId": "codex-desktop:1",
                "sessionId": "t-1",
                "agentKind": "codexDesktop",
                "title": "Fix Layout",
                "cwd": "/Users/dev/Orbis",
                "status": "running",
                "pid": NSNull(),
                "pidCount": 0,
                "cpuPercent": 0.0,
                "memoryBytes": Int64(0),
                "canTerminate": false,
                "terminateMode": "none",
            ]],
            "processes": [],
        ]]
        let merged = parseHostResourceSnapshot(legacyCodex)?.resolvedAgentGroups
        #expect(merged?.count == 1)
        #expect(merged?.first?.agentKind == "codexDesktop")
        #expect(merged?.first?.memoryBytes == 400_000_000)
        #expect(merged?.first?.sessions.count == 1)
        #expect(merged?.first?.services.count == 1)

        let msg = buildHostResourcesActionMessage(protocolVersion: 19, requestId: "conn:1", action: ["kind": "cleanup_orphans"])
        #expect(msg["type"] as? String == "host.resources.action")
    }

    @Test("OrbisStore reads snapshot and executes resource actions over secured connection")
    func storeRoundtrip() async throws {
        let transport = Transport()
        let store = OrbisStore(secure: Storage(), transport: transport, preferences: nil)
        transport.drain = { [weak store] in await store?.waitForPendingEvents() }

        await transport.emit([
            "type": "device.ready",
            "protocolVersion": orbisProtocolVersion,
            "modelEpoch": "epoch-1",
            "runtimes": [],
            "hostFeatures": ["device.features", "host.resources.v1"],
            "deviceFeatures": ["host.resources.v1"],
            "dshDesktop": NSNull(),
        ])

        #expect(store.connection == .secured)
        #expect(store.supportsHostResources)

        store.refreshHostResources()
        #expect(store.resourcesLoading)
        let readReq = try #require(transport.sent.last { $0["type"] as? String == "host.resources.read" })
        let readId = try #require(readReq["requestId"] as? String)

        await transport.emit([
            "type": "host.resources.snapshot",
            "protocolVersion": orbisProtocolVersion,
            "requestId": readId,
            "snapshot": Self.sampleSnapshotRaw,
        ])
        #expect(!store.resourcesLoading)
        #expect(store.resourceSnapshot?.summary.trackedBytes == 536_870_912)

        store.performHostResourceAction(["kind": "cleanup_orphans"])
        #expect(store.resourceActionBusy)
        let actReq = try #require(transport.sent.last { $0["type"] as? String == "host.resources.action" })
        let actId = try #require(actReq["requestId"] as? String)

        var updatedRaw = Self.sampleSnapshotRaw
        updatedRaw["orphanCount"] = 0
        await transport.emit([
            "type": "host.resources.result",
            "protocolVersion": orbisProtocolVersion,
            "requestId": actId,
            "ok": true,
            "snapshot": updatedRaw,
        ])
        #expect(!store.resourceActionBusy)
        #expect(store.resourceError == nil)
        #expect(store.resourceSnapshot?.orphanCount == 0)
    }

    @Test("Distinguishes starting, desktop-attached, local, and remote badges when PID is absent")
    func fallbackBadgeRespectsLocalityAndStatus() {
        var raw = Self.sampleSnapshotRaw
        raw["agents"] = [
            [
                "id": "agent:openclaw",
                "agentKind": "openclaw",
                "label": "OpenClaw",
                "isTerminalGroup": false,
                "locality": "local",
                "cpuPercent": 0.0,
                "memoryBytes": Int64(0),
                "history": [],
                "services": [[
                    "id": "service:openclaw",
                    "agentKind": "openclaw",
                    "label": "OpenClaw Gateway",
                    "pid": NSNull(),
                    "pidCount": 0,
                    "status": "running",
                    "locality": "local",
                    "cpuPercent": 0.0,
                    "memoryBytes": Int64(0),
                    "canTerminate": false,
                    "canRestart": false,
                ]],
                "sessions": [],
                "processes": [],
            ],
            [
                "id": "agent:opencode",
                "agentKind": "opencode",
                "label": "OpenCode",
                "isTerminalGroup": false,
                "locality": "local",
                "cpuPercent": 0.0,
                "memoryBytes": Int64(0),
                "history": [],
                "services": [[
                    "id": "service:opencode",
                    "agentKind": "opencode",
                    "label": "OpenCode 服务",
                    "pid": NSNull(),
                    "pidCount": 0,
                    "status": "starting",
                    "locality": "local",
                    "cpuPercent": 0.0,
                    "memoryBytes": Int64(0),
                    "canTerminate": false,
                    "canRestart": false,
                ]],
                "sessions": [],
                "processes": [],
            ],
            [
                "id": "agent:codexDesktop",
                "agentKind": "codexDesktop",
                "label": "Codex Desktop",
                "isTerminalGroup": false,
                "locality": "local",
                "cpuPercent": 0.0,
                "memoryBytes": Int64(0),
                "history": [],
                "services": [[
                    "id": "service:codexDesktop",
                    "agentKind": "codexDesktop",
                    "label": "Codex Desktop",
                    "pid": NSNull(),
                    "pidCount": 0,
                    "status": "attached",
                    "locality": "local",
                    "cpuPercent": 0.0,
                    "memoryBytes": Int64(0),
                    "canTerminate": false,
                    "canRestart": false,
                ]],
                "sessions": [],
                "processes": [],
            ],
            [
                "id": "agent:hermes",
                "agentKind": "hermes",
                "label": "Hermes Agent",
                "isTerminalGroup": false,
                "locality": "remote",
                "cpuPercent": 0.0,
                "memoryBytes": Int64(0),
                "history": [],
                "services": [],
                "sessions": [[
                    "id": "session:hermes:1",
                    "runtimeId": "hermes:1",
                    "sessionId": "hermes:1",
                    "agentKind": "hermes",
                    "locality": "remote",
                    "title": "SSH Session",
                    "cwd": "/srv/work",
                    "status": "running",
                    "pid": NSNull(),
                    "pidCount": 0,
                    "cpuPercent": 0.0,
                    "memoryBytes": Int64(0),
                    "canTerminate": false,
                    "terminateMode": "none",
                ]],
                "processes": [],
            ],
        ]
        let groups = parseHostResourceSnapshot(raw)?.resolvedAgentGroups ?? []
        #expect(groups.count == 4)
        #expect(groups.first(where: { $0.agentKind == "openclaw" })?.fallbackBadgeText == L10n.tr("本机"))
        #expect(groups.first(where: { $0.agentKind == "opencode" })?.fallbackBadgeText == L10n.tr("启动中"))
        #expect(groups.first(where: { $0.agentKind == "codexDesktop" })?.fallbackBadgeText == L10n.tr("桌面托管"))
        #expect(groups.first(where: { $0.agentKind == "hermes" })?.fallbackBadgeText == L10n.tr("远程"))
    }
}
