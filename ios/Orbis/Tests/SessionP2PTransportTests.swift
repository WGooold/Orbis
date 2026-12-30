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

    #if os(macOS)
    @Test("Live Swift ↔ TS Host: retire NIC, then rebind NAT offline without replacing KCP",
          .enabled(if: FileManager.default.fileExists(atPath: repo.appendingPathComponent("packages/host/dist/session-p2p-manager.js").path)))
    @MainActor
    func hostInterfaceAndOfflineNatRoaming() async throws {
        let process = Process(), input = Pipe(), output = Pipe()
        process.currentDirectoryURL = Self.repo
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "packages/host/src/session-p2p-roaming.fixture.mjs"]
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        let transport = P2PSessionTransport(hostId: "roaming-host", deviceId: "roaming-phone",
            root: Data(repeating: 7, count: 32), relayUrl: nil, hostSupportsP2PV2: true)
        func command(_ message: [String: Any]) {
            input.fileHandleForWriting.write(try! JSONSerialization.data(withJSONObject: message) + Data([10]))
        }
        var events: [String] = [], replies: [Int] = [], nominations: [Int] = []
        let reader = Task { @MainActor in
            for try await line in output.fileHandleForReading.bytes.lines {
                let message = try E2ECrypto.jsonObject(Data(line.utf8))
                let type = message["type"] as? String ?? ""
                events.append(type)
                switch type {
                case "host.p2p.offer":
                    #expect(message["candidateGeneration"] as? Int == 1)
                    transport.handleOffer(message)
                case "host.p2p.candidates":
                    #expect(message["candidateGeneration"] as? Int == 2)
                    transport.handleCandidates(message)
                case "nominate": nominations.append(try #require(message["seq"] as? Int))
                default: break
                }
            }
        }
        defer {
            transport.close()
            reader.cancel()
            try? input.fileHandleForWriting.close()
        }
        func waitFor(_ condition: () -> Bool) async throws {
            let deadline = ContinuousClock.now + .seconds(4)
            while !condition() && process.isRunning && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(condition(), "events: \(events), replies: \(replies)")
        }
        transport.sendRelaySignaling = { message in
            if message["type"] as? String == "host.p2p.open" { command(message) }
        }
        transport.receive = { _, _, _, message in
            if let seq = message?["seq"] as? Int { replies.append(seq) }
        }
        transport.start()
        try await waitFor { transport.isReady && !nominations.isEmpty }
        #expect(transport.send(["type": "echo", "seq": 1]))
        try await waitFor { replies == [1] }

        events.removeAll()
        command(["type": "change-nic"])
        try await waitFor { events.contains("check") && events.contains("punch") }
        #expect(transport.send(["type": "echo", "seq": 2])) // queued during the same-rank freshness window
        try await waitFor { replies == [1, 2] && events.contains("nominate") }
        #expect(events.firstIndex(of: "check")! < events.firstIndex(of: "nominate")!)

        transport.relayHostSupportsP2PV2 = nil
        command(["type": "rebind-wan"])
        try await waitFor { events.contains("rebound") }
        let previous = nominations.last!
        #expect(transport.send(["type": "echo", "seq": 3]))
        try await waitFor { replies == [1, 2, 3] && nominations.last! > previous }
        #expect(!events.contains("offline"))
        #expect(!events.contains("host.p2p.offer"))

        transport.relayHostSupportsP2PV2 = false // explicit v0.1.37 ready
        events.removeAll()
        try await waitFor { events.contains("check") }
        #expect(!events.contains("nominate"))
    }
    private static let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    #endif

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

    @Test("Uplink stall tracker fails over at 2,400ms despite continuous inbound Host streaming")
    func uplinkStallTrackerFailoverDuringInboundStreaming() {
        let tracker = SessionP2POutboundStallTracker()
        let kcp = SessionP2PKcp(conv: 0x2468_1357) { _ in }

        kcp.send(Data(repeating: 0x41, count: 2_200), nowMs: 1_000)
        #expect(kcp.sndUna == 0)
        let t0: UInt64 = 1_000_000_000
        #expect(tracker.evaluate(pendingBytes: kcp.pendingBytes, sndUna: kcp.sndUna, nowNs: t0) == .none)

        // Host streams inbound packets every 200ms, while uplink ACKs fail to advance sndUna
        for step in 1...11 {
            let tickNs = t0 + UInt64(step) * 200_000_000
            tracker.noteInboundProgress(pendingBytes: kcp.pendingBytes, sndUna: 0, nowNs: tickNs)
            #expect(tracker.evaluate(pendingBytes: kcp.pendingBytes, sndUna: kcp.sndUna, nowNs: tickNs) == .none)
        }

        // At +2,400ms -> failActiveStall (instead of 26.91s deadLink!)
        #expect(
            tracker.evaluate(
                pendingBytes: kcp.pendingBytes,
                sndUna: kcp.sndUna,
                nowNs: t0 + 2_400_000_000
            ) == .failActiveStall
        )

        // Real sndUna ACK progress resets the stall window cleanly
        tracker.reset()
        let baseNs: UInt64 = 5_000_000_000
        #expect(tracker.evaluate(pendingBytes: 320, sndUna: 5, nowNs: baseNs) == .none)
        tracker.noteInboundProgress(pendingBytes: 320, sndUna: 6, nowNs: baseNs + 1_500_000_000)
        #expect(tracker.evaluate(pendingBytes: 320, sndUna: 6, nowNs: baseNs + 2_500_000_000) == .none)
        tracker.noteInboundProgress(pendingBytes: 320, sndUna: 6, nowNs: baseNs + 3_200_000_000)
        #expect(tracker.evaluate(pendingBytes: 320, sndUna: 6, nowNs: baseNs + 3_900_000_000) == .failActiveStall)
    }

    @Test("Live loopback UDP P2PSessionTransport preserves active peer across trickle candidates and fails over at 2.4s on uplink blackhole")
    @MainActor
    func realUdpUplinkBlackholeFailsOverWhileHostStreamsAndTricklePreservesActivePeer() async throws {
        let hostId = "host-ios-uplink-stall"
        let deviceId = "dev-ios-uplink-stall"
        let root = Data((0..<32).map { UInt8(($0 * 9 + 11) & 0xff) })
        let rawUdpKey = Data((0..<32).map { UInt8(($0 * 17 + 5) & 0xff) })
        let udpKeyB64 = Base64URL.encode(rawUdpKey)
        let symKey = try RemoteDesktopUdpPacket.symmetricKey(fromBase64URL: udpKeyB64)
        let udpToken = "ios_uplink_stall_blackhole_tok"
        let conv: UInt32 = 0x2718_2818

        let hostFd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        #expect(hostFd >= 0)
        var sin = sockaddr_in()
        sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        sin.sin_family = sa_family_t(AF_INET)
        sin.sin_port = 0
        _ = "127.0.0.1".withCString { inet_pton(AF_INET, $0, &sin.sin_addr) }
        _ = withUnsafePointer(to: &sin) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(hostFd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        var bound = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &bound) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(hostFd, $0, &boundLen)
            }
        }
        var tv = timeval(tv_sec: 0, tv_usec: 60_000)
        _ = setsockopt(hostFd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        let hostPort = Int(UInt16(bigEndian: bound.sin_port))

        final class SharedHostState: @unchecked Sendable {
            private let lock = NSLock()
            var running = true
            var dropUplinkKcp = false
            var gotPostTrickleMsg = false
            func isRunning() -> Bool { lock.withLock { running } }
            func stop() { lock.withLock { running = false } }
            func enableUplinkKcpBlackhole() { lock.withLock { dropUplinkKcp = true } }
            func shouldDropUplinkKcp() -> Bool { lock.withLock { dropUplinkKcp } }
            func markPostTrickleMsg() { lock.withLock { gotPostTrickleMsg = true } }
            func didGetPostTrickleMsg() -> Bool { lock.withLock { gotPostTrickleMsg } }
        }
        let shared = SharedHostState()

        let workerTask = Task.detached(priority: .userInitiated) {
            var peerSin: sockaddr_in?
            var hostChannel: E2EChannel?
            var hostDecryptChannel: E2EChannel?
            var hsEstablished = false
            let hostFrameDec = SessionP2PFrameDecoder()
            let hostKcp = SessionP2PKcp(
                conv: conv,
                sndWnd: sessionP2PKcpWindow,
                rcvWnd: sessionP2PKcpWindow
            ) { compound in
                guard var target = peerSin,
                      let pkt = try? RemoteDesktopUdpPacket.encodeKcpDatagram(compound, key: symKey) else {
                    return
                }
                _ = pkt.withUnsafeBytes { raw in
                    withUnsafePointer(to: &target) { pPtr in
                        pPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                            Darwin.sendto(hostFd, raw.baseAddress, pkt.count, 0, saPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
                        }
                    }
                }
            }

            var rxBuf = [UInt8](repeating: 0, count: 2048)
            var lastStreamNs = DispatchTime.now().uptimeNanoseconds
            var streamSeq = 0

            while shared.isRunning() {
                var fromSin = sockaddr_in()
                var fromLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let n = rxBuf.withUnsafeMutableBytes { raw -> Int in
                    withUnsafeMutablePointer(to: &fromSin) { pPtr in
                        pPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                            Darwin.recvfrom(hostFd, raw.baseAddress, raw.count, 0, saPtr, &fromLen)
                        }
                    }
                }
                let nowMs = UInt32(truncatingIfNeeded: DispatchTime.now().uptimeNanoseconds / 1_000_000)

                if n > 0 {
                    peerSin = fromSin
                    let pkt = Data(rxBuf[0..<n])
                    let kind = pkt.count >= 5 ? pkt[4] : 0
                    if kind == RemoteDesktopUdpPacket.pingType,
                       let parsed = try? RemoteDesktopUdpPacket.decodeHandshakeWithSeq(
                           pkt,
                           expectedType: RemoteDesktopUdpPacket.pingType,
                           key: symKey,
                           expectedToken: udpToken
                       ) {
                        if let pong = try? RemoteDesktopUdpPacket.encodePing(
                            token: udpToken,
                            key: symKey,
                            clientSeq: parsed.clientSeq,
                            packetType: RemoteDesktopUdpPacket.pongType
                        ) {
                            _ = pong.withUnsafeBytes { pRaw in
                                withUnsafePointer(to: &fromSin) { pPtr in
                                    pPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                                        Darwin.sendto(hostFd, pRaw.baseAddress, pong.count, 0, saPtr, fromLen)
                                    }
                                }
                            }
                        }
                    } else if kind == RemoteDesktopUdpPacket.kcpType {
                        if shared.shouldDropUplinkKcp() { continue }
                        if let compound = try? RemoteDesktopUdpPacket.decodeKcpDatagram(pkt, key: symKey),
                           hostKcp.input(compound, nowMs: nowMs) {
                            if let ordered = hostKcp.recv(),
                               let rawFrames = try? hostFrameDec.push(ordered) {
                                for rf in rawFrames {
                                    guard let data = rf.data(using: .utf8),
                                          let v2 = try? JSONDecoder().decode(V2Frame.self, from: data) else {
                                        continue
                                    }
                                    if v2.envelope.hdr.k == "hs", !hsEstablished {
                                        guard let body = try? E2ECrypto.jsonObject(Base64URL.decode(v2.envelope.ct)) else { continue }
                                        if body["type"] as? String == "hs1",
                                           hostChannel == nil,
                                           let ePubDStr = body["ePubD"] as? String,
                                           let ePubD = try? Base64URL.decodeFixed(ePubDStr, bytes: 32, label: "ePubD") {
                                            let hostIdentity = DeviceIdentity.generate()
                                            let ePubHStr = hostIdentity.publicText
                                            if let sharedSecret = try? E2ECrypto.sharedSecret(privateKey: hostIdentity.privateKey, peerPublicRaw: ePubD) {
                                                let h2d = E2ECrypto.hkdf(sharedSecret, salt: root, info: "h2d|\(ePubHStr)\(ePubDStr)")
                                                let d2h = E2ECrypto.hkdf(sharedSecret, salt: root, info: "d2h|\(ePubHStr)\(ePubDStr)")
                                                let macH = E2ECrypto.hmac(h2d, parts: "hs-h|", ePubHStr, ePubDStr)
                                                let hs2Body: [String: Any] = [
                                                    "type": "hs2",
                                                    "ePubH": ePubHStr,
                                                    "macH": Base64URL.encode(macH),
                                                ]
                                                if let ctData = try? E2ECrypto.jsonData(hs2Body) {
                                                    let hs2Env = Envelope(
                                                        v: 2,
                                                        hdr: RoutingHeader(k: "hs", room: hostId, from: hostId, to: deviceId, n: 0, ch: nil),
                                                        ct: Base64URL.encode(ctData)
                                                    )
                                                    for p in EnvelopePieces.fragment(hs2Env) {
                                                        if let v2Data = try? JSONEncoder().encode(V2Frame(type: "v2.frame", protocolVersion: orbisProtocolVersion, envelope: p)) {
                                                            let txt = String(decoding: v2Data, as: UTF8.self)
                                                            hostKcp.send(encodeSessionP2PLengthPrefixedFrame(txt))
                                                        }
                                                    }
                                                    hostChannel = E2EChannel(keys: SessionKeys(hostToDevice: d2h, deviceToHost: h2d))
                                                    hostDecryptChannel = E2EChannel(keys: SessionKeys(hostToDevice: d2h, deviceToHost: h2d))
                                                }
                                            }
                                        } else if body["type"] as? String == "hs3" {
                                            hsEstablished = true
                                        }
                                    } else if v2.envelope.hdr.k == "data",
                                              let decChan = hostDecryptChannel,
                                              let plain = try? decChan.open(v2.envelope),
                                              let str = String(data: plain, encoding: .utf8),
                                              str.contains("after-trickle") {
                                        if let chan = hostChannel {
                                            for burstIdx in 1...32 {
                                                let burstPayload: [String: Any] = ["type": "burst.order", "idx": burstIdx]
                                                if let bData = try? E2ECrypto.jsonData(burstPayload),
                                                   let bEnv = try? chan.seal(kind: "data", room: hostId, from: hostId, to: deviceId, channel: "msg", payload: bData) {
                                                    for bp in EnvelopePieces.fragment(bEnv) {
                                                        if let v2Data = try? JSONEncoder().encode(V2Frame(type: "v2.frame", protocolVersion: orbisProtocolVersion, envelope: bp)) {
                                                            let txt = String(decoding: v2Data, as: UTF8.self)
                                                            hostKcp.send(encodeSessionP2PLengthPrefixedFrame(txt), nowMs: nowMs)
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        shared.markPostTrickleMsg()
                                    }
                                }
                            }
                            hostKcp.flush(nowMs: nowMs)
                        }
                    }
                }

                let nowNs = DispatchTime.now().uptimeNanoseconds
                if shared.shouldDropUplinkKcp(), let chan = hostChannel, nowNs - lastStreamNs >= 120_000_000 {
                    lastStreamNs = nowNs
                    streamSeq += 1
                    let payload: [String: Any] = ["type": "agent.delta", "seq": streamSeq]
                    if let payloadData = try? E2ECrypto.jsonData(payload),
                       let env = try? chan.seal(kind: "data", room: hostId, from: hostId, to: deviceId, channel: "msg", payload: payloadData) {
                        for p in EnvelopePieces.fragment(env) {
                            if let v2Data = try? JSONEncoder().encode(V2Frame(type: "v2.frame", protocolVersion: orbisProtocolVersion, envelope: p)) {
                                let txt = String(decoding: v2Data, as: UTF8.self)
                                hostKcp.send(encodeSessionP2PLengthPrefixedFrame(txt))
                            }
                        }
                        hostKcp.flush(nowMs: nowMs)
                    }
                }
            }
        }

        let transport = P2PSessionTransport(
            hostId: hostId,
            deviceId: deviceId,
            root: root,
            relayUrl: nil
        )

        var becameReady = false
        var wentDown = false
        var closeReason: String?
        var receivedBurstSeqs: [Int] = []
        transport.state = { ready in
            if ready { becameReady = true } else { wentDown = true }
        }
        transport.receive = { _, _, binary, msg in
            if !binary, msg?["type"] as? String == "burst.order", let idx = (msg?["idx"] as? NSNumber)?.intValue {
                receivedBurstSeqs.append(idx)
            }
        }
        transport.sendRelaySignaling = { msg in
            if msg["type"] as? String == "host.p2p.close" {
                closeReason = msg["reason"] as? String
            }
        }

        do {
            transport.start()
            transport.handleOffer([
                "type": "host.p2p.offer",
                "protocolVersion": orbisProtocolVersion,
                "sessionId": transport.sessionId,
                "conv": NSNumber(value: conv),
                "sessionKey": udpKeyB64,
                "token": udpToken,
                "candidates": [
                    ["address": "127.0.0.1", "port": hostPort, "family": "ipv4"],
                ],
            ])

            let readyDeadline = ContinuousClock.now + .seconds(4)
            while !becameReady && ContinuousClock.now < readyDeadline {
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            #expect(becameReady)

            // Trickle late STUN candidates on active session -> MUST preserve verifiedPeer so immediate KCP send succeeds!
            transport.handleCandidates([
                "type": "host.p2p.candidates",
                "protocolVersion": orbisProtocolVersion,
                "sessionId": transport.sessionId,
                "natKind": "cone",
                "candidates": [
                    ["address": "127.0.0.1", "port": hostPort, "family": "ipv4"],
                    ["address": "203.0.113.88", "port": 45123, "family": "ipv4"],
                ],
            ])
            #expect(transport.send(["type": "after-trickle"]))
            let trickleDeadline = ContinuousClock.now + .seconds(1)
            while (!shared.didGetPostTrickleMsg() || receivedBurstSeqs.count < 32) && ContinuousClock.now < trickleDeadline {
                try await Task.sleep(nanoseconds: 15_000_000)
            }
            #expect(shared.didGetPostTrickleMsg())
            #expect(receivedBurstSeqs == Array(1...32))
            #expect(!wentDown)

            // Enable asymmetric Phone->Host KCP uplink blackhole while Host streams inbound deltas every 120ms!
            shared.enableUplinkKcpBlackhole()
            let tBlackhole = ContinuousClock.now
            let queued = transport.send([
                "type": "agent.prompt",
                "text": String(repeating: "Y", count: 2_400),
            ])
            #expect(queued)

            let failoverDeadline = ContinuousClock.now + .milliseconds(3_600)
            while !wentDown && ContinuousClock.now < failoverDeadline {
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            let elapsed = tBlackhole.duration(to: ContinuousClock.now)
            #expect(wentDown)
            #expect(closeReason == "timeout")
            #expect(elapsed >= .milliseconds(2_200) && elapsed <= .milliseconds(3_400))
        }
        shared.stop()
        transport.close()
        Darwin.close(hostFd)
        await workerTask.value
    }

    @Test("Wire close reasons strictly conform to Host SessionP2pCloseReasonSchema and pre-ready failures emit state(false)")
    @MainActor
    func wireCloseReasonNormalizationAndPreReadyFailureState() {
        for valid in ["background", "lan_ready", "disconnect", "replaced", "timeout"] {
            #expect(normalizeSessionP2PWireCloseReason(valid) == valid)
        }
        for internalFailure in ["udp_inactive", "kcp_dead_link", "corrupt_stream", "decode_failed", "encode_failed", "queue_overflow", "hs1_failed", "closed"] {
            #expect(normalizeSessionP2PWireCloseReason(internalFailure) == "timeout")
        }

        let transport = P2PSessionTransport(
            hostId: "host-wire-reason",
            deviceId: "dev-wire-reason",
            root: Data(repeating: 0x33, count: 32),
            relayUrl: nil
        )
        var emittedReason: String?
        var notifiedDown = false
        transport.sendRelaySignaling = { msg in
            if msg["type"] as? String == "host.p2p.close" {
                emittedReason = msg["reason"] as? String
            }
        }
        transport.state = { ready in
            if !ready { notifiedDown = true }
        }
        // Simulate UDP liveness loss (`udp_inactive`) or handshake failure (`hs1_failed`) before channel establishment:
        transport.close(sendCloseNotice: true, reason: "udp_inactive")
        #expect(emittedReason == "timeout")
        #expect(notifiedDown)
    }

    @Test("Rejects Clash/Shadowrocket Fake-IPv6 prefixes, ranks Global Unicast IPv6 at rank=2, and detects physical LAN peers")
    func fakeIpv6FilteringGlobalIpv6RankAndLanPeerCheck() {
        #expect(isBogusOrFakeDarwinGlobalIpv6("2001:2::1234"))
        #expect(isBogusOrFakeDarwinGlobalIpv6("2001:0002:0000:0001::1"))
        #expect(isBogusOrFakeDarwinGlobalIpv6("2001:db8:abcd::1"))
        #expect(isBogusOrFakeDarwinGlobalIpv6("2001:0:4136:e378::1"))
        #expect(isBogusOrFakeDarwinGlobalIpv6("2002:c0a8:101::1"))
        #expect(isBogusOrFakeDarwinGlobalIpv6("64:ff9b::1.1.1.1"))
        #expect(!isBogusOrFakeDarwinGlobalIpv6("240c:c983:5:174:59d2:3e04:123b:2ca0"))
        #expect(!isBogusOrFakeDarwinGlobalIpv6("2409:8900:1b20::88"))

        let ranked = rankRemoteDesktopUdpCandidates([
            RemoteDesktopUdpCandidate(address: "198.18.0.1", port: 5000, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "2001:2::99", port: 5000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "fdfe:dcba:9876::1", port: 5000, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "221.218.44.10", port: 41000, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "100.86.157.85", port: 5000, family: "ipv4"),
            RemoteDesktopUdpCandidate(address: "240c:c983:5:174:59d2:3e04:123b:2ca0", port: 5006, family: "ipv6"),
            RemoteDesktopUdpCandidate(address: "192.168.1.106", port: 5000, family: "ipv4"),
        ], allowLoopback: false)

        let addrs = ranked.map(\.address)
        #expect(addrs == [
            "192.168.1.106",
            "240c:c983:5:174:59d2:3e04:123b:2ca0",
            "100.86.157.85",
            "221.218.44.10",
        ])

        #expect(isPhysicalLanUdpPeer(address: "192.168.1.106", viaOverlaySocket: false))
        #expect(!isPhysicalLanUdpPeer(address: "192.168.1.106", viaOverlaySocket: true))
        #expect(!isPhysicalLanUdpPeer(address: "100.86.157.85", viaOverlaySocket: false))
        #expect(!isPhysicalLanUdpPeer(address: "221.218.44.10", viaOverlaySocket: false))
        #expect(!isPhysicalLanUdpPeer(address: "240c:c983:5:174::1", viaOverlaySocket: false))
    }

    @Test("P2PSessionTransport never emits host.p2p.candidates before host.p2p.open")
    @MainActor
    func p2pSessionTransportOrdersOpenBeforeCandidates() async throws {
        for v2 in [false, true] {
            let transport = P2PSessionTransport(
                hostId: "host-order-check",
                deviceId: "dev-order-check",
                root: Data(repeating: 0x42, count: 32),
                relayUrl: nil,
                hostSupportsP2PV2: v2
            )
            var signalTypes: [String] = []
            transport.sendRelaySignaling = { msg in
                if let t = msg["type"] as? String {
                    if t == "host.p2p.open" || t == "host.p2p.candidates" {
                        #expect((msg["candidateGeneration"] as? Int) == (v2 ? 1 : nil))
                        #expect((msg["supportsExplicitNomination"] as? Bool) == (v2 ? true : nil))
                        for ready in [nil, false] {
                            let replay = RelayTransport.relayPayload(msg, supportsP2PV2: ready)
                            #expect(replay["candidateGeneration"] == nil && replay["supportsExplicitNomination"] == nil)
                        }
                    }
                    signalTypes.append(t)
                }
            }
            transport.start()
            let deadline = ContinuousClock.now + .seconds(2)
            while !signalTypes.contains("host.p2p.open") && ContinuousClock.now < deadline {
                try await Task.sleep(nanoseconds: 15_000_000)
            }
            transport.close()
            let firstOpenIdx = signalTypes.firstIndex(of: "host.p2p.open")
            #expect(firstOpenIdx == 0)
        }
    }

    @Test("KCP scales high-BDP window across coalesced ACKs and tracks unsentBytes separately from in-flight pendingBytes")
    func highBdpCoalescedAckScalingAndUnsentBytesAccounting() throws {
        var rngState: UInt64 = 0x1234_5678_9ABC_DEF0
        func nextRand() -> Double {
            rngState = rngState &* 6364136223846793005 &+ 1442695040888963407
            return Double((rngState >> 11) & 0x1F_FFFF_FFFF_FFFF) / Double(0x20_0000_0000_0000)
        }

        var wireAToB: [(deliverAt: UInt32, pkt: Data)] = []
        var wireBToA: [(deliverAt: UInt32, pkt: Data)] = []
        var now: UInt32 = 0

        let sender = SessionP2PKcp(
            conv: 0x2026_1226,
            sndWnd: sessionP2PKcpWindow,
            rcvWnd: sessionP2PKcpWindow
        ) { pkt in
            if nextRand() < 0.005 { return }
            let jitter: UInt32 = nextRand() < 0.15 ? 3 : 0
            wireAToB.append((now + 20 + jitter, pkt))
        }
        let receiver = SessionP2PKcp(
            conv: 0x2026_1226,
            sndWnd: sessionP2PKcpWindow,
            rcvWnd: sessionP2PKcpWindow
        ) { pkt in
            if nextRand() < 0.005 { return }
            wireBToA.append((now + 20, pkt))
        }

        let decoder = SessionP2PFrameDecoder()
        let totalPieces = 240
        var enqueued = 0
        var received = 0
        let sampleFrame = "{\"type\":\"v2.frame\",\"ct\":\"\(String(repeating: "A", count: 8192))\"}"
        let encodedSample = encodeSessionP2PLengthPrefixedFrame(sampleFrame)

        func pumpMux() {
            while enqueued < totalPieces && sender.unsentBytes <= 64 * 1024 {
                sender.send(encodedSample)
                enqueued += 1
            }
        }

        pumpMux()
        #expect(sender.unsentBytes == sender.pendingBytes)
        sender.flush(nowMs: 0)
        // After flush promotes initial burst into sndBuf, unsentBytes drops while pendingBytes retains in-flight bytes!
        #expect(sender.unsentBytes < sender.pendingBytes)
        pumpMux()

        while received < totalPieces && now < 4_000 {
            now += 1
            wireAToB.sort { $0.deliverAt < $1.deliverAt }
            var gotInbound = false
            while let first = wireAToB.first, first.deliverAt <= now {
                wireAToB.removeFirst()
                _ = receiver.input(first.pkt, nowMs: now)
                gotInbound = true
            }
            if gotInbound {
                if let chunk = receiver.recv() {
                    received += try decoder.push(chunk).count
                }
                receiver.flush(nowMs: now)
            }

            wireBToA.sort { $0.deliverAt < $1.deliverAt }
            var gotAck = false
            while let first = wireBToA.first, first.deliverAt <= now {
                wireBToA.removeFirst()
                _ = sender.input(first.pkt, nowMs: now)
                gotAck = true
            }
            if gotAck || (now % UInt32(sessionP2PPaceIntervalMs) == 0 && sender.needsBurstPacing) || now % 10 == 0 {
                sender.flush(nowMs: now)
                pumpMux()
            }
        }

        #expect(received == totalPieces)
        #expect(now < 1_500)
        #expect(!sender.isDeadLink)
    }
}
