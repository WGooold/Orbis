package com.orbising.orbis

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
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
}
