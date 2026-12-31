package com.orbising.orbis

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class RemoteDesktopTest {

    // Golden traces run the same reducers as socket callbacks, not a second model of the protocol.
    @Test
    fun crossPlatformP2pStateMachine() {
        val file = generateSequence(File("").absoluteFile) { it.parentFile }
            .map { File(it, "shared/p2p-state-machine-vectors.json") }.first { it.isFile }
        val root = Json.parseToJsonElement(file.readText()).jsonObject
        fun JsonObject.rows(key: String) = getValue(key).jsonArray.map { it.jsonObject }
        fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.content
        fun JsonObject.number(key: String) = get(key)?.jsonPrimitive?.intOrNull
        for (v in root.rows("ipClassification")) {
            assertEquals(v.number("rank"), remoteDesktopCandidatePriorityRank(v.text("address")))
        }
        for (v in root.rows("stunClassification")) {
            val samples = v.rows("samples")
            val result = classifyMobileStunSamples(
                samples.map { it.text("address") to it.number("port")!! }, samples.map { it.text("serverKey") },
            )
            assertEquals(v.text("name"), v.text("natKind") to v.number("portDelta"), result)
        }
        for (trace in root.rows("candidateGenerationAndOpener")) {
            val ip = trace.text("ip")
            var state: RemoteDesktopUdpOffer? = null
            for (step in trace.rows("steps")) {
                val incoming = RemoteDesktopUdpOffer("key", "token", step.getValue("ports").jsonArray.map {
                    RemoteDesktopUdpCandidate(ip, it.jsonPrimitive.int, "ipv4")
                }, natKind = trace.text("natKind"), candidateGeneration = step.number("gen"))
                val next = reconcileUdpOffer(state, incoming)
                assertEquals(step["drop"]?.jsonPrimitive?.boolean ?: false, next == null)
                state = next ?: requireNotNull(state)
                assertEquals(step.number("generation"), state.candidateGeneration ?: 0)
                assertEquals(step.text("signature"), birthdayOpenerSignature(ip, state.candidates))
                assertEquals(state.candidates.distinct(), state.candidates)
            }
        }
        for (v in root.rows("pathNomination")) {
            fun rank(key: String, index: Int) = v[key]?.jsonArray?.get(index)?.jsonPrimitive?.int ?: 0
            val result = decidePathNomination(
                PathEvent.valueOf(v.text("event").uppercase()), v.number("ageMs")?.toLong(),
                rank("next", 0), rank("next", 1), rank("current", 0), rank("current", 1),
                v["seq"]?.jsonPrimitive?.long ?: 0L, v["highest"]?.jsonPrimitive?.long ?: 0L,
                v["sameTuple"]?.jsonPrimitive?.boolean ?: false,
            )
            assertEquals(v.getValue("accept").jsonPrimitive.boolean, result.first)
            assertEquals(v["expectedHighest"]?.jsonPrimitive?.long ?: 0L, result.second)
        }
    }

    // A v0.1.37 Host rejects unknown keys and nonzero reserved bytes. Exercise both real socket paths.
    @Test
    fun v2NominationIsOptInOnTheWire() {
        for (v2 in listOf(false, true)) {
            val ready = buildJsonObject {
                put("hostFeatures", buildJsonArray {
                    add("device.features"); add(HOST_FEATURE_SESSION_P2P)
                    if (v2) add(HOST_FEATURE_P2P_V2)
                })
            }
            val announced = HOST_FEATURE_P2P_V2 in deviceAgentFeatures(ready)
            assertEquals(v2, announced)
            val sid = "orbis-desktop:compatibility"
            val generation = 1.takeIf { announced }
            for (msg in listOf(buildHostDesktopStartPayload(sid, udpCandidateGeneration = generation),
                buildHostDesktopConfigurePayload(sid, udpCandidateGeneration = generation))) {
                assertEquals(v2, "udpCandidateGeneration" in msg)
                assertEquals(v2, "udpSupportsExplicitNomination" in msg)
                assertEquals(msg, msg.forRelayP2pVersion(true))
                for (ready in listOf(null, false)) {
                    val replay = msg.forRelayP2pVersion(ready)
                    assertFalse("udpCandidateGeneration" in replay || "udpSupportsExplicitNomination" in replay)
                }
            }
            val key = Crypto.randomBytes(32)
            val token = "orbis-compatibility-udp"
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val client = RemoteDesktopUdpClient(scope = scope, onUdpActive = {}, onMediaFrame = {},
                hostAllowsV2 = v2, steadyKeepaliveTicks = 20)
            try {
                DatagramSocket(0, InetAddress.getByName("127.0.0.1")).use { host ->
                    host.soTimeout = 2_000
                    client.applyOffer(RemoteDesktopUdpOffer(Crypto.toBase64Url(key), token,
                        listOf(RemoteDesktopUdpCandidate("127.0.0.1", host.localPort, "ipv4")),
                        candidateGeneration = generation, supportsExplicitNomination = announced))
                    fun probe() = DatagramPacket(ByteArray(1500), 1500).also { host.receive(it) }
                    val check = probe()
                    assertEquals(0, check.data[5].toInt())
                    val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, key, token.toByteArray() + ByteArray(4), nominate = true)
                    assertEquals(0, pong[5].toInt())
                    host.send(DatagramPacket(pong, pong.size, check.socketAddress))
                    val selected = probe()
                    assertEquals(if (v2) ORBU_PROBE_FLAG_NOMINATE else 0, selected.data[5].toInt())
                    assertEquals(check.length, selected.length)
                    if (v2) {
                        // A silent downlink triggers a fresh nomination before the 20-tick keepalive.
                        host.soTimeout = 1_000
                        assertEquals(ORBU_PROBE_FLAG_NOMINATE, probe().data[5].toInt())
                        // A new generation probes the replacement even while the selected peer is fresh.
                        DatagramSocket(0, InetAddress.getByName("127.0.0.1")).use { replacement ->
                            replacement.soTimeout = 800
                            client.applyOffer(RemoteDesktopUdpOffer(Crypto.toBase64Url(key), token,
                                listOf(RemoteDesktopUdpCandidate("127.0.0.1", replacement.localPort, "ipv4")),
                                candidateGeneration = 2, supportsExplicitNomination = true))
                            val newCheck = DatagramPacket(ByteArray(1500), 1500).also { replacement.receive(it) }
                            assertEquals(0, newCheck.data[5].toInt())
                            assertTrue(client.isMediaActive())
                        }
                        client.hostAllowsV2 = false
                        host.send(DatagramPacket(pong, pong.size, check.socketAddress))
                        assertEquals(0, probe().data[5].toInt())
                    }
                    assertEquals(1, client.candidateGeneration)
                }
            } finally {
                client.close()
                scope.cancel()
            }
        }
    }

    @Test
    fun e2eeFallbackRoutesFrameAckAwayFromStillResponsiveUdpControl() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val acks = java.util.concurrent.LinkedBlockingQueue<JsonObject>()
        val controller = RemoteDesktopController(
            scope = scope, hostId = "fallback", isReady = { true }, isTransportVerified = { true },
            ioDispatcher = Dispatchers.Unconfined, callbackDispatcher = Dispatchers.Unconfined,
            sendControl = { msg ->
                if (msg["type"]?.jsonPrimitive?.content == "host.desktop.frame.ack") acks.add(msg)
                true
            },
        )
        try {
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId!!
            val key = Crypto.randomBytes(32)
            val token = "media-fallback-test-token"
            DatagramSocket(0, InetAddress.getByName("127.0.0.1")).use { host ->
                host.soTimeout = 2000
                fun state(mode: String) = Json.parseToJsonElement("""{
                    "type":"host.desktop.state","platform":"darwin","activeSessionId":"$sid","transportMode":"$mode",
                    "policy":{"enabled":true,"allowInput":true},"permissions":{},"displays":[],
                    "udpOffer":{"sessionKey":"${Crypto.toBase64Url(key)}","token":"$token","supportsDirectControl":true,
                        "candidates":[{"address":"127.0.0.1","family":"ipv4","port":${host.localPort}}]}
                }""").jsonObject
                controller.consumeControlMessage(state("udp_p2p"))
                val check = DatagramPacket(ByteArray(1500), 1500).also { host.receive(it) }
                val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, key, token.toByteArray() + ByteArray(4))
                host.send(DatagramPacket(pong, pong.size, check.socketAddress))
                host.receive(DatagramPacket(ByteArray(1500), 1500))
                assertTrue(controller.uiState.value.udpMediaActive)
                controller.consumeControlMessage(state("e2ee"))
                assertFalse(controller.uiState.value.udpMediaActive)
                val jpeg = RemoteDesktopMediaFrame("jpeg", true, 64, 64, 100, 12, 123, byteArrayOf(1))
                controller.consumeBinaryFrame(ArtifactChunkFrame("host:desktop", sid, 12, encodeRemoteDesktopMediaFrame(jpeg)))
                val ack = acks.poll(1, TimeUnit.SECONDS)
                assertEquals(12, ack?.get("lastSeq")?.jsonPrimitive?.int)
            }
        } finally {
            controller.stopSession(sendStop = false)
            scope.cancel()
        }
    }

    // A retained desktop lease is not permission to send new keys to a rolled-back strict Host.
    @Test
    fun rehandshakeToReleasedHostResumesWithoutV2Fields() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val sent = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        val started = CountDownLatch(1)
        val controller = RemoteDesktopController(
            scope = scope, hostId = "rollback", isReady = { true }, isTransportVerified = { true },
            ioDispatcher = Dispatchers.Unconfined, callbackDispatcher = Dispatchers.Unconfined,
            sendControl = { msg ->
                sent.add(msg)
                if (msg["type"]?.jsonPrimitive?.content == "host.desktop.start") started.countDown()
                true
            },
        )
        try {
            controller.hostSupportsP2pV2 = true
            controller.onScreenStarted()
            controller.onConnectionReady()
            assertTrue(started.await(2, TimeUnit.SECONDS))
            val start = sent.first { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertEquals(1, start["udpCandidateGeneration"]?.jsonPrimitive?.int)
            val sid = start.getValue("sessionId").jsonPrimitive.content
            val key = Crypto.toBase64Url(Crypto.randomBytes(32))
            controller.consumeControlMessage(Json.parseToJsonElement("""{
                "type":"host.desktop.state","platform":"darwin","activeSessionId":"$sid",
                "policy":{"enabled":true,"allowInput":true},"permissions":{},"displays":[],
                "udpOffer":{"sessionKey":"$key","token":"rollback-test-token","candidates":[],
                    "candidateGeneration":1,"supportsExplicitNomination":true}
            }""").jsonObject)
            controller.onTransportRehandshaking()
            assertNull(controller.hostSupportsP2pV2)
            controller.hostSupportsP2pV2 = false
            sent.clear()
            controller.onConnectionReady() // v0.1.37 ready, no host.p2p.v2
            val resume = sent.single { it["requestKeyframe"]?.jsonPrimitive?.boolean == true }
            assertEquals(sid, resume["sessionId"]?.jsonPrimitive?.content)
            assertFalse("udpCandidateGeneration" in resume)
            assertFalse("udpSupportsExplicitNomination" in resume)
        } finally {
            controller.stopSession(sendStop = false)
            scope.cancel()
        }
    }

    @Test
    fun negotiatesRemoteDesktopFeatureAndPreservesLegacyHostCompatibility() {
        val legacyHost = Json.parseToJsonElement(
            """{"type":"device.ready","protocolVersion":19,"hostFeatures":["device.features","host.resources.v1"],"deviceFeatures":["host.resources.v1"],"dshDesktop":null}"""
        ).jsonObject
        assertFalse(readyAdmitsRemoteDesktop(legacyHost))
        assertFalse(HOST_FEATURE_REMOTE_DESKTOP in deviceAgentFeatures(legacyHost))
        assertTrue(requestedAgentFeatures(legacyHost).isEmpty())

        val unnegotiatedHost = Json.parseToJsonElement(
            """{"type":"device.ready","protocolVersion":19,"hostFeatures":["device.features","host.resources.v1","host.desktop.v1"],"deviceFeatures":["host.resources.v1"],"dshDesktop":null}"""
        ).jsonObject
        assertFalse(readyAdmitsRemoteDesktop(unnegotiatedHost))
        assertTrue(HOST_FEATURE_REMOTE_DESKTOP in deviceAgentFeatures(unnegotiatedHost))
        assertTrue(HOST_FEATURE_REMOTE_DESKTOP in requestedAgentFeatures(unnegotiatedHost))

        val negotiatedHost = Json.parseToJsonElement(
            """{"type":"device.ready","protocolVersion":19,"hostFeatures":["device.features","host.resources.v1","host.desktop.v1"],"deviceFeatures":["host.resources.v1","host.desktop.v1"],"dshDesktop":null}"""
        ).jsonObject
        assertTrue(readyAdmitsRemoteDesktop(negotiatedHost))
        assertTrue(requestedAgentFeatures(negotiatedHost).isEmpty())
    }

    @Test
    fun encodesAndDecodesOrbdMediaFramesAndRoutesArtifactChunks() {
        val annexBKeyframe = byteArrayOf(
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1F, // SPS (type 7)
            0x00, 0x00, 0x00, 0x01, 0x68, 0xCE.toByte(), 0x3C, 0x80.toByte(), // PPS (type 8)
            0x00, 0x00, 0x01, 0x65, 0x88.toByte(), 0x84.toByte(), // IDR (type 5, 3-byte start code)
        )
        val avcCfg = extractAvcCodecConfig(annexBKeyframe)
        assertNotNull(avcCfg)
        assertArrayEquals(byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1F), avcCfg!!.first)
        assertArrayEquals(byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x68, 0xCE.toByte(), 0x3C, 0x80.toByte()), avcCfg.second)

        val h264Key = RemoteDesktopMediaFrame(
            codec = "h264",
            keyframe = true,
            width = 2880,
            height = 1800,
            scalePercent = 200,
            seq = 0x8000_002AL, // Tests unsigned uint32 > Int.MAX_VALUE
            timestampMs = 0xFFFF_0123L,
            data = annexBKeyframe,
        )
        val encodedKey = encodeRemoteDesktopMediaFrame(h264Key)
        assertEquals(REMOTE_DESKTOP_MEDIA_HEADER_BYTES + annexBKeyframe.size, encodedKey.size)

        for (protocolVer in listOf(18, 19)) {
            val sessionId = "orbis-desktop:550e8400-e29b-41d4-a716-446655440000"
            val chunkBytes = encodeArtifactChunkFrame(
                runtimeId = REMOTE_DESKTOP_BINARY_RUNTIME_ID,
                transferId = sessionId,
                offset = 42L,
                data = encodedKey,
                protocolVersion = protocolVer,
            )
            val unwrapped = decodeArtifactChunkFrame(chunkBytes)
            assertTrue(isRemoteDesktopTransferId(unwrapped.transferId))
            assertFalse(isRemoteDesktopTransferId("download-transfer-123"))
            assertEquals(REMOTE_DESKTOP_BINARY_RUNTIME_ID, unwrapped.runtimeId)

            val decoded = decodeRemoteDesktopMediaFrame(unwrapped.data)
            assertEquals(h264Key, decoded)
        }

        // H.264 delta P-frame & JPEG fallback frame
        val delta = encodeRemoteDesktopMediaFrame(
            RemoteDesktopMediaFrame(
                codec = "h264",
                keyframe = false,
                width = 1920,
                height = 1080,
                scalePercent = 100,
                seq = 7L,
                timestampMs = 999L,
                data = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x41, 0x9A.toByte()),
            ),
        )
        val decodedDelta = decodeRemoteDesktopMediaFrame(delta)
        assertEquals("h264", decodedDelta.codec)
        assertFalse(decodedDelta.keyframe)
        assertEquals(7L, decodedDelta.seq)

        val jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xD9.toByte())
        val jpegEncoded = encodeRemoteDesktopMediaFrame(
            RemoteDesktopMediaFrame(
                codec = "jpeg",
                keyframe = true,
                width = 1280,
                height = 720,
                scalePercent = 125,
                seq = 1L,
                timestampMs = 120L,
                data = jpegBytes,
            ),
        )
        val decodedJpeg = decodeRemoteDesktopMediaFrame(jpegEncoded)
        assertEquals("jpeg", decodedJpeg.codec)
        assertTrue(decodedJpeg.keyframe)
        assertEquals(125, decodedJpeg.scalePercent)
        assertArrayEquals(jpegBytes, decodedJpeg.data)

        // Rejection cases: wrong magic, bad codec, truncated header, zero width, oversized frame
        val badMagic = encodedKey.copyOf().also { it[3] = 'X'.code.toByte() }
        assertThrowsIllegalArg { decodeRemoteDesktopMediaFrame(badMagic) }

        val badCodec = encodedKey.copyOf().also { it[4] = 9 }
        assertThrowsIllegalArg { decodeRemoteDesktopMediaFrame(badCodec) }

        assertThrowsIllegalArg { decodeRemoteDesktopMediaFrame(ByteArray(REMOTE_DESKTOP_MEDIA_HEADER_BYTES)) }
        assertThrowsIllegalArg { decodeRemoteDesktopMediaFrame(ByteArray(REMOTE_DESKTOP_MAX_FRAME_BYTES + 1)) }

        val zeroWidth = encodedKey.copyOf().also { it[6] = 0; it[7] = 0 }
        assertThrowsIllegalArg { decodeRemoteDesktopMediaFrame(zeroWidth) }
    }

    @Test
    fun normalizesDirectTouchZoomPanTrackpadStickyModifiersAndUnicodeText() {
        // 16:9 remote display inside a 1000 x 1000 square viewport -> letterboxed (1000 x 562.5, top = 218.75)
        val vw = 1000f
        val vh = 1000f
        val fit = computeFittedDesktopRect(vw, vh, 1920, 1080)
        assertEquals(1000f, fit.width, 0.01f)
        assertEquals(562.5f, fit.height, 0.01f)
        assertEquals(0f, fit.left, 0.01f)
        assertEquals(218.75f, fit.top, 0.01f)

        // Exact bijection under 2.5x zoom and pan offset
        val scale = clampDesktopZoom(2.5f)
        val (panX, panY) = clampDesktopPan(180f, -95f, vw, vh, fit, scale)
        for ((nx, ny) in listOf(0f to 0f, 500f to 500f, 275.5f to 812.25f, 1000f to 1000f)) {
            val (sx, sy) = mapNormalizedToViewportPoint(nx, ny, vw, vh, fit, scale, panX, panY)
            val (invX, invY) = mapViewportPointToNormalized(sx, sy, vw, vh, fit, scale, panX, panY)
            assertEquals(nx, invX, 0.05f)
            assertEquals(ny, invY, 0.05f)
        }

        // Clamping outside letterbox bars / viewport bounds
        val (clampedMinX, clampedMinY) = mapViewportPointToNormalized(-5000f, -5000f, vw, vh, fit, 1f, 0f, 0f)
        assertEquals(0f, clampedMinX, 0.001f)
        assertEquals(0f, clampedMinY, 0.001f)
        val (clampedMaxX, clampedMaxY) = mapViewportPointToNormalized(9000f, 9000f, vw, vh, fit, 1f, 0f, 0f)
        assertEquals(1000f, clampedMaxX, 0.001f)
        assertEquals(1000f, clampedMaxY, 0.001f)
        assertEquals(5.0f, clampDesktopZoom(9.2f), 0.001f)
        assertEquals(1.0f, clampDesktopZoom(0.3f), 0.001f)

        // Trackpad movement & edge clamping
        val move1 = stepTrackpadCursor(
            currentNormX = 500f,
            currentNormY = 500f,
            dragDxPx = 100f,
            dragDyPx = -56.25f,
            fitRect = fit,
            scale = 1f,
            displayLogicalWidth = 1920,
            displayLogicalHeight = 1080,
            gain = 1.0f,
        )
        assertEquals(600f, move1.normX, 0.05f)
        assertEquals(400f, move1.normY, 0.05f)
        assertEquals(192.0, move1.deltaX, 0.2)
        assertEquals(-108.0, move1.deltaY, 0.2)

        val clampedEdge = stepTrackpadCursor(980f, 20f, 500f, -500f, fit, 1f, 1920, 1080)
        assertEquals(1000f, clampedEdge.normX, 0.001f)
        assertEquals(0f, clampedEdge.normY, 0.001f)

        // Sticky modifier key assembly & Unicode text payload
        val keyEvent = assembleKeyPressEvent(
            key = "p",
            stickyModifiers = setOf(RemoteDesktopModifier.Ctrl, RemoteDesktopModifier.Shift),
            extraModifiers = listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Ctrl),
        )
        assertEquals(listOf("ctrl", "shift", "meta"), keyEvent.modifiers)

        val textChunks = chunkUnicodeTextEvents("你好 Orbis 远程桌面 🚀", maxCharsPerEvent = 4096)
        assertEquals(1, textChunks.size)
        val inputPayload = buildHostDesktopInputPayload(
            sessionId = "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
            events = listOf(keyEvent, textChunks.single()),
        )
        assertEquals("host.desktop.input", inputPayload["type"]?.jsonPrimitive?.content)
        assertEquals(PROTOCOL_VERSION, inputPayload["protocolVersion"]?.jsonPrimitive?.int)
        val evArray = inputPayload["events"]!!.jsonArray
        assertEquals(2, evArray.size)
        assertEquals("key", evArray[0].jsonObject["kind"]?.jsonPrimitive?.content)
        assertEquals("text", evArray[1].jsonObject["kind"]?.jsonPrimitive?.content)
        assertEquals("你好 Orbis 远程桌面 🚀", evArray[1].jsonObject["text"]?.jsonPrimitive?.content)
    }

    @Test
    fun encryptsAuthenticatesAndReassemblesOrbuUdpMediaFramesWithBoundedMemory() {
        val key = Crypto.randomBytes(32)
        val wrongKey = Crypto.randomBytes(32)
        val tokenBytes = "orbis_udp_token_12345678".toByteArray(Charsets.UTF_8)

        // Handshake probe & tamper rejection
        val probe = encodeOrbuControlPacket(ORBU_KIND_PROBE, key, tokenBytes)
        val decodedProbe = decodeOrbuPacket(key, probe) as? OrbuDecodedPacket.Control
        assertNotNull(decodedProbe)
        assertEquals(ORBU_KIND_PROBE, decodedProbe!!.kind)
        assertArrayEquals(tokenBytes, decodedProbe.plaintext)

        // Wrong key rejected
        assertNull(decodeOrbuPacket(wrongKey, probe))
        // Tampered AAD byte rejected
        val tamperedHeader = probe.copyOf().also { it[5] = 0x7F }
        assertNull(decodeOrbuPacket(key, tamperedHeader))
        // Tampered ciphertext rejected
        val tamperedCipher = probe.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 0x01).toByte() }
        assertNull(decodeOrbuPacket(key, tamperedCipher))

        // Multi-chunk ORBD frame encryption + out-of-order reassembly
        val largeData = ByteArray(3500) { idx -> ((idx * 31 + 7) and 0xFF).toByte() }
        val mediaFrame = RemoteDesktopMediaFrame(
            codec = "h264",
            keyframe = true,
            width = 1920,
            height = 1080,
            scalePercent = 200,
            seq = 108L,
            timestampMs = 45_678L,
            data = largeData,
        )
        val orbdBytes = encodeRemoteDesktopMediaFrame(mediaFrame)
        val datagrams = encodeOrbuMediaPackets(key, frameSeq = 108L, orbdPayload = orbdBytes, maxChunkBytes = 1000)
        assertEquals(4, datagrams.size)

        val reassembler = OrbuFrameReassembler(maxActiveFrames = 8)
        // Deliver out of order: 2, 0, duplicate 2, 3, 1
        val chunks = datagrams.map { pkt -> decodeOrbuPacket(key, pkt) as OrbuDecodedPacket.MediaChunk }
        assertNull(reassembler.offer(chunks[2]))
        assertNull(reassembler.offer(chunks[0]))
        assertNull(reassembler.offer(chunks[2])) // duplicate ignored
        assertNull(reassembler.offer(chunks[3]))
        assertEquals(1, reassembler.activeFrameCount)
        val assembled = reassembler.offer(chunks[1])
        assertNotNull(assembled)
        assertEquals(0, reassembler.activeFrameCount)
        assertEquals(mediaFrame, decodeRemoteDesktopMediaFrame(assembled!!))
        // Late duplicate after completion is ignored
        assertNull(reassembler.offer(chunks[0]))

        // Bounded active buffer test: 10 incomplete frames -> capped strictly at 8, oldest evicted
        for (seq in 200L..209L) {
            val twoChunkPkts = encodeOrbuMediaPackets(key, frameSeq = seq, orbdPayload = ByteArray(1500) { 1 }, maxChunkBytes = 1000)
            val firstOnly = decodeOrbuPacket(key, twoChunkPkts[0]) as OrbuDecodedPacket.MediaChunk
            assertNull(reassembler.offer(firstOnly))
            assertTrue(reassembler.activeFrameCount <= 8)
        }
        assertEquals(8, reassembler.activeFrameCount)
    }

    @Test
    fun loopbackUdpClientCompletesProbeAndDeliversEncryptedMediaFrame() {
        val sessionKey = Crypto.randomBytes(32)
        val token = "udp_session_token_abcdef12"
        val hostSocket = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
        hostSocket.soTimeout = 3_000

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val activeLatch = CountDownLatch(1)
        val frameLatch = CountDownLatch(1)
        val receivedFrame = AtomicReference<RemoteDesktopMediaFrame?>(null)

        val expectedFrame = RemoteDesktopMediaFrame(
            codec = "jpeg",
            keyframe = true,
            width = 1440,
            height = 900,
            scalePercent = 200,
            seq = 5L,
            timestampMs = 777L,
            data = ByteArray(2400) { (it and 0xFF).toByte() },
        )

        val client = RemoteDesktopUdpClient(
            scope = scope,
            onUdpActive = { activeLatch.countDown() },
            onMediaFrame = { frame ->
                receivedFrame.set(frame)
                frameLatch.countDown()
            },
        )

        try {
            client.applyOffer(
                RemoteDesktopUdpOffer(
                    sessionKey = Crypto.toBase64Url(sessionKey),
                    token = token,
                    candidates = listOf(
                        RemoteDesktopUdpCandidate(
                            address = "127.0.0.1",
                            port = hostSocket.localPort,
                            family = "ipv4",
                        ),
                    ),
                    supportsDirectControl = true,
                ),
            )

            val probeBuf = ByteArray(512)
            val probePkt = DatagramPacket(probeBuf, probeBuf.size)
            hostSocket.receive(probePkt)
            val decodedProbe = decodeOrbuPacket(sessionKey, probePkt.data, probePkt.length) as? OrbuDecodedPacket.Control
            assertNotNull(decodedProbe)
            assertEquals(ORBU_KIND_PROBE, decodedProbe!!.kind)
            val tokenBytes = token.toByteArray(Charsets.UTF_8)
            assertEquals(tokenBytes.size + 4, decodedProbe.plaintext.size)
            assertEquals(token, decodedProbe.plaintext.copyOfRange(0, tokenBytes.size).toString(Charsets.UTF_8))

            // Reply with kind=2 pong + 3-chunk kind=3 ORBD frame
            val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, sessionKey, decodedProbe.plaintext)
            hostSocket.send(DatagramPacket(pong, pong.size, probePkt.socketAddress))

            val orbd = encodeRemoteDesktopMediaFrame(expectedFrame)
            for (mediaDgram in encodeOrbuMediaPackets(sessionKey, frameSeq = expectedFrame.seq, orbdPayload = orbd, maxChunkBytes = 900)) {
                hostSocket.send(DatagramPacket(mediaDgram, mediaDgram.size, probePkt.socketAddress))
            }

            assertTrue(activeLatch.await(3, TimeUnit.SECONDS))
            assertTrue(frameLatch.await(3, TimeUnit.SECONDS))
            assertEquals(expectedFrame, receivedFrame.get())

            // Verify direct UDP input packet (kind=6) + reliable ACK (kind=7) over active loopback socket
            assertTrue(client.canSendDirectControl())
            val inputPayload = buildHostDesktopInputPayload(
                sessionId = "orbis-desktop:udp-input-test",
                events = listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "click",
                        button = "left",
                        normX = 420.0,
                        normY = 640.0,
                    ),
                ),
            )
            assertTrue(client.sendDirectControl(inputPayload, requiresAck = true))
            var gotDirectCtrl: OrbuDecodedPacket.DirectControl? = null
            hostSocket.soTimeout = 1_500
            for (attempt in 1..4) {
                val ctrlBuf = ByteArray(1500)
                val ctrlPkt = DatagramPacket(ctrlBuf, ctrlBuf.size)
                hostSocket.receive(ctrlPkt)
                val dec = decodeOrbuPacket(sessionKey, ctrlPkt.data, ctrlPkt.length)
                if (dec is OrbuDecodedPacket.DirectControl) {
                    gotDirectCtrl = dec
                    val seqBytes = dec.plaintext.copyOfRange(0, tokenBytes.size + 4)
                    val ackPkt = encodeOrbuControlPacket(ORBU_KIND_CONTROL_ACK, sessionKey, seqBytes)
                    hostSocket.send(DatagramPacket(ackPkt, ackPkt.size, ctrlPkt.socketAddress))
                    break
                }
            }
            assertNotNull(gotDirectCtrl)
            assertEquals(ORBU_CONTROL_FLAG_REQUIRES_ACK, gotDirectCtrl!!.flags)
        } finally {
            client.close()
            hostSocket.close()
            scope.cancel()
        }
    }

    @Test
    fun controllerManagesViewOnlyDefaultPolicyGuardsMessagesAndOverlayRouting() {
        val sentMessages = ArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-mac",
            sendControl = { msg -> sentMessages.add(msg); true },
            isReady = { true },
        )

        try {
            // Starts in Control mode by default (Control-First Priority)
            assertTrue(controller.uiState.value.controlEnabled)
            assertFalse(controller.uiState.value.userRequestedViewOnly)

            // Consumes host.desktop.state where allowInput = false -> enforces View-Only while keeping userRequestedViewOnly = false
            val stateMsg = buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", 19)
                put("platform", "darwin")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", false) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "disp-1")
                        put("name", "Studio Display")
                        put("width", 2560)
                        put("height", 1440)
                        put("physicalWidth", 5120)
                        put("physicalHeight", 2880)
                        put("scaleFactor", 2.0)
                        put("originX", 0)
                        put("originY", 0)
                        put("isPrimary", true)
                    })
                })
                put("supportedCodecs", buildJsonArray { add("h264"); add("jpeg") })
            }
            assertTrue(controller.consumeControlMessage(stateMsg))
            assertEquals("disp-1", controller.uiState.value.activeDisplay?.id)
            assertFalse(controller.uiState.value.controlEnabled)
            assertFalse(controller.uiState.value.userRequestedViewOnly)
            assertFalse(controller.setControlEnabled(true))
            assertFalse(controller.uiState.value.controlEnabled)

            // Host grants allowInput = true -> automatically restores Control mode immediately without needing another manual toggle!
            val allowInputMsg = buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", 19)
                put("platform", "darwin")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", stateMsg["displays"]!!)
                put("supportedCodecs", stateMsg["supportedCodecs"]!!)
            }
            assertTrue(controller.consumeControlMessage(allowInputMsg))
            assertTrue(controller.uiState.value.controlEnabled)
            assertFalse(controller.uiState.value.userRequestedViewOnly)

            // Only deliberate user opt-in enters View-Only, and exiting the screen resets back to Control-first for next visit
            assertTrue(controller.setControlEnabled(false))
            assertFalse(controller.uiState.value.controlEnabled)
            assertTrue(controller.uiState.value.userRequestedViewOnly)
            assertTrue(controller.consumeControlMessage(allowInputMsg))
            assertFalse(controller.uiState.value.controlEnabled)
            controller.onScreenExited()
            assertTrue(controller.uiState.value.controlEnabled)
            assertFalse(controller.uiState.value.userRequestedViewOnly)

            // HomeOverlay.RemoteDesktop mounts over Settings AND over an open Chat session cleanly (returning back to Chat!)
            val layers = resolveHomeOverlayLayers(
                launchIntroActive = false,
                addingHost = false,
                hasOfflineHistory = false,
                presentChatOverlay = false,
                allDownloadsOpen = false,
                resourcesOpen = false,
                sessionsOverlayOpen = false,
                providersOverlayOpen = false,
                settingsOverlayOpen = true,
                remoteDesktopOpen = true,
            )
            assertEquals(HomeOverlayLayers(base = HomeOverlay.Settings, top = null, overlay = HomeOverlay.RemoteDesktop), layers)
            assertEquals(HomeOverlay.RemoteDesktop, layers.active)

            val overChatLayers = resolveHomeOverlayLayers(
                launchIntroActive = false,
                addingHost = false,
                hasOfflineHistory = false,
                presentChatOverlay = true,
                allDownloadsOpen = false,
                resourcesOpen = false,
                sessionsOverlayOpen = false,
                providersOverlayOpen = false,
                settingsOverlayOpen = false,
                remoteDesktopOpen = true,
            )
            assertEquals(HomeOverlayLayers(base = null, top = HomeOverlay.Chat, overlay = HomeOverlay.RemoteDesktop), overChatLayers)
            assertEquals(HomeOverlay.RemoteDesktop, overChatLayers.active)

            // Payload builders conform to protocol fields
            val ack = buildHostDesktopFrameAckPayload(
                sessionId = "orbis-desktop:550e8400-e29b-41d4-a716-446655440000",
                lastSeq = 99L,
                decodeMs = 3.456,
                requestKeyframe = true,
            )
            assertEquals("host.desktop.frame.ack", ack["type"]?.jsonPrimitive?.content)
            assertEquals(99L, ack["lastSeq"]?.jsonPrimitive?.long)
            assertEquals(3.46, ack["decodeMs"]!!.jsonPrimitive.double, 0.01)
            assertEquals(true, ack["requestKeyframe"]?.jsonPrimitive?.boolean)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun controllerFixesDoubleStartStaleErrorCursorFilterAndUdpFallback() {
        val sentMessages = ArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val callbackDispatches = ArrayList<String>()
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-mac",
            sendControl = { msg -> sentMessages.add(msg); true },
            isReady = { true },
            callbackDispatcher = Dispatchers.Unconfined,
        )

        try {
            // [P1 #4] Repeated onScreenStarted() while connecting/streaming is a no-op (single session start).
            controller.onScreenStarted()
            val firstSid = controller.uiState.value.sessionId
            assertNotNull(firstSid)
            assertTrue(controller.uiState.value.connecting)
            controller.onScreenStarted()
            assertEquals(firstSid, controller.uiState.value.sessionId)

            // [P1 #4] Error state set by host.desktop.state is cleared by a subsequent healthy host.desktop.state.
            val displays = buildJsonArray {
                add(buildJsonObject {
                    put("id", "disp-1")
                    put("name", "Studio Display")
                    put("width", 2560)
                    put("height", 1440)
                    put("physicalWidth", 5120)
                    put("physicalHeight", 2880)
                    put("scaleFactor", 2.0)
                    put("originX", 0)
                    put("originY", 0)
                    put("isPrimary", true)
                })
                add(buildJsonObject {
                    put("id", "disp-2")
                    put("name", "Side Display")
                    put("width", 1920)
                    put("height", 1080)
                    put("physicalWidth", 1920)
                    put("physicalHeight", 1080)
                    put("scaleFactor", 1.0)
                    put("originX", 2560)
                    put("originY", 0)
                    put("isPrimary", false)
                })
            }
            val errState = buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", 19)
                put("platform", "darwin")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", displays)
                put("supportedCodecs", buildJsonArray { add("h264"); add("jpeg") })
                put("activeSessionId", firstSid!!)
                put("transportMode", "udp_p2p")
                put("error", "temporary capture glitch")
            }
            assertTrue(controller.consumeControlMessage(errState))
            assertEquals("temporary capture glitch", controller.uiState.value.error)

            val healthyState = buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", 19)
                put("platform", "darwin")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", displays)
                put("supportedCodecs", buildJsonArray { add("h264"); add("jpeg") })
                put("activeSessionId", firstSid)
                put("transportMode", "e2ee")
            }
            assertTrue(controller.consumeControlMessage(healthyState))
            assertNull(controller.uiState.value.error)
            // [P2 #8] transportMode == "e2ee" without fresh udpOffer clears udpMediaActive / isUdpTransport.
            assertFalse(controller.uiState.value.udpMediaActive)
            assertFalse(controller.uiState.value.isUdpTransport)

            // [P1 #6] Multi-monitor cursor filter rejects other display's cursor.
            val disp1Cursor = RemoteDesktopCursorStateUi(displayId = "disp-1", normX = 500f, normY = 500f, visible = true)
            val disp2Cursor = RemoteDesktopCursorStateUi(displayId = "disp-2", normX = 200f, normY = 200f, visible = true)
            val blankCursor = RemoteDesktopCursorStateUi(displayId = "", normX = 100f, normY = 100f, visible = true)
            assertTrue(cursorMatchesActiveDisplay(disp1Cursor, "disp-1"))
            assertFalse(cursorMatchesActiveDisplay(disp2Cursor, "disp-1"))
            assertTrue(cursorMatchesActiveDisplay(blankCursor, "disp-1"))

            // [P1 #4] Clipboard result callback runs through callbackDispatcher.
            var readResult: String? = null
            controller.readRemoteClipboard { res ->
                callbackDispatches.add("read")
                readResult = res.getOrNull()
            }
            val clipReqId = sentMessages.last()["requestId"]!!.jsonPrimitive.content
            val clipResult = buildJsonObject {
                put("type", "host.desktop.clipboard.result")
                put("protocolVersion", 19)
                put("sessionId", firstSid)
                put("requestId", clipReqId)
                put("action", "read")
                put("ok", true)
                put("text", "hello desktop")
            }
            assertTrue(controller.consumeControlMessage(clipResult))
            assertEquals("hello desktop", readResult)
            assertEquals(listOf("read"), callbackDispatches)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun coalescesMouseMovesCancelsBeforeClickAndSuppressesRelayCursorEcho() {
        var fakeNowMs = 10_000L
        val sentInputs = ArrayList<JsonObject>()
        val sentClipboard = ArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-mcc",
            sendControl = { msg ->
                when (msg["type"]?.jsonPrimitive?.content) {
                    "host.desktop.input" -> sentInputs.add(msg)
                    "host.desktop.clipboard" -> sentClipboard.add(msg)
                }
                true
            },
            isReady = { true },
            callbackDispatcher = Dispatchers.Unconfined,
            clockMs = { fakeNowMs },
        )

        try {
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId!!
            val allowState = buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", 19)
                put("platform", "win32")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "disp-1")
                        put("name", "MCC")
                        put("width", 1920)
                        put("height", 1080)
                        put("physicalWidth", 1920)
                        put("physicalHeight", 1080)
                        put("scaleFactor", 1.0)
                        put("originX", 0)
                        put("originY", 0)
                        put("isPrimary", true)
                    })
                })
                put("supportedCodecs", buildJsonArray { add("h264") })
                put("activeSessionId", sid)
            }
            assertTrue(controller.consumeControlMessage(allowState))
            assertTrue(controller.setControlEnabled(true))

            // First move sends immediately at t=10_000ms
            controller.queueMouseMove("disp-1", normX = 520f, normY = 510f, deltaX = 20.0, deltaY = 10.0)
            assertEquals(1, sentInputs.size)
            assertEquals(520.0, sentInputs[0]["events"]!!.jsonArray[0].jsonObject["normX"]!!.jsonPrimitive.double, 0.01)

            // Two rapid sub-16ms moves coalesce into single slot without flooding network
            fakeNowMs = 10_005L
            controller.queueMouseMove("disp-1", normX = 540f, normY = 520f, deltaX = 20.0, deltaY = 10.0)
            fakeNowMs = 10_010L
            controller.queueMouseMove("disp-1", normX = 560f, normY = 530f, deltaX = 20.0, deltaY = 10.0)
            assertEquals(1, sentInputs.size)

            // Flush delivers combined delta (40, 20) and latest coordinates (560, 530)
            fakeNowMs = 10_018L
            controller.flushPendingMouseMove()
            assertEquals(2, sentInputs.size)
            val flushedEv = sentInputs[1]["events"]!!.jsonArray[0].jsonObject
            assertEquals(560.0, flushedEv["normX"]!!.jsonPrimitive.double, 0.01)
            assertEquals(40.0, flushedEv["deltaX"]!!.jsonPrimitive.double, 0.01)

            // Sub-16ms move followed immediately by click drops redundant pending move so click never snaps back
            fakeNowMs = 10_022L
            controller.queueMouseMove("disp-1", normX = 600f, normY = 610f, deltaX = 40.0, deltaY = 80.0)
            controller.sendInputEvents(
                listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "click",
                        button = "left",
                        displayId = "disp-1",
                        normX = 600.0,
                        normY = 610.0,
                    ),
                ),
            )
            controller.flushPendingMouseMove()
            assertEquals(3, sentInputs.size)
            assertEquals("click", sentInputs[2]["events"]!!.jsonArray[0].jsonObject["action"]!!.jsonPrimitive.content)

            // Stale host.desktop.cursor echo arriving 280ms later over Relay is suppressed (< 1500ms)
            fakeNowMs = 10_300L
            val staleEcho = buildJsonObject {
                put("type", "host.desktop.cursor")
                put("protocolVersion", 19)
                put("sessionId", sid)
                put("cursor", buildJsonObject {
                    put("displayId", "disp-1")
                    put("normX", 510.0)
                    put("normY", 500.0)
                    put("visible", true)
                    put("shape", "hand")
                })
            }
            assertTrue(controller.consumeControlMessage(staleEcho))
            assertFalse(controller.shouldAcceptRemoteCursorPosition())
            assertEquals(600f, controller.localCursorNormX, 0.01f)
            assertEquals(610f, controller.localCursorNormY, 0.01f)
            assertEquals("hand", controller.cursorState.value?.shape)

            // After > 1500ms idle, host cursor movement syncs cleanly
            fakeNowMs = 11_800L
            assertTrue(controller.shouldAcceptRemoteCursorPosition())
            assertTrue(controller.consumeControlMessage(staleEcho))
            assertEquals(510f, controller.localCursorNormX, 0.01f)
            assertEquals(500f, controller.localCursorNormY, 0.01f)

            // Drag lock latches left mouse down across multiple strokes and releases cleanly
            val beforeDragCount = sentInputs.size
            assertTrue(controller.toggleDragLock("disp-1"))
            assertTrue(controller.uiState.value.dragLocked)
            assertEquals("down", sentInputs[beforeDragCount]["events"]!!.jsonArray[0].jsonObject["action"]!!.jsonPrimitive.content)
            assertTrue(controller.toggleDragLock("disp-1"))
            assertFalse(controller.uiState.value.dragLocked)
            assertEquals("up", sentInputs[beforeDragCount + 1]["events"]!!.jsonArray[0].jsonObject["action"]!!.jsonPrimitive.content)

            // Direct keyboard input: Ctrl + c sends key press with modifier; Chinese/multiline text streams directly + Enter
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)
            val beforeKeyCount = sentInputs.size
            controller.handleDirectKeyboardText("C")
            val ctrlCEv = sentInputs[beforeKeyCount]["events"]!!.jsonArray[0].jsonObject
            assertEquals("key", ctrlCEv["kind"]!!.jsonPrimitive.content)
            assertEquals("c", ctrlCEv["key"]!!.jsonPrimitive.content)
            assertEquals("ctrl", ctrlCEv["modifiers"]!!.jsonArray[0].jsonPrimitive.content)
            assertTrue(controller.uiState.value.stickyModifiers.isEmpty())

            // Explicit Return ("\n") sends physical Enter, whereas multi-char payload carrying '\n'
            // (IME clipboard paste / trailing-newline snippet) delivers via Host Pasteboard + Cmd+V without Enter.
            controller.handleDirectKeyboardText("\n")
            assertEquals("key", sentInputs[beforeKeyCount + 1]["events"]!!.jsonArray[0].jsonObject["kind"]!!.jsonPrimitive.content)
            assertEquals("Enter", sentInputs[beforeKeyCount + 1]["events"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)

            val beforePasteInputCount = sentInputs.size
            val beforeClipCount = sentClipboard.size
            controller.handleDirectKeyboardText("你好\n世界\n")
            assertEquals(beforePasteInputCount, sentInputs.size)
            assertEquals(beforeClipCount + 1, sentClipboard.size)
            val clipWriteMsg = sentClipboard.last()
            assertEquals("write", clipWriteMsg["action"]!!.jsonPrimitive.content)
            assertEquals("你好\n世界\n", clipWriteMsg["text"]!!.jsonPrimitive.content)
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.clipboard.result")
                    put("protocolVersion", 19)
                    put("requestId", clipWriteMsg["requestId"]!!.jsonPrimitive.content)
                    put("sessionId", sid)
                    put("ok", true)
                },
            )
            assertEquals(beforePasteInputCount + 1, sentInputs.size)
            val pasteKeyEv = sentInputs.last()["events"]!!.jsonArray[0].jsonObject
            assertEquals("key", pasteKeyEv["kind"]!!.jsonPrimitive.content)
            assertEquals("v", pasteKeyEv["key"]!!.jsonPrimitive.content)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun zoomedViewportFollowsCursorAndDirectTouchEdgeDragWithoutBlackBarDrift() {
        val vw = 1000f
        val vh = 562.5f
        val fit = computeFittedDesktopRect(vw, vh, 1920, 1080)
        assertEquals(1000f, fit.width, 0.01f)
        assertEquals(562.5f, fit.height, 0.01f)
        val scale = 2.5f
        val margin = 50f

        // 1. Central safe zone: moving cursor around center does NOT shake camera pan
        val steady = followDesktopPanToCursor(
            normX = 560f,
            normY = 460f,
            panX = 0f,
            panY = 0f,
            viewportWidth = vw,
            viewportHeight = vh,
            fitRect = fit,
            scale = scale,
            edgeMarginPx = margin,
        )
        assertEquals(0f, steady.first, 0.01f)
        assertEquals(0f, steady.second, 0.01f)

        // 2. Moving cursor past right/bottom visible border pans camera smoothly so cursor stays visible at margin
        val pushedRightBottom = followDesktopPanToCursor(
            normX = 820f,
            normY = 820f,
            panX = 0f,
            panY = 0f,
            viewportWidth = vw,
            viewportHeight = vh,
            fitRect = fit,
            scale = scale,
            edgeMarginPx = margin,
        )
        assertTrue("Expected negative panX when cursor pushes right", pushedRightBottom.first < -100f)
        assertTrue("Expected negative panY when cursor pushes down", pushedRightBottom.second < -50f)
        val (visX, visY) = mapNormalizedToViewportPoint(820f, 820f, vw, vh, fit, scale, pushedRightBottom.first, pushedRightBottom.second)
        assertEquals(vw - margin, visX, 0.5f)
        assertEquals(vh - margin, visY, 0.5f)

        // 3. Physical corner (1000, 1000) stops pan cleanly at monitor boundary so cursor reaches true corner (vw, vh)
        val atBottomRightCorner = followDesktopPanToCursor(
            normX = 1000f,
            normY = 1000f,
            panX = pushedRightBottom.first,
            panY = pushedRightBottom.second,
            viewportWidth = vw,
            viewportHeight = vh,
            fitRect = fit,
            scale = scale,
            edgeMarginPx = margin,
        )
        val (cornerX, cornerY) = mapNormalizedToViewportPoint(1000f, 1000f, vw, vh, fit, scale, atBottomRightCorner.first, atBottomRightCorner.second)
        assertEquals(vw, cornerX, 0.5f)
        assertEquals(vh, cornerY, 0.5f)

        // 4. Portrait letterboxed viewport at 2.0x zoom (height*2 = 1125 > 1000): stops at overflowMaxY = 62.5 without pulling black bars
        val portraitFit = computeFittedDesktopRect(1000f, 1000f, 1920, 1080)
        val topEdgePan = followDesktopPanToCursor(
            normX = 0f,
            normY = 0f,
            panX = 0f,
            panY = 0f,
            viewportWidth = 1000f,
            viewportHeight = 1000f,
            fitRect = portraitFit,
            scale = 2.0f,
            edgeMarginPx = 60f,
        )
        assertEquals(500f, topEdgePan.first, 0.5f)
        assertEquals(62.5f, topEdgePan.second, 0.5f)
        val (tlX, tlY) = mapNormalizedToViewportPoint(0f, 0f, 1000f, 1000f, portraitFit, 2.0f, topEdgePan.first, topEdgePan.second)
        assertEquals(0f, tlX, 0.5f)
        assertEquals(0f, tlY, 0.5f)

        // 5. DirectTouch edge drag auto-pans toward right edge when holding near x = vw - 8
        val edgeStep = stepDirectTouchEdgeAutoPan(
            touchX = vw - 8f,
            touchY = vh * 0.5f,
            panX = 0f,
            panY = 0f,
            viewportWidth = vw,
            viewportHeight = vh,
            fitRect = fit,
            scale = scale,
            edgeZonePx = 42f,
            maxStepPx = 12f,
        )
        assertTrue(edgeStep.moved)
        assertTrue(edgeStep.panX < 0f)
        assertTrue(edgeStep.normX > 650f)
    }

    @Test
    fun supportsLockedModifiersMultiKeyChordsPcKeyboardAndPlatformShortcuts() {
        val sentInputs = ArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-win",
            sendControl = { msg ->
                if (msg["type"]?.jsonPrimitive?.content == "host.desktop.input") {
                    sentInputs.add(msg)
                }
                true
            },
            isReady = { true },
        )

        try {
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", 19)
                    put("platform", "win32")
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("displays", buildJsonArray {
                        add(buildJsonObject {
                            put("id", "disp-1")
                            put("name", "MCC Display")
                            put("width", 2560)
                            put("height", 1600)
                            put("physicalWidth", 2560)
                            put("physicalHeight", 1600)
                            put("scaleFactor", 1.5)
                            put("originX", 0)
                            put("originY", 0)
                            put("isPrimary", true)
                        })
                    })
                },
            )
            controller.startOrResumeSession()
            assertTrue(controller.setControlEnabled(true))

            // Lock Ctrl + arm one-shot Shift -> press 'p' -> sends Ctrl+Shift+P, clears Shift, keeps Ctrl locked!
            controller.toggleLockModifier(RemoteDesktopModifier.Ctrl)
            controller.toggleStickyModifier(RemoteDesktopModifier.Shift)
            assertEquals("Ctrl• + Shift", formatActiveModifiersBadge(controller.uiState.value.stickyModifiers, controller.uiState.value.lockedModifiers, isMacHost = false))

            controller.sendKeyPress("p")
            val chord1 = sentInputs.last()["events"]!!.jsonArray[0].jsonObject
            assertEquals("p", chord1["key"]!!.jsonPrimitive.content)
            assertEquals(setOf("ctrl", "shift"), chord1["modifiers"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet())
            assertEquals(setOf(RemoteDesktopModifier.Ctrl), controller.uiState.value.stickyModifiers)
            assertEquals(setOf(RemoteDesktopModifier.Ctrl), controller.uiState.value.lockedModifiers)

            // Next key 's' still carries locked Ctrl -> Ctrl+S
            controller.sendKeyPress("s")
            val chord2 = sentInputs.last()["events"]!!.jsonArray[0].jsonObject
            assertEquals("s", chord2["key"]!!.jsonPrimitive.content)
            assertEquals(listOf("ctrl"), chord2["modifiers"]!!.jsonArray.map { it.jsonPrimitive.content })

            // Single tap on locked Ctrl unlocks and disarms it
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)
            assertTrue(controller.uiState.value.stickyModifiers.isEmpty())
            assertTrue(controller.uiState.value.lockedModifiers.isEmpty())

            // Verify Windows vs macOS shortcut catalogs and PC keyboard rows
            val winShortcuts = remoteDesktopShortcuts(isMacHost = false)
            val macShortcuts = remoteDesktopShortcuts(isMacHost = true)
            val winTaskMgr = winShortcuts.first { it.id == "task_manager" }
            assertEquals("Escape", winTaskMgr.key)
            assertEquals(listOf(RemoteDesktopModifier.Ctrl, RemoteDesktopModifier.Shift), winTaskMgr.modifiers)
            controller.sendShortcut(winTaskMgr)
            val taskMgrEv = sentInputs.last()["events"]!!.jsonArray[0].jsonObject
            assertEquals("Escape", taskMgrEv["key"]!!.jsonPrimitive.content)
            assertEquals(setOf("ctrl", "shift"), taskMgrEv["modifiers"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet())

            val macForceQuit = macShortcuts.first { it.id == "force_quit" }
            assertEquals("Escape", macForceQuit.key)
            assertEquals(listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Alt), macForceQuit.modifiers)
            // Terminal SIGINT on Mac must still use real Ctrl+C
            val macSigint = macShortcuts.first { it.id == "terminal_sigint" }
            assertEquals(listOf(RemoteDesktopModifier.Ctrl), macSigint.modifiers)
            assertEquals(8, winShortcuts.size)
            assertEquals(8, macShortcuts.size)

            val pcFn = remoteDesktopPcFunctionStripKeys(isMacHost = false)
            val macFn = remoteDesktopPcFunctionStripKeys(isMacHost = true)
            assertEquals(
                listOf("esc", "tab", "del", "arr_left", "arr_down", "arr_up", "arr_right"),
                pcFn.take(7).map { it.id },
            )
            assertEquals("Del", macFn.first { it.id == "del" }.label)
            assertTrue(pcFn.any { it.id == "f12" })
            assertTrue(pcFn.any { it.id == "del" && it.repeatable })

            val abcRows = remoteDesktopPcMainRows(isMacHost = false, symbolLayer = false)
            val symRows = remoteDesktopPcMainRows(isMacHost = true, symbolLayer = true)
            assertEquals(5, abcRows.size)
            assertEquals(5, symRows.size)
            for (row in abcRows + symRows) {
                val sumWeight = row.sumOf { it.weight.toDouble() }
                assertEquals(10.0, sumWeight, 0.001)
                for (spec in row) {
                    assertFalse(spec.label.any { ch -> ch.code in 0x4E00..0x9FFF })
                }
            }
            assertEquals("bksp", abcRows[3].last().id)
            assertEquals("enter", abcRows[4].last().id)
            assertEquals("", abcRows[4].first { it.id == "space" }.label)
            assertEquals("#+=", abcRows[4].first().label)
            assertEquals("ABC", symRows[4].first().label)

            val expectedSymbols = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~".map { it.toString() }.toSet()
            val actualSymbols = buildSet {
                abcRows[0].mapNotNullTo(this) { it.shiftLabel }
                for (r in listOf(symRows[1], symRows[2], symRows[3])) {
                    r.filter { it.role == RemoteDesktopPcKeyRole.Character && it.label.isNotEmpty() }
                        .mapTo(this) { it.label }
                }
            }
            assertEquals(expectedSymbols, actualSymbols)

            // Armed Ctrl + spacebar from phone IME sends Ctrl+Space key press instead of raw space text
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)
            controller.handleDirectKeyboardText(" ")
            val spaceEv = sentInputs.last()["events"]!!.jsonArray[0].jsonObject
            assertEquals("key", spaceEv["kind"]!!.jsonPrimitive.content)
            assertEquals("Space", spaceEv["key"]!!.jsonPrimitive.content)
            assertEquals(listOf("ctrl"), spaceEv["modifiers"]!!.jsonArray.map { it.jsonPrimitive.content })
            assertTrue(controller.uiState.value.stickyModifiers.isEmpty())

            // Verify US-ANSI shiftLabel mapping on symbol layer punctuation keys
            assertEquals("_", symRows[1].first { it.label == "-" }.shiftLabel)
            assertEquals("{", symRows[1].first { it.label == "[" }.shiftLabel)
            assertEquals(":", symRows[2].first { it.label == ";" }.shiftLabel)
            assertEquals("?", symRows[2].first { it.label == "/" }.shiftLabel)
            assertEquals("<", symRows[3].first { it.label == "," }.shiftLabel)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun filtersFakeIpTunCandidatesAndCoalesces60FpsAcksWithoutDelayingFirstAckOrPli() {
        val rawCandidates = listOf(
            RemoteDesktopUdpCandidate(address = "198.18.0.1", port = 54321, family = "ipv4"),
            RemoteDesktopUdpCandidate(address = "198.19.12.34", port = 54321, family = "ipv4"),
            RemoteDesktopUdpCandidate(address = "169.254.9.1", port = 54321, family = "ipv4"),
            RemoteDesktopUdpCandidate(address = "2001:db8::1", port = 54321, family = "ipv6"),
            RemoteDesktopUdpCandidate(address = "2001:2::1", port = 54321, family = "ipv6"),
            RemoteDesktopUdpCandidate(address = "2409:8900::1", port = 54321, family = "ipv6"),
            RemoteDesktopUdpCandidate(address = "100.90.24.47", port = 54321, family = "ipv4"),
            RemoteDesktopUdpCandidate(address = "192.168.1.103", port = 54321, family = "ipv4"),
        )
        val ranked = rankRemoteDesktopUdpCandidates(rawCandidates, allowLoopback = false)
        assertEquals(
            listOf("192.168.1.103", "2409:8900::1", "100.90.24.47"),
            ranked.map { it.address },
        )

        var clockMs = 1_000L
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val emitted = ArrayList<Triple<Long, Double, Boolean>>()
        val coalescer = RemoteDesktopAckCoalescer(
            scope = scope,
            nowMs = { clockMs },
            onEmitAck = { _, seq, decodeMs, reqKf ->
                emitted.add(Triple(seq, decodeMs, reqKf))
            },
        )
        try {
            val sid = "orbis-desktop:ack-coalesce-1"
            // Frame 1 of session emits IMMEDIATELY (0ms delay)
            coalescer.onFrameDecoded(sid, seq = 1L, decodeMs = 2.5, requestKeyframe = false)
            assertEquals(1, emitted.size)
            assertEquals(Triple(1L, 2.5, false), emitted.last())

            // Frames 2..4 inside 50ms window hold until 4th frame after last ACK (seq 5) and preserve peak decodeMs!
            clockMs += 10L
            coalescer.onFrameDecoded(sid, seq = 2L, decodeMs = 3.0, requestKeyframe = false)
            clockMs += 10L
            coalescer.onFrameDecoded(sid, seq = 3L, decodeMs = 14.2, requestKeyframe = false) // peak!
            clockMs += 10L
            coalescer.onFrameDecoded(sid, seq = 4L, decodeMs = 2.8, requestKeyframe = false)
            assertEquals(1, emitted.size)

            clockMs += 10L
            coalescer.onFrameDecoded(sid, seq = 5L, decodeMs = 3.1, requestKeyframe = false)
            assertEquals(2, emitted.size)
            assertEquals(5L, emitted.last().first)
            assertEquals(14.2, emitted.last().second, 0.01)
            assertFalse(emitted.last().third)

            // Trailing flush acknowledges remaining frame when screen goes static
            clockMs += 16L
            coalescer.onFrameDecoded(sid, seq = 6L, decodeMs = 1.9, requestKeyframe = false)
            assertEquals(2, emitted.size)
            coalescer.flushPending()
            assertEquals(3, emitted.size)
            assertEquals(6L, emitted.last().first)

            // PLI (requestKeyframe = true) fires immediately, and burst duplicate PLIs inside 180ms are suppressed
            clockMs += 10L
            coalescer.onFrameDecoded(sid, seq = 8L, decodeMs = 0.0, requestKeyframe = true)
            assertEquals(4, emitted.size)
            assertEquals(Triple(8L, 0.0, true), emitted.last())

            clockMs += 20L
            coalescer.onFrameDecoded(sid, seq = 9L, decodeMs = 0.0, requestKeyframe = true)
            assertEquals(4, emitted.size)

            clockMs += REMOTE_DESKTOP_PLI_MIN_INTERVAL_MS
            coalescer.onFrameDecoded(sid, seq = 10L, decodeMs = 0.0, requestKeyframe = true)
            assertEquals(5, emitted.size)
            assertEquals(Triple(10L, 0.0, true), emitted.last())
        } finally {
            coalescer.reset()
            scope.cancel()
        }
    }

    @Test
    fun `stats tracker measures fps, idle decay, rtt smoothing, and formats telemetry label`() {
        var now = 1_000L
        val tracker = RemoteDesktopStatsTracker(nowMs = { now })

        // First frame initializes window
        assertEquals(null, tracker.recordFrame())
        // Early estimate after >= 400ms and >= 2 frames
        now = 1_500L
        assertEquals(4, tracker.recordFrame())

        // Roll across 1s window with steady ~60fps ticks
        now = 2_000L
        tracker.reset()
        assertEquals(null, tracker.recordFrame(2_000L))
        var latest: Int? = null
        for (i in 1..60) {
            tracker.recordFrame(2_000L + i * 16L)?.let { latest = it }
        }
        assertNotNull(latest)
        // Complete a >=1000ms window
        val flushed = tracker.recordFrame(3_000L)
        assertNotNull(flushed)
        assertTrue((flushed ?: 0) in 58..64)

        // Idle decay drops FPS to 0 after 2s without frames
        assertEquals(null, tracker.sampleIdleFps(4_500L))
        assertEquals(0, tracker.sampleIdleFps(5_100L))

        // RTT smoothing and clamping
        assertEquals(12, tracker.recordRttMs(12))
        assertEquals(14, tracker.recordRttMs(20)) // (12*3 + 20 + 2)/4 = 14
        assertEquals(90, tracker.recordRttMs(90)) // jump > 30 snaps directly
        assertEquals(9_999, tracker.recordRttMs(50_000))
        assertEquals(0, tracker.recordRttMs(-10))

        // Formatting
        assertEquals("2560×1600 · 60 fps · 12 ms", formatRemoteDesktopTelemetryLabel(2560, 1600, 60, 12))
        assertEquals("1920×1080 · 30 fps", formatRemoteDesktopTelemetryLabel(1920, 1080, 30, null))
        assertEquals("1440×900", formatRemoteDesktopTelemetryLabel(1440, 900, null, null))
        assertEquals(null, formatRemoteDesktopTelemetryLabel(0, 0, null, null))
        assertEquals(
            "中继 · 1600×1000 · 30/30 fps · 24 ms",
            formatRemoteDesktopTelemetryLabel(1600, 1000, 30, 24, targetFps = 30, routeLabel = "中继"),
        )
        assertEquals(
            "直连 · 2560×1600 · 60/60 fps · 8 ms",
            formatRemoteDesktopTelemetryLabel(2560, 1600, 60, 8, targetFps = 60, routeLabel = "直连"),
        )
        assertEquals(
            "中继 · 1600×1000 · --/30 fps",
            formatRemoteDesktopTelemetryLabel(1600, 1000, null, null, targetFps = 30, routeLabel = "中继"),
        )

        // ORBA 16-byte audio framing, IMA ADPCM decoding, and ORBU_KIND_AUDIO AES-256-GCM datagram
        val adpcmBytes = ByteArray(8 + 640)
        java.nio.ByteBuffer.wrap(adpcmBytes).order(java.nio.ByteOrder.LITTLE_ENDIAN).apply {
            putShort(0, 1200.toShort())
            put(2, 12.toByte())
            putShort(4, (-900).toShort())
            put(6, 10.toByte())
        }
        for (i in 0 until 640) {
            adpcmBytes[8 + i] = ((i * 13) and 0xFF).toByte()
        }
        val audioPacket = RemoteDesktopAudioPacket(
            codec = "adpcm_ima",
            channels = 2,
            sampleRate = 32_000,
            sampleFrames = 640,
            seq = 42,
            timestampMs = 12_345L,
            data = adpcmBytes,
        )
        val rawOrba = encodeRemoteDesktopAudioPacket(audioPacket)
        assertTrue(isRemoteDesktopAudioPacket(rawOrba))
        val decodedAudio = decodeRemoteDesktopAudioPacket(rawOrba)
        assertEquals(audioPacket, decodedAudio)
        val pcm16 = decodeAudioPacketPcm16(decodedAudio)
        assertEquals(640 * 2, pcm16.size)

        val sessionKey = ByteArray(32) { 0x37.toByte() }
        val udpAudioDatagram = encodeOrbuAudioPacket(sessionKey, rawOrba)
        val openedUdp = decodeOrbuPacket(sessionKey, udpAudioDatagram)
        assertTrue(openedUdp is OrbuDecodedPacket.Audio)
        assertTrue((openedUdp as OrbuDecodedPacket.Audio).orbaPayload.contentEquals(rawOrba))

        // ORBU kind=5 selective chunk NACK round-trip & live loopback retransmit recovery
        val tokenStr = "nack_session_token_987654"
        val tokenBytes = tokenStr.toByteArray(Charsets.UTF_8)
        val refs = listOf(OrbuChunkRef(frameSeq = 401L, chunkIdx = 1), OrbuChunkRef(frameSeq = 401L, chunkIdx = 3))
        val nackPkt = encodeOrbuNackPacket(sessionKey, tokenBytes, refs)
        assertEquals(refs, decodeOrbuNackPacket(sessionKey, tokenBytes, nackPkt))
        assertNull(decodeOrbuNackPacket(sessionKey, "wrong_token".toByteArray(Charsets.UTF_8), nackPkt))

        val hostSocket = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
        hostSocket.soTimeout = 3_000
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val recoveredFrame = AtomicReference<RemoteDesktopMediaFrame?>(null)
        val recoveredLatch = CountDownLatch(1)
        val client = RemoteDesktopUdpClient(
            scope = scope,
            onUdpActive = {},
            onMediaFrame = { f ->
                recoveredFrame.set(f)
                recoveredLatch.countDown()
            },
        )
        try {
            client.applyOffer(
                RemoteDesktopUdpOffer(
                    sessionKey = Crypto.toBase64Url(sessionKey),
                    token = tokenStr,
                    candidates = listOf(RemoteDesktopUdpCandidate("127.0.0.1", hostSocket.localPort, "ipv4")),
                ),
            )
            val rxBuf = ByteArray(1500)
            val rxPkt = DatagramPacket(rxBuf, rxBuf.size)
            hostSocket.receive(rxPkt) // initial probe
            val clientAddr = rxPkt.socketAddress

            val frame401 = RemoteDesktopMediaFrame(
                codec = "jpeg",
                keyframe = true,
                width = 1600,
                height = 1000,
                scalePercent = 150,
                seq = 401L,
                timestampMs = 888L,
                data = ByteArray(3100) { ((it * 17) and 0xFF).toByte() },
            )
            val dgrams = encodeOrbuMediaPackets(sessionKey, frameSeq = 401L, orbdPayload = encodeRemoteDesktopMediaFrame(frame401), maxChunkBytes = 900)
            assertEquals(4, dgrams.size)
            // Send chunks 0, 2, 3 (deliberately drop chunk 1!)
            for (idx in listOf(0, 2, 3)) {
                hostSocket.send(DatagramPacket(dgrams[idx], dgrams[idx].size, clientAddr))
            }

            // Wait for client's automatic ORBU kind=5 NACK requesting chunk 1
            var nackedRefs: List<OrbuChunkRef>? = null
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (System.nanoTime() < deadline && nackedRefs == null) {
                rxPkt.length = rxBuf.size
                hostSocket.receive(rxPkt)
                nackedRefs = decodeOrbuNackPacket(sessionKey, tokenBytes, rxPkt.data, rxPkt.length)
            }
            assertEquals(listOf(OrbuChunkRef(frameSeq = 401L, chunkIdx = 1)), nackedRefs)

            // Retransmit ONLY chunk 1 -> client reassembles and delivers frame 401 without IDR!
            hostSocket.send(DatagramPacket(dgrams[1], dgrams[1].size, clientAddr))
            assertTrue(recoveredLatch.await(3, TimeUnit.SECONDS))
            assertEquals(frame401, recoveredFrame.get())
        } finally {
            client.close()
            hostSocket.close()
            scope.cancel()
        }
    }

    @Test
    fun campusSymmetricNatPortPredictionPrflxAndStunClassification() {
        assertEquals("cone" to null, classifyMobileStunSamples(listOf("202.112.10.5" to 42000, "202.112.10.5" to 42000)))
        assertEquals("easy_sym" to 2, classifyMobileStunSamples(listOf("114.247.50.8" to 31000, "114.247.50.8" to 31002)))
        assertEquals("hard_sym" to null, classifyMobileStunSamples(listOf("202.112.10.11" to 31000, "202.112.10.12" to 31000)))

        val v6Ranked = rankRemoteDesktopUdpCandidates(
            listOf(
                RemoteDesktopUdpCandidate("fd12:3456:789a::1", 50000, "ipv6"),
                RemoteDesktopUdpCandidate("2001:0:4136:e378::1", 50000, "ipv6"),
                RemoteDesktopUdpCandidate("2001:da8:201:1208::88", 50000, "ipv6"),
                RemoteDesktopUdpCandidate("fd7a:115c:a1e0::42", 50000, "ipv6"),
            ),
            allowLoopback = false,
        )
        assertEquals(listOf("2001:da8:201:1208::88", "fd7a:115c:a1e0::42"), v6Ranked.map { it.address })

        // Simulate Easy-Symmetric NAT (+2 delta): Host's actual NAT pinhole is advertisedPort + 4 (k=2)
        val shiftedHostSocket = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
        shiftedHostSocket.soTimeout = 3_000
        val advertisedPort = shiftedHostSocket.localPort - 4
        val sessionKey = Crypto.randomBytes(32)
        val token = "campus_android_sym_token_2026"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val activeLatch = CountDownLatch(1)
        val frameLatch = CountDownLatch(1)
        val delivered = AtomicReference<RemoteDesktopMediaFrame?>(null)
        val client = RemoteDesktopUdpClient(
            scope = scope,
            onUdpActive = { activeLatch.countDown() },
            onMediaFrame = {
                delivered.set(it)
                frameLatch.countDown()
            },
        )
        try {
            client.applyOffer(
                RemoteDesktopUdpOffer(
                    sessionKey = Crypto.toBase64Url(sessionKey),
                    token = token,
                    candidates = listOf(RemoteDesktopUdpCandidate("127.0.0.1", advertisedPort, "ipv4")),
                    natKind = "easy_sym",
                    portDelta = 2,
                ),
            )
            val rxBuf = ByteArray(1024)
            val rxPkt = DatagramPacket(rxBuf, rxBuf.size)
            shiftedHostSocket.receive(rxPkt) // Receives predicted probe at advertisedPort + 4!
            val probe = decodeOrbuPacket(sessionKey, rxPkt.data, rxPkt.length) as? OrbuDecodedPacket.Control
            assertNotNull(probe)
            val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, sessionKey, probe!!.plaintext)
            shiftedHostSocket.send(DatagramPacket(pong, pong.size, rxPkt.socketAddress))

            val expected = RemoteDesktopMediaFrame(
                codec = "jpeg",
                keyframe = true,
                width = 1600,
                height = 1000,
                scalePercent = 150,
                seq = 91L,
                timestampMs = 555L,
                data = ByteArray(1600) { (it and 0xFF).toByte() },
            )
            for (dgram in encodeOrbuMediaPackets(sessionKey, frameSeq = 91L, orbdPayload = encodeRemoteDesktopMediaFrame(expected), maxChunkBytes = 900)) {
                shiftedHostSocket.send(DatagramPacket(dgram, dgram.size, rxPkt.socketAddress))
            }
            assertTrue(activeLatch.await(3, TimeUnit.SECONDS))
            assertTrue(frameLatch.await(3, TimeUnit.SECONDS))
            assertEquals(expected, delivered.get())
        } finally {
            client.close()
            shiftedHostSocket.close()
            scope.cancel()
        }
    }

    @Test
    fun asymmetricBirthdayCollisionHardSymNioSelectorOpenerAndPbaSchedule() {
        // 1. Verify PBA 256-block spiral + 4500 exclusion + empirical 96 x 2368 birthday collision rate (>= 90%)
        val schedule = buildMobileBirthdayScanPorts(
            basePorts = listOf(40_970),
            excludedPorts = setOf(40_970, 40_971),
            maxProbes = 2_368,
            seed = 0x2468ace1,
        )
        assertEquals(2_368, schedule.size)
        assertTrue(4_500 !in schedule.toList())
        assertTrue(40_970 !in schedule.toList())
        assertTrue(40_971 !in schedule.toList())
        val pbaPrefix = schedule.take(254).toSet()
        assertEquals(254, pbaPrefix.size)
        assertTrue(pbaPrefix.all { it in 40_960..41_215 })
        assertEquals(2_368, schedule.toSet().size)
        val sortedSchedule = schedule.sorted()
        var maxLatticeGap = maxOf(sortedSchedule.first() - 1024, 65_535 - sortedSchedule.last())
        for (i in 1 until sortedSchedule.size) {
            maxLatticeGap = maxOf(maxLatticeGap, sortedSchedule[i] - sortedSchedule[i - 1])
        }
        assertTrue("Expected two-phase lattice max gap <= 34 across 1024..65535, got $maxLatticeGap", maxLatticeGap <= 34)

        // Regression guard for Android libcore Inet6AddressImpl.anyLocalAddress() ("::"):
        // DatagramChannel(INET).bind(InetSocketAddress("::", 0)) throws UnsupportedAddressTypeException,
        // whereas explicit Inet4Address(0.0.0.0, 0) binds cleanly on both Android ART and desktop JVM!
        java.nio.channels.DatagramChannel.open(java.net.StandardProtocolFamily.INET).use { ch ->
            var rejectedIpv6Wildcard = false
            try {
                ch.bind(java.net.InetSocketAddress(InetAddress.getByName("::"), 0))
            } catch (_: java.nio.channels.UnsupportedAddressTypeException) {
                rejectedIpv6Wildcard = true
            }
            assertTrue(rejectedIpv6Wildcard)
            ch.bind(java.net.InetSocketAddress(InetAddress.getByAddress(byteArrayOf(0, 0, 0, 0)), 0))
            assertTrue((ch.localAddress as java.net.InetSocketAddress).port > 0)
        }

        var hits = 0
        for (trial in 0 until 200) {
            val symPorts = HashSet<Int>(128)
            var rng = 0x13579bdf xor (trial * 977)
            while (symPorts.size < 96) {
                rng = rng xor (rng shl 13)
                rng = rng xor (rng ushr 17)
                rng = rng xor (rng shl 5)
                val p = 1024 + (((rng.toLong() and 0xffff_ffffL) % 64_512L).toInt())
                if (p != 4_500) symPorts.add(p)
            }
            val scan = buildMobileBirthdayScanPorts(
                basePorts = listOf(35_000),
                excludedPorts = setOf(35_000),
                maxProbes = 2_368,
                seed = -0x61c88647 xor (trial * 31),
            )
            if (scan.any { it in symPorts }) hits += 1
        }
        assertTrue("Expected >= 180/200 birthday collisions, got $hits", hits >= 180)

        // 2. Live JVM NIO Selector + non-blocking DatagramChannel end-to-end test:
        //    Dual-port STUN responder on 127.0.0.1:34780/34781 classifies Android client as `hard_sym`,
        //    client opens 24 non-blocking auxiliary DatagramChannels toward Campus Cone Host (`natKind = "cone"`),
        //    Campus Host drops the first 9 ports (APDF) and replies on the 10th auxiliary port with ORBU PONG +
        //    multi-chunk MediaFrame + KCP packet, verifying promotion & immediate bidirectional send!
        val stunSockA = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
        val stunSockB = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
        val campusConeHost = DatagramSocket(0, InetAddress.getByName("127.0.0.1")).apply {
            soTimeout = 3_000
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        fun encodeXorStunResponse(txBytes: ByteArray, ipOctets: IntArray, mappedPort: Int): ByteArray {
            val out = ByteArray(32)
            out[0] = 0x01
            out[1] = 0x01
            out[2] = 0x00
            out[3] = 0x0c
            val cookie = intArrayOf(0x21, 0x12, 0xa4, 0x42)
            for (i in 0..3) out[4 + i] = cookie[i].toByte()
            System.arraycopy(txBytes, 0, out, 8, 12)
            out[20] = 0x00
            out[21] = 0x20
            out[22] = 0x00
            out[23] = 0x08
            out[24] = 0x00
            out[25] = 0x01
            val xPort = mappedPort xor 0x2112
            out[26] = ((xPort ushr 8) and 0xff).toByte()
            out[27] = (xPort and 0xff).toByte()
            for (i in 0..3) out[28 + i] = (ipOctets[i] xor cookie[i]).toByte()
            return out
        }

        try {
            for ((s, mappedPort) in listOf(stunSockA to 19_200, stunSockB to 52_811)) {
                scope.launch {
                    val b = ByteArray(256)
                    val p = DatagramPacket(b, b.size)
                    while (!s.isClosed) {
                        try {
                            p.length = b.size
                            s.receive(p)
                            if (p.length >= 20 && b[0] == 0.toByte() && b[1] == 1.toByte()) {
                                val tx = b.copyOfRange(8, 20)
                                val resp = encodeXorStunResponse(tx, intArrayOf(223, 104, 64, 18), mappedPort)
                                s.send(DatagramPacket(resp, resp.size, p.socketAddress))
                            }
                        } catch (_: Exception) {
                            break
                        }
                    }
                }
            }

            val sessionKey = Crypto.randomBytes(32)
            val token = "android_bday_5g_token_202612"
            val activeLatch = CountDownLatch(1)
            val frameLatch = CountDownLatch(1)
            val kcpLatch = CountDownLatch(1)
            val deliveredFrame = AtomicReference<RemoteDesktopMediaFrame?>(null)
            val physicalBindSockets = java.util.concurrent.CopyOnWriteArrayList<DatagramSocket>()
            val client = RemoteDesktopUdpClient(
                scope = scope,
                onUdpActive = { activeLatch.countDown() },
                onMediaFrame = {
                    deliveredFrame.set(it)
                    frameLatch.countDown()
                },
                onKcpPacket = { kcpLatch.countDown() },
                enableStunDiscovery = true,
                bindPhysicalSocket = { sock ->
                    // Guard against NIO DatagramSocketAdaptor (`sock.channel != null`, `impl == null`) which breaks
                    // Android `Network.bindSocket(DatagramSocket)` when Clash/Sing-box VPN TUN is active on 5G!
                    assertNull(sock.channel)
                    physicalBindSockets.add(sock)
                    true
                },
                allowPrivateBirthdayTargetsForTesting = true,
                stunTargetsOverrideForTesting = listOf(
                    "127.0.0.1" to stunSockA.localPort,
                    "127.0.0.1" to stunSockB.localPort,
                ),
                birthdayAuxSocketCount = 20,
                birthdayOpenerDelayMs = 10L,
            )
            try {
                val (_, natKind, _) = kotlinx.coroutines.runBlocking {
                    client.awaitInitialCandidates(300L)
                }
                assertEquals("hard_sym", natKind)

                client.applyOffer(
                    RemoteDesktopUdpOffer(
                        sessionKey = Crypto.toBase64Url(sessionKey),
                        token = token,
                        candidates = listOf(
                            RemoteDesktopUdpCandidate("127.0.0.1", campusConeHost.localPort, "ipv4"),
                        ),
                        natKind = "cone",
                    ),
                )

                val observedClientEndpoints = LinkedHashSet<java.net.SocketAddress>()
                val rxBuf = ByteArray(1024)
                val rxPkt = DatagramPacket(rxBuf, rxBuf.size)
                val collectDeadline = System.currentTimeMillis() + 2_000L
                while (observedClientEndpoints.size < 12 && System.currentTimeMillis() < collectDeadline) {
                    rxPkt.length = rxBuf.size
                    campusConeHost.receive(rxPkt)
                    val dec = decodeOrbuPacket(sessionKey, rxPkt.data, rxPkt.length)
                    // The primary socket also probes this address. Count only actual auxiliary ports,
                    // otherwise the 12th packet can arrive before auxiliary socket #12 even binds.
                    if (dec is OrbuDecodedPacket.Control && physicalBindSockets.any {
                            it is java.net.MulticastSocket && it.localPort == rxPkt.port
                        }) {
                        observedClientEndpoints.add(rxPkt.socketAddress)
                    }
                }
                assertTrue(
                    "Expected >= 12 distinct auxiliary UDP ports from hard_sym opener, got ${observedClientEndpoints.size}",
                    observedClientEndpoints.size >= 12,
                )
                val auxMulticastBound = physicalBindSockets.count { it is java.net.MulticastSocket }
                assertTrue(
                    "Expected >= 12 auxiliary MulticastSockets bound to physical 5G network (bypassing VPN), got $auxMulticastBound",
                    auxMulticastBound >= 12,
                )

                val winningAuxEndpoint: java.net.SocketAddress = observedClientEndpoints.toList()[10]

                // Simulate mid-handshake trickle `host.p2p.candidates` (adding a LAN/UPnP candidate while keeping
                // the outermost Campus Cone `srflx`): MUST NOT tear down already-opened auxiliary channels!
                client.applyOffer(
                    RemoteDesktopUdpOffer(
                        sessionKey = Crypto.toBase64Url(sessionKey),
                        token = token,
                        candidates = listOf(
                            RemoteDesktopUdpCandidate("192.168.1.103", campusConeHost.localPort, "ipv4"),
                            RemoteDesktopUdpCandidate("127.0.0.1", campusConeHost.localPort, "ipv4"),
                        ),
                        natKind = "cone",
                    ),
                )

                val pong = encodeOrbuControlPacket(
                    ORBU_KIND_PONG,
                    sessionKey,
                    token.toByteArray(Charsets.UTF_8) + byteArrayOf(0, 0, 0, 0),
                )
                campusConeHost.send(DatagramPacket(pong, pong.size, winningAuxEndpoint))

                assertTrue(activeLatch.await(3, TimeUnit.SECONDS))

                assertTrue(client.sendKcpDatagram(ByteArray(32) { 0x42 }))
                val expectedMedia = RemoteDesktopMediaFrame(
                    codec = "jpeg",
                    keyframe = true,
                    width = 1280,
                    height = 720,
                    scalePercent = 100,
                    seq = 105L,
                    timestampMs = 777L,
                    data = ByteArray(1400) { (it and 0xFF).toByte() },
                )
                for (dgram in encodeOrbuMediaPackets(
                    sessionKey,
                    frameSeq = 105L,
                    orbdPayload = encodeRemoteDesktopMediaFrame(expectedMedia),
                    maxChunkBytes = 900,
                )) {
                    campusConeHost.send(DatagramPacket(dgram, dgram.size, winningAuxEndpoint))
                }
                val inKcp = encodeOrbuKcpPacket(sessionKey, ByteArray(28) { 0x11 })
                campusConeHost.send(DatagramPacket(inKcp, inKcp.size, winningAuxEndpoint))

                assertTrue(frameLatch.await(3, TimeUnit.SECONDS))
                assertTrue(kcpLatch.await(3, TimeUnit.SECONDS))
                assertEquals(expectedMedia, deliveredFrame.get())

                // 3. Single-STUN-sample 5G fallback (`natKind == "unknown"` with 1 public `srflx` sample):
                //    Android client still opens auxiliary NIO DatagramChannels against a verified `cone` Host!
                val campusConeHost2 = DatagramSocket(0, InetAddress.getByName("127.0.0.1")).apply {
                    soTimeout = 3_000
                }
                val singleClient = RemoteDesktopUdpClient(
                    scope = scope,
                    onUdpActive = {},
                    onMediaFrame = {},
                    enableStunDiscovery = true,
                    allowPrivateBirthdayTargetsForTesting = true,
                    stunTargetsOverrideForTesting = listOf("127.0.0.1" to stunSockA.localPort),
                    birthdayAuxSocketCount = 12,
                    birthdayOpenerDelayMs = 10L,
                )
                try {
                    val (_, singleNatKind, _) = kotlinx.coroutines.runBlocking {
                        singleClient.awaitInitialCandidates(120L)
                    }
                    assertEquals("unknown", singleNatKind)
                    singleClient.applyOffer(
                        RemoteDesktopUdpOffer(
                            sessionKey = Crypto.toBase64Url(sessionKey),
                            token = token,
                            candidates = listOf(
                                RemoteDesktopUdpCandidate("127.0.0.1", campusConeHost2.localPort, "ipv4"),
                            ),
                            natKind = "cone",
                        ),
                    )
                    val singleSeenEndpoints = LinkedHashSet<java.net.SocketAddress>()
                    val singleDeadline = System.currentTimeMillis() + 2_000L
                    while (singleSeenEndpoints.size < 6 && System.currentTimeMillis() < singleDeadline) {
                        rxPkt.length = rxBuf.size
                        campusConeHost2.receive(rxPkt)
                        singleSeenEndpoints.add(rxPkt.socketAddress)
                    }
                    assertTrue(
                        "Expected >= 6 distinct auxiliary ports on single-STUN-sample unknown 5G fallback, got ${singleSeenEndpoints.size}",
                        singleSeenEndpoints.size >= 6,
                    )
                } finally {
                    singleClient.close()
                    campusConeHost2.close()
                }
            } finally {
                client.close()
            }
        } finally {
            stunSockA.close()
            stunSockB.close()
            campusConeHost.close()
            scope.cancel()
        }
    }

    @Test
    fun enablesControlDuringStartupCandidateGatherPreservesAcrossLifecycleAndHealsDesyncedState() {
        val sentMessages = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-win",
            sendControl = { msg ->
                sentMessages.add(msg)
                true
            },
            isReady = { true },
        )

        try {
            // Simulate Android screen entry: ON_START fires onScreenStarted() and defaults straight to controlEnabled = true
            // with zero UI-side setControlEnabled() call needed!
            controller.onScreenStarted()
            assertTrue(controller.uiState.value.controlEnabled)
            val sid = controller.uiState.value.sessionId!!

            // Wait for host.desktop.start to dispatch after candidate gather
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
            while (
                System.nanoTime() < deadline &&
                sentMessages.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            ) {
                Thread.sleep(15L)
            }

            // No premature host.desktop.configure was sent before host.desktop.start, and host.desktop.start itself carries controlEnabled = true!
            val startIdx = sentMessages.indexOfFirst { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertTrue("Expected host.desktop.start to be sent", startIdx >= 0)
            val preStartConfigure = sentMessages.subList(0, startIdx).any {
                it["type"]?.jsonPrimitive?.content == "host.desktop.configure" && it["controlEnabled"] != null
            }
            assertFalse("Must not emit premature control configure before start", preStartConfigure)
            assertEquals(true, sentMessages[startIdx]["controlEnabled"]?.jsonPrimitive?.boolean)

            // If Host reports controlEnabled = false while policy.allowInput = true, client self-heals once via configure(controlEnabled = true)
            val desyncedState = buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", 19)
                put("platform", "win32")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "1")
                        put("name", "Win Display")
                        put("width", 1920)
                        put("height", 1080)
                        put("physicalWidth", 1920)
                        put("physicalHeight", 1080)
                        put("scaleFactor", 1.0)
                        put("originX", 0)
                        put("originY", 0)
                        put("isPrimary", true)
                    })
                })
                put("activeSessionId", sid)
                put("controlEnabled", false)
            }
            val beforeHealCount = sentMessages.size
            assertTrue(controller.consumeControlMessage(desyncedState))
            val healCfg = sentMessages.subList(beforeHealCount, sentMessages.size).firstOrNull {
                it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                    it["controlEnabled"]?.jsonPrimitive?.boolean == true
            }
            assertNotNull("Expected self-healing host.desktop.configure(controlEnabled = true)", healCfg)

            // Background/lock -> foreground resume bumps surfaceEpoch so Android TextureView rebinds a fresh BufferQueue/Surface,
            // and preserves controlEnabled = true across lifecycle, connection reset, and host.desktop.ended!
            val epochBeforeStop = controller.uiState.value.surfaceEpoch
            controller.onScreenStopped()
            assertTrue(controller.uiState.value.controlEnabled)
            controller.onConnectionReset()
            assertTrue(controller.uiState.value.controlEnabled)
            controller.onScreenStarted()
            val sid2 = controller.uiState.value.sessionId!!
            assertTrue("Expected surfaceEpoch to advance on background -> foreground resume", controller.uiState.value.surfaceEpoch > epochBeforeStop)
            assertTrue(controller.uiState.value.controlEnabled)
            assertTrue(
                controller.consumeControlMessage(
                    buildJsonObject {
                        put("type", "host.desktop.ended")
                        put("sessionId", sid2)
                        put("reason", "replaced")
                    },
                ),
            )
            assertTrue(controller.uiState.value.controlEnabled)

            // Large 150-chunk 2.5K IDR keyframe losing 14 chunks across a router burst + newer 1-chunk P-frame arriving
            // must STILL emit NACKs across batches and reassemble 100% cleanly!
            val idrReassembler = OrbuFrameReassembler(maxActiveFrames = 16)
            val bigIdr = ByteArray(150 * 1000) { ((it * 31) and 0xFF).toByte() }
            val droppedIdxs = (10 until 24).toSet() // 14 dropped chunks in early part of 150-chunk IDR!
            for (idx in 0 until 150) {
                if (idx in droppedIdxs) continue
                val slice = bigIdr.copyOfRange(idx * 1000, (idx + 1) * 1000)
                assertNull(idrReassembler.offer(OrbuDecodedPacket.MediaChunk(frameSeq = 900L, chunkIdx = idx, chunkCount = 150, payload = slice)))
            }
            // Newer 1-chunk delta P-frame (seq 901) arrives 16ms later
            assertNotNull(idrReassembler.offer(OrbuDecodedPacket.MediaChunk(frameSeq = 901L, chunkIdx = 0, chunkCount = 1, payload = byteArrayOf(0x41))))
            val nackedBatch = idrReassembler.drainPendingNacks(nowMs = 10_000L)
            assertEquals(14, nackedBatch.size)
            assertEquals(droppedIdxs, nackedBatch.map { it.chunkIdx }.toSet())
            var completedBigIdr: ByteArray? = null
            for (idx in droppedIdxs) {
                val slice = bigIdr.copyOfRange(idx * 1000, (idx + 1) * 1000)
                completedBigIdr = idrReassembler.offer(OrbuDecodedPacket.MediaChunk(frameSeq = 900L, chunkIdx = idx, chunkCount = 150, payload = slice)) ?: completedBigIdr
            }
            assertNotNull("Expected 150-chunk IDR keyframe to complete after NACK retransmission", completedBigIdr)
            assertTrue(completedBigIdr!!.contentEquals(bigIdr))

            // 4K/120fps P2P wide 12-bit ORBU (> 255 chunks) + 16-bit wide NACK round-trip
            val start4k = buildHostDesktopStartPayload(
                sessionId = "orbis-desktop:4k-120-test-session",
                quality = RemoteDesktopQualityPreset.Sharp,
                maxDimension = 4096,
                maxFps = 120,
                clientMaxFps = 120,
            )
            assertEquals("4096", start4k["maxDimension"]?.toString()?.trim('"'))
            assertEquals("120", start4k["maxFps"]?.toString()?.trim('"'))
            assertEquals("120", start4k["clientMaxFps"]?.toString()?.trim('"'))

            val key4k = ByteArray(32) { (it * 13 + 5).toByte() }
            val token4k = "orbis-4k-wide-nack".encodeToByteArray()
            val payload4k = ByteArray(320 * 1000) { ((it * 17) and 0xFF).toByte() } // 320 chunks (> 255!)
            val pkts4k = encodeOrbuMediaPackets(key4k, frameSeq = 1200L, orbdPayload = payload4k, maxChunkBytes = 1000)
            assertEquals(320, pkts4k.size)

            val wideReasm = OrbuFrameReassembler(maxActiveFrames = 8)
            val dropped4k = setOf(4, 255, 256, 318)
            for ((idx, pkt) in pkts4k.withIndex()) {
                val dec = decodeOrbuPacket(key4k, pkt) as? OrbuDecodedPacket.MediaChunk
                assertNotNull(dec)
                assertEquals(idx, dec!!.chunkIdx)
                assertEquals(320, dec.chunkCount)
                if (idx !in dropped4k) {
                    assertNull(wideReasm.offer(dec))
                }
            }
            val wideRefs = wideReasm.drainPendingNacks(nowMs = 20_000L)
            assertEquals(dropped4k, wideRefs.map { it.chunkIdx }.toSet())
            val wideNackPkt = encodeOrbuNackPacket(key4k, token4k, wideRefs)
            assertEquals(ORBU_NACK_FLAG_WIDE_INDEX, wideNackPkt[6].toInt() and 0xFF)
            val decodedWideRefs = decodeOrbuNackPacket(key4k, token4k, wideNackPkt)
            assertEquals(wideRefs, decodedWideRefs)

            var assembled4k: ByteArray? = null
            for (ref in decodedWideRefs!!) {
                val dec = decodeOrbuPacket(key4k, pkts4k[ref.chunkIdx]) as OrbuDecodedPacket.MediaChunk
                assembled4k = wideReasm.offer(dec) ?: assembled4k
            }
            assertNotNull(assembled4k)
            assertTrue(assembled4k!!.contentEquals(payload4k))
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun antiFreezeTailChunkNackSuppressionAndKeyframeFastForward() {
        val reasm = OrbuFrameReassembler(maxActiveFrames = 16, partialTtlMs = 350L)

        // 1. Tail-chunk stall recovery: 4-chunk keyframe loses chunk 3 (the tail) and NO newer frame arrives
        // because screen went static. Before 35ms -> no NACK; at >= 35ms -> timer-driven NACK recovers chunk 3!
        val kfFrame = encodeRemoteDesktopMediaFrame(
            RemoteDesktopMediaFrame(
                codec = "h264",
                keyframe = true,
                width = 1920,
                height = 1080,
                scalePercent = 100,
                seq = 700L,
                timestampMs = 1_000L,
                data = ByteArray(3200) { ((it * 19 + 3) and 0xFF).toByte() },
            ),
        )
        val kfSlices = (0 until 4).map { idx ->
            val start = idx * 805
            val end = minOf(kfFrame.size, start + 805)
            kfFrame.copyOfRange(start, end)
        }
        assertNull(reasm.offer(OrbuDecodedPacket.MediaChunk(700L, 0, 4, kfSlices[0]), nowMs = 1_000L))
        assertNull(reasm.offer(OrbuDecodedPacket.MediaChunk(700L, 1, 4, kfSlices[1]), nowMs = 1_002L))
        assertNull(reasm.offer(OrbuDecodedPacket.MediaChunk(700L, 2, 4, kfSlices[2]), nowMs = 1_004L))
        assertTrue(reasm.hasActiveKeyframeInProgress(nowMs = 1_020L))
        assertTrue(reasm.drainPendingNacks(nowMs = 1_020L, waitingForKeyframe = true).isEmpty())

        // At 1_042ms (>= 35ms after last chunk 1_004ms), tail chunk 3 is NACKed even while waitingForKeyframe = true!
        val tailNacks = reasm.drainPendingNacks(nowMs = 1_042L, waitingForKeyframe = true)
        assertEquals(listOf(OrbuChunkRef(frameSeq = 700L, chunkIdx = 3)), tailNacks)
        val completedKf = reasm.offer(OrbuDecodedPacket.MediaChunk(700L, 3, 4, kfSlices[3]), nowMs = 1_055L)
        assertNotNull(completedKf)
        assertArrayEquals(kfFrame, completedKf)

        // 2. While waitingForKeyframe = true, broken delta P-frames (ORBD keyHint == false) do NOT waste NACK bandwidth,
        // and dropOlderThan() purges stale partials immediately when a fresh keyframe arrives.
        val deltaFrame = encodeRemoteDesktopMediaFrame(
            RemoteDesktopMediaFrame(
                codec = "h264",
                keyframe = false,
                width = 1920,
                height = 1080,
                scalePercent = 100,
                seq = 705L,
                timestampMs = 1_100L,
                data = ByteArray(2100) { 0x41 },
            ),
        )
        assertNull(reasm.offer(OrbuDecodedPacket.MediaChunk(705L, 0, 3, deltaFrame.copyOfRange(0, 750)), nowMs = 2_000L))
        assertNull(reasm.offer(OrbuDecodedPacket.MediaChunk(705L, 2, 3, deltaFrame.copyOfRange(1500, deltaFrame.size)), nowMs = 2_002L))
        assertFalse(reasm.hasActiveKeyframeInProgress(nowMs = 2_010L))
        // Suppressed when decoder is waiting for keyframe:
        assertTrue(reasm.drainPendingNacks(nowMs = 2_010L, waitingForKeyframe = true).isEmpty())
        // Allowed when decoder is NOT waiting for keyframe:
        assertEquals(
            listOf(OrbuChunkRef(frameSeq = 705L, chunkIdx = 1)),
            reasm.drainPendingNacks(nowMs = 2_010L, waitingForKeyframe = false),
        )
        assertTrue(reasm.hasStuckIncompleteFrame(thresholdMs = 180L, nowMs = 2_200L))

        reasm.dropOlderThan(710L)
        assertEquals(0, reasm.activeFrameCount)

        // 3. Independent Resolution (720P/1080P/2K/4K/Auto) and FPS (30/60/90/120/Auto) tier configuration
        val sentConfigs = ArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val ctrl = RemoteDesktopController(
            scope = scope,
            hostId = "host-res-fps",
            sendControl = { msg ->
                sentConfigs.add(msg)
                true
            },
            isReady = { true },
        )
        try {
            ctrl.selectMaxDimension(1920)
            ctrl.selectMaxFps(120)
            assertEquals(1920, ctrl.uiState.value.selectedMaxDimension)
            assertEquals(120, ctrl.uiState.value.selectedMaxFps)
            ctrl.selectMaxDimension(null)
            assertNull(ctrl.uiState.value.selectedMaxDimension)
            assertEquals(120, ctrl.uiState.value.selectedMaxFps)
        } finally {
            ctrl.close()
            scope.cancel()
        }
    }

    @Test
    fun streamsMobileFilesAndImagesToRemoteInputWithReceiverDrivenUploadAndAutoPaste() {
        val sentMessages = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val sentChunks = java.util.Collections.synchronizedList(ArrayList<Triple<String, Long, ByteArray>>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val pendingUploads = java.util.concurrent.ConcurrentHashMap<String, Triple<String, Long, String>>()
        lateinit var controller: RemoteDesktopController
        controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-file-input",
            sendControl = { msg ->
                sentMessages.add(msg)
                when (msg["type"]?.jsonPrimitive?.content) {
                    "file.upload.init" -> {
                        val reqId = msg["requestId"]!!.jsonPrimitive.content
                        val size = msg["size"]!!.jsonPrimitive.long
                        val sha = msg["sha256"]!!.jsonPrimitive.content
                        val fileName = msg["fileName"]!!.jsonPrimitive.content
                        val uploadId = "upload-$fileName"
                        pendingUploads[uploadId] = Triple(fileName, size, sha)
                        controller.consumeControlMessage(buildJsonObject {
                            put("type", "file.upload.ready")
                            put("protocolVersion", PROTOCOL_VERSION)
                            put("requestId", reqId)
                            put("uploadId", uploadId)
                            put("chunkSize", 65536)
                            put("receivedBytes", 0)
                        })
                        controller.consumeControlMessage(buildJsonObject {
                            put("type", "file.upload.read")
                            put("protocolVersion", PROTOCOL_VERSION)
                            put("uploadId", uploadId)
                            put("offset", 0)
                            put("length", size.toInt())
                        })
                    }
                    "host.desktop.clipboard" -> {
                        if (msg["action"]?.jsonPrimitive?.content == "write_files") {
                            controller.consumeControlMessage(buildJsonObject {
                                put("type", "host.desktop.clipboard.result")
                                put("protocolVersion", PROTOCOL_VERSION)
                                put("requestId", msg["requestId"]!!.jsonPrimitive.content)
                                put("sessionId", msg["sessionId"]!!.jsonPrimitive.content)
                                put("ok", true)
                                put("paths", msg["paths"]!!)
                                put("pasted", true)
                            })
                        }
                    }
                }
                true
            },
            isReady = { true },
            sendUploadChunk = { transferId, offset, bytes ->
                sentChunks.add(Triple(transferId, offset, bytes))
                pendingUploads.remove(transferId)?.let { (fileName, size, sha) ->
                    controller.consumeControlMessage(buildJsonObject {
                        put("type", "file.upload.finished")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("uploadId", transferId)
                        put("path", "/Users/orbis/Downloads/Orbis/$fileName")
                        put("size", size)
                        put("sha256", sha)
                    })
                }
                true
            },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )

        val tempImg = java.io.File.createTempFile("rd-test-shot-", ".png")
        val tempDoc = java.io.File.createTempFile("rd-test-spec-", ".pdf")
        try {
            val imgBytes = "PNG_IMAGE_PAYLOAD_12345".toByteArray(Charsets.UTF_8)
            val docBytes = "PDF_DOCUMENT_PAYLOAD_67890".toByteArray(Charsets.UTF_8)
            tempImg.writeBytes(imgBytes)
            tempDoc.writeBytes(docBytes)

            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId!!
            controller.consumeControlMessage(buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", PROTOCOL_VERSION)
                put("platform", "darwin")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", buildJsonArray {})
                put("activeSessionId", sid)
                put("controlEnabled", true)
                put("uploadDirectory", "/Users/orbis/Downloads/Orbis")
            })
            assertEquals("/Users/orbis/Downloads/Orbis", controller.uiState.value.hostState?.uploadDirectory)

            var completedPaths: List<String>? = null
            controller.sendFilesToRemoteInput(
                files = listOf(
                    RemoteDesktopStagedInputFile(tempImg, "shot.png", "image/png", deleteAfterUpload = true),
                    RemoteDesktopStagedInputFile(tempDoc, "spec.pdf", "application/pdf", deleteAfterUpload = true),
                ),
                pasteMode = "auto",
            ) { res ->
                completedPaths = res.getOrThrow()
            }

            assertEquals(
                listOf("/Users/orbis/Downloads/Orbis/shot.png", "/Users/orbis/Downloads/Orbis/spec.pdf"),
                completedPaths,
            )
            assertEquals(2, sentChunks.size)
            assertArrayEquals(imgBytes, sentChunks[0].third)
            assertArrayEquals(docBytes, sentChunks[1].third)

            val clipWrite = sentMessages.last { it["type"]?.jsonPrimitive?.content == "host.desktop.clipboard" }
            assertEquals("write_files", clipWrite["action"]?.jsonPrimitive?.content)
            assertEquals(true, clipWrite["paste"]?.jsonPrimitive?.boolean)
            assertEquals("auto", clipWrite["pasteMode"]?.jsonPrimitive?.content)
            assertFalse(controller.uiState.value.fileInputBusy)
            assertFalse("Staged temp files must be cleaned after upload", tempImg.exists() || tempDoc.exists())
        } finally {
            tempImg.delete()
            tempDoc.delete()
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun fileInputRecoversFromTransientBackpressureAndDeduplicatesRapidRerequests() = kotlinx.coroutines.runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var chunkAttempts = 0
        var deliveredChunks = 0
        lateinit var controller: RemoteDesktopController

        var pendingMeta: Triple<String, Long, String>? = null
        controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-backpressure",
            isReady = { true },
            sendControl = { msg ->
                val type = msg["type"]?.jsonPrimitive?.content
                if (type == "file.upload.init") {
                    val reqId = msg["requestId"]!!.jsonPrimitive.content
                    val fileName = msg["fileName"]!!.jsonPrimitive.content
                    val size = msg["size"]!!.jsonPrimitive.long
                    val sha = msg["sha256"]!!.jsonPrimitive.content
                    val uid = "upload-bp-1"
                    pendingMeta = Triple(fileName, size, sha)
                    controller.consumeControlMessage(buildJsonObject {
                        put("type", "file.upload.ready")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("requestId", reqId)
                        put("uploadId", uid)
                        put("chunkSize", 1024 * 1024)
                        put("receivedBytes", 0)
                    })
                    // 1st read will hit sendUploadChunk == false (backpressure/path handover): must NOT abort upload
                    controller.consumeControlMessage(buildJsonObject {
                        put("type", "file.upload.read")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("uploadId", uid)
                        put("offset", 0)
                        put("length", size.toInt())
                    })
                } else if (type == "host.desktop.clipboard" && msg["action"]?.jsonPrimitive?.content == "write_files") {
                    controller.consumeControlMessage(buildJsonObject {
                        put("type", "host.desktop.clipboard.result")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("requestId", msg["requestId"]!!.jsonPrimitive.content)
                        put("sessionId", msg["sessionId"]!!.jsonPrimitive.content)
                        put("ok", true)
                        put("paths", msg["paths"]!!)
                        put("pasted", false)
                    })
                }
                true
            },
            sendUploadChunk = { uid, _, bytes ->
                chunkAttempts += 1
                if (chunkAttempts == 1) {
                    // Schedule Host's re-request after this read coroutine finishes its finally { reading.set(false) }
                    scope.launch {
                        controller.consumeControlMessage(buildJsonObject {
                            put("type", "file.upload.read")
                            put("protocolVersion", PROTOCOL_VERSION)
                            put("uploadId", uid)
                            put("offset", 0)
                            put("length", bytes.size)
                        })
                    }
                    false
                } else {
                    deliveredChunks += 1
                    scope.launch {
                        // Immediate duplicate read (<1.5s) after successful send must be deduplicated
                        controller.consumeControlMessage(buildJsonObject {
                            put("type", "file.upload.read")
                            put("protocolVersion", PROTOCOL_VERSION)
                            put("uploadId", uid)
                            put("offset", 0)
                            put("length", bytes.size)
                        })
                        val (fileName, size, sha) = pendingMeta!!
                        controller.consumeControlMessage(buildJsonObject {
                            put("type", "file.upload.finished")
                            put("protocolVersion", PROTOCOL_VERSION)
                            put("uploadId", uid)
                            put("path", "/Users/orbis/Downloads/Orbis/$fileName")
                            put("fileName", fileName)
                            put("size", size)
                            put("sha256", sha)
                        })
                    }
                    true
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )

        val tempFile = java.io.File.createTempFile("rd-bp-", ".bin")
        try {
            tempFile.writeBytes(ByteArray(4096) { (it % 251).toByte() })
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId!!
            controller.consumeControlMessage(buildJsonObject {
                put("type", "host.desktop.state")
                put("protocolVersion", PROTOCOL_VERSION)
                put("platform", "darwin")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                put("displays", buildJsonArray {})
                put("activeSessionId", sid)
                put("controlEnabled", true)
                put("uploadDirectory", "/Users/orbis/Downloads/Orbis")
            })

            var outcome: Result<List<String>>? = null
            controller.sendFilesToRemoteInput(
                files = listOf(RemoteDesktopStagedInputFile(tempFile, "bp.bin", "application/octet-stream")),
                pasteMode = "auto",
            ) { res ->
                outcome = res
            }

            assertEquals(listOf("/Users/orbis/Downloads/Orbis/bp.bin"), outcome?.getOrThrow())
            assertEquals(2, chunkAttempts)
            assertEquals(1, deliveredChunks)
            assertFalse("pasted=false from Host must be recorded on controller", controller.lastFileInputPasted)
        } finally {
            tempFile.delete()
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun coldStartEntryBackgroundStopEchoAndFeatureNegotiationAutoHeal() = kotlinx.coroutines.runBlocking {
        // 1. Cold-start entry visibility & smooth negotiating blocker suppression
        val coldState = RemoteState()
        assertFalse(coldState.supportsRemoteDesktop)
        assertTrue("Cold start before device.ready should expose Remote Desktop entry", coldState.canOpenRemoteDesktop)
        val confirmedModern = coldState.copy(
            supportsRemoteDesktop = true,
            desktopCapabilitiesConfirmed = true,
            lastConfirmedRemoteDesktop = true,
        )
        assertTrue(confirmedModern.canOpenRemoteDesktop)
        val reconnectingModern = confirmedModern.markReconnecting()
        assertFalse(reconnectingModern.supportsRemoteDesktop)
        assertTrue("Reconnecting modern host should keep entry visible", reconnectingModern.canOpenRemoteDesktop)
        val confirmedLegacy = coldState.copy(
            supportsRemoteDesktop = false,
            desktopCapabilitiesConfirmed = true,
            lastConfirmedRemoteDesktop = false,
        )
        assertFalse("Confirmed legacy host without host.desktop.v1 must hide entry", confirmedLegacy.canOpenRemoteDesktop)

        assertNull(
            "While handshake or feature negotiation is in progress, do not flash an error card",
            resolveRemoteDesktopBlocker(
                connected = false,
                supported = false,
                negotiating = true,
                ui = RemoteDesktopUiState(),
            ),
        )
        assertNotNull(
            resolveRemoteDesktopBlocker(
                connected = true,
                supported = false,
                negotiating = false,
                ui = RemoteDesktopUiState(),
            ),
        )

        // 2. Background -> foreground stop echo guard + fresh surfaceEpoch + agent_feature_required self-healing
        val sent = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        val ready = java.util.concurrent.atomic.AtomicBoolean(true)
        val renegotiations = java.util.concurrent.atomic.AtomicInteger(0)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-heal",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { ready.get() },
            onRequestFeatureRenegotiation = {
                renegotiations.incrementAndGet()
                ready.set(true)
            },
        )
        try {
            controller.onScreenStarted()
            val firstSid = controller.uiState.value.sessionId!!
            val initialEpoch = controller.uiState.value.surfaceEpoch
            val firstStartDeadline = System.currentTimeMillis() + 2_000L
            while (System.currentTimeMillis() < firstStartDeadline &&
                sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            ) {
                kotlinx.coroutines.delay(25L)
            }
            val firstStartMsg = sent.first { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            val firstStartReqId = firstStartMsg["requestId"]!!.jsonPrimitive.content

            // Simulate racing path switch returning `agent_feature_required` on start:
            ready.set(false)
            assertTrue(
                controller.consumeControlMessage(
                    buildJsonObject {
                        put("type", "protocol.error")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("requestId", firstStartReqId)
                        put("code", "agent_feature_required")
                        put("message", "当前客户端未协商此 Agent 功能")
                    },
                ),
            )
            assertEquals(1, renegotiations.get())
            assertNull("Self-heal must not surface unnegotiated error to user", controller.uiState.value.error)
            assertTrue("Screen remains in smooth connecting state while auto-retrying", controller.uiState.value.connecting)

            // Wait for automatic retry to issue a fresh `host.desktop.start` without exiting/re-opening!
            val retryDeadline = System.currentTimeMillis() + 2_500L
            while (System.currentTimeMillis() < retryDeadline &&
                sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } < 2
            ) {
                kotlinx.coroutines.delay(30L)
            }
            assertEquals(2, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })
            val healedSid = controller.uiState.value.sessionId
            assertNotNull("Controller must establish a fresh session automatically", healedSid)
            assertTrue(healedSid != firstSid)

            // Simulate switching to background (`onScreenStopped`) and late Host `host.desktop.ended(reason="stopped")` echo
            controller.onScreenStopped()
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.ended")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", healedSid!!)
                    put("reason", "stopped")
                },
            )
            assertNull(
                "Late stopped echo from our own background pause must not wedge endedReason",
                controller.uiState.value.endedReason,
            )

            // Returning to foreground (`onScreenStarted`) immediately resumes with a bumped surfaceEpoch!
            controller.onScreenStarted()
            assertNotNull(controller.uiState.value.sessionId)
            assertTrue(controller.uiState.value.surfaceEpoch > initialEpoch)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun physicalLanUdpPeerAndPathBadgeClassificationDistinguishesLanFromWanAndOverlayP2p() {
        assertTrue(isPhysicalLanUdpPeer("192.168.1.111"))
        assertTrue(isPhysicalLanUdpPeer("10.12.34.56"))
        assertTrue(isPhysicalLanUdpPeer("172.16.0.10"))
        assertTrue(isPhysicalLanUdpPeer("127.0.0.1"))
        assertTrue(isPhysicalLanUdpPeer("::1"))
        assertTrue(isPhysicalLanUdpPeer("fe80::1b2a:91b5:6a2:d324%wlan0"))

        // Overlay VPN / Fake-IP / WAN endpoints are NOT local LAN
        assertFalse(isPhysicalLanUdpPeer("100.86.157.85"))
        assertFalse(isPhysicalLanUdpPeer("fd7a:115c:a1e0::3829:9d56"))
        assertFalse(isPhysicalLanUdpPeer("198.18.0.1"))
        assertFalse(isPhysicalLanUdpPeer("171.213.183.8"))
        assertFalse(isPhysicalLanUdpPeer("240c:c983:5:174::1001"))
        assertFalse(isPhysicalLanUdpPeer("192.168.1.111", viaOverlaySocket = true))

        // Badge label matrix:
        // 1. Local Wi-Fi UDP direct -> LAN
        assertEquals("LAN", resolveRemoteDesktopPathLabel(isUdpTransport = true, udpPeerIsLan = true, devicePath = "lan"))
        assertEquals("LAN", resolveRemoteDesktopPathLabel(isUdpTransport = true, udpPeerIsLan = true, devicePath = "relay"))
        // 2. Cross-network WAN / IPv6 / Tailscale UDP direct -> P2P
        assertEquals("P2P", resolveRemoteDesktopPathLabel(isUdpTransport = true, udpPeerIsLan = false, devicePath = "relay"))
        assertEquals("P2P", resolveRemoteDesktopPathLabel(isUdpTransport = true, udpPeerIsLan = false, devicePath = "lan"))
        // 3. TCP E2EE over LAN -> LAN
        assertEquals("LAN", resolveRemoteDesktopPathLabel(isUdpTransport = false, udpPeerIsLan = false, devicePath = "lan"))
        // 4. Session KCP P2P fallback -> P2P
        assertEquals("P2P", resolveRemoteDesktopPathLabel(isUdpTransport = false, udpPeerIsLan = false, devicePath = "p2p"))
        // 5. Relay E2EE fallback -> Relay
        assertEquals("Relay", resolveRemoteDesktopPathLabel(isUdpTransport = false, udpPeerIsLan = false, devicePath = "relay"))
        assertEquals("Relay", resolveRemoteDesktopPathLabel(isUdpTransport = false, udpPeerIsLan = false, devicePath = null))
    }

    @Test
    fun sendRepeatedKeyPressChunksBackspacesWithoutLeakingStickyModifiers() {
        val sent = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-voice-undo",
            sendControl = { msg ->
                sent.add(msg)
                true
            },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.onScreenStarted()
            val sid = controller.uiState.value.sessionId!!
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("platform", "darwin")
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("displays", buildJsonArray {})
                    put("activeSessionId", sid)
                    put("controlEnabled", true)
                },
            )
            controller.toggleStickyModifier(RemoteDesktopModifier.Ctrl)
            assertTrue(RemoteDesktopModifier.Ctrl in controller.uiState.value.stickyModifiers)
            sent.clear()

            controller.sendRepeatedKeyPress("Backspace", 40)
            assertFalse(RemoteDesktopModifier.Ctrl in controller.uiState.value.stickyModifiers)
            val inputFrames = sent.filter { it["type"]?.jsonPrimitive?.content == "host.desktop.input" }
            assertEquals(2, inputFrames.size)
            val firstBatch = inputFrames[0]["events"]!!.jsonArray
            val secondBatch = inputFrames[1]["events"]!!.jsonArray
            assertEquals(32, firstBatch.size)
            assertEquals(8, secondBatch.size)
            assertEquals("Backspace", firstBatch[0].jsonObject["key"]?.jsonPrimitive?.content)
            assertNull(firstBatch[0].jsonObject["modifiers"])
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun pinchZoomPanGuardsUnspecifiedCentroidAndIncrementsSurfaceEpochAcrossBackgroundResume() {
        val fit = computeFittedDesktopRect(2400f, 1080f, 1920, 1080)
        assertEquals(1.0f, clampDesktopZoom(Float.NaN), 0.0001f)
        val sanitizedPan = clampDesktopPan(Float.NaN, Float.POSITIVE_INFINITY, 2400f, 1080f, fit, 2.4f)
        assertTrue(sanitizedPan.first.isFinite() && sanitizedPan.second.isFinite())
        assertEquals(0f, sanitizedPan.first, 0.0001f)
        assertEquals(0f, sanitizedPan.second, 0.0001f)

        // Simulate Compose Offset.Unspecified (Float.NaN, Float.NaN) centroid on multi-touch transition while zoomed
        val afterUnspecified = stepDesktopPinchZoomPan(
            prevScale = 2.0f,
            prevPanX = 120f,
            prevPanY = -45f,
            zoomChange = 1.25f,
            panChangeX = Float.NaN,
            panChangeY = Float.NaN,
            centroidX = Float.NaN,
            centroidY = Float.NaN,
            viewportWidth = 2400f,
            viewportHeight = 1080f,
            fitRect = fit,
        )
        assertEquals(2.5f, afterUnspecified.first, 0.001f)
        assertTrue(afterUnspecified.second.isFinite())
        assertTrue(afterUnspecified.third.isFinite())

        // Subsequent pinch continues magnifying cleanly even if previous pan was corrupted
        val recovered = stepDesktopPinchZoomPan(
            prevScale = afterUnspecified.first,
            prevPanX = Float.NaN,
            prevPanY = Float.NaN,
            zoomChange = 1.4f,
            panChangeX = 18f,
            panChangeY = -12f,
            centroidX = 1320f,
            centroidY = 500f,
            viewportWidth = 2400f,
            viewportHeight = 1080f,
            fitRect = fit,
        )
        assertEquals(3.5f, recovered.first, 0.001f)
        assertTrue(recovered.second.isFinite() && recovered.third.isFinite())

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-bg-zoom",
            sendControl = { true },
            isReady = { true },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.onScreenStarted()
            val epochBeforeBg = controller.uiState.value.surfaceEpoch
            controller.onScreenStopped()
            controller.onScreenStarted()
            val epochAfterBg = controller.uiState.value.surfaceEpoch
            assertTrue("Expected surfaceEpoch to advance after background -> foreground resume", epochAfterBg > epochBeforeBg)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun stageWideWindowPinchOutOverviewMapsCoordinatesAndComputesMinimapSlices() {
        val vw = 393f
        val vh = 852f
        val wideFit = DesktopFitRect(left = (vw - 605f) / 2f, top = 0f, width = 605f, height = vh)
        assertTrue("Expected synthetic wide rect to overflow portrait width", wideFit.width > 600f)
        assertEquals(vh, wideFit.height, 0.5f)

        val minZoom = computeMinDesktopZoom(vw, vh, wideFit)
        assertEquals(vw / wideFit.width, minZoom, 0.001f)

        // Normal fitted rect keeps minZoom strictly at 1.0x
        val normalFit = computeFittedDesktopRect(vw, vh, 786, 1704)
        assertEquals(1.0f, computeMinDesktopZoom(vw, vh, normalFit), 0.0001f)

        // Pinching out from 1.0x down to full-window overview centers pan at (0, 0)
        val pinchedOut = stepDesktopPinchZoomPan(
            prevScale = 1.0f,
            prevPanX = (wideFit.width - vw) / 2f,
            prevPanY = 0f,
            zoomChange = 0.5f,
            panChangeX = 0f,
            panChangeY = 0f,
            centroidX = vw / 2f,
            centroidY = vh / 2f,
            viewportWidth = vw,
            viewportHeight = vh,
            fitRect = wideFit,
        )
        assertEquals(minZoom, pinchedOut.first, 0.001f)
        assertEquals(0f, pinchedOut.second, 0.001f)
        assertEquals(0f, pinchedOut.third, 0.001f)

        // Tapping left & right edges of the 0.65x overview window maps accurately to 0 and 1000
        val leftScreen = mapNormalizedToViewportPoint(0f, 500f, vw, vh, wideFit, minZoom, 0f, 0f)
        val rightScreen = mapNormalizedToViewportPoint(1000f, 500f, vw, vh, wideFit, minZoom, 0f, 0f)
        assertEquals(0f, leftScreen.first, 0.5f)
        assertEquals(vw, rightScreen.first, 0.5f)
        val roundTripMid = mapViewportPointToNormalized(vw * 0.25f, vh * 0.5f, vw, vh, wideFit, minZoom, 0f, 0f)
        assertEquals(250f, roundTripMid.first, 1.0f)
        assertEquals(500f, roundTripMid.second, 1.0f)

        // Horizontal minimap indicator tracks left slice, right slice, and overview state
        val maxPan = (wideFit.width - vw) / 2f
        val leftInd = computeStageWideViewportIndicator(true, vw, vh, wideFit, 1.0f, maxPan)!!
        assertEquals(false, leftInd.isOverview)
        assertEquals(0f, leftInd.startFraction, 0.005f)
        assertEquals(vw / wideFit.width, leftInd.endFraction, 0.005f)

        val rightInd = computeStageWideViewportIndicator(true, vw, vh, wideFit, 1.0f, -maxPan)!!
        assertEquals(1f - vw / wideFit.width, rightInd.startFraction, 0.005f)
        assertEquals(1f, rightInd.endFraction, 0.005f)

        val overviewInd = computeStageWideViewportIndicator(true, vw, vh, wideFit, minZoom, 0f)!!
        assertEquals(true, overviewInd.isOverview)
        assertEquals(0f, overviewInd.startFraction, 0.001f)
        assertEquals(1f, overviewInd.endFraction, 0.001f)

        // Magnetic pinch detents snap near 1.0x and minZoom
        assertEquals(1.0f, snapDesktopZoomAfterPinch(0.97f, minZoom), 0.0001f)
        assertEquals(minZoom, snapDesktopZoomAfterPinch(minZoom + 0.015f, minZoom), 0.0001f)
    }

    @Test
    fun backgroundGracePeriodKeepsRemoteDesktopSessionAliveOnShortSwitchAndStopsAfterExpiry() = kotlinx.coroutines.runBlocking {
        val sent = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-bg-grace",
            sendControl = { msg -> sent.add(msg); true },
            isReady = { true },
            ioDispatcher = Dispatchers.Default,
            callbackDispatcher = Dispatchers.Default,
        )
        try {
            controller.onScreenStarted()
            val firstSid = controller.uiState.value.sessionId
            assertNotNull(firstSid)
            val deadlineStart = System.nanoTime() + 2_000_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < deadlineStart) {
                kotlinx.coroutines.delay(20L)
            }
            assertEquals(1, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })

            // Short background switch (< graceMs): session stays alive with zero stop/restart.
            controller.onScreenBackgrounded(graceMs = 5_000L)
            assertTrue(controller.isBackgroundSuspended())
            kotlinx.coroutines.delay(60L)
            assertEquals(0, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.stop" })
            controller.onScreenStarted()
            assertEquals(false, controller.isBackgroundSuspended())
            assertEquals(firstSid, controller.uiState.value.sessionId)
            assertEquals(1, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })

            // Longer background switch (> graceMs): gracefully stops the session after grace expires.
            controller.onScreenBackgrounded(graceMs = 80L)
            val deadlineStop = System.nanoTime() + 5_000_000_000L
            while (
                (controller.uiState.value.sessionId != null ||
                    sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.stop" }) &&
                System.nanoTime() < deadlineStop
            ) {
                kotlinx.coroutines.delay(20L)
            }
            assertNull(controller.uiState.value.sessionId)
            assertEquals(1, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.stop" })
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun stageWideWindowFitHeightAndCrossAxisPanGeometry() {
        val vw = 1179f
        val vh = 2400f
        val density = 3.0f
        val wideStage = RemoteDesktopStageStateUi(
            mode = RemoteDesktopStageMode.Stage,
            backend = RemoteDesktopStageBackend.WinIddVirtualDisplay,
            activeWindowId = "0x1042",
            activePid = 4200,
            activeAppName = "File Explorer",
            activeBundleId = "C:\\Windows\\explorer.exe",
            shownArea = RemoteDesktopStageRect(x = 0.0, y = 0.0, width = 2148.0, height = 2556.0),
            dpiScalePercent = 250,
        )

        // 1. Stage windows fit cleanly inside the mobile viewport (`fit.width == vw`) with zero horizontal overflow,
        //    and synthetic wider rects still pan cleanly across cross-axis swipes.
        val fittedInViewport = computeFittedDesktopRect(
            viewportWidth = vw,
            viewportHeight = vh,
            contentWidth = 2148,
            contentHeight = 2556,
            stageMode = true,
            stageState = wideStage,
            viewportDensity = density,
        )
        assertEquals(vw, fittedInViewport.width, 0.5f)
        val fit = DesktopFitRect(left = (vw - vw * 1.8f) / 2f, top = 0f, width = vw * 1.8f, height = vh)

        // 2. Left-aligned home pan (`+maxOffsetX`) maps left edge (`normX = 0`) to `x = 0`,
        //    and swiping left pans to right edge (`normX = 1000` -> `x = vw`), then hands remainder to inner horizontal scroll.
        val maxOffsetX = (fit.width - vw) / 2f
        val (homeLeftX, _) = mapNormalizedToViewportPoint(0f, 500f, vw, vh, fit, 1f, maxOffsetX, 0f)
        assertEquals(0f, homeLeftX, 0.5f)

        val panStep = stepStageHorizontalPanAndScroll(
            deltaX = -(maxOffsetX * 2f + 120f),
            panX = maxOffsetX,
            panY = 0f,
            viewportWidth = vw,
            viewportHeight = vh,
            fitRect = fit,
            scale = 1f,
        )
        assertEquals(-maxOffsetX, panStep.nextPanX, 0.5f)
        assertEquals(-120f, panStep.innerScrollDx, 0.5f)

        val (rightEdgeX, _) = mapNormalizedToViewportPoint(1000f, 500f, vw, vh, fit, 1f, panStep.nextPanX, 0f)
        assertEquals(vw, rightEdgeX, 0.5f)

        // 3. Short fixed-size dialog (`360 x 180 dp`) does NOT blow up to full 2400px screen height.
        val shortDialogStage = RemoteDesktopStageStateUi(
            mode = RemoteDesktopStageMode.Stage,
            backend = RemoteDesktopStageBackend.CgVirtualDisplay,
            activeWindowId = "88",
            activePid = 500,
            activeAppName = "Finder",
            activeBundleId = "com.apple.finder",
            shownArea = RemoteDesktopStageRect(x = 0.0, y = 0.0, width = 360.0, height = 180.0),
            dpiScalePercent = 200,
        )
        val dialogFit = computeFittedDesktopRect(
            viewportWidth = vw,
            viewportHeight = vh,
            contentWidth = 720,
            contentHeight = 360,
            stageMode = true,
            stageState = shortDialogStage,
            viewportDensity = density,
        )
        assertEquals(vw, dialogFit.width, 0.5f)
        assertTrue("Expected short dialog height < 700px, got ${dialogFit.height}", dialogFit.height < 700f)

        // 4. Single-finger cross-axis lock strictly separates horizontal pan from vertical list scroll.
        assertEquals(
            StageSingleFingerAxis.Horizontal,
            resolveStageSingleFingerAxis(StageSingleFingerAxis.Undecided, totalDxPx = -42f, totalDyPx = 12f, lockSlopPx = 18f),
        )
        assertEquals(
            StageSingleFingerAxis.Vertical,
            resolveStageSingleFingerAxis(StageSingleFingerAxis.Undecided, totalDxPx = 14f, totalDyPx = -48f, lockSlopPx = 18f),
        )
    }

    @Test
    fun stageBackgroundKeepaliveSuppressesPliStormAvoidsHiddenGhostAutostartAndPreservesPrivacyCover() = kotlinx.coroutines.runBlocking {
        val sent = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-stage-bg",
            sendControl = { msg -> sent.add(msg); true },
            isReady = { true },
            ioDispatcher = Dispatchers.Default,
            callbackDispatcher = Dispatchers.Default,
        )
        try {
            controller.setStageFeatureNegotiated(true)
            controller.updateStageViewport(390f, 780f, 3f)
            controller.onScreenStarted(allowAutoStart = true)
            val firstSid = controller.uiState.value.sessionId
            assertNotNull(firstSid)

            val deadlineStart = System.nanoTime() + 2_000_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < deadlineStart) {
                kotlinx.coroutines.delay(20L)
            }

            // Authoritative Stage state confirms focused window + active privacy cover.
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("platform", "darwin")
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("activeSessionId", firstSid!!)
                    put(
                        "displays",
                        kotlinx.serialization.json.JsonArray(
                            listOf(
                                buildJsonObject {
                                    put("id", "stage-vdisp")
                                    put("name", "Orbis Stage")
                                    put("width", 1170)
                                    put("height", 2340)
                                    put("isPrimary", false)
                                },
                            ),
                        ),
                    )
                    put(
                        "stage",
                        buildJsonObject {
                            put("mode", "stage")
                            put("backend", "cg_virtual_display")
                            put("activeWindowId", "win-88")
                            put("privacyCoverActive", true)
                        },
                    )
                },
            )
            assertEquals(true, controller.uiState.value.stagePrivacyCover)
            assertEquals("win-88", controller.uiState.value.stageTargetWindowId)

            // 1. Background grace must NOT spam `requestKeyframe: true` while suspended.
            sent.clear()
            controller.onScreenBackgrounded(graceMs = 10_000L)
            assertTrue(controller.isBackgroundSuspended())
            kotlinx.coroutines.delay(650L)
            val bgPliCount = sent.count {
                it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                    it["requestKeyframe"]?.jsonPrimitive?.content == "true"
            }
            assertEquals(0, bgPliCount)

            // 2. Resuming from background immediately dispatches a reliable `ctl` keyframe request.
            controller.onScreenStarted(allowAutoStart = true)
            val deadlineWake = System.nanoTime() + 1_500_000_000L
            while (
                sent.none {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                        it["requestKeyframe"]?.jsonPrimitive?.content == "true"
                } && System.nanoTime() < deadlineWake
            ) {
                kotlinx.coroutines.delay(20L)
            }
            assertTrue(
                sent.any {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                        it["requestKeyframe"]?.jsonPrimitive?.content == "true"
                },
            )

            // 3. After background grace expires while suspended to Chat (`allowAutoStart = false`),
            //    returning to app foreground must NOT ghost-autostart a new Stage session in the background!
            controller.onScreenBackgrounded(graceMs = 70L)
            val deadlineStop = System.nanoTime() + 2_000_000_000L
            while (controller.uiState.value.sessionId != null && System.nanoTime() < deadlineStop) {
                kotlinx.coroutines.delay(20L)
            }
            sent.clear()
            controller.onScreenStarted(allowAutoStart = false)
            kotlinx.coroutines.delay(220L)
            assertNull(controller.uiState.value.sessionId)
            assertEquals(0, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })

            // 4. When user actually opens Stage (`allowAutoStart = true`), new `host.desktop.start`
            //    preserves both `targetWindowId` and `privacyCover`, even across a non-authoritative `desktop` snapshot.
            controller.onScreenStarted(allowAutoStart = true)
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("platform", "darwin")
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put(
                        "stage",
                        buildJsonObject {
                            put("mode", "desktop")
                            put("backend", "desktop")
                            put("privacyCoverActive", false)
                        },
                    )
                },
            )
            assertEquals(true, controller.uiState.value.stagePrivacyCover)
            val deadlineRestart = System.nanoTime() + 2_000_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < deadlineRestart) {
                kotlinx.coroutines.delay(20L)
            }
            val restartPayload = sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertEquals("stage", restartPayload["stageMode"]?.jsonPrimitive?.content)
            assertEquals("win-88", restartPayload["targetWindowId"]?.jsonPrimitive?.content)
            assertEquals("true", restartPayload["privacyCover"]?.jsonPrimitive?.content)
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun `ADR-0146 defers foreground resume keyframe until probing transport is verified and detects monotonic sleep expiry`(): Unit = kotlinx.coroutines.runBlocking {
        val sent = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        var transportVerified = true
        var fakeClockMs = 10_000L
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-adr0146",
            sendControl = { msg: JsonObject ->
                sent.add(msg)
                true
            },
            isReady = { true },
            isTransportVerified = { transportVerified },
            clockMs = { fakeClockMs },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.onScreenStarted(allowAutoStart = true)
            val startSid = controller.uiState.value.sessionId
            assertNotNull(startSid)
            val deadlineInitialStart = System.nanoTime() + 2_000_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < deadlineInitialStart) {
                kotlinx.coroutines.delay(15L)
            }
            controller.consumeControlMessage(
                buildJsonObject {
                    put("type", "host.desktop.state")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("platform", "darwin")
                    put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                    put("permissions", buildJsonObject { put("screenRecording", "granted"); put("accessibility", "granted") })
                    put("activeSessionId", startSid!!)
                },
            )

            // 1. Short background (< 30s) returning while transport is still in probing state (`transportVerified == false`):
            //    must NOT pour `requestKeyframe: true` into a half-open dead socket until `onTransportVerified()` fires!
            controller.onScreenBackgrounded(graceMs = 30_000L)
            assertTrue(controller.isBackgroundSuspended())
            fakeClockMs += 5_000L
            transportVerified = false
            sent.clear()
            controller.onScreenStarted(allowAutoStart = true)
            kotlinx.coroutines.delay(50L)
            assertEquals(
                0,
                sent.count {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                        it["requestKeyframe"]?.jsonPrimitive?.content == "true"
                },
            )
            // The instant foreground transport probe succeeds, keyframe configure flushes in 0ms!
            transportVerified = true
            controller.onTransportVerified()
            val deadlineVerify = System.nanoTime() + 1_000_000_000L
            while (
                sent.none {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                        it["requestKeyframe"]?.jsonPrimitive?.content == "true"
                } && System.nanoTime() < deadlineVerify
            ) {
                kotlinx.coroutines.delay(10L)
            }
            assertEquals(
                1,
                sent.count {
                    it["type"]?.jsonPrimitive?.content == "host.desktop.configure" &&
                        it["requestKeyframe"]?.jsonPrimitive?.content == "true" &&
                        it["sessionId"]?.jsonPrimitive?.content == startSid
                },
            )

            // 2. Monotonic clock sleep jump (OS cgroup froze process for 120s so coroutine timer never fired):
            //    onScreenStarted immediately recognizes grace expiry via monotonic clock and starts fresh session!
            controller.onScreenBackgrounded(graceMs = 30_000L)
            assertTrue(controller.isBackgroundSuspended())
            fakeClockMs += 120_000L
            sent.clear()
            controller.onScreenStarted(allowAutoStart = true)
            val deadlineFreshStart = System.nanoTime() + 1_000_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < deadlineFreshStart) {
                kotlinx.coroutines.delay(10L)
            }
            val newStart = sent.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertTrue(startSid != newStart["sessionId"]?.jsonPrimitive?.content)

            // 3. expireBackgroundSuspensionLocally tears down stale local state WITHOUT sending stop to dead socket
            //    and preserves screenOpen == true so onConnectionReady() auto-restarts Stage after forceReconnect!
            controller.onScreenBackgrounded(graceMs = 30_000L)
            assertTrue(controller.isBackgroundSuspended())
            sent.clear()
            controller.expireBackgroundSuspensionLocally()
            assertTrue(!controller.isBackgroundSuspended())
            assertEquals(0, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.stop" })
            controller.onConnectionReady()
            val deadlineAutoRestart = System.nanoTime() + 1_000_000_000L
            while (sent.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } && System.nanoTime() < deadlineAutoRestart) {
                kotlinx.coroutines.delay(10L)
            }
            assertEquals(1, sent.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" })
        } finally {
            controller.close()
            scope.cancel()
        }
    }

    @Test
    fun `ADR-0146 RelayClient foreground wake does not block on wedged socket retirement and routes away from probing LAN`(): Unit = kotlinx.coroutines.runBlocking {
        val psk = ByteArray(32) { (it + 3).toByte() }
        val wedgedStopped = kotlinx.coroutines.CompletableDeferred<Unit>()
        class FakeSocket(val listener: RelaySocketListener, val wedgeClose: Boolean) : RelaySocketConnection {
            override val isRealNetworkSocket: Boolean = true
            val outbound = java.util.concurrent.CopyOnWriteArrayList<String>()
            @Volatile var closed = false
            override fun start() {
                listener.onOpen(this)
            }
            override fun queueSize(): Long = 0L
            override fun send(text: String): Boolean {
                if (closed) return false
                outbound.add(text)
                return true
            }
            override fun close(code: Int, reason: String?): Boolean {
                closed = true
                return true
            }
            override fun cancel() {
                closed = true
            }
            override suspend fun cancelAndJoin() {
                cancel()
                if (wedgeClose) wedgedStopped.await()
            }
        }
        val createdSockets = java.util.concurrent.CopyOnWriteArrayList<FakeSocket>()
        var socketCount = 0
        val client = RelayClient(
            socketFactory = { _, listener ->
                val idx = socketCount++
                FakeSocket(listener, wedgeClose = (idx == 0)).also { createdSockets.add(it) }
            },
        )
        try {
            client.connect(
                device = DeviceCredential("wss://relay.example.test", "dev-1", "cred-1"),
                onMessage = { _, _ -> },
                onOpen = {},
                onClosed = {},
                e2eOptions = E2eConnectOptions(
                    hostId = "host-1",
                    deviceId = "dev-1",
                    deviceKeyPair = X25519KeyPair.generate(),
                    pskRoot = psk,
                    lanEndpoints = listOf(LanEndpoint("127.0.0.1", 1)),
                ),
            )
            assertEquals(1, createdSockets.size)
            // First socket never finished bootstrap (`!bootstrapReady`) and its `cancelAndJoin()` is permanently wedged!
            // Waking on foreground MUST immediately reset the half-open handshake in 0ms and open Socket #2 without waiting on `cancelAndJoin()`!
            client.wakeOnForeground(probeExistingSocket = true, forceReconnect = false)
            val deadline = System.nanoTime() + 1_000_000_000L
            while (createdSockets.size < 2 && System.nanoTime() < deadline) {
                kotlinx.coroutines.delay(15L)
            }
            assertEquals("New socket must open immediately without waiting for wedged retirement", 2, createdSockets.size)
            assertTrue(createdSockets[1].outbound.any { it.contains("device.authenticate") })
        } finally {
            wedgedStopped.complete(Unit)
            client.disconnect()
        }
    }

    @Test
    fun `China Mobile 5G 64-port PBA multi-base neighborhood and 64-residue pigeonhole lattice hit deterministically`() {
        val schedule = buildMobileBirthdayScanPorts(
            basePorts = listOf(2_357, 15_666, 58_156),
            excludedPorts = setOf(2_357, 15_666, 58_156),
            maxProbes = 2_496,
            seed = 0x20261229,
        )
        assertEquals(2_496, schedule.size)
        assertFalse(schedule.contains(4_500))
        val earlyNeighborhood = schedule.take(680)
        assertTrue(
            "Block 925 (+17 blocks from 58156) must receive >=2 neighborhood probes in first 680 probes",
            earlyNeighborhood.count { it in 59_200..59_263 } >= 2,
        )
        for (r in 0 until 64) {
            val pba96 = HashSet<Int>(96)
            var rem = 96
            var off = r
            while (off < 64 && rem > 0) {
                pba96.add(123 * 64 + off)
                off += 1
                rem -= 1
            }
            off = 0
            while (off < 64 && rem > 0) {
                pba96.add(777 * 64 + off)
                off += 1
                rem -= 1
            }
            off = 0
            while (off < 64 && rem > 0) {
                pba96.add(901 * 64 + off)
                off += 1
                rem -= 1
            }
            assertEquals(96, pba96.size)
            val hits = schedule.count { it in pba96 }
            assertTrue("64-aligned lattice must hit >=2 PBA ports for offset r=$r (got $hits)", hits >= 2)
        }
    }

    @Test
    fun `Windows remote desktop blockers show accurate Windows guidance instead of macOS Screen Recording prompt`() {
        val legacyWinDeniedState = parseHostDesktopStateMessage(
            buildJsonObject {
                put("type", "host.desktop.state")
                put("platform", "win32")
                put("policy", buildJsonObject { put("enabled", true); put("allowInput", true) })
                put("permissions", buildJsonObject { put("screenRecording", "denied"); put("accessibility", "denied") })
                put("displays", kotlinx.serialization.json.JsonArray(emptyList()))
                put("supportedCodecs", kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive("h264"))))
            },
        )
        val winLegacyBlocker = resolveRemoteDesktopBlocker(
            connected = true,
            supported = true,
            negotiating = false,
            ui = RemoteDesktopUiState(hostState = legacyWinDeniedState, endedReason = "permission_denied"),
        )
        assertNotNull(winLegacyBlocker)
        assertEquals(L10n.tr("电脑处于锁屏或桌面未激活"), winLegacyBlocker!!.title)

        val winServiceRequiredState = legacyWinDeniedState!!.copy(
            permissions = RemoteDesktopPermissionsUi(screenRecording = "granted", accessibility = "granted"),
        )
        val winServiceBlocker = resolveRemoteDesktopBlocker(
            connected = true,
            supported = true,
            negotiating = false,
            ui = RemoteDesktopUiState(
                hostState = winServiceRequiredState,
                endedReason = "helper_error",
                error = "电脑处于锁屏或安全桌面，需以管理员安装系统服务",
            ),
        )
        assertNotNull(winServiceBlocker)
        assertEquals(L10n.tr("电脑处于锁屏或安全桌面，需以管理员安装系统服务"), winServiceBlocker!!.title)
        assertNull(winServiceBlocker.detail)

        val macDeniedState = legacyWinDeniedState.copy(platform = "darwin")
        val macBlocker = resolveRemoteDesktopBlocker(
            connected = true,
            supported = true,
            negotiating = false,
            ui = RemoteDesktopUiState(hostState = macDeniedState, endedReason = "permission_denied"),
        )
        assertNotNull(macBlocker)
        assertEquals(L10n.tr("需要在电脑系统设置中授予屏幕录制权限"), macBlocker!!.title)
    }

    @Test
    fun `same-host dual-port STUN classifies ADM as easy_sym delta 0 while preserving 5G APDM and stepped Short-TTL`() {
        val admResult = classifyMobileStunSamples(
            samples = listOf(
                "218.194.32.101" to 21_000,
                "218.194.32.101" to 34_800,
                "218.194.32.101" to 41_200,
                "218.194.32.101" to 41_200,
            ),
            serverKeys = listOf(
                "t0|stun.miwifi.com:3478",
                "t0|stun.chat.bilibili.com:3478",
                "t1|mcp.orbising.com:34780",
                "t1|mcp.orbising.com:34781",
            ),
        )
        assertEquals("easy_sym" to 0, admResult)

        val cm5gApdmResult = classifyMobileStunSamples(
            samples = listOf(
                "39.144.137.197" to 29_885,
                "39.144.137.197" to 15_051,
                "39.144.137.197" to 27_005,
                "39.144.137.197" to 27_006,
            ),
            serverKeys = listOf(
                "t0|stun.miwifi.com:3478",
                "t0|stun.chat.bilibili.com:3478",
                "t1|mcp.orbising.com:34780",
                "t1|mcp.orbising.com:34781",
            ),
        )
        assertEquals("hard_sym" to null, cm5gApdmResult)

        assertEquals(3, mobileBirthdayOpenerTtlForStage("wave1", useShortTtl = true))
        assertEquals(5, mobileBirthdayOpenerTtlForStage("wave2", useShortTtl = true))
        assertEquals(7, mobileBirthdayOpenerTtlForStage("refresh", refreshPass = 1, useShortTtl = true))
        assertEquals(64, mobileBirthdayOpenerTtlForStage("refresh", refreshPass = 2, useShortTtl = true))
        assertEquals(64, mobileBirthdayOpenerTtlForStage("wave1", useShortTtl = false))

        // Multi-WAN CGNAT pool rotation ([IP_A:30000, IP_B:46000, IP_A:30001]) MUST falsify to hard_sym (never easy_sym +1!)
        val multiWanApdm = classifyMobileStunSamples(
            samples = listOf(
                "218.194.32.101" to 30_000,
                "218.194.32.102" to 46_000,
                "218.194.32.101" to 30_001,
                "218.194.32.102" to 47_005,
            ),
        )
        assertEquals("hard_sym" to null, multiWanApdm)

        // Mixed small + large jump on same IP MUST falsify to hard_sym
        val mixedJump = classifyMobileStunSamples(
            samples = listOf(
                "218.194.32.101" to 30_000,
                "218.194.32.101" to 30_002,
                "218.194.32.101" to 45_120,
            ),
        )
        assertEquals("hard_sym" to null, mixedJump)

        // Clash/Mihomo 28.0.0.0/8 Fake-IP MUST be rejected identically to 198.18.0.0/15
        assertNull(classifyRemoteDesktopUdpIpv4("28.0.0.1"))
        assertNull(classifyRemoteDesktopUdpIpv4("28.255.1.9"))
        assertNull(classifyRemoteDesktopUdpIpv4("198.18.0.1"))
        assertEquals(3, classifyRemoteDesktopUdpIpv4("100.64.12.34"))
    }

    // ADR-0157 + ADR-0064: HEVC (`codec=3`), `csd-0` VPS+SPS+PPS extraction, multi-packet NACK (>16 slices),
    // and strict v0.1.37 Host wire gating for `preferredCodecs` and `velocityX`/`velocityY`.
    @Test
    fun hevcFramingMultiPacketNackAndCapabilityGatedMomentumWireCompatibility() {
        // 1. ORBD binary codec=3 ("hevc") round-trip + Annex-B VPS(32)+SPS(33)+PPS(34) csd-0 extraction
        val annexB = byteArrayOf(
            0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0C, 0x01, // VPS (type 32: 0x40 >> 1 = 32)
            0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x60.toByte(), // SPS (type 33: 0x42 >> 1 = 33)
            0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xC1.toByte(), // PPS (type 34: 0x44 >> 1 = 34)
            0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xAF.toByte(), 0x55, // IDR_W_RADL (type 19: 0x26 >> 1 = 19)
        )
        val csd0 = extractHevcCodecConfig(annexB)
        assertNotNull(csd0)
        assertArrayEquals(annexB.copyOfRange(0, 8 + 8 + 7), csd0)

        val hevcFrame = RemoteDesktopMediaFrame(
            codec = "hevc",
            keyframe = true,
            width = 1170,
            height = 2532,
            scalePercent = 300,
            seq = 77L,
            timestampMs = 1_234L,
            data = annexB,
        )
        val encodedOrbd = encodeRemoteDesktopMediaFrame(hevcFrame)
        assertEquals(3, encodedOrbd[4].toInt() and 0xFF)
        assertEquals(hevcFrame, decodeRemoteDesktopMediaFrame(encodedOrbd))
        assertEquals("HEVC", RemoteDesktopUiState(activeCodec = "hevc").effectiveCodecLabel)

        // 2. Multi-packet NACK: burst drop of 28 slices (> ORBU_MAX_NACK_ENTRIES=16) drains in one pass
        //    and chunks cleanly into 16 + 12 valid ORBU kind=5 NACK datagrams.
        val reassembler = OrbuFrameReassembler()
        val totalChunks = 40
        for (idx in listOf(0, 39) + (1..10).toList()) {
            reassembler.offer(
                chunk = OrbuDecodedPacket.MediaChunk(
                    frameSeq = 500L,
                    chunkIdx = idx,
                    chunkCount = totalChunks,
                    payload = if (idx == 0) encodedOrbd else byteArrayOf(idx.toByte()),
                ),
                nowMs = 1_000L,
            )
        }
        val drained = reassembler.drainPendingNacks(nowMs = 1_020L, minRetryGapMs = 20L, waitingForKeyframe = true)
        assertEquals(28, drained.size)
        val batches = drained.chunked(ORBU_MAX_NACK_ENTRIES)
        assertEquals(listOf(16, 12), batches.map { it.size })
        val nackKey = ByteArray(32) { 0x5A.toByte() }
        val tok = "hevc_multi_nack_tok".toByteArray(Charsets.UTF_8)
        for (batch in batches) {
            val pkt = encodeOrbuNackPacket(nackKey, tok, batch)
            assertTrue(pkt.size <= 1200)
            assertEquals(batch, decodeOrbuNackPacket(nackKey, tok, pkt))
        }

        // 3. ADR-0064 v0.1.37 capability gating:
        val legacyReady = buildJsonObject {
            put("hostFeatures", buildJsonArray {
                add("device.features")
                add(HOST_FEATURE_REMOTE_DESKTOP)
                add(HOST_FEATURE_DESKTOP_STAGE)
            })
            put("deviceFeatures", buildJsonArray {
                add(HOST_FEATURE_REMOTE_DESKTOP)
                add(HOST_FEATURE_DESKTOP_STAGE)
            })
        }
        assertFalse(HOST_FEATURE_DESKTOP_HEVC in deviceAgentFeatures(legacyReady))
        assertFalse(HOST_FEATURE_DESKTOP_MOMENTUM in deviceAgentFeatures(legacyReady))
        assertFalse(readyAdmitsDesktopHevc(legacyReady))
        assertFalse(readyAdmitsDesktopMomentum(legacyReady))

        val modernReady = buildJsonObject {
            put("hostFeatures", buildJsonArray {
                add("device.features")
                add(HOST_FEATURE_REMOTE_DESKTOP)
                add(HOST_FEATURE_DESKTOP_STAGE)
                add(HOST_FEATURE_DESKTOP_HEVC)
                add(HOST_FEATURE_DESKTOP_MOMENTUM)
            })
            put("deviceFeatures", buildJsonArray {
                add(HOST_FEATURE_REMOTE_DESKTOP)
                add(HOST_FEATURE_DESKTOP_STAGE)
                add(HOST_FEATURE_DESKTOP_HEVC)
                add(HOST_FEATURE_DESKTOP_MOMENTUM)
            })
        }
        assertTrue(HOST_FEATURE_DESKTOP_HEVC in deviceAgentFeatures(modernReady))
        assertTrue(HOST_FEATURE_DESKTOP_MOMENTUM in deviceAgentFeatures(modernReady))
        assertTrue(readyAdmitsDesktopHevc(modernReady))
        assertTrue(readyAdmitsDesktopMomentum(modernReady))

        // Mouse scroll omits velocityX/velocityY unless explicitly provided for negotiated hosts
        val legacyScroll = RemoteDesktopInputEvent.Mouse(
            action = "scroll",
            scrollX = 0.0,
            scrollY = -24.0,
            scrollPhase = "ended",
        ).toJsonObject()
        assertFalse("velocityX" in legacyScroll)
        assertFalse("velocityY" in legacyScroll)

        val momentumScroll = RemoteDesktopInputEvent.Mouse(
            action = "scroll",
            scrollX = 0.0,
            scrollY = -12.0,
            scrollPhase = "ended",
            velocityX = 0.0,
            velocityY = -3_200.0,
        ).toJsonObject()
        assertEquals(0.0, momentumScroll["velocityX"]!!.jsonPrimitive.double, 0.001)
        assertEquals(-3_200.0, momentumScroll["velocityY"]!!.jsonPrimitive.double, 0.001)

        // Controller sends ["h264", "jpeg"] to legacy Host and ["hevc", "h264"] when negotiated + HW supported
        val sentPayloads = java.util.Collections.synchronizedList(ArrayList<JsonObject>())
        val startLatch = CountDownLatch(3)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = RemoteDesktopController(
            scope = scope,
            hostId = "host-hevc-test",
            sendControl = { payload ->
                sentPayloads.add(payload)
                if (payload["type"]?.jsonPrimitive?.content == "host.desktop.start") {
                    startLatch.countDown()
                }
                true
            },
            isReady = { true },
            hardwareHevcDecoderSupportedProvider = { true },
        )
        try {
            controller.startOrResumeSession()
            val deadline1 = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
            while (System.nanoTime() < deadline1 && sentPayloads.none { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }) {
                Thread.sleep(10)
            }
            val legacyStart = sentPayloads.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertEquals(
                listOf("h264", "jpeg"),
                legacyStart["preferredCodecs"]!!.jsonArray.map { it.jsonPrimitive.content },
            )

            controller.setHevcFeatureNegotiated(true)
            controller.setMomentumFeatureNegotiated(true)
            controller.startOrResumeSession()
            val deadline2 = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
            while (
                System.nanoTime() < deadline2 &&
                sentPayloads.count { it["type"]?.jsonPrimitive?.content == "host.desktop.start" } < 2
            ) {
                Thread.sleep(10)
            }
            val hevcStart = sentPayloads.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertEquals(
                listOf("hevc", "h264"),
                hevcStart["preferredCodecs"]!!.jsonArray.map { it.jsonPrimitive.content },
            )

            // Transient in-lease transport rehandshake (e.g. sleep/wake reconnect before fresh start) preserves
            // lease-scoped HEVC & momentum capabilities symmetrically with stageNegotiated until device.ready updates them.
            controller.onTransportRehandshaking()
            assertTrue(controller.uiState.value.hevcNegotiated)
            assertTrue(controller.uiState.value.momentumNegotiated)
            controller.stopSession(sendStop = false, preservePreferences = true)
            controller.startOrResumeSession()
            assertTrue(startLatch.await(2, TimeUnit.SECONDS))
            val wakeHevcStart = sentPayloads.last { it["type"]?.jsonPrimitive?.content == "host.desktop.start" }
            assertEquals(
                listOf("hevc", "h264"),
                wakeHevcStart["preferredCodecs"]!!.jsonArray.map { it.jsonPrimitive.content },
            )

            // Authoritative device.ready from a legacy v0.1.37 Host or terminal connection reset clears both back to false
            controller.setHevcFeatureNegotiated(readyAdmitsDesktopHevc(legacyReady))
            controller.setMomentumFeatureNegotiated(readyAdmitsDesktopMomentum(legacyReady))
            assertFalse(controller.uiState.value.hevcNegotiated)
            assertFalse(controller.uiState.value.momentumNegotiated)

            controller.setHevcFeatureNegotiated(true)
            controller.setMomentumFeatureNegotiated(true)
            controller.onConnectionReset()
            assertFalse(controller.uiState.value.hevcNegotiated)
            assertFalse(controller.uiState.value.momentumNegotiated)
        } finally {
            controller.stopSession(sendStop = false)
            scope.cancel()
        }
    }

    private fun assertThrowsIllegalArg(block: () -> Unit) {
        var threw = false
        try {
            block()
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue("Expected IllegalArgumentException", threw)
    }
}
