package com.orbising.orbis

import java.util.concurrent.atomic.AtomicReference
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies ADR-0122 Android Session P2P KCP wire compatibility (`ikcp` 24-byte LE header vector),
 * 1-RTT fast retransmit on coalesced ACKs, heavy packet-loss/reordering stream delivery,
 * `ORBU kind=8` AES-256-GCM encryption/tamper rejection, feature negotiation, and status badges.
 */
class SessionP2pTransportTest {
    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    @Test
    fun emitsByteExactStandard24ByteLittleEndianIkcpSegmentsMatchingProtocolAndSwift() {
        val emitted = ArrayList<ByteArray>()
        val kcp = SessionP2pKcp(
            conv = 0x11223344,
            onOutput = { pkt -> emitted.add(pkt) },
        )
        kcp.send("hello".toByteArray(Charsets.UTF_8), 0x01020304L)
        assertEquals(1, emitted.size)
        assertEquals(
            "44332211" +
                "51" +
                "00" +
                "0001" +
                "04030201" +
                "00000000" +
                "00000000" +
                "05000000" +
                "68656c6c6f",
            emitted[0].toHex(),
        )
    }

    @Test
    fun triggersOneRttFastRetransmitOnCoalescedAcksAndRecoversExactStream() {
        val aToB = ArrayList<ByteArray>()
        val bToA = ArrayList<ByteArray>()
        val a = SessionP2pKcp(conv = 0x99887766.toInt(), onOutput = { aToB.add(it) })
        val b = SessionP2pKcp(conv = 0x99887766.toInt(), onOutput = { bToA.add(it) })

        for (i in 0 until 4) {
            a.send(ByteArray(SESSION_P2P_KCP_DEFAULT_MSS) { (0x41 + i).toByte() })
        }
        a.flush(100L)
        assertEquals(4, aToB.size)

        // Drop sn=0; deliver sn=1, 2, 3 to B at t=110ms
        b.input(aToB[1], 110L)
        b.input(aToB[2], 110L)
        b.input(aToB[3], 110L)
        assertEquals(0, b.readableBytes)
        b.flush(110L)
        assertEquals(1, bToA.size) // coalesced ACK packet
        aToB.clear()

        // A receives coalesced ACK at t=120ms -> immediate fast retransmit of sn=0
        a.input(bToA[0], 120L)
        bToA.clear()
        a.flush(120L)
        assertEquals(1, aToB.size)
        assertEquals(1, a.retransmitCount)

        b.input(aToB[0], 130L)
        val received = b.recv()
        assertNotNull(received)
        assertEquals(4 * SESSION_P2P_KCP_DEFAULT_MSS, received!!.size)
        for (i in 0 until 4) {
            assertEquals((0x41 + i).toByte(), received[i * SESSION_P2P_KCP_DEFAULT_MSS])
        }
        b.flush(130L)
        a.input(bToA[0], 140L)
        assertEquals(0, a.pendingBytes)
        assertFalse(a.hasPendingWork())
    }

    @Test
    fun deliversMultiFrameStreamIntactUnderHeavyPacketLossAndReordering() {
        data class InFlight(val deliverAt: Long, val toB: Boolean, val bytes: ByteArray)
        var nowMs = 1_000L
        var rng = 0x2468ACE1L
        fun nextRand(): Double {
            rng = (rng * 1664525L + 1013904223L) and 0xFFFFFFFFL
            return rng.toDouble() / 4294967296.0
        }

        val wire = ArrayList<InFlight>()
        fun sendWire(toB: Boolean, pkt: ByteArray) {
            if (nextRand() < 0.12) return // 12% packet loss
            val jitter = if (nextRand() < 0.35) (8 + (nextRand() * 20).toLong()) else (nextRand() * 3).toLong()
            wire.add(InFlight(nowMs + 10 + jitter, toB, pkt))
        }

        val sender = SessionP2pKcp(conv = 0x20261220, onOutput = { sendWire(true, it) })
        val receiver = SessionP2pKcp(conv = 0x20261220, onOutput = { sendWire(false, it) })
        val decoder = SessionP2pFrameDecoder()
        val expected = ArrayList<String>()
        for (i in 0 until 60) {
            val frame = "{\"type\":\"v2.frame\",\"seq\":$i,\"body\":\"${"k".repeat(4200)}\"}"
            expected.add(frame)
            sender.send(encodeSessionP2pLengthPrefixedFrame(frame))
        }

        val actual = ArrayList<String>()
        while (actual.size < expected.size && nowMs < 30_000L) {
            nowMs += 5L
            wire.sortBy { it.deliverAt }
            while (wire.isNotEmpty() && wire[0].deliverAt <= nowMs) {
                val item = wire.removeAt(0)
                if (item.toB) {
                    receiver.input(item.bytes, nowMs)
                    val stream = receiver.recv()
                    if (stream != null) {
                        actual.addAll(decoder.push(stream))
                    }
                } else {
                    sender.input(item.bytes, nowMs)
                }
            }
            if (sender.hasPendingWork()) sender.flush(nowMs)
            if (receiver.hasPendingWork()) receiver.flush(nowMs)
        }
        assertEquals(expected, actual)
    }

    @Test
    fun encryptsAndAuthenticatesOrbuKind8KcpDatagramsAndNegotiatesFeature() {
        val key = ByteArray(32) { (it + 7).toByte() }
        val payload = ByteArray(64) { (it xor 0x5A).toByte() }
        val encoded = encodeOrbuKcpPacket(key, payload)
        assertEquals(ORBU_KIND_KCP, encoded[4].toInt() and 0xFF)
        val decoded = decodeOrbuPacket(key, encoded) as? OrbuDecodedPacket.Kcp
        assertNotNull(decoded)
        assertArrayEquals(payload, decoded!!.compoundKcp)

        // Tamper with ciphertext byte -> AEAD tag check rejects cleanly
        encoded[encoded.size - 5] = (encoded[encoded.size - 5].toInt() xor 0xFF).toByte()
        assertNull(decodeOrbuPacket(key, encoded))

        // Feature negotiation & connection status display
        val ready = buildJsonObject {
            put("dshDesktop", kotlinx.serialization.json.JsonNull)
            put(
                "hostFeatures",
                buildJsonArray {
                    add(JsonPrimitive("device.features"))
                    add(JsonPrimitive(HOST_FEATURE_SESSION_P2P))
                },
            )
        }
        assertTrue(HOST_FEATURE_SESSION_P2P in requestedAgentFeatures(ready))

        val p2pState = RemoteState(
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            path = "p2p",
            pathRttMs = 11L,
        )
        assertEquals("P2P", transportPathLabel("p2p"))
        assertEquals(StatusTone.Good, connectionMethodTone(p2pState))
        assertEquals("KCP", connectionProtocolText(p2pState))
    }

    @Test
    fun liveMultiMachineKotlinRelayClientToWindowsHostP2pKcp() {
        val cfgPath = System.getenv("ORBIS_LIVE_P2P_CONFIG")
        org.junit.Assume.assumeTrue("Set ORBIS_LIVE_P2P_CONFIG for live multi-machine P2P test", !cfgPath.isNullOrBlank())

        val json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
        val cfg = json.parseToJsonElement(java.io.File(cfgPath!!).readText()).jsonObject
        val mccHost = cfg["mccHost"]!!.let { (it as JsonPrimitive).content }
        val mccCtrlPort = cfg["mccCtrlPort"]!!.let { (it as JsonPrimitive).content.toInt() }
        val winHost = cfg["winHost"]!!.let { (it as JsonPrimitive).content }
        val winCtrlPort = cfg["winCtrlPort"]!!.let { (it as JsonPrimitive).content.toInt() }

        val http = okhttp3.OkHttpClient.Builder()
            .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
            .readTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
            .build()

        fun httpCall(host: String, port: Int, path: String, bodyJson: String? = null): JsonObject {
            val url = okhttp3.HttpUrl.Builder()
                .scheme("http")
                .host(host)
                .port(port)
                .encodedPath(path.substringBefore("?"))
                .encodedQuery(path.substringAfter("?", "").ifEmpty { null })
                .build()
            val reqBuilder = okhttp3.Request.Builder().url(url)
            if (bodyJson != null) {
                val media = "application/json; charset=utf-8".toMediaType()
                reqBuilder.post(bodyJson.toRequestBody(media))
            }
            http.newCall(reqBuilder.build()).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                assertTrue("HTTP $path failed: $text", resp.isSuccessful)
                return json.parseToJsonElement(text).jsonObject
            }
        }

        val winInfo = httpCall(winHost, winCtrlPort, "/identity")
        val hostId = (winInfo["hostId"] as JsonPrimitive).content
        val pskB64 = (winInfo["psks"]!!.jsonObject["phone-kotlin"] as JsonPrimitive).content
        val psk = java.util.Base64.getUrlDecoder().decode(pskB64)

        val relayInit = httpCall(mccHost, mccCtrlPort, "/relay/init", """{"hostId":"$hostId"}""")
        val relayUrl = (relayInit["relayUrl"] as JsonPrimitive).content

        httpCall(
            winHost,
            winCtrlPort,
            "/configure",
            """{"relayUrl":"$relayUrl","lanEnabled":false,"interfaceProfile":"all","bindAddress":"0.0.0.0","bindAddress6":"::","enableIpv6":true,"stunServers":[{"host":"$mccHost","port":34780},{"host":"$mccHost","port":34781}]}""",
        )

        val client = RelayClient(http)
        val currentPath = AtomicReference<String?>(null)
        val burstQueue = java.util.concurrent.LinkedBlockingQueue<JsonObject>()
        client.onPathChanged = { path, _ -> currentPath.set(path) }

        val tStartNs = System.nanoTime()
        try {
            client.connect(
                DeviceCredential(relayUrl, "phone-kotlin", "cred-phone-kotlin"),
                onMessage = { text: String, _: String? ->
                    val obj = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull() ?: return@connect
                    val type = (obj["type"] as? JsonPrimitive)?.content
                    if (type == "device.ready") {
                        val devFeatures = (obj["deviceFeatures"] as? JsonArray)
                            ?.mapNotNull { (it as? JsonPrimitive)?.content }
                            .orEmpty()
                        if (HOST_FEATURE_SESSION_P2P !in devFeatures) {
                            val req = requestedAgentFeatures(obj)
                            client.sendDeviceMessage(
                                buildJsonObject {
                                    put("type", "device.features")
                                    put("protocolVersion", PROTOCOL_VERSION)
                                    put("features", buildJsonArray { req.forEach { add(JsonPrimitive(it)) } })
                                },
                            )
                        }
                    } else if (type == "p2p.live.bulk_sync") {
                        burstQueue.offer(obj)
                    }
                },
                onBinaryMessage = {},
                onOpen = {},
                onClosed = {},
                e2eOptions = E2eConnectOptions(
                    hostId = hostId,
                    deviceId = "phone-kotlin",
                    deviceKeyPair = X25519KeyPair.generate(),
                    pskRoot = psk,
                ),
            )

            // 1. Wait for RelayClient + SessionP2pTransport to punch and upgrade to `"p2p"`!
            val deadline1 = System.nanoTime() + 8_000_000_000L
            while (currentPath.get() != "p2p" && System.nanoTime() < deadline1) {
                Thread.sleep(25)
            }
            assertEquals("p2p", currentPath.get())
            val upgradeMs = (System.nanoTime() - tStartNs) / 1_000_000.0

            // 2. Receive 256 KiB multi-piece burst over P2P KCP and verify SHA-256!
            val tBurstNs = System.nanoTime()
            val burstResp = httpCall(
                winHost,
                winCtrlPort,
                "/burst",
                """{"deviceId":"phone-kotlin","sizeBytes":262144,"burstId":"kotlin-live-256k","channel":"msg"}""",
            )
            val expectedSha = (burstResp["sha256"] as JsonPrimitive).content
            val delivered = burstQueue.poll(8, java.util.concurrent.TimeUnit.SECONDS)
            assertNotNull("Timed out waiting for 256 KiB P2P burst on Kotlin client", delivered)
            val blob = (delivered!!["blob"] as JsonPrimitive).content
            val actualSha = java.security.MessageDigest.getInstance("SHA-256")
                .digest(blob.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
            assertEquals(expectedSha, actualSha)
            val transferMs = (System.nanoTime() - tBurstNs) / 1_000_000.0

            // 3. Foreground -> Background (`setForegroundActive(false)`) -> immediate Relay fallback!
            val tBgNs = System.nanoTime()
            client.setForegroundActive(false)
            val deadline3 = System.nanoTime() + 3_000_000_000L
            while (currentPath.get() != "relay" && System.nanoTime() < deadline3) {
                Thread.sleep(20)
            }
            assertEquals("relay", currentPath.get())
            val bgFallbackMs = (System.nanoTime() - tBgNs) / 1_000_000.0

            // 4. Background -> Foreground (`setForegroundActive(true)`) -> automatic re-punch to `"p2p"`!
            val tFgNs = System.nanoTime()
            client.setForegroundActive(true)
            val deadline4 = System.nanoTime() + 8_000_000_000L
            while (currentPath.get() != "p2p" && System.nanoTime() < deadline4) {
                Thread.sleep(25)
            }
            assertEquals("p2p", currentPath.get())
            val fgRepunchMs = (System.nanoTime() - tFgNs) / 1_000_000.0

            println(
                "KOTLIN_LIVE_P2P_RESULT upgradeMs=%.1f transfer256KMs=%.1f bgFallbackMs=%.1f fgRepunchMs=%.1f".format(
                    upgradeMs,
                    transferMs,
                    bgFallbackMs,
                    fgRepunchMs,
                ),
            )
        } finally {
            client.disconnect()
        }
    }

    @Test(timeout = 10_000)
    fun setForegroundActiveAndOutboundSendDoNotBlockUiThreadWhileRelayLockIsHeld() {
        val enteredRelayLock = java.util.concurrent.CountDownLatch(1)
        val releaseRelayLock = java.util.concurrent.CountDownLatch(1)
        val listenerRef = AtomicReference<RelaySocketListener?>()
        val connectionRef = AtomicReference<RelaySocketConnection?>()

        val client = RelayClient(
            socketFactory = { _, listener ->
                object : RelaySocketConnection {
                    override fun start() {
                        connectionRef.set(this)
                        listenerRef.set(listener)
                        listener.onOpen(this)
                    }
                    override fun queueSize(): Long = 0L
                    override fun send(text: String): Boolean = true
                    override fun close(code: Int, reason: String?): Boolean = true
                    override fun cancel() {}
                }
            },
        )

        try {
            client.connect(
                device = DeviceCredential(
                    relayUrl = "wss://relay.example.test",
                    deviceId = "dev-ui-lock",
                    credential = "cred",
                ),
                onMessage = { text, _ ->
                    if (text.contains("block_inside_relay_lock")) {
                        enteredRelayLock.countDown()
                        releaseRelayLock.await(3, java.util.concurrent.TimeUnit.SECONDS)
                    }
                },
                onOpen = {},
                onClosed = {},
                e2eOptions = E2eConnectOptions(
                    hostId = "host-ui-lock",
                    deviceId = "dev-ui-lock",
                    deviceKeyPair = X25519KeyPair.generate(),
                    pskRoot = ByteArray(32) { 7 },
                ),
            )

            val readerThread = Thread {
                listenerRef.get()!!.onMessage(
                    connectionRef.get()!!,
                    """{"type":"block_inside_relay_lock"}""",
                )
            }.apply { isDaemon = true; start() }

            assertTrue("Background reader did not enter relayLock", enteredRelayLock.await(2, java.util.concurrent.TimeUnit.SECONDS))

            val t0 = System.nanoTime()
            client.setForegroundActive(false)
            client.setForegroundActive(true)
            val e2eReady = client.hasE2eChannel()
            val queued = client.sendDeviceMessage(
                buildJsonObject {
                    put("type", "agent.state.request")
                    put("protocolVersion", PROTOCOL_VERSION)
                },
            )
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L

            assertFalse(e2eReady)
            assertTrue("Expected pre-bootstrap message to queue without blocking on relayLock", queued)
            assertTrue("UI lifecycle/send blocked on relayLock for ${elapsedMs}ms", elapsedMs < 250L)

            releaseRelayLock.countDown()
            readerThread.join(2_000)
        } finally {
            releaseRelayLock.countDown()
            client.disconnect()
        }
    }

    @Test(timeout = 15_000)
    fun concurrentLanCallbacksAndForegroundTogglesNeverDeadlock() {
        val psk = ByteArray(32) { (it + 3).toByte() }
        val hostId = "host-lan-race"
        val deviceId = "dev-lan-race"

        val server = okhttp3.mockwebserver.MockWebServer()
        server.start()
        val port = server.port

        val lanReadyCount = java.util.concurrent.atomic.AtomicInteger(0)
        // Enqueue multiple WebSocket upgrades that genuinely complete HS2 -> onReady(), send encrypted device.ready -> handlePathControl(), and close -> onDown()
        repeat(8) {
            server.enqueue(
                okhttp3.mockwebserver.MockResponse().withWebSocketUpgrade(
                    object : okhttp3.WebSocketListener() {
                        override fun onMessage(webSocket: okhttp3.WebSocket, text: String) {
                            runCatching {
                                val v2 = E2eJson.decode<V2Frame>(text, "v2.frame") ?: return
                                if (v2.envelope.hdr.k == "hs") {
                                    val hello = PlaintextEnvelope.read<HandshakeHello>(v2.envelope, "hs")
                                    if (hello.type == "hs1") {
                                        val devPub = Crypto.fromBase64UrlFixed(hello.ePubD, Crypto.X25519_KEY_BYTES, "ePubD")
                                        val hostKp = X25519KeyPair.generate()
                                        val shared = Crypto.deriveSharedSecret(hostKp.privateRaw, devPub)
                                        val keys = HandshakeE2e.deriveSessionKeys(shared, psk, hostKp.publicRaw, devPub)
                                        val macH = HandshakeE2e.handshakeMacFromHost(keys, hostKp.publicRaw, devPub)
                                        val hs2Env = PlaintextEnvelope.build(
                                            "hs",
                                            room = hostId,
                                            from = hostId,
                                            to = deviceId,
                                            body = HandshakeAcceptBody("hs2", Crypto.toBase64Url(hostKp.publicRaw), Crypto.toBase64Url(macH)),
                                        )
                                        webSocket.send(E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, hs2Env)))
                                        val hostChan = E2eChannel(keys, E2eChannel.ROLE_HOST)
                                        val readyJson = buildJsonObject {
                                            put("type", "device.ready")
                                            put("protocolVersion", PROTOCOL_VERSION)
                                            put("deviceId", deviceId)
                                            put("hostFeatures", buildJsonArray { add(JsonPrimitive(HOST_FEATURE_SESSION_P2P)) })
                                            put("deviceFeatures", buildJsonArray { add(JsonPrimitive(HOST_FEATURE_SESSION_P2P)) })
                                        }.toString().toByteArray(Charsets.UTF_8)
                                        val readyEnv = hostChan.seal("data", hostId, hostId, deviceId, readyJson, "ctl")
                                        webSocket.send(E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, readyEnv)))
                                        lanReadyCount.incrementAndGet()
                                        Thread.sleep(5)
                                        webSocket.close(1001, "flap")
                                    }
                                }
                            }
                        }
                    },
                ),
            )
        }

        val client = RelayClient(
            socketFactory = { _, listener ->
                object : RelaySocketConnection {
                    override fun start() { listener.onOpen(this) }
                    override fun queueSize(): Long = 0L
                    override fun send(text: String): Boolean = true
                    override fun close(code: Int, reason: String?): Boolean = true
                    override fun cancel() {}
                }
            },
        )

        try {
            client.connect(
                device = DeviceCredential(
                    relayUrl = "wss://relay.example.test",
                    deviceId = deviceId,
                    credential = "cred",
                ),
                onMessage = { _, _ -> },
                onOpen = {},
                onClosed = {},
                e2eOptions = E2eConnectOptions(
                    hostId = hostId,
                    deviceId = deviceId,
                    deviceKeyPair = X25519KeyPair.generate(),
                    pskRoot = psk,
                    lanEndpoints = listOf(LanEndpoint("127.0.0.1", port)),
                ),
            )

            val done = java.util.concurrent.CountDownLatch(2)
            val errRef = AtomicReference<Throwable?>(null)
            repeat(2) { worker ->
                Thread {
                    try {
                        repeat(120) { i ->
                            client.setForegroundActive((i + worker) % 2 == 0)
                            client.hasE2eChannel()
                            client.sendDeviceMessage(
                                buildJsonObject {
                                    put("type", "host.bot.read")
                                    put("protocolVersion", PROTOCOL_VERSION)
                                },
                            )
                            if (i % 10 == 0) Thread.sleep(2)
                        }
                    } catch (t: Throwable) {
                        errRef.compareAndSet(null, t)
                    } finally {
                        done.countDown()
                    }
                }.apply { isDaemon = true; start() }
            }

            assertTrue("Concurrent LAN + foreground toggle deadlocked!", done.await(8, java.util.concurrent.TimeUnit.SECONDS))
            assertNull(errRef.get())
            assertTrue("Expected LAN MockWebServer to complete at least one HS2/ready/down cycle", lanReadyCount.get() >= 1)
        } finally {
            client.disconnect()
            runCatching { server.shutdown() }
        }
    }

    @Test
    fun uplinkStallTrackerFailsOverAt2400msDespiteContinuousInboundStreaming() {
        val tracker = SessionP2pOutboundStallTracker()
        val kcp = SessionP2pKcp(conv = 0x22446688) {}

        // 1. Send 2,200B payload at locked 1164B KCP MTU (1200B ORBU UDP baseline)
        kcp.send(ByteArray(2_200) { (it and 0xFF).toByte() }, nowMs = 1_000L)
        assertEquals(0, kcp.sndUna)
        assertEquals(
            SessionP2pStallAction.NONE,
            tracker.evaluate(
                pendingBytes = kcp.pendingBytes,
                sndUna = kcp.sndUna,
                nowMs = 1_000L,
            ),
        )

        // 2. Host keeps streaming inbound packets every 100ms, while uplink ACKs fail to advance sndUna
        for (tickMs in 1_100L..3_300L step 200L) {
            tracker.noteInboundProgress(
                pendingBytes = kcp.pendingBytes,
                sndUna = 0,
                nowMs = tickMs,
            )
            assertEquals(
                SessionP2pStallAction.NONE,
                tracker.evaluate(
                    pendingBytes = kcp.pendingBytes,
                    sndUna = kcp.sndUna,
                    nowMs = tickMs,
                ),
            )
        }

        // 3. At +2,400ms (`3_400L`), fails over cleanly to Relay instead of waiting 26.9s for deadLink=20
        assertEquals(
            SessionP2pStallAction.FAIL_ACTIVE_STALL,
            tracker.evaluate(
                pendingBytes = kcp.pendingBytes,
                sndUna = kcp.sndUna,
                nowMs = 3_400L,
            ),
        )

        // 4. Real sndUna ACK progress resets the stall window cleanly
        tracker.reset()
        assertEquals(SessionP2pStallAction.NONE, tracker.evaluate(320, sndUna = 5, nowMs = 5_000L))
        tracker.noteInboundProgress(pendingBytes = 320, sndUna = 6, nowMs = 6_500L)
        assertEquals(SessionP2pStallAction.NONE, tracker.evaluate(320, sndUna = 6, nowMs = 7_500L))
        tracker.noteInboundProgress(pendingBytes = 320, sndUna = 6, nowMs = 8_200L)
        assertEquals(SessionP2pStallAction.FAIL_ACTIVE_STALL, tracker.evaluate(320, sndUna = 6, nowMs = 8_900L))
    }

    @Test(timeout = 12_000)
    fun realUdpUplinkBlackholeFailsOverAt2400msWhileHostStreamsAndTricklePreservesActivePeer() {
        val hostId = "host-uplink-stall"
        val deviceId = "dev-uplink-stall"
        val psk = ByteArray(32) { (it * 7 + 9).toByte() }
        val udpRawKey = ByteArray(32) { (it * 13 + 3).toByte() }
        val udpKeyB64 = Crypto.toBase64Url(udpRawKey)
        val udpToken = "uplink_stall_blackhole_tok"
        val tokBytes = udpToken.toByteArray(Charsets.UTF_8)
        val conv = 0x31415926

        val hostSock = java.net.DatagramSocket(0, java.net.InetAddress.getByName("127.0.0.1"))
        hostSock.soTimeout = 100
        val hostPort = hostSock.localPort

        val readyLatch = java.util.concurrent.CountDownLatch(1)
        val downLatch = java.util.concurrent.CountDownLatch(1)
        val dropUplinkKcp = java.util.concurrent.atomic.AtomicBoolean(false)
        val closeReasons = java.util.concurrent.CopyOnWriteArrayList<String>()

        val transport = SessionP2pTransport(
            hostId = hostId,
            deviceId = deviceId,
            pskRoot = psk,
            relayUrl = null,
            sendRelaySignaling = { msg ->
                if (msg["type"]?.toString()?.contains("host.p2p.close") == true) {
                    closeReasons.add(msg["reason"]?.toString().orEmpty())
                }
            },
            onPlaintext = { _, _ -> },
            onBinary = {},
            onReady = { readyLatch.countDown() },
            onDown = { downLatch.countDown() },
            trace = {},
        )

        val hostRunning = java.util.concurrent.atomic.AtomicBoolean(true)
        val peerAddrRef = AtomicReference<java.net.SocketAddress?>(null)
        val hostChanRef = AtomicReference<E2eChannel?>(null)
        val hostPieces = EnvelopeReassembler { _, _ -> }
        val hostFrameDec = SessionP2pFrameDecoder()
        val hostReceivedAfterTrickle = java.util.concurrent.CountDownLatch(1)
        val hostKcp = SessionP2pKcp(
            conv = conv,
            onOutput = { compound ->
                val target = peerAddrRef.get() ?: return@SessionP2pKcp
                val pkt = encodeOrbuKcpPacket(udpRawKey, compound)
                runCatching { hostSock.send(java.net.DatagramPacket(pkt, pkt.size, target)) }
            },
        )

        val hostWorker = Thread {
            val buf = ByteArray(2048)
            var lastStreamAt = System.nanoTime() / 1_000_000L
            var streamIdx = 0
            var devPubSaved: ByteArray? = null
            var hostPubSaved: ByteArray? = null
            var keysSaved: SessionKeys? = null
            while (hostRunning.get()) {
                val now = System.nanoTime() / 1_000_000L
                val dp = java.net.DatagramPacket(buf, buf.size)
                val gotPacket = runCatching {
                    hostSock.receive(dp)
                    true
                }.getOrDefault(false)

                if (gotPacket) {
                    peerAddrRef.set(dp.socketAddress)
                    val copy = buf.copyOf(dp.length)
                    when (val dec = decodeOrbuPacket(udpRawKey, copy)) {
                        is OrbuDecodedPacket.Control -> {
                            if (dec.kind == ORBU_KIND_PROBE && dec.plaintext.size >= tokBytes.size + 4) {
                                val pongPlain = dec.plaintext.copyOfRange(0, tokBytes.size + 4)
                                val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, udpRawKey, pongPlain)
                                runCatching { hostSock.send(java.net.DatagramPacket(pong, pong.size, dp.socketAddress)) }
                            }
                        }
                        is OrbuDecodedPacket.Kcp -> {
                            if (dropUplinkKcp.get()) continue
                            synchronized(hostKcp) {
                                if (hostKcp.input(dec.compoundKcp, now)) {
                                    val ordered = hostKcp.recv()
                                    val frames = if (ordered != null) hostFrameDec.push(ordered) else emptyList()
                                    for (rf in frames) {
                                        val v2 = E2eJson.decode<V2Frame>(rf, "v2.frame") ?: continue
                                        val env = hostPieces.accept(v2.envelope) ?: continue
                                        if (env.hdr.k == "hs") {
                                            if (keysSaved == null) {
                                                val hello = PlaintextEnvelope.read<HandshakeHello>(env, "hs")
                                                if (hello.type == "hs1") {
                                                    val devPub = Crypto.fromBase64UrlFixed(hello.ePubD, Crypto.X25519_KEY_BYTES, "ePubD")
                                                    val hostKp = X25519KeyPair.generate()
                                                    val shared = Crypto.deriveSharedSecret(hostKp.privateRaw, devPub)
                                                    val keys = HandshakeE2e.deriveSessionKeys(shared, psk, hostKp.publicRaw, devPub)
                                                    devPubSaved = devPub
                                                    hostPubSaved = hostKp.publicRaw
                                                    keysSaved = keys
                                                    val macH = HandshakeE2e.handshakeMacFromHost(keys, hostKp.publicRaw, devPub)
                                                    val hs2Env = PlaintextEnvelope.build(
                                                        "hs",
                                                        room = hostId,
                                                        from = hostId,
                                                        to = deviceId,
                                                        body = HandshakeAcceptBody("hs2", Crypto.toBase64Url(hostKp.publicRaw), Crypto.toBase64Url(macH)),
                                                    )
                                                    for (p in EnvelopePieces.fragment(hs2Env)) {
                                                        val txt = E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, p))
                                                        hostKcp.send(encodeSessionP2pLengthPrefixedFrame(txt), now)
                                                    }
                                                }
                                            } else if (hostChanRef.get() == null) {
                                                val confirm = PlaintextEnvelope.read<HandshakeConfirmBody>(env, "hs")
                                                val expectedMac = HandshakeE2e.handshakeMacFromDevice(keysSaved!!, hostPubSaved!!, devPubSaved!!)
                                                if (Crypto.constantTimeEqual(Crypto.fromBase64Url(confirm.macD, "macD"), expectedMac)) {
                                                    hostChanRef.set(E2eChannel(keysSaved!!, E2eChannel.ROLE_HOST))
                                                }
                                            }
                                        } else if (env.hdr.k == "data") {
                                            val chan = hostChanRef.get() ?: continue
                                            val opened = chan.open(env)?.toString(Charsets.UTF_8).orEmpty()
                                            if (opened.contains("after-trickle")) {
                                                hostReceivedAfterTrickle.countDown()
                                            }
                                        }
                                    }
                                    hostKcp.flush(now)
                                }
                            }
                        }
                        else -> Unit
                    }
                }

                // Continuously stream inbound Host->Phone KCP packets every 120ms during the uplink blackhole!
                val chan = hostChanRef.get()
                if (dropUplinkKcp.get() && chan != null && now - lastStreamAt >= 120L) {
                    lastStreamAt = now
                    streamIdx += 1
                    val streamBytes = """{"type":"agent.delta","seq":$streamIdx}""".toByteArray(Charsets.UTF_8)
                    val env = chan.seal("data", hostId, hostId, deviceId, streamBytes, "msg")
                    synchronized(hostKcp) {
                        for (p in EnvelopePieces.fragment(env)) {
                            val txt = E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, p))
                            hostKcp.send(encodeSessionP2pLengthPrefixedFrame(txt), now)
                        }
                        hostKcp.flush(now)
                    }
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            transport.start()
            transport.handleOffer(
                buildJsonObject {
                    put("type", "host.p2p.offer")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", transport.sessionId)
                    put("conv", conv)
                    put("sessionKey", udpKeyB64)
                    put("token", udpToken)
                    put(
                        "candidates",
                        buildJsonArray {
                            add(
                                buildJsonObject {
                                    put("address", "127.0.0.1")
                                    put("port", hostPort)
                                    put("family", "ipv4")
                                },
                            )
                        },
                    )
                },
            )

            assertTrue("Expected SessionP2pTransport handshake to become ready", readyLatch.await(4, java.util.concurrent.TimeUnit.SECONDS))

            // Verify trickle `host.p2p.candidates` on the active session preserves `verifiedPeer` without dropping KCP packets!
            transport.handleCandidates(
                buildJsonObject {
                    put("type", "host.p2p.candidates")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("sessionId", transport.sessionId)
                    put("natKind", "cone")
                    put(
                        "candidates",
                        buildJsonArray {
                            add(buildJsonObject { put("address", "127.0.0.1"); put("port", hostPort); put("family", "ipv4") })
                            add(buildJsonObject { put("address", "203.0.113.88"); put("port", 45123); put("family", "ipv4") })
                        },
                    )
                },
            )
            assertTrue(transport.sendPayload(buildJsonObject { put("type", "after-trickle") }))
            assertTrue("Expected immediate KCP delivery without peer reset after trickle candidates", hostReceivedAfterTrickle.await(1, java.util.concurrent.TimeUnit.SECONDS))

            // Activate asymmetric Phone->Host KCP uplink blackhole while Host streams inbound deltas every 120ms!
            dropUplinkKcp.set(true)
            val tBlackholeNs = System.nanoTime()
            val sent = transport.sendPayload(
                buildJsonObject {
                    put("type", "agent.prompt")
                    put("text", "X".repeat(2_400))
                },
            )
            assertTrue(sent)

            assertTrue(
                "Expected SessionP2pTransport to fail over in ~2.4s instead of freezing 26.9s while Host streamed inbound",
                downLatch.await(3_600, java.util.concurrent.TimeUnit.MILLISECONDS),
            )
            val failoverMs = (System.nanoTime() - tBlackholeNs) / 1_000_000L
            assertTrue("Expected failover between 2,200ms and 3,400ms, got ${failoverMs}ms", failoverMs in 2_200L..3_400L)
        } finally {
            hostRunning.set(false)
            transport.close(sendCloseNotice = false, reason = "test_cleanup")
            runCatching { hostSock.close() }
            hostWorker.join(1_000)
        }
    }

    @Test
    fun wireCloseReasonNormalizationAndPreReadyFailureNotifiesOnDown() {
        for (valid in listOf("background", "lan_ready", "disconnect", "replaced", "timeout")) {
            assertEquals(valid, normalizeSessionP2pWireCloseReason(valid))
        }
        for (internalReason in listOf("udp_liveness_timeout", "kcp_active_stall", "kcp_dead_link", "hs1_send_failed", "corrupt_kcp_stream")) {
            assertEquals("timeout", normalizeSessionP2pWireCloseReason(internalReason))
        }

        val closeReasons = java.util.concurrent.CopyOnWriteArrayList<String>()
        val downLatch = java.util.concurrent.CountDownLatch(1)
        val transport = SessionP2pTransport(
            hostId = "host-pre-ready-down",
            deviceId = "dev-pre-ready-down",
            pskRoot = ByteArray(32) { 5 },
            relayUrl = null,
            sendRelaySignaling = { msg ->
                if ((msg["type"] as? JsonPrimitive)?.content == "host.p2p.close") {
                    closeReasons.add((msg["reason"] as? JsonPrimitive)?.content.orEmpty())
                }
            },
            onPlaintext = { _, _ -> },
            onBinary = {},
            onReady = {},
            onDown = { downLatch.countDown() },
            trace = {},
        )
        // Close with `sendCloseNotice = true` before HS2/HS3 ready (simulating 6s handshake timeout):
        // MUST emit schema-valid `"timeout"` AND fire `onDown()` so RelayClient never retains a dead zombie `p2p`!
        transport.close(sendCloseNotice = true, reason = "hs1_send_failed")
        assertEquals(listOf("timeout"), closeReasons.toList())
        assertTrue("Expected onDown() to fire on pre-ready closeNotice failure", downLatch.await(1, java.util.concurrent.TimeUnit.SECONDS))
    }

    // The real RelayClient (including its ready/feature handshake) talks to the same
    // endpoint-filtering HostService fixture as Swift. No harness-sent control messages.
    @Test
    fun rehandshakeDeviceFeatureRouteRestoresOriginalKcp() {
        val repo = generateSequence(java.io.File(".").canonicalFile) { it.parentFile }
            .first { it.resolve("packages/host/src/session-p2p-rehandshake.fixture.mjs").isFile }
        org.junit.Assume.assumeTrue(repo.resolve("packages/host/dist/host-service.js").isFile)
        val process = ProcessBuilder("node", "packages/host/src/session-p2p-rehandshake.fixture.mjs")
            .directory(repo).redirectError(ProcessBuilder.Redirect.INHERIT).start()
        val output = process.inputStream.bufferedReader()
        val client = RelayClient()
        fun read(): JsonObject {
            val deadline = System.nanoTime() + 12_000_000_000L
            while (!output.ready() && process.isAlive && System.nanoTime() < deadline) Thread.sleep(20)
            assertTrue("Host reply missing: active=${client.activePath}", output.ready())
            return E2eJson.json.parseToJsonElement(output.readLine()).jsonObject
        }
        try {
            val setup = read()
            fun field(key: String) = (setup.getValue(key) as JsonPrimitive).content
            val phone = field("deviceId")
            client.connect(DeviceCredential(field("relayUrl"), phone, phone),
                onMessage = { _, _ -> }, onOpen = {}, onClosed = {},
                e2eOptions = E2eConnectOptions(field("hostId"), phone, X25519KeyPair.generate(),
                    pskRoot = Crypto.fromBase64Url(field("pskRoot"), "pskRoot"), lanEndpoints = emptyList()))
            val result = read()
            assertEquals("p2p", client.activePath)
            assertTrue((result.getValue("elapsed") as JsonPrimitive).content.toLong() < 3_600L)
            val events = (result.getValue("events") as JsonArray).map { (it as JsonPrimitive).content }
            val handshake = listOf("initial-2", "confirmed-2", "candidates-2", "check", "nominate", "recovered")
            assertEquals(handshake, events.filter { it in handshake })
            assertTrue(events.containsAll(listOf("filtered", "kcp-down-2", "kcp-up-2")))
        } finally {
            client.disconnect()
            process.outputStream.close()
            if (!process.waitFor(3, java.util.concurrent.TimeUnit.SECONDS)) process.destroyForcibly()
        }
    }

    @Test
    fun relayClientKeepsEstablishedWanP2pAliveAcrossRelayOutageWithoutLanEndpointsAndCleansUpTerminalClose() {
        val psk = ByteArray(32) { (it + 11).toByte() }
        val hostId = "host-wan-p2p"
        val deviceId = "phone-wan-p2p"
        val conv = 0x51A2_B3C4
        val udpKeyBytes = Crypto.randomBytes(32)
        val udpKeyB64 = Crypto.toBase64Url(udpKeyBytes)
        val udpToken = "wan_p2p_token_round5_0001"
        val tokenBytes = udpToken.toByteArray(Charsets.UTF_8)

        val hostUdp = java.net.DatagramSocket(0, java.net.InetAddress.getByName("127.0.0.1")).apply { soTimeout = 60 }
        val hostPort = hostUdp.localPort
        val hostRunning = java.util.concurrent.atomic.AtomicBoolean(true)
        val clientEndpoint = java.util.concurrent.atomic.AtomicReference<java.net.SocketAddress?>(null)
        val hostKcpLock = Any()
        val hostFrameDec = SessionP2pFrameDecoder()
        val hostPieces = EnvelopeReassembler()
        val hostP2pChanRef = java.util.concurrent.atomic.AtomicReference<E2eChannel?>(null)
        val p2pReceived = java.util.concurrent.LinkedBlockingQueue<String>()
        val pingFlags = java.util.concurrent.LinkedBlockingQueue<Int>()
        val p2pPathAnnounced = java.util.concurrent.atomic.AtomicBoolean(false)

        lateinit var hostKcp: SessionP2pKcp
        hostKcp = SessionP2pKcp(conv = conv) { compound ->
            val dst = clientEndpoint.get() ?: return@SessionP2pKcp
            val dgram = encodeOrbuKcpPacket(udpKeyBytes, compound)
            runCatching { hostUdp.send(java.net.DatagramPacket(dgram, dgram.size, dst)) }
        }

        val hostUdpWorker = Thread {
            val buf = ByteArray(2048)
            var devPubSaved: ByteArray? = null
            var hostPubSaved: ByteArray? = null
            var keysSaved: SessionKeys? = null
            while (hostRunning.get()) {
                val now = System.currentTimeMillis()
                synchronized(hostKcpLock) {
                    if (hostKcp.hasPendingWork()) hostKcp.flush(now)
                }
                val pkt = java.net.DatagramPacket(buf, buf.size)
                val got = try {
                    hostUdp.receive(pkt)
                    true
                } catch (_: java.net.SocketTimeoutException) {
                    false
                } catch (_: Exception) {
                    break
                }
                if (!got) continue
                clientEndpoint.set(pkt.socketAddress)
                if (buf[4].toInt() == ORBU_KIND_PROBE) {
                    // Authenticate the actual PING (the mobile decoder intentionally rejects flagged Host packets).
                    val plain = Crypto.openAead(udpKeyBytes, buf.copyOfRange(8, 20), buf.copyOfRange(0, 8), buf.copyOfRange(20, pkt.length))
                    if (!plain.copyOfRange(0, tokenBytes.size).contentEquals(tokenBytes)) continue
                    pingFlags.add(buf[5].toInt())
                    val pong = encodeOrbuControlPacket(ORBU_KIND_PONG, udpKeyBytes, plain)
                    hostUdp.send(java.net.DatagramPacket(pong, pong.size, pkt.socketAddress))
                    continue
                }
                when (val dec = decodeOrbuPacket(udpKeyBytes, pkt.data, pkt.length)) {
                    is OrbuDecodedPacket.Kcp -> {
                        synchronized(hostKcpLock) {
                            if (hostKcp.input(dec.compoundKcp, now)) {
                                val ordered = hostKcp.recv()
                                val frames: List<String> = if (ordered != null) hostFrameDec.push(ordered) else emptyList()
                                for (rf in frames) {
                                    val v2 = E2eJson.decode<V2Frame>(rf, "v2.frame") ?: continue
                                    val env = hostPieces.accept(v2.envelope) ?: continue
                                    if (env.hdr.k == "hs") {
                                        if (keysSaved == null) {
                                            val hello = PlaintextEnvelope.read<HandshakeHello>(env, "hs")
                                            if (hello.type == "hs1") {
                                                val devPub = Crypto.fromBase64UrlFixed(hello.ePubD, Crypto.X25519_KEY_BYTES, "ePubD")
                                                val hostKp = X25519KeyPair.generate()
                                                val shared = Crypto.deriveSharedSecret(hostKp.privateRaw, devPub)
                                                val keys = HandshakeE2e.deriveSessionKeys(shared, psk, hostKp.publicRaw, devPub)
                                                devPubSaved = devPub
                                                hostPubSaved = hostKp.publicRaw
                                                keysSaved = keys
                                                val macH = HandshakeE2e.handshakeMacFromHost(keys, hostKp.publicRaw, devPub)
                                                val hs2Env = PlaintextEnvelope.build(
                                                    "hs",
                                                    room = hostId,
                                                    from = hostId,
                                                    to = deviceId,
                                                    body = HandshakeAcceptBody("hs2", Crypto.toBase64Url(hostKp.publicRaw), Crypto.toBase64Url(macH)),
                                                )
                                                for (p in EnvelopePieces.fragment(hs2Env)) {
                                                    val txt = E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, p))
                                                    hostKcp.send(encodeSessionP2pLengthPrefixedFrame(txt), now)
                                                }
                                            }
                                        } else if (hostP2pChanRef.get() == null) {
                                            val confirm = PlaintextEnvelope.read<HandshakeConfirmBody>(env, "hs")
                                            val expectedMac = HandshakeE2e.handshakeMacFromDevice(keysSaved!!, hostPubSaved!!, devPubSaved!!)
                                            if (Crypto.constantTimeEqual(Crypto.fromBase64Url(confirm.macD, "macD"), expectedMac)) {
                                                val chan = E2eChannel(keysSaved!!, E2eChannel.ROLE_HOST)
                                                hostP2pChanRef.set(chan)
                                                for (msgJson in listOf(
                                                    """{"type":"device.ready","protocolVersion":$PROTOCOL_VERSION,"deviceId":"$deviceId","runtimes":[],"dshDesktop":null,"hostFeatures":["device.features","host.p2p.v1","host.p2p.v2"],"deviceFeatures":["host.p2p.v1","host.p2p.v2"]}""",
                                                    """{"type":"device.path","protocolVersion":$PROTOCOL_VERSION,"path":"p2p","rttMs":9}""",
                                                )) {
                                                    val sealed = chan.seal("data", hostId, hostId, deviceId, msgJson.toByteArray(Charsets.UTF_8), "ctl")
                                                    for (p in EnvelopePieces.fragment(sealed)) {
                                                        val txt = E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, p))
                                                        hostKcp.send(encodeSessionP2pLengthPrefixedFrame(txt), now)
                                                    }
                                                }
                                                p2pPathAnnounced.set(true)
                                            }
                                        }
                                    } else if (env.hdr.k == "data") {
                                        val chan = hostP2pChanRef.get() ?: continue
                                        val opened = chan.open(env) ?: continue
                                        p2pReceived.add(opened.toString(Charsets.UTF_8))
                                    }
                                }
                                hostKcp.flush(now)
                            }
                        }
                    }
                    else -> Unit
                }
            }
        }.apply { isDaemon = true; start() }

        class WanRelayPeer(private val sendOfferOnOpen: Boolean) : okhttp3.WebSocketListener() {
            val declarations = java.util.concurrent.LinkedBlockingQueue<JsonObject>()
            val ready = java.util.concurrent.CountDownLatch(1)
            @Volatile var socket: okhttp3.WebSocket? = null
            private val kp = X25519KeyPair.generate()
            private var keys: SessionKeys? = null
            private var devPub: ByteArray? = null
            private var chan: E2eChannel? = null
            private val pieces = EnvelopeReassembler()

            override fun onOpen(webSocket: okhttp3.WebSocket, response: okhttp3.Response) {
                socket = webSocket
            }

            override fun onClosing(webSocket: okhttp3.WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }

            override fun onMessage(webSocket: okhttp3.WebSocket, text: String) {
                if (text.contains("device.authenticate")) return
                val envelope = pieces.accept(E2eJson.decode<V2Frame>(text, "v2.frame").envelope) ?: return
                if (envelope.hdr.k == "hs") {
                    if (keys == null) {
                        val hello = PlaintextEnvelope.read<HandshakeHello>(envelope, "hs")
                        devPub = Crypto.fromBase64Url(hello.ePubD, "ePubD")
                        val derived = HandshakeE2e.deriveSessionKeys(
                            Crypto.deriveSharedSecret(kp.privateRaw, devPub!!),
                            psk,
                            kp.publicRaw,
                            devPub!!,
                        )
                        keys = derived
                        sendEnv(
                            PlaintextEnvelope.build(
                                "hs",
                                hostId,
                                hostId,
                                deviceId,
                                HandshakeAcceptBody(
                                    "hs2",
                                    Crypto.toBase64Url(kp.publicRaw),
                                    Crypto.toBase64Url(HandshakeE2e.handshakeMacFromHost(derived, kp.publicRaw, devPub!!)),
                                ),
                            ),
                        )
                    } else {
                        val confirm = PlaintextEnvelope.read<HandshakeConfirmBody>(envelope, "hs")
                        check(
                            Crypto.constantTimeEqual(
                                Crypto.fromBase64Url(confirm.macD, "macD"),
                                HandshakeE2e.handshakeMacFromDevice(keys!!, kp.publicRaw, devPub!!),
                            ),
                        )
                        chan = E2eChannel(keys!!, E2eChannel.ROLE_HOST)
                        val hostFeatures = if (sendOfferOnOpen) "\"host.p2p.v1\",\"host.p2p.v2\"" else "\"host.p2p.v1\""
                        sendText(
                            """{"type":"device.ready","protocolVersion":$PROTOCOL_VERSION,"deviceId":"$deviceId","runtimes":[],"hostFeatures":["device.features",$hostFeatures],"deviceFeatures":["host.p2p.v1"]}""",
                        )
                        ready.countDown()
                    }
                } else if (envelope.hdr.k == "data") {
                    val raw = chan!!.open(envelope) ?: return
                    val msgObj = runCatching { E2eJson.json.parseToJsonElement(raw.toString(Charsets.UTF_8)).jsonObject }.getOrNull() ?: return
                    val t = (msgObj["type"] as? JsonPrimitive)?.content
                    if (t == "device.features") declarations.add(msgObj)
                    if (t == "host.p2p.open" && sendOfferOnOpen) {
                        val sid = (msgObj["sessionId"] as? JsonPrimitive)?.content ?: return
                        val reqId = (msgObj["requestId"] as? JsonPrimitive)?.content
                        val offer = buildJsonObject {
                            put("type", "host.p2p.offer")
                            put("protocolVersion", PROTOCOL_VERSION)
                            if (reqId != null) put("requestId", reqId)
                            put("sessionId", sid)
                            put("conv", conv)
                            put("sessionKey", udpKeyB64)
                            put("token", udpToken)
                            put("supportsExplicitNomination", true)
                            put("candidateGeneration", 1)
                            put(
                                "candidates",
                                buildJsonArray {
                                    add(
                                        buildJsonObject {
                                            put("address", "127.0.0.1")
                                            put("port", hostPort)
                                            put("family", "ipv4")
                                        },
                                    )
                                },
                            )
                        }
                        sendText(offer.toString())
                    }
                }
            }

            fun sendText(payload: String) {
                sendEnv(chan!!.seal("data", hostId, hostId, deviceId, payload.toByteArray(Charsets.UTF_8), "ctl"))
            }

            private fun sendEnv(env: EnvelopeV2) {
                for (piece in EnvelopePieces.fragment(env)) {
                    socket?.send(E2eJson.json.encodeToString(V2Frame.serializer(), V2Frame("v2.frame", PROTOCOL_VERSION, piece)))
                }
            }
        }

        val relayServer = okhttp3.mockwebserver.MockWebServer()
        val relay1 = WanRelayPeer(sendOfferOnOpen = true)
        val relay2 = WanRelayPeer(sendOfferOnOpen = false)
        relayServer.enqueue(okhttp3.mockwebserver.MockResponse().withWebSocketUpgrade(relay1))
        relayServer.enqueue(okhttp3.mockwebserver.MockResponse().withWebSocketUpgrade(relay2))
        relayServer.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(503))
        relayServer.start()

        val http = okhttp3.OkHttpClient()
        val client = RelayClient(http)
        val p2pSelected = java.util.concurrent.CountDownLatch(1)
        val terminalClosed = java.util.concurrent.CountDownLatch(1)
        val closedCount = java.util.concurrent.atomic.AtomicInteger(0)
        client.onPathChanged = { path, _ ->
            if (path == "p2p") p2pSelected.countDown()
        }

        try {
            // Note: lanEndpoints is EMPTY (WAN / Cellular device with zero cached LAN endpoints)!
            client.connect(
                DeviceCredential("ws://127.0.0.1:${relayServer.port}", deviceId, "wan-secret"),
                onMessage = { _, _ -> },
                onOpen = {},
                onClosed = {
                    closedCount.incrementAndGet()
                    terminalClosed.countDown()
                },
                e2eOptions = E2eConnectOptions(
                    hostId,
                    deviceId,
                    X25519KeyPair.generate(),
                    pskRoot = psk,
                    lanEndpoints = emptyList(),
                ),
            )
            assertTrue("Initial Relay WS ready", relay1.ready.await(4, java.util.concurrent.TimeUnit.SECONDS))
            assertTrue("WAN P2P path selected", p2pSelected.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals("p2p", client.activePath)

            // 1. Relay WebSocket drops while WAN P2P is active and lanEndpoints is empty!
            relay1.socket!!.close(1000, "wan relay transient drop")
            Thread.sleep(250L)

            // Inside the two-second relay backoff, new PINGs still authorize transparent NAT rebinding.
            pingFlags.clear()
            assertEquals(ORBU_PROBE_FLAG_NOMINATE, pingFlags.poll(1300, java.util.concurrent.TimeUnit.MILLISECONDS))
            assertEquals(1L, relay2.ready.count)

            // Established WAN P2P MUST stay alive (0 onClosed callbacks, E2E still ready, messages still route over P2P)!
            assertEquals(0, closedCount.get())
            assertTrue(client.hasE2eChannel())
            assertEquals("p2p", client.activePath)
            assertTrue(client.sendDeviceMessage(buildJsonObject { put("type", "wan-p2p-survives-relay-drop") }))
            val overP2p = p2pReceived.poll(3, java.util.concurrent.TimeUnit.SECONDS)
            assertNotNull("Expected outbound message to deliver over surviving WAN P2P", overP2p)
            assertTrue(overP2p!!.contains("wan-p2p-survives-relay-drop"))

            // 2. Relay automatically reconnects in the background without disrupting the active WAN P2P path!
            assertTrue("Expected background Relay reconnect while WAN P2P stayed active", relay2.ready.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals("p2p", client.activePath)
            assertEquals(0, closedCount.get())

            // Only the second (v0.1.37) ready revokes NOMINATE for the retained offer.
            pingFlags.clear()
            assertEquals(0, pingFlags.poll(1600, java.util.concurrent.TimeUnit.MILLISECONDS))

            // The replacement v0.1.37 Relay's filtered ready must not feed the retained
            // P2P. Lose the first confirmation, then announce fallback twice (RTT update).
            val first = checkNotNull(relay2.declarations.poll(2, java.util.concurrent.TimeUnit.SECONDS))
            assertFalse(first.toString().contains(HOST_FEATURE_P2P_V2))
            fun announce(path: String) = relay2.sendText(
                """{"type":"device.path","protocolVersion":$PROTOCOL_VERSION,"path":"$path"}""",
            )
            announce("relay")
            announce("relay")
            assertEquals(first, relay2.declarations.poll(2, java.util.concurrent.TimeUnit.SECONDS))
            relay2.sendText(
                """{"type":"device.ready","protocolVersion":$PROTOCOL_VERSION,"deviceId":"$deviceId","runtimes":[],"dshDesktop":null,"hostFeatures":["device.features","host.p2p.v1"],"deviceFeatures":${first["features"]}}""",
            )
            announce("p2p")
            assertNull(relay2.declarations.poll(250, java.util.concurrent.TimeUnit.MILLISECONDS))
            assertEquals("p2p", client.activePath)

            // 3. When P2P is torn down (e.g. backgrounded) AND Relay then drops unrecoverably (503), terminal close fires cleanly!
            client.setForegroundActive(false)
            Thread.sleep(150L)
            relay2.socket!!.close(1000, "terminal outage")
            assertTrue("Expected terminal onClosed when both P2P and Relay are down", terminalClosed.await(4, java.util.concurrent.TimeUnit.SECONDS))
            assertFalse(client.hasE2eChannel())
        } finally {
            hostRunning.set(false)
            client.disconnect()
            relay1.socket?.close(1000, "done")
            relay2.socket?.close(1000, "done")
            runCatching { relayServer.close() }
            runCatching { hostUdp.close() }
            hostUdpWorker.join(1_000)
            http.dispatcher.executorService.shutdownNow()
            http.connectionPool.evictAll()
        }
    }

    @Test
    fun filtersFakeIpv6RanksGlobalIpv6AtRank2GatesLanPeerAndOrdersOpenBeforeCandidates() {
        assertTrue(isBogusOrFakeGlobalIpv6("2001:2::1234"))
        assertTrue(isBogusOrFakeGlobalIpv6("2001:0002:0000:0001::1"))
        assertTrue(isBogusOrFakeGlobalIpv6("2001:db8:abcd::1"))
        assertTrue(isBogusOrFakeGlobalIpv6("2001:0:4136:e378::1"))
        assertTrue(isBogusOrFakeGlobalIpv6("2002:c0a8:101::1"))
        assertTrue(isBogusOrFakeGlobalIpv6("64:ff9b::1.1.1.1"))
        assertFalse(isBogusOrFakeGlobalIpv6("240c:c983:5:174:59d2:3e04:123b:2ca0"))
        assertFalse(isBogusOrFakeGlobalIpv6("2409:8900:1b20::88"))

        val ranked = rankRemoteDesktopUdpCandidates(
            listOf(
                RemoteDesktopUdpCandidate(address = "198.18.0.1", port = 5000, family = "ipv4"),
                RemoteDesktopUdpCandidate(address = "2001:2::99", port = 5000, family = "ipv6"),
                RemoteDesktopUdpCandidate(address = "fdfe:dcba:9876::1", port = 5000, family = "ipv6"),
                RemoteDesktopUdpCandidate(address = "221.218.44.10", port = 41000, family = "ipv4"),
                RemoteDesktopUdpCandidate(address = "100.86.157.85", port = 5000, family = "ipv4"),
                RemoteDesktopUdpCandidate(address = "240c:c983:5:174:59d2:3e04:123b:2ca0", port = 5006, family = "ipv6"),
                RemoteDesktopUdpCandidate(address = "192.168.1.106", port = 5000, family = "ipv4"),
            ),
            allowLoopback = false,
            maxCount = 16,
        )
        assertEquals(
            listOf(
                "192.168.1.106",
                "240c:c983:5:174:59d2:3e04:123b:2ca0",
                "100.86.157.85",
                "221.218.44.10",
            ),
            ranked.map { it.address },
        )

        assertTrue(isPhysicalLanUdpPeer("192.168.1.106", viaOverlaySocket = false))
        assertFalse(isPhysicalLanUdpPeer("192.168.1.106", viaOverlaySocket = true))
        assertFalse(isPhysicalLanUdpPeer("100.86.157.85", viaOverlaySocket = false))
        assertFalse(isPhysicalLanUdpPeer("221.218.44.10", viaOverlaySocket = false))
        assertFalse(isPhysicalLanUdpPeer("240c:c983:5:174::1", viaOverlaySocket = false))

        for (v2 in listOf(false, true)) {
            val signalTypes = java.util.concurrent.CopyOnWriteArrayList<String>()
            val openLatch = java.util.concurrent.CountDownLatch(1)
            val transport = SessionP2pTransport(
                hostId = "host-order-guard",
                deviceId = "dev-order-guard",
                pskRoot = ByteArray(32) { 9 },
                relayUrl = null,
                hostSupportsP2pV2 = v2,
                sendRelaySignaling = { msg ->
                    val t = (msg["type"] as? JsonPrimitive)?.content.orEmpty()
                    if (t == "host.p2p.open" || t == "host.p2p.candidates") {
                        assertEquals(if (v2) "1" else null, msg["candidateGeneration"]?.toString())
                        assertEquals(if (v2) "true" else null, msg["supportsExplicitNomination"]?.toString())
                        for (ready in listOf(null, false)) {
                            val replay = msg.forRelayP2pVersion(ready)
                            assertFalse("candidateGeneration" in replay || "supportsExplicitNomination" in replay)
                        }
                    }
                    signalTypes.add(t)
                    if (t == "host.p2p.open") openLatch.countDown()
                },
                onPlaintext = { _, _ -> },
                onBinary = {},
                onReady = {},
                onDown = {},
                trace = {},
            )
            transport.start()
            assertTrue(openLatch.await(2, java.util.concurrent.TimeUnit.SECONDS))
            transport.close(sendCloseNotice = false, reason = "disconnect")
            assertEquals("host.p2p.open", signalTypes.firstOrNull())
        }
    }

    @Test
    fun highBdpCoalescedAckScalingAndUnsentBytesAccountingSustainsWirelessThroughput() {
        data class WirePacket(val deliverAt: Long, val toB: Boolean, val bytes: ByteArray)
        var nowMs = 0L
        var rng = 0x12345678L
        fun nextRand(): Double {
            rng = (rng * 1664525L + 1013904223L) and 0xFFFFFFFFL
            return rng.toDouble() / 4294967296.0
        }

        val wire = ArrayList<WirePacket>()
        val sender = SessionP2pKcp(
            conv = 0x20261226,
            sndWnd = SESSION_P2P_KCP_WND,
            rcvWnd = SESSION_P2P_KCP_WND,
            onOutput = { pkt ->
                if (nextRand() >= 0.005) {
                    val jitter = if (nextRand() < 0.15) 3L else 0L
                    wire.add(WirePacket(nowMs + 20L + jitter, true, pkt))
                }
            },
        )
        val receiver = SessionP2pKcp(
            conv = 0x20261226,
            sndWnd = SESSION_P2P_KCP_WND,
            rcvWnd = SESSION_P2P_KCP_WND,
            onOutput = { pkt ->
                if (nextRand() >= 0.005) {
                    wire.add(WirePacket(nowMs + 20L, false, pkt))
                }
            },
        )

        val decoder = SessionP2pFrameDecoder()
        val totalPieces = 240
        var enqueued = 0
        var received = 0
        val encodedSample = encodeSessionP2pLengthPrefixedFrame(
            "{\"type\":\"v2.frame\",\"ct\":\"${"A".repeat(8192)}\"}",
        )

        fun pumpMux() {
            while (enqueued < totalPieces && sender.unsentBytes <= 64 * 1024) {
                sender.send(encodedSample)
                enqueued += 1
            }
        }

        pumpMux()
        assertEquals(sender.pendingBytes, sender.unsentBytes)
        sender.flush(0L)
        assertTrue(sender.unsentBytes < sender.pendingBytes)
        pumpMux()

        while (received < totalPieces && nowMs < 4_000L) {
            nowMs += 1L
            wire.sortBy { it.deliverAt }
            var gotInbound = false
            var gotAck = false
            while (wire.isNotEmpty() && wire[0].deliverAt <= nowMs) {
                val pkt = wire.removeAt(0)
                if (pkt.toB) {
                    receiver.input(pkt.bytes, nowMs)
                    gotInbound = true
                } else {
                    sender.input(pkt.bytes, nowMs)
                    gotAck = true
                }
            }
            if (gotInbound) {
                val out = receiver.recv()
                if (out != null) received += decoder.push(out).size
                receiver.flush(nowMs)
            }
            if (gotAck || (nowMs % SESSION_P2P_PACE_INTERVAL_MS == 0L && sender.needsBurstPacing()) || nowMs % 10L == 0L) {
                sender.flush(nowMs)
                pumpMux()
            }
        }

        assertEquals(totalPieces, received)
        assertTrue("Expected 240 x 8.5 KiB pieces (~2 MiB) in <1500ms at 40ms RTT, took ${nowMs}ms", nowMs < 1_500L)
        assertFalse(sender.isDeadLink)
    }
}
