import Foundation
import Testing
@testable import OrbisCore

// Public, deterministic inputs from scripts/e2e-vectors.mjs and the Android
// E2eVectors fixture. No test reads or overwrites the user's Keychain.
private enum Vectors {
    static let devicePrivate = "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb"
    static let hostPublic = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"
    static let devicePublic = "3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08"
    static let root = "Xc5yaEsPIReHbncWPXU1GrW_YpUGNcpX5p1Zb-9dEwE"
    static let confirm = "-G7rO7iQuhdH7rmm3agDYiIR8XmedYKDmimm7DAlHEE"
    static let nonceH = "MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM"
    static let pairMacH = "mhBLskBz0yVpG0VOkZBT9OPYN-VBFtIe8n5lLbbcBOw"
    static let hostEphemeral = "OKtmS9hvd9fma92a4HkpE6lP2LM6EmACfktGwfSITGc"
    static let deviceEphemeral = "_y7kVgHsG2cxDHeQQEWFrmlzMe7hwfjPJBlzHB__Pms"
    static let keyH2D = "-Kwx43HwDDM6EXM8p80AX_mmYwMamhFMm089UZM1rWI"
    static let keyD2H = "a2vzVQwGvTKpwawGTEw6-qEO1HXnUC5P9uTSDTd6WgY"
    static let handshakeMacH = "phYx4BZpBVq0X8qN-_qZ2tMZLobFaYILeNZfd0EDbVA"
    static let handshakeMacD = "Lkw-uItTWBebh0ONoovU7ypS7-2EjpS3Lj5XmOk9TBM"

    static func keys() throws -> SessionKeys {
        SessionKeys(hostToDevice: try Base64URL.decode(keyH2D), deviceToHost: try Base64URL.decode(keyD2H))
    }
    static func identity() throws -> DeviceIdentity {
        let bytes = stride(from: 0, to: devicePrivate.count, by: 2).map { offset -> UInt8 in
            let start = devicePrivate.index(devicePrivate.startIndex, offsetBy: offset)
            return UInt8(devicePrivate[start..<devicePrivate.index(start, offsetBy: 2)], radix: 16)!
        }
        return try DeviceIdentity.load(raw: Data(bytes))
    }
    static func qr(exp: Int64 = Int64(Date().timeIntervalSince1970) + 120) -> PairingQR {
        PairingQR(v: 2, relayUrl: "wss://relay.example", code: "TESTCODE", hostId: "host-1", hostName: "Test Host",
            hostPub: hostPublic, psk: Base64URL.encode(Data(repeating: 0x11, count: 32)), exp: exp)
    }
}

@Suite("Protocol compatibility")
struct ProtocolTests {
    @Test func pairingMatchesNodeAndAndroidVectors() throws {
        let identity = try Vectors.identity()
        #expect(identity.publicText == Vectors.devicePublic)
        let pair = try DevicePairingSession.create(qr: Vectors.qr(), deviceId: "device-1", identity: identity, nonce: Data(repeating: 0x22, count: 32))
        #expect(Base64URL.encode(pair.pskRoot) == Vectors.root)
        #expect(Base64URL.encode(pair.confirmKey) == Vectors.confirm)
        #expect(pair.request["macD"] as? String == "ywudy3_oqEafVQ1k7OtqWzUvrOG9ETuIwgiSAE0Em3c")
        try pair.verifyAccept(["type": "pair-accept", "hostId": "host-1", "nonceH": Vectors.nonceH, "macH": Vectors.pairMacH], expectedHostId: "host-1")
        #expect(throws: (any Error).self) {
            try pair.verifyAccept(["type": "pair-accept", "hostId": "another-host", "nonceH": Vectors.nonceH, "macH": Vectors.pairMacH], expectedHostId: "host-1")
        }
    }

    @Test func handshakeMatchesNodeAndRejectsForgedHost() throws {
        let ephemeral = try DeviceIdentity.load(raw: Data(repeating: 0x44, count: 32))
        let handshake = DeviceHandshake(pskRoot: try Base64URL.decode(Vectors.root), ephemeral: ephemeral)
        #expect(handshake.hs1()["ePubD"] as? String == Vectors.deviceEphemeral)
        let reply = try handshake.accept(["type": "hs2", "ePubH": Vectors.hostEphemeral, "macH": Vectors.handshakeMacH])
        #expect(reply["macD"] as? String == Vectors.handshakeMacD)
        let keys = try #require(handshake.keys)
        #expect(Base64URL.encode(keys.hostToDevice) == Vectors.keyH2D)
        #expect(Base64URL.encode(keys.deviceToHost) == Vectors.keyD2H)
        let forged = DeviceHandshake(pskRoot: try Base64URL.decode(Vectors.root), ephemeral: ephemeral)
        #expect(throws: (any Error).self) { try forged.accept(["type": "hs2", "ePubH": Vectors.hostEphemeral, "macH": Vectors.pairMacH]) }
        #expect(forged.keys == nil)
    }

    @Test func fiveStreamCapabilityIsAuthenticatedAndLegacyHandshakeRemainsUsable() throws {
        let ephemeral = try DeviceIdentity.load(raw: Data(repeating: 0x44, count: 32))
        let handshake = DeviceHandshake(pskRoot: try Base64URL.decode(Vectors.root), ephemeral: ephemeral, supportsHistoryStreams: true)
        let body: [String: Any] = ["type": "hs2", "ePubH": Vectors.hostEphemeral, "macH": Vectors.handshakeMacH, "historyStreams": "v1", "historyMac": "kb6D5m5K52lSkwlb1HBJf4ndTyal8PhR5GQ8xzlg-cA"]
        var forged = body; forged["historyMac"] = Vectors.pairMacH
        #expect(throws: (any Error).self) { try handshake.accept(forged) }
        #expect(handshake.keys == nil)
        let result = try handshake.accept(body)
        #expect(result["historyStreams"] as? String == "v1")
        #expect(result["macD"] as? String == "Vx94-gWop5AEkfQeSPBUUxVxxmG2VS6IcF01kqlt16k")
        #expect(handshake.keys?.historyStreams == true)
        let legacy = DeviceHandshake(pskRoot: try Base64URL.decode(Vectors.root), ephemeral: ephemeral, supportsHistoryStreams: true)
        let old = try legacy.accept(["type": "hs2", "ePubH": Vectors.hostEphemeral, "macH": Vectors.handshakeMacH])
        #expect(old["historyStreams"] == nil)
        #expect(old["macD"] as? String == Vectors.handshakeMacD)
        #expect(legacy.keys?.historyStreams == false)
    }

    @Test func fiveStreamsKeepNonceReplayAndFragmentationIndependent() throws {
        var keys = try Vectors.keys(); keys.historyStreams = true
        let host = E2EChannel(keys: SessionKeys(hostToDevice: keys.deviceToHost, deviceToHost: keys.hostToDevice, historyStreams: true))
        let receiver = E2EChannel(keys: keys)
        let payload = Data(String(repeating: "history🙂", count: 6000).utf8)
        let catchup = try host.seal(room: "r", from: "h", to: "d", channel: "catchup", payload: payload)
        let history = try host.seal(room: "r", from: "h", to: "d", channel: "history", payload: payload)
        let live = try host.seal(room: "r", from: "h", to: "d", channel: "msg", payload: Data("live".utf8))
        #expect(try receiver.open(live) == Data("live".utf8))
        let pieces = EnvelopeReassembler()
        var complete: Envelope?
        for piece in EnvelopePieces.fragment(history) { if let value = pieces.accept(piece) { complete = value } }
        #expect(try receiver.open(try #require(complete)) == payload)
        #expect(try receiver.open(catchup) == payload)
        #expect(try receiver.open(history) == nil)
        #expect(try E2ECrypto.frameNonce(channel: "history", sequence: 1) != E2ECrypto.frameNonce(channel: "catchup", sequence: 1))
        let old = E2EChannel(keys: try Vectors.keys())
        #expect(throws: (any Error).self) { try old.open(history) }
    }

    @Test func aadAndCiphertextMatchWireVectors() throws {
        let channel = E2EChannel(keys: try Vectors.keys())
        let envelope = try channel.seal(room: "host-1", from: "device-1", to: "host-1", channel: "ctl", payload: Data("{\"type\":\"device.ready\"}".utf8))
        #expect(String(decoding: envelope.hdr.aad(), as: UTF8.self) == "k=data\nroom=host-1\nfrom=device-1\nto=host-1\nch=ctl\nn=1")
        #expect(envelope.ct == "D9kX4K5xUPHFcmADHFlly_cs6SipR2RIN0tzKFh3Q3JA0mvUw7T8")
        #expect(try E2ECrypto.frameNonce(channel: "msg", sequence: 1) == Data([0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1]))
        let messageEnvelope = try channel.seal(room: "host-1", from: "device-1", to: "host-1", channel: "msg", payload: Data("hello".utf8))
        #expect(messageEnvelope.hdr.n == 1)
    }

    @Test func replayAndTamperingDoNotPoisonReceiveSequences() throws {
        let keys = try Vectors.keys()
        // A host-side channel has the directions reversed.
        let host = E2EChannel(keys: SessionKeys(hostToDevice: keys.deviceToHost, deviceToHost: keys.hostToDevice))
        let device = E2EChannel(keys: keys)
        let first = try host.seal(room: "host-1", from: "host-1", to: "device-1", channel: "ctl", payload: Data("first".utf8))
        let tampered = Envelope(v: 2, hdr: first.hdr, ct: Base64URL.encode(Data(repeating: 7, count: 32)))
        #expect(throws: (any Error).self) { try device.open(tampered) }
        #expect(try device.open(first) == Data("first".utf8))
        #expect(try device.open(first) == nil)
        // A gap is allowed; channels are independent and only authenticated frames advance a high-water mark.
        _ = try host.seal(room: "host-1", from: "host-1", to: "device-1", channel: "ctl", payload: Data("lost".utf8))
        let third = try host.seal(room: "host-1", from: "host-1", to: "device-1", channel: "ctl", payload: Data("third".utf8))
        #expect(try device.open(third) == Data("third".utf8))
        let message = try host.seal(room: "host-1", from: "host-1", to: "device-1", channel: "msg", payload: Data("msg".utf8))
        #expect(try device.open(message) == Data("msg".utf8))
    }

    @Test func piecesReassembleOutOfOrderBeforeAuthentication() throws {
        let keys = try Vectors.keys()
        let host = E2EChannel(keys: SessionKeys(hostToDevice: keys.deviceToHost, deviceToHost: keys.hostToDevice))
        let payload = Data(String(repeating: "你好，Orbis\n", count: 5000).utf8)
        let original = try host.seal(room: "host-1", from: "host-1", to: "device-1", channel: "msg", payload: payload)
        let fragments = EnvelopePieces.fragment(original)
        #expect(fragments.count > 1)
        let receiver = EnvelopeReassembler()
        var completed: Envelope?
        for fragment in fragments.reversed() {
            let wire = try JSONEncoder().encode(fragment)
            completed = receiver.accept(try JSONDecoder().decode(Envelope.self, from: wire)) ?? completed
        }
        #expect(completed == original)
        #expect(receiver.pendingMessages == 0)
        #expect(receiver.bufferedChars == 0)
        #expect(try E2EChannel(keys: keys).open(#require(completed)) == payload)
    }

    @Test func piecesAreBoundedExpireAndRejectConflicts() {
        var time: TimeInterval = 0
        let receiver = EnvelopeReassembler(maxMessages: 2, maxChars: 20, timeout: 5, now: { time })
        func piece(_ mid: String, _ index: Int = 0, _ text: String = "AAAA", _ sequence: UInt64 = 1) -> Envelope {
            Envelope(v: 2, hdr: RoutingHeader(k: "piece", room: "h", from: "h", to: "d", n: sequence, ch: "msg", ik: "data", mid: mid, idx: index, last: false), ct: text)
        }
        #expect(receiver.accept(piece("a")) == nil)
        #expect(receiver.accept(piece("a")) == nil)
        #expect(receiver.bufferedChars == 4)
        #expect(receiver.accept(piece("a", 1, "BBBB", 2)) == nil)
        #expect(receiver.pendingMessages == 0)
        _ = receiver.accept(piece("b")); _ = receiver.accept(piece("c")); _ = receiver.accept(piece("d"))
        #expect(receiver.pendingMessages == 2)
        #expect(receiver.bufferedChars <= 20)
        time = 6
        receiver.sweep()
        #expect(receiver.pendingMessages == 0)
        #expect(receiver.bufferedChars == 0)
    }

    @Test func qrExpiryAndRelayURLsAreValidated() throws {
        let text = String(decoding: try JSONEncoder().encode(Vectors.qr()), as: UTF8.self)
        #expect(try PairingQR.parse(text).hostId == "host-1")
        let expired = String(decoding: try JSONEncoder().encode(Vectors.qr(exp: 1)), as: UTF8.self)
        #expect(throws: (any Error).self) { try PairingQR.parse(expired) }
        #expect(RelayURL.isSupported("wss://relay.example"))
        #expect(RelayURL.isSupported("ws://192.168.1.2:8787"))
        #expect(RelayURL.isSupported("ws://[::1]:8787"))
        #expect(!RelayURL.isSupported("ws://public.example"))
        #expect(!RelayURL.isSupported("wss://user:secret@relay.example"))
        #expect(!RelayURL.isSupported("wss://relay.example/?credential=secret"))
        #expect(RelayURL.endpoint("wss://relay.example/", path: "v1/pairings", webSocket: false)?.absoluteString == "https://relay.example/v1/pairings")
    }

    @Test func pairingAcceptsReverseProxyRelayPathsAndPreservesEndpoints() throws {
        let original = Vectors.qr()
        for base in ["wss://relay.example/relay", "wss://relay.example/relay/"] {
            let qr = PairingQR(v: original.v, relayUrl: base, code: original.code,
                hostId: original.hostId, hostName: original.hostName,
                hostPub: original.hostPub, psk: original.psk, exp: original.exp)
            let text = String(decoding: try JSONEncoder().encode(qr), as: UTF8.self)
            #expect(try PairingQR.parse(text).relayUrl == base)
            #expect(RelayURL.endpoint(base, path: "v1/pairings", webSocket: false)?.absoluteString == "https://relay.example/relay/v1/pairings")
            #expect(RelayURL.endpoint(base, path: "v1/device", webSocket: true)?.absoluteString == "wss://relay.example/relay/v1/device")
        }
        #expect(RelayURL.endpoint("ws://192.168.1.2:8787/nested/relay/", path: "v1/pairings", webSocket: false)?.absoluteString == "http://192.168.1.2:8787/nested/relay/v1/pairings")
        #expect(RelayURL.endpoint("wss://relay.example/team%2Fone/relay", path: "v1/device", webSocket: true)?.absoluteString == "wss://relay.example/team%2Fone/relay/v1/device")
        #expect(!RelayURL.isSupported("ws://public.example/relay"))
        #expect(!RelayURL.isSupported("wss://user:secret@relay.example/relay"))
        #expect(!RelayURL.isSupported("wss://relay.example/relay?credential=secret"))
        #expect(!RelayURL.isSupported("wss://relay.example/relay#fragment"))
    }

    @Test func dualProofHandshakeResetMatchesCrossPlatformVectorsAndGuardsReplay() throws {
        let pskRoot = Data((0..<32).map(UInt8.init))
        let fixedKHostToDevice = Data((0x20..<0x40).map(UInt8.init))
        let fixedActive: [String: Any] = [
            "type": "hs_reset",
            "mode": "active",
            "macH": "ohZF9E6YGhE4Prdhn6zOjweGPgQUNcCkv7bdOtOvvck",
        ]
        #expect(HandshakeReset.verifyActive(body: fixedActive, kHostToDevice: fixedKHostToDevice, hostId: "host-vec-1", deviceId: "device-vec-1"))
        #expect(!HandshakeReset.verifyActive(body: fixedActive, kHostToDevice: E2ECrypto.random(32), hostId: "host-vec-1", deviceId: "device-vec-1"))
        #expect(!HandshakeReset.verifyActive(body: fixedActive, kHostToDevice: fixedKHostToDevice, hostId: "other-host", deviceId: "device-vec-1"))

        let expectedCtHash = "2SMcuB7V0mL3FIsSIiVnXjzzl-SNBAcrhYWE_GwwNAw"
        #expect(HandshakeReset.ciphertextHash("sample-ciphertext-payload-v1") == expectedCtHash)
        let fixedReactive: [String: Any] = [
            "type": "hs_reset",
            "mode": "reactive",
            "ch": "ctl",
            "n": 7,
            "ctHash": expectedCtHash,
            "macH": "aHaqwtaoABJPs-eRrmP63YSVgKTsbAhtxGG-anWMEas",
        ]
        #expect(HandshakeReset.verifyReactive(body: fixedReactive, pskRoot: pskRoot, hostId: "host-vec-1", deviceId: "device-vec-1") { ch, n, hash in
            ch == "ctl" && n == 7 && hash == expectedCtHash
        })
        var booleanN = fixedReactive; booleanN["n"] = true
        #expect(!HandshakeReset.verifyReactive(body: booleanN, pskRoot: pskRoot, hostId: "host-vec-1", deviceId: "device-vec-1") { _, _, _ in true })

        // Verify 32-slot outbound ciphertext digest ring isolation and FIFO eviction.
        let session1 = E2EChannel(keys: SessionKeys(hostToDevice: E2ECrypto.random(32), deviceToHost: E2ECrypto.random(32)))
        let session2 = E2EChannel(keys: SessionKeys(hostToDevice: E2ECrypto.random(32), deviceToHost: E2ECrypto.random(32)))
        let first = try session1.seal(room: "host-1", from: "device-1", to: "host-1", channel: "ctl", payload: Data("ping-after-restart".utf8))
        let ctHash = HandshakeReset.ciphertextHash(first.ct)
        let reactiveMac = Base64URL.encode(E2ECrypto.hmac(pskRoot, parts: "hs-reset-reactive-v1|", "host-1", "|", "device-1", "|", "ctl", "|", String(first.hdr.n), "|", ctHash))
        let reactiveBody: [String: Any] = [
            "type": "hs_reset",
            "mode": "reactive",
            "ch": "ctl",
            "n": Int(first.hdr.n),
            "ctHash": ctHash,
            "macH": reactiveMac,
        ]
        #expect(HandshakeReset.verifyReactive(body: reactiveBody, pskRoot: pskRoot, hostId: "host-1", deviceId: "device-1") {
            session1.matchesSentCiphertext(channel: $0, sequence: $1, ctHash: $2)
        })
        #expect(!HandshakeReset.verifyReactive(body: reactiveBody, pskRoot: pskRoot, hostId: "host-1", deviceId: "device-1") {
            session2.matchesSentCiphertext(channel: $0, sequence: $1, ctHash: $2)
        })
        for index in 0..<SentCiphertextRing.capacity {
            _ = try session1.seal(room: "host-1", from: "device-1", to: "host-1", channel: "ctl", payload: Data("later-\(index)".utf8))
        }
        #expect(!HandshakeReset.verifyReactive(body: reactiveBody, pskRoot: pskRoot, hostId: "host-1", deviceId: "device-1") {
            session1.matchesSentCiphertext(channel: $0, sequence: $1, ctHash: $2)
        })
    }

    @Test @MainActor func relayTransportRehandshakesOnVerifiedActiveAndReactiveResetWithoutClosingSocket() async throws {
        final class MockRelaySocket: RelaySocketConnection {
            let onOpen: (any RelaySocketConnection) -> Void
            let onClose: (any RelaySocketConnection, Error?) -> Void
            var sentTexts: [String] = []
            var onSend: ((String) -> Void)?
            private var inbox: [RelayMessage] = []
            private var waiters: [(Result<RelayMessage, Error>) -> Void] = []
            private(set) var closeCalls = 0

            init(onOpen: @escaping (any RelaySocketConnection) -> Void, onClose: @escaping (any RelaySocketConnection, Error?) -> Void) {
                self.onOpen = onOpen; self.onClose = onClose
            }
            func start() { onOpen(self) }
            @discardableResult func send(_ message: RelayMessage, completionHandler: @escaping @Sendable (Error?) -> Void) -> Bool {
                if case .string(let text) = message { sentTexts.append(text); onSend?(text) }
                completionHandler(nil)
                return true
            }
            func receive(completionHandler: @escaping @Sendable (Result<RelayMessage, Error>) -> Void) {
                if !inbox.isEmpty { completionHandler(.success(inbox.removeFirst())) }
                else { waiters.append(completionHandler) }
            }
            func push(_ object: [String: Any]) throws {
                let text = String(decoding: try E2ECrypto.jsonData(object), as: UTF8.self)
                if !waiters.isEmpty { waiters.removeFirst()(.success(.string(text))) }
                else { inbox.append(.string(text)) }
            }
            func pushEnvelope(kind: String, hostId: String, deviceId: String, body: [String: Any]) throws {
                let ct = Base64URL.encode(try E2ECrypto.jsonData(body))
                try push([
                    "type": "v2.frame",
                    "protocolVersion": orbisProtocolVersion,
                    "envelope": ["v": 2, "hdr": ["k": kind, "room": hostId, "from": hostId, "to": deviceId, "n": 0], "ct": ct],
                ])
            }
            func cancel() { closeCalls += 1 }
        }

        func waitUntil(_ predicate: @escaping @MainActor () -> Bool) async throws {
            let deadline = Date().addingTimeInterval(5)
            while !predicate() && Date() < deadline { try await Task.sleep(nanoseconds: 10_000_000) }
            try #require(predicate())
        }

        let hostId = "host-reset-1", deviceId = "device-reset-1"
        let pskRoot = Data((0..<32).map { UInt8($0 + 1) })
        let hostIdentity = DeviceIdentity.generate()
        let deviceIdentity = DeviceIdentity.generate()
        let pairing = HostPairing(
            hostId: hostId,
            hostName: "Reset Host",
            hostPub: hostIdentity.publicText,
            pskRoot: Base64URL.encode(pskRoot),
            relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: deviceId, credential: "cred"),
            lan: []
        )

        var sockets: [MockRelaySocket] = []
        let transport = RelayTransport { _, opened, closed in
            let mock = MockRelaySocket(onOpen: opened, onClose: closed)
            sockets.append(mock)
            return mock
        }
        defer { transport.disconnect() }

        var states: [ConnectionState] = []
        var received: [[String: Any]] = []
        transport.connect(pairing: pairing, identity: deviceIdentity, receive: { msg, _ in received.append(msg) }, state: { st, _ in states.append(st) })
        let socket = try #require(sockets.first)

        func extractHandshakes() throws -> [(Envelope, [String: Any])] {
            try socket.sentTexts.compactMap { text in
                guard let frame = try? JSONDecoder().decode(V2Frame.self, from: Data(text.utf8)),
                      frame.envelope.hdr.k == "hs" else { return nil }
                let body = try E2ECrypto.jsonObject(Base64URL.decode(frame.envelope.ct, label: "hs"))
                return (frame.envelope, body)
            }
        }

        func completeHostHandshake(hs1Index: Int, generation: Int) async throws -> SessionKeys {
            try await waitUntil { ((try? extractHandshakes())?.filter { $0.1["type"] as? String == "hs1" }.count ?? 0) > hs1Index }
            let hs1List = try extractHandshakes().filter { $0.1["type"] as? String == "hs1" }
            let ePubD = try #require(hs1List[hs1Index].1["ePubD"] as? String)
            let hostEph = DeviceIdentity.generate()
            let ePubH = hostEph.publicText
            let shared = try E2ECrypto.sharedSecret(privateKey: hostEph.privateKey, peerPublicRaw: Base64URL.decodeFixed(ePubD, bytes: 32, label: "ePubD"))
            let keys = SessionKeys(
                hostToDevice: E2ECrypto.hkdf(shared, salt: pskRoot, info: "h2d|\(ePubH)\(ePubD)"),
                deviceToHost: E2ECrypto.hkdf(shared, salt: pskRoot, info: "d2h|\(ePubH)\(ePubD)")
            )
            let macH = Base64URL.encode(E2ECrypto.hmac(keys.hostToDevice, parts: "hs-h|", ePubH, ePubD))
            let expectedHs3Count = hs1Index + 1
            try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: ["type": "hs2", "ePubH": ePubH, "macH": macH])
            try await waitUntil { ((try? extractHandshakes())?.filter { $0.1["type"] as? String == "hs3" }.count ?? 0) >= expectedHs3Count }
            // Send encrypted device.ready from Host perspective (swap send/receive keys for host E2EChannel)
            let hostChannel = E2EChannel(keys: SessionKeys(hostToDevice: keys.deviceToHost, deviceToHost: keys.hostToDevice))
            let readyPayload = try E2ECrypto.jsonData(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "deviceId": deviceId, "runtimes": [], "gen": generation])
            let readyEnv = try hostChannel.seal(room: hostId, from: hostId, to: deviceId, channel: "ctl", payload: readyPayload)
            let readyWire = try JSONEncoder().encode(V2Frame(type: "v2.frame", protocolVersion: orbisProtocolVersion, envelope: readyEnv))
            try socket.push(try E2ECrypto.jsonObject(readyWire))
            try await waitUntil { received.contains { $0["gen"] as? Int == generation } }
            return keys
        }

        // 1. Complete initial handshake (Session #1)
        let keys1 = try await completeHostHandshake(hs1Index: 0, generation: 1)
        #expect(states.last == .secured)
        #expect(sockets.count == 1 && socket.closeCalls == 0)

        // 2. Forged active & reactive hs_reset frames must be ignored without closing socket or starting HS1
        try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: [
            "type": "hs_reset", "mode": "active", "macH": Base64URL.encode(E2ECrypto.random(32)),
        ])
        try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: [
            "type": "hs_reset", "mode": "reactive", "ch": "ctl", "n": 1,
            "ctHash": Base64URL.encode(E2ECrypto.random(32)), "macH": Base64URL.encode(E2ECrypto.random(32)),
        ])
        try await Task.sleep(nanoseconds: 40_000_000)
        #expect(try extractHandshakes().filter { $0.1["type"] as? String == "hs1" }.count == 1)
        #expect(states.last == .secured && socket.closeCalls == 0)

        // 3. Valid active hs_reset (signed with keys1.hostToDevice) triggers immediate HS1 on the same socket
        let activeMac1 = Base64URL.encode(E2ECrypto.hmac(keys1.hostToDevice, parts: "hs-reset-active-v1|", hostId, "|", deviceId))
        try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: [
            "type": "hs_reset", "mode": "active", "macH": activeMac1,
        ])
        let keys2 = try await completeHostHandshake(hs1Index: 1, generation: 2)
        #expect(keys2.hostToDevice != keys1.hostToDevice)
        #expect(sockets.count == 1 && socket.closeCalls == 0 && states.last == .secured)

        // Replaying session #1's active hs_reset on session #2 must be rejected
        try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: [
            "type": "hs_reset", "mode": "active", "macH": activeMac1,
        ])
        try await Task.sleep(nanoseconds: 40_000_000)
        #expect(try extractHandshakes().filter { $0.1["type"] as? String == "hs1" }.count == 2)

        // 4. Seal an outbound frame via OutboundFrameEncoder under session #2, then trigger reactive hs_reset
        let beforeDataCount = socket.sentTexts.count
        #expect(transport.send(["type": "client.probe", "protocolVersion": orbisProtocolVersion]))
        try await waitUntil { socket.sentTexts.count > beforeDataCount }
        let sentDataFrame = try #require(socket.sentTexts.suffix(from: beforeDataCount).compactMap {
            try? JSONDecoder().decode(V2Frame.self, from: Data($0.utf8))
        }.last { $0.envelope.hdr.k == "data" })
        let ctHash = HandshakeReset.ciphertextHash(sentDataFrame.envelope.ct)
        let ch = try #require(sentDataFrame.envelope.hdr.ch)
        let seq = sentDataFrame.envelope.hdr.n
        let reactiveMac = Base64URL.encode(E2ECrypto.hmac(pskRoot, parts: "hs-reset-reactive-v1|", hostId, "|", deviceId, "|", ch, "|", String(seq), "|", ctHash))
        try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: [
            "type": "hs_reset", "mode": "reactive", "ch": ch, "n": Int(seq), "ctHash": ctHash, "macH": reactiveMac,
        ])
        _ = try await completeHostHandshake(hs1Index: 2, generation: 3)
        #expect(sockets.count == 1 && socket.closeCalls == 0 && states.last == .secured)

        // Replaying session #2's reactive hs_reset on session #3 must be rejected by session #3's fresh ring
        try socket.pushEnvelope(kind: "hs", hostId: hostId, deviceId: deviceId, body: [
            "type": "hs_reset", "mode": "reactive", "ch": ch, "n": Int(seq), "ctHash": ctHash, "macH": reactiveMac,
        ])
        try await Task.sleep(nanoseconds: 40_000_000)
        #expect(try extractHandshakes().filter { $0.1["type"] as? String == "hs1" }.count == 3)
    }
}
