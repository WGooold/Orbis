package com.orbising.orbis

import android.graphics.BitmapFactory
import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.os.SystemClock
import android.view.Surface
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.floatOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketAddress
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.roundToInt

/** ADR-0117 runtime identifier embedded in ArtifactChunkFrame envelopes carrying desktop video frames. */
internal const val REMOTE_DESKTOP_BINARY_RUNTIME_ID = "host:desktop"

/** ADR-0117 prefix for transferId / sessionId values identifying active remote desktop stream sessions. */
internal const val REMOTE_DESKTOP_TRANSFER_PREFIX = "orbis-desktop:"

internal const val REMOTE_DESKTOP_MEDIA_HEADER_BYTES = 20
internal const val REMOTE_DESKTOP_MAX_FRAME_BYTES = 960 * 1024
internal const val REMOTE_DESKTOP_MOVE_INTERVAL_MS = 16L
internal const val REMOTE_DESKTOP_CURSOR_ECHO_SUPPRESS_MS = 1_500L

internal const val ORBU_KIND_PROBE = 0x01
internal const val ORBU_KIND_PONG = 0x02
internal const val ORBU_KIND_MEDIA = 0x03
private const val ORBU_CONTROL_HEADER_BYTES = 8
private const val ORBU_MEDIA_HEADER_BYTES = 12
private const val ORBU_NONCE_BYTES = 12
private const val ORBU_TAG_BYTES = 16
internal const val ORBU_MAX_ACTIVE_FRAMES = 16
internal const val REMOTE_DESKTOP_DECODER_MAX_PENDING_FRAMES = 32
internal const val REMOTE_DESKTOP_ACK_COALESCE_FRAMES = 4
internal const val REMOTE_DESKTOP_ACK_COALESCE_MAX_MS = 50L
internal const val REMOTE_DESKTOP_PLI_MIN_INTERVAL_MS = 180L

internal fun isRemoteDesktopTransferId(transferId: String): Boolean =
    transferId.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX)

internal fun newRemoteDesktopSessionId(): String =
    "$REMOTE_DESKTOP_TRANSFER_PREFIX${UUID.randomUUID()}"

internal enum class RemoteDesktopQualityPreset(val wireValue: String) {
    Auto("auto"),
    Sharp("sharp"),
    Fluency("fluency");

    companion object {
        fun fromWire(raw: String?): RemoteDesktopQualityPreset =
            entries.firstOrNull { it.wireValue == raw } ?: Auto
    }
}

internal enum class RemoteDesktopPointerMode {
    Trackpad,
    DirectTouch,
}

internal enum class RemoteDesktopModifier(val wireName: String) {
    Shift("shift"),
    Ctrl("ctrl"),
    Alt("alt"),
    Meta("meta");
}

internal data class RemoteDesktopDisplayUi(
    val id: String,
    val name: String,
    val width: Int,
    val height: Int,
    val physicalWidth: Int,
    val physicalHeight: Int,
    val scaleFactor: Double,
    val originX: Int,
    val originY: Int,
    val isPrimary: Boolean,
)

internal data class RemoteDesktopPermissionsUi(
    val screenRecording: String = "unknown",
    val accessibility: String = "unknown",
)

internal data class RemoteDesktopPolicyUi(
    val enabled: Boolean = true,
    val allowInput: Boolean = false,
    val mcpMode: String? = null,
)

internal data class RemoteDesktopUdpCandidate(
    val address: String,
    val port: Int,
    val family: String,
)

internal data class RemoteDesktopUdpOffer(
    val sessionKey: String,
    val token: String,
    val candidates: List<RemoteDesktopUdpCandidate>,
)

internal data class RemoteDesktopCursorStateUi(
    val displayId: String,
    val normX: Float,
    val normY: Float,
    val visible: Boolean,
    val shape: String = "arrow",
)

internal sealed interface RemoteDesktopInputEvent {
    fun toJsonObject(): JsonObject

    data class Mouse(
        val action: String,
        val button: String? = null,
        val displayId: String? = null,
        val normX: Double? = null,
        val normY: Double? = null,
        val deltaX: Double? = null,
        val deltaY: Double? = null,
        val scrollX: Double? = null,
        val scrollY: Double? = null,
        val modifiers: List<String>? = null,
    ) : RemoteDesktopInputEvent {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("kind", "mouse")
            put("action", action)
            button?.let { put("button", it) }
            displayId?.takeIf { it.isNotBlank() }?.let { put("displayId", it) }
            normX?.let { put("normX", it.coerceIn(0.0, 1000.0)) }
            normY?.let { put("normY", it.coerceIn(0.0, 1000.0)) }
            deltaX?.let { put("deltaX", it.coerceIn(-16_384.0, 16_384.0)) }
            deltaY?.let { put("deltaY", it.coerceIn(-16_384.0, 16_384.0)) }
            scrollX?.let { put("scrollX", it.coerceIn(-16_384.0, 16_384.0)) }
            scrollY?.let { put("scrollY", it.coerceIn(-16_384.0, 16_384.0)) }
            val cleanMods = sanitizeModifiers(modifiers)
            if (cleanMods.isNotEmpty()) {
                put("modifiers", JsonArray(cleanMods.map(::JsonPrimitive)))
            }
        }
    }

    data class Key(
        val action: String,
        val key: String,
        val modifiers: List<String>? = null,
    ) : RemoteDesktopInputEvent {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("kind", "key")
            put("action", action)
            put("key", key.take(64))
            val cleanMods = sanitizeModifiers(modifiers)
            if (cleanMods.isNotEmpty()) {
                put("modifiers", JsonArray(cleanMods.map(::JsonPrimitive)))
            }
        }
    }

    data class Text(
        val text: String,
    ) : RemoteDesktopInputEvent {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("kind", "text")
            put("text", text.take(4096))
        }
    }
}

private val ALLOWED_WIRE_MODIFIERS = setOf("shift", "ctrl", "alt", "meta")

private fun sanitizeModifiers(modifiers: List<String>?): List<String> =
    modifiers.orEmpty().filter { it in ALLOWED_WIRE_MODIFIERS }.distinct().take(4)

internal data class HostDesktopStateUi(
    val requestId: String? = null,
    val platform: String = "other",
    val policy: RemoteDesktopPolicyUi = RemoteDesktopPolicyUi(),
    val permissions: RemoteDesktopPermissionsUi = RemoteDesktopPermissionsUi(),
    val displays: List<RemoteDesktopDisplayUi> = emptyList(),
    val supportedCodecs: List<String> = listOf("h264", "jpeg"),
    val activeSessionId: String? = null,
    val activeDisplayId: String? = null,
    val activeCodec: String? = null,
    val transportMode: String? = null,
    val targetBitrateKbps: Int? = null,
    val targetFps: Int? = null,
    val udpOffer: RemoteDesktopUdpOffer? = null,
    val error: String? = null,
)

internal data class HostDesktopEndedUi(
    val sessionId: String,
    val reason: String,
    val error: String? = null,
)

internal data class HostDesktopCursorMessageUi(
    val sessionId: String,
    val cursor: RemoteDesktopCursorStateUi,
)

internal data class HostDesktopClipboardResultUi(
    val requestId: String,
    val sessionId: String,
    val ok: Boolean,
    val text: String? = null,
    val error: String? = null,
)

// ── Outbound JSON Builders ──

internal fun buildHostDesktopStateReadPayload(
    protocolVersion: Int = PROTOCOL_VERSION,
    requestId: String = connectionRequestId(),
): JsonObject = buildJsonObject {
    put("type", "host.desktop.state.read")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
}

internal fun buildHostDesktopStartPayload(
    sessionId: String,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
    displayId: String? = null,
    quality: RemoteDesktopQualityPreset = RemoteDesktopQualityPreset.Auto,
    maxDimension: Int? = null,
    maxFps: Int? = null,
    preferredCodecs: List<String>? = listOf("h264", "jpeg"),
    controlEnabled: Boolean = false,
    udpCandidates: List<RemoteDesktopUdpCandidate>? = null,
): JsonObject {
    require(isRemoteDesktopTransferId(sessionId) && sessionId.length in 16..128) {
        "sessionId must start with $REMOTE_DESKTOP_TRANSFER_PREFIX"
    }
    return buildJsonObject {
        put("type", "host.desktop.start")
        put("protocolVersion", protocolVersion)
        put("requestId", requestId)
        put("sessionId", sessionId)
        displayId?.takeIf { it.isNotBlank() }?.let { put("displayId", it) }
        put("quality", quality.wireValue)
        maxDimension?.let { put("maxDimension", it.coerceIn(320, 3840)) }
        maxFps?.let { put("maxFps", it.coerceIn(1, 60)) }
        preferredCodecs?.filter { it == "h264" || it == "jpeg" }?.distinct()?.take(2)
            ?.takeIf { it.isNotEmpty() }
            ?.let { codecs -> put("preferredCodecs", JsonArray(codecs.map(::JsonPrimitive))) }
        put("controlEnabled", controlEnabled)
        udpCandidates?.take(16)?.takeIf { it.isNotEmpty() }?.let { candidates ->
            put("udpCandidates", encodeUdpCandidatesJson(candidates))
        }
    }
}

internal fun buildHostDesktopConfigurePayload(
    sessionId: String,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
    displayId: String? = null,
    quality: RemoteDesktopQualityPreset? = null,
    maxDimension: Int? = null,
    maxFps: Int? = null,
    controlEnabled: Boolean? = null,
    requestKeyframe: Boolean? = null,
    udpCandidates: List<RemoteDesktopUdpCandidate>? = null,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.configure")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    displayId?.takeIf { it.isNotBlank() }?.let { put("displayId", it) }
    quality?.let { put("quality", it.wireValue) }
    maxDimension?.let { put("maxDimension", it.coerceIn(320, 3840)) }
    maxFps?.let { put("maxFps", it.coerceIn(1, 60)) }
    controlEnabled?.let { put("controlEnabled", it) }
    requestKeyframe?.let { put("requestKeyframe", it) }
    udpCandidates?.take(16)?.takeIf { it.isNotEmpty() }?.let { candidates ->
        put("udpCandidates", encodeUdpCandidatesJson(candidates))
    }
}

internal fun buildHostDesktopStopPayload(
    sessionId: String,
    requestId: String? = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stop")
    put("protocolVersion", protocolVersion)
    requestId?.takeIf { it.isNotBlank() }?.let { put("requestId", it) }
    put("sessionId", sessionId)
}

internal fun buildHostDesktopFrameAckPayload(
    sessionId: String,
    lastSeq: Long,
    decodeMs: Double? = null,
    requestKeyframe: Boolean? = null,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.frame.ack")
    put("protocolVersion", protocolVersion)
    put("sessionId", sessionId)
    put("lastSeq", lastSeq.coerceAtLeast(0L))
    decodeMs?.takeIf { it.isFinite() && it >= 0.0 }?.let {
        put("decodeMs", ((it.coerceAtMost(60_000.0) * 100.0).roundToInt() / 100.0))
    }
    requestKeyframe?.let { put("requestKeyframe", it) }
}

internal fun buildHostDesktopInputPayload(
    sessionId: String,
    events: List<RemoteDesktopInputEvent>,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject {
    require(events.isNotEmpty()) { "events must not be empty" }
    return buildJsonObject {
        put("type", "host.desktop.input")
        put("protocolVersion", protocolVersion)
        put("sessionId", sessionId)
        put("events", buildJsonArray {
            events.take(32).forEach { add(it.toJsonObject()) }
        })
    }
}

internal fun buildHostDesktopClipboardPayload(
    sessionId: String,
    action: String,
    text: String? = null,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.clipboard")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    put("action", action)
    if (action == "write" && text != null) {
        put("text", text.take(262_144))
    }
}

private fun encodeUdpCandidatesJson(candidates: List<RemoteDesktopUdpCandidate>): JsonArray =
    buildJsonArray {
        for (c in candidates.take(16)) {
            add(buildJsonObject {
                put("address", c.address)
                put("port", c.port)
                put("family", c.family)
            })
        }
    }

// ── Inbound JSON Parsers ──

internal fun parseHostDesktopStateMessage(obj: JsonObject): HostDesktopStateUi {
    fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    fun JsonObject.int(key: String, def: Int = 0): Int =
        (this[key] as? JsonPrimitive)?.intOrNull ?: def
    fun JsonObject.dbl(key: String, def: Double = 1.0): Double =
        (this[key] as? JsonPrimitive)?.doubleOrNull ?: def
    fun JsonObject.bool(key: String, def: Boolean = false): Boolean =
        (this[key] as? JsonPrimitive)?.booleanOrNull ?: def

    val policyObj = obj["policy"] as? JsonObject
    val policy = RemoteDesktopPolicyUi(
        enabled = policyObj?.bool("enabled", true) ?: true,
        allowInput = policyObj?.bool("allowInput", false) ?: false,
        mcpMode = policyObj?.str("mcpMode"),
    )

    val permObj = obj["permissions"] as? JsonObject
    val permissions = RemoteDesktopPermissionsUi(
        screenRecording = permObj?.str("screenRecording") ?: "unknown",
        accessibility = permObj?.str("accessibility") ?: "unknown",
    )

    val displays = (obj["displays"] as? JsonArray).orEmpty().mapNotNull { el ->
        val d = el as? JsonObject ?: return@mapNotNull null
        val id = d.str("id")?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val width = d.int("width")
        val height = d.int("height")
        if (width <= 0 || height <= 0) return@mapNotNull null
        RemoteDesktopDisplayUi(
            id = id,
            name = d.str("name")?.takeIf { it.isNotBlank() } ?: id,
            width = width,
            height = height,
            physicalWidth = d.int("physicalWidth", width).coerceAtLeast(1),
            physicalHeight = d.int("physicalHeight", height).coerceAtLeast(1),
            scaleFactor = d.dbl("scaleFactor", 1.0).coerceAtLeast(0.1),
            originX = d.int("originX", 0),
            originY = d.int("originY", 0),
            isPrimary = d.bool("isPrimary", false),
        )
    }

    val supportedCodecs = (obj["supportedCodecs"] as? JsonArray).orEmpty()
        .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        .filter { it == "h264" || it == "jpeg" }
        .ifEmpty { listOf("h264", "jpeg") }

    val udpOffer = (obj["udpOffer"] as? JsonObject)?.let { offerObj ->
        val sessionKey = offerObj.str("sessionKey")
        val token = offerObj.str("token")
        if (sessionKey.isNullOrBlank() || token.isNullOrBlank()) null
        else {
            val candidates = (offerObj["candidates"] as? JsonArray).orEmpty().mapNotNull { cEl ->
                val c = cEl as? JsonObject ?: return@mapNotNull null
                val addr = c.str("address")?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                val port = c.int("port", -1)
                val family = c.str("family") ?: "ipv4"
                if (port !in 1..65_535 || (family != "ipv4" && family != "ipv6")) null
                else RemoteDesktopUdpCandidate(addr, port, family)
            }
            RemoteDesktopUdpOffer(sessionKey = sessionKey, token = token, candidates = candidates)
        }
    }

    return HostDesktopStateUi(
        requestId = obj.str("requestId"),
        platform = obj.str("platform") ?: "other",
        policy = policy,
        permissions = permissions,
        displays = displays,
        supportedCodecs = supportedCodecs,
        activeSessionId = obj.str("activeSessionId"),
        activeDisplayId = obj.str("activeDisplayId"),
        activeCodec = obj.str("activeCodec"),
        transportMode = obj.str("transportMode"),
        targetBitrateKbps = (obj["targetBitrateKbps"] as? JsonPrimitive)?.intOrNull,
        targetFps = (obj["targetFps"] as? JsonPrimitive)?.intOrNull,
        udpOffer = udpOffer,
        error = obj.str("error"),
    )
}

internal fun parseHostDesktopEndedMessage(obj: JsonObject): HostDesktopEndedUi? {
    val sessionId = (obj["sessionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val reason = (obj["reason"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: "stopped"
    val error = (obj["error"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    return HostDesktopEndedUi(sessionId = sessionId, reason = reason, error = error)
}

internal fun parseHostDesktopCursorMessage(obj: JsonObject): HostDesktopCursorMessageUi? {
    val sessionId = (obj["sessionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val c = obj["cursor"] as? JsonObject ?: return null
    val displayId = (c["displayId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val normX = (c["normX"] as? JsonPrimitive)?.floatOrNull ?: return null
    val normY = (c["normY"] as? JsonPrimitive)?.floatOrNull ?: return null
    val visible = (c["visible"] as? JsonPrimitive)?.booleanOrNull ?: true
    val shape = (c["shape"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: "arrow"
    return HostDesktopCursorMessageUi(
        sessionId = sessionId,
        cursor = RemoteDesktopCursorStateUi(
            displayId = displayId,
            normX = normX.coerceIn(0f, 1000f),
            normY = normY.coerceIn(0f, 1000f),
            visible = visible,
            shape = shape,
        ),
    )
}

internal fun parseHostDesktopClipboardResultMessage(obj: JsonObject): HostDesktopClipboardResultUi? {
    val requestId = (obj["requestId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val sessionId = (obj["sessionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
    val ok = (obj["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
    val text = (obj["text"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    val error = (obj["error"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    return HostDesktopClipboardResultUi(
        requestId = requestId,
        sessionId = sessionId,
        ok = ok,
        text = text,
        error = error,
    )
}

// ── Binary Media Frame Header ("ORBD", 20 bytes) ──

internal data class RemoteDesktopMediaFrame(
    val codec: String,
    val keyframe: Boolean,
    val width: Int,
    val height: Int,
    val scalePercent: Int,
    val seq: Long,
    val timestampMs: Long,
    val data: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is RemoteDesktopMediaFrame) return false
        return codec == other.codec &&
            keyframe == other.keyframe &&
            width == other.width &&
            height == other.height &&
            scalePercent == other.scalePercent &&
            seq == other.seq &&
            timestampMs == other.timestampMs &&
            data.contentEquals(other.data)
    }

    override fun hashCode(): Int {
        var result = codec.hashCode()
        result = 31 * result + keyframe.hashCode()
        result = 31 * result + width
        result = 31 * result + height
        result = 31 * result + scalePercent
        result = 31 * result + seq.hashCode()
        result = 31 * result + timestampMs.hashCode()
        result = 31 * result + data.contentHashCode()
        return result
    }
}

internal fun encodeRemoteDesktopMediaFrame(frame: RemoteDesktopMediaFrame): ByteArray {
    if (
        (frame.codec != "h264" && frame.codec != "jpeg") ||
        frame.width !in 1..65_535 ||
        frame.height !in 1..65_535 ||
        frame.scalePercent !in 1..65_535 ||
        frame.seq < 0L ||
        frame.data.isEmpty() ||
        frame.data.size + REMOTE_DESKTOP_MEDIA_HEADER_BYTES > REMOTE_DESKTOP_MAX_FRAME_BYTES
    ) {
        throw IllegalArgumentException("invalid_remote_desktop_media_frame")
    }
    val out = ByteArray(REMOTE_DESKTOP_MEDIA_HEADER_BYTES + frame.data.size)
    out[0] = 'O'.code.toByte()
    out[1] = 'R'.code.toByte()
    out[2] = 'B'.code.toByte()
    out[3] = 'D'.code.toByte()
    out[4] = (if (frame.codec == "h264") 1 else 2).toByte()
    out[5] = (if (frame.keyframe) 1 else 0).toByte()
    val buf = ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN)
    buf.putShort(6, frame.width.toShort())
    buf.putShort(8, frame.height.toShort())
    buf.putShort(10, frame.scalePercent.toShort())
    buf.putInt(12, (frame.seq and 0xFFFFFFFFL).toInt())
    buf.putInt(16, (frame.timestampMs and 0xFFFFFFFFL).toInt())
    frame.data.copyInto(out, REMOTE_DESKTOP_MEDIA_HEADER_BYTES)
    return out
}

internal fun decodeRemoteDesktopMediaFrame(input: ByteArray): RemoteDesktopMediaFrame {
    if (input.size <= REMOTE_DESKTOP_MEDIA_HEADER_BYTES || input.size > REMOTE_DESKTOP_MAX_FRAME_BYTES) {
        throw IllegalArgumentException("invalid_remote_desktop_media_frame")
    }
    if (
        input[0] != 'O'.code.toByte() ||
        input[1] != 'R'.code.toByte() ||
        input[2] != 'B'.code.toByte() ||
        input[3] != 'D'.code.toByte()
    ) {
        throw IllegalArgumentException("invalid_remote_desktop_media_frame")
    }
    val codecCode = input[4].toInt() and 0xFF
    if (codecCode != 1 && codecCode != 2) {
        throw IllegalArgumentException("invalid_remote_desktop_media_frame")
    }
    val flags = input[5].toInt() and 0xFF
    val buf = ByteBuffer.wrap(input).order(ByteOrder.BIG_ENDIAN)
    val width = buf.getShort(6).toInt() and 0xFFFF
    val height = buf.getShort(8).toInt() and 0xFFFF
    val scalePercent = buf.getShort(10).toInt() and 0xFFFF
    if (width < 1 || height < 1 || scalePercent < 1) {
        throw IllegalArgumentException("invalid_remote_desktop_media_frame")
    }
    val seq = buf.getInt(12).toLong() and 0xFFFFFFFFL
    val timestampMs = buf.getInt(16).toLong() and 0xFFFFFFFFL
    return RemoteDesktopMediaFrame(
        codec = if (codecCode == 1) "h264" else "jpeg",
        keyframe = (flags and 1) == 1,
        width = width,
        height = height,
        scalePercent = scalePercent,
        seq = seq,
        timestampMs = timestampMs,
        data = input.copyOfRange(REMOTE_DESKTOP_MEDIA_HEADER_BYTES, input.size),
    )
}

// ── Authenticated UDP P2P ("ORBU" AES-256-GCM) ──

internal sealed interface OrbuDecodedPacket {
    data class Control(val kind: Int, val plaintext: ByteArray) : OrbuDecodedPacket
    data class MediaChunk(
        val frameSeq: Long,
        val chunkIdx: Int,
        val chunkCount: Int,
        val payload: ByteArray,
    ) : OrbuDecodedPacket
}

/**
 * Builds an `"ORBU"` `kind = 1` (probe) or `kind = 2` (pong) packet:
 * `header = "ORBU" + kind + 0x00,0x00,0x00 + 12B nonce`, `AAD = header[0..8]`, `plaintext = tokenBytes`.
 */
internal fun encodeOrbuControlPacket(
    kind: Int = ORBU_KIND_PROBE,
    sessionKey: ByteArray,
    plaintext: ByteArray,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    require(kind == ORBU_KIND_PROBE || kind == ORBU_KIND_PONG) { "invalid ORBU control kind" }
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        kind.toByte(),
        0,
        0,
        0,
    )
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, plaintext)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

/**
 * Splits an `"ORBD"` media payload into MTU-safe `"ORBU"` `kind = 3` AES-256-GCM datagrams:
 * `"ORBU" + 0x03 + chunkIdx + chunkCount + 0x00 + frameSeq(4B BE) + 12B nonce + ciphertext+16B tag`,
 * with `AAD = header[0..12]`.
 */
internal fun encodeOrbuMediaPackets(
    sessionKey: ByteArray,
    frameSeq: Long,
    orbdPayload: ByteArray,
    maxChunkBytes: Int = 1160,
): List<ByteArray> {
    require(orbdPayload.isNotEmpty() && orbdPayload.size <= REMOTE_DESKTOP_MAX_FRAME_BYTES) {
        "invalid ORBD payload size"
    }
    require(maxChunkBytes >= 64) { "maxChunkBytes too small" }
    val chunkCount = (orbdPayload.size + maxChunkBytes - 1) / maxChunkBytes
    require(chunkCount in 1..255) { "ORBU chunkCount exceeds uint8" }
    val packets = ArrayList<ByteArray>(chunkCount)
    for (idx in 0 until chunkCount) {
        val start = idx * maxChunkBytes
        val end = minOf(start + maxChunkBytes, orbdPayload.size)
        val slice = orbdPayload.copyOfRange(start, end)
        val aad = ByteArray(ORBU_MEDIA_HEADER_BYTES)
        aad[0] = 'O'.code.toByte()
        aad[1] = 'R'.code.toByte()
        aad[2] = 'B'.code.toByte()
        aad[3] = 'U'.code.toByte()
        aad[4] = ORBU_KIND_MEDIA.toByte()
        aad[5] = idx.toByte()
        aad[6] = chunkCount.toByte()
        aad[7] = 0
        ByteBuffer.wrap(aad).order(ByteOrder.BIG_ENDIAN).putInt(8, (frameSeq and 0xFFFFFFFFL).toInt())
        val nonce = Crypto.randomBytes(ORBU_NONCE_BYTES)
        val sealed = Crypto.sealAead(sessionKey, nonce, aad, slice)
        val pkt = ByteArray(ORBU_MEDIA_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
        aad.copyInto(pkt, 0)
        nonce.copyInto(pkt, ORBU_MEDIA_HEADER_BYTES)
        sealed.copyInto(pkt, ORBU_MEDIA_HEADER_BYTES + ORBU_NONCE_BYTES)
        packets.add(pkt)
    }
    return packets
}

internal fun decodeOrbuPacket(
    sessionKey: ByteArray,
    packet: ByteArray,
    length: Int = packet.size,
): OrbuDecodedPacket? {
    if (length < ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + ORBU_TAG_BYTES || length > packet.size) {
        return null
    }
    if (
        packet[0] != 'O'.code.toByte() ||
        packet[1] != 'R'.code.toByte() ||
        packet[2] != 'B'.code.toByte() ||
        packet[3] != 'U'.code.toByte()
    ) {
        return null
    }
    val kind = packet[4].toInt() and 0xFF
    return when (kind) {
        ORBU_KIND_PROBE, ORBU_KIND_PONG -> {
            val aad = packet.copyOfRange(0, ORBU_CONTROL_HEADER_BYTES)
            val nonce = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
            val sealed = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES, length)
            val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
            OrbuDecodedPacket.Control(kind = kind, plaintext = plain)
        }
        ORBU_KIND_MEDIA -> {
            if (length < ORBU_MEDIA_HEADER_BYTES + ORBU_NONCE_BYTES + ORBU_TAG_BYTES + 1) return null
            val chunkIdx = packet[5].toInt() and 0xFF
            val chunkCount = packet[6].toInt() and 0xFF
            if (chunkCount < 1 || chunkIdx >= chunkCount) return null
            val frameSeq = ByteBuffer.wrap(packet, 8, 4).order(ByteOrder.BIG_ENDIAN).int.toLong() and 0xFFFFFFFFL
            val aad = packet.copyOfRange(0, ORBU_MEDIA_HEADER_BYTES)
            val nonce = packet.copyOfRange(ORBU_MEDIA_HEADER_BYTES, ORBU_MEDIA_HEADER_BYTES + ORBU_NONCE_BYTES)
            val sealed = packet.copyOfRange(ORBU_MEDIA_HEADER_BYTES + ORBU_NONCE_BYTES, length)
            val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
            if (plain.isEmpty() || plain.size > REMOTE_DESKTOP_MAX_FRAME_BYTES) return null
            OrbuDecodedPacket.MediaChunk(
                frameSeq = frameSeq,
                chunkIdx = chunkIdx,
                chunkCount = chunkCount,
                payload = plain,
            )
        }
        else -> null
    }
}

internal class OrbuFrameReassembler(
    private val maxActiveFrames: Int = ORBU_MAX_ACTIVE_FRAMES,
) {
    private class PartialFrame(val chunkCount: Int) {
        val chunks = arrayOfNulls<ByteArray>(chunkCount)
        var receivedCount = 0
        var totalBytes = 0
    }

    private val lock = Any()
    private val active = LinkedHashMap<Long, PartialFrame>()
    private val completedHistory = ArrayDeque<Long>(32)
    private val completedSet = HashSet<Long>(32)

    val activeFrameCount: Int
        get() = synchronized(lock) { active.size }

    fun clear() = synchronized(lock) {
        active.clear()
        completedHistory.clear()
        completedSet.clear()
    }

    private fun markCompletedLocked(seq: Long) {
        if (completedSet.add(seq)) {
            completedHistory.addLast(seq)
            while (completedHistory.size > 32) {
                val evicted = completedHistory.removeFirst()
                completedSet.remove(evicted)
            }
        }
    }

    fun offer(chunk: OrbuDecodedPacket.MediaChunk): ByteArray? = synchronized(lock) {
        if (chunk.chunkCount < 1 || chunk.chunkIdx !in 0 until chunk.chunkCount) return null
        if (chunk.payload.isEmpty() || chunk.payload.size > REMOTE_DESKTOP_MAX_FRAME_BYTES) return null
        if (chunk.frameSeq in completedSet) return null

        if (chunk.chunkCount == 1) {
            active.remove(chunk.frameSeq)
            markCompletedLocked(chunk.frameSeq)
            return chunk.payload
        }

        var partial = active[chunk.frameSeq]
        if (partial != null && partial.chunkCount != chunk.chunkCount) {
            active.remove(chunk.frameSeq)
            partial = null
        }
        if (partial == null) {
            while (active.size >= maxActiveFrames) {
                val oldestKey = active.keys.firstOrNull() ?: break
                active.remove(oldestKey)
            }
            partial = PartialFrame(chunk.chunkCount)
            active[chunk.frameSeq] = partial
        }

        if (partial.chunks[chunk.chunkIdx] != null) {
            return null
        }
        if (partial.totalBytes + chunk.payload.size > REMOTE_DESKTOP_MAX_FRAME_BYTES) {
            active.remove(chunk.frameSeq)
            return null
        }
        partial.chunks[chunk.chunkIdx] = chunk.payload
        partial.totalBytes += chunk.payload.size
        partial.receivedCount += 1

        if (partial.receivedCount < partial.chunkCount) {
            return null
        }

        active.remove(chunk.frameSeq)
        markCompletedLocked(chunk.frameSeq)
        val out = ByteArray(partial.totalBytes)
        var offset = 0
        for (part in partial.chunks) {
            val bytes = part ?: return null
            bytes.copyInto(out, offset)
            offset += bytes.size
        }
        return out
    }
}

/**
 * Classifies an IPv4 address for UDP P2P candidate discovery/probing, rejecting
 * Clash/Mihomo/Surge Fake-IP virtual TUN (`198.18.0.0/15`), APIPA (`169.254.0.0/16`),
 * unspecified (`0.0.0.0/8`), and multicast (`224.0.0.0/4`), and ranking LAN > Tailscale > Public.
 */
internal fun classifyRemoteDesktopUdpIpv4(address: String, allowLoopback: Boolean = false): Int? {
    val parts = address.trim().split('.')
    if (parts.size != 4) return null
    val a = parts[0].toIntOrNull() ?: return null
    val b = parts[1].toIntOrNull() ?: return null
    val c = parts[2].toIntOrNull() ?: return null
    val d = parts[3].toIntOrNull() ?: return null
    if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return null
    if (a == 127) return if (allowLoopback) 0 else null
    if (a == 0 || a >= 224) return null
    if (a == 169 && b == 254) return null
    if (a == 198 && (b == 18 || b == 19)) return null // Fake-IP proxy TUN (e.g., Meta 198.18.0.1)
    if ((a == 192 && b == 168) || a == 10) return 1
    if (a == 172 && b in 16..31) return 2
    if (a == 100 && b in 64..127) return 3 // Tailscale / WireGuard CGNAT
    return 4
}

internal fun rankRemoteDesktopUdpCandidates(
    candidates: List<RemoteDesktopUdpCandidate>,
    allowLoopback: Boolean,
    maxCount: Int = 16,
): List<RemoteDesktopUdpCandidate> {
    data class Ranked(val candidate: RemoteDesktopUdpCandidate, val rank: Int, val order: Int)
    val seen = HashSet<String>()
    val ranked = ArrayList<Ranked>(candidates.size)
    candidates.forEachIndexed { idx, cand ->
        if (cand.port !in 1..65_535) return@forEachIndexed
        val addr = cand.address.trim().substringBefore('%')
        if (addr.isBlank()) return@forEachIndexed
        val key = "${cand.family.lowercase()}|$addr|${cand.port}"
        if (!seen.add(key)) return@forEachIndexed
        val rank = if (cand.family.equals("ipv4", ignoreCase = true) || (!addr.contains(':') && addr.contains('.'))) {
            classifyRemoteDesktopUdpIpv4(addr, allowLoopback = allowLoopback) ?: return@forEachIndexed
        } else {
            val lower = addr.lowercase()
            if (lower == "::" || lower.startsWith("fe80:") || lower.startsWith("ff")) return@forEachIndexed
            if (lower == "::1" && !allowLoopback) return@forEachIndexed
            5
        }
        ranked.add(
            Ranked(
                candidate = cand.copy(address = addr, family = if (rank <= 4) "ipv4" else "ipv6"),
                rank = rank,
                order = idx,
            ),
        )
    }
    return ranked
        .sortedWith(compareBy<Ranked> { it.rank }.thenBy { it.order })
        .take(maxCount)
        .map { it.candidate }
}

internal fun discoverLocalUdpCandidates(port: Int): List<RemoteDesktopUdpCandidate> {
    if (port !in 1..65_535) return emptyList()
    val rawCandidates = ArrayList<RemoteDesktopUdpCandidate>()
    val interfaces = runCatching { NetworkInterface.getNetworkInterfaces() }.getOrNull() ?: return emptyList()
    while (interfaces.hasMoreElements() && rawCandidates.size < 32) {
        val nif = interfaces.nextElement() ?: continue
        val up = runCatching { nif.isUp && !nif.isLoopback }.getOrDefault(false)
        if (!up) continue
        val addrs = nif.inetAddresses
        while (addrs.hasMoreElements() && rawCandidates.size < 32) {
            val addr = addrs.nextElement() ?: continue
            if (addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) {
                continue
            }
            when (addr) {
                is Inet4Address -> {
                    val host = addr.hostAddress ?: continue
                    rawCandidates.add(RemoteDesktopUdpCandidate(address = host, port = port, family = "ipv4"))
                }
                is Inet6Address -> {
                    val raw = addr.hostAddress ?: continue
                    val clean = raw.substringBefore('%')
                    if (clean.isNotBlank()) {
                        rawCandidates.add(RemoteDesktopUdpCandidate(address = clean, port = port, family = "ipv6"))
                    }
                }
            }
        }
    }
    return rankRemoteDesktopUdpCandidates(rawCandidates, allowLoopback = false, maxCount = 16)
}

internal class RemoteDesktopUdpClient(
    private val scope: CoroutineScope,
    private val onUdpActive: () -> Unit,
    private val onMediaFrame: (RemoteDesktopMediaFrame) -> Unit,
    private val onRttMs: (Int) -> Unit = {},
) {
    private val lock = Any()
    private val closed = AtomicBoolean(false)
    private val reassembler = OrbuFrameReassembler(ORBU_MAX_ACTIVE_FRAMES)
    private val probeSeq = java.util.concurrent.atomic.AtomicInteger(1)
    private val probeSentAtMs = java.util.concurrent.ConcurrentHashMap<Long, Long>()
    @Volatile private var socket: DatagramSocket? = null
    @Volatile private var localCandidates: List<RemoteDesktopUdpCandidate> = emptyList()
    @Volatile private var sessionKeyBytes: ByteArray? = null
    @Volatile private var tokenBytes: ByteArray? = null
    @Volatile private var remoteTargets: List<InetSocketAddress> = emptyList()
    @Volatile private var verifiedPeer: SocketAddress? = null
    @Volatile private var activeOfferSignature: String? = null
    private var receiveJob: Job? = null
    private var probeJob: Job? = null

    fun ensureBound(): List<RemoteDesktopUdpCandidate> {
        if (closed.get()) return emptyList()
        synchronized(lock) {
            if (closed.get()) return emptyList()
            val existing = socket
            if (existing != null && !existing.isClosed) {
                return localCandidates
            }
            val created = runCatching {
                DatagramSocket(0).apply {
                    reuseAddress = true
                    runCatching { receiveBufferSize = 2 * 1024 * 1024 }
                    runCatching { sendBufferSize = 512 * 1024 }
                }
            }.getOrNull() ?: return emptyList()
            socket = created
            localCandidates = discoverLocalUdpCandidates(created.localPort)
            startReceiveLoopLocked(created)
            return localCandidates
        }
    }

    fun applyOffer(offer: RemoteDesktopUdpOffer) {
        if (closed.get()) return
        val signature = "${offer.sessionKey}|${offer.token}|${offer.candidates.joinToString(",") { "${it.address}:${it.port}" }}"
        if (signature == activeOfferSignature) return
        val key = runCatching {
            Crypto.fromBase64UrlFixed(offer.sessionKey, Crypto.SYMMETRIC_KEY_BYTES, "udpOffer.sessionKey")
        }.getOrNull() ?: return
        val tok = offer.token.toByteArray(Charsets.UTF_8)

        ensureBound()
        synchronized(lock) {
            if (closed.get()) return
            activeOfferSignature = signature
            sessionKeyBytes = key
            tokenBytes = tok
            verifiedPeer = null
            reassembler.clear()
            probeJob?.cancel()
            val currentSock = socket ?: return
            val filteredCandidates = rankRemoteDesktopUdpCandidates(offer.candidates, allowLoopback = true, maxCount = 16)
            probeJob = scope.launch(Dispatchers.IO) {
                val resolved = filteredCandidates.mapNotNull { cand ->
                    runCatching {
                        InetSocketAddress(InetAddress.getByName(cand.address), cand.port)
                    }.getOrNull()
                }
                remoteTargets = resolved
                if (resolved.isEmpty()) return@launch
                var attempt = 0
                while (isActive && !closed.get() && !currentSock.isClosed) {
                    val activeKey = sessionKeyBytes ?: break
                    val activeToken = tokenBytes ?: break
                    val seq = probeSeq.getAndIncrement().toLong() and 0xFFFFFFFFL
                    val pingPlaintext = ByteArray(activeToken.size + 4)
                    activeToken.copyInto(pingPlaintext, 0)
                    ByteBuffer.wrap(pingPlaintext, activeToken.size, 4)
                        .order(ByteOrder.BIG_ENDIAN)
                        .putInt(seq.toInt())
                    val probeBytes = runCatching {
                        encodeOrbuControlPacket(ORBU_KIND_PROBE, activeKey, pingPlaintext)
                    }.getOrNull() ?: break
                    val sentAt = SystemClock.elapsedRealtime()
                    probeSentAtMs[seq] = sentAt
                    if (probeSentAtMs.size > 32) {
                        val cutoff = sentAt - 10_000L
                        probeSentAtMs.entries.removeIf { it.value < cutoff }
                    }
                    val peer = verifiedPeer
                    if (peer != null) {
                        runCatching {
                            currentSock.send(DatagramPacket(probeBytes, probeBytes.size, peer))
                        }
                    } else {
                        for (target in resolved) {
                            runCatching {
                                currentSock.send(DatagramPacket(probeBytes, probeBytes.size, target))
                            }
                        }
                    }
                    attempt += 1
                    delay(if (attempt <= 5 && verifiedPeer == null) 220L else 2_000L)
                }
            }
        }
    }

    private fun startReceiveLoopLocked(sock: DatagramSocket) {
        receiveJob?.cancel()
        receiveJob = scope.launch(Dispatchers.IO) {
            val buffer = ByteArray(2048)
            val packet = DatagramPacket(buffer, buffer.size)
            var signaledActive = false
            while (isActive && !closed.get() && !sock.isClosed) {
                try {
                    packet.length = buffer.size
                    sock.receive(packet)
                } catch (_: Exception) {
                    if (closed.get() || sock.isClosed) break
                    continue
                }
                val key = sessionKeyBytes ?: continue
                val decoded = decodeOrbuPacket(key, packet.data, packet.length) ?: continue
                when (decoded) {
                    is OrbuDecodedPacket.Control -> {
                        val expected = tokenBytes
                        if (
                            decoded.kind == ORBU_KIND_PONG &&
                            expected != null &&
                            (decoded.plaintext.contentEquals(expected) ||
                                (decoded.plaintext.size == expected.size + 4 &&
                                    decoded.plaintext.copyOfRange(0, expected.size).contentEquals(expected)))
                        ) {
                            if (decoded.plaintext.size == expected.size + 4) {
                                val echoedSeq = ByteBuffer.wrap(decoded.plaintext, expected.size, 4)
                                    .order(ByteOrder.BIG_ENDIAN)
                                    .int.toLong() and 0xFFFFFFFFL
                                val sentAt = probeSentAtMs.remove(echoedSeq)
                                if (sentAt != null) {
                                    val rtt = (SystemClock.elapsedRealtime() - sentAt).coerceIn(0L, 9_999L).toInt()
                                    onRttMs(rtt)
                                }
                            }
                            verifiedPeer = packet.socketAddress
                            if (!signaledActive) {
                                signaledActive = true
                                onUdpActive()
                            }
                        }
                    }
                    is OrbuDecodedPacket.MediaChunk -> {
                        verifiedPeer = packet.socketAddress
                        if (!signaledActive) {
                            signaledActive = true
                            onUdpActive()
                        }
                        val assembled = reassembler.offer(decoded) ?: continue
                        val frame = runCatching { decodeRemoteDesktopMediaFrame(assembled) }.getOrNull() ?: continue
                        onMediaFrame(frame)
                    }
                }
            }
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        synchronized(lock) {
            probeJob?.cancel()
            probeJob = null
            receiveJob?.cancel()
            receiveJob = null
            runCatching { socket?.close() }
            socket = null
            sessionKeyBytes = null
            tokenBytes = null
            remoteTargets = emptyList()
            verifiedPeer = null
            activeOfferSignature = null
            reassembler.clear()
        }
    }
}

// ── Annex-B H.264 NALU Extraction & Hardware/Bitmap Decoder ──

internal data class AnnexBNalu(
    val type: Int,
    val bytesWithStartCode: ByteArray,
)

internal fun extractAnnexBNalus(data: ByteArray): List<AnnexBNalu> {
    if (data.size < 4) return emptyList()
    val starts = ArrayList<Pair<Int, Int>>() // (startCodeOffset, payloadOffset)
    var i = 0
    val limit = data.size - 3
    while (i <= limit) {
        if (data[i] == 0.toByte() && data[i + 1] == 0.toByte()) {
            if (data[i + 2] == 1.toByte()) {
                starts.add(i to (i + 3))
                i += 3
                continue
            } else if (i + 3 < data.size && data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte()) {
                starts.add(i to (i + 4))
                i += 4
                continue
            }
        }
        i += 1
    }
    if (starts.isEmpty()) return emptyList()
    val nalus = ArrayList<AnnexBNalu>(starts.size)
    for (idx in starts.indices) {
        val (_, payloadStart) = starts[idx]
        val nextStart = if (idx + 1 < starts.size) starts[idx + 1].first else data.size
        if (payloadStart >= nextStart) continue
        val nalHeader = data[payloadStart].toInt() and 0xFF
        val nalType = nalHeader and 0x1F
        val payloadLen = nextStart - payloadStart
        val canonical = ByteArray(4 + payloadLen)
        canonical[3] = 1
        data.copyInto(canonical, 4, payloadStart, nextStart)
        nalus.add(AnnexBNalu(type = nalType, bytesWithStartCode = canonical))
    }
    return nalus
}

internal fun extractAvcCodecConfig(annexB: ByteArray): Pair<ByteArray, ByteArray>? {
    val nalus = extractAnnexBNalus(annexB)
    val sps = nalus.firstOrNull { it.type == 7 }?.bytesWithStartCode ?: return null
    val pps = nalus.firstOrNull { it.type == 8 }?.bytesWithStartCode ?: return null
    return sps to pps
}

internal class RemoteDesktopDecoder(
    private val onFrameAck: (sessionId: String, lastSeq: Long, decodeMs: Double, requestKeyframe: Boolean) -> Unit,
    private val onVideoGeometry: (width: Int, height: Int, codec: String) -> Unit,
    private val onJpegFrame: (ImageBitmap?) -> Unit,
) {
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "orbis-remote-desktop-decoder").apply { isDaemon = true }
    }
    private val closed = AtomicBoolean(false)
    private val queuedTasks = AtomicInteger(0)

    // Decoder thread-confined state:
    private var activeSessionId: String? = null
    private var surface: Surface? = null
    private var mediaCodec: MediaCodec? = null
    private var configuredWidth = 0
    private var configuredHeight = 0
    private var cachedSps: ByteArray? = null
    private var cachedPps: ByteArray? = null
    private var pendingSurfaceKeyframe: RemoteDesktopMediaFrame? = null
    private var configuredSps: ByteArray? = null
    private var configuredPps: ByteArray? = null
    private var waitingForKeyframe = true
    private var lastProcessedSeq = -1L
    private var lastDecodedH264Seq = -1L
    private var hadJpegBitmap = false
    private val bufferInfo = MediaCodec.BufferInfo()

    fun resetForSession(sessionId: String?) {
        if (closed.get()) return
        executor.execute {
            releaseCodecInternal()
            activeSessionId = sessionId
            cachedSps = null
            cachedPps = null
            pendingSurfaceKeyframe = null
            waitingForKeyframe = true
            lastProcessedSeq = -1L
            lastDecodedH264Seq = -1L
            if (hadJpegBitmap) {
                hadJpegBitmap = false
                onJpegFrame(null)
            }
        }
    }

    fun attachSurface(nextSurface: Surface?) {
        if (closed.get()) return
        executor.execute {
            if (surface === nextSurface) return@execute
            releaseCodecInternal()
            surface = nextSurface
            waitingForKeyframe = true
            lastDecodedH264Seq = -1L
            val sid = activeSessionId
            if (nextSurface != null && nextSurface.isValid && sid != null) {
                val cachedKf = pendingSurfaceKeyframe
                pendingSurfaceKeyframe = null
                if (cachedKf != null && cachedKf.seq == lastProcessedSeq) {
                    // Surface finished attaching right after initial IDR arrived -> decode cached IDR immediately!
                    lastProcessedSeq = cachedKf.seq - 1L
                    decodeInternal(sid, cachedKf)
                } else if (lastProcessedSeq >= 0L) {
                    onFrameAck(sid, lastProcessedSeq, 0.0, true)
                }
            }
        }
    }

    fun submitFrame(sessionId: String, frame: RemoteDesktopMediaFrame) {
        if (closed.get()) return
        val pending = queuedTasks.incrementAndGet()
        if (pending > REMOTE_DESKTOP_DECODER_MAX_PENDING_FRAMES && !frame.keyframe && frame.codec == "h264") {
            // Absorb normal 60fps Wi-Fi frame bursts; only shed when queue exceeds ~530ms of backlog.
            queuedTasks.decrementAndGet()
            return
        }
        try {
            executor.execute {
                try {
                    decodeInternal(sessionId, frame)
                } finally {
                    queuedTasks.decrementAndGet()
                }
            }
        } catch (_: Exception) {
            queuedTasks.decrementAndGet()
        }
    }

    private fun decodeInternal(sessionId: String, frame: RemoteDesktopMediaFrame) {
        if (closed.get()) return
        if (activeSessionId != null && activeSessionId != sessionId) return
        if (activeSessionId == null) activeSessionId = sessionId

        if (frame.seq <= lastProcessedSeq) {
            // Duplicate arrival across UDP P2P + E2EE fallback.
            return
        }
        val prevSeq = lastProcessedSeq
        lastProcessedSeq = frame.seq

        if (frame.codec == "jpeg") {
            val t0 = SystemClock.elapsedRealtimeNanos()
            val bitmap = runCatching {
                BitmapFactory.decodeByteArray(frame.data, 0, frame.data.size)
            }.getOrNull()
            val decodeMs = (SystemClock.elapsedRealtimeNanos() - t0) / 1_000_000.0
            if (bitmap != null) {
                hadJpegBitmap = true
                onVideoGeometry(bitmap.width, bitmap.height, "jpeg")
                onJpegFrame(bitmap.asImageBitmap())
            }
            onFrameAck(sessionId, frame.seq, decodeMs, false)
            return
        }

        // H.264 Annex-B hardware decode path:
        extractAvcCodecConfig(frame.data)?.let { (sps, pps) ->
            cachedSps = sps
            cachedPps = pps
        }

        val hasSeqGap = (lastDecodedH264Seq >= 0L && frame.seq != lastDecodedH264Seq + 1L) ||
            (prevSeq >= 0L && frame.seq != prevSeq + 1L && !frame.keyframe)
        if ((waitingForKeyframe || hasSeqGap) && !frame.keyframe) {
            waitingForKeyframe = true
            onFrameAck(sessionId, frame.seq, 0.0, true)
            return
        }

        val targetSurface = surface
        val sps = cachedSps
        val pps = cachedPps
        if (targetSurface == null || !targetSurface.isValid || sps == null || pps == null) {
            if (frame.keyframe && sps != null && pps != null) {
                pendingSurfaceKeyframe = frame
            }
            waitingForKeyframe = true
            onFrameAck(sessionId, frame.seq, 0.0, true)
            return
        }
        pendingSurfaceKeyframe = null

        val t0 = SystemClock.elapsedRealtimeNanos()
        try {
            val needsReconfigure = mediaCodec == null ||
                configuredWidth != frame.width ||
                configuredHeight != frame.height ||
                configuredSps?.contentEquals(sps) != true ||
                configuredPps?.contentEquals(pps) != true
            if (needsReconfigure) {
                configureCodecInternal(frame.width, frame.height, sps, pps, targetSurface)
            }
            val codec = mediaCodec ?: run {
                waitingForKeyframe = true
                onFrameAck(sessionId, frame.seq, 0.0, true)
                return
            }

            val inIndex = codec.dequeueInputBuffer(15_000L)
            if (inIndex < 0) {
                // Drain output and ask for IDR if input ring saturated.
                drainOutputBuffers(codec)
                if (!frame.keyframe) {
                    waitingForKeyframe = true
                    onFrameAck(sessionId, frame.seq, 0.0, true)
                    return
                }
                val retryIndex = codec.dequeueInputBuffer(15_000L)
                if (retryIndex < 0) {
                    waitingForKeyframe = true
                    onFrameAck(sessionId, frame.seq, 0.0, true)
                    return
                }
                queueAccessUnit(codec, retryIndex, frame)
            } else {
                queueAccessUnit(codec, inIndex, frame)
            }

            val rendered = drainOutputBuffers(codec)
            waitingForKeyframe = false
            lastDecodedH264Seq = frame.seq
            if (rendered && hadJpegBitmap) {
                hadJpegBitmap = false
                onJpegFrame(null)
            }
            onVideoGeometry(frame.width, frame.height, "h264")
            val decodeMs = (SystemClock.elapsedRealtimeNanos() - t0) / 1_000_000.0
            onFrameAck(sessionId, frame.seq, decodeMs, false)
        } catch (_: Throwable) {
            releaseCodecInternal()
            waitingForKeyframe = true
            lastDecodedH264Seq = -1L
            onFrameAck(sessionId, frame.seq, 0.0, true)
        }
    }

    private fun queueAccessUnit(codec: MediaCodec, inputIndex: Int, frame: RemoteDesktopMediaFrame) {
        val inputBuffer = codec.getInputBuffer(inputIndex) ?: throw IllegalStateException("missing_input_buffer")
        inputBuffer.clear()
        inputBuffer.put(frame.data)
        val flags = if (frame.keyframe) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
        codec.queueInputBuffer(inputIndex, 0, frame.data.size, frame.timestampMs * 1_000L, flags)
    }

    private fun drainOutputBuffers(codec: MediaCodec): Boolean {
        var renderedAny = false
        while (true) {
            val timeoutUs = if (renderedAny) 0L else 8_000L
            val outIndex = codec.dequeueOutputBuffer(bufferInfo, timeoutUs)
            when {
                outIndex >= 0 -> {
                    codec.releaseOutputBuffer(outIndex, true)
                    renderedAny = true
                }
                outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> continue
                else -> break
            }
        }
        return renderedAny
    }

    private fun configureCodecInternal(
        width: Int,
        height: Int,
        sps: ByteArray,
        pps: ByteArray,
        targetSurface: Surface,
    ) {
        releaseCodecInternal()
        fun buildFormat(lowLatency: Boolean): MediaFormat =
            MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
                setByteBuffer("csd-0", ByteBuffer.wrap(sps))
                setByteBuffer("csd-1", ByteBuffer.wrap(pps))
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, REMOTE_DESKTOP_MAX_FRAME_BYTES)
                if (lowLatency) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
                    }
                    setInteger(MediaFormat.KEY_PRIORITY, 0)
                    setInteger(MediaFormat.KEY_OPERATING_RATE, 120)
                    // Hardware VPU zero-reorder-buffer hints (Qualcomm / Kirin / MediaTek / Exynos):
                    setInteger("vendor.qti-ext-dec-low-latency.enable", 1)
                    setInteger("vendor.qti-ext-dec-picture-order.enable", 1)
                    setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req", 1)
                    setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-rdy", -1)
                    setInteger("vendor.rtc-ext-dec-low-latency.enable", 1)
                    setInteger("vendor.low-latency.enable", 1)
                }
            }

        val codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        try {
            try {
                codec.configure(buildFormat(lowLatency = true), targetSurface, null, 0)
            } catch (_: Exception) {
                codec.reset()
                codec.configure(buildFormat(lowLatency = false), targetSurface, null, 0)
            }
            codec.start()
            mediaCodec = codec
            configuredWidth = width
            configuredHeight = height
            configuredSps = sps.copyOf()
            configuredPps = pps.copyOf()
        } catch (err: Throwable) {
            runCatching { codec.release() }
            throw err
        }
    }

    private fun releaseCodecInternal() {
        val current = mediaCodec
        mediaCodec = null
        configuredWidth = 0
        configuredHeight = 0
        configuredSps = null
        configuredPps = null
        if (current != null) {
            runCatching { current.stop() }
            runCatching { current.release() }
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        runCatching {
            executor.execute {
                releaseCodecInternal()
                surface = null
            }
        }
        executor.shutdown()
    }
}

// ── Viewport Geometry, Coordinate Mapping & Input Assembly ──

internal data class DesktopFitRect(
    val left: Float,
    val top: Float,
    val width: Float,
    val height: Float,
)

internal fun computeFittedDesktopRect(
    viewportWidth: Float,
    viewportHeight: Float,
    contentWidth: Int,
    contentHeight: Int,
): DesktopFitRect {
    val vw = viewportWidth.coerceAtLeast(1f)
    val vh = viewportHeight.coerceAtLeast(1f)
    val cw = contentWidth.coerceAtLeast(1).toFloat()
    val ch = contentHeight.coerceAtLeast(1).toFloat()
    val viewAspect = vw / vh
    val contentAspect = cw / ch
    return if (contentAspect >= viewAspect) {
        val w = vw
        val h = (vw / contentAspect).coerceAtLeast(1f)
        DesktopFitRect(left = 0f, top = (vh - h) / 2f, width = w, height = h)
    } else {
        val h = vh
        val w = (vh * contentAspect).coerceAtLeast(1f)
        DesktopFitRect(left = (vw - w) / 2f, top = 0f, width = w, height = h)
    }
}

internal fun clampDesktopZoom(scale: Float): Float = scale.coerceIn(1.0f, 5.0f)

internal fun clampDesktopPan(
    panX: Float,
    panY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
): Pair<Float, Float> {
    val s = clampDesktopZoom(scale)
    if (s <= 1.001f) return 0f to 0f
    val maxX = maxOf((fitRect.width * s - viewportWidth) / 2f, fitRect.width * (s - 1f) / 2f).coerceAtLeast(0f)
    val maxY = maxOf((fitRect.height * s - viewportHeight) / 2f, fitRect.height * (s - 1f) / 2f).coerceAtLeast(0f)
    return panX.coerceIn(-maxX, maxX) to panY.coerceIn(-maxY, maxY)
}

/**
 * Inverse maps a viewport touch position `(sx, sy)` under `(scale, panX, panY)` around viewport center
 * back to normalized `[0..1000]` display coordinates.
 */
internal fun mapViewportPointToNormalized(
    sx: Float,
    sy: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
    panX: Float,
    panY: Float,
): Pair<Float, Float> {
    val s = clampDesktopZoom(scale)
    val cx = viewportWidth / 2f
    val cy = viewportHeight / 2f
    val bx = (sx - panX - cx) / s + cx
    val by = (sy - panY - cy) / s + cy
    val u = ((bx - fitRect.left) / fitRect.width.coerceAtLeast(1f)).coerceIn(0f, 1f)
    val v = ((by - fitRect.top) / fitRect.height.coerceAtLeast(1f)).coerceIn(0f, 1f)
    return (u * 1000f).coerceIn(0f, 1000f) to (v * 1000f).coerceIn(0f, 1000f)
}

/**
 * Forward maps normalized `[0..1000]` display coordinates to viewport pixels under `(scale, panX, panY)`.
 */
internal fun mapNormalizedToViewportPoint(
    normX: Float,
    normY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
    panX: Float,
    panY: Float,
): Pair<Float, Float> {
    val s = clampDesktopZoom(scale)
    val cx = viewportWidth / 2f
    val cy = viewportHeight / 2f
    val u = (normX / 1000f).coerceIn(0f, 1f)
    val v = (normY / 1000f).coerceIn(0f, 1f)
    val bx = fitRect.left + u * fitRect.width
    val by = fitRect.top + v * fitRect.height
    val sx = cx + (bx - cx) * s + panX
    val sy = cy + (by - cy) * s + panY
    return sx to sy
}

/**
 * Edge-push camera-follow for zoomed-in remote desktop control:
 * keeps the cursor steady inside the central safe zone (`[margin .. size - margin]`) without
 * wobbling the background on small pointer moves, and smoothly pans the viewport whenever the
 * cursor approaches any edge, stopping cleanly at the physical monitor boundaries.
 */
internal fun followDesktopPanToCursor(
    normX: Float,
    normY: Float,
    panX: Float,
    panY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
    edgeMarginPx: Float,
): Pair<Float, Float> {
    val s = clampDesktopZoom(scale)
    if (s <= 1.001f) return 0f to 0f
    val vw = viewportWidth.coerceAtLeast(1f)
    val vh = viewportHeight.coerceAtLeast(1f)
    val (sx, sy) = mapNormalizedToViewportPoint(
        normX = normX,
        normY = normY,
        viewportWidth = vw,
        viewportHeight = vh,
        fitRect = fitRect,
        scale = s,
        panX = panX,
        panY = panY,
    )
    val mx = minOf(edgeMarginPx.coerceAtLeast(0f), vw * 0.22f)
    val my = minOf(edgeMarginPx.coerceAtLeast(0f), vh * 0.22f)
    val minVisX = mx
    val maxVisX = (vw - mx).coerceAtLeast(minVisX)
    val minVisY = my
    val maxVisY = (vh - my).coerceAtLeast(minVisY)

    val maxFollowX = if (fitRect.width * s >= vw) {
        (fitRect.width * s - vw) / 2f
    } else {
        minOf(fitRect.width * (s - 1f) / 2f, (vw - fitRect.width * s) / 2f).coerceAtLeast(0f)
    }
    val maxFollowY = if (fitRect.height * s >= vh) {
        (fitRect.height * s - vh) / 2f
    } else {
        minOf(fitRect.height * (s - 1f) / 2f, (vh - fitRect.height * s) / 2f).coerceAtLeast(0f)
    }

    var nextPanX = panX
    if (sx < minVisX) {
        nextPanX = minOf(panX + (minVisX - sx), maxOf(panX, maxFollowX))
    } else if (sx > maxVisX) {
        nextPanX = maxOf(panX - (sx - maxVisX), minOf(panX, -maxFollowX))
    }

    var nextPanY = panY
    if (sy < minVisY) {
        nextPanY = minOf(panY + (minVisY - sy), maxOf(panY, maxFollowY))
    } else if (sy > maxVisY) {
        nextPanY = maxOf(panY - (sy - maxVisY), minOf(panY, -maxFollowY))
    }

    return clampDesktopPan(
        panX = nextPanX,
        panY = nextPanY,
        viewportWidth = vw,
        viewportHeight = vh,
        fitRect = fitRect,
        scale = s,
    )
}

internal data class DirectTouchEdgePanStep(
    val panX: Float,
    val panY: Float,
    val normX: Float,
    val normY: Float,
    val moved: Boolean,
)

/**
 * Advances viewport pan when holding or dragging near viewport borders in DirectTouch mode while zoomed in.
 */
internal fun stepDirectTouchEdgeAutoPan(
    touchX: Float,
    touchY: Float,
    panX: Float,
    panY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
    edgeZonePx: Float,
    maxStepPx: Float,
): DirectTouchEdgePanStep {
    val s = clampDesktopZoom(scale)
    val vw = viewportWidth.coerceAtLeast(1f)
    val vh = viewportHeight.coerceAtLeast(1f)
    if (s <= 1.02f) {
        val (nx, ny) = mapViewportPointToNormalized(touchX, touchY, vw, vh, fitRect, s, panX, panY)
        return DirectTouchEdgePanStep(panX, panY, nx, ny, moved = false)
    }
    val zx = minOf(edgeZonePx.coerceAtLeast(1f), vw * 0.22f)
    val zy = minOf(edgeZonePx.coerceAtLeast(1f), vh * 0.22f)
    val maxFollowX = if (fitRect.width * s >= vw) (fitRect.width * s - vw) / 2f else 0f
    val maxFollowY = if (fitRect.height * s >= vh) (fitRect.height * s - vh) / 2f else 0f

    var nextPanX = panX
    if (maxFollowX > 0f) {
        if (touchX < zx) {
            val ratio = ((zx - touchX) / zx).coerceIn(0.15f, 1f)
            nextPanX = minOf(maxFollowX, panX + maxStepPx * ratio)
        } else if (touchX > vw - zx) {
            val ratio = ((touchX - (vw - zx)) / zx).coerceIn(0.15f, 1f)
            nextPanX = maxOf(-maxFollowX, panX - maxStepPx * ratio)
        }
    }

    var nextPanY = panY
    if (maxFollowY > 0f) {
        if (touchY < zy) {
            val ratio = ((zy - touchY) / zy).coerceIn(0.15f, 1f)
            nextPanY = minOf(maxFollowY, panY + maxStepPx * ratio)
        } else if (touchY > vh - zy) {
            val ratio = ((touchY - (vh - zy)) / zy).coerceIn(0.15f, 1f)
            nextPanY = maxOf(-maxFollowY, panY - maxStepPx * ratio)
        }
    }

    val clamped = clampDesktopPan(nextPanX, nextPanY, vw, vh, fitRect, s)
    val (nx, ny) = mapViewportPointToNormalized(touchX, touchY, vw, vh, fitRect, s, clamped.first, clamped.second)
    val didMove = abs(clamped.first - panX) > 0.05f || abs(clamped.second - panY) > 0.05f
    return DirectTouchEdgePanStep(
        panX = clamped.first,
        panY = clamped.second,
        normX = nx,
        normY = ny,
        moved = didMove,
    )
}

internal data class TrackpadMoveResult(
    val normX: Float,
    val normY: Float,
    val deltaX: Double,
    val deltaY: Double,
)

internal fun stepTrackpadCursor(
    currentNormX: Float,
    currentNormY: Float,
    dragDxPx: Float,
    dragDyPx: Float,
    fitRect: DesktopFitRect,
    scale: Float,
    displayLogicalWidth: Int,
    displayLogicalHeight: Int,
    gain: Float = 1.25f,
): TrackpadMoveResult {
    val s = clampDesktopZoom(scale)
    val effectiveW = (fitRect.width * s).coerceAtLeast(1f)
    val effectiveH = (fitRect.height * s).coerceAtLeast(1f)
    val dNormX = (dragDxPx / effectiveW) * 1000f * gain
    val dNormY = (dragDyPx / effectiveH) * 1000f * gain
    val nextNormX = (currentNormX + dNormX).coerceIn(0f, 1000f)
    val nextNormY = (currentNormY + dNormY).coerceIn(0f, 1000f)
    val logicalW = displayLogicalWidth.coerceAtLeast(1).toDouble()
    val logicalH = displayLogicalHeight.coerceAtLeast(1).toDouble()
    val deltaLogicalX = ((nextNormX - currentNormX) / 1000.0 * logicalW).coerceIn(-16_384.0, 16_384.0)
    val deltaLogicalY = ((nextNormY - currentNormY) / 1000.0 * logicalH).coerceIn(-16_384.0, 16_384.0)
    return TrackpadMoveResult(
        normX = nextNormX,
        normY = nextNormY,
        deltaX = deltaLogicalX,
        deltaY = deltaLogicalY,
    )
}

internal fun assembleKeyPressEvent(
    key: String,
    stickyModifiers: Set<RemoteDesktopModifier>,
    extraModifiers: List<RemoteDesktopModifier> = emptyList(),
): RemoteDesktopInputEvent.Key {
    val combined = (stickyModifiers + extraModifiers).map { it.wireName }.distinct()
    return RemoteDesktopInputEvent.Key(
        action = "press",
        key = key,
        modifiers = combined.takeIf { it.isNotEmpty() },
    )
}

internal fun chunkUnicodeTextEvents(
    text: String,
    maxCharsPerEvent: Int = 4096,
): List<RemoteDesktopInputEvent.Text> {
    if (text.isEmpty()) return emptyList()
    val step = maxCharsPerEvent.coerceIn(1, 4096)
    val events = ArrayList<RemoteDesktopInputEvent.Text>((text.length + step - 1) / step)
    var index = 0
    while (index < text.length) {
        var end = minOf(index + step, text.length)
        // Never split UTF-16 surrogate pairs across chunk boundaries.
        if (end < text.length && Character.isHighSurrogate(text[end - 1]) && Character.isLowSurrogate(text[end])) {
            if (end - 1 > index) end -= 1
        }
        events.add(RemoteDesktopInputEvent.Text(text.substring(index, end)))
        index = end
    }
    return events
}

// ── PC Virtual Keyboard & Common Combo-Key Catalog ──

internal enum class RemoteDesktopShortcutCategory(val titleZh: String) {
    Edit("常用编辑"),
    System("窗口与系统"),
    DevWeb("网页与开发"),
}

internal data class RemoteDesktopShortcutItem(
    val id: String,
    val category: RemoteDesktopShortcutCategory,
    val titleZh: String,
    val chordLabel: String,
    val key: String,
    val modifiers: List<RemoteDesktopModifier>,
)

internal fun remoteDesktopShortcuts(isMacHost: Boolean): List<RemoteDesktopShortcutItem> {
    val primary = if (isMacHost) RemoteDesktopModifier.Meta else RemoteDesktopModifier.Ctrl
    val pLabel = if (isMacHost) "⌘" else "Ctrl+"
    val sLabel = if (isMacHost) "⇧" else "Shift+"
    return buildList {
        // 1. Editing
        add(RemoteDesktopShortcutItem("copy", RemoteDesktopShortcutCategory.Edit, "复制", "${pLabel}C", "c", listOf(primary)))
        add(RemoteDesktopShortcutItem("cut", RemoteDesktopShortcutCategory.Edit, "剪切", "${pLabel}X", "x", listOf(primary)))
        add(RemoteDesktopShortcutItem("paste", RemoteDesktopShortcutCategory.Edit, "粘贴", "${pLabel}V", "v", listOf(primary)))
        add(RemoteDesktopShortcutItem("select_all", RemoteDesktopShortcutCategory.Edit, "全选", "${pLabel}A", "a", listOf(primary)))
        add(RemoteDesktopShortcutItem("undo", RemoteDesktopShortcutCategory.Edit, "撤销", "${pLabel}Z", "z", listOf(primary)))
        if (isMacHost) {
            add(RemoteDesktopShortcutItem("redo", RemoteDesktopShortcutCategory.Edit, "重做", "⇧⌘Z", "z", listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Shift)))
        } else {
            add(RemoteDesktopShortcutItem("redo", RemoteDesktopShortcutCategory.Edit, "重做", "Ctrl+Y", "y", listOf(RemoteDesktopModifier.Ctrl)))
        }
        add(RemoteDesktopShortcutItem("save", RemoteDesktopShortcutCategory.Edit, "保存", "${pLabel}S", "s", listOf(primary)))
        add(RemoteDesktopShortcutItem("find", RemoteDesktopShortcutCategory.Edit, "查找", "${pLabel}F", "f", listOf(primary)))

        // 2. Window & OS
        if (isMacHost) {
            add(RemoteDesktopShortcutItem("switch_window", RemoteDesktopShortcutCategory.System, "切窗口", "⌘Tab", "Tab", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("mission_control", RemoteDesktopShortcutCategory.System, "调度中心", "⌃↑", "ArrowUp", listOf(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopShortcutItem("show_desktop", RemoteDesktopShortcutCategory.System, "显示桌面", "F11", "F11", emptyList()))
            add(RemoteDesktopShortcutItem("left_desktop", RemoteDesktopShortcutCategory.System, "左桌面", "⌃←", "ArrowLeft", listOf(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopShortcutItem("right_desktop", RemoteDesktopShortcutCategory.System, "右桌面", "⌃→", "ArrowRight", listOf(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopShortcutItem("spotlight", RemoteDesktopShortcutCategory.System, "聚焦搜索", "⌘Space", "Space", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("switch_ime", RemoteDesktopShortcutCategory.System, "切输入法", "⌃Space", "Space", listOf(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopShortcutItem("screenshot", RemoteDesktopShortcutCategory.System, "截图", "⇧⌘4", "4", listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Shift)))
            add(RemoteDesktopShortcutItem("hide_app", RemoteDesktopShortcutCategory.System, "隐藏应用", "⌘H", "h", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("force_quit", RemoteDesktopShortcutCategory.System, "强制退出", "⌥⌘Esc", "Escape", listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Alt)))
            add(RemoteDesktopShortcutItem("close_window", RemoteDesktopShortcutCategory.System, "退出应用", "⌘Q", "q", listOf(RemoteDesktopModifier.Meta)))
        } else {
            add(RemoteDesktopShortcutItem("switch_window", RemoteDesktopShortcutCategory.System, "切窗口", "Alt+Tab", "Tab", listOf(RemoteDesktopModifier.Alt)))
            add(RemoteDesktopShortcutItem("task_view", RemoteDesktopShortcutCategory.System, "任务视图", "Win+Tab", "Tab", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("show_desktop", RemoteDesktopShortcutCategory.System, "显示桌面", "Win+D", "d", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("left_desktop", RemoteDesktopShortcutCategory.System, "左桌面", "Ctrl+Win+←", "ArrowLeft", listOf(RemoteDesktopModifier.Ctrl, RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("right_desktop", RemoteDesktopShortcutCategory.System, "右桌面", "Ctrl+Win+→", "ArrowRight", listOf(RemoteDesktopModifier.Ctrl, RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("explorer", RemoteDesktopShortcutCategory.System, "文件管理", "Win+E", "e", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("run_dialog", RemoteDesktopShortcutCategory.System, "运行", "Win+R", "r", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("switch_ime", RemoteDesktopShortcutCategory.System, "切输入法", "Win+Space", "Space", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("screenshot", RemoteDesktopShortcutCategory.System, "截图", "Win+Shift+S", "s", listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Shift)))
            add(RemoteDesktopShortcutItem("task_manager", RemoteDesktopShortcutCategory.System, "任务管理", "Ctrl+Shift+Esc", "Escape", listOf(RemoteDesktopModifier.Ctrl, RemoteDesktopModifier.Shift)))
            add(RemoteDesktopShortcutItem("close_window", RemoteDesktopShortcutCategory.System, "关闭窗口", "Alt+F4", "F4", listOf(RemoteDesktopModifier.Alt)))
        }

        // 3. Browser, IDE & Terminal
        add(RemoteDesktopShortcutItem("new_tab", RemoteDesktopShortcutCategory.DevWeb, "新建标签", "${pLabel}T", "t", listOf(primary)))
        add(RemoteDesktopShortcutItem("close_tab", RemoteDesktopShortcutCategory.DevWeb, "关闭标签", "${pLabel}W", "w", listOf(primary)))
        add(RemoteDesktopShortcutItem("reopen_tab", RemoteDesktopShortcutCategory.DevWeb, "恢复标签", if (isMacHost) "⇧⌘T" else "Ctrl+Shift+T", "t", listOf(primary, RemoteDesktopModifier.Shift)))
        add(RemoteDesktopShortcutItem("next_tab", RemoteDesktopShortcutCategory.DevWeb, "切标签页", if (isMacHost) "⌃Tab" else "Ctrl+Tab", "Tab", listOf(RemoteDesktopModifier.Ctrl)))
        add(RemoteDesktopShortcutItem("refresh", RemoteDesktopShortcutCategory.DevWeb, "刷新", "${pLabel}R", "r", listOf(primary)))
        add(RemoteDesktopShortcutItem("address_bar", RemoteDesktopShortcutCategory.DevWeb, "地址栏", "${pLabel}L", "l", listOf(primary)))
        add(RemoteDesktopShortcutItem("command_palette", RemoteDesktopShortcutCategory.DevWeb, "命令面板", if (isMacHost) "${sLabel}${pLabel}P" else "Ctrl+Shift+P", "p", listOf(primary, RemoteDesktopModifier.Shift)))
        add(RemoteDesktopShortcutItem("toggle_terminal", RemoteDesktopShortcutCategory.DevWeb, "开关终端", if (isMacHost) "⌃`" else "Ctrl+`", "`", listOf(RemoteDesktopModifier.Ctrl)))
        add(RemoteDesktopShortcutItem("toggle_comment", RemoteDesktopShortcutCategory.DevWeb, "代码注释", "${pLabel}/", "/", listOf(primary)))
        add(RemoteDesktopShortcutItem("terminal_sigint", RemoteDesktopShortcutCategory.DevWeb, "终端中断", if (isMacHost) "⌃C" else "Ctrl+C", "c", listOf(RemoteDesktopModifier.Ctrl)))
    }
}

internal sealed interface RemoteDesktopPcKeyAction {
    data class SendKey(val wireKey: String) : RemoteDesktopPcKeyAction
    data class Modifier(val modifier: RemoteDesktopModifier) : RemoteDesktopPcKeyAction
    data object ToggleSymbols : RemoteDesktopPcKeyAction
}

internal data class RemoteDesktopPcKeySpec(
    val id: String,
    val label: String,
    val shiftLabel: String? = null,
    val weight: Float = 1f,
    val repeatable: Boolean = false,
    val action: RemoteDesktopPcKeyAction,
    val spokenZh: String? = null,
)

internal fun remoteDesktopPcFunctionStripKeys(isMacHost: Boolean): List<RemoteDesktopPcKeySpec> = buildList {
    add(RemoteDesktopPcKeySpec("esc", "Esc", action = RemoteDesktopPcKeyAction.SendKey("Escape")))
    add(RemoteDesktopPcKeySpec("tab", "Tab", action = RemoteDesktopPcKeyAction.SendKey("Tab")))
    add(RemoteDesktopPcKeySpec("del", if (isMacHost) "⌦ Del" else "Del", repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("Delete"), spokenZh = "向前删除"))
    add(RemoteDesktopPcKeySpec("home", "Home", action = RemoteDesktopPcKeyAction.SendKey("Home")))
    add(RemoteDesktopPcKeySpec("end", "End", action = RemoteDesktopPcKeyAction.SendKey("End")))
    add(RemoteDesktopPcKeySpec("pgup", "PgUp", repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("PageUp")))
    add(RemoteDesktopPcKeySpec("pgdn", "PgDn", repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("PageDown")))
    if (!isMacHost) {
        add(RemoteDesktopPcKeySpec("ins", "Ins", action = RemoteDesktopPcKeyAction.SendKey("Insert")))
        add(RemoteDesktopPcKeySpec("prtsc", "PrtSc", action = RemoteDesktopPcKeyAction.SendKey("PrintScreen")))
    }
    for (f in 1..12) {
        add(RemoteDesktopPcKeySpec("f$f", "F$f", action = RemoteDesktopPcKeyAction.SendKey("F$f")))
    }
}

internal fun remoteDesktopPcMainRows(
    isMacHost: Boolean,
    symbolLayer: Boolean,
): List<List<RemoteDesktopPcKeySpec>> {
    val digits = "1234567890"
    val digitShift = "!@#$%^&*()"
    val row1 = buildList {
        for (i in digits.indices) {
            val d = digits[i].toString()
            val s = digitShift[i].toString()
            add(RemoteDesktopPcKeySpec("d_$d", d, shiftLabel = s, action = RemoteDesktopPcKeyAction.SendKey(d)))
        }
        add(RemoteDesktopPcKeySpec("bksp", "⌫", weight = 1.3f, repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("Backspace"), spokenZh = "退格"))
    }

    val row2 = if (!symbolLayer) {
        "qwertyuiop".map { ch ->
            val s = ch.toString()
            RemoteDesktopPcKeySpec("k_$s", s, shiftLabel = s.uppercase(), action = RemoteDesktopPcKeyAction.SendKey(s))
        }
    } else {
        listOf("`", "~", "-", "_", "=", "+", "[", "{", "]", "}").mapIndexed { idx, sym ->
            RemoteDesktopPcKeySpec("sym2_$idx", sym, action = RemoteDesktopPcKeyAction.SendKey(sym))
        }
    }

    val row3 = buildList {
        if (!symbolLayer) {
            "asdfghjkl".forEach { ch ->
                val s = ch.toString()
                add(RemoteDesktopPcKeySpec("k_$s", s, shiftLabel = s.uppercase(), action = RemoteDesktopPcKeyAction.SendKey(s)))
            }
        } else {
            listOf("\\", "|", ";", ":", "'", "\"", ",", "<", ".").forEachIndexed { idx, sym ->
                add(RemoteDesktopPcKeySpec("sym3_$idx", sym, action = RemoteDesktopPcKeyAction.SendKey(sym)))
            }
        }
        add(RemoteDesktopPcKeySpec("enter", "↵", weight = 1.45f, action = RemoteDesktopPcKeyAction.SendKey("Enter"), spokenZh = "Enter"))
    }

    val row4 = buildList {
        add(RemoteDesktopPcKeySpec("mod_shift", "⇧", weight = 1.35f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Shift), spokenZh = "Shift"))
        if (!symbolLayer) {
            "zxcvbnm".forEach { ch ->
                val s = ch.toString()
                add(RemoteDesktopPcKeySpec("k_$s", s, shiftLabel = s.uppercase(), action = RemoteDesktopPcKeyAction.SendKey(s)))
            }
            add(RemoteDesktopPcKeySpec("k_slash", "/", shiftLabel = "?", action = RemoteDesktopPcKeyAction.SendKey("/")))
        } else {
            listOf(">", "/", "?", "!", "@", "#", "$", "%").forEachIndexed { idx, sym ->
                add(RemoteDesktopPcKeySpec("sym4_$idx", sym, action = RemoteDesktopPcKeyAction.SendKey(sym)))
            }
        }
        add(RemoteDesktopPcKeySpec("arr_up", "↑", weight = 1.15f, repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("ArrowUp"), spokenZh = "Arrow Up"))
    }

    val row5 = buildList {
        if (isMacHost) {
            add(RemoteDesktopPcKeySpec("mod_ctrl", "Ctrl", weight = 1.15f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopPcKeySpec("mod_alt", "Opt", weight = 1.1f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Alt)))
            add(RemoteDesktopPcKeySpec("mod_meta", "Cmd", weight = 1.15f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Meta)))
        } else {
            add(RemoteDesktopPcKeySpec("mod_ctrl", "Ctrl", weight = 1.15f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopPcKeySpec("mod_meta", "Win", weight = 1.1f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopPcKeySpec("mod_alt", "Alt", weight = 1.1f, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Alt)))
        }
        add(RemoteDesktopPcKeySpec("toggle_sym", if (symbolLayer) "ABC" else "符号", weight = 1.2f, action = RemoteDesktopPcKeyAction.ToggleSymbols))
        add(RemoteDesktopPcKeySpec("space", "Space", weight = 2.65f, action = RemoteDesktopPcKeyAction.SendKey("Space"), spokenZh = "空格"))
        add(RemoteDesktopPcKeySpec("arr_left", "←", weight = 1.05f, repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("ArrowLeft"), spokenZh = "Arrow Left"))
        add(RemoteDesktopPcKeySpec("arr_down", "↓", weight = 1.05f, repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("ArrowDown"), spokenZh = "Arrow Down"))
        add(RemoteDesktopPcKeySpec("arr_right", "→", weight = 1.05f, repeatable = true, action = RemoteDesktopPcKeyAction.SendKey("ArrowRight"), spokenZh = "Arrow Right"))
    }

    return listOf(row1, row2, row3, row4, row5)
}

internal fun formatActiveModifiersBadge(
    modifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    isMacHost: Boolean,
): String {
    if (modifiers.isEmpty()) return ""
    val ordered = listOf(
        RemoteDesktopModifier.Ctrl,
        RemoteDesktopModifier.Alt,
        RemoteDesktopModifier.Meta,
        RemoteDesktopModifier.Shift,
    ).filter { it in modifiers }
    return ordered.joinToString(" + ") { mod ->
        val name = when (mod) {
            RemoteDesktopModifier.Ctrl -> "Ctrl"
            RemoteDesktopModifier.Alt -> if (isMacHost) "Opt" else "Alt"
            RemoteDesktopModifier.Meta -> if (isMacHost) "Cmd" else "Win"
            RemoteDesktopModifier.Shift -> "Shift"
        }
        if (mod in lockedModifiers) "$name•" else name
    }
}

// ── Per-Host Remote Desktop Session Controller ──

internal data class RemoteDesktopUiState(
    val hostState: HostDesktopStateUi? = null,
    val sessionId: String? = null,
    val streaming: Boolean = false,
    val connecting: Boolean = false,
    val selectedDisplayId: String? = null,
    val quality: RemoteDesktopQualityPreset = RemoteDesktopQualityPreset.Auto,
    val controlEnabled: Boolean = false,
    val dragLocked: Boolean = false,
    val pointerMode: RemoteDesktopPointerMode = RemoteDesktopPointerMode.Trackpad,
    val stickyModifiers: Set<RemoteDesktopModifier> = emptySet(),
    val lockedModifiers: Set<RemoteDesktopModifier> = emptySet(),
    val udpMediaActive: Boolean = false,
    val videoWidth: Int = 0,
    val videoHeight: Int = 0,
    val fps: Int? = null,
    val rttMs: Int? = null,
    val activeCodec: String? = null,
    val endedReason: String? = null,
    val error: String? = null,
    val clipboardBusy: Boolean = false,
    val clipboardNotice: String? = null,
) {
    val activeDisplay: RemoteDesktopDisplayUi?
        get() {
            val displays = hostState?.displays.orEmpty()
            val targetId = selectedDisplayId ?: hostState?.activeDisplayId
            return displays.firstOrNull { it.id == targetId }
                ?: displays.firstOrNull { it.isPrimary }
                ?: displays.firstOrNull()
        }

    val effectiveWidth: Int
        get() = videoWidth.takeIf { it > 0 } ?: activeDisplay?.width ?: 1440

    val effectiveHeight: Int
        get() = videoHeight.takeIf { it > 0 } ?: activeDisplay?.height ?: 900

    val effectiveCodecLabel: String
        get() = when (activeCodec ?: hostState?.activeCodec) {
            "jpeg" -> "JPEG"
            "h264" -> "H.264"
            else -> "H.264"
        }

    val isUdpTransport: Boolean
        get() = udpMediaActive || hostState?.transportMode == "udp_p2p"
}

internal class RemoteDesktopStatsTracker(
    private val nowMs: () -> Long = { SystemClock.elapsedRealtime() },
) {
    private val lock = Any()
    private var windowStartMs: Long? = null
    private var lastFrameAtMs: Long? = null
    private var frameCount: Int = 0
    private var currentFps: Int? = null
    private var currentRttMs: Int? = null

    fun recordFrame(atMs: Long = nowMs()): Int? = synchronized(lock) {
        lastFrameAtMs = atMs
        val start = windowStartMs
        if (start == null || atMs < start) {
            windowStartMs = atMs
            frameCount = 1
            return currentFps
        }
        frameCount += 1
        val elapsed = atMs - start
        if (elapsed >= 1_000L) {
            val measured = ((frameCount * 1_000.0) / elapsed.toDouble()).roundToInt().coerceIn(1, 240)
            currentFps = measured
            windowStartMs = atMs
            frameCount = 0
            return measured
        }
        if (currentFps == null && elapsed >= 400L && frameCount >= 2) {
            val early = ((frameCount * 1_000.0) / elapsed.toDouble()).roundToInt().coerceIn(1, 240)
            currentFps = early
            return early
        }
        return null
    }

    fun sampleIdleFps(atMs: Long = nowMs()): Int? = synchronized(lock) {
        val last = lastFrameAtMs ?: return null
        if (atMs - last >= 2_000L && currentFps != 0) {
            currentFps = 0
            windowStartMs = null
            frameCount = 0
            return 0
        }
        return null
    }

    fun recordRttMs(sampleMs: Int): Int = synchronized(lock) {
        val clamped = sampleMs.coerceIn(0, 9_999)
        val prev = currentRttMs
        val next = if (prev == null || kotlin.math.abs(clamped - prev) > 30) {
            clamped
        } else {
            (prev * 3 + clamped + 2) / 4
        }
        currentRttMs = next
        return next
    }

    fun reset() = synchronized(lock) {
        windowStartMs = null
        lastFrameAtMs = null
        frameCount = 0
        currentFps = null
        currentRttMs = null
    }
}

internal fun formatRemoteDesktopTelemetryLabel(
    width: Int,
    height: Int,
    fps: Int?,
    rttMs: Int?,
): String? {
    val parts = ArrayList<String>(3)
    if (width > 0 && height > 0) {
        parts.add("${width}×${height}")
    }
    if (fps != null) {
        parts.add("$fps fps")
    }
    if (rttMs != null) {
        parts.add("$rttMs ms")
    }
    return if (parts.isEmpty()) null else parts.joinToString(" · ")
}

internal fun cursorMatchesActiveDisplay(
    cursor: RemoteDesktopCursorStateUi,
    activeDisplayId: String?,
): Boolean {
    if (cursor.displayId.isNotEmpty() && !activeDisplayId.isNullOrEmpty()) {
        return cursor.displayId == activeDisplayId
    }
    return true
}

/**
 * Coalesces outbound `host.desktop.frame.ack` messages on `ctl` (`60/sec -> ~15/sec`) so
 * ACK control traffic never contends with 60Hz pointer input, while delivering the very first
 * frame ACK of a session and PLI (`requestKeyframe = true`, throttled 180ms) with 0ms delay.
 */
internal class RemoteDesktopAckCoalescer(
    private val scope: CoroutineScope,
    private val nowMs: () -> Long = { SystemClock.elapsedRealtime() },
    private val onEmitAck: (sessionId: String, lastSeq: Long, decodeMs: Double, requestKeyframe: Boolean) -> Unit,
) {
    private val lock = Any()
    private var lastAckSessionId: String? = null
    private var lastSentAtMs: Long = Long.MIN_VALUE / 2
    private var lastPliAtMs: Long = Long.MIN_VALUE / 2
    private var framesSinceLastAck = 0
    private var pendingSessionId: String? = null
    private var pendingSeq: Long = -1L
    private var pendingMaxDecodeMs: Double = 0.0
    private var flushJob: Job? = null

    fun onFrameDecoded(sessionId: String, seq: Long, decodeMs: Double, requestKeyframe: Boolean) {
        var emitNow: Triple<Long, Double, Boolean>? = null
        synchronized(lock) {
            val now = nowMs()
            if (lastAckSessionId != null && lastAckSessionId != sessionId) {
                clearLocked()
            }
            if (requestKeyframe) {
                if (lastAckSessionId != sessionId || now - lastPliAtMs >= REMOTE_DESKTOP_PLI_MIN_INTERVAL_MS) {
                    flushJob?.cancel()
                    flushJob = null
                    pendingSessionId = null
                    framesSinceLastAck = 0
                    lastAckSessionId = sessionId
                    lastSentAtMs = now
                    lastPliAtMs = now
                    emitNow = Triple(seq, decodeMs, true)
                }
                return@synchronized
            }

            framesSinceLastAck += 1
            val peakDecode = if (pendingSessionId == sessionId) maxOf(pendingMaxDecodeMs, decodeMs) else decodeMs
            val isFirstOfSession = lastAckSessionId != sessionId
            if (
                isFirstOfSession ||
                framesSinceLastAck >= REMOTE_DESKTOP_ACK_COALESCE_FRAMES ||
                now - lastSentAtMs >= REMOTE_DESKTOP_ACK_COALESCE_MAX_MS
            ) {
                flushJob?.cancel()
                flushJob = null
                pendingSessionId = null
                pendingMaxDecodeMs = 0.0
                framesSinceLastAck = 0
                lastAckSessionId = sessionId
                lastSentAtMs = now
                emitNow = Triple(seq, peakDecode, false)
            } else {
                pendingSessionId = sessionId
                pendingSeq = maxOf(pendingSeq, seq)
                pendingMaxDecodeMs = peakDecode
                if (flushJob?.isActive != true) {
                    val waitMs = (REMOTE_DESKTOP_ACK_COALESCE_MAX_MS - (now - lastSentAtMs)).coerceIn(10L, REMOTE_DESKTOP_ACK_COALESCE_MAX_MS)
                    flushJob = scope.launch {
                        delay(waitMs)
                        flushPending()
                    }
                }
            }
        }
        emitNow?.let { (s, d, kf) ->
            onEmitAck(sessionId, s, d, kf)
        }
    }

    fun flushPending() {
        var toFlush: Triple<String, Long, Double>? = null
        synchronized(lock) {
            val sid = pendingSessionId ?: return@synchronized
            val seq = pendingSeq
            val dec = pendingMaxDecodeMs
            pendingSessionId = null
            pendingMaxDecodeMs = 0.0
            framesSinceLastAck = 0
            lastAckSessionId = sid
            lastSentAtMs = nowMs()
            flushJob = null
            toFlush = Triple(sid, seq, dec)
        }
        toFlush?.let { (sid, seq, dec) ->
            onEmitAck(sid, seq, dec, false)
        }
    }

    fun reset() {
        synchronized(lock) {
            clearLocked()
        }
    }

    private fun clearLocked() {
        flushJob?.cancel()
        flushJob = null
        lastAckSessionId = null
        lastSentAtMs = Long.MIN_VALUE / 2
        lastPliAtMs = Long.MIN_VALUE / 2
        framesSinceLastAck = 0
        pendingSessionId = null
        pendingSeq = -1L
        pendingMaxDecodeMs = 0.0
    }
}

internal class RemoteDesktopController(
    private val scope: CoroutineScope,
    val hostId: String,
    private val sendControl: (JsonObject) -> Boolean,
    private val isReady: () -> Boolean,
    private val callbackDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    private data class PendingMouseMove(
        val displayId: String?,
        val normX: Double,
        val normY: Double,
        val deltaX: Double?,
        val deltaY: Double?,
    )

    private val lock = Any()
    private val moveLock = Any()
    private var pendingMove: PendingMouseMove? = null
    private var moveFlushJob: Job? = null
    private var lastMoveSentMs: Long = -1_000L

    @Volatile var localCursorNormX: Float = 500f
        private set
    @Volatile var localCursorNormY: Float = 500f
        private set
    @Volatile private var lastLocalPointerActivityMs: Long = Long.MIN_VALUE
    private val mutableUi = MutableStateFlow(RemoteDesktopUiState())
    val uiState: StateFlow<RemoteDesktopUiState> = mutableUi.asStateFlow()

    private val mutableCursor = MutableStateFlow<RemoteDesktopCursorStateUi?>(null)
    val cursorState: StateFlow<RemoteDesktopCursorStateUi?> = mutableCursor.asStateFlow()

    private val mutableJpegFrame = MutableStateFlow<ImageBitmap?>(null)
    val jpegFrame: StateFlow<ImageBitmap?> = mutableJpegFrame.asStateFlow()

    private val pendingClipboardReads = java.util.concurrent.ConcurrentHashMap<String, (Result<String>) -> Unit>()
    private val pendingClipboardWrites = java.util.concurrent.ConcurrentHashMap<String, (Result<Unit>) -> Unit>()
    private val trackedRequestIds = java.util.Collections.synchronizedSet(HashSet<String>())

    @Volatile private var screenOpen = false
    @Volatile private var udpClient: RemoteDesktopUdpClient? = null
    private val statsTracker = RemoteDesktopStatsTracker()
    private val pendingStateReadSentAtMs = java.util.concurrent.ConcurrentHashMap<String, Long>()
    @Volatile private var lastUdpRttAtMs: Long = Long.MIN_VALUE / 2
    private var telemetryJob: Job? = null

    private val ackCoalescer = RemoteDesktopAckCoalescer(
        scope = scope,
        onEmitAck = { sid, seq, decodeMs, reqKeyframe ->
            sendControl(
                buildHostDesktopFrameAckPayload(
                    sessionId = sid,
                    lastSeq = seq,
                    decodeMs = decodeMs,
                    requestKeyframe = reqKeyframe.takeIf { it },
                ),
            )
        },
    )

    private val decoder = RemoteDesktopDecoder(
        onFrameAck = { sid, seq, decodeMs, reqKeyframe ->
            statsTracker.recordFrame()?.let { measuredFps ->
                mutableUi.update { current ->
                    if (current.sessionId == sid && current.fps != measuredFps) {
                        current.copy(fps = measuredFps)
                    } else {
                        current
                    }
                }
            }
            ackCoalescer.onFrameDecoded(sid, seq, decodeMs, reqKeyframe)
        },
        onVideoGeometry = { width, height, codec ->
            mutableUi.update { current ->
                if (current.sessionId == null) current
                else current.copy(
                    streaming = true,
                    connecting = false,
                    videoWidth = width,
                    videoHeight = height,
                    activeCodec = codec,
                    endedReason = null,
                    error = null,
                )
            }
        },
        onJpegFrame = { bmp ->
            mutableJpegFrame.value = bmp
        },
    )

    fun attachSurface(surface: Surface?) {
        decoder.attachSurface(surface)
    }

    fun onScreenStarted() {
        screenOpen = true
        val current = mutableUi.value
        if (current.sessionId != null && (current.connecting || current.streaming)) return
        if (isReady()) {
            startOrResumeSession()
        }
    }

    fun onScreenStopped() {
        screenOpen = false
        stopSession(sendStop = true, preservePreferences = true)
    }

    fun onConnectionReady() {
        if (screenOpen && mutableUi.value.sessionId == null) {
            startOrResumeSession()
        }
    }

    fun onConnectionReset() {
        stopSession(sendStop = false, preservePreferences = true)
    }

    fun requestStateRead() {
        if (!isReady()) return
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        sendControl(buildHostDesktopStateReadPayload(requestId = reqId))
    }

    fun startOrResumeSession(resetControlToViewOnly: Boolean = false) {
        if (!isReady()) return
        val sessionId = newRemoteDesktopSessionId()
        val current = mutableUi.value
        val control = if (resetControlToViewOnly) false else current.controlEnabled
        val quality = current.quality
        val displayId = current.selectedDisplayId

        closeUdpInternal()
        telemetryJob?.cancel()
        telemetryJob = null
        statsTracker.reset()
        pendingStateReadSentAtMs.clear()
        lastUdpRttAtMs = Long.MIN_VALUE / 2
        ackCoalescer.reset()
        resetPendingMoveInternal(resetActivity = true)
        decoder.resetForSession(sessionId)
        mutableCursor.value = null
        mutableJpegFrame.value = null

        val nextUdp = RemoteDesktopUdpClient(
            scope = scope,
            onUdpActive = {
                mutableUi.update { if (it.sessionId == sessionId) it.copy(udpMediaActive = true) else it }
            },
            onMediaFrame = { mediaFrame ->
                if (mutableUi.value.sessionId == sessionId) {
                    decoder.submitFrame(sessionId, mediaFrame)
                }
            },
            onRttMs = { sampleMs ->
                lastUdpRttAtMs = SystemClock.elapsedRealtime()
                val smoothed = statsTracker.recordRttMs(sampleMs)
                mutableUi.update { current ->
                    if (current.sessionId == sessionId && current.rttMs != smoothed) {
                        current.copy(rttMs = smoothed)
                    } else {
                        current
                    }
                }
            },
        )
        udpClient = nextUdp

        mutableUi.update {
            it.copy(
                sessionId = sessionId,
                streaming = false,
                connecting = true,
                controlEnabled = control,
                dragLocked = false,
                stickyModifiers = emptySet(),
                lockedModifiers = emptySet(),
                udpMediaActive = false,
                fps = null,
                rttMs = null,
                endedReason = null,
                error = null,
                clipboardNotice = null,
            )
        }

        telemetryJob = scope.launch(Dispatchers.IO) {
            var tick = 0
            while (isActive && mutableUi.value.sessionId == sessionId) {
                delay(1_000L)
                tick += 1
                statsTracker.sampleIdleFps()?.let { idleFps ->
                    mutableUi.update { current ->
                        if (current.sessionId == sessionId && current.streaming && current.fps != idleFps) {
                            current.copy(fps = idleFps)
                        } else {
                            current
                        }
                    }
                }
                val udpFresh = (SystemClock.elapsedRealtime() - lastUdpRttAtMs) < 5_000L
                if (!udpFresh && tick % 3 == 0 && isReady()) {
                    val pingReqId = connectionRequestId()
                    trackedRequestIds.add(pingReqId)
                    pendingStateReadSentAtMs[pingReqId] = SystemClock.elapsedRealtime()
                    sendControl(buildHostDesktopStateReadPayload(requestId = pingReqId))
                }
            }
        }

        scope.launch(Dispatchers.IO) {
            val candidates = nextUdp.ensureBound()
            if (mutableUi.value.sessionId != sessionId) return@launch
            val stateReqId = connectionRequestId()
            val startReqId = connectionRequestId()
            trackedRequestIds.add(stateReqId)
            trackedRequestIds.add(startReqId)
            pendingStateReadSentAtMs[stateReqId] = SystemClock.elapsedRealtime()
            sendControl(buildHostDesktopStateReadPayload(requestId = stateReqId))
            val sent = sendControl(
                buildHostDesktopStartPayload(
                    sessionId = sessionId,
                    requestId = startReqId,
                    displayId = displayId,
                    quality = quality,
                    preferredCodecs = listOf("h264", "jpeg"),
                    controlEnabled = control,
                    udpCandidates = candidates.takeIf { it.isNotEmpty() },
                ),
            )
            if (!sent) {
                mutableUi.update {
                    if (it.sessionId == sessionId) it.copy(connecting = false) else it
                }
            }
        }
    }

    fun stopSession(sendStop: Boolean = true, preservePreferences: Boolean = false) {
        if (mutableUi.value.dragLocked) {
            setDragLocked(false)
        }
        val prevSessionId: String?
        synchronized(lock) {
            prevSessionId = mutableUi.value.sessionId
            mutableUi.update { current ->
                RemoteDesktopUiState(
                    hostState = current.hostState,
                    selectedDisplayId = if (preservePreferences) current.selectedDisplayId else null,
                    quality = if (preservePreferences) current.quality else RemoteDesktopQualityPreset.Auto,
                    pointerMode = if (preservePreferences) current.pointerMode else RemoteDesktopPointerMode.Trackpad,
                    controlEnabled = false,
                    dragLocked = false,
                )
            }
        }
        closeUdpInternal()
        telemetryJob?.cancel()
        telemetryJob = null
        statsTracker.reset()
        pendingStateReadSentAtMs.clear()
        lastUdpRttAtMs = Long.MIN_VALUE / 2
        ackCoalescer.reset()
        resetPendingMoveInternal(resetActivity = true)
        decoder.resetForSession(null)
        mutableCursor.value = null
        mutableJpegFrame.value = null
        pendingClipboardReads.clear()
        pendingClipboardWrites.clear()
        trackedRequestIds.clear()
        if (sendStop && prevSessionId != null && isReady()) {
            sendControl(buildHostDesktopStopPayload(sessionId = prevSessionId))
        }
    }

    fun setControlEnabled(enabled: Boolean): Boolean {
        val current = mutableUi.value
        val policy = current.hostState?.policy
        if (enabled && policy != null && !policy.allowInput) {
            mutableUi.update { it.copy(controlEnabled = false, clipboardNotice = L10n.tr("电脑端未开启键鼠操控")) }
            return false
        }
        if (!enabled) {
            if (current.dragLocked) {
                setDragLocked(false)
            }
            resetPendingMoveInternal(resetActivity = false)
        }
        mutableUi.update {
            it.copy(
                controlEnabled = enabled,
                dragLocked = if (enabled) it.dragLocked else false,
                stickyModifiers = if (enabled) it.stickyModifiers else emptySet(),
                lockedModifiers = if (enabled) it.lockedModifiers else emptySet(),
                clipboardNotice = null,
            )
        }
        val sid = current.sessionId
        if (sid != null && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControl(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    controlEnabled = enabled,
                ),
            )
        }
        return true
    }

    fun selectDisplay(displayId: String) {
        val current = mutableUi.value
        if (displayId.isBlank()) return
        mutableUi.update {
            it.copy(
                selectedDisplayId = displayId,
                videoWidth = 0,
                videoHeight = 0,
            )
        }
        val sid = current.sessionId
        if (sid != null && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControl(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    displayId = displayId,
                    requestKeyframe = true,
                ),
            )
        }
    }

    fun selectQuality(preset: RemoteDesktopQualityPreset) {
        val current = mutableUi.value
        mutableUi.update { it.copy(quality = preset) }
        val sid = current.sessionId
        if (sid != null && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControl(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    quality = preset,
                    requestKeyframe = true,
                ),
            )
        }
    }

    fun setPointerMode(mode: RemoteDesktopPointerMode) {
        if (mutableUi.value.dragLocked && mutableUi.value.pointerMode != mode) {
            setDragLocked(false)
        }
        mutableUi.update { it.copy(pointerMode = mode) }
    }

    fun setDragLocked(
        locked: Boolean,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ): Boolean {
        val current = mutableUi.value
        if (locked) {
            if (!current.controlEnabled || current.sessionId == null || !isReady()) return false
            if (current.dragLocked) return true
            mutableUi.update { it.copy(dragLocked = true) }
            val stickyMods = current.stickyModifiers.map { it.wireName }.takeIf { it.isNotEmpty() }
            sendInputEvents(
                listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "down",
                        button = "left",
                        displayId = displayId,
                        normX = localCursorNormX.toDouble(),
                        normY = localCursorNormY.toDouble(),
                        modifiers = stickyMods,
                    ),
                ),
            )
            return true
        } else {
            if (!current.dragLocked) return false
            mutableUi.update { it.copy(dragLocked = false) }
            if (current.controlEnabled && current.sessionId != null && isReady()) {
                sendInputEvents(
                    listOf(
                        RemoteDesktopInputEvent.Mouse(
                            action = "up",
                            button = "left",
                            displayId = displayId,
                            normX = localCursorNormX.toDouble(),
                            normY = localCursorNormY.toDouble(),
                        ),
                    ),
                    clearStickyAfter = true,
                )
            }
            return true
        }
    }

    fun toggleDragLock(displayId: String? = mutableUi.value.activeDisplay?.id): Boolean =
        setDragLocked(!mutableUi.value.dragLocked, displayId = displayId)

    fun toggleStickyModifier(modifier: RemoteDesktopModifier) {
        mutableUi.update { current ->
            if (modifier in current.stickyModifiers) {
                current.copy(
                    stickyModifiers = current.stickyModifiers - modifier,
                    lockedModifiers = current.lockedModifiers - modifier,
                )
            } else {
                current.copy(stickyModifiers = current.stickyModifiers + modifier)
            }
        }
    }

    fun toggleLockModifier(modifier: RemoteDesktopModifier) {
        mutableUi.update { current ->
            if (modifier in current.lockedModifiers) {
                current.copy(
                    stickyModifiers = current.stickyModifiers - modifier,
                    lockedModifiers = current.lockedModifiers - modifier,
                )
            } else {
                current.copy(
                    stickyModifiers = current.stickyModifiers + modifier,
                    lockedModifiers = current.lockedModifiers + modifier,
                )
            }
        }
    }

    fun clearStickyModifiers() {
        mutableUi.update { current ->
            val remaining = current.stickyModifiers.intersect(current.lockedModifiers)
            if (current.stickyModifiers == remaining) current else current.copy(stickyModifiers = remaining)
        }
    }

    fun clearAllModifiers() {
        mutableUi.update { current ->
            if (current.stickyModifiers.isEmpty() && current.lockedModifiers.isEmpty()) {
                current
            } else {
                current.copy(stickyModifiers = emptySet(), lockedModifiers = emptySet())
            }
        }
    }

    fun noteLocalCursorActivity(normX: Float, normY: Float) {
        localCursorNormX = normX.coerceIn(0f, 1000f)
        localCursorNormY = normY.coerceIn(0f, 1000f)
        lastLocalPointerActivityMs = clockMs()
    }

    fun shouldAcceptRemoteCursorPosition(): Boolean {
        val last = lastLocalPointerActivityMs
        if (last == Long.MIN_VALUE) return true
        return clockMs() - last > REMOTE_DESKTOP_CURSOR_ECHO_SUPPRESS_MS
    }

    private fun resetPendingMoveInternal(resetActivity: Boolean) {
        synchronized(moveLock) {
            moveFlushJob?.cancel()
            moveFlushJob = null
            pendingMove = null
            lastMoveSentMs = -1_000L
        }
        if (resetActivity) {
            lastLocalPointerActivityMs = Long.MIN_VALUE
        }
    }

    private fun takePendingMouseMove(): RemoteDesktopInputEvent.Mouse? = synchronized(moveLock) {
        moveFlushJob?.cancel()
        moveFlushJob = null
        val pending = pendingMove
        pendingMove = null
        if (pending == null) {
            null
        } else {
            RemoteDesktopInputEvent.Mouse(
                action = "move",
                displayId = pending.displayId,
                normX = pending.normX,
                normY = pending.normY,
                deltaX = pending.deltaX,
                deltaY = pending.deltaY,
            )
        }
    }

    /**
     * Single-slot 60Hz mouse move coalescer with a guaranteed trailing 16ms flush timer.
     * Ensures continuous movement sends immediately at >=16ms cadence without dropping the
     * final resting coordinate when finger movement pauses mid-gesture.
     */
    fun queueMouseMove(
        displayId: String?,
        normX: Float,
        normY: Float,
        deltaX: Double? = null,
        deltaY: Double? = null,
    ) {
        noteLocalCursorActivity(normX, normY)
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.controlEnabled || !isReady()) return

        var immediateEvent: RemoteDesktopInputEvent.Mouse? = null
        synchronized(moveLock) {
            val prev = pendingMove
            val mergedDeltaX = if (deltaX != null) (prev?.deltaX ?: 0.0) + deltaX else null
            val mergedDeltaY = if (deltaY != null) (prev?.deltaY ?: 0.0) + deltaY else null
            val merged = PendingMouseMove(
                displayId = displayId,
                normX = localCursorNormX.toDouble(),
                normY = localCursorNormY.toDouble(),
                deltaX = mergedDeltaX,
                deltaY = mergedDeltaY,
            )
            val now = clockMs()
            val elapsed = now - lastMoveSentMs
            if (elapsed >= REMOTE_DESKTOP_MOVE_INTERVAL_MS) {
                pendingMove = null
                moveFlushJob?.cancel()
                moveFlushJob = null
                lastMoveSentMs = now
                immediateEvent = RemoteDesktopInputEvent.Mouse(
                    action = "move",
                    displayId = merged.displayId,
                    normX = merged.normX,
                    normY = merged.normY,
                    deltaX = merged.deltaX,
                    deltaY = merged.deltaY,
                )
            } else {
                pendingMove = merged
                if (moveFlushJob?.isActive != true) {
                    val waitMs = (REMOTE_DESKTOP_MOVE_INTERVAL_MS - elapsed).coerceIn(1L, REMOTE_DESKTOP_MOVE_INTERVAL_MS)
                    moveFlushJob = scope.launch {
                        delay(waitMs)
                        flushPendingMouseMove()
                    }
                }
            }
        }

        immediateEvent?.let { ev ->
            sendControl(buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)))
        }
    }

    fun flushPendingMouseMove() {
        val current = mutableUi.value
        val sid = current.sessionId
        val ev: RemoteDesktopInputEvent.Mouse? = synchronized(moveLock) {
            moveFlushJob?.cancel()
            moveFlushJob = null
            val pending = pendingMove ?: return@synchronized null
            pendingMove = null
            lastMoveSentMs = clockMs()
            RemoteDesktopInputEvent.Mouse(
                action = "move",
                displayId = pending.displayId,
                normX = pending.normX,
                normY = pending.normY,
                deltaX = pending.deltaX,
                deltaY = pending.deltaY,
            )
        }
        if (ev != null && sid != null && current.controlEnabled && isReady()) {
            sendControl(buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)))
        }
    }

    fun sendInputEvents(events: List<RemoteDesktopInputEvent>, clearStickyAfter: Boolean = false) {
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.controlEnabled || events.isEmpty() || !isReady()) return

        val queuedMove = takePendingMouseMove()
        val firstEvent = events.first()
        val firstCarriesPosition = firstEvent is RemoteDesktopInputEvent.Mouse &&
            firstEvent.normX != null &&
            firstEvent.normY != null

        events.asReversed()
            .firstOrNull { it is RemoteDesktopInputEvent.Mouse && it.normX != null && it.normY != null }
            ?.let { lastMouse ->
                val m = lastMouse as RemoteDesktopInputEvent.Mouse
                noteLocalCursorActivity(m.normX!!.toFloat(), m.normY!!.toFloat())
            }

        val effectiveEvents = if (queuedMove != null && !firstCarriesPosition) {
            synchronized(moveLock) { lastMoveSentMs = clockMs() }
            ArrayList<RemoteDesktopInputEvent>(events.size + 1).apply {
                add(queuedMove)
                addAll(events)
            }
        } else {
            events
        }

        var index = 0
        while (index < effectiveEvents.size) {
            val batch = effectiveEvents.subList(index, minOf(index + 32, effectiveEvents.size))
            sendControl(buildHostDesktopInputPayload(sessionId = sid, events = batch))
            index += 32
        }
        if (clearStickyAfter && current.stickyModifiers.isNotEmpty()) {
            clearStickyModifiers()
        }
    }

    fun sendKeyPress(
        key: String,
        extraModifiers: List<RemoteDesktopModifier> = emptyList(),
        consumeSticky: Boolean = true,
    ) {
        val current = mutableUi.value
        val event = assembleKeyPressEvent(
            key = key,
            stickyModifiers = if (consumeSticky) current.stickyModifiers else emptySet(),
            extraModifiers = extraModifiers,
        )
        sendInputEvents(listOf(event), clearStickyAfter = consumeSticky)
    }

    fun sendShortcut(shortcut: RemoteDesktopShortcutItem) {
        sendKeyPress(
            key = shortcut.key,
            extraModifiers = shortcut.modifiers,
            consumeSticky = false,
        )
    }

    fun sendUnicodeText(text: String) {
        val chunks = chunkUnicodeTextEvents(text)
        if (chunks.isEmpty()) return
        sendInputEvents(chunks, clearStickyAfter = true)
    }

    /**
     * Streams committed IME / soft-keyboard text directly into the remote screen without any
     * staging input box: respects latched sticky/locked modifiers (Ctrl/Alt/Meta/Shift + single ASCII key)
     * and converts embedded newlines into live Enter key presses.
     */
    fun handleDirectKeyboardText(text: String) {
        if (text.isEmpty()) return
        val current = mutableUi.value
        if (!current.controlEnabled || current.sessionId == null || !isReady()) return

        if (current.stickyModifiers.isNotEmpty() && text.length == 1) {
            val ch = text[0]
            if (ch.code in 0x21..0x7E) {
                val nonShift = current.stickyModifiers.any { it != RemoteDesktopModifier.Shift }
                if (nonShift || ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9') {
                    sendKeyPress(ch.lowercaseChar().toString(), consumeSticky = true)
                    return
                }
            }
        }

        val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
        if ('\n' !in normalized) {
            sendUnicodeText(normalized)
            return
        }

        val parts = normalized.split('\n')
        for (i in parts.indices) {
            if (parts[i].isNotEmpty()) {
                sendUnicodeText(parts[i])
            }
            if (i < parts.lastIndex) {
                sendKeyPress("Enter", consumeSticky = true)
            }
        }
    }

    fun readRemoteClipboard(onResult: (Result<String>) -> Unit) {
        val sid = mutableUi.value.sessionId
        if (sid == null || !isReady()) {
            onResult(Result.failure(IllegalStateException(L10n.tr("远程桌面未连接"))))
            return
        }
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        pendingClipboardReads[reqId] = onResult
        mutableUi.update { it.copy(clipboardBusy = true, clipboardNotice = null) }
        if (!sendControl(buildHostDesktopClipboardPayload(sessionId = sid, action = "read", requestId = reqId))) {
            pendingClipboardReads.remove(reqId)
            trackedRequestIds.remove(reqId)
            mutableUi.update { it.copy(clipboardBusy = false) }
            onResult(Result.failure(IllegalStateException(L10n.tr("剪贴板读取未发送"))))
        }
    }

    fun writeRemoteClipboard(text: String, onResult: (Result<Unit>) -> Unit) {
        val current = mutableUi.value
        val sid = current.sessionId
        if (sid == null || !isReady() || !current.controlEnabled) {
            onResult(Result.failure(IllegalStateException(L10n.tr("请先开启操控模式"))))
            return
        }
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        pendingClipboardWrites[reqId] = onResult
        mutableUi.update { it.copy(clipboardBusy = true, clipboardNotice = null) }
        if (!sendControl(buildHostDesktopClipboardPayload(sessionId = sid, action = "write", text = text, requestId = reqId))) {
            pendingClipboardWrites.remove(reqId)
            trackedRequestIds.remove(reqId)
            mutableUi.update { it.copy(clipboardBusy = false) }
            onResult(Result.failure(IllegalStateException(L10n.tr("剪贴板发送失败"))))
        }
    }

    fun clearClipboardNotice() {
        mutableUi.update { if (it.clipboardNotice == null) it else it.copy(clipboardNotice = null) }
    }

    fun consumeBinaryFrame(frame: ArtifactChunkFrame): Boolean {
        if (!isRemoteDesktopTransferId(frame.transferId)) return false
        val currentSid = mutableUi.value.sessionId
        if (currentSid == null || frame.transferId != currentSid) {
            return true
        }
        val media = runCatching { decodeRemoteDesktopMediaFrame(frame.data) }.getOrNull() ?: return true
        // Media arriving over E2EE ArtifactChunkFrame means UDP P2P is not carrying the active stream.
        if (mutableUi.value.udpMediaActive) {
            mutableUi.update { if (it.sessionId == currentSid && it.udpMediaActive) it.copy(udpMediaActive = false) else it }
        }
        decoder.submitFrame(currentSid, media)
        return true
    }

    private fun dispatchClipboardCallback(block: () -> Unit) {
        scope.launch(callbackDispatcher) { block() }
    }

    fun consumeControlMessage(message: JsonObject): Boolean {
        val type = (message["type"] as? JsonPrimitive)?.contentOrNull ?: return false
        when (type) {
            "host.desktop.state" -> {
                val parsed = parseHostDesktopStateMessage(message)
                val stateSentAt = parsed.requestId?.let { reqId ->
                    trackedRequestIds.remove(reqId)
                    pendingStateReadSentAtMs.remove(reqId)
                }
                val now = SystemClock.elapsedRealtime()
                val fallbackRttMs = if (stateSentAt != null && (now - lastUdpRttAtMs) >= 5_000L) {
                    statsTracker.recordRttMs((now - stateSentAt).coerceIn(0L, 9_999L).toInt())
                } else {
                    null
                }
                val offer = parsed.udpOffer
                val currentSid = mutableUi.value.sessionId
                val matchesActiveSession = currentSid != null && (parsed.activeSessionId == null || parsed.activeSessionId == currentSid)
                mutableUi.update { current ->
                    val nextControl = if (!parsed.policy.allowInput) false else current.controlEnabled
                    val nextDisplay = current.selectedDisplayId
                        ?.takeIf { sel -> parsed.displays.any { it.id == sel } }
                        ?: parsed.activeDisplayId
                        ?: parsed.displays.firstOrNull { it.isPrimary }?.id
                        ?: parsed.displays.firstOrNull()?.id
                    val nextUdpMediaActive = if (
                        matchesActiveSession &&
                        parsed.transportMode == "e2ee" &&
                        offer == null
                    ) {
                        false
                    } else {
                        current.udpMediaActive
                    }
                    current.copy(
                        hostState = parsed,
                        selectedDisplayId = nextDisplay,
                        controlEnabled = nextControl,
                        dragLocked = if (nextControl) current.dragLocked else false,
                        stickyModifiers = if (nextControl) current.stickyModifiers else emptySet(),
                        lockedModifiers = if (nextControl) current.lockedModifiers else emptySet(),
                        activeCodec = parsed.activeCodec ?: current.activeCodec,
                        udpMediaActive = nextUdpMediaActive,
                        rttMs = fallbackRttMs ?: current.rttMs,
                        connecting = if (!parsed.policy.enabled || parsed.permissions.screenRecording == "denied" || parsed.error != null) false else current.connecting,
                        error = parsed.error,
                    )
                }
                val sid = mutableUi.value.sessionId
                if (offer != null && sid != null && (parsed.activeSessionId == null || parsed.activeSessionId == sid)) {
                    udpClient?.applyOffer(offer)
                }
                return true
            }
            "host.desktop.ended" -> {
                val ended = parseHostDesktopEndedMessage(message) ?: return true
                val currentSid = mutableUi.value.sessionId
                if (currentSid == null || ended.sessionId == currentSid) {
                    closeUdpInternal()
                    resetPendingMoveInternal(resetActivity = true)
                    decoder.resetForSession(null)
                    mutableJpegFrame.value = null
                    mutableCursor.value = null
                    mutableUi.update { current ->
                        current.copy(
                            sessionId = null,
                            streaming = false,
                            connecting = false,
                            controlEnabled = false,
                            dragLocked = false,
                            stickyModifiers = emptySet(),
                            lockedModifiers = emptySet(),
                            udpMediaActive = false,
                            endedReason = ended.reason,
                            error = ended.error,
                        )
                    }
                }
                return true
            }
            "host.desktop.cursor" -> {
                val cursorMsg = parseHostDesktopCursorMessage(message) ?: return true
                if (cursorMsg.sessionId == mutableUi.value.sessionId) {
                    mutableCursor.value = cursorMsg.cursor
                    if (
                        cursorMatchesActiveDisplay(cursorMsg.cursor, mutableUi.value.activeDisplay?.id) &&
                        shouldAcceptRemoteCursorPosition()
                    ) {
                        localCursorNormX = cursorMsg.cursor.normX.coerceIn(0f, 1000f)
                        localCursorNormY = cursorMsg.cursor.normY.coerceIn(0f, 1000f)
                    }
                }
                return true
            }
            "host.desktop.clipboard.result" -> {
                val res = parseHostDesktopClipboardResultMessage(message) ?: return true
                trackedRequestIds.remove(res.requestId)
                val readCb = pendingClipboardReads.remove(res.requestId)
                val writeCb = pendingClipboardWrites.remove(res.requestId)
                mutableUi.update { it.copy(clipboardBusy = false) }
                if (readCb != null) {
                    val result = if (res.ok) {
                        Result.success(res.text.orEmpty())
                    } else {
                        Result.failure(IllegalStateException(res.error ?: L10n.tr("读取电脑剪贴板失败")))
                    }
                    dispatchClipboardCallback { readCb(result) }
                }
                if (writeCb != null) {
                    val result = if (res.ok) {
                        Result.success(Unit)
                    } else {
                        Result.failure(IllegalStateException(res.error ?: L10n.tr("写入电脑剪贴板失败")))
                    }
                    dispatchClipboardCallback { writeCb(result) }
                }
                return true
            }
            "protocol.error" -> {
                val reqId = (message["requestId"] as? JsonPrimitive)?.contentOrNull ?: return false
                if (!trackedRequestIds.remove(reqId)) return false
                val errMsg = (message["message"] as? JsonPrimitive)?.contentOrNull
                    ?: (message["code"] as? JsonPrimitive)?.contentOrNull
                    ?: L10n.tr("远程桌面请求失败")
                val readCb = pendingClipboardReads.remove(reqId)
                val writeCb = pendingClipboardWrites.remove(reqId)
                if (readCb != null) {
                    dispatchClipboardCallback { readCb(Result.failure(IllegalStateException(errMsg))) }
                }
                if (writeCb != null) {
                    dispatchClipboardCallback { writeCb(Result.failure(IllegalStateException(errMsg))) }
                }
                mutableUi.update {
                    it.copy(
                        connecting = false,
                        clipboardBusy = false,
                        error = errMsg,
                    )
                }
                return true
            }
            else -> return false
        }
    }

    private fun closeUdpInternal() {
        val prev = udpClient
        udpClient = null
        prev?.close()
    }

    fun close() {
        screenOpen = false
        stopSession(sendStop = false, preservePreferences = false)
        decoder.close()
    }
}
