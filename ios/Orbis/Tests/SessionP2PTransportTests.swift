import CryptoKit
import Foundation
import Testing
@testable import OrbisCore

@Suite("SessionP2PTransport")
struct SessionP2PTransportTests {
    @Test("KCP emits exact 24-byte Little-Endian ikcp wire header matching TypeScript and Kotlin")
    func exactIkcpHeaderHexVector() {
        var emitted: [Data] = []
        let kcp = SessionP2PKcp(conv: 0x11223344) { emitted.append($0) }
        kcp.send(Data("hello".utf8), nowMs: 0x01020304)

        #expect(emitted.count == 1)
        let hex = emitted[0].map { String(format: "%02x", $0) }.joined()
        #expect(hex == "44332211510000010403020100000000000000000500000068656c6c6f")
    }

    @Test("KCP triggers fast retransmit on 2 out-of-order ACKs in 1 RTT without waiting for RTO")
    func fastRetransmitWithoutRto() {
        var peerIn: [Data] = []
        var senderOut: [Data] = []
        let sender = SessionP2PKcp(conv: 0x55667788) { senderOut.append($0) }
        let receiver = SessionP2PKcp(conv: 0x55667788) { peerIn.append($0) }

        for idx in 0..<4 {
            let chunk = Data(repeating: UInt8(65 + idx), count: sessionP2PKcpDefaultMss)
            sender.send(chunk)
        }
        sender.flush(nowMs: 100)
        #expect(senderOut.count == 4)

        // Drop sn=0 (senderOut[0]), deliver sn=1, 2, 3
        for idx in 1..<4 {
            #expect(receiver.input(senderOut[idx], nowMs: 115))
        }
        receiver.flush(nowMs: 115)
        senderOut.removeAll()

        for ackPkt in peerIn {
            #expect(sender.input(ackPkt, nowMs: 130))
        }
        // Only 30ms elapsed (< 120ms initial RTO), fastack >= 2 triggers immediate retransmit of sn=0!
        sender.flush(nowMs: 130)
        #expect(sender.retransmitCount == 1)
        #expect(!senderOut.isEmpty)

        for retransPkt in senderOut {
            #expect(receiver.input(retransPkt, nowMs: 145))
        }
        let assembled = receiver.recv()
        #expect(assembled?.count == 4 * sessionP2PKcpDefaultMss)
    }

    @Test("KCP + length-prefixed framing delivers 320 KiB intact across 12% loss and 35% reordering")
    func lossAndReorderingMultiFrameStream() throws {
        var rngState: UInt64 = 0xCAFE_BABE_1234_5678
        func nextRand() -> Double {
            rngState = rngState &* 6364136223846793005 &+ 1442695040888963407
            return Double((rngState >> 11) & 0x1F_FFFF_FFFF_FFFF) / Double(0x20_0000_0000_0000)
        }

        var wireAToB: [(deliverAt: UInt32, pkt: Data)] = []
        var wireBToA: [(deliverAt: UInt32, pkt: Data)] = []
        var now: UInt32 = 1_000

        let sender = SessionP2PKcp(conv: 0x99AABBCC) { pkt in
            if nextRand() < 0.12 { return } // 12% packet loss
            let jitter: UInt32 = nextRand() < 0.35 ? UInt32(18 + Int(nextRand() * 35)) : 8
            wireAToB.append((now + jitter, pkt))
        }
        let receiver = SessionP2PKcp(conv: 0x99AABBCC) { pkt in
            if nextRand() < 0.08 { return }
            let jitter: UInt32 = nextRand() < 0.25 ? UInt32(15 + Int(nextRand() * 25)) : 8
            wireBToA.append((now + jitter, pkt))
        }

        let decoder = SessionP2PFrameDecoder()
        var expectedFrames: [String] = []
        var receivedFrames: [String] = []

        for idx in 0..<40 {
            let body = String(repeating: "frame-\(idx)-payload-", count: 420)
            let json = "{\"type\":\"v2.frame\",\"seq\":\(idx),\"body\":\"\(body)\"}"
            expectedFrames.append(json)
            sender.send(encodeSessionP2PLengthPrefixedFrame(json))
        }

        var ticks = 0
        while receivedFrames.count < expectedFrames.count && ticks < 2_500 {
            ticks += 1
            now += 10
            wireAToB.sort { $0.deliverAt < $1.deliverAt }
            while let first = wireAToB.first, first.deliverAt <= now {
                wireAToB.removeFirst()
                _ = receiver.input(first.pkt, nowMs: now)
            }
            if let chunk = receiver.recv() {
                receivedFrames.append(contentsOf: try decoder.push(chunk))
            }
            receiver.flush(nowMs: now)

            wireBToA.sort { $0.deliverAt < $1.deliverAt }
            while let first = wireBToA.first, first.deliverAt <= now {
                wireBToA.removeFirst()
                _ = sender.input(first.pkt, nowMs: now)
            }
            sender.flush(nowMs: now)
        }

        #expect(receivedFrames == expectedFrames)
        #expect(!sender.isDeadLink)
    }

    @Test("ORBU kind=8 AES-256-GCM KCP datagram round-trips and rejects tampered AAD or ciphertext")
    func orbuKind8EncryptionAndTamperRejection() throws {
        let key = SymmetricKey(size: .bits256)
        var rawKcp = Data()
        let kcp = SessionP2PKcp(conv: 0x13572468) { rawKcp = $0 }
        kcp.send(Data("encrypted-kcp-frame".utf8), nowMs: 42)

        let datagram = try RemoteDesktopUdpPacket.encodeKcpDatagram(rawKcp, key: key)
        #expect(datagram.count <= RemoteDesktopUdpPacket.maxDatagramBytes)
        #expect(datagram[4] == RemoteDesktopUdpPacket.kcpType)

        let opened = try RemoteDesktopUdpPacket.decodeKcpDatagram(datagram, key: key)
        #expect(opened == rawKcp)

        var tamperedHeader = datagram
        tamperedHeader[5] ^= 0x01
        #expect(throws: (any Error).self) {
            _ = try RemoteDesktopUdpPacket.decodeKcpDatagram(tamperedHeader, key: key)
        }

        var tamperedBody = datagram
        tamperedBody[25] ^= 0x80
        #expect(throws: (any Error).self) {
            _ = try RemoteDesktopUdpPacket.decodeKcpDatagram(tamperedBody, key: key)
        }
    }

    @Test("Feature negotiation admits host.p2p.v1 only when both hostFeatures and deviceFeatures contain it")
    func featureNegotiationAndStorePathUpdate() async {
        let hostOnly: [String: Any] = [
            "type": "device.ready",
            "hostFeatures": ["device.features", hostSessionP2PFeature],
            "deviceFeatures": [],
        ]
        #expect(!readyAdmitsSessionP2P(hostOnly))
        #expect(deviceAgentFeatures(hostOnly).contains(hostSessionP2PFeature))

        let both: [String: Any] = [
            "type": "device.ready",
            "hostFeatures": ["device.features", hostSessionP2PFeature],
            "deviceFeatures": [hostSessionP2PFeature],
        ]
        #expect(readyAdmitsSessionP2P(both))
        #expect(pathTitle("p2p") == "P2P")
    }

    @Test(
        "Live multi-machine Swift RelayTransport <-> MCC Relay <-> WIN Windows 11 HostService P2P KCP e2e",
        .enabled(if: ProcessInfo.processInfo.environment["ORBIS_LIVE_P2P_CONFIG"] != nil)
    )
    @MainActor
    func liveMultiMachineSwiftToWindowsHostP2PKcp() async throws {
        let cfgPath = try #require(ProcessInfo.processInfo.environment["ORBIS_LIVE_P2P_CONFIG"])
        let cfgData = try Data(contentsOf: URL(fileURLWithPath: cfgPath))
        let cfg = try #require(JSONSerialization.jsonObject(with: cfgData) as? [String: Any])
        let mccHost = try #require(cfg["mccHost"] as? String)
        let mccCtrlPort = try #require(cfg["mccCtrlPort"] as? Int)
        let winHost = try #require(cfg["winHost"] as? String)
        let winCtrlPort = try #require(cfg["winCtrlPort"] as? Int)

        func httpCall(_ host: String, _ port: Int, _ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> [String: Any] {
            var comps = URLComponents()
            comps.scheme = "http"
            comps.host = host
            comps.port = port
            let parts = path.split(separator: "?", maxSplits: 1)
            comps.path = String(parts[0])
            if parts.count == 2 { comps.query = String(parts[1]) }
            var req = URLRequest(url: try #require(comps.url))
            req.httpMethod = method
            if let body {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let (data, _) = try await URLSession.shared.data(for: req)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let winInfo = try await httpCall(winHost, winCtrlPort, "/identity")
        let hostId = try #require(winInfo["hostId"] as? String)
        let hostPub = (winInfo["hostPub"] as? String) ?? DeviceIdentity.generate().publicText
        let psks = try #require(winInfo["psks"] as? [String: Any])
        let pskRoot = try #require(psks["phone-swift"] as? String)

        let relayInit = try await httpCall(mccHost, mccCtrlPort, "/relay/init", method: "POST", body: ["hostId": hostId])
        let relayUrl = try #require(relayInit["relayUrl"] as? String)

        _ = try await httpCall(winHost, winCtrlPort, "/configure", method: "POST", body: [
            "relayUrl": relayUrl,
            "lanEnabled": false,
            "interfaceProfile": "all",
            "bindAddress": "0.0.0.0",
            "bindAddress6": "::",
            "enableIpv6": true,
            "stunServers": [
                ["host": mccHost, "port": 34780],
                ["host": mccHost, "port": 34781],
            ],
        ])

        let pairing = HostPairing(
            hostId: hostId,
            hostName: "Orbis WIN Live",
            hostPub: hostPub,
            pskRoot: pskRoot,
            relay: RelayCredential(relayUrl: relayUrl, deviceId: "phone-swift", credential: "cred-phone-swift"),
            lan: []
        )
        let identity = DeviceIdentity.generate()
        let transport = RelayTransport()
        defer { transport.disconnect() }

        var currentPath: String?
        var deliveredBurst: [String: Any]?
        var sentFeatures = false
        let tStart = ContinuousClock.now

        transport.connect(
            pairing: pairing,
            identity: identity,
            receive: { message, _ in
                let type = message["type"] as? String
                if type == "device.ready" {
                    let devFeatures = message["deviceFeatures"] as? [String] ?? []
                    if !sentFeatures || !devFeatures.contains(hostSessionP2PFeature) {
                        sentFeatures = true
                        _ = transport.send([
                            "type": "device.features",
                            "protocolVersion": orbisProtocolVersion,
                            "features": deviceAgentFeatures(message),
                        ])
                    }
                } else if type == "device.path" {
                    currentPath = message["path"] as? String
                } else if type == "p2p.live.bulk_sync" {
                    deliveredBurst = message
                }
            },
            state: { _, _ in }
        )

        // 1. Wait for real Darwin IP_BOUND_IF / CERNET2 IPv6 hole-punch + SessionP2PKcp HS1..HS3 upgrade!
        let deadline1 = ContinuousClock.now + .seconds(8)
        while currentPath != "p2p" && ContinuousClock.now < deadline1 {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        #expect(currentPath == "p2p")
        let upgradeDuration = tStart.duration(to: ContinuousClock.now)

        // 2. Receive 256 KiB multi-piece payload over P2P KCP and verify SHA-256!
        let tBurst = ContinuousClock.now
        let burstResp = try await httpCall(winHost, winCtrlPort, "/burst", method: "POST", body: [
            "deviceId": "phone-swift",
            "sizeBytes": 262_144,
            "burstId": "swift-live-256k",
            "channel": "msg",
        ])
        let expectedSha = try #require(burstResp["sha256"] as? String)
        let deadline2 = ContinuousClock.now + .seconds(8)
        while deliveredBurst == nil && ContinuousClock.now < deadline2 {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        let blob = try #require(deliveredBurst?["blob"] as? String)
        let digest = SHA256.hash(data: Data(blob.utf8)).map { String(format: "%02x", $0) }.joined()
        #expect(digest == expectedSha)
        let transferDuration = tBurst.duration(to: ContinuousClock.now)

        // 3. Foreground -> Background (`setForegroundActive(false)`) -> immediate 0ms fallback to Relay!
        let tBg = ContinuousClock.now
        transport.setForegroundActive(false)
        let deadline3 = ContinuousClock.now + .seconds(3)
        while currentPath != "relay" && ContinuousClock.now < deadline3 {
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(currentPath == "relay")
        let bgFallbackDuration = tBg.duration(to: ContinuousClock.now)

        // 4. Background -> Foreground (`setForegroundActive(true)`) -> automatic re-punch back to P2P!
        let tFg = ContinuousClock.now
        transport.setForegroundActive(true)
        let deadline4 = ContinuousClock.now + .seconds(8)
        while currentPath != "p2p" && ContinuousClock.now < deadline4 {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        #expect(currentPath == "p2p")
        let fgRepunchDuration = tFg.duration(to: ContinuousClock.now)

        print("SWIFT_LIVE_P2P_RESULT upgrade=\(upgradeDuration) transfer256K=\(transferDuration) bgFallback=\(bgFallbackDuration) fgRepunch=\(fgRepunchDuration)")
    }
}
