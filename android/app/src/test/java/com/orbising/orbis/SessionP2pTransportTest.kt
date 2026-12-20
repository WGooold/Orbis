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
}
